// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createImportGraph, createMemoryGraph } from "../src/config.js"
import { readAllExportMarkers, writeExportMarker } from "../src/export-store.js"
import {
  applyForget,
  applyPendingPurgeMarkers,
  enforceRetentionForGraph,
  forgetStatusFor,
} from "../src/forget.js"
import { decodeOperations } from "../src/graph/codec.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { collectPurgeState, isOperationPurged, purgeAckKey } from "../src/graph/purge.js"
import { healthFor } from "../src/health.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-forget-")
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("F18 verified deletion and retention", () => {
  it("erases an observation, writes an opaque marker and ack, and scrubs the author shard", async () => {
    const directory = await tempDirectory()
    const env = {
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_GC: "true",
    }
    const graph = createMemoryGraph(env)
    await graph.createEntities([
      {
        name: "Ada",
        entityType: "person",
        observations: ["secret: top-secret", "public: ok"],
      },
      { name: "Anna", entityType: "person", observations: ["secret: top-secret-long"] },
    ])
    await graph.setObservations([
      {
        entityName: "Ada",
        key: "secret",
        value: "top-secret",
        source: "private-source",
      },
    ])
    const before = await graph.readGraph()
    const fileBackend = new FileBackend(directory)
    await fileBackend.putObject(
      "quarantine/n1.jsonl.1.corrupt",
      new TextEncoder().encode("secret: top-secret\n"),
      undefined,
    )
    const report = await applyForget(env, [{ kind: "content", content: "secret: top-secret" }])
    expect(await fileBackend.listObjects("quarantine/")).toEqual([])
    expect(report.status).toBe("complete")
    expect(report.scrubbed).toBeGreaterThan(0)
    expect(report.redacted).toBeGreaterThan(0)

    const after = await graph.readGraph()
    expect(after.entities.find((entity) => entity.name === "Ada")?.observations).toEqual([
      "public: ok",
    ])
    expect(after.entities.find((entity) => entity.name === "Anna")?.observations).toEqual([
      "secret: top-secret-long",
    ])
    expect(before.entities).toHaveLength(2)

    const baseText = await readFile(join(directory, "n1.jsonl"), "utf8").catch(() => "")
    expect(baseText).not.toContain('"secret: top-secret"')
    const daemonText = await readFile(join(directory, "n1-daemon.jsonl"), "utf8").catch(() => "")
    expect(daemonText).not.toContain('"secret: top-secret"')
    expect(daemonText).not.toContain("private-source")
    const ops = [
      ...(await new ShardLog(new FileBackend(directory), "n1").read()),
      ...(await new ShardLog(new FileBackend(directory), "n1-daemon").read()),
    ]
    const marker = ops.find((op) => op.type === "purge.marker")
    expect(marker).toBeDefined()
    expect(JSON.stringify(marker)).not.toContain('"secret: top-secret"')
    expect(ops.some((op) => op.type === "purge.ack" && op.ackingNode === "n1")).toBe(true)
    expect(ops.some((op) => op.type === "purge.redacted")).toBe(true)
  })

  it("keeps purged operations out of GraphView.ops while raw operations stay available", async () => {
    const directory = await tempDirectory()
    const graph = new MemoryGraph(new ShardLog(new FileBackend(directory), "n1"))
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: ["secret: x"] }])
    const observation = (await graph.readOperations()).find(
      (entry) => entry.type === "observation.add",
    )
    expect(observation).toBeDefined()
    await graph.appendDrafts([
      {
        type: "purge.marker",
        markerId: "m1",
        targets: { opIds: [observation?.id ?? ""], digests: [] },
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ])
    const view = await graph.readView()
    expect(view.ops).toEqual(view.visibleOps)
    expect(view.ops.some((entry) => entry.id === observation?.id)).toBe(false)
    expect(view.rawOps.some((entry) => entry.id === observation?.id)).toBe(true)
    const health = await healthFor(graph, { view })
    expect(health.cost.operationCount).toBe(view.ops.length)
  })

  it("matches entity names exactly rather than by substring", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([
      {
        name: "Ann",
        entityType: "person",
        observations: ["Ann owns this", "shared: fact"],
      },
      {
        name: "Anna",
        entityType: "person",
        observations: ["Anna owns this", "shared: fact"],
      },
    ])
    await applyForget(env, [{ kind: "entity", name: "Ann" }])
    const after = await graph.readGraph()
    expect(after.entities.map((entity) => entity.name)).toEqual(["Anna"])
    expect(after.entities[0]?.observations).toEqual(["Anna owns this", "shared: fact"])
  })

  it("does not purge another entity's observation whose content equals the forgotten name", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: [] },
      { name: "Bob", entityType: "person", observations: ["Ada", "role: staff"] },
    ])
    await graph.setObservations([{ entityName: "Bob", key: "role", value: "staff", source: "Ada" }])
    await applyForget(env, [{ kind: "entity", name: "Ada" }])
    const after = await graph.readGraph()
    expect(after.entities.map((entity) => entity.name)).toEqual(["Bob"])
    expect(after.entities[0]?.observations).toEqual(["Ada", "role: staff"])
    expect((await graph.metadata()).observations.get("Bob")?.get("role: staff")?.source).toBe("Ada")
  })

  it("scopes an observation purge to the named entity", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["shared: fact"] },
      { name: "Bob", entityType: "person", observations: ["shared: fact"] },
    ])
    await applyForget(env, [{ kind: "observation", entityName: "Ada", content: "shared: fact" }])
    const after = await graph.readGraph()
    expect(after.entities.find((entity) => entity.name === "Ada")?.observations).toEqual([])
    expect(after.entities.find((entity) => entity.name === "Bob")?.observations).toEqual([
      "shared: fact",
    ])
  })

  it("scopes key purges to the named entity", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: admin", "city: Rome"] },
      { name: "Bob", entityType: "person", observations: ["role: admin"] },
    ])
    await applyForget(env, [{ kind: "key", entityName: "Ada", key: "role" }])
    const after = await graph.readGraph()
    expect(after.entities.find((entity) => entity.name === "Ada")?.observations).toEqual([
      "city: Rome",
    ])
    expect(after.entities.find((entity) => entity.name === "Bob")?.observations).toEqual([
      "role: admin",
    ])
  })

  it("scrubs a returning peer's authored shard when it learns a marker", async () => {
    const directory = await tempDirectory()
    const envA = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "na" }
    const envB = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "nb" }
    const graphA = createMemoryGraph(envA)
    await graphA.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: x"] },
    ])
    await applyForget(envA, [{ kind: "content", content: "secret: x" }])
    const pending = await forgetStatusFor(envA)
    expect(pending.status).toBe("complete")

    await new ShardLog(new FileBackend(directory), "nb").append([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "secret: x" },
    ])
    const graphB = createMemoryGraph(envB)
    // The marker hides the covered operation even before the peer has scrubbed its file.
    expect((await graphB.readGraph()).entities[0]?.observations).toEqual([])
    const applied = await applyPendingPurgeMarkers(envB)
    expect(applied.markers).toBeGreaterThan(0)
    const bText = await readFile(join(directory, "nb.jsonl"), "utf8")
    expect(bText).not.toContain("secret: x")
    const bDaemon = await new ShardLog(new FileBackend(directory), "nb-daemon").read()
    expect(bDaemon.some((op) => op.type === "purge.ack" && op.ackingNode === "nb")).toBe(true)
    const purged = collectPurgeState(
      await new ShardLog(new FileBackend(directory), "nb-daemon").read(),
    )
    expect(purged.acks.size).toBeGreaterThan(0)
  })

  it("reports foreign shards pending without a daemon and warns on retained snapshots", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: ["secret: x"] }])
    await new ShardLog(new FileBackend(directory), "peer").append([
      { type: "entity.create", name: "Peer", entityType: "person" },
    ])
    await writeExportMarker(new FileBackend(directory), "n1", {
      retained: ["/backups/graph-1.json"],
    })
    const markers = await readAllExportMarkers(new FileBackend(directory))
    expect(markers.get("n1")?.retained).toEqual(["/backups/graph-1.json"])

    const report = await applyForget(env, [{ kind: "content", content: "secret: x" }])
    expect(report.status).toBe("pending")
    expect(report.pendingNodes).toContain("peer")
    expect(report.warnings.join("; ")).toContain("/backups/graph-1.json")
    const status = await forgetStatusFor(env, report.markerId)
    expect(status.status).toBe("pending")
    expect(status.pendingNodes).toContain("peer")
    expect((await healthFor(graph)).pendingPurges).toBe(1)
    await applyPendingPurgeMarkers({ ...env, NOONIEN_NODE_ID: "peer" })
    const complete = await forgetStatusFor(env, report.markerId)
    expect(complete.status).toBe("complete")
    expect(complete.pendingNodes).toEqual([])
    expect((await healthFor(graph)).pendingPurges).toBe(0)
  })

  it("maps a foreign suffix shard to its base node for purge status", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: ["secret: x"] }])
    const report = await applyForget(env, [{ kind: "content", content: "secret: x" }])
    await new FileBackend(directory).append("peer-daemon.jsonl", "")
    const status = await forgetStatusFor(env, report.markerId)
    expect(status.status).toBe("pending")
    expect(status.pendingNodes).toEqual(["peer"])
    await applyPendingPurgeMarkers({ ...env, NOONIEN_NODE_ID: "peer" })
    const complete = await forgetStatusFor(env, report.markerId)
    expect(complete.status).toBe("complete")
    expect(complete.pendingNodes).toEqual([])
  })

  it("purges expired TTL facts when retention enforcement is on", async () => {
    const env = { NOONIEN_DIR: undefined, NOONIEN_NODE_ID: "n1", NOONIEN_RETENTION: "enforce" }
    const backend = new MemoryBackend()
    const graph = new MemoryGraph(new ShardLog(backend, "n1"))
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    await graph.setObservations([
      {
        entityName: "Ada",
        key: "ttl",
        value: "old",
        expiresAt: "2020-01-01T00:00:00.000Z",
      },
    ])
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(new TextEncoder().encode("expired blob"), "text/plain", "old.txt")
    await graph.attachBlob({
      entityName: "Ada",
      content: "ttl: old",
      hash: blob.hash,
      mime: blob.mime,
    })
    await backend.putObject(
      "quarantine/n1.jsonl.1.corrupt",
      new TextEncoder().encode("role: old\n"),
      undefined,
    )
    await backend.putObject("state/n1/checkpoint.json", new TextEncoder().encode("{}\n"), undefined)
    const defaultOff = await enforceRetentionForGraph(graph, { ...env, NOONIEN_RETENTION: "" })
    expect(defaultOff.markers).toBe(0)
    const applied = await enforceRetentionForGraph(graph, env)
    expect(applied.markers).toBe(1)
    expect(applied.facts).toBeGreaterThanOrEqual(1)
    expect(await store.get(blob.hash)).toBeUndefined()
    expect(await backend.listObjects("quarantine/")).toEqual([])
    expect(await backend.getObject("state/n1/checkpoint.json")).toBeUndefined()
    const again = await enforceRetentionForGraph(graph, env)
    expect(again.markers).toBe(0)
    const after = await graph.readGraph()
    expect(JSON.stringify(after)).not.toContain("ttl: old")
    void env.NOONIEN_DIR
  })

  it("applies retention through graph.maintain without waiting on its own queue", async () => {
    const env = {
      NOONIEN_BACKEND: "memory",
      NOONIEN_NODE_ID: "n1",
      NOONIEN_RETENTION: "enforce",
    }
    const graph = new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"), undefined, { env })
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: ["ttl: old"] }])
    await graph.setObservations([
      {
        entityName: "Ada",
        key: "ttl",
        value: "old",
        expiresAt: "2020-01-01T00:00:00.000Z",
      },
    ])
    await graph.maintain()
    expect(JSON.stringify(await graph.readGraph())).not.toContain("ttl: old")
  })

  it("keeps a blob still referenced by an import shard when forgetting base content", async () => {
    const directory = await tempDirectory()
    const env = {
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_GC: "true",
    }
    const graph = createMemoryGraph(env)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: base"] },
    ])
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(new TextEncoder().encode("shared blob"), "text/plain", "s.txt")
    await graph.attachBlob({
      entityName: "Ada",
      content: "secret: base",
      hash: blob.hash,
      mime: blob.mime,
    })
    const imported = createImportGraph(env)
    await imported.createEntities([
      { name: "Bob", entityType: "person", observations: ["imported: fact"] },
    ])
    await imported.attachBlob({
      entityName: "Bob",
      content: "imported: fact",
      hash: blob.hash,
      mime: blob.mime,
    })
    await applyForget(env, [{ kind: "content", content: "secret: base" }])
    expect(await store.get(blob.hash)).toBeDefined()
  })

  it("keeps a shared blob until the last reference is purged and confirms blob absence per peer", async () => {
    const directory = await tempDirectory()
    const env = {
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_GC: "true",
    }
    const graph = createMemoryGraph(env)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: first"] },
      { name: "Bob", entityType: "person", observations: ["secret: second"] },
    ])
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(new TextEncoder().encode("shared blob"), "text/plain", "s.txt")
    await graph.attachBlob({
      entityName: "Ada",
      content: "secret: first",
      hash: blob.hash,
      mime: blob.mime,
    })
    await graph.attachBlob({
      entityName: "Bob",
      content: "secret: second",
      hash: blob.hash,
      mime: blob.mime,
    })

    const first = await applyForget(env, [{ kind: "content", content: "secret: first" }])
    expect(first.status).toBe("complete")
    expect(await store.get(blob.hash)).toBeDefined()
    const firstAck = collectPurgeState(
      await new ShardLog(new FileBackend(directory), "n1-daemon").read(),
    ).acks.get(purgeAckKey(first.markerId, "n1"))
    expect(firstAck?.blobs).not.toContain(blob.hash)

    const second = await applyForget(env, [{ kind: "content", content: "secret: second" }])
    expect(await store.get(blob.hash)).toBeUndefined()
    const secondAck = collectPurgeState(
      await new ShardLog(new FileBackend(directory), "n1-daemon").read(),
    ).acks.get(purgeAckKey(second.markerId, "n1"))
    expect(secondAck?.blobs).toContain(blob.hash)

    await writeFile(
      join(directory, ".nooniend-peers.json"),
      JSON.stringify({ nb: { lastSeen: Date.now(), shards: {} } }),
    )
    const pending = await forgetStatusFor(env, second.markerId)
    expect(pending.status).toBe("pending")
    expect(pending.markerAckStatus).toBe("pending")
    expect(pending.pendingBlobs).toContain(blob.hash)
    expect(pending.markers[0]?.pendingBlobs).toContain(blob.hash)
    expect(pending.markers[0]?.blobCollectionDeferred).toBe(true)
    expect(pending.markers[0]?.pendingBlobAgeMs).toBeGreaterThanOrEqual(0)
    expect((await healthFor(graph)).pendingPurges).toBeGreaterThan(0)
    expect((await healthFor(graph)).pendingPurgeBlobs).toBe(1)
    await applyPendingPurgeMarkers({ ...env, NOONIEN_NODE_ID: "nb" })
    const complete = await forgetStatusFor(env, second.markerId)
    expect(complete.status).toBe("complete")
    expect(complete.markerAckStatus).toBe("complete")
    expect(complete.markers[0]?.pendingBlobs).toEqual([])
    expect(complete.markers[0]?.blobCollectionDeferred).toBe(false)
    expect((await healthFor(graph)).pendingPurges).toBe(0)
    expect((await healthFor(graph)).pendingPurgeBlobs).toBe(0)
  })

  it("keeps unreferenced blobs on a daemon-less file store without gc", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: ["secret: x"] }])
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(new TextEncoder().encode("gated blob"), "text/plain", "x.txt")
    await graph.attachBlob({
      entityName: "Ada",
      content: "secret: x",
      hash: blob.hash,
      mime: blob.mime,
    })
    const report = await applyForget(env, [{ kind: "content", content: "secret: x" }])
    expect(report.status).toBe("complete")
    expect(await store.get(blob.hash)).toBeDefined()
    const ack = collectPurgeState(
      await new ShardLog(new FileBackend(directory), "n1-daemon").read(),
    ).acks.get(purgeAckKey(report.markerId, "n1"))
    expect(ack?.blobs).toEqual([])
  })

  it("defers unreferenced blob collection to the daemon when it owns the directory", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1", NOONIEN_GC: "true" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: ["secret: y"] }])
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(new TextEncoder().encode("daemon blob"), "text/plain", "y.txt")
    await graph.attachBlob({
      entityName: "Ada",
      content: "secret: y",
      hash: blob.hash,
      mime: blob.mime,
    })
    await writeFile(
      join(directory, ".nooniend-peers.json"),
      JSON.stringify({ nb: { lastSeen: Date.now(), shards: {} } }),
    )
    const report = await applyForget(env, [{ kind: "content", content: "secret: y" }])
    expect(await store.get(blob.hash)).toBeDefined()
    const ack = collectPurgeState(
      await new ShardLog(new FileBackend(directory), "n1-daemon").read(),
    ).acks.get(purgeAckKey(report.markerId, "n1"))
    expect(ack?.blobs).toEqual([])
  })

  it("leaves blobs uncollected when gc is contradicted by a peer's shard", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1", NOONIEN_GC: "true" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: ["secret: z"] }])
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(
      new TextEncoder().encode("contradicted blob"),
      "text/plain",
      "z.txt",
    )
    await graph.attachBlob({
      entityName: "Ada",
      content: "secret: z",
      hash: blob.hash,
      mime: blob.mime,
    })
    await new FileBackend(directory).append("peer.jsonl", "")
    const report = await applyForget(env, [{ kind: "content", content: "secret: z" }])
    expect(await store.get(blob.hash)).toBeDefined()
    const ack = collectPurgeState(
      await new ShardLog(new FileBackend(directory), "n1-daemon").read(),
    ).acks.get(purgeAckKey(report.markerId, "n1"))
    expect(ack?.blobs).toEqual([])
  })

  it("erases a purge-covered attachment blob when a peer applies the marker", async () => {
    const directory = await tempDirectory()
    const envA = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "na" }
    const envB = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "nb" }
    const graphA = createMemoryGraph(envA)
    await graphA.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: x"] },
    ])
    const graphB = createMemoryGraph(envB)
    await graphB.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: x"] },
    ])
    const store = graphB.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(new TextEncoder().encode("covered blob"), "text/plain", "x.txt")
    await graphB.attachBlob({
      entityName: "Ada",
      content: "secret: x",
      hash: blob.hash,
      mime: blob.mime,
    })
    const report = await applyForget(envA, [{ kind: "content", content: "secret: x" }])
    expect(await store.get(blob.hash)).toBeDefined()
    await applyPendingPurgeMarkers(envB)
    expect(await store.get(blob.hash)).toBeUndefined()
    const ack = collectPurgeState(
      await new ShardLog(new FileBackend(directory), "nb-daemon").read(),
    ).acks.get(purgeAckKey(report.markerId, "nb"))
    expect(ack?.blobs).toContain(blob.hash)
  })

  it("enforces retention on a daemon-less file store without gc and erases its attachment blob", async () => {
    const directory = await tempDirectory()
    const env = {
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_RETENTION: "enforce",
    }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    await graph.setObservations([
      {
        entityName: "Ada",
        key: "ttl",
        value: "old",
        expiresAt: "2020-01-01T00:00:00.000Z",
      },
    ])
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(
      new TextEncoder().encode("expired file blob"),
      "text/plain",
      "old.txt",
    )
    await graph.attachBlob({
      entityName: "Ada",
      content: "ttl: old",
      hash: blob.hash,
      mime: blob.mime,
    })
    const applied = await enforceRetentionForGraph(graph, env)
    expect(applied.markers).toBe(1)
    expect(await store.get(blob.hash)).toBeUndefined()
    const daemonOps = await new ShardLog(new FileBackend(directory), "n1-daemon").read()
    expect(daemonOps.some((operation) => operation.type === "purge.marker")).toBe(true)
    expect(daemonOps.some((operation) => operation.type === "purge.ack")).toBe(true)
    const baseOps = decodeOperations(
      await readFile(join(directory, "n1.jsonl"), "utf8"),
      "n1.jsonl",
    )
    expect(
      baseOps.some(
        (operation) => operation.type === "purge.marker" || operation.type === "purge.ack",
      ),
    ).toBe(false)
    const baseText = await readFile(join(directory, "n1.jsonl"), "utf8")
    expect(baseText).not.toContain("ttl: old")
  })

  it("keeps purge status pending when the daemon knowledge file is unreadable", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: ["secret: x"] }])
    const report = await applyForget(env, [{ kind: "content", content: "secret: x" }])
    expect(report.status).toBe("complete")
    await writeFile(join(directory, ".nooniend-peers.json"), "{not json", "utf8")
    const status = await forgetStatusFor(env, report.markerId)
    expect(status.status).toBe("pending")
    expect(status.markers[0]?.status).toBe("pending")
  })

  it("keeps every purge acknowledgement contribution across compaction", async () => {
    const backend = new MemoryBackend()
    const log = new ShardLog(backend, "n1")
    const graph = new MemoryGraph(log)
    const at = "2026-01-01T00:00:00.000Z"
    await graph.appendDrafts([
      {
        type: "purge.marker",
        markerId: "purge-multi",
        targets: { opIds: [], digests: [] },
        createdAt: at,
      },
      {
        type: "purge.ack",
        markerId: "purge-multi",
        ackingNode: "n1",
        shards: { ["n1"]: 5 },
        blobs: ["blob-a"],
        at,
        by: "n1",
      },
    ])
    await graph.appendDrafts([
      {
        type: "purge.ack",
        markerId: "purge-multi",
        ackingNode: "n1",
        shards: { ["n1-import"]: -1 },
        blobs: ["blob-b"],
        at,
        by: "n1",
      },
    ])
    await log.compact()
    const purge = collectPurgeState(await log.read())
    const ack = [...purge.acks.values()][0]
    expect(ack?.shards["n1"]).toBe(5)
    expect(ack?.shards["n1-import"]).toBe(-1)
    expect(ack?.blobs).toEqual(["blob-a", "blob-b"])
  })

  it("scrubs annotation sources and conflict settle values matched by a content digest", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["public: ok"] },
    ])
    await graph.appendDrafts([
      {
        type: "observation.annotate",
        entityName: "Ada",
        content: "public: ok",
        source: "leaked-source",
      },
      {
        type: "conflict.settle",
        target: { entityName: "Ada" },
        present: true,
        value: "leaked-value",
      },
    ])
    await applyForget(env, [{ kind: "content", content: "leaked-source" }])
    let shardText = (await new FileBackend(directory).read("n1.jsonl")) ?? ""
    expect(shardText).not.toContain("leaked-source")
    await applyForget(env, [{ kind: "content", content: "leaked-value" }])
    shardText = (await new FileBackend(directory).read("n1.jsonl")) ?? ""
    expect(shardText).not.toContain("leaked-value")
  })

  it("does not write a baseline shard ack on a dry run", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    await applyForget(env, [{ kind: "content", content: "secret: future" }])
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }], {
      dryRun: true,
    })
    const daemonOps = await new ShardLog(new FileBackend(directory), "n1-daemon").read()
    expect(
      daemonOps.some(
        (op) =>
          op.type === "purge.ack" &&
          op.ackingNode === "n1" &&
          Object.hasOwn(op.shards, "n1") &&
          op.shards["n1"] === -1,
      ),
    ).toBe(false)
    expect(await new FileBackend(directory).read("n1.jsonl")).toBeUndefined()
  })

  it("continues shard sequences above an old ack frontier after shard deletion", async () => {
    const backend = new MemoryBackend()
    await new ShardLog(backend, "n1").append([
      { type: "entity.create", name: "Old", entityType: "t" },
    ])
    const token = (await backend.stat("n1.jsonl"))?.token
    expect(token).toBeDefined()
    await backend.deleteObject("n1.jsonl", token ?? "")
    const at = "2026-01-01T00:00:00.000Z"
    await new ShardLog(backend, "n1-daemon").append([
      {
        type: "purge.marker",
        markerId: "m-old",
        targets: { opIds: [], digests: [] },
        createdAt: at,
      },
      {
        type: "purge.ack",
        markerId: "m-old",
        ackingNode: "n1",
        shards: { ["n1"]: 0 },
        blobs: [],
        at,
        by: "n1",
      },
    ])
    const fresh = new ShardLog(backend, "n1")
    await fresh.read()
    await fresh.append([{ type: "entity.create", name: "New", entityType: "t" }])
    const created = (await fresh.read()).find(
      (operation) => operation.type === "entity.create" && operation.name === "New",
    )
    expect(created?.seq).toBe(1)
  })

  it("continues sequences above an old ack frontier when an existing shard restarts lower", async () => {
    const backend = new MemoryBackend()
    await new ShardLog(backend, "n1").append([
      { type: "entity.create", name: "Old", entityType: "t" },
    ])
    const at = "2026-01-01T00:00:00.000Z"
    await new ShardLog(backend, "n1-daemon").append([
      {
        type: "purge.marker",
        markerId: "m-stale",
        targets: { opIds: [], digests: [] },
        createdAt: at,
      },
      {
        type: "purge.ack",
        markerId: "m-stale",
        ackingNode: "n1",
        shards: { ["n1"]: 1 },
        blobs: [],
        at,
        by: "n1",
      },
    ])
    const restarted = new ShardLog(backend, "n1")
    await restarted.append([{ type: "entity.create", name: "New", entityType: "t" }])
    const ops = await restarted.read()
    const created = ops.find(
      (operation) => operation.type === "entity.create" && operation.name === "New",
    )
    const purge = collectPurgeState(ops)
    expect(created?.seq).toBe(2)
    expect(created === undefined || isOperationPurged(created, purge.markers, purge.acks)).toBe(
      false,
    )
  })

  it("continues sequences above an old ack frontier when an empty shard exists", async () => {
    const backend = new MemoryBackend()
    await backend.append("n1.jsonl", "")
    const at = "2026-01-01T00:00:00.000Z"
    await new ShardLog(backend, "n1-daemon").append([
      {
        type: "purge.marker",
        markerId: "m-empty",
        targets: { opIds: [], digests: [] },
        createdAt: at,
      },
      {
        type: "purge.ack",
        markerId: "m-empty",
        ackingNode: "n1",
        shards: { ["n1"]: 0 },
        blobs: [],
        at,
        by: "n1",
      },
    ])
    const fresh = new ShardLog(backend, "n1")
    await fresh.append([{ type: "entity.create", name: "New", entityType: "t" }])
    const created = (await fresh.read()).find(
      (operation) => operation.type === "entity.create" && operation.name === "New",
    )
    expect(created?.seq).toBe(1)
  })

  it("writes a baseline at the prior high-water for an existing shard missing an ack entry", async () => {
    const backend = new MemoryBackend()
    await new ShardLog(backend, "n1").append([
      { type: "entity.create", name: "Old", entityType: "t" },
    ])
    const at = "2026-01-01T00:00:00.000Z"
    await new ShardLog(backend, "n1-daemon").append([
      {
        type: "purge.marker",
        markerId: "m-recovered",
        targets: { opIds: [], digests: [] },
        createdAt: at,
      },
      {
        type: "purge.ack",
        markerId: "m-recovered",
        ackingNode: "n1",
        shards: {},
        blobs: [],
        at,
        by: "n1",
      },
    ])
    const restarted = new ShardLog(backend, "n1")
    await restarted.append([{ type: "entity.create", name: "New", entityType: "t" }])
    const created = (await restarted.read()).find(
      (operation) => operation.type === "entity.create" && operation.name === "New",
    )
    expect(created?.seq).toBe(1)
    const daemonOps = await new ShardLog(backend, "n1-daemon").read()
    const baseline = daemonOps.find(
      (operation) =>
        operation.type === "purge.ack" &&
        operation.markerId === "m-recovered" &&
        operation.shards["n1"] === 0,
    )
    expect(baseline).toBeDefined()
  })

  it("writes a baseline ack before creating a new authored shard after a purge ack", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    await applyForget(env, [{ kind: "content", content: "secret: future" }])
    const imported = createImportGraph(env)
    await imported.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: future"] },
    ])
    const graph = createMemoryGraph(env)
    const after = await graph.readGraph()
    expect(after.entities[0]?.observations).toEqual(["secret: future"])
    const daemonOps = await new ShardLog(new FileBackend(directory), "n1-daemon").read()
    const baseline = daemonOps.find(
      (op) =>
        op.type === "purge.ack" &&
        op.ackingNode === "n1" &&
        Object.hasOwn(op.shards, "n1-import") &&
        op.shards["n1-import"] === -1,
    )
    expect(baseline).toBeDefined()
  })
})
