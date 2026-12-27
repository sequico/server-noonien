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

  it("edits a relation type through listed edit_memory", async () => {
    const client = start()
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [
        { name: "Ada", entityType: "person", observations: [] },
        { name: "Bob", entityType: "person", observations: [] },
      ],
    })
    await client.callTool("create_relations", {
      relations: [{ from: "Ada", to: "Bob", relationType: "knows" }],
    })
    const updated = await client.callTool("edit_memory", {
      action: "update_relations",
      relations: [{ from: "Ada", to: "Bob", relationType: "knows", newRelationType: "mentors" }],
    })
    expect(updated.isError).toBeUndefined()
    expect(updated.structuredContent).toEqual({
      action: "update_relations",
      results: [{ from: "Ada", to: "Bob", relationType: "knows", updated: true }],
    })
    expect((await client.callTool("read_graph")).structuredContent).toMatchObject({
      relations: [{ from: "Ada", to: "Bob", relationType: "mentors" }],
    })
    const missing = await client.callTool("edit_memory", {
      action: "update_relations",
      relations: [{ from: "Ada", to: "Bob", relationType: "knows", newRelationType: "likes" }],
    })
    expect(missing.structuredContent).toEqual({
      action: "update_relations",
      results: [
        {
          from: "Ada",
          to: "Bob",
          relationType: "knows",
          updated: false,
          reason: "relation not found",
        },
      ],
    })
  })

  it("deletes attached blobs only after their last reference is detached", async () => {
    const graph = newGraph()
    const client = start(graph)
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: ["a", "b"] }],
    })
    const data = Buffer.from("shared-bytes").toString("base64")
    const first = await client.callTool("edit_memory", {
      action: "attach_blob",
      entityName: "Ada",
      content: "a",
      data,
      mime: "text/plain",
    })
    const second = await client.callTool("edit_memory", {
      action: "attach_blob",
      entityName: "Ada",
      content: "b",
      data,
      mime: "text/plain",
    })
    const hash = (first.structuredContent as { hash: string }).hash
    expect((second.structuredContent as { hash: string }).hash).toBe(hash)
    const preview = await client.callTool("edit_memory", {
      action: "delete_blob",
      hash,
      entityName: "Ada",
      content: "a",
      dryRun: true,
    })
    expect(preview.structuredContent).toMatchObject({
      action: "delete_blob",
      dryRun: true,
      hash,
      detached: [{ entityName: "Ada", content: "a" }],
      remainingReferences: 1,
      blobDeleted: false,
    })
    expect((await graph.metadata()).observations.get("Ada")?.get("a")?.attachments).toHaveLength(1)
    const firstDelete = await client.callTool("edit_memory", {
      action: "delete_blob",
      hash,
      entityName: "Ada",
      content: "a",
    })
    expect(firstDelete.structuredContent).toMatchObject({
      action: "delete_blob",
      hash,
      detached: [{ entityName: "Ada", content: "a" }],
      remainingReferences: 1,
      blobDeleted: false,
    })
    expect((await graph.metadata()).observations.get("Ada")?.get("a")?.attachments).toBeUndefined()
    expect(await graph.blobStore()?.get(hash)).toBeDefined()
    const lastDelete = await client.callTool("edit_memory", {
      action: "delete_blob",
      hash,
    })
    expect(lastDelete.structuredContent).toEqual({
      action: "delete_blob",
      hash,
      detached: [{ entityName: "Ada", content: "b" }],
      remainingReferences: 0,
      blobDeleted: true,
    })
    expect(await graph.blobStore()?.get(hash)).toBeUndefined()
    const invalid = await client.callTool("edit_memory", {
      action: "delete_blob",
      hash,
      entityName: "Ada",
    })
    expect(invalid.isError).toBe(true)
  })

  it("restores a deleted blob when a batch rolls back", async () => {
    const graph = newGraph()
    const client = start(graph)
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: ["a"] }],
    })
    const attached = await client.callTool("edit_memory", {
      action: "attach_blob",
      entityName: "Ada",
      content: "a",
      data: Buffer.from("rollback-bytes").toString("base64"),
      mime: "text/plain",
    })
    const hash = (attached.structuredContent as { hash: string }).hash
    const rolledBack = await client.callTool("edit_memory", {
      action: "delete_blob",
      batch: [
        { action: "delete_blob", hash },
        {
          action: "update_entities",
          entities: [{ name: "Ada", entityType: "company", version: "stale-version" }],
        },
      ],
    })
    expect(rolledBack.isError).toBe(true)
    expect((await graph.metadata()).observations.get("Ada")?.get("a")?.attachments).toHaveLength(1)
    expect(await graph.blobStore()?.get(hash)).toBeDefined()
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
