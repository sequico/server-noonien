// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { foldOperations, foldState } from "../../src/graph/fold.js"
import { MemoryGraph } from "../../src/graph/graph.js"
import { type Operation, type OperationDraft, OperationSchema } from "../../src/graph/operations.js"
import { ShardLog } from "../../src/store/log.js"
import type { SyncBackend } from "../../src/sync/backend.js"
import { MemoryBackend } from "../../src/sync/memory.js"
import { COLLECT_ALL } from "../support/gossip.js"
import { materialize, T1, T2 } from "../support/operations.js"

const nameArb = fc.constantFrom("a", "b", "c", "d")
const contentArb = fc.constantFrom("o1", "o2")
const typeArb = fc.constantFrom("person", "place")

const stampArb = fc.constantFrom(T1, T2)
const markerArb = fc.constantFrom("m1", "m2")

const draftArb: fc.Arbitrary<OperationDraft> = fc.oneof(
  fc.record({ type: fc.constant("entity.create" as const), name: nameArb, entityType: typeArb }),
  fc.record({ type: fc.constant("entity.delete" as const), name: nameArb }),
  fc.record({
    type: fc.constant("observation.add" as const),
    entityName: nameArb,
    content: contentArb,
  }),
  fc.record({
    type: fc.constant("observation.delete" as const),
    entityName: nameArb,
    content: contentArb,
  }),
  fc.record({
    type: fc.constant("relation.add" as const),
    from: nameArb,
    to: nameArb,
    relationType: fc.constant("knows"),
  }),
  fc.record({
    type: fc.constant("relation.delete" as const),
    from: nameArb,
    to: nameArb,
    relationType: fc.constant("knows"),
  }),
  fc.record({
    type: fc.constant("observation.annotate" as const),
    entityName: nameArb,
    content: contentArb,
    source: fc.constantFrom("web", "cli"),
    expiresAt: fc.constantFrom("2030-01-01T00:00:00.000Z", "2031-01-01T00:00:00.000Z"),
    at: stampArb,
    by: nameArb,
  }),
  fc.record({
    type: fc.constant("observation.confirm" as const),
    entityName: nameArb,
    content: contentArb,
    at: stampArb,
    by: nameArb,
  }),
  fc.record({
    type: fc.constant("observation.metadata.clear" as const),
    entityName: nameArb,
    content: contentArb,
    fields: fc
      .constantFrom("annotation" as const, "confirmation" as const, "attachment" as const)
      .map((field) => [field]),
    at: stampArb,
    by: nameArb,
  }),
  fc.record({
    type: fc.constant("observation.attachment" as const),
    entityName: nameArb,
    content: contentArb,
    hash: fc.constantFrom("hash1", "hash2"),
    mime: fc.constant("text/plain" as const),
    name: fc.constantFrom("a.txt", "b.txt"),
    at: stampArb,
    by: nameArb,
  }),
  fc.record({
    type: fc.constant("conflict.settle" as const),
    target: fc.constantFrom(
      { entityName: "a", content: "o1" },
      { entityName: "b", content: "o2" },
      { from: "a", to: "b", relationType: "knows" },
    ),
    present: fc.boolean(),
    value: fc.constantFrom("", "a: o1", "a|b|knows"),
    at: stampArb,
    by: nameArb,
  }),
  fc.record({
    type: fc.constant("entity.alias" as const),
    alias: nameArb,
    target: nameArb,
    at: stampArb,
    by: nameArb,
  }),
  fc.record({
    type: fc.constant("entity.alias.remove" as const),
    alias: nameArb,
    at: stampArb,
    by: nameArb,
  }),
  fc.record({
    type: fc.constant("purge.marker" as const),
    markerId: markerArb,
    targets: fc.constant({
      opIds: ["2026-01-01T00:00:00.000Z|n1|0"] as string[],
      digests: [{ kind: "entityName" as const, salt: "salt", sha256: "digest" }] as {
        kind: "entityName"
        salt: string
        sha256: string
      }[],
    }),
    createdAt: stampArb,
  }),
  fc.record({
    type: fc.constant("purge.redacted" as const),
    markerId: markerArb,
    targetOpId: fc.constant("2026-01-01T00:00:00.000Z|n1|0"),
    kind: fc.constantFrom("entity", "observation"),
    opaqueRef: fc.constantFrom("ref1", "ref2"),
  }),
  fc.record({
    type: fc.constant("purge.ack" as const),
    markerId: markerArb,
    ackingNode: nameArb,
    shards: fc.constant({}),
    blobs: fc.constant([] as string[]),
  }),
)

