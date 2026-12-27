// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { deserializeFold, serializeFold } from "../../src/graph/checkpoint.js"
import { encodeOperation } from "../../src/graph/codec.js"
import { foldOperations, foldState } from "../../src/graph/fold.js"
import { MemoryGraph } from "../../src/graph/graph.js"
import { encodeHlc } from "../../src/graph/hlc.js"
import { hlcPhysicalMs, OperationSchema } from "../../src/graph/operations.js"
import { purgeAckKey } from "../../src/graph/purge.js"
import { healthFor } from "../../src/health.js"
import { Metrics } from "../../src/metrics.js"
import { CheckpointStore, decodeCheckpointPayload } from "../../src/store/checkpoint.js"
import { ShardLog } from "../../src/store/log.js"
import { FileBackend } from "../../src/sync/file.js"
import { op, T1 } from "../support/operations.js"
import { ownValue } from "../support/properties.js"
import { createTempDirectory } from "../support/tmp.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-checkpoint-")
  directories.push(directory)
  return directory
}

function nodeGraph(
  directory: string,
  node = "n1",
  metrics?: Metrics,
): { graph: MemoryGraph; log: ShardLog; backend: FileBackend } {
  const backend = new FileBackend(directory)
  const log = new ShardLog(backend, node)
  const graph = new MemoryGraph(log, metrics, {
    checkpoint: new CheckpointStore(backend, node),
  })
  return { graph, log, backend }
}

