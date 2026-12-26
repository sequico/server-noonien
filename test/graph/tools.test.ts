// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { MemoryGraph } from "../../src/graph/graph.js"
import { ShardLog } from "../../src/store/log.js"
import { MemoryBackend } from "../../src/sync/memory.js"

function newGraph(node = "n1"): { graph: MemoryGraph; backend: MemoryBackend } {
  const backend = new MemoryBackend()
  return { graph: new MemoryGraph(new ShardLog(backend, node)), backend }
}

async function seed(graph: MemoryGraph): Promise<void> {
  await graph.createEntities([
    { name: "Ada", entityType: "person", observations: ["mathematician", "lives in London"] },
    { name: "Bob", entityType: "person", observations: ["engineer", "lives in Rome"] },
    { name: "Rome", entityType: "city", observations: ["capital of Italy"] },
  ])
  await graph.createRelations([{ from: "Bob", to: "Rome", relationType: "lives in" }])
}

describe("read_changes", () => {
  it("returns what an operation touched and the names deleted, and never a compact marker", async () => {
    const { graph } = newGraph()
    await seed(graph)
    const past = new Date(Date.now() - 60 * 60 * 1000)
    await graph.createEntities([{ name: "Zoe", entityType: "person", observations: ["doctor"] }])
    await graph.deleteEntities(["Bob"])
    const changes = await graph.changes(past)
    expect(changes.entities.map((entity) => entity.name)).toEqual(
      expect.arrayContaining(["Zoe", "Rome"]),
    )
    expect(changes.entities.map((entity) => entity.name)).not.toContain("Bob")
    expect(changes.deleted).toEqual(["Bob"])
    expect(changes.until >= changes.since).toBe(true)
  })

  it("clamps a since in the future instead of answering nothing", async () => {
    const { graph } = newGraph()
    await seed(graph)
    const future = new Date(Date.now() + 60 * 60 * 1000)
    const changes = await graph.changes(future)
    expect(changes.entities.map((entity) => entity.name)).toEqual(
      expect.arrayContaining(["Ada", "Bob"]),
    )
    await expect(graph.changes(new Date("invalid"))).rejects.toThrow(/since must be/)
    await expect(graph.changes(undefined, { until: new Date("invalid") })).rejects.toThrow(
      /until must be/,
    )
  })
})

describe("find_nodes", () => {
  it("matches every word as a prefix and finds what a literal search cannot", async () => {
    const { graph } = newGraph()
    await seed(graph)
    const found = await graph.findNodes("lives rome")
    expect(found.entities.map((entity) => entity.name)).toEqual(expect.arrayContaining(["Bob"]))
    // `port` matches a word beginning with it, never one that merely contains it.
    await graph.createEntities([
      { name: "Helpdesk", entityType: "team", observations: ["support calls"] },
    ])
    const literal = await graph.searchNodes("port")
    const word = await graph.findNodes("port")
    expect(literal.entities.map((entity) => entity.name)).toContain("Helpdesk")
    expect(word.entities.map((entity) => entity.name)).not.toContain("Helpdesk")
  })

  it("keeps a field ahead of a position: a late name prefix still beats a type match", async () => {
    const { graph } = newGraph()
    const late = `${Array.from({ length: 120 }, (_unused, index) => `w${index}`).join(" ")} ports`
    await graph.createEntities([
      { name: late, entityType: "note", observations: [] },
      // Its entityType is the term itself, the best a type field can do.
      { name: "Zed", entityType: "port", observations: [] },
    ])
    const found = await graph.findNodes("port")
    expect(found.entities[0]?.name).toBe(late)
  })

  it("requires a key and value filter to match the observation value", async () => {
    const { graph } = newGraph()
    await graph.createEntities([
      { name: "Bare", entityType: "person", observations: ["role"] },
      { name: "Analyst", entityType: "person", observations: ["role: analyst"] },
    ])
    const match = await graph.findNodes("", { key: "role", value: "analyst" })
    expect(match.entities.map((entity) => entity.name)).toEqual(["Analyst"])
    const empty = await graph.findNodes("", { key: "role", value: "" })
    expect(empty.entities.map((entity) => entity.name)).toEqual(["Bare"])
  })

  it("ranks a name hit above an observation hit", async () => {
    const { graph } = newGraph()
    await seed(graph)
    await graph.createEntities([
      { name: "London notes", entityType: "note", observations: ["nothing here"] },
    ])
    const found = await graph.findNodes("London")
    expect(found.entities[0]?.name).toBe("London notes")
  })

  it("orders by the newest touching operation when sort is recent", async () => {
    const { graph } = newGraph()
    await graph.createEntities([
      { name: "First", entityType: "note", observations: ["state: initial"] },
      { name: "Second", entityType: "note", observations: ["state: initial"] },
    ])
    await graph.addObservations([{ entityName: "First", contents: ["state: updated"] }])
    const recent = await graph.findNodes("", { sort: "recent" })
    expect(recent.entities.map((entity) => entity.name)).toEqual(["First", "Second"])
    expect(recent.entities[0]).toMatchObject({ changedBy: "n1" })
    expect(recent.entities[0]?.updatedAt).toEqual(expect.any(String))
    const relevance = await graph.findNodes("", { sort: "relevance" })
    expect(relevance.entities.map((entity) => entity.name)).toEqual(["First", "Second"])
    expect(relevance.entities[0]?.changedBy).toBe("n1")
  })
})

