// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdtemp, rm } from "node:fs/promises"
import { createServer, get as httpGet } from "node:http"
import type { AddressInfo } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { afterEach, describe, expect, it } from "vitest"
import { BlobStore } from "../../src/blobs.js"
import { bucketOf, DIGEST_BUCKETS } from "../../src/gossip/digest.js"
import { syncWith } from "../../src/gossip/exchange.js"
import { PeerKnowledge } from "../../src/gossip/knowledge.js"
import type { Membership } from "../../src/gossip/membership.js"
import { PROTOCOL_VERSION, V2_CAPABILITIES } from "../../src/gossip/protocol.js"
import { ReplicaStore } from "../../src/gossip/replica.js"
import {
  buildSyncView,
  type GossipServer,
  type GossipServerOptions,
  startGossipServer,
} from "../../src/gossip/server.js"
import { HttpTransport } from "../../src/gossip/transport.js"
import { encodeOperation } from "../../src/graph/codec.js"
import { foldOperations } from "../../src/graph/fold.js"
import type { Operation, OperationDraft } from "../../src/graph/operations.js"
import { Metrics } from "../../src/metrics.js"
import { ShardLog } from "../../src/store/log.js"
import { FileBackend } from "../../src/sync/file.js"
import { MemoryBackend } from "../../src/sync/memory.js"
import { testMembership } from "../support/gossip.js"
import { op, T1 } from "../support/operations.js"
import { ownValue } from "../support/properties.js"

const A_DRAFTS: OperationDraft[] = [
  { type: "entity.create", name: "Ada", entityType: "person" },
  { type: "observation.add", entityName: "Ada", content: "math" },
]

const B_DRAFTS: OperationDraft[] = [
  { type: "entity.create", name: "Alan", entityType: "person" },
  { type: "relation.add", from: "Ada", to: "Alan", relationType: "colleague" },
]

interface Node {
  readonly node: string
  readonly directory: string
  readonly store: ReplicaStore
  readonly membership: Membership
  readonly server: GossipServer
  readonly address: string
  readonly url: string
}

const directories: string[] = []
const servers: GossipServer[] = []

async function newNode(node: string, extra: Partial<GossipServerOptions> = {}): Promise<Node> {
  const directory = await mkdtemp(join(tmpdir(), "noonien-http-"))
  directories.push(directory)
  const store = new ReplicaStore(directory, node)
  const membership = testMembership(node, `${node}:0`)
  const server = await startGossipServer({
    host: "127.0.0.1",
    port: 0,
    tls: undefined,
    replica: store,
    membership,
    ...extra,
  })
  servers.push(server)
  return {
    node,
    directory,
    store,
    membership,
    server,
    address: server.address,
    url: server.url,
  }
}

async function author(node: Node, drafts: readonly OperationDraft[]): Promise<void> {
  await new ShardLog(new FileBackend(node.directory), node.node).append(drafts)
}

function allOps(node: Node): Promise<Operation[]> {
  return node.store.allOps()
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })))
})

