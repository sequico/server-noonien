// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { execFileSync } from "node:child_process"
import { access, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { request as httpsRequest } from "node:https"
import { createServer } from "node:net"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { type GossipHandle, startGossip } from "../../src/gossip/daemon.js"
import { hasPeerKnowledge } from "../../src/gossip/knowledge.js"
import { decodeOperations, encodeOperation } from "../../src/graph/codec.js"
import { foldOperations } from "../../src/graph/fold.js"
import { ShardLog } from "../../src/store/log.js"
import { FileBackend } from "../../src/sync/file.js"
import { shardTypes } from "../support/gossip.js"
import { op } from "../support/operations.js"
import { createTempDirectory } from "../support/tmp.js"

const directories: string[] = []
const handles: GossipHandle[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-daemon-")
  directories.push(directory)
  return directory
}

/** A concrete free port: `startGossip` rejects port 0. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.on("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      if (address === null || typeof address === "string") {
        reject(new Error("could not allocate a port"))
        return
      }
      probe.close(() => resolve(address.port))
    })
  })
}

/** Poll a condition while driving the daemon, so the test never depends on timers. */
async function until(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("condition was not met in time")
}

async function startDaemon(
  node: string,
  directory: string,
  port: number,
  seed: string,
  forgetAfterSeconds?: string,
  overrides: NodeJS.ProcessEnv = {},
  quiet = true,
): Promise<GossipHandle> {
  const handle = await startGossip(
    {
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: node,
      NOONIEN_CONFIG_FILE: "",
      NOONIEND_LISTEN: `127.0.0.1:${port}`,
      NOONIEND_ADVERTISE: `127.0.0.1:${port}`,
      NOONIEND_PEERS: seed,
      NOONIEND_INTERVAL: "3600",
      NOONIEND_PUSH: "false",
      NOONIEND_SUSPECT_AFTER: "1",
      NOONIEND_DEAD_AFTER: "1",
      ...(forgetAfterSeconds === undefined ? {} : { NOONIEND_FORGET_AFTER: forgetAfterSeconds }),
      ...overrides,
    },
    { quiet },
  )
  // Register here, so `afterEach` closes every daemon a test started — a test that closes
  // one itself also removes it from the list first. An unregistered handle leaked its
  // listening socket (and made `handles.splice(indexOf(handle), 1)` remove the wrong one).
  handles.push(handle)
  return handle
}

async function holdsShard(directory: string, node: string, type: string): Promise<boolean> {
  const text = await readFile(join(directory, `${node}.jsonl`), "utf8").catch(() => "")
  return decodeOperations(text).some((op) => op.type === type)
}

/** The durable knowledge file as it is on disk, reserved keys included. */
async function readKnowledge(directory: string): Promise<Record<string, unknown>> {
  const text = await readFile(join(directory, ".nooniend-peers.json"), "utf8").catch(() => "")
  return text === "" ? {} : (JSON.parse(text) as Record<string, unknown>)
}

/** The durable frontier a daemon recorded for one peer: author → greatest sequence held. */
async function recordedFrontier(directory: string, peer: string, author: string): Promise<number> {
  const knowledge = await readKnowledge(directory)
  const state = knowledge[peer] as { shards: Record<string, number> } | undefined
  return state?.shards[author] ?? -1
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()))
  await Promise.all(
    directories
      .splice(0)
      .map((directory) =>
        rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
      ),
  )
})