describe("expand_nodes", () => {
  it("adds the neighbours at depth 1 and marks a truncated walk", async () => {
    const { graph } = newGraph()
    await seed(graph)
    const opened = await graph.openNodes(["Bob"])
    const expanded = await graph.expandNodes(["Bob"])
    // Same relations, because both report the ones incident to the result — but the walk
    // also brings the neighbour's content, which is the point of it.
    expect(expanded.relations).toEqual(opened.relations)
    expect(expanded.entities.map((entity) => entity.name)).toEqual(["Bob", "Rome"])
    expect(expanded.truncated).toBe(false)
    const capped = await graph.expandNodes(["Bob"], { depth: 2, limit: 1 })
    expect(capped.entities).toHaveLength(1)
    expect(capped.truncated).toBe(true)
  })

  it("traverses and returns only the requested relation types", async () => {
    const { graph } = newGraph()
    await seed(graph)
    await graph.createRelations([{ from: "Ada", to: "Bob", relationType: "knows" }])
    const expanded = await graph.expandNodes(["Ada"], {
      depth: 2,
      relationTypes: ["knows"],
    })
    expect(expanded.entities.map((entity) => entity.name)).toEqual(["Ada", "Bob"])
    expect(expanded.relations.map((relation) => relation.relationType)).toEqual(["knows"])
    const none = await graph.expandNodes(["Ada"], { depth: 2, relationTypes: [] })
    expect(none.entities.map((entity) => entity.name)).toEqual(["Ada"])
    expect(none.relations).toEqual([])
  })
})

describe("resolve_conflict", () => {
  it("writes nothing when the graph already agrees and restores a tombstoned observation", async () => {
    const { graph, backend } = newGraph()
    await seed(graph)
    const unchanged = await graph.resolveConflicts([
      { entityName: "Ada", content: "mathematician", keep: true },
    ])
    expect(unchanged.results[0]?.changed).toBe(false)

    await graph.deleteObservations([{ entityName: "Ada", observations: ["mathematician"] }])
    const restored = await graph.resolveConflicts([
      { entityName: "Ada", content: "mathematician", keep: true },
    ])
    expect(restored.results[0]?.changed).toBe(true)
    const read = await graph.openNodes(["Ada"])
    expect(read.entities[0]?.observations).toContain("mathematician")

    const kinds = new Set((await new ShardLog(backend, "n1").read()).map((op) => op.type))
    expect([...kinds].sort()).toEqual([
      "entity.create",
      "observation.add",
      "observation.delete",
      "relation.add",
    ])
  })

  it("records a settle marker for a contested element", async () => {
    const backend = new MemoryBackend()
    const one = new MemoryGraph(new ShardLog(backend, "n1"))
    const two = new MemoryGraph(new ShardLog(backend, "n2"))
    await one.appendDrafts([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "math" },
    ])
    await two.appendDrafts([{ type: "observation.add", entityName: "Ada", content: "math" }])
    expect((await one.conflicts()).conflicts).toHaveLength(1)
    const resolved = await one.resolveConflicts([
      { entityName: "Ada", content: "math", keep: true },
    ])
    expect(resolved.results[0]?.changed).toBe(true)
    expect(resolved.metadataOnly).toBe(true)
    expect((await one.conflicts()).conflicts).toEqual([])
    expect(
      (await one.readOperations()).some((operation) => operation.type === "conflict.settle"),
    ).toBe(true)
  })

  it("applies contradictory batch entries in order", async () => {
    const backend = new MemoryBackend()
    const one = new MemoryGraph(new ShardLog(backend, "n1"))
    const two = new MemoryGraph(new ShardLog(backend, "n2"))
    await one.appendDrafts([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "math" },
    ])
    await two.appendDrafts([{ type: "observation.add", entityName: "Ada", content: "math" }])
    await one.resolveConflicts([
      { entityName: "Ada", content: "math", keep: false },
      { entityName: "Ada", content: "math", keep: true },
    ])
    const entity = (await one.openNodes(["Ada"])).entities[0]
    expect(entity?.observations).toContain("math")
    expect((await one.conflicts()).conflicts).toEqual([])
  })

  it("drops a relation and refuses to keep one with a missing endpoint", async () => {
    const { graph } = newGraph()
    await seed(graph)
    const dropped = await graph.resolveConflicts([
      { from: "Bob", to: "Rome", relationType: "lives in", keep: false },
    ])
    expect(dropped.results[0]?.changed).toBe(true)
    await expect(
      graph.resolveConflicts([
        { from: "Bob", to: "Atlantis", relationType: "lives in", keep: true },
      ]),
    ).rejects.toThrow(/not found/)
    await expect(
      graph.resolveConflicts([{ entityName: "Ghost", content: "x", keep: true }]),
    ).rejects.toThrow(/not found/)
  })
})

