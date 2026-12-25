// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdtemp, rm } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import { afterEach, describe, expect, it } from "vitest"
import { applyForget } from "../src/forget.js"
import { syncWith } from "../src/gossip/exchange.js"
import {
  DIGEST_CAPABILITY,
  type PeerInfoDto,
  SNAPSHOTS_CAPABILITY,
} from "../src/gossip/protocol.js"
import { ReplicaStore } from "../src/gossip/replica.js"
import { type GossipServer, startGossipServer } from "../src/gossip/server.js"
import { HttpTransport } from "../src/gossip/transport.js"
import { loadSealingKey, SealedBackend } from "../src/sealing.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { DirectTransport, directPeer, testMembership } from "./support/gossip.js"

const directories: string[] = []
const servers: GossipServer[] = []

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "noonien-f36-"))
  directories.push(directory)
  return directory
}

function rawGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, (response) => {
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => chunks.push(chunk))
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks),
        }),
      )
      response.on("error", reject)
    })
    req.on("error", reject)
    req.end()
  })
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("F36 verified peer snapshots", () => {
  it("serves compressed exact shard snapshots with byte-range resume matching the paged route", async () => {
    const directory = await tempDirectory()
    const log = new ShardLog(new FileBackend(directory), "src")
    await log.append([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "role: analyst" },
    ])
    const replica = new ReplicaStore(directory, "obs")
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica,
      membership: testMembership("obs", "obs:0"),
    })
    servers.push(server)
    const transport = new HttpTransport(server.address, undefined)
    const snapshot = await transport.snapshot("src")
    const paged = await transport.opsAfter("src", -1)
    expect(snapshot.ops).toEqual(paged)
    expect(snapshot.generation).toBe(0)
    expect(snapshot.maxSeq).toBe(1)
    expect(snapshot.manifest).toMatchObject({
      format: "noonien-shard-snapshot",
      version: 1,
      node: "src",
      generation: 0,
      maxSeq: 1,
      sequenceCount: 2,
    })
    expect(snapshot.manifest?.address).toBe(snapshot.manifest?.compressedSha256)

    const url = `${server.url}/shards/src/snapshot`
    const full = await rawGet(url)
    expect(full.status).toBe(200)
    expect(full.headers["content-encoding"]).toBe("gzip")
    expect(gunzipSync(full.body).toString("utf8")).toContain('"role: analyst"')
    const first = await rawGet(url, { range: "bytes=0-9" })
    expect(first.status).toBe(206)
    expect(first.headers["content-range"]).toBe(`bytes 0-9/${full.body.byteLength}`)
    const rest = await rawGet(url, { range: `bytes=10-${full.body.byteLength - 1}` })
    expect(rest.status).toBe(206)
    expect(Buffer.concat([first.body, rest.body]).equals(full.body)).toBe(true)
  })

  it("uses a snapshot only when advertised and catches up the tail afterwards", async () => {
    const sourceDir = await tempDirectory()
    const sourceLog = new ShardLog(new FileBackend(sourceDir), "src")
    await sourceLog.append([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "role: analyst" },
    ])
    const source = directPeer("src", sourceDir)
    const targetDir = await tempDirectory()
    const target = directPeer("dst", targetDir)
    let snapshotCalled = 0
    class SnapshotTransport extends DirectTransport {
      override info(): Promise<PeerInfoDto> {
        return super.info().then((value) => ({
          ...value,
          capabilities: [DIGEST_CAPABILITY, SNAPSHOTS_CAPABILITY],
        }))
      }
      async snapshot() {
        snapshotCalled += 1
        const ops = await source.store.opsAfter("src", -1)
        return {
          generation: 0,
          maxSeq: 0,
          sha256: "unused",
          length: 1,
          ops: ops.filter((op) => op.seq === 0),
        }
      }
    }
    const result = await syncWith(
      source.membership.self(),
      new SnapshotTransport(source),
      target.store,
      target.membership,
    )
    expect(result.ok).toBe(true)
    expect(snapshotCalled).toBeGreaterThan(0)
    expect((await target.store.opsAfter("src", -1)).map((op) => op.seq)).toEqual([0, 1])

    const target2Dir = await tempDirectory()
    const target2 = directPeer("dst2", target2Dir)
    let rejectedCalls = 0
    class NoSnapshotTransport extends DirectTransport {
      override info(): Promise<PeerInfoDto> {
        return super.info().then((value) => ({ ...value, capabilities: [DIGEST_CAPABILITY] }))
      }
      snapshot(): Promise<never> {
        rejectedCalls += 1
        return Promise.reject(new Error("snapshot must not be called without the capability"))
      }
    }
    const pagedResult = await syncWith(
      source.membership.self(),
      new NoSnapshotTransport(source),
      target2.store,
      target2.membership,
    )
    expect(pagedResult.ok).toBe(true)
    expect(rejectedCalls).toBe(0)
    expect((await target2.store.opsAfter("src", -1)).map((op) => op.seq)).toEqual([0, 1])
  })

  it("round-trips a sealed source through a snapshot into a sealed joiner with its own key", async () => {
    const sourceDir = await tempDirectory()
    const targetDir = await tempDirectory()
    const keyPath = join(sourceDir, "key.txt")
    const { writeFile } = await import("node:fs/promises")
    await writeFile(keyPath, `${Buffer.alloc(32, "s").toString("hex")}\n`)
    const sourceKey = loadSealingKey(keyPath)
    const targetKeyPath = join(targetDir, "key.txt")
    await writeFile(targetKeyPath, `${Buffer.alloc(32, "t").toString("hex")}\n`)
    const targetKey = loadSealingKey(targetKeyPath)
    const sourceBackend = new SealedBackend(new FileBackend(join(sourceDir, "store")), sourceKey)
    const sourceLog = new ShardLog(sourceBackend, "src")
    await sourceLog.append([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "secret: value" },
    ])
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: new ReplicaStore(join(sourceDir, "store"), "obs", undefined, sourceBackend),
      membership: testMembership("obs", "obs:0"),
    })
    servers.push(server)
    const transport = new HttpTransport(server.address, undefined)
    const snapshot = await transport.snapshot("src")
    const raw = await rawGet(`${server.url}/shards/src/snapshot`)
    expect(gunzipSync(raw.body).toString("utf8")).toContain("secret: value")
    const targetBackend = new SealedBackend(new FileBackend(join(targetDir, "store")), targetKey)
    const targetReplica = new ReplicaStore(
      join(targetDir, "store"),
      "dst",
      undefined,
      targetBackend,
    )
    await targetReplica.replace("src", snapshot.ops)
    expect(await targetReplica.opsAfter("src", -1)).toEqual(snapshot.ops)
    const rawTarget = await new FileBackend(join(targetDir, "store")).read("src.jsonl")
    expect(rawTarget ?? "").not.toContain("secret: value")
  })

  it("refreshes a cached peer snapshot when another shard carries a purge marker", async () => {
    const directory = await tempDirectory()
    const backend = new FileBackend(directory)
    const srcLog = new ShardLog(backend, "src")
    await srcLog.append([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "secret: value" },
      { type: "observation.add", entityName: "Ada", content: "role: analyst" },
    ])
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: new ReplicaStore(directory, "obs"),
      membership: testMembership("obs", "obs:0"),
    })
    servers.push(server)
    const url = `${server.url}/shards/src/snapshot`
    const before = await rawGet(url)
    expect(gunzipSync(before.body).toString("utf8")).toContain("secret: value")
    const secret = (await srcLog.read()).find(
      (operation) => operation.type === "observation.add" && operation.content === "secret: value",
    )
    expect(secret).toBeDefined()
    await new ShardLog(backend, "other").append([
      {
        type: "purge.marker",
        markerId: "purge-secret",
        targets: { opIds: [secret?.id ?? ""], digests: [] },
        createdAt: new Date().toISOString(),
      },
    ])
    const after = await rawGet(url)
    const text = gunzipSync(after.body).toString("utf8")
    expect(text).not.toContain("secret: value")
    expect(text).toContain("role: analyst")
  })

  it("excludes purged content from a peer snapshot", async () => {
    const directory = await tempDirectory()
    const env = {
      NOONIEN_BACKEND: "file",
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "src",
    }
    const log = new ShardLog(new FileBackend(directory), "src")
    const graph = new MemoryGraphForTest(log)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: value", "role: analyst"] },
    ])
    await applyForget(env, [{ kind: "observation", entityName: "Ada", content: "secret: value" }])
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: new ReplicaStore(directory, "obs"),
      membership: testMembership("obs", "obs:0"),
    })
    servers.push(server)
    const raw = await rawGet(`${server.url}/shards/src/snapshot`)
    const text = gunzipSync(raw.body).toString("utf8")
    expect(text).not.toContain("secret: value")
    const transport = new HttpTransport(server.address, undefined)
    const snapshot = await transport.snapshot("src")
    expect(
      snapshot.ops.some(
        (operation) =>
          operation.type === "observation.add" && operation.content === "secret: value",
      ),
    ).toBe(false)
    expect(text).toContain("role: analyst")
  })
})

import { MemoryGraph as MemoryGraphForTest } from "../src/graph/graph.js"