describe("daemon collection", () => {
  it("announces itself with its knowledge file before its first round", async () => {
    const directory = await tempDirectory()
    const port = await freePort()
    // No discovery source: the point is only that the directory says a daemon owns it, so
    // the server and `noonien compact` refuse to collect without asking it — a daemon that
    // had not completed a round yet used to be invisible.
    await startDaemon("solo", directory, port, "")
    expect(await hasPeerKnowledge(directory)).toBe(true)
  })

  it("does not report its own corrupt shard variants for re-pulling", async () => {
    const directory = await tempDirectory()
    await writeFile(join(directory, "me-import.jsonl"), "corrupt own variant\n")
    await writeFile(join(directory, "peer.jsonl"), "corrupt peer replica\n")
    const output: string[] = []
    const originalWrite = process.stderr.write.bind(process.stderr)
    process.stderr.write = ((chunk: string | Uint8Array) => {
      output.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
      return true
    }) as typeof process.stderr.write
    try {
      const handle = await startDaemon("me", directory, await freePort(), "", undefined, {}, false)
      await handle.syncOnce()
    } finally {
      process.stderr.write = originalWrite
    }
    const rePull = output
      .join("")
      .split("\n")
      .filter((line) => line.includes("re-pulling from owners"))
    expect(rePull.length).toBeGreaterThanOrEqual(1)
    for (const line of rePull) {
      expect(line).toContain("re-pulling from owners: peer")
      expect(line).not.toContain("me-import")
    }
  })

  it("persists peer knowledge recorded by an inbound push on close", async () => {
    const directory = await tempDirectory()
    const handle = await startDaemon("collector", directory, await freePort(), "")
    await handle.syncOnce()
    const pushed = op(
      { type: "entity.create", name: "Zed", entityType: "person" },
      { node: "peer", seq: 0 },
    )
    const response = await fetch(`${handle.url}/shards/peer/ops`, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: `${encodeOperation(pushed)}\n`,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ appended: 1, maxSeq: 0 })
    await handle.close()
    handles.splice(handles.indexOf(handle), 1)
    const knowledge = await readKnowledge(directory)
    expect(knowledge["peer"]).toMatchObject({ shards: { peer: 0 } })
  })

  it("keeps each daemon scope bound to its own graph when a config file exists", async () => {
    const directory = await tempDirectory()
    const port = await freePort()
    const openssl = (args: string[]): void => {
      execFileSync("openssl", args, { cwd: directory, stdio: "ignore" })
    }
    await writeFile(join(directory, "server.ext"), "subjectAltName=IP:127.0.0.1\n")
    await writeFile(join(directory, "client.ext"), "subjectAltName=URI:urn:noonien:scope:alpha\n")
    openssl(["genrsa", "-out", "ca.key", "2048"])
    openssl([
      "req",
      "-x509",
      "-new",
      "-key",
      "ca.key",
      "-days",
      "1",
      "-subj",
      "/CN=noonien-test-ca",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-out",
      "ca.crt",
    ])
    for (const [name, commonName] of [
      ["server", "scoped"],
      ["client", "reader"],
    ] as const) {
      openssl(["genrsa", "-out", `${name}.key`, "2048"])
      openssl([
        "req",
        "-new",
        "-key",
        `${name}.key`,
        "-subj",
        `/CN=${commonName}`,
        "-out",
        `${name}.csr`,
      ])
      openssl([
        "x509",
        "-req",
        "-in",
        `${name}.csr`,
        "-CA",
        "ca.crt",
        "-CAkey",
        "ca.key",
        "-CAcreateserial",
        "-days",
        "1",
        "-extfile",
        `${name}.ext`,
        "-out",
        `${name}.crt`,
      ])
    }
    const certPath = join(directory, "server.crt")
    const keyPath = join(directory, "server.key")
    const caPath = join(directory, "ca.crt")
    const configFile = join(directory, "config.json")
    await writeFile(
      configFile,
      JSON.stringify(
        {
          version: 2,
          nodeId: "scoped",
          dir: directory,
          backend: "file",
          scope: "default",
          daemon: {
            listen: `127.0.0.1:${port}`,
            advertise: `127.0.0.1:${port}`,
            interval: 3600,
            push: false,
            scopes: ["alpha"],
            tls: {
              cert: certPath,
              key: keyPath,
              ca: caPath,
              requireClient: true,
            },
          },
        },
        null,
        2,
      ),
      { encoding: "utf8", mode: 0o600 },
    )
    const alphaDirectory = join(directory, "scopes", "alpha")
    await mkdir(alphaDirectory, { recursive: true })
    await new ShardLog(new FileBackend(alphaDirectory), "scoped").append([
      { type: "entity.create", name: "Alpha", entityType: "t" },
    ])
    const handle = await startGossip({ NOONIEN_CONFIG_FILE: configFile }, { quiet: true })
    handles.push(handle)
    const credentials = {
      ca: await readFile(caPath),
      cert: await readFile(join(directory, "client.crt")),
      key: await readFile(join(directory, "client.key")),
    }
    const metrics = await new Promise<string>((resolve, reject) => {
      const req = httpsRequest(`${handle.url}/metrics?scope=alpha`, credentials, (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
      })
      req.on("error", reject)
      req.end()
    })
    expect(metrics).toContain('noonien_scope_entities{scope="alpha"} 1')
  }, 30_000)

  it("discards every shard variant of a departed node", async () => {
    const directory = await tempDirectory()
    const backend = new FileBackend(directory)
    const variants = ["gone", "gone-import", "gone-restore", "gone-daemon"]
    for (const variant of variants) {
      await backend.append(`${variant}.jsonl`, "")
    }
    const handle = await startDaemon("collector", directory, await freePort(), "", undefined, {
      NOONIEND_DEPARTED: "gone",
    })
    await handle.syncOnce()
    for (const variant of variants) {
      await expect(access(join(directory, `${variant}.jsonl`))).rejects.toThrow()
    }
  })

  it("collects an element a peer that left never saw, keeping one it knew", async () => {
    const directoryA = await tempDirectory()
    const directoryB = await tempDirectory()
    const portA = await freePort()
    const portB = await freePort()
    const a = await startDaemon("ea", directoryA, portA, `127.0.0.1:${portB}`)
    const b = await startDaemon("eb", directoryB, portB, `127.0.0.1:${portA}`)

    // b authors E while a is up, so a receives the create and b learns a knew it.
    await new ShardLog(new FileBackend(directoryB), "eb").append([
      { type: "entity.create", name: "E", entityType: "t" },
    ])
    await until(async () => {
      await b.syncOnce()
      return holdsShard(directoryA, "eb", "entity.create")
    })
    // b must record that a holds b's shard up to the create before a leaves.
    await until(async () => {
      await b.syncOnce()
      return (await recordedFrontier(directoryB, "ea", "eb")) >= 0
    })

    // a goes away. b marks it dead, so collection falls to the knowledge path.
    await a.close()
    handles.splice(handles.indexOf(a), 1)
    await until(async () => {
      await b.syncOnce()
      const peers = (await fetch(`${b.url}/peers`).then((response) => response.json())) as {
        peers: Array<{ node: string; health: string }>
      }
      return peers.peers.some((peer) => peer.node === "ea" && peer.health === "dead")
    })

    // b deletes E and creates then deletes a brand-new element a never received.
    await new ShardLog(new FileBackend(directoryB), "eb").append([
      { type: "entity.delete", name: "E" },
      { type: "entity.create", name: "New", entityType: "t" },
      { type: "entity.delete", name: "New" },
    ])
    // Run rounds until the collection settles: New is gone, E is frozen.
    await until(async () => {
      await b.syncOnce()
      return (
        (await shardTypes(directoryB, "eb")).join(",") ===
        "entity.create,entity.delete,shard.compact"
      )
    })

    // E stays frozen (a knew it; its create is kept as the witness), New is gone.
    expect(await shardTypes(directoryB, "eb")).toEqual([
      "entity.create",
      "entity.delete",
      "shard.compact",
    ])
    expect(foldOperations(await new ShardLog(new FileBackend(directoryB), "eb").read())).toEqual({
      entities: [],
      relations: [],
    })
    const metrics = await fetch(`${b.url}/metrics`).then((response) => response.text())
    expect(metrics).toContain("noonien_gossip_frozen_elements 1")
    expect(metrics).toContain("noonien_gossip_absent_nodes 1")
    expect(metrics).toContain("noonien_gossip_retained_peers 1")
    expect(metrics).toContain('noonien_gossip_absent_seconds{node="ea"}')
  })

  it("retires a peer that went silent, and a later deletion stays frozen", async () => {
    const directoryA = await tempDirectory()
    const directoryB = await tempDirectory()
    const portA = await freePort()
    const portB = await freePort()
    // A one-second retention window, crossed deliberately: a peer is retired once
    // nothing has heard from it for longer than the window. (A peer that is still up
    // keeps refreshing the record, so silence — not a timer on the data — expires it.)
    const a = await startDaemon("ra", directoryA, portA, `127.0.0.1:${portB}`, "1")
    const b = await startDaemon("rb", directoryB, portB, `127.0.0.1:${portA}`, "1")

    // b authors E; a catches up, and b records that a held b's shard up to it.
    await new ShardLog(new FileBackend(directoryB), "rb").append([
      { type: "entity.create", name: "E", entityType: "t" },
    ])
    await until(async () => {
      await b.syncOnce()
      return (await recordedFrontier(directoryB, "ra", "rb")) >= 0
    })

    // a goes away: silence is what retires it, into the durable forms the gate reads.
    await a.close()
    handles.splice(handles.indexOf(a), 1)
    await new Promise((resolve) => setTimeout(resolve, 1100))
    await b.syncOnce()
    const knowledge = await readKnowledge(directoryB)
    expect(knowledge["ra"]).toBeUndefined()
    expect((knowledge["@retired"] as Record<string, number>)["rb"]).toBeGreaterThanOrEqual(0)

    // The deletion happens *after* the retirement — the case a per-element pin computed
    // at expiry would miss. "New" is collected at once; E's tombstone stays, because the
    // retired threshold still covers its creation, so a returning peer's older add is
    // still beaten.
    await new ShardLog(new FileBackend(directoryB), "rb").append([
      { type: "entity.delete", name: "E" },
      { type: "entity.create", name: "New", entityType: "t" },
      { type: "entity.delete", name: "New" },
    ])
    await until(async () => {
      await b.syncOnce()
      return (
        (await shardTypes(directoryB, "rb")).join(",") ===
        "entity.create,entity.delete,shard.compact"
      )
    })
    expect(await shardTypes(directoryB, "rb")).toEqual([
      "entity.create",
      "entity.delete",
      "shard.compact",
    ])
    expect(foldOperations(await new ShardLog(new FileBackend(directoryB), "rb").read())).toEqual({
      entities: [],
      relations: [],
    })

    // The retention is observable, and a retired peer no longer produces a per-round
    // series: that is the work the bound buys, alongside the memory.
    const metrics = await fetch(`${b.url}/metrics`).then((response) => response.text())
    expect(metrics).toContain("noonien_gossip_retired_total 1")
    expect(metrics).toContain("noonien_gossip_retired_authors 1")
    expect(metrics).toContain("noonien_gossip_blankets 0")
    // The bound, in one number: the peer no longer counts as retained at all, so the
    // per-round work and the durable metadata it drove are gone, not merely smaller.
    expect(metrics).toContain("noonien_gossip_retained_peers 0")
    expect(metrics).not.toContain('noonien_gossip_absent_seconds{node="ra"}')
    expect(metrics).not.toContain('noonien_gossip_sync_lag_ops{node="ra",scope="default"}')
    expect(metrics).not.toContain('noonien_gossip_sync_lag_seconds{node="ra",scope="default"}')
    expect(metrics).not.toContain('noonien_gossip_clock_skew_seconds{node="ra",scope="default"}')
  })

  it("collects past a blanket belonging to a revoked peer", async () => {
    const directory = await tempDirectory()
    const port = await freePort()
    await writeFile(
      join(directory, ".nooniend-peers.json"),
      JSON.stringify({ "@blankets": ["gone"] }),
    )
    await new ShardLog(new FileBackend(directory), "rb").append([
      { type: "entity.create", name: "E", entityType: "t" },
    ])
    await new ShardLog(new FileBackend(directory), "rb").append([
      { type: "entity.delete", name: "E" },
    ])
    const handle = await startDaemon("rb", directory, port, "", undefined, {
      NOONIEND_REVOKED: "gone",
    })
    await handle.syncOnce()
    expect(await shardTypes(directory, "rb")).toEqual(["shard.compact"])
    const metrics = await fetch(`${handle.url}/metrics`).then((response) => response.text())
    expect(metrics).toContain("noonien_gossip_blankets 0")
  })

  it("collects while a peer it never exchanged with stays dead", async () => {
    const directoryB = await tempDirectory()
    const portB = await freePort()
    // The peer this closes: a member seeded and then gone, which held no frontier of ours.
    // The gate used to read that as "could hold anything" and freeze every tombstone for
    // ever, so one silent address was enough to stop collection on the whole mesh.
    const b = await startDaemon("ub", directoryB, portB, `ua@127.0.0.1:${await freePort()}`)

    await new ShardLog(new FileBackend(directoryB), "ub").append([
      { type: "entity.create", name: "E", entityType: "t" },
    ])
    await new ShardLog(new FileBackend(directoryB), "ub").append([
      { type: "entity.delete", name: "E" },
    ])
    // Rounds until the peer is dead, so its silence is what the gate is judged on.
    await until(async () => {
      await b.syncOnce()
      const peers = (await fetch(`${b.url}/peers`).then((response) => response.json())) as {
        peers: Array<{ node: string; health: string }>
      }
      return peers.peers.some((peer) => peer.node === "ua" && peer.health === "dead")
    })
    await until(async () => {
      await b.syncOnce()
      return (await shardTypes(directoryB, "ub")).join(",") === "shard.compact"
    })

    // The tombstone is collected: the peer holds nothing this node pushed, and it never
    // folded an element of ours, so nothing it holds can contest the deletion. The fold
    // still reads empty — collection dropped the shadowed operations, not the deletion.
    expect(await shardTypes(directoryB, "ub")).toEqual(["shard.compact"])
    expect(foldOperations(await new ShardLog(new FileBackend(directoryB), "ub").read())).toEqual({
      entities: [],
      relations: [],
    })
    // The tolerated peer is counted, so the trade this makes is visible in /metrics.
    const metrics = await fetch(`${b.url}/metrics`).then((response) => response.text())
    expect(metrics).toContain("noonien_gossip_unreached_peers 1")
    expect(metrics).toContain("noonien_gossip_frozen_elements 0")
    expect(metrics).toContain("noonien_gossip_blankets 0")
  })

  it("keeps the evidence while a peer the round cannot reach suspends the collection", async () => {
    const directoryB = await tempDirectory()
    const portB = await freePort()
    // A configured peer nothing serves: every exchange fails and the peer stays reachable
    // (merely unreachable — not yet dead), so the round **suspends**. A suspended round must
    // drop nothing, including the shadowed create that is the evidence a peer could still
    // contest. `DEAD_AFTER` is deliberately high so the round stays suspended; a peer that is
    // never served removes any dependence on how fast a gracefully closed socket is released.
    const b = await startDaemon(
      "sb",
      directoryB,
      portB,
      `sa@127.0.0.1:${await freePort()}`,
      undefined,
      {
        NOONIEND_DEAD_AFTER: "100",
      },
    )

    await new ShardLog(new FileBackend(directoryB), "sb").append([
      { type: "entity.create", name: "E", entityType: "t" },
    ])
    await new ShardLog(new FileBackend(directoryB), "sb").append([
      { type: "entity.delete", name: "E" },
    ])
    await until(async () => {
      await b.syncOnce()
      const peers = (await fetch(`${b.url}/peers`).then((response) => response.json())) as {
        peers: Array<{ node: string; health: string }>
      }
      return peers.peers.some((peer) => peer.node === "sa" && peer.health !== "alive")
    })

    // E stays frozen: the create survives as the evidence a suspended round must not prune, so
    // the tombstone is never collected while that peer is off the mesh.
    expect(await shardTypes(directoryB, "sb")).toEqual(["entity.create", "entity.delete"])
    const metrics = await fetch(`${b.url}/metrics`).then((response) => response.text())
    expect(metrics).toContain("noonien_gossip_frozen_elements 1")
  })
})