describe("set_observations", () => {
  it("adds, replaces, and collapses a drifted twin into one observation", async () => {
    const { graph } = newGraph()
    await seed(graph)
    await graph.addObservations([{ entityName: "Ada", contents: ["version 1.0", "version: 1.1"] }])
    const result = await graph.setObservations([
      { entityName: "Ada", key: "version", value: "1.2" },
    ])
    expect(result.results[0]?.action).toBe("replaced")
    const read = await graph.openNodes(["Ada"])
    const owned = (read.entities[0]?.observations ?? []).filter(
      (content) => content === "version" || content.startsWith("version: "),
    )
    expect(owned).toEqual(["version: 1.2"])
  })

  it("writing the value a key already holds changes nothing", async () => {
    const { graph } = newGraph()
    await seed(graph)
    await graph.setObservations([{ entityName: "Ada", key: "version", value: "1.2" }])
    const again = await graph.setObservations([{ entityName: "Ada", key: "version", value: "1.2" }])
    expect(again.results[0]?.action).toBe("unchanged")
    const read = await graph.openNodes(["Ada"])
    expect(read.entities[0]?.observations).toContain("version: 1.2")
  })

  it("checks key preconditions against visible operations only", async () => {
    const { graph } = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["version: 1.2"] },
    ])
    const added = (await graph.readOperations()).find(
      (operation) => operation.type === "observation.add",
    )
    expect(added).toBeDefined()
    await graph.deleteObservations([{ entityName: "Ada", observations: ["version: 1.2"] }])
    const deleted = (await graph.readOperations()).find(
      (operation) => operation.type === "observation.delete",
    )
    expect(deleted).toBeDefined()
    await graph.appendDrafts([
      {
        type: "purge.marker",
        markerId: "purge-delete",
        targets: { opIds: [deleted?.id ?? ""], digests: [] },
        createdAt: new Date().toISOString(),
      },
    ])
    const result = await graph.setObservations([
      { entityName: "Ada", key: "version", value: "1.2", confirm: true, version: added?.id },
    ])
    expect(result.results[0]).toMatchObject({ action: "unchanged", confirmed: true })
  })

  it("refuses a key that contains a colon and a space, and a missing entity", async () => {
    const { graph } = newGraph()
    await seed(graph)
    await expect(
      graph.setObservations([{ entityName: "Ada", key: "a: b", value: "x" }]),
    ).rejects.toThrow(/colon/)
    await expect(
      graph.setObservations([{ entityName: "Nobody", key: "a", value: "x" }]),
    ).rejects.toThrow(/not found/)
  })
})