describe("gossip HTTP service", () => {
  it("serves info, membership and shards", async () => {
    const node = await newNode("ai")
    await author(node, A_DRAFTS)
    const transport = new HttpTransport(node.address, undefined)
    expect(await transport.info()).toEqual({
      node: "ai",
      address: "ai:0",
      version: 1,
      protocol: PROTOCOL_VERSION,
      capabilities: [...V2_CAPABILITIES],
      scopes: ["default"],
      now: expect.any(Number),
    })
    expect(await transport.membership()).toEqual([{ node: "ai", address: "ai:0", version: 1 }])
    expect(await transport.shards()).toEqual([{ node: "ai", count: 2, maxSeq: 1, generation: 0 }])
    expect((await transport.opsAfter("ai", 0)).map((op) => op.seq)).toEqual([1])
  })

  it("refuses an invalid after cursor on a shard route", async () => {
    const node = await newNode("ai")
    await author(node, A_DRAFTS)
    for (const after of ["junk", "1.5", "Infinity", "-2", ""]) {
      const response = await fetch(`${node.url}/shards/ai/ops?after=${encodeURIComponent(after)}`)
      expect(response.status).toBe(400)
    }
  })

  it("answers 416 for a malformed Range header and serves suffix and clipped ranges on a blob", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-http-blob-"))
    directories.push(directory)
    const replica = new ReplicaStore(directory, "ai")
    const membership = testMembership("ai", "ai:0")
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      membership,
      scopes: ["default"],
      scopeData: () => ({ replica, backend: new FileBackend(directory) }),
    })
    servers.push(server)
    const meta = await new BlobStore(new FileBackend(directory)).put(
      new TextEncoder().encode("hello"),
      "text/plain",
    )
    const url = `${server.url}/blobs/${meta.hash}`
    const response = await fetch(url, { headers: { range: "bytes=bad" } })
    expect(response.status).toBe(416)
    expect(await response.json()).toEqual({ error: "unsupported range" })
    const suffix = await fetch(url, { headers: { range: "bytes=-2" } })
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get("content-range")).toBe("bytes 3-4/5")
    expect(await suffix.text()).toBe("lo")
    const clipped = await fetch(url, { headers: { range: "bytes=2-99" } })
    expect(clipped.status).toBe(206)
    expect(clipped.headers.get("content-range")).toBe("bytes 2-4/5")
    expect(await clipped.text()).toBe("llo")
  })

  it("reconciles transaction tags after purge filtering on the ops route", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-ops-purge-"))
    directories.push(directory)
    const log = new ShardLog(new FileBackend(directory), "src")
    await log.append(A_DRAFTS)
    const observation = (await log.read()).find((entry) => entry.type === "observation.add")
    expect(observation).toBeDefined()
    await log.append([
      {
        type: "purge.marker",
        markerId: "m1",
        targets: { opIds: [observation?.id ?? ""], digests: [] },
        createdAt: T1,
      },
    ])
    const replica = new ReplicaStore(directory, "obs")
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      membership: testMembership("obs", "obs:0"),
      scopes: ["default"],
      scopeData: () => ({ replica, backend: new FileBackend(directory) }),
    })
    servers.push(server)
    const pulled = await new HttpTransport(server.address, undefined).opsAfter("src", -1)
    expect(pulled.find((entry) => entry.type === "entity.create")?.tx).toBeUndefined()
    expect(foldOperations(pulled)).toEqual({
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
      relations: [],
    })
  })

  it("rejects a pushed body with malformed operation lines", async () => {
    const node = await newNode("ai")
    const entry = op(
      { type: "entity.create", name: "Ada", entityType: "person" },
      { node: "z600", seq: 0 },
    )
    const response = await fetch(`http://${node.address}/shards/z600/ops`, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: `${encodeOperation(entry)}\n{not json\n`,
    })
    expect(response.status).toBe(400)
    expect(await node.store.allOps()).toEqual([])
  })

  it("keeps prototype-named shards in the sync view", async () => {
    const backend = new MemoryBackend()
    const replica = new ReplicaStore("unused", "ai", undefined, backend)
    await replica.receive("__proto__", [
      op(
        { type: "entity.create", name: "Ada", entityType: "person" },
        { node: "__proto__", seq: 0, ts: T1 },
      ),
    ])
    const membership = testMembership("ai", "ai:0")
    membership.merge([{ node: "peer", address: "peer:1", version: 1 }])
    const view = await buildSyncView(
      { host: "127.0.0.1", port: 0, tls: undefined, replica, membership },
      "default",
      { replica },
    )
    const shards = view.peers.find((peer) => peer.node === "peer")?.shards
    expect(Object.hasOwn(shards ?? {}, "__proto__")).toBe(true)
    expect(ownValue(shards, "__proto__")).toEqual({ ackedSeq: -1, localMaxSeq: 0, lag: 1 })
  })

  it("lists only peers serving the requested scope as sync blockers", async () => {
    const backend = new MemoryBackend()
    const replica = new ReplicaStore("unused", "ai", undefined, backend)
    const membership = testMembership("ai", "ai:0")
    membership.merge([
      {
        node: "default-peer",
        address: "default-peer:1",
        version: 1,
        capabilities: ["v2", "scopes"],
        scopes: ["default"],
      },
      {
        node: "team-peer",
        address: "team-peer:1",
        version: 1,
        capabilities: ["v2", "scopes"],
        scopes: ["team"],
      },
    ])
    const view = await buildSyncView(
      {
        host: "127.0.0.1",
        port: 0,
        tls: undefined,
        replica,
        membership,
        scopes: ["default", "team"],
      },
      "team",
      { replica },
    )
    expect(view.blockers).toEqual(["team-peer"])
    expect(view.peers.map((peer) => peer.node)).toEqual(["team-peer"])
    const defaultView = await buildSyncView(
      {
        host: "127.0.0.1",
        port: 0,
        tls: undefined,
        replica,
        membership,
        scopes: ["default", "team"],
      },
      "default",
      { replica },
    )
    expect(defaultView.blockers).toEqual(["default-peer"])
    expect(defaultView.peers.map((peer) => peer.node)).toEqual(["default-peer"])
  })

  it("says so when a page cannot carry one operation, instead of a silent stall", async () => {
    const node = await newNode("ai")
    await author(node, [
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "x".repeat(1_000_000) },
    ])
    // The client's response cap is far below one operation, so a page truncates inside it and
    // carries no newline: without a refusal this shard would never be pulled at all.
    const transport = new HttpTransport(node.address, undefined, 10_000, undefined, 1024)
    await expect(transport.opsAfter("ai", -1)).rejects.toThrow(/page budget/)
  })

  it("does not revive a dead peer on a header alone", async () => {
    // A header is a claim, not proof. Reviving on one let any host that could open a
    // socket keep a member alive for good, and a peer that no longer answers then
    // stays *reachable* while no round can cover it — which holds collection open
    // mesh-wide. A peer that really is back is revived by the round that reaches it.
    const ai = await newNode("ai")
    ai.membership.merge([{ node: "z600", address: "z600:9999", version: 1 }])
    for (let attempt = 0; attempt < 6; attempt += 1) {
      ai.membership.recordFailure("z600")
    }
    expect(ai.membership.healthOf("z600")).toBe("dead")

    const zToAi = new HttpTransport(ai.address, undefined, 10_000, undefined, undefined, {
      node: "z600",
      address: "z600:9999",
      version: 1,
    })
    await zToAi.info()
    expect(ai.membership.healthOf("z600")).toBe("dead")
  })

  it("offers a hostname announcer as a candidate on the host the request came from", async () => {
    const proposed: string[] = []
    const ai = await newNode("ai", { inboundCandidate: (address) => proposed.push(address) })
    const zToAi = new HttpTransport(ai.address, undefined, 10_000, undefined, undefined, {
      node: "z600",
      address: "peer.example:49778",
      version: 1,
    })
    await zToAi.info()
    expect(proposed).toEqual(["127.0.0.1:49778"])
  })

  it("offers an unknown announcer as a candidate built from where it came from", async () => {
    const proposed: string[] = []
    const ai = await newNode("ai", { inboundCandidate: (address) => proposed.push(address) })
    expect(ai.membership.known().map((entry) => entry.node)).toEqual(["ai"])

    // A peer enters the mesh from `/info`, a seed or a gossiped list — never from the
    // headers of a request: neither the id nor the version it announces is adopted. An
    // unknown caller is offered as a discovery candidate instead, which the daemon
    // confirms on `/info`. The candidate keeps the host the request came from, so the
    // address a stranger announces for another host is not even probed.
    for (const announce of [
      { node: "Z600", address: "127.0.0.1:9999", version: 7 },
      { node: "Z600", address: "169.254.169.254:80", version: 7 },
      { node: "Z600", address: "127.0.0.1:9999/path", version: 7 },
      { node: "Z600", address: "127.0.0.1:0", version: 7 },
    ]) {
      const zToAi = new HttpTransport(ai.address, undefined, 10_000, undefined, undefined, announce)
      await zToAi.info()
    }
    expect(ai.membership.known().map((entry) => entry.node)).toEqual(["ai"])
    expect(ai.membership.contactable().map((entry) => entry.node)).toEqual([])
    expect(proposed).toEqual(["127.0.0.1:9999"])

    // A caller that is already a peer proposes nothing: it is in the set. Without a
    // certificate its headers refresh nothing either — a claim is not a peer's news —
    // so the entry its own gossip or `/info` brought is what stands.
    ai.membership.merge([{ node: "Z600", address: "z600:9999", version: 1 }])
    proposed.length = 0
    const known = new HttpTransport(ai.address, undefined, 10_000, undefined, undefined, {
      node: "Z600",
      address: "z600:9999",
      version: 2,
    })
    await known.info()
    expect(proposed).toEqual([])
    expect(ai.membership.known().find((entry) => entry.node === "Z600")?.version).toBe(1)
  })

  it("does not adopt a peer announcing an unsafe node id", async () => {
    const ai = await newNode("ai")
    const zToAi = new HttpTransport(ai.address, undefined, 10_000, undefined, undefined, {
      node: "../evil",
      address: "127.0.0.1:9999",
      version: 7,
    })
    await zToAi.info()
    expect(ai.membership.known().map((entry) => entry.node)).toEqual(["ai"])
  })

  it("serves health, peers, status and the folded graph", async () => {
    const node = await newNode("ai")
    await author(node, A_DRAFTS)
    node.membership.merge([{ node: "z600", address: "z600:9999", version: 1 }])
    for (let attempt = 0; attempt < 3; attempt += 1) {
      node.membership.recordFailure("z600")
    }
    const get = async (path: string): Promise<unknown> =>
      (await fetch(`http://${node.address}${path}`)).json()

    expect(await get("/health")).toEqual({ status: "ok" })
    expect(await get("/peers")).toEqual({
      peers: [
        { node: "ai", address: "ai:0", version: 1, health: "alive" },
        { node: "z600", address: "z600:9999", version: 1, health: "suspect" },
      ],
    })
    expect(await get("/status")).toMatchObject({
      node: "ai",
      version: 1,
      protocol: PROTOCOL_VERSION,
      shards: 1,
      peers: { total: 1, alive: 0, suspect: 1, dead: 0 },
    })
    const graph = (await get("/graph")) as { entities: Array<{ name: string }> }
    expect(graph.entities.map((entity) => entity.name)).toEqual(["Ada"])
  })

  it("serves the shard digest and its buckets", async () => {
    const node = await newNode("ai")
    await author(node, A_DRAFTS)
    const transport = new HttpTransport(node.address, undefined)
    const digest = await transport.digest()
    expect(digest.buckets).toHaveLength(DIGEST_BUCKETS)
    const index = bucketOf("ai")
    expect(await transport.digestBuckets([index])).toEqual([
      { node: "ai", count: 2, maxSeq: 1, generation: 0 },
    ])
    expect(await transport.digestBuckets([(index + 1) % DIGEST_BUCKETS])).toEqual([])
  })

  it("rejects a malformed digest bucket list", async () => {
    const node = await newNode("ai")
    for (const query of ["9999", "", "1,notanumber", "1,,2"]) {
      const response = await fetch(`http://${node.address}/shards/digest?buckets=${query}`)
      expect(response.status).toBe(400)
    }
  })

  it("converges two nodes through the digest path", async () => {
    const ai = await newNode("ai")
    const z600 = await newNode("z600")
    await author(ai, A_DRAFTS)
    await author(z600, B_DRAFTS)

    const aiToZ = new HttpTransport(z600.address, undefined)
    const zToAi = new HttpTransport(ai.address, undefined)
    const zEntry = { node: "z600", address: z600.address, version: 1 }
    const aiEntry = { node: "ai", address: ai.address, version: 1 }
    for (let round = 0; round < 2; round += 1) {
      await syncWith(zEntry, aiToZ, ai.store, ai.membership, { digestMinShards: 1 })
      await syncWith(aiEntry, zToAi, z600.store, z600.membership, { digestMinShards: 1 })
    }

    const aiOps = await allOps(ai)
    const zOps = await allOps(z600)
    expect(new Set(aiOps.map((op) => op.id))).toEqual(new Set(zOps.map((op) => op.id)))
    expect(foldOperations(aiOps)).toEqual(foldOperations(zOps))
  })

  it("accepts pushed operations into a peer's replica", async () => {
    const node = await newNode("ai")
    const source = await mkdtemp(join(tmpdir(), "noonien-src-"))
    directories.push(source)
    await new ShardLog(new FileBackend(source), "z600").append(A_DRAFTS.slice(0, 1))
    const ops = await new ShardLog(new FileBackend(source), "z600").read()
    const transport = new HttpTransport(node.address, undefined)
    await transport.pushOps("z600", ops)
    expect(await transport.shards()).toEqual([{ node: "z600", count: 1, maxSeq: 0, generation: 0 }])
    const received = await transport.opsAfter("z600", -1)
    const names = received.flatMap((op) => (op.type === "entity.create" ? [op.name] : []))
    expect(names).toEqual(["Ada"])
  })

  it("records what an inbound pusher holds", async () => {
    // The gap this closes: the pusher authored what it pushed, so it holds those
    // operations even if it never answers again. Recorded here, the elements it delivered
    // stay frozen; without the record they read as uncontested the moment the pusher is
    // gone, and a pusher outside the membership would gate nothing at all.
    const directory = await mkdtemp(join(tmpdir(), "noonien-knowledge-"))
    directories.push(directory)
    const knowledge = await PeerKnowledge.load(join(directory, ".nooniend-peers.json"))
    const node = await newNode("ai", { knowledge })
    const source = await mkdtemp(join(tmpdir(), "noonien-src-"))
    directories.push(source)
    await new ShardLog(new FileBackend(source), "z600").append(A_DRAFTS.slice(0, 1))
    const ops = await new ShardLog(new FileBackend(source), "z600").read()
    expect(knowledge.frontier("z600")).toBeUndefined()

    await new HttpTransport(node.address, undefined).pushOps("z600", ops)
    expect(knowledge.frontier("z600")).toEqual(new Map([["z600", 0]]))
  })

  it("attributes a pushed one-off shard to the node that owns it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-knowledge-variant-"))
    directories.push(directory)
    const knowledge = await PeerKnowledge.load(join(directory, ".nooniend-peers.json"))
    const node = await newNode("ai", { knowledge })
    const source = await mkdtemp(join(tmpdir(), "noonien-src-variant-"))
    directories.push(source)
    await new ShardLog(new FileBackend(source), "z600-import").append(A_DRAFTS.slice(0, 1))
    const ops = await new ShardLog(new FileBackend(source), "z600-import").read()
    const transport = new HttpTransport(node.address, undefined, 10_000, undefined, undefined, {
      node: "z600",
      address: "z600:49778",
      version: 1,
    })
    await transport.pushOps("z600-import", ops)
    expect(knowledge.frontier("z600")).toEqual(new Map([["z600-import", 0]]))
    expect(knowledge.frontier("z600-import")).toBeUndefined()
  })

  it("does not lift a peer's blanket on a duplicate push", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-knowledge-blanket-"))
    directories.push(directory)
    const knowledge = await PeerKnowledge.load(join(directory, ".nooniend-peers.json"))
    const entry = op(
      { type: "entity.create", name: "Ada", entityType: "person" },
      { ts: T1, node: "z600", seq: 0 },
    )
    knowledge.record("z600", new Map([["z600", 0]]), 1)
    knowledge.blanket("z600")
    knowledge.forget("z600")
    const node = await newNode("ai", { knowledge })
    await node.store.receive("z600", [entry])
    await new HttpTransport(node.address, undefined).pushOps("z600", [entry])
    expect(knowledge.blanketCount()).toBe(1)
    expect(knowledge.nodes()).toEqual([])
  })

  it("rejects a pushed body that is not valid UTF-8", async () => {
    const node = await newNode("ai")
    const response = await fetch(`http://${node.address}/shards/z600/ops`, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: new Uint8Array([0xff, 0xfe, 0x0a]),
    })
    expect(response.status).toBe(400)
    expect(await node.store.allOps()).toEqual([])
  })

  it("rejects a compressed snapshot whose decompressed body exceeds the response limit", async () => {
    const bomb = gzipSync(Buffer.alloc(2048, 0x30))
    expect(bomb.byteLength).toBeLessThan(1024)
    const server = createServer((_request, response) => {
      response.writeHead(200, {
        "content-type": "application/x-ndjson",
        "content-encoding": "gzip",
      })
      response.end(bomb)
    })
    await new Promise<void>((resolve, reject) => {
      server.on("error", reject)
      server.listen(0, "127.0.0.1", () => resolve())
    })
    const port = (server.address() as AddressInfo).port
    try {
      const transport = new HttpTransport(`127.0.0.1:${port}`, undefined, 10_000, undefined, 1024)
      await expect(transport.snapshot("z600")).rejects.toThrow(/decompressed limit/)
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    }
  })

  it("does not record peer knowledge for an empty push to an absent shard", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-knowledge-empty-"))
    directories.push(directory)
    const knowledge = await PeerKnowledge.load(join(directory, ".nooniend-peers.json"))
    const node = await newNode("ai", { knowledge })
    const response = await fetch(`http://${node.address}/shards/invented/ops`, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: "",
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ appended: 0, maxSeq: -1 })
    expect(knowledge.nodes()).toEqual([])
    expect(await node.store.list()).toEqual([])
  })

  it("converges two nodes over real HTTP", async () => {
    const ai = await newNode("ai")
    const z600 = await newNode("z600")
    await author(ai, A_DRAFTS)
    await author(z600, B_DRAFTS)

    const aiToZ = new HttpTransport(z600.address, undefined)
    const zToAi = new HttpTransport(ai.address, undefined)
    const zEntry = { node: "z600", address: z600.address, version: 1 }
    const aiEntry = { node: "ai", address: ai.address, version: 1 }
    for (let round = 0; round < 2; round += 1) {
      await syncWith(zEntry, aiToZ, ai.store, ai.membership)
      await syncWith(aiEntry, zToAi, z600.store, z600.membership)
    }

    const aiOps = await allOps(ai)
    const zOps = await allOps(z600)
    expect(new Set(aiOps.map((op) => op.id))).toEqual(new Set(zOps.map((op) => op.id)))
    expect(aiOps).toHaveLength(4)
    expect(foldOperations(aiOps)).toEqual(foldOperations(zOps))
  })

  it("rejects pushed operations that belong to another node", async () => {
    const node = await newNode("ai")
    const foreign = op(
      { type: "entity.create", name: "X", entityType: "t" },
      {
        ts: T1,
        node: "other",
        seq: 0,
      },
    )
    const response = await fetch(`http://${node.address}/shards/z600/ops`, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: `${encodeOperation(foreign)}\n`,
    })
    expect(response.status).toBe(400)
  })

  it("refuses a push for the local node's own shard", async () => {
    const node = await newNode("ai")
    for (const shard of ["ai", "ai-import", "ai-restore", "ai-daemon"]) {
      const own = op(A_DRAFTS[0] as OperationDraft, { ts: T1, node: shard, seq: 9 })
      const response = await fetch(`http://${node.address}/shards/${shard}/ops`, {
        method: "POST",
        headers: { "content-type": "application/x-ndjson" },
        body: `${encodeOperation(own)}\n`,
      })
      expect(response.status).toBe(403)
      expect(((await response.json()) as { error: string }).error).toContain("own shard")
    }
  })

  it("refuses a new shard once the store is at its ceiling", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-cap-"))
    directories.push(directory)
    // A ceiling of two shards, so the refusal is reachable without ten thousand files.
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: new ReplicaStore(directory, "ai", 2),
      membership: testMembership("ai", "ai:0"),
    })
    servers.push(server)
    const push = async (node: string): Promise<number> => {
      const entry = op(
        { type: "entity.create", name: "X", entityType: "t" },
        {
          ts: T1,
          node,
          seq: 0,
        },
      )
      const response = await fetch(`http://${server.address}/shards/${node}/ops`, {
        method: "POST",
        headers: { "content-type": "application/x-ndjson" },
        body: `${encodeOperation(entry)}\n`,
      })
      return response.status
    }

    expect(await push("z600")).toBe(200)
    expect(await push("lenovo")).toBe(200)
    // At the ceiling: a node id nobody invented yet is refused with a status the
    // peer can act on, and a shard already held keeps accepting more operations.
    expect(await push("mail-greensley")).toBe(507)
    expect(await push("z600")).toBe(200)
  })

  it("rejects a pushed body over the cap without buffering it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-body-"))
    directories.push(directory)
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: new ReplicaStore(directory, "ai"),
      membership: testMembership("ai", "ai:0"),
      maxBodyBytes: 1024,
    })
    servers.push(server)
    const entry = op(
      { type: "entity.create", name: "X", entityType: "t" },
      {
        ts: T1,
        node: "z600",
        seq: 0,
      },
    )
    const body = `${encodeOperation(entry)}\n`
    const post = (payload: string | ReadableStream<Uint8Array>): Promise<Response> =>
      fetch(`http://${server.address}/shards/z600/ops`, {
        method: "POST",
        headers: { "content-type": "application/x-ndjson" },
        body: payload,
        duplex: "half",
      })

    // Under the cap: accepted. A string body declares its length, so this covers the
    // declared check too.
    expect((await post(body)).status).toBe(200)
    // Over the cap, streamed with no declared length: refused while reading, so the
    // buffer never grows past the cap and nothing is written.
    const over = await post(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body.repeat(8)))
          controller.close()
        },
      }),
    )
    expect(over.status).toBe(413)
    expect(await new HttpTransport(server.address, undefined).shards()).toEqual([
      { node: "z600", count: 1, maxSeq: 0, generation: 0 },
    ])
  })

  it("refuses to fold more operations on /graph than the ceiling allows", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-graph-"))
    directories.push(directory)
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: new ReplicaStore(directory, "ai"),
      membership: testMembership("ai", "ai:0"),
      maxGraphOps: 1,
    })
    servers.push(server)
    await new ShardLog(new FileBackend(directory), "ai").append(A_DRAFTS)
    const refused = await fetch(`http://${server.address}/graph`)
    expect(refused.status).toBe(413)
    expect(((await refused.json()) as { error: string }).error).toContain("2 operations")

    const served = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: new ReplicaStore(directory, "ai"),
      membership: testMembership("ai", "ai:0"),
      maxGraphOps: 2,
    })
    servers.push(served)
    expect((await fetch(`http://${served.address}/graph`)).status).toBe(200)
  })

  it("rejects an unsupported method on the operations route", async () => {
    const node = await newNode("ai")
    const response = await fetch(`http://${node.address}/shards/ai/ops`, { method: "PUT" })
    expect(response.status).toBe(405)
  })

  it("rejects a node id that would escape the shard directory", async () => {
    const node = await newNode("ai")
    for (const segment of ["%2e%2e%2f%2e%2e%2fetc", "a%2Fb", "a..b"]) {
      const response = await fetch(`http://${node.address}/shards/${segment}/ops`)
      expect(response.status).toBe(400)
    }
  })

  it("rejects a node id with malformed percent-encoding as a client error", async () => {
    const node = await newNode("ai")
    const response = await fetch(`http://${node.address}/shards/%zz/ops`)
    expect(response.status).toBe(400)
  })

  it("stops buffering a peer response that exceeds the cap", async () => {
    const node = await newNode("ai")
    await author(node, A_DRAFTS)
    const transport = new HttpTransport(node.address, undefined, 10_000, undefined, 8)
    await expect(transport.shards()).rejects.toThrow(/exceeds/)
  })

  it("pulls a shard larger than the response cap in several pages", async () => {
    const node = await newNode("ai")
    const additions: OperationDraft[] = Array.from({ length: 2000 }, (_, index) => ({
      type: "observation.add",
      entityName: "E",
      content: `value-${index}-${"x".repeat(60)}`,
    }))
    await author(node, [{ type: "entity.create", name: "E", entityType: "t" }, ...additions])
    // A page budget far below the shard size, so the pull must page.
    const transport = new HttpTransport(node.address, undefined, 10_000, undefined, 40_000)
    const ops = await transport.opsAfter("ai", -1)
    expect(ops).toHaveLength(2001)
    expect(ops.map((entry) => entry.seq)).toEqual(Array.from({ length: 2001 }, (_, i) => i))
  })

  it("stops streaming an aborted shard response instead of waiting for drain", async () => {
    const node = await newNode("ai", { drainTimeoutMs: 5_000 })
    await author(node, [
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "x".repeat(8_000_000) },
    ])
    await new Promise<void>((resolve) => {
      const request = httpGet(`http://${node.address}/shards/ai/ops`, (response) => {
        response.pause()
        setTimeout(() => {
          response.destroy()
          resolve()
        }, 150)
      })
      request.on("error", () => resolve())
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await expect(
      Promise.race([
        node.server.close().then(() => "closed"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timed out"), 1_000)),
      ]),
    ).resolves.toBe("closed")
  })

  it("filters purged operations from the folded graph", async () => {
    const node = await newNode("ai")
    await author(node, A_DRAFTS)
    const before = await node.store.allOps()
    await author(node, [
      {
        type: "purge.marker",
        markerId: "purge-graph",
        targets: { opIds: before.map((entry) => entry.id), digests: [] },
        createdAt: T1,
      },
    ])
    const response = await fetch(`http://${node.address}/graph`)
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ entities: [], relations: [] })
    const ops = await fetch(`http://${node.address}/shards/ai/ops?after=-1`).then((res) =>
      res.text(),
    )
    expect(ops).not.toContain("Ada")
  })

  it("refuses operations from a revoked node", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-revoked-"))
    directories.push(directory)
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: new ReplicaStore(directory, "ai"),
      membership: testMembership("ai", "ai:0"),
      revoked: new Set(["z600"]),
    })
    servers.push(server)
    const entry = op(
      { type: "entity.create", name: "X", entityType: "t" },
      { ts: T1, node: "z600", seq: 0 },
    )
    const response = await fetch(`http://${server.address}/shards/z600/ops`, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: `${encodeOperation(entry)}\n`,
    })
    expect(response.status).toBe(403)
  })

  it("serves Prometheus metrics and the stable watermark", async () => {
    const metrics = new Metrics()
    metrics.counter("noonien_test_total", "A test counter", 2)
    const directory = await mkdtemp(join(tmpdir(), "noonien-metrics-"))
    directories.push(directory)
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: new ReplicaStore(directory, "ai"),
      membership: testMembership("ai", "ai:0"),
      metrics,
      watermark: () => ({ ai: 0 }),
    })
    servers.push(server)
    const metricsText = await fetch(`http://${server.address}/metrics`).then((res) => res.text())
    expect(metricsText).toContain("# TYPE noonien_test_total counter")
    expect(metricsText).toContain("noonien_test_total 2")
    const watermark = await fetch(`http://${server.address}/watermark`).then((res) => res.json())
    expect(watermark).toEqual({ ai: 0 })
  })
})