const draftsArb = fc.array(draftArb, { maxLength: 30 })
const batchesArb = fc.array(fc.array(draftArb, { maxLength: 4 }), { maxLength: 5 })

/** Materialize batches with transaction tags and replicated idempotency records. */
function materializeBatches(
  batches: readonly (readonly OperationDraft[])[],
  node: string,
): Operation[] {
  const ops: Operation[] = []
  let seq = 0
  for (const [batchIndex, batch] of batches.entries()) {
    if (batch.length === 0) {
      continue
    }
    const stamped = materialize(batch, node, seq)
    seq += batch.length
    const txId = `tx-${node}-${batchIndex}`
    const tagged = batch.length >= 2
    const idempotency = tagged && batchIndex % 2 === 0
    for (const [index, operation] of stamped.entries()) {
      ops.push(
        OperationSchema.parse({
          ...operation,
          ...(tagged ? { tx: { id: txId, index, count: batch.length } } : {}),
          ...(idempotency
            ? {
                idempotency: {
                  key: `key-${node}-${batchIndex}`,
                  actor: "operator",
                  scope: "default",
                  requestHash: `request-${batchIndex}`,
                  txId,
                },
              }
            : {}),
        }),
      )
    }
  }
  return ops
}

/** Canonical serialization of the complete fold state, including every metadata map. */
function foldedKey(ops: readonly Operation[]): string {
  return JSON.stringify(foldState(ops), (_key, value: unknown) => {
    if (value instanceof Map) {
      return [...value.entries()].sort(([left], [right]) =>
        String(left).localeCompare(String(right)),
      )
    }
    return value
  })
}

describe("CRDT laws", () => {
  it("is idempotent: folding the same operations twice changes nothing", () => {
    fc.assert(
      fc.property(batchesArb, (batches) => {
        const ops = materializeBatches(batches, "n1")
        expect(foldedKey([...ops, ...ops])).toBe(foldedKey(ops))
      }),
    )
  })

  it("collecting the local shard after pruning preserves the folded graph", async () => {
    await fc.assert(
      fc.asyncProperty(draftsArb, async (drafts) => {
        const log = new ShardLog(new MemoryBackend(), "n1")
        if (drafts.length > 0) {
          await log.append(drafts)
        }
        const before = foldOperations(await log.read())
        await log.compact()
        await log.gc(COLLECT_ALL)
        expect(foldOperations(await log.read())).toEqual(before)
      }),
    )
  })

  it("is commutative: operation order does not matter", () => {
    fc.assert(
      fc.property(batchesArb, (batches) => {
        const ops = materializeBatches(batches, "n1")
        expect(foldedKey([...ops].reverse())).toBe(foldedKey(ops))
      }),
    )
  })

  it("converges when two nodes exchange their logs in either order", () => {
    fc.assert(
      fc.property(batchesArb, batchesArb, (left, right) => {
        const a = materializeBatches(left, "n1")
        const b = materializeBatches(right, "n2")
        const merged = foldedKey([...a, ...b])
        expect(foldedKey([...b, ...a])).toBe(merged)
        expect(foldedKey([...a, ...b, ...a, ...b])).toBe(merged)
      }),
    )
  })

  it("is associative: grouping three shards in any order yields the same state", () => {
    fc.assert(
      fc.property(batchesArb, batchesArb, batchesArb, (one, two, three) => {
        const a = materializeBatches(one, "n1")
        const b = materializeBatches(two, "n2")
        const c = materializeBatches(three, "n3")
        const expected = foldedKey([...a, ...b, ...c])
        expect(foldedKey([...c, ...b, ...a])).toBe(expected)
        expect(foldedKey([...b, ...a, ...c])).toBe(expected)
        expect(foldedKey([...a, ...c, ...b])).toBe(expected)
      }),
    )
  })

  it("reaches the same state when two nodes replay each other's operations", () => {
    fc.assert(
      fc.property(batchesArb, batchesArb, (left, right) => {
        // Each node applies its own operations, then receives the other's.
        const a = materializeBatches(left, "n1")
        const b = materializeBatches(right, "n2")
        expect(foldedKey([...a, ...b])).toBe(foldedKey([...b, ...a]))
      }),
    )
  })

  it("preserves the merged graph when a shard is compacted", async () => {
    await fc.assert(
      fc.asyncProperty(draftsArb, draftsArb, async (left, right) => {
        const a = new ShardLog(new MemoryBackend(), "n1")
        const b = new ShardLog(new MemoryBackend(), "n2")
        await a.append(left)
        await b.append(right)
        const merged = foldOperations([...(await a.read()), ...(await b.read())])
        await a.compact()
        expect(foldOperations([...(await a.read()), ...(await b.read())])).toEqual(merged)
      }),
    )
  })
})

