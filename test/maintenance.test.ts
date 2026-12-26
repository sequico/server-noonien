// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { pullCorruptReplicas, runCli } from "../src/cli.js"
import { decodeOperations } from "../src/graph/codec.js"
import { ReplicaStore } from "../src/gossip/replica.js"
import { type GossipServer, startGossipServer } from "../src/gossip/server.js"
import { repairShards } from "../src/repair.js"
import { loadSealingKey, SealedBackend, sealShardText } from "../src/sealing.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { testMembership } from "./support/gossip.js"
import { op } from "./support/operations.js"

const directories: string[] = []
const servers: GossipServer[] = []

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "noonien-maintenance-"))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe("F12 repair workflows", () => {
  it("quarantines own and own-daemon corrupt lines, leaves foreign replicas untouched and seals when configured", async () => {
    const directory = tempDirectory()
    const keyPath = join(directory, "key.txt")
    writeFileSync(keyPath, `${Buffer.alloc(32, "k").toString("hex")}\n`)
    const env = {
      NOONIEN_BACKEND: "file",
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_KEY_FILE: keyPath,
    }
    const key = loadSealingKey(keyPath)
    const plain = `${JSON.stringify(op({ type: "entity.create", name: "Ada", entityType: "person" }, { node: "n1", seq: 0 }))}\ncorrupt own line\n`
    writeFileSync(join(directory, "n1.jsonl"), sealShardText(key, plain, "n1.jsonl"))
    const plainDaemon = `${JSON.stringify(op({ type: "entity.create", name: "Daemon", entityType: "note" }, { node: "n1-daemon", seq: 0 }))}\ncorrupt daemon line\n`
    writeFileSync(
      join(directory, "n1-daemon.jsonl"),
      sealShardText(key, plainDaemon, "n1-daemon.jsonl"),
    )
    writeFileSync(
      join(directory, "peer.jsonl"),
      `${JSON.stringify(op({ type: "entity.create", name: "Peer", entityType: "person" }, { node: "peer", seq: 0 }))}\ncorrupt peer line\n`,
    )
    const report = await repairShards(env)
    expect(report.shards.map((entry) => entry.shard).sort()).toEqual([
      "n1-daemon.jsonl",
      "n1.jsonl",
    ])
    expect(report.shards.every((entry) => entry.rewritten && entry.quarantined >= 1)).toBe(true)
    const repairedRaw = readFileSync(join(directory, "n1.jsonl"), "utf8")
    expect(repairedRaw.startsWith('{"noonienSealed":1')).toBe(true)
    expect(repairedRaw).not.toContain("corrupt own line")
    expect(readFileSync(join(directory, "peer.jsonl"), "utf8")).toContain("corrupt peer line")
    const quarantineFiles = (await new FileBackend(directory).listObjects("quarantine/")).map(
      (entry) => entry.key,
    )
    expect(quarantineFiles).toHaveLength(2)
    for (const key of quarantineFiles) {
      const raw = await new FileBackend(directory).getObject(key)
      const text = raw === undefined ? "" : Buffer.from(raw.bytes).toString("utf8")
      expect(text).toMatch(/^NOONIEN-SEALED-OBJECT-1/)
      expect(text).not.toContain("corrupt")
    }
    const sealed = new SealedBackend(new FileBackend(directory), key)
    const operations = decodeOperations((await sealed.read("n1.jsonl")) ?? "", "n1.jsonl")
    expect(operations.some((operation) => operation.type === "shard.compact")).toBe(true)
    expect(
      operations.some(
        (operation) => operation.type === "entity.create" && operation.name === "Ada",
      ),
    ).toBe(true)
    const cleanAgain = await repairShards(env)
    expect(cleanAgain.shards.filter((entry) => entry.rewritten)).toEqual([])
  })

  it("refuses a plaintext authored shard while a sealing key is configured", async () => {
    const directory = tempDirectory()
    const keyPath = join(directory, "key.txt")
    writeFileSync(keyPath, `${Buffer.alloc(32, "k").toString("hex")}\n`)
    const log = new ShardLog(new FileBackend(directory), "n1")
    await log.append([{ type: "entity.create", name: "Ada", entityType: "person" }])
    await expect(
      repairShards({
        NOONIEN_BACKEND: "file",
        NOONIEN_DIR: directory,
        NOONIEN_NODE_ID: "n1",
        NOONIEN_KEY_FILE: keyPath,
      }),
    ).rejects.toThrow(/refusing unsealed shard data/)
  })

  it("detects a corrupt foreign replica with intact max seq and re-pulls it from its owner", async () => {
    const owner = tempDirectory()
    const store = tempDirectory()
    const ownerLog = new ShardLog(new FileBackend(owner), "peer-a")
    await ownerLog.append([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "role: analyst" },
    ])
    const ops = await ownerLog.read()
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: new ReplicaStore(owner, "server"),
      membership: testMembership("server", "server:0"),
    })
    servers.push(server)
    const target = new ReplicaStore(store, "n1")
    await target.replace("peer-a", ops)
    const file = join(store, "peer-a.jsonl")
    const lines = readFileSync(file, "utf8").trim().split("\n")
    lines[0] = "{not json"
    writeFileSync(file, `${lines.join("\n")}\n`)
    expect(await target.corruptShards()).toContain("peer-a")
    const pulled = await pullCorruptReplicas({
      NOONIEN_BACKEND: "file",
      NOONIEN_DIR: store,
      NOONIEN_NODE_ID: "n1",
      NOONIEND_PEERS: `peer-a@${server.address}`,
    })
    expect(pulled.pulled).toEqual([{ shard: "peer-a", ops: 2 }])
    expect(await target.corruptShards()).not.toContain("peer-a")
    expect((await target.opsAfter("peer-a", -1)).length).toBe(2)

    writeFileSync(file, "corrupt again\n")
    const configFile = join(store, "config.json")
    writeFileSync(configFile, JSON.stringify({ daemon: { peers: `peer-a@${server.address}` } }))
    const fromConfig = await pullCorruptReplicas({
      NOONIEN_CONFIG_FILE: configFile,
      NOONIEN_BACKEND: "file",
      NOONIEN_DIR: store,
      NOONIEN_NODE_ID: "n1",
    })
    expect(fromConfig.pulled).toEqual([{ shard: "peer-a", ops: 2 }])
    expect(await target.corruptShards()).not.toContain("peer-a")

    // The CLI exposes the same explicit re-pull under `noonien repair --pull-replicas`.
    const cliStore = tempDirectory()
    const cliReplica = new ReplicaStore(cliStore, "n1")
    await cliReplica.replace("peer-a", ops)
    writeFileSync(join(cliStore, "peer-a.jsonl"), "corrupt\n")
    const saved = { ...process.env }
    const output: string[] = []
    const originalWrite = process.stdout.write.bind(process.stdout)
    process.env["NOONIEN_BACKEND"] = "file"
    process.env["NOONIEN_DIR"] = cliStore
    process.env["NOONIEN_NODE_ID"] = "n1"
    process.env["NOONIEN_CONFIG_FILE"] = ""
    process.env["NOONIEND_PEERS"] = `peer-a@${server.address}`
    process.stdout.write = ((chunk: string | Uint8Array) => {
      output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
      return true
    }) as typeof process.stdout.write
    try {
      await runCli(["repair", "--pull-replicas", "--json"])
    } finally {
      process.stdout.write = originalWrite
      for (const key of [
        "NOONIEN_BACKEND",
        "NOONIEN_DIR",
        "NOONIEN_NODE_ID",
        "NOONIEN_CONFIG_FILE",
        "NOONIEND_PEERS",
      ]) {
        if (saved[key] === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = saved[key]
        }
      }
    }
    const json = JSON.parse(output.join("")) as {
      replicas: { pulled: { shard: string; ops: number }[] }
    }
    expect(json.replicas.pulled).toEqual([{ shard: "peer-a", ops: 2 }])
    expect(await cliReplica.corruptShards()).not.toContain("peer-a")
  })
})
