// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import * as fc from "fast-check"
import { describe, expect, it } from "vitest"
import { foldOperations, foldOperationsAt } from "../../src/graph/fold.js"
import { MemoryGraph } from "../../src/graph/graph.js"
import { encodeHlc } from "../../src/graph/hlc.js"
import type { Operation, OperationDraft } from "../../src/graph/operations.js"
import { hlcPhysicalMs } from "../../src/graph/operations.js"
import type { OperationLog } from "../../src/store/log.js"
import { materialize, op } from "../support/operations.js"

/** A fixed-operation log for deterministic as-of and window tests. */
class FixedLog implements OperationLog {
  private readonly ops: readonly Operation[]
  constructor(ops: readonly Operation[]) {
    this.ops = ops
  }
  read(): Promise<Operation[]> {
    return Promise.resolve([...this.ops])
  }
  append(): Promise<void> {
    return Promise.resolve()
  }
  compact(): Promise<{ before: number; after: number }> {
    return Promise.resolve({ before: 0, after: 0 })
  }
  prune(): Promise<{ before: number; after: number; dropped: number }> {
    return Promise.resolve({ before: 0, after: 0, dropped: 0 })
  }
  gc(): Promise<{ before: number; after: number; frozen: number }> {
    return Promise.resolve({ before: 0, after: 0, frozen: 0 })
  }
  ownShardSize(): Promise<number> {
    return Promise.resolve(0)
  }
}

function fixedGraph(ops: readonly Operation[]): MemoryGraph {
  return new MemoryGraph(new FixedLog(ops))
}

