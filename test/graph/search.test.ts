// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { MemoryGraph } from "../../src/graph/graph.js"
import { encodeHlc } from "../../src/graph/hlc.js"
import { operationId } from "../../src/graph/operations.js"
import { ShardLog } from "../../src/store/log.js"
import { MemoryBackend } from "../../src/sync/memory.js"
import { ownValue } from "../support/properties.js"

function newGraph(): MemoryGraph {
  return new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
}

async function seed(graph: MemoryGraph): Promise<void> {
  await graph.createEntities([
    {
      name: "Ada",
      entityType: "person",
      observations: ["role: analyst", "city: London"],
    },
    { name: "Bob", entityType: "person", observations: ["role: engineer", "city: Rome"] },
    { name: "Rome", entityType: "city", observations: ["capital: Italy"] },
  ])
  await graph.createRelations([
    { from: "Ada", to: "Bob", relationType: "knows" },
    { from: "Bob", to: "Rome", relationType: "lives in" },
  ])
}

describe("F6 find_nodes", () => {
  it("applies key, value, entityType, relatedTo and relationType filters alone and composed", async () => {
    const graph = newGraph()
    await seed(graph)
    const byKey = await graph.findNodes("", { key: "role" })
    expect(byKey.entities.map((entity) => entity.name)).toEqual(["Ada", "Bob"])
    expect(byKey.count).toBe(2)
    expect(byKey.scoring?.bm25).toBe(true)

    expect(
      (await graph.findNodes("", { key: "role", value: "analyst" })).entities.map((e) => e.name),
    ).toEqual(["Ada"])
    expect(
      (await graph.findNodes("", { value: "role: engineer" })).entities.map((e) => e.name),
    ).toEqual(["Bob"])
    expect((await graph.findNodes("", { entityType: "city" })).entities.map((e) => e.name)).toEqual(
      ["Rome"],
    )

    const related = await graph.findNodes("", { relatedTo: "Bob" })
    expect(related.entities.map((entity) => entity.name)).toEqual(["Ada", "Rome"])
    expect(
      (
        await graph.findNodes("", {
          relatedTo: "Bob",
          relationType: "knows",
        })
      ).entities.map((entity) => entity.name),
    ).toEqual(["Ada"])

    const composed = await graph.findNodes("", {
      entityType: "person",
      key: "city",
      value: "Rome",
      relatedTo: "Rome",
    })
    expect(composed.entities.map((entity) => entity.name)).toEqual(["Bob"])
  })

  it("returns no matches for a query with no searchable tokens", async () => {
    const graph = newGraph()
    await seed(graph)
    expect((await graph.findNodes("...")).entities).toEqual([])
    expect((await graph.findNodes("")).entities.map((entity) => entity.name)).toEqual([
      "Ada",
      "Bob",
      "Rome",
    ])
  })

  it("pages filter-only results in name order while count holds the full match count", async () => {
    const graph = newGraph()
    await seed(graph)
    const page = await graph.findNodes("", { key: "role", limit: 1, offset: 1 })
    expect(page.entities.map((entity) => entity.name)).toEqual(["Bob"])
    expect(page.count).toBe(2)
  })

  it("keeps prototype-named entity scores", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "__proto__", entityType: "note", observations: ["role: prototype"] },
    ])
    const found = await graph.findNodes("prototype")
    expect(found.entities.map((entity) => entity.name)).toEqual(["__proto__"])
    expect(Object.hasOwn(found.scores ?? {}, "__proto__")).toBe(true)
    expect(ownValue<{ bm25: number }>(found.scores, "__proto__")?.bm25).toBeGreaterThan(0)
    const parsed = JSON.parse(JSON.stringify(found.scores)) as Record<string, unknown>
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true)
  })

  it("filters updatedSince on the HLC-physical basis and includes metadata operations", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Old", entityType: "person", observations: ["status: old"] },
      { name: "Ada", entityType: "person", observations: ["status: active"] },
    ])
    const between = new Date(Date.now() + 2).toISOString()
    await new Promise((resolve) => setTimeout(resolve, 5))
    await graph.setObservations([
      { entityName: "Ada", key: "status", value: "active", source: "review" },
    ])
    const recent = await graph.findNodes("", { updatedSince: between })
    expect(recent.entities.map((entity) => entity.name)).toEqual(["Ada"])
  })

  it("adds graph proximity neighbours with decaying boosts that never overtake the seed", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Alpha port", entityType: "note", observations: [] },
      { name: "Beta", entityType: "note", observations: [] },
      { name: "Gamma", entityType: "note", observations: [] },
    ])
    await graph.createRelations([{ from: "Alpha port", to: "Beta", relationType: "links" }])
    const found = await graph.findNodes("port", { depth: 2 })
    expect(found.entities.map((entity) => entity.name)).toEqual(["Alpha port", "Beta"])
    expect(found.scoring?.proximity).toBe(true)
    expect(found.scores?.["Beta"]?.proximity).toBeGreaterThan(0)
    expect(found.scores?.["Beta"]?.proximity).toBeLessThan(found.scores?.["Alpha port"]?.bm25 ?? 0)
    expect(found.entities[0]?.name).toBe("Alpha port")
  })

  it("keeps proximity neighbours inside the structured filters", async () => {
    const graph = newGraph()
    await seed(graph)
    const filtered = await graph.findNodes("Ada", { depth: 2, entityType: "person" })
    expect(filtered.entities.map((entity) => entity.name)).toEqual(["Ada", "Bob"])
  })

  it("hides expired observations only when includeExpired is false", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: [] },
      { name: "Bob", entityType: "person", observations: [] },
    ])
    await graph.setObservations([
      {
        entityName: "Ada",
        key: "role",
        value: "analyst",
        source: "web",
        expiresAt: "2020-01-01T00:00:00.000Z",
      },
    ])
    await graph.setObservations([
      { entityName: "Bob", key: "role", value: "engineer", source: "web" },
    ])
    const all = await graph.findNodes("")
    expect(all.entities.map((entity) => entity.name)).toEqual(["Ada", "Bob"])

    const fresh = await graph.findNodes("", { includeExpired: false })
    expect(fresh.entities.map((entity) => entity.name)).toEqual(["Bob"])
    const expiredOnlyMatch = await graph.findNodes("analyst", { includeExpired: false })
    expect(expiredOnlyMatch.entities).toEqual([])

    await expect(graph.findNodes("", { updatedSince: "-1" })).rejects.toThrow(/updatedSince/)
    await expect(graph.findNodes("", { asOf: "-1" })).rejects.toThrow(/asOf/)
  })

  it("reports the entity version at the asOf cut", async () => {
    const backend = new MemoryBackend()
    const t0 = Date.parse("2026-01-01T00:00:00.000Z")
    const t1 = Date.parse("2026-01-01T00:01:00.000Z")
    const ts0 = new Date(t0).toISOString()
    const ts1 = new Date(t1).toISOString()
    const created = {
      v: 1,
      id: operationId(ts0, "n1", 0),
      ts: ts0,
      hlc: encodeHlc(t0, 0),
      node: "n1",
      seq: 0,
      type: "entity.create",
      name: "Ada",
      entityType: "person",
    }
    const added = {
      v: 1,
      id: operationId(ts1, "n1", 1),
      ts: ts1,
      hlc: encodeHlc(t1, 0),
      node: "n1",
      seq: 1,
      type: "observation.add",
      entityName: "Ada",
      content: "role: analyst",
    }
    await backend.append(
      "n1.jsonl",
      `${[created, added].map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    )
    const graph = new MemoryGraph(new ShardLog(backend, "n1"))
    const atCut = await graph.findNodes("", { asOf: ts0 })
    expect((atCut.entities[0] as { version?: string } | undefined)?.version).toBe(created.id)
    const current = await graph.findNodes("")
    expect((current.entities[0] as { version?: string } | undefined)?.version).toBe(added.id)
  })

  it("ignores purged operations when filtering by updatedSince", async () => {
    const backend = new MemoryBackend()
    const t0 = Date.parse("2026-01-01T00:00:00.000Z")
    const t1 = Date.parse("2026-01-01T00:01:00.000Z")
    const t2 = Date.parse("2026-01-01T00:02:00.000Z")
    const ts0 = new Date(t0).toISOString()
    const ts1 = new Date(t1).toISOString()
    const ts2 = new Date(t2).toISOString()
    const added = {
      v: 1,
      id: operationId(ts1, "n1", 1),
      ts: ts1,
      hlc: encodeHlc(t1, 0),
      node: "n1",
      seq: 1,
      type: "observation.add",
      entityName: "Ada",
      content: "secret: value",
    }
    const ops = [
      {
        v: 1,
        id: operationId(ts0, "n1", 0),
        ts: ts0,
        hlc: encodeHlc(t0, 0),
        node: "n1",
        seq: 0,
        type: "entity.create",
        name: "Ada",
        entityType: "person",
      },
      added,
      {
        v: 1,
        id: operationId(ts2, "n1", 2),
        ts: ts2,
        hlc: encodeHlc(t2, 0),
        node: "n1",
        seq: 2,
        type: "purge.marker",
        markerId: "purge-secret",
        targets: { opIds: [added.id], digests: [] },
        createdAt: ts2,
      },
    ]
    await backend.append("n1.jsonl", `${ops.map((op) => JSON.stringify(op)).join("\n")}\n`)
    const graph = new MemoryGraph(new ShardLog(backend, "n1"))
    const found = await graph.findNodes("", { updatedSince: "2026-01-01T00:00:30.000Z" })
    expect(found.entities).toEqual([])
  })

  it("returns only matched observations, with observationLimit and optional snippets", async () => {
    const graph = newGraph()
    await seed(graph)
    const found = await graph.findNodes("analyst")
    expect(found.entities.map((entity) => entity.name)).toEqual(["Ada"])
    expect(found.entities[0]?.observations).toEqual(["role: analyst"])

    const limited = await graph.findNodes("person", { observationLimit: 0 })
    expect(limited.entities.find((entity) => entity.name === "Ada")).toMatchObject({
      observations: [],
      observationCount: 0,
    })
    const byKey = await graph.findNodes("", {
      key: "role",
      observationLimit: 1,
      snippets: true,
    })
    expect(byKey.entities.find((entity) => entity.name === "Ada")).toMatchObject({
      observations: ["role: analyst"],
      observationCount: 1,
    })
    const snippet = (await graph.findNodes("analyst", { snippets: true })).entities[0] as {
      snippets?: Record<string, string>
    }
    expect(snippet.snippets?.["role: analyst"]).toContain("role: analyst")

    const graphWithLong = newGraph()
    await graphWithLong.createEntities([
      {
        name: "Long",
        entityType: "note",
        observations: [`${"before ".repeat(40)}target fact${" after".repeat(40)}`],
      },
    ])
    const excerpt = (await graphWithLong.findNodes("target", { snippets: true })).entities[0] as {
      snippets?: Record<string, string>
    }
    const value = Object.values(excerpt.snippets ?? {})[0] ?? ""
    expect(value).toContain("target")
    expect(value.length).toBeLessThanOrEqual(162)
    expect(value.startsWith("…")).toBe(true)
    expect(value.endsWith("…")).toBe(true)
  })

  it("falls back to bounded trigram similarity only when BM25 finds nothing", async () => {
    const graph = newGraph()
    await seed(graph)
    const typo = await graph.findNodes("enginer")
    expect(typo.entities.map((entity) => entity.name)).toEqual(["Bob"])
    expect(typo.entities[0]?.observations).toEqual(["role: engineer"])
    expect(typo.scoring?.fuzzy).toBe(true)
    expect(typo.scores?.["Bob"]?.fuzzy).toBeGreaterThan(0)
    expect((await graph.findNodes("zzzzzz")).entities).toEqual([])
  })

  it("analyzes normalized and CJK search terms without changing stored strings", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["café: engineer"] },
      { name: "Tokyo", entityType: "place", observations: ["東京タワー"] },
    ])
    const normalized = await graph.findNodes("CAFE")
    expect(normalized.entities.map((entity) => entity.name)).toEqual(["Ada"])
    const cjk = await graph.findNodes("東京")
    expect(cjk.entities.map((entity) => entity.name)).toEqual(["Tokyo"])
    expect(
      (await graph.readGraph()).entities.find((entity) => entity.name === "Ada")?.observations,
    ).toEqual(["café: engineer"])
    expect(
      (await graph.readGraph()).entities.find((entity) => entity.name === "Tokyo")?.observations,
    ).toEqual(["東京タワー"])
  })
})