type Step =
  | { kind: "create"; name: string; entityType: string; observations: string[] }
  | { kind: "add"; name: string; content: string }
  | { kind: "delete"; name: string }
  | { kind: "rel"; from: string; to: string }
  | { kind: "unrel"; from: string; to: string }
  | { kind: "delobs"; name: string; content: string }
  | { kind: "rename"; name: string; to: string }

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant("create" as const),
    name: nameArb,
    entityType: typeArb,
    observations: fc.array(contentArb, { maxLength: 2 }),
  }),
  fc.record({ kind: fc.constant("add" as const), name: nameArb, content: contentArb }),
  fc.record({ kind: fc.constant("delete" as const), name: nameArb }),
  fc.record({ kind: fc.constant("rel" as const), from: nameArb, to: nameArb }),
  fc.record({ kind: fc.constant("unrel" as const), from: nameArb, to: nameArb }),
  fc.record({ kind: fc.constant("delobs" as const), name: nameArb, content: contentArb }),
  fc.record({ kind: fc.constant("rename" as const), name: nameArb, to: nameArb }),
)

/** Apply a script the way a client would, ignoring the official "not found" rejections. */
async function play(graph: MemoryGraph, steps: readonly Step[]): Promise<void> {
  for (const step of steps) {
    try {
      switch (step.kind) {
        case "create":
          await graph.createEntities([
            { name: step.name, entityType: step.entityType, observations: step.observations },
          ])
          break
        case "add":
          await graph.addObservations([{ entityName: step.name, contents: [step.content] }])
          break
        case "delete":
          await graph.deleteEntities([step.name])
          break
        case "rel":
          await graph.createRelations([{ from: step.from, to: step.to, relationType: "r" }])
          break
        case "unrel":
          await graph.deleteRelations([{ from: step.from, to: step.to, relationType: "r" }])
          break
        case "delobs":
          await graph.deleteObservations([{ entityName: step.name, observations: [step.content] }])
          break
        case "rename":
          await graph.updateEntities([{ name: step.name, newName: step.to }])
          break
      }
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith("Entity with name")) {
        throw error
      }
    }
  }
}

/** Copy every shard the source has and the target lacks. */
async function copyShards(from: SyncBackend, to: SyncBackend): Promise<void> {
  for (const name of await from.list()) {
    if ((await to.read(name)) === undefined) {
      const text = await from.read(name)
      if (text !== undefined) {
        await to.append(name, text)
      }
    }
  }
}

describe("CRDT convergence across replicas", () => {
  it("two replicas reach the same graph after exchanging shards", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(stepArb, { maxLength: 15 }),
        fc.array(stepArb, { maxLength: 15 }),
        async (left, right) => {
          const backendA = new MemoryBackend()
          const backendB = new MemoryBackend()
          const replicaA = new MemoryGraph(new ShardLog(backendA, "n1"))
          const replicaB = new MemoryGraph(new ShardLog(backendB, "n2"))
          await play(replicaA, left)
          await play(replicaB, right)
          await copyShards(backendA, backendB)
          await copyShards(backendB, backendA)
          expect(await replicaA.readGraph()).toEqual(await replicaB.readGraph())
        },
      ),
    )
  })
})