describe("as-of reads", () => {
  it("folds at a cut exactly like folding the operations at or below the bound", () => {
    const entities = ["Ada", "Bob", "Zoe"]
    const arbDraft = fc.oneof(
      fc.record({
        type: fc.constant("entity.create" as const),
        name: fc.constantFrom(...entities),
        entityType: fc.constantFrom("person", "place"),
      }),
      fc.record({
        type: fc.constant("entity.delete" as const),
        name: fc.constantFrom(...entities),
      }),
      fc.record({
        type: fc.constant("observation.add" as const),
        entityName: fc.constantFrom(...entities),
        content: fc.constantFrom("a", "b", "c"),
        slot: fc.constantFrom(0, 1),
      }),
      fc.record({
        type: fc.constant("observation.delete" as const),
        entityName: fc.constantFrom(...entities),
        content: fc.constantFrom("a", "b", "c"),
      }),
    ) as fc.Arbitrary<OperationDraft>
    fc.assert(
      fc.property(
        fc.array(arbDraft, { maxLength: 40 }),
        fc.integer({ min: 0, max: 4000 }),
        (drafts, cutOffset) => {
          const ops = materialize(drafts, "n1")
          const cut = Date.parse("2026-01-01T00:00:00.000Z") + cutOffset
          const filtered = ops.filter((operation) => hlcPhysicalMs(operation) <= cut)
          expect(foldOperationsAt(ops, cut)).toEqual(foldOperations(filtered))
          expect(foldOperationsAt(ops, cut)).toEqual(foldOperations(foldOperationsAtOps(ops, cut)))
        },
      ),
      { numRuns: 60 },
    )
  })

  it("records the graph at each cut where an entity changed", async () => {
    const ops = [
      op(
        { type: "entity.create", name: "Ada", entityType: "person" },
        {
          ts: "2026-01-01T00:00:00.000Z",
          seq: 0,
        },
      ),
      op(
        { type: "observation.add", entityName: "Ada", content: "a" },
        {
          ts: "2026-01-01T00:00:01.000Z",
          seq: 1,
        },
      ),
      op(
        { type: "observation.add", entityName: "Ada", content: "b" },
        {
          ts: "2026-01-01T00:00:02.000Z",
          seq: 2,
        },
      ),
      op({ type: "entity.delete", name: "Ada" }, { ts: "2026-01-01T00:00:03.000Z", seq: 3 }),
    ]
    const graph = fixedGraph(ops)
    const versions = await graph.versions("Ada")
    expect(versions.versions.map((version) => version.present)).toEqual([true, true, true, false])
    for (const version of versions.versions) {
      const asOf = await graph.readGraphAsOf(new Date(version.at))
      expect(asOf.entities.find((entity) => entity.name === "Ada") ?? null).toEqual(version.entity)
    }
  })

  it("returns an explicit window on the HLC-physical basis with no overlap", async () => {
    const base = Date.parse("2026-01-01T00:00:00.000Z")
    const ops = [
      op(
        { type: "entity.create", name: "Ada", entityType: "person" },
        {
          ts: "2026-01-01T00:00:00.000Z",
          seq: 0,
          hlc: encodeHlc(base, 0),
        },
      ),
      op(
        { type: "entity.create", name: "Bob", entityType: "person" },
        {
          ts: "2026-01-01T00:00:10.000Z",
          seq: 1,
          hlc: encodeHlc(base + 10_000, 0),
        },
      ),
      op(
        { type: "entity.create", name: "Zoe", entityType: "person" },
        {
          ts: "2026-01-01T00:00:20.000Z",
          seq: 2,
          hlc: encodeHlc(base + 20_000, 0),
        },
      ),
    ]
    const graph = fixedGraph(ops)
    const until = new Date(base + 20_000)
    const since = new Date(base + 10_000)
    const window = await graph.changes(since, { until })
    expect(window.since).toBe("2026-01-01T00:00:10.000Z")
    expect(window.until).toBe("2026-01-01T00:00:20.000Z")
    // Half-open: Bob at the since edge is excluded, Zoe at the until edge included.
    expect(window.entities.map((entity) => entity.name)).toEqual(["Zoe"])

    // Omitted since defaults to until - 5 minutes.
    const defaulted = await graph.changes(undefined, { until })
    expect(defaulted.since).toBe("2025-12-31T23:55:20.000Z")
    expect(defaulted.entities.map((entity) => entity.name)).toEqual(["Ada", "Bob", "Zoe"])
  })

  it("excludes future-skewed operations from the default changes window", async () => {
    const now = Date.now()
    const ops = [
      op(
        { type: "entity.create", name: "Ada", entityType: "person" },
        { ts: new Date(now - 60_000).toISOString(), seq: 0 },
      ),
      op(
        { type: "entity.create", name: "Future", entityType: "person" },
        { ts: new Date(now + 60_000).toISOString(), seq: 1 },
      ),
    ]
    const window = await fixedGraph(ops).changes(new Date(now - 3_600_000))
    expect(window.entities.map((entity) => entity.name)).toContain("Ada")
    expect(window.entities.map((entity) => entity.name)).not.toContain("Future")
  })

  it("keeps a future-skewed operation in the current view but out of an earlier asOf", async () => {
    const skew = Date.parse("2026-01-01T00:10:00.000Z")
    const base = Date.parse("2026-01-01T00:00:00.000Z")
    const ops = [
      op(
        { type: "entity.create", name: "Ada", entityType: "person" },
        {
          ts: "2026-01-01T00:00:00.000Z",
          seq: 0,
          hlc: encodeHlc(base, 0),
        },
      ),
      op(
        { type: "entity.create", name: "Future", entityType: "person" },
        {
          ts: "2026-01-01T00:00:00.000Z",
          seq: 1,
          hlc: encodeHlc(skew, 0),
        },
      ),
    ]
    const graph = fixedGraph(ops)
    const now = await graph.readGraph()
    expect(now.entities.map((entity) => entity.name)).toEqual(["Ada", "Future"])
    const earlier = await graph.readGraphAsOf(new Date(base + 1_000))
    expect(earlier.entities.map((entity) => entity.name)).toEqual(["Ada"])
    const later = await graph.readGraphAsOf(new Date(skew))
    expect(later.entities.map((entity) => entity.name)).toEqual(["Ada", "Future"])
  })

  it("composes explicit windows over the returned cursors", async () => {
    const t = (ms: number): string => new Date(ms).toISOString()
    const base = Date.parse("2026-01-01T00:00:00.000Z")
    const ops = [
      op(
        { type: "entity.create", name: "Ada", entityType: "person" },
        {
          ts: t(base),
          seq: 0,
          hlc: encodeHlc(base, 0),
        },
      ),
      op(
        { type: "observation.add", entityName: "Ada", content: "a" },
        {
          ts: t(base + 1_000),
          seq: 1,
          hlc: encodeHlc(base + 1_000, 0),
        },
      ),
      op(
        { type: "entity.delete", name: "Ada" },
        {
          ts: t(base + 2_000),
          seq: 2,
          hlc: encodeHlc(base + 2_000, 0),
        },
      ),
      op(
        { type: "entity.create", name: "Bob", entityType: "person" },
        {
          ts: t(base + 3_000),
          seq: 3,
          hlc: encodeHlc(base + 3_000, 0),
        },
      ),
    ]
    const graph = fixedGraph(ops)
    const a = new Date(base)
    const b = new Date(base + 1_000)
    const c = new Date(base + 3_000)
    const first = await graph.changes(a, { until: b })
    const second = await graph.changes(b, { until: c })
    const whole = await graph.changes(a, { until: c })
    const merged = new Map<string, string>()
    for (const entity of [...first.entities, ...second.entities]) {
      merged.set(entity.name, JSON.stringify(entity))
    }
    const mergedDeleted = new Set([...first.deleted, ...second.deleted])
    const wholeDeleted = new Set(whole.deleted)
    for (const name of whole.deleted) {
      mergedDeleted.add(name)
    }
    const mergedEntities = [...merged.entries()]
      .map(([name, json]) => ({ name, json }))
      .filter(({ name }) => !wholeDeleted.has(name))
      .sort((left, right) => left.name.localeCompare(right.name))
    expect(mergedEntities).toEqual(
      whole.entities
        .slice()
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((entity) => ({ name: entity.name, json: JSON.stringify(entity) })),
    )
    expect(mergedDeleted.has("Ada")).toBe(true)
  })
})

function foldOperationsAtOps(ops: readonly Operation[], cut: number): Operation[] {
  return ops.filter((operation) => hlcPhysicalMs(operation) <= cut)
}
