// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { collectionGuard } from "../../src/gossip/collection.js"
import { foldOperations, foldState } from "../../src/graph/fold.js"
import { MemoryGraph } from "../../src/graph/graph.js"
import type { Operation } from "../../src/graph/operations.js"
import type { OperationLog } from "../../src/store/log.js"
import { ShardLog } from "../../src/store/log.js"
import { MemoryBackend } from "../../src/sync/memory.js"
import { op } from "../support/operations.js"

class FixedLog implements OperationLog {
  readonly nodeId = "n1"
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

function liveGraph(node = "n1"): { graph: MemoryGraph; log: ShardLog; backend: MemoryBackend } {
  const backend = new MemoryBackend()
  const log = new ShardLog(backend, node)
  return { graph: new MemoryGraph(log), log, backend }
}

async function seed(graph: MemoryGraph): Promise<void> {
  await graph.createEntities([
    { name: "Ada", entityType: "person", observations: [] },
    { name: "Bob", entityType: "person", observations: [] },
  ])
}

describe("provenance and confirmation", () => {
  it("round-trips annotation metadata and applies LWW", async () => {
    const { graph } = liveGraph()
    await seed(graph)
    await graph.setObservations([
      {
        entityName: "Ada",
        key: "role",
        value: "analyst",
        source: "https://example.test/ada",
        expiresAt: "2030-01-01T00:00:00.000Z",
      },
    ])
    const first = await graph.metadata()
    expect(first.observations.get("Ada")?.get("role: analyst")).toEqual({
      source: "https://example.test/ada",
      expiresAt: "2030-01-01T00:00:00.000Z",
      expired: false,
    })
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "second-source" },
    ])
    const second = await graph.metadata()
    expect(second.observations.get("Ada")?.get("role: analyst")).toEqual({
      source: "second-source",
    })
  })

  it("shows metadata only while the observation is present and newer than its delete", async () => {
    const { graph } = liveGraph()
    await seed(graph)
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "src" },
    ])
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", confirm: true },
    ])
    expect(
      (await graph.metadata()).observations.get("Ada")?.get("role: analyst")?.confirmedAt,
    ).toBeDefined()
    await graph.deleteObservations([{ entityName: "Ada", observations: ["role: analyst"] }])
    expect((await graph.metadata()).observations.get("Ada")?.get("role: analyst")).toBeUndefined()
    await graph.addObservations([{ entityName: "Ada", contents: ["role: analyst"] }])
    // Deleting and re-adding the same content does not revive old provenance.
    expect((await graph.metadata()).observations.get("Ada")?.get("role: analyst")).toBeUndefined()
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", confirm: true },
    ])
    expect(
      (await graph.metadata()).observations.get("Ada")?.get("role: analyst")?.confirmedAt,
    ).toBeDefined()
  })

  it("keeps the graph byte-identical on confirmation and touches one op on unchanged metadata", async () => {
    const { graph, log } = liveGraph()
    await seed(graph)
    await graph.setObservations([{ entityName: "Ada", key: "role", value: "analyst" }])
    const before = JSON.stringify(await graph.readGraph())
    const beforeOps = (await log.read()).length
    const unchanged = await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst" },
    ])
    expect(unchanged.results[0]?.action).toBe("unchanged")
    expect((await log.read()).length).toBe(beforeOps)

    const confirmed = await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", confirm: true },
    ])
    expect(confirmed.results[0]).toMatchObject({ action: "unchanged", confirmed: true })
    expect((await log.read()).length).toBe(beforeOps + 1)
    expect((await log.read()).at(-1)?.type).toBe("observation.confirm")
    expect(JSON.stringify(await graph.readGraph())).toBe(before)

    const annotated = await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "src" },
    ])
    expect(annotated.results[0]).toMatchObject({
      action: "unchanged",
      metadataUpdated: true,
    })
    expect((await log.read()).at(-1)?.type).toBe("observation.annotate")
    expect(JSON.stringify(await graph.readGraph())).toBe(before)
  })

  it("copies metadata on rename, content replace and merge with fresh ops", async () => {
    const { graph } = liveGraph()
    await seed(graph)
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "src" },
    ])
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", confirm: true },
    ])
    await graph.updateEntities([{ name: "Ada", newName: "Ada Lovelace" }])
    const renamed = (await graph.metadata()).observations.get("Ada Lovelace")?.get("role: analyst")
    expect(renamed).toMatchObject({ source: "src" })
    expect(renamed?.confirmedAt).toBeDefined()

    await graph.updateObservations([
      { entityName: "Ada Lovelace", oldContent: "role: analyst", newContent: "role: lead" },
    ])
    expect(
      (await graph.metadata()).observations.get("Ada Lovelace")?.get("role: lead"),
    ).toMatchObject({ source: "src" })

    await graph.setObservations([
      { entityName: "Bob", key: "role", value: "engineer", source: "bob-src" },
    ])
    await graph.mergeEntities([{ from: "Ada Lovelace", into: "Bob" }])
    expect((await graph.metadata()).observations.get("Bob")?.get("role: lead")).toMatchObject({
      source: "src",
    })
  })

  it("keeps the target observation metadata when update collapses onto an existing content", async () => {
    const { graph } = liveGraph()
    await graph.createEntities([
      {
        name: "Ada",
        entityType: "person",
        observations: ["role: analyst", "role: engineer"],
      },
    ])
    await graph.setObservations([
      {
        entityName: "Ada",
        key: "role",
        value: "analyst",
        source: "old-source",
      },
    ])
    await graph.setObservations([
      {
        entityName: "Ada",
        key: "role",
        value: "engineer",
        source: "target-source",
      },
    ])
    await graph.updateObservations([
      { entityName: "Ada", oldContent: "role: analyst", newContent: "role: engineer" },
    ])
    expect((await graph.readGraph()).entities[0]?.observations).toEqual(["role: engineer"])
    expect((await graph.metadata()).observations.get("Ada")?.get("role: engineer")).toMatchObject({
      source: "target-source",
    })
  })

  it("carries metadata through chained copies in one batch", async () => {
    const { graph } = liveGraph()
    await seed(graph)
    await graph.createEntities([{ name: "Cara", entityType: "person", observations: [] }])
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "src" },
    ])
    await graph.updateEntities([
      { name: "Ada", newName: "A1" },
      { name: "A1", newName: "A2" },
    ])
    expect((await graph.metadata()).observations.get("A2")?.get("role: analyst")).toMatchObject({
      source: "src",
    })
    await graph.updateObservations([
      { entityName: "A2", oldContent: "role: analyst", newContent: "role: first" },
      { entityName: "A2", oldContent: "role: first", newContent: "role: final" },
    ])
    expect((await graph.metadata()).observations.get("A2")?.get("role: final")).toMatchObject({
      source: "src",
    })
    await graph.mergeEntities([
      { from: "A2", into: "Bob" },
      { from: "Bob", into: "Cara" },
    ])
    expect((await graph.metadata()).observations.get("Cara")?.get("role: final")).toMatchObject({
      source: "src",
    })
  })

  it("copies source metadata onto shared observations when merging", async () => {
    const { graph } = liveGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
      { name: "Bob", entityType: "person", observations: ["role: analyst"] },
    ])
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "src" },
    ])
    await graph.mergeEntities([{ from: "Ada", into: "Bob" }])
    expect((await graph.metadata()).observations.get("Bob")?.get("role: analyst")).toMatchObject({
      source: "src",
    })
  })

  it("keeps metadata out of the graph fold and out of read_conflicts", async () => {
    const ops: Operation[] = [
      op({ type: "entity.create", name: "Ada", entityType: "person" }, { seq: 0 }),
      op({ type: "observation.add", entityName: "Ada", content: "a" }, { seq: 1 }),
      op(
        {
          type: "observation.annotate",
          entityName: "Ada",
          content: "a",
          source: "web",
          at: "2026-01-01T00:00:00.000Z",
          by: "n1",
        },
        { seq: 2 },
      ),
      op(
        {
          type: "observation.confirm",
          entityName: "Ada",
          content: "a",
          at: "2026-01-01T00:00:00.000Z",
          by: "n1",
        },
        { seq: 3 },
      ),
    ]
    const graph = new MemoryGraph(new FixedLog(ops))
    expect(await graph.readGraph()).toEqual({
      entities: [{ name: "Ada", entityType: "person", observations: ["a"] }],
      relations: [],
    })
    expect((await graph.conflicts()).conflicts).toEqual([])
    expect(
      foldOperations(
        ops.filter(
          (entry) =>
            !entry.type.startsWith("observation.") ||
            entry.type === "observation.add" ||
            entry.type === "observation.delete",
        ),
      ),
    ).toEqual(await graph.readGraph())
  })
})

