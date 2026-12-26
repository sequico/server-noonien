// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { withAuthoringContext } from "../src/actor.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { settleTargetKey } from "../src/graph/operations.js"
import { revertEntity, revertSession } from "../src/revert.js"
import { parseSnapshot, snapshotFoldDigest } from "../src/snapshot.js"
import { ShardLog } from "../src/store/log.js"
import { MemoryBackend } from "../src/sync/memory.js"

function newGraph(): MemoryGraph {
  return new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
}

function inSession<T>(session: string, task: () => Promise<T>): Promise<T> {
  return withAuthoringContext({ session }, task)
}

describe("F34 revert, undo and operation sessions", () => {
  it("filters history by session and reverts an entity to a version or ISO cut", async () => {
    const graph = newGraph()
    await inSession("s1", async () => {
      await graph.createEntities([
        { name: "Ada", entityType: "person", observations: ["role: analyst"] },
        { name: "Bob", entityType: "person", observations: [] },
      ])
      await graph.setObservations([
        { entityName: "Ada", key: "role", value: "analyst", source: "web" },
      ])
      await graph.appendDrafts([{ type: "entity.alias", alias: "OldAda", target: "Ada" }])
      await graph.createRelations([{ from: "Ada", to: "Bob", relationType: "knows" }])
    })
    const v1 = (await graph.graphVersions()).entities.get("Ada")
    expect(v1).toBeDefined()
    const cutOp = (await graph.readOperations()).find((op) => op.id === v1)
    const cutIso = cutOp?.ts as string
    await new Promise((resolve) => setTimeout(resolve, 5))

    await inSession("s2", async () => {
      await graph.updateEntities([{ name: "Ada", entityType: "company" }])
      await graph.addObservations([{ entityName: "Ada", contents: ["temp: remove"] }])
      await graph.deleteRelations([{ from: "Ada", to: "Bob", relationType: "knows" }])
      await graph.createRelations([{ from: "Bob", to: "Ada", relationType: "manages" }])
      await graph.setObservations([
        { entityName: "Ada", key: "role", value: "analyst", source: "other" },
      ])
      await graph.appendDrafts([
        { type: "entity.alias.remove", alias: "OldAda" },
        { type: "entity.alias", alias: "NewAda", target: "Ada" },
      ])
    })
    const history = await graph.history({ entityNames: ["Ada"], session: "s2" })
    expect(history.entries.length).toBeGreaterThan(0)
    expect(history.entries.every((entry) => entry.session === "s2")).toBe(true)

    const dry = await revertEntity(graph, "Ada", { version: v1 }, { apply: false })
    expect(dry).toMatchObject({ changed: true, applied: false })
    expect(dry.elements.join("\n")).toContain("metadata Ada: role: analyst")
    expect((await graph.readGraph()).entities[0]?.entityType).toBe("company")

    const applied = await revertEntity(graph, "Ada", { version: v1 }, { apply: true })
    expect(applied).toMatchObject({ changed: true, applied: true })
    const graphAfter = await graph.readGraph()
    const ada = graphAfter.entities.find((entity) => entity.name === "Ada")
    expect(ada?.entityType).toBe("person")
    expect(ada?.observations).toEqual(["role: analyst"])
    const relations = graphAfter.relations.map((relation) => `${relation.from}-${relation.to}`)
    expect(relations).toContain("Ada-Bob")
    expect(relations).not.toContain("Bob-Ada")
    const stateAfterRevert = (await graph.readState()).state
    const metadata = stateAfterRevert.metadataView()
    expect(metadata.observations.get("Ada")?.get("role: analyst")?.source).toBe("web")
    expect(stateAfterRevert.aliases.get("OldAda")?.removed ?? false).toBe(false)
    expect(stateAfterRevert.aliases.get("OldAda")?.target).toBe("Ada")
    expect(stateAfterRevert.aliases.get("NewAda")?.removed ?? true).toBe(true)

    await inSession("s3", async () => {
      await graph.addObservations([{ entityName: "Ada", contents: ["later: yes"] }])
    })
    const iso = await revertEntity(graph, "Ada", { iso: cutIso }, { apply: true })
    expect(iso.applied).toBe(true)
    expect(
      (await graph.readGraph()).entities.find((entity) => entity.name === "Ada")?.observations,
    ).toEqual(["role: analyst"])
  })

  it("restores duplicate observation counts when reverting", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
      { name: "Bob", entityType: "person", observations: [] },
    ])
    await graph.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "web" },
    ])
    await graph.createRelations([{ from: "Ada", to: "Bob", relationType: "knows" }])
    const one = (await graph.graphVersions()).entities.get("Ada")
    expect(one).toBeDefined()
    await graph.appendDrafts([
      { type: "observation.add", entityName: "Ada", content: "role: analyst", slot: 1 },
    ])
    const two = (await graph.graphVersions()).entities.get("Ada")
    expect(two).toBeDefined()
    expect(
      (await graph.readGraph()).entities.find((entity) => entity.name === "Ada")?.observations,
    ).toEqual(["role: analyst", "role: analyst"])

    await revertEntity(graph, "Ada", { version: one }, { apply: true })
    expect(
      (await graph.readGraph()).entities.find((entity) => entity.name === "Ada")?.observations,
    ).toEqual(["role: analyst"])
    expect((await graph.metadata()).observations.get("Ada")?.get("role: analyst")?.source).toBe(
      "web",
    )

    await revertEntity(graph, "Ada", { version: two }, { apply: true })
    expect(
      (await graph.readGraph()).entities.find((entity) => entity.name === "Ada")?.observations,
    ).toEqual(["role: analyst", "role: analyst"])
    expect((await graph.metadata()).observations.get("Ada")?.get("role: analyst")?.source).toBe(
      "web",
    )
  })

  it("refuses an unrelated version and leaves dry-run without writes", async () => {
    const graph = newGraph()
    await inSession("s1", async () => {
      await graph.createEntities([
        { name: "Ada", entityType: "person", observations: [] },
        { name: "Bob", entityType: "person", observations: [] },
      ])
    })
    const ops = await graph.readOperations()
    const bobOp = ops.find((op) => op.type === "entity.create" && op.name === "Bob")
    await expect(
      revertEntity(graph, "Ada", { version: bobOp?.id as string }, { apply: true }),
    ).rejects.toThrow(/not a graph version of entity/)
    await expect(revertEntity(graph, "Ada", { iso: "-1" }, { apply: true })).rejects.toThrow(
      /invalid ISO timestamp/,
    )
    const count = (await graph.readOperations()).length
    await revertSession(graph, "missing", { apply: true })
    expect((await graph.readOperations()).length).toBe(count)
  })

  it("reverts a session including metadata, aliases and attachments", async () => {
    const graph = newGraph()
    await inSession("base", async () => {
      await graph.createEntities([
        { name: "Ada", entityType: "person", observations: ["role: analyst", "keep: yes"] },
      ])
      await graph.setObservations([
        { entityName: "Ada", key: "role", value: "analyst", source: "seed" },
      ])
    })
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(new TextEncoder().encode("bytes"), "text/plain", "a.txt")
    await inSession("meta", async () => {
      await graph.addObservations([{ entityName: "Ada", contents: ["temp: remove"] }])
      await graph.setObservations([
        { entityName: "Ada", key: "role", value: "analyst", source: "changed" },
      ])
      await graph.appendDrafts([{ type: "entity.alias", alias: "OldAda", target: "Ada" }])
      await graph.attachBlob({
        entityName: "Ada",
        content: "keep: yes",
        hash: blob.hash,
        mime: blob.mime,
        name: blob.name,
      })
    })
    await inSession("other", async () => {
      await graph.addObservations([{ entityName: "Ada", contents: ["concurrent: yes"] }])
    })
    const dry = await revertSession(graph, "meta", { node: "n1", apply: false })
    expect(dry.changed).toBe(true)
    expect(dry.target).toEqual({ session: "meta", node: "n1" })
    expect(dry.elements.join("\n")).toContain("alias OldAda")

    const applied = await inSession("reverter", () =>
      revertSession(graph, "meta", { node: "n1", apply: true }),
    )
    expect(applied.applied).toBe(true)
    const ada = (await graph.readGraph()).entities.find((entity) => entity.name === "Ada")
    expect(ada?.observations).toContain("keep: yes")
    expect(ada?.observations).toContain("concurrent: yes")
    expect(ada?.observations).not.toContain("temp: remove")
    const state = (await graph.readState()).state
    expect(state.metadataView().observations.get("Ada")?.get("role: analyst")?.source).toBe("seed")
    expect(
      state.metadataView().observations.get("Ada")?.get("keep: yes")?.attachments ?? [],
    ).toEqual([])
    expect(state.aliases.get("OldAda")?.removed ?? true).toBe(true)
    const revertOps = (await graph.readOperations()).filter((op) => op.session === "reverter")
    expect(revertOps.length).toBeGreaterThan(0)
  })

  it("reports a reverted metadata change once when the session also touched the entity", async () => {
    const graph = newGraph()
    await inSession("base", async () => {
      await graph.createEntities([
        { name: "Ada", entityType: "person", observations: ["role: analyst"] },
      ])
      await graph.setObservations([
        { entityName: "Ada", key: "role", value: "analyst", source: "seed" },
      ])
    })
    await inSession("change", async () => {
      await graph.addObservations([{ entityName: "Ada", contents: ["temp: remove"] }])
      await graph.setObservations([
        { entityName: "Ada", key: "role", value: "analyst", source: "changed" },
      ])
    })
    const dry = await revertSession(graph, "change", { apply: false })
    expect(
      dry.elements.filter((element) => element === "metadata Ada: role: analyst"),
    ).toHaveLength(1)
    expect(
      dry.elements.filter((element) => element === "observation Ada: temp: remove"),
    ).toHaveLength(1)
  })

  it("restores logical confirmation stamps and is idempotent on repeat", async () => {
    const graph = newGraph()
    await inSession("base", async () => {
      await graph.createEntities([
        { name: "Ada", entityType: "person", observations: ["role: analyst"] },
      ])
      await graph.appendDrafts([
        {
          type: "observation.confirm",
          entityName: "Ada",
          content: "role: analyst",
          at: "2026-01-01T00:00:00.000Z",
          by: "alice",
        },
      ])
    })
    await inSession("change", async () => {
      await graph.appendDrafts([
        {
          type: "observation.confirm",
          entityName: "Ada",
          content: "role: analyst",
          at: "2026-02-01T00:00:00.000Z",
          by: "bob",
        },
      ])
    })
    const first = await inSession("reverter", () => revertSession(graph, "change", { apply: true }))
    expect(first.applied).toBe(true)
    const metadata = await graph.metadata()
    expect(metadata.observations.get("Ada")?.get("role: analyst")).toMatchObject({
      confirmedAt: "2026-01-01T00:00:00.000Z",
      confirmedBy: "alice",
    })
    const dry = await inSession("reverter", () => revertSession(graph, "change", { apply: false }))
    expect(dry.changed).toBe(false)
  })

  it("preserves metadata, alias and settle logical stamps through revert and snapshot restore", async () => {
    const graph = newGraph()
    await inSession("base", async () => {
      await graph.createEntities([
        { name: "Ada", entityType: "person", observations: ["role: analyst"] },
      ])
      await graph.appendDrafts([
        {
          type: "observation.annotate",
          entityName: "Ada",
          content: "role: analyst",
          source: "old",
          at: "2026-01-01T00:00:00.000Z",
          by: "alice",
        },
        {
          type: "entity.alias",
          alias: "OldAda",
          target: "Ada",
          at: "2026-01-01T00:00:00.000Z",
          by: "alice",
        },
        {
          type: "conflict.settle",
          target: { entityName: "Ada" },
          present: true,
          value: "Ada",
          at: "2026-01-01T00:00:00.000Z",
          by: "alice",
        },
      ])
    })
    await inSession("change", async () => {
      await graph.appendDrafts([
        {
          type: "observation.annotate",
          entityName: "Ada",
          content: "role: analyst",
          source: "new",
          at: "2026-03-01T00:00:00.000Z",
          by: "bob",
        },
        {
          type: "entity.alias",
          alias: "OldAda",
          target: "Ada",
          at: "2026-03-01T00:00:00.000Z",
          by: "bob",
        },
        {
          type: "conflict.settle",
          target: { entityName: "Ada" },
          present: false,
          value: "",
          at: "2026-03-01T00:00:00.000Z",
          by: "bob",
        },
      ])
    })
    await inSession("reverter", () => revertSession(graph, "change", { apply: true }))
    expect((await graph.metadata()).observations.get("Ada")?.get("role: analyst")?.source).toBe(
      "old",
    )
    const state = (await graph.readState()).state
    expect(state.aliases.get("OldAda")).toMatchObject({
      target: "Ada",
      at: "2026-01-01T00:00:00.000Z",
      by: "alice",
    })
    expect(state.conflictSettles.get(settleTargetKey({ entityName: "Ada" }))).toMatchObject({
      present: true,
      at: "2026-01-01T00:00:00.000Z",
      by: "alice",
    })
    const snapshot = await graph.snapshot()
    const restored = new MemoryGraph(new ShardLog(new MemoryBackend(), "other"))
    await restored.restoreSnapshot(parseSnapshot(JSON.parse(JSON.stringify(snapshot))))
    expect((await restored.metadata()).observations.get("Ada")?.get("role: analyst")?.source).toBe(
      "old",
    )
    expect(snapshotFoldDigest(await restored.snapshot())).toBe(snapshotFoldDigest(snapshot))
  })

  it("restores an absent entity without reviving surviving pre-delete observation slots", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    const version = (await graph.graphVersions()).entities.get("Ada")
    await graph.deleteEntities(["Ada"])
    await graph.appendDrafts([
      { type: "observation.add", entityName: "Ada", content: "role: analyst", slot: 1 },
    ])
    await revertEntity(graph, "Ada", { version: version ?? "" }, { apply: true })
    const ada = (await graph.readGraph()).entities.find((entity) => entity.name === "Ada")
    expect(ada?.observations).toEqual(["role: analyst"])
  })

  it("reverting a settle that freed an observation leaves the conflict open", async () => {
    const backend = new MemoryBackend()
    const one = new MemoryGraph(new ShardLog(backend, "n1"))
    const two = new MemoryGraph(new ShardLog(backend, "n2"))
    await one.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    await two.appendDrafts([
      { type: "observation.add", entityName: "Ada", content: "role: analyst", slot: 0 },
    ])
    expect((await one.conflicts()).conflicts.length).toBeGreaterThan(0)
    await inSession("settle", async () => {
      await one.resolveConflicts([{ entityName: "Ada", content: "role: analyst", keep: false }])
    })
    const element = 'observation "Ada" "role: analyst"'
    expect((await one.conflicts()).conflicts.some((conflict) => conflict.element === element)).toBe(
      false,
    )
    await inSession("reverter", () => revertSession(one, "settle", { apply: true }))
    expect((await one.conflicts()).conflicts.some((conflict) => conflict.element === element)).toBe(
      true,
    )
  })

  it("emits each inverse relation, alias and settle draft once per session revert", async () => {
    const graph = newGraph()
    await inSession("base", async () => {
      await graph.createEntities([
        { name: "Ada", entityType: "person", observations: [] },
        { name: "Bob", entityType: "person", observations: [] },
      ])
    })
    await inSession("dup", async () => {
      await graph.createRelations([{ from: "Ada", to: "Bob", relationType: "knows" }])
      await graph.appendDrafts([
        { type: "entity.alias", alias: "OldAda", target: "Ada" },
        { type: "entity.alias", alias: "OldAda", target: "Bob" },
        {
          type: "conflict.settle",
          target: { entityName: "Ada" },
          present: true,
          value: "first",
        },
        {
          type: "conflict.settle",
          target: { entityName: "Ada" },
          present: true,
          value: "second",
        },
      ])
    })
    const dry = await revertSession(graph, "dup", { apply: false })
    expect(dry.elements).toEqual([
      'relation ["relation","Ada","Bob","knows"]',
      "alias OldAda",
      'conflict.settle {"entityName":"Ada"}',
    ])
    expect(dry.elements).toHaveLength(new Set(dry.elements).size)
    const applied = await inSession("reverter", () => revertSession(graph, "dup", { apply: true }))
    expect(applied.elements).toEqual(dry.elements)
    const revertOps = (await graph.readOperations()).filter((op) => op.session === "reverter")
    expect(revertOps).toHaveLength(3)
  })
})
