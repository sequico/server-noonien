// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { MemoryGraph } from "../src/graph/graph.js"
import { snapshotFoldDigest } from "../src/snapshot.js"
import { ShardLog } from "../src/store/log.js"
import { MemoryBackend } from "../src/sync/memory.js"

function newGraph(): MemoryGraph {
  return new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
}

async function seed(g: MemoryGraph): Promise<void> {
  await g.createEntities([
    { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    { name: "Bob", entityType: "person", observations: ["role: engineer"] },
    { name: "Rome", entityType: "city", observations: ["country: Italy"] },
  ])
  await g.createRelations([
    { from: "Ada", to: "Bob", relationType: "knows" },
    { from: "Bob", to: "Rome", relationType: "lives in" },
  ])
}

describe("F28 canonical aliases", () => {
  it("records aliases on rename and merge and resolves them only when asked", async () => {
    const g = newGraph()
    await seed(g)
    await g.updateEntities([{ name: "Ada", newName: "Grace" }])
    expect(await g.aliasInfo("Ada")).toMatchObject({
      canonical: "Grace",
      chain: ["Ada", "Grace"],
      dangling: false,
      present: false,
    })
    await g.mergeEntities([{ from: "Rome", into: "Bob" }])
    expect(await g.aliasInfo("Rome")).toMatchObject({ canonical: "Bob" })

    const resolved = await g.findNodes("Ada", { resolveAliases: true })
    expect(resolved.entities.map((entity) => entity.name)).toEqual(["Grace"])
    expect((await g.findNodes("Ada")).entities).toEqual([])
    const related = await g.findNodes("", { relatedTo: "Ada", resolveAliases: true })
    expect(related.entities.map((entity) => entity.name)).toEqual(["Bob"])
    expect((await g.findNodes("", { relatedTo: "Ada" })).entities).toEqual([])

    const aliases = await g.aliasList()
    expect(aliases).toEqual(
      expect.arrayContaining([
        { alias: "Ada", target: "Grace", dangling: false },
        { alias: "Rome", target: "Bob", dangling: false },
      ]),
    )
    expect((await g.openNodes(["Ada"])).entities).toEqual([])
    expect((await g.searchNodes("Ada")).entities).toEqual([])
    const history = await g.history({ entityNames: ["Ada", "Grace"] })
    expect(history.entries.some((entry) => entry.kind === "entity.alias")).toBe(true)
  })

  it("resolves an alias at an asOf cut even when the old name is reused later", async () => {
    const g = newGraph()
    await g.createEntities([{ name: "Old", entityType: "person", observations: ["role: analyst"] }])
    await g.updateEntities([{ name: "Old", newName: "New" }])
    await new Promise((resolve) => setTimeout(resolve, 10))
    const cut = new Date().toISOString()
    await new Promise((resolve) => setTimeout(resolve, 10))
    await g.createEntities([
      { name: "Old", entityType: "person", observations: ["role: engineer"] },
    ])
    const resolved = await g.findNodes("Old", { asOf: cut, resolveAliases: true })
    expect(resolved.entities.map((entity) => entity.name)).toEqual(["New"])
    expect((await g.findNodes("Old", { asOf: cut })).entities).toEqual([])
  })

  it("replaces aliases in queries only as whole words", async () => {
    const g = newGraph()
    await g.createEntities([
      { name: "Ada", entityType: "person", observations: [] },
      { name: "Adam", entityType: "person", observations: [] },
    ])
    await g.updateEntities([{ name: "Ada", newName: "Grace" }])
    const untouched = await g.findNodes("Adam", { resolveAliases: true })
    expect(untouched.entities.map((entity) => entity.name)).toEqual(["Adam"])
    const resolved = await g.findNodes("Ada", { resolveAliases: true })
    expect(resolved.entities.map((entity) => entity.name)).toEqual(["Grace"])
  })

  it("handles name reuse, rename-back, chains, cycles and dangling aliases", async () => {
    const g = newGraph()
    await g.createEntities([{ name: "A", entityType: "t", observations: [] }])
    await g.updateEntities([{ name: "A", newName: "B" }])
    await g.updateEntities([{ name: "B", newName: "C" }])
    expect(await g.aliasInfo("A")).toMatchObject({
      canonical: "C",
      chain: ["A", "B", "C"],
    })

    const reused = newGraph()
    await reused.createEntities([{ name: "Old", entityType: "t", observations: [] }])
    await reused.updateEntities([{ name: "Old", newName: "New" }])
    await reused.createEntities([{ name: "Old", entityType: "t", observations: [] }])
    expect(await reused.aliasInfo("Old")).toMatchObject({ present: true, chain: ["Old"] })
    await reused.deleteEntities(["Old"])
    expect(await reused.aliasInfo("Old")).toMatchObject({ present: false, canonical: "Old" })

    const back = newGraph()
    await back.createEntities([{ name: "X", entityType: "t", observations: [] }])
    await back.updateEntities([{ name: "X", newName: "Y" }])
    await back.updateEntities([{ name: "Y", newName: "X" }])
    expect(await back.aliasInfo("Y")).toMatchObject({ canonical: "X", present: false })
    expect(await back.aliasInfo("X")).toMatchObject({ present: true, chain: ["X"] })

    const dangling = newGraph()
    await dangling.createEntities([{ name: "D", entityType: "t", observations: [] }])
    await dangling.updateEntities([{ name: "D", newName: "E" }])
    await dangling.deleteEntities(["E"])
    expect(await dangling.aliasInfo("D")).toMatchObject({ dangling: true, canonical: undefined })
    expect((await dangling.aliasList()).some((alias) => alias.dangling)).toBe(true)

    const cyclic = newGraph()
    await cyclic.appendDrafts([
      { type: "entity.alias", alias: "P", target: "Q" },
      { type: "entity.alias", alias: "Q", target: "P" },
    ])
    await expect(cyclic.aliasInfo("P")).rejects.toThrow(/alias cycle/)
    expect(await cyclic.aliasList()).toEqual([
      { alias: "P", target: "Q", dangling: true },
      { alias: "Q", target: "P", dangling: true },
    ])
  })

  it("survives collection of the old tombstone and round-trips through snapshot", async () => {
    const log = new ShardLog(new MemoryBackend(), "n1")
    const g = new MemoryGraph(log)
    await g.createEntities([{ name: "Old", entityType: "t", observations: [] }])
    await g.updateEntities([{ name: "Old", newName: "New" }])
    await log.gc({ suspended: false, allows: () => true })
    expect(await g.aliasInfo("Old")).toMatchObject({ canonical: "New" })

    const snapshot = await g.snapshot()
    const restored = newGraph()
    await restored.restoreSnapshot(snapshot)
    expect(await restored.aliasList()).toEqual(await g.aliasList())
    expect(snapshotFoldDigest(await restored.snapshot())).toBe(snapshotFoldDigest(snapshot))
  })
})