describe("review and freshness", () => {
  const old = "2026-01-01T00:00:00.000Z"
  const now = new Date("2026-03-01T00:00:00.000Z")

  it("lists expired facts, unconfirmed entities and contested elements", async () => {
    const ops: Operation[] = [
      op({ type: "entity.create", name: "Ada", entityType: "person" }, { ts: old, seq: 0 }),
      op({ type: "observation.add", entityName: "Ada", content: "a" }, { ts: old, seq: 1 }),
      op(
        {
          type: "observation.annotate",
          entityName: "Ada",
          content: "a",
          expiresAt: "2026-02-01T00:00:00.000Z",
          at: old,
          by: "n1",
        },
        { ts: old, seq: 2 },
      ),
      op(
        { type: "entity.create", name: "Bob", entityType: "person" },
        { ts: old, seq: 3, node: "n2" },
      ),
      op(
        { type: "entity.create", name: "Bob", entityType: "place" },
        { ts: old, seq: 4, node: "n3" },
      ),
    ]
    const graph = new MemoryGraph(new FixedLog(ops))
    const report = await graph.review({ now, days: 30 })
    const kinds = report.items.map((item) => item.kind)
    expect(kinds).toContain("expired")
    expect(kinds).toContain("unconfirmed")
    expect(kinds).toContain("contested")
    expect(report.items.find((item) => item.kind === "expired")).toMatchObject({
      entityName: "Ada",
      content: "a",
      expiresAt: "2026-02-01T00:00:00.000Z",
    })
    expect(report.items.find((item) => item.kind === "contested")?.element).toContain("Bob")
    // A recent logical confirmation refreshes Ada, while Bob stays unconfirmed.
    const withConfirm: Operation[] = [
      ...ops,
      op(
        {
          type: "observation.confirm",
          entityName: "Ada",
          content: "a",
          at: "2026-02-20T00:00:00.000Z",
          by: "n1",
        },
        { ...{ ts: "2026-02-20T00:00:00.000Z" }, seq: 5 },
      ),
    ]
    const refreshed = await new MemoryGraph(new FixedLog(withConfirm)).review({ now, days: 30 })
    expect(
      refreshed.items.filter((item) => item.kind === "unconfirmed").map((item) => item.entityName),
    ).not.toContain("Ada")
  })

  it("does not count purged operations as recent activity in review", async () => {
    const added = op(
      { type: "observation.add", entityName: "Ada", content: "a" },
      { ts: "2026-02-20T00:00:00.000Z", seq: 1 },
    )
    const ops: Operation[] = [
      op({ type: "entity.create", name: "Ada", entityType: "person" }, { ts: old, seq: 0 }),
      added,
      op(
        {
          type: "purge.marker",
          markerId: "purge-recent",
          targets: { opIds: [added.id], digests: [] },
          createdAt: "2026-02-20T00:00:01.000Z",
        },
        { ts: "2026-02-20T00:00:01.000Z", seq: 2 },
      ),
    ]
    const report = await new MemoryGraph(new FixedLog(ops)).review({ now, days: 30 })
    expect(
      report.items.some((item) => item.kind === "unconfirmed" && item.entityName === "Ada"),
    ).toBe(true)
  })

  it("uses logical confirmation freshness in stats", async () => {
    const confirmedAt = new Date(Date.now() - 24 * 60 * 60_000).toISOString()
    const ops: Operation[] = [
      op(
        { type: "entity.create", name: "Ada", entityType: "person" },
        { ts: old, seq: 0, node: "n1" },
      ),
      op(
        { type: "observation.add", entityName: "Ada", content: "a" },
        { ts: old, seq: 1, node: "n1" },
      ),
      op(
        {
          type: "observation.confirm",
          entityName: "Ada",
          content: "a",
          at: confirmedAt,
          by: "n1",
        },
        { ts: old, seq: 2, node: "n1" },
      ),
    ]
    const stats = await new MemoryGraph(new FixedLog(ops)).stats()
    // The recent logical confirmation keeps the entity out of the stale window.
    expect(stats.stale).not.toContain("Ada")
  })
})