async function checkpointFile(directory: string, node = "n1"): Promise<string> {
  return join(directory, "state", node, "checkpoint.json")
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("F4 fold checkpoint", () => {
  it("writes the fixed-name checkpoint and reloads it without a full fold", async () => {
    const directory = await tempDirectory()
    const first = nodeGraph(directory, "n1", new Metrics())
    await first.graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["mathematics"] },
    ])
    const original = await first.graph.readGraph()
    await first.graph.flushCheckpoint()
    expect(first.graph.storeBackend).toBeDefined()
    const file = await checkpointFile(directory)
    const bytes = await readFile(file)
    expect(bytes[0]).toBe(0x1f)
    expect(bytes[1]).toBe(0x8b)
    const saved = await decodeCheckpointPayload(bytes)
    expect(saved.schemaVersion).toBe(3)
    expect(saved.shards.map((shard) => shard.name)).toEqual(["n1.jsonl"])
    expect(saved.shards[0]?.appliedIds).toHaveLength(2)

    const metrics = new Metrics()
    const restarted = nodeGraph(directory, "n1", metrics)
    expect(await restarted.graph.readGraph()).toEqual(original)
    expect(metrics.snapshot()["noonien_mcp_folds_total"]).toBeUndefined()
  })

  it("persists the checkpoint when a touched shard adds no new operations", async () => {
    const directory = await tempDirectory()
    const { graph, backend } = nodeGraph(directory, "n1")
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    await graph.flushCheckpoint()
    expect((await healthFor(graph)).cost.checkpointMatches).toBe(true)
    const text = await readFile(join(directory, "n1.jsonl"), "utf8")
    const first = text.split("\n")[0] ?? ""
    expect(first).not.toBe("")
    await backend.append("n1.jsonl", `${first}\n`)
    expect(await graph.readGraph()).toEqual(
      foldOperations(await new ShardLog(backend, "n1").read()),
    )
    await graph.flushCheckpoint()
    expect((await healthFor(graph)).cost.checkpointMatches).toBe(true)
  })

  it("applies an out-of-order HLC and a lower sequence incrementally to the same fold", async () => {
    const directory = await tempDirectory()
    const backend = new FileBackend(directory)
    const early = op(
      { type: "entity.create", name: "Ada", entityType: "person" },
      {
        ts: "2026-01-02T00:00:00.000Z",
        seq: 5,
        node: "n1",
        hlc: encodeHlc(Date.parse("2026-01-02T00:00:00.000Z"), 0),
      },
    )
    await backend.append("n1.jsonl", `${encodeOperation(early)}\n`)

    const metrics = new Metrics()
    const { graph, log } = nodeGraph(directory, "n1", metrics)
    expect((await graph.readGraph()).entities.map((entity) => entity.name)).toEqual(["Ada"])

    const late = op(
      { type: "observation.add", entityName: "Ada", content: "key: value", slot: 0 },
      {
        ts: "2026-01-01T00:00:00.000Z",
        seq: 1,
        node: "n1",
        hlc: encodeHlc(Date.parse("2026-01-01T00:00:00.000Z"), 1),
      },
    )
    await backend.append("n1.jsonl", `${encodeOperation(late)}\n`)

    const incremental = await graph.readGraph()
    const expected = foldOperations(await log.read())
    expect(incremental).toEqual(expected)
    expect(incremental.entities[0]?.observations).toEqual(["key: value"])
    expect(metrics.snapshot()["noonien_mcp_folds_total"]).toBe(2)
  })

  it("refolds incrementally once a partial transaction becomes complete", async () => {
    const directory = await tempDirectory()
    const backend = new FileBackend(directory)
    const tx = { id: "tx-partial", count: 2 }
    const create = OperationSchema.parse({
      ...op({ type: "entity.create", name: "Ada", entityType: "person" }, { seq: 0 }),
      tx: { ...tx, index: 0 },
    })
    const observation = OperationSchema.parse({
      ...op({ type: "observation.add", entityName: "Ada", content: "role: analyst" }, { seq: 1 }),
      tx: { ...tx, index: 1 },
    })
    await backend.append("n1.jsonl", `${encodeOperation(create)}\n`)
    const { graph } = nodeGraph(directory, "n1")
    expect((await graph.readGraph()).entities).toEqual([])
    await backend.append("n1.jsonl", `${encodeOperation(observation)}\n`)
    const complete = await graph.readGraph()
    expect(complete.entities).toEqual([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    expect(complete).toEqual(foldOperations(await new ShardLog(backend, "n1").read()))
  })

  it("rebuilds the whole fold after compaction and after purge markers", async () => {
    const directory = await tempDirectory()
    const { graph, log } = nodeGraph(directory, "n1")
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: erased"] },
    ])
    const before = await graph.readGraph()
    expect(before.entities[0]?.observations).toEqual(["secret: erased"])
    const ops = await log.read()
    const observation = ops.find((entry) => entry.type === "observation.add")
    expect(observation).toBeDefined()

    await graph.appendDrafts([
      {
        type: "purge.marker",
        markerId: "marker-1",
        targets: { opIds: [observation?.id ?? ""], digests: [] },
        createdAt: new Date().toISOString(),
      },
    ])
    const purged = await graph.readGraph()
    expect(purged.entities[0]?.observations).toEqual([])
    expect(purged).toEqual(foldOperations(await log.read()))

    await graph.createEntities([{ name: "Bob", entityType: "person", observations: [] }])
    await log.compact()
    const compacted = await graph.readGraph()
    expect(compacted).toEqual(foldOperations(await log.read()))
    expect(compacted.entities.map((entity) => entity.name)).toEqual(["Ada", "Bob"])
  })

  it("falls back to a full fold on an old-schema or corrupt checkpoint and replaces it", async () => {
    const directory = await tempDirectory()
    const { graph, backend } = nodeGraph(directory, "n1")
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    const expected = await graph.readGraph()
    await graph.flushCheckpoint()
    const file = await checkpointFile(directory)
    const raw = (await decodeCheckpointPayload(await readFile(file))) as unknown as Record<
      string,
      unknown
    >
    await writeFile(file, JSON.stringify({ ...raw, schemaVersion: 1 }))
    const old = nodeGraph(directory, "n1")
    expect(await old.graph.readGraph()).toEqual(expected)
    await old.graph.flushCheckpoint()
    const repaired = await decodeCheckpointPayload(await readFile(file))
    expect(repaired.schemaVersion).toBe(3)

    await writeFile(file, "{not json")
    const corrupt = nodeGraph(directory, "n1")
    expect(await corrupt.graph.readGraph()).toEqual(expected)
    await corrupt.graph.flushCheckpoint()
    expect(await decodeCheckpointPayload(await readFile(file))).toMatchObject({ schemaVersion: 3 })

    const object = await backend.getObject("state/n1/checkpoint.json")
    expect(object).toBeDefined()
  })

  it("rejects observation metadata records missing their entity or content", async () => {
    const directory = await tempDirectory()
    const { graph } = nodeGraph(directory, "n1")
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "src" },
    ])
    await graph.flushCheckpoint()
    const saved = await decodeCheckpointPayload(await readFile(await checkpointFile(directory)))
    const annotation = saved.fold.annotations[0]
    expect(annotation).toBeDefined()
    const broken = { ...(annotation as unknown as Record<string, unknown>) }
    Reflect.deleteProperty(broken, "entityName")
    expect(() => deserializeFold({ ...saved.fold, annotations: [broken] })).toThrow(
      /invalid observation metadata record/,
    )
  })

  it("rejects malformed newer side-map records", () => {
    const folded = foldState([
      op(
        { type: "conflict.settle", target: { entityName: "Ada" }, present: true, value: "Ada" },
        { seq: 0 },
      ),
      op(
        {
          type: "purge.marker",
          markerId: "pm1",
          targets: {
            opIds: ["op-1"],
            digests: [{ kind: "content", salt: "salt", sha256: "digest" }],
          },
          createdAt: T1,
        },
        { seq: 2 },
      ),
      op(
        { type: "purge.ack", markerId: "pm1", ackingNode: "n1", shards: { n1: 0 }, blobs: [] },
        { seq: 3 },
      ),
    ])
    const saved = serializeFold(folded)
    const settle = (saved.conflictSettles[0] ?? {}) as Record<string, unknown>
    expect(() =>
      deserializeFold({ ...saved, conflictSettles: [{ ...settle, target: null }] }),
    ).toThrow(/invalid conflict settle/)
    const marker = (saved.purgeMarkers[0] ?? {}) as Record<string, unknown>
    expect(() =>
      deserializeFold({
        ...saved,
        purgeMarkers: [{ ...marker, targets: { opIds: "op-1", digests: [] } }],
      }),
    ).toThrow(/invalid purge marker/)
    const ack = (saved.purgeAcks[0] ?? {}) as Record<string, unknown>
    expect(() =>
      deserializeFold({ ...saved, purgeAcks: [{ ...ack, shards: { n1: 1.5 } }] }),
    ).toThrow(/invalid purge ack shard sequence/)
    expect(() =>
      deserializeFold({ ...saved, purgeAcks: [{ ...ack, blobs: "not-an-array" }] }),
    ).toThrow(/invalid purge ack blobs/)
  })

  it("serializes idempotency records and validates the fold on inspection", async () => {
    const recorded = OperationSchema.parse({
      ...op({ type: "entity.create", name: "Ada", entityType: "person" }, { seq: 0 }),
      idempotency: {
        key: "k",
        actor: "a",
        scope: "s",
        requestHash: "h",
        result: { ok: true },
        txId: "tx-1",
        createdAt: T1,
      },
    })
    const folded = foldState([recorded])
    const saved = serializeFold(folded)
    const restored = deserializeFold(JSON.parse(JSON.stringify(saved)))
    expect(restored.idempotency.size).toBe(1)
    expect([...restored.idempotency.values()][0]?.result).toEqual({ ok: true })

    const directory = await tempDirectory()
    const { graph } = nodeGraph(directory, "n1")
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }], {
      idempotencyKey: "key-1",
      request: { action: "create_entities", name: "Ada" },
    })
    await graph.flushCheckpoint()
    const file = await checkpointFile(directory)
    const raw = (await decodeCheckpointPayload(await readFile(file))) as unknown as Record<
      string,
      unknown
    >
    const fold = raw["fold"] as Record<string, unknown>
    await writeFile(
      file,
      JSON.stringify({
        ...raw,
        fold: { ...fold, entities: [["Ada", { present: true, op: null }]] },
      }),
    )
    const inspected = await new CheckpointStore(new FileBackend(directory), "n1").inspect([
      { name: "n1.jsonl", token: "t", size: 1, generation: 0 },
    ])
    expect(inspected.exists).toBe(true)
    expect(inspected.matches).toBe(false)
    expect(inspected.reason).toBeDefined()
  })

  it("keeps prototype-named shard sequences in purge acks", () => {
    const folded = foldState([
      op({
        type: "purge.ack",
        markerId: "m1",
        ackingNode: "n1",
        shards: Object.fromEntries([["__proto__", 3]]),
      }),
    ])
    const saved = JSON.parse(JSON.stringify(serializeFold(folded)))
    const restored = deserializeFold(saved)
    const ack = restored.purgeAcks.get(purgeAckKey("m1", "n1"))
    expect(Object.hasOwn(ack?.shards ?? {}, "__proto__")).toBe(true)
    expect(ownValue(ack?.shards, "__proto__")).toBe(3)
  })

  it("keeps historical reads independent of a live checkpoint", async () => {
    const directory = await tempDirectory()
    const { graph, log } = nodeGraph(directory, "n1")
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: ["first"] }])
    const firstOps = await log.read()
    const firstOp = firstOps.at(-1) ?? firstOps[0]
    if (firstOp === undefined) {
      throw new Error("expected at least one operation")
    }
    const firstCut = new Date(hlcPhysicalMs(firstOp))
    await new Promise((resolve) => setTimeout(resolve, 20))
    await graph.addObservations([{ entityName: "Ada", contents: ["second"] }])
    const current = await graph.readGraph()
    expect(current.entities[0]?.observations).toEqual(["first", "second"])
    const changes = await graph.changes(undefined, { until: firstCut })
    expect(changes.entities[0]?.observations).toEqual(["first"])
    const versions = await graph.versions("Ada")
    expect(versions.versions.length).toBeGreaterThanOrEqual(2)
  })

  it("gives each node its own state directory on a shared area", async () => {
    const directory = await tempDirectory()
    const nodeA = nodeGraph(directory, "na")
    const nodeB = nodeGraph(directory, "nb")
    await nodeA.graph.createEntities([{ name: "A", entityType: "t", observations: [] }])
    await nodeB.graph.createEntities([{ name: "B", entityType: "t", observations: [] }])
    await nodeA.graph.readGraph()
    await nodeB.graph.readGraph()
    await nodeA.graph.flushCheckpoint()
    await nodeB.graph.flushCheckpoint()
    const a = await decodeCheckpointPayload(await readFile(await checkpointFile(directory, "na")))
    const b = await decodeCheckpointPayload(await readFile(await checkpointFile(directory, "nb")))
    expect(a.shards.map((shard) => shard.name)).toEqual(["na.jsonl", "nb.jsonl"])
    expect(b.shards.map((shard) => shard.name)).toEqual(["na.jsonl", "nb.jsonl"])
  })
})