describe("read_history", () => {
  it("reports newest first and counts a relation under both endpoints", async () => {
    const { graph } = newGraph()
    await seed(graph)
    const { entries } = await graph.history({ entityNames: ["Rome"] })
    expect(entries.length).toBeGreaterThan(0)
    expect(entries[0]?.node).toBe("n1")
    expect(entries.every((entry) => entry.entityName === "Rome")).toBe(true)
    expect(entries.some((entry) => entry.kind === "relation.add")).toBe(true)
    const ordered = entries.map((entry) => entry.ts)
    expect([...ordered].sort().reverse()).toEqual(ordered)
  })

  it("filters observation history by content or key across entities", async () => {
    const { graph } = newGraph()
    await seed(graph)
    await graph.addObservations([
      { entityName: "Ada", contents: ["status: active"] },
      { entityName: "Bob", contents: ["status: paused"] },
    ])
    const byContent = await graph.history({ content: "engineer" })
    expect(byContent.entries.map((entry) => entry.entityName)).toEqual(["Bob"])
    expect(byContent.entries[0]?.detail).toBe("engineer")
    const byKey = await graph.history({ key: "status" })
    expect(byKey.entries.map((entry) => entry.detail)).toEqual(["status: paused", "status: active"])
    const scoped = await graph.history({ entityNames: ["Ada"], content: "engineer" })
    expect(scoped.entries).toEqual([])
    await expect(graph.history({})).rejects.toThrow(/entityNames, content or key/)
  })

  it("filters history by an HLC-physical since/until window", async () => {
    const { graph } = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    await new Promise((resolve) => setTimeout(resolve, 10))
    const cut = new Date().toISOString()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await graph.addObservations([{ entityName: "Ada", contents: ["city: Rome"] }])
    const after = await graph.history({ entityNames: ["Ada"], since: cut })
    expect(after.entries.map((entry) => entry.detail)).toEqual(["city: Rome"])
    const before = await graph.history({ entityNames: ["Ada"], until: cut })
    expect(before.entries.map((entry) => entry.detail)).toContain("role: analyst")
    expect(before.entries.map((entry) => entry.detail)).not.toContain("city: Rome")
    const between = await graph.history({ content: "role: analyst", since: cut })
    expect(between.entries).toEqual([])
    await expect(graph.history({ entityNames: ["Ada"], since: "junk" })).rejects.toThrow(/since/)
    await expect(graph.history({ entityNames: ["Ada"], until: "junk" })).rejects.toThrow(/until/)
    await expect(
      graph.history({ entityNames: ["Ada"], since: new Date().toISOString(), until: cut }),
    ).rejects.toThrow(/after/)
  })
})

describe("diff", () => {
  it("reports entities and relations added, removed or changed between two cuts", async () => {
    const { graph } = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
      { name: "Bob", entityType: "person", observations: [] },
    ])
    await graph.createRelations([{ from: "Ada", to: "Bob", relationType: "knows" }])
    const from = new Date(Date.now() + 2)
    await new Promise((resolve) => setTimeout(resolve, 8))
    await graph.deleteEntities(["Bob"])
    await graph.addObservations([{ entityName: "Ada", contents: ["city: Rome"] }])
    await graph.createEntities([{ name: "Carol", entityType: "person", observations: [] }])
    await graph.createRelations([{ from: "Ada", to: "Carol", relationType: "knows" }])
    const result = await graph.diff(from, new Date())
    expect(result.entities.added.map((entity) => entity.name)).toEqual(["Carol"])
    expect(result.entities.removed.map((entity) => entity.name)).toEqual(["Bob"])
    expect(result.entities.changed.map((entry) => entry.name)).toEqual(["Ada"])
    expect(result.entities.changed[0]?.after.observations).toContain("city: Rome")
    expect(result.relations.added).toEqual([{ from: "Ada", to: "Carol", relationType: "knows" }])
    expect(result.relations.removed).toEqual([{ from: "Ada", to: "Bob", relationType: "knows" }])
    await expect(graph.diff(new Date(), from)).rejects.toThrow(/after/)
  })
})

describe("merge_entities dry run", () => {
  it("writes nothing and reports the same counts the real merge then does", async () => {
    const { graph, backend } = newGraph()
    await seed(graph)
    const before = (await new ShardLog(backend, "n1").read()).length
    const preview = await graph.mergeEntities([{ from: "Rome", into: "Ada" }], { dryRun: true })
    expect(preview.results[0]?.applied).toBe(false)
    expect((await new ShardLog(backend, "n1").read()).length).toBe(before)

    const real = await graph.mergeEntities([{ from: "Rome", into: "Ada" }])
    expect(real.results[0]?.applied).toBe(true)
    expect(real.results[0]?.observationsJoined).toBe(preview.results[0]?.observationsJoined)
    expect(real.results[0]?.relationsRepointed).toBe(preview.results[0]?.relationsRepointed)
  })
})

describe("stats", () => {
  it("counts, ranks, and calls nothing stale on a fresh graph", async () => {
    const { graph } = newGraph()
    await seed(graph)
    const stats = await graph.stats()
    expect(stats.entities).toBe(3)
    expect(stats.relations).toBe(1)
    expect(stats.observations).toBe(5)
    expect(stats.deletions).toBe(0)
    expect(stats.stale).toEqual([])
    expect(stats.largest[0]?.observations).toBe(2)
    expect(stats.byType[0]).toEqual({ entityType: "person", entities: 2 })
  })
})