describe("metadata collection", () => {
  it("orders observation attachments independently of fold order", () => {
    const firstHash = "a".repeat(64)
    const secondHash = "b".repeat(64)
    const ops: Operation[] = [
      op({ type: "entity.create", name: "Ada", entityType: "person" }, { seq: 0 }),
      op({ type: "observation.add", entityName: "Ada", content: "doc: report" }, { seq: 1 }),
      op(
        {
          type: "observation.attachment",
          entityName: "Ada",
          content: "doc: report",
          hash: firstHash,
          mime: "text/plain",
          name: "first.txt",
          at: "2026-01-01T00:00:00.000Z",
          by: "n1",
        },
        { seq: 2 },
      ),
      op(
        {
          type: "observation.attachment",
          entityName: "Ada",
          content: "doc: report",
          hash: secondHash,
          mime: "text/plain",
          name: "second.txt",
          at: "2026-01-01T00:00:01.000Z",
          by: "n1",
        },
        { seq: 3 },
      ),
    ]
    const forward = foldState(ops)
      .metadataView()
      .observations.get("Ada")
      ?.get("doc: report")?.attachments
    const reversed = foldState([...ops].reverse())
      .metadataView()
      .observations.get("Ada")
      ?.get("doc: report")?.attachments
    expect(forward?.map((attachment) => attachment.hash)).toEqual([firstHash, secondHash])
    expect(reversed).toEqual(forward)
  })

  it("compacts metadata clears independently per cleared field", async () => {
    const { graph, log } = liveGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    await graph.setObservations([
      {
        entityName: "Ada",
        key: "role",
        value: "analyst",
        source: "src",
        confirm: true,
      },
    ])
    await graph.appendDrafts([
      {
        type: "observation.metadata.clear",
        entityName: "Ada",
        content: "role: analyst",
        fields: ["annotation"],
      },
      {
        type: "observation.metadata.clear",
        entityName: "Ada",
        content: "role: analyst",
        fields: ["confirmation"],
      },
    ])
    await log.compact()
    const ops = await log.read()
    expect(ops.filter((entry) => entry.type === "observation.metadata.clear")).toHaveLength(2)
    const entry = foldState(ops).metadataView().observations.get("Ada")?.get("role: analyst")
    expect(entry?.source).toBeUndefined()
    expect(entry?.confirmedAt).toBeUndefined()
  })

  it("drops observation metadata with its collected element and never counts it as an element", async () => {
    const { graph, log } = liveGraph()
    await seed(graph)
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "src" },
    ])
    await graph.deleteObservations([{ entityName: "Ada", observations: ["role: analyst"] }])
    const before = foldOperations(await log.read())
    const result = await log.gc(collectionGuard({ suspended: false, peers: [], local: new Map() }))
    expect(result.frozen).toBe(0)
    const ops = await log.read()
    expect(ops.some((entry) => entry.type === "observation.annotate")).toBe(false)
    expect(foldOperations(ops)).toEqual(before)
  })
})
