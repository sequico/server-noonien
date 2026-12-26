// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { withAuthoringContext } from "../src/actor.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { ShardLog } from "../src/store/log.js"
import { MemoryBackend } from "../src/sync/memory.js"

function newGraph(): MemoryGraph {
  return new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
}

describe("F37 global historical search", () => {
  it("finds deleted observations and entities only with includeDeleted", async () => {
    const g = newGraph()
    await g.createEntities([
      { name: "Ada", entityType: "person", observations: ["old: one", "keep: two"] },
      { name: "Bob", entityType: "person", observations: ["fact: gone"] },
    ])
    await g.createRelations([{ from: "Ada", to: "Bob", relationType: "knows" }])
    await g.deleteObservations([{ entityName: "Ada", observations: ["old: one"] }])
    await g.deleteEntities(["Bob"])

    expect((await g.findNodes("old")).entities).toEqual([])
    const deletedObs = await g.findNodes("old", { includeDeleted: true })
    const ghost = deletedObs.entities.find(
      (entity) => (entity as Record<string, unknown>)["state"] === "historical",
    ) as Record<string, unknown> | undefined
    expect(ghost).toMatchObject({ name: "Ada", node: "n1" })
    expect(ghost?.["version"]).toMatch(/\|n1\|/)
    expect(ghost?.["ts"]).toBeTypeOf("string")
    expect(deletedObs.historicalLimit).toBe("retained-log")

    const deletedEntity = await g.findNodes("Bob", { includeDeleted: true })
    expect(
      deletedEntity.entities.some(
        (entity) =>
          entity.name === "Bob" && (entity as Record<string, unknown>)["state"] === "deleted",
      ),
    ).toBe(true)
    const everything = await g.findNodes("", { includeDeleted: true })
    expect(
      everything.relations.some((relation) => relation.from === "Ada" && relation.to === "Bob"),
    ).toBe(true)
  })

  it("returns a current entity with deleted history once, marked historical", async () => {
    const g = newGraph()
    await g.createEntities([
      { name: "Ada", entityType: "person", observations: ["old: one", "keep: two"] },
    ])
    await g.deleteObservations([{ entityName: "Ada", observations: ["old: one"] }])
    const found = await g.findNodes("", { includeDeleted: true })
    expect(found.entities).toHaveLength(1)
    expect(found.count).toBe(1)
    expect(found.entities[0]).toMatchObject({
      name: "Ada",
      state: "historical",
      observations: ["keep: two", "old: one"],
    })
  })

  it("combines asOf with includeDeleted up to the cut and labels current matches", async () => {
    const g = newGraph()
    await withAuthoringContext({ actor: { kind: "cli", subject: "tester" } }, async () => {
      await g.createEntities([
        { name: "Alpha", entityType: "person", observations: ["state: first"] },
      ])
    })
    const currentAtCut = new Date(Date.now() + 5)
    await new Promise((resolve) => setTimeout(resolve, 10))
    await g.createEntities([{ name: "Beta", entityType: "person", observations: ["state: later"] }])
    const atCut = currentAtCut.toISOString()
    expect((await g.findNodes("Beta", { asOf: atCut })).entities).toEqual([])
    expect((await g.findNodes("Beta", { asOf: atCut, includeDeleted: true })).entities).toEqual([])
    const alpha = await g.findNodes("Alpha", { asOf: atCut, includeDeleted: true })
    expect(alpha.entities[0]).toMatchObject({
      name: "Alpha",
      state: "current",
      node: "n1",
      actor: { kind: "cli", subject: "tester" },
    })
    expect((await g.findNodes("", { includeDeleted: true, limit: 1 })).count).toBeGreaterThan(1)
  })

  it("never returns purged history", async () => {
    const g = newGraph()
    await g.createEntities([
      { name: "Secret", entityType: "person", observations: ["hidden: text"] },
      { name: "Public", entityType: "person", observations: ["visible: value"] },
    ])
    const ops = await g.readOperations()
    const targets = ops
      .filter(
        (op) =>
          (op.type === "entity.create" && op.name === "Secret") ||
          (op.type === "observation.add" && op.entityName === "Secret"),
      )
      .map((op) => op.id)
    await g.appendDrafts([
      {
        type: "purge.marker",
        markerId: "marker-secret",
        targets: { opIds: targets, digests: [] },
        createdAt: new Date().toISOString(),
      },
    ])
    expect((await g.findNodes("Secret", { includeDeleted: true })).entities).toEqual([])
    expect((await g.findNodes("hidden", { includeDeleted: true })).entities).toEqual([])
    expect(
      (await g.findNodes("visible", { includeDeleted: true })).entities.map(
        (entity) => entity.name,
      ),
    ).toContain("Public")
  })
})
