// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { JSONRPCResultResponse } from "@modelcontextprotocol/server"
import { afterEach, describe, expect, it } from "vitest"
import type { TestClient } from "./support/rpc.js"
import { connect, newGraph } from "./support/rpc.js"

const clients: TestClient[] = []

function start(graph = newGraph()): TestClient {
  const client = connect(graph)
  clients.push(client)
  return client
}

function result<T>(response: JSONRPCResultResponse): T {
  return (response.result ?? {}) as T
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
})

describe("2.1 listed extension surface", () => {
  it("lists fifteen tools without the deprecated grouped names", async () => {
    const client = start()
    await client.initialize()
    const tools = result<{ tools: { name: string }[] }>(await client.request("tools/list")).tools
    const names = tools.map((tool) => tool.name)
    expect(names).toHaveLength(15)
    for (const name of [
      "find_memory",
      "edit_memory",
      "decide_memory",
      "import_graph",
      "export_graph",
      "validate_memory",
    ]) {
      expect(names).toContain(name)
    }
    for (const hidden of ["noonien_find", "noonien_edit", "noonien_decide"]) {
      expect(names).not.toContain(hidden)
    }
  })

  it("keeps structural edit_memory actions listed and legacy edit actions unlisted", async () => {
    const client = start()
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: ["role: analyst"] }],
    })
    const updated = await client.callTool("edit_memory", {
      action: "set_observations",
      entries: [{ entityName: "Ada", key: "role", value: "lead" }],
    })
    expect(updated.isError).toBeUndefined()
    expect(updated.structuredContent).toMatchObject({
      action: "set_observations",
      results: [{ entityName: "Ada", key: "role", content: "role: lead", action: "replaced" }],
    })
    const legacy = await client.callTool("update_observations", {
      updates: [{ entityName: "Ada", oldContent: "role: lead", newContent: "role: owner" }],
    })
    expect(legacy.isError).toBeUndefined()
    expect(legacy.structuredContent).toEqual({
      results: [
        { entityName: "Ada", oldContent: "role: lead", newContent: "role: owner", updated: true },
      ],
    })
    const rejected = await client.callTool("edit_memory", {
      action: "update_observations",
      updates: [{ entityName: "Ada", oldContent: "role: owner", newContent: "role: chief" }],
    })
    expect(rejected.isError).toBe(true)
  })

  it("settles conflicts through standalone decide_memory with dryRun and legacy aliases intact", async () => {
    const graph = newGraph()
    const client = start(graph)
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: ["math"] }],
    })
    await client.callTool("delete_observations", {
      deletions: [{ entityName: "Ada", observations: ["math"] }],
    })
    const preview = await client.callTool("decide_memory", {
      elements: [{ entityName: "Ada", content: "math", keep: true }],
      dryRun: true,
    })
    expect(preview.isError).toBeUndefined()
    expect(preview.structuredContent).toMatchObject({
      dryRun: true,
      results: [{ keep: true, changed: true }],
    })
    expect((await graph.readGraph()).entities[0]?.observations).toEqual([])
    const decided = await client.callTool("decide_memory", {
      elements: [{ entityName: "Ada", content: "math", keep: true }],
      idempotencyKey: "restore-math",
    })
    expect(decided.isError).toBeUndefined()
    expect(decided.structuredContent).toEqual({
      results: [{ element: 'observation "Ada" "math"', keep: true, changed: true }],
    })
    expect((await graph.readGraph()).entities[0]?.observations).toEqual(["math"])
    const replay = await client.callTool("decide_memory", {
      elements: [{ entityName: "Ada", content: "math", keep: true }],
      idempotencyKey: "restore-math",
    })
    expect(replay.isError).toBeUndefined()
    expect(replay.structuredContent).toEqual(decided.structuredContent)
    const conflict = await client.callTool("decide_memory", {
      elements: [{ entityName: "Ada", content: "math", keep: false }],
      idempotencyKey: "restore-math",
    })
    expect(conflict.isError).toBe(true)
    expect(conflict.structuredContent).toMatchObject({ refused: "idempotency" })
  })

  it("exports and imports a snapshot and validates vocabulary allowlists", async () => {
    const source = start()
    await source.initialize()
    await source.callTool("create_entities", {
      entities: [
        { name: "Ada", entityType: "person", observations: ["role: analyst"] },
        { name: "Rome", entityType: "city", observations: [] },
      ],
    })
    await source.callTool("create_relations", {
      relations: [{ from: "Ada", to: "Rome", relationType: "lives in" }],
    })
    const exported = await source.callTool("export_graph")
    expect(exported.isError).toBeUndefined()
    const snapshot = exported.structuredContent as Record<string, unknown>
    expect(snapshot["format"]).toBe("noonien-snapshot")
    expect(snapshot["graph"]).toMatchObject({
      entities: [
        { name: "Ada", entityType: "person", observations: ["role: analyst"] },
        { name: "Rome", entityType: "city", observations: [] },
      ],
      relations: [{ from: "Ada", to: "Rome", relationType: "lives in" }],
    })
    const target = start()
    await target.initialize()
    const imported = await target.callTool("import_graph", { source: snapshot })
    expect(imported.isError).toBeUndefined()
    expect(imported.structuredContent).toMatchObject({
      mode: "snapshot",
      entitiesCreated: 2,
      observationsAdded: 1,
      relationsCreated: 1,
    })
    expect((await target.callTool("read_graph")).structuredContent).toEqual(snapshot["graph"])
    const plain = await target.callTool("import_graph", {
      source: {
        entities: [{ name: "Bob", entityType: "person", observations: ["engineer"] }],
        relations: [],
      },
      dryRun: true,
    })
    expect(plain.isError).toBeUndefined()
    expect(plain.structuredContent).toMatchObject({ mode: "graph", entitiesCreated: 1 })
    expect((await target.callTool("read_graph")).structuredContent).not.toMatchObject({
      entities: expect.arrayContaining([expect.objectContaining({ name: "Bob" })]),
    })

    const valid = await target.callTool("validate_memory", {
      allowedEntityTypes: ["person", "city"],
      allowedRelationTypes: ["lives in"],
    })
    expect(valid.structuredContent).toMatchObject({ valid: true, issues: [] })
    const invalid = await target.callTool("validate_memory", {
      allowedEntityTypes: ["person"],
      allowedRelationTypes: ["works at"],
    })
    expect(invalid.structuredContent).toMatchObject({
      valid: false,
      issues: expect.arrayContaining([
        expect.objectContaining({ code: "invalid_entity_type", element: "Rome" }),
        expect.objectContaining({ code: "invalid_relation_type" }),
      ]),
    })
  })
})
