// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { readFile } from "node:fs/promises"
import type { JSONRPCResultResponse } from "@modelcontextprotocol/server"
import { afterEach, describe, expect, it } from "vitest"
import { MemoryGraph } from "../src/graph/graph.js"
import { GRAPH_RESOURCE_URI, GUIDE_RESOURCE_URI, legacyServerCount } from "../src/server.js"
import { ShardLog } from "../src/store/log.js"
import { MemoryBackend } from "../src/sync/memory.js"
import type { TestClient } from "./support/rpc.js"
import { connect, newGraph } from "./support/rpc.js"

const clients: TestClient[] = []

function start(): TestClient {
  const client = connect(newGraph())
  clients.push(client)
  return client
}

function result<T>(response: JSONRPCResultResponse): T {
  return response.result as T
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
})

const OFFICIAL_TOOLS = [
  "create_entities",
  "create_relations",
  "add_observations",
  "delete_entities",
  "delete_observations",
  "delete_relations",
  "read_graph",
  "search_nodes",
  "open_nodes",
]

/** Additions the official server does not have. */
const EXTENSION_TOOLS = [
  "find_memory",
  "edit_memory",
  "decide_memory",
  "import_graph",
  "export_graph",
  "validate_memory",
]

/** The tool names the README's Tools table lists, so the two cannot drift apart. */
async function readmeToolNames(): Promise<string[]> {
  const text = await readFile(new URL("../README.md", import.meta.url), "utf8")
  const section = text.slice(text.indexOf("## Tools"), text.indexOf("## Drop-in compatibility"))
  const names: string[] = []
  for (const match of section.matchAll(/^\| `([a-z_]+)`\s*\|/gm)) {
    if (match[1] !== undefined) {
      names.push(match[1])
    }
  }
  return names
}

describe("memory MCP server", () => {
  it("removes a closed legacy server from the notice registry", async () => {
    const before = legacyServerCount()
    const client = connect(newGraph())
    await client.initialize()
    expect(legacyServerCount()).toBe(before + 1)
    await client.close()
    expect(legacyServerCount()).toBe(before)
  })

  it("reports only the package name and version in serverInfo", async () => {
    const client = start()
    const response = result<{ serverInfo: Record<string, unknown> }>(await client.initialize())
    expect(Object.keys(response.serverInfo).sort()).toEqual(["name", "version"])
    expect(response.serverInfo["name"]).toBe("server-noonien")
  })

  it("advertises the nine drop-in tools plus the update extensions", async () => {
    const client = start()
    await client.initialize()
    const tools = result<{ tools: { name: string }[] }>(await client.request("tools/list")).tools
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [...OFFICIAL_TOOLS, ...EXTENSION_TOOLS].sort(),
    )
  })

  it("creates entities and reads them back", async () => {
    const client = start()
    await client.initialize()
    const created = result<{ structuredContent: { entities: unknown[] } }>(
      await client.request("tools/call", {
        name: "create_entities",
        arguments: { entities: [{ name: "Ada", entityType: "person", observations: ["math"] }] },
      }),
    )
    expect(created.structuredContent.entities).toEqual([
      { name: "Ada", entityType: "person", observations: ["math"] },
    ])
    const read = result<{ structuredContent: { entities: unknown[] } }>(
      await client.request("tools/call", { name: "read_graph", arguments: {} }),
    )
    expect(read.structuredContent.entities).toEqual([
      { name: "Ada", entityType: "person", observations: ["math"] },
    ])
  })

  it("returns the official delete summary", async () => {
    const client = start()
    await client.initialize()
    await client.request("tools/call", {
      name: "create_entities",
      arguments: { entities: [{ name: "Ada", entityType: "person", observations: [] }] },
    })
    const deleted = result<{ structuredContent: { success: boolean; message: string } }>(
      await client.request("tools/call", {
        name: "delete_entities",
        arguments: { entityNames: ["Ada", "Ghost"] },
      }),
    )
    expect(deleted.structuredContent.success).toBe(true)
    expect(deleted.structuredContent.message).toContain("Not found: Ghost")
  })

  it("reports a tool error for a missing entity", async () => {
    const client = start()
    await client.initialize()
    const response = result<{ isError?: boolean }>(
      await client.request("tools/call", {
        name: "add_observations",
        arguments: { observations: [{ entityName: "Ghost", contents: ["x"] }] },
      }),
    )
    expect(response.isError).toBe(true)
  })

  it("exposes the graph as a resource", async () => {
    const client = start()
    await client.initialize()
    const resources = result<{ resources: { uri: string }[] }>(
      await client.request("resources/list"),
    )
    const uris = resources.resources.map((resource) => resource.uri)
    expect(uris).toContain(GRAPH_RESOURCE_URI)
    expect(uris).toContain(GUIDE_RESOURCE_URI)
  })

  it("serves a self-contained field guide resource", async () => {
    const client = start()
    await client.initialize()
    const read = result<{ contents: { mimeType?: string; text: string }[] }>(
      await client.request("resources/read", { uri: GUIDE_RESOURCE_URI }),
    )
    expect(read.contents[0]?.mimeType).toBe("text/markdown")
    const text = read.contents[0]?.text ?? ""
    expect(text).toContain("# server-noonien field guide")
    expect(text).toContain("find_memory")
    expect(text).toContain("action")
  })

  it("notifies a subscriber when the graph changes", async () => {
    const client = start()
    await client.initialize()
    await client.request("resources/subscribe", { uri: GRAPH_RESOURCE_URI })
    const notified = client.nextNotification("notifications/resources/updated")
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    expect(await notified).toEqual({ uri: GRAPH_RESOURCE_URI })
  })

  it("notifies a change, not a mutation that wrote nothing", async () => {
    const client = start()
    await client.initialize()
    await client.request("resources/subscribe", { uri: GRAPH_RESOURCE_URI })
    const updated = "notifications/resources/updated"
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(client.notificationCount(updated)).toBe(1)

    // A create whose name already exists and a delete that matches nothing write no
    // operation: the README promises a notification when the graph changes, not per call.
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    await client.callTool("delete_entities", { entityNames: ["Ghost"] })
    await new Promise((resolve) => setImmediate(resolve))
    expect(client.notificationCount(updated)).toBe(1)

    await client.callTool("add_observations", {
      observations: [{ entityName: "Ada", contents: ["math"] }],
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(client.notificationCount(updated)).toBe(2)
  })

  it("ignores hidden extension fields on official write tools", async () => {
    const client = start()
    await client.initialize()
    const preview = await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
      dryRun: true,
      idempotencyKey: "official-key",
    })
    expect(preview.isError).toBeUndefined()
    const second = await client.callTool("create_entities", {
      entities: [{ name: "Grace", entityType: "person", observations: [] }],
      idempotencyKey: "official-key",
    })
    expect(second.isError).toBeUndefined()
    const read = await client.callTool("read_graph", {})
    expect(
      (read.structuredContent as { entities: { name: string }[] }).entities.map(
        (entity) => entity.name,
      ),
    ).toEqual(["Ada", "Grace"])
  })

  it("returns idempotency conflicts from read_conflicts", async () => {
    const shared = new MemoryBackend()
    const one = new MemoryGraph(new ShardLog(shared, "n1"))
    const twoBackend = new MemoryBackend()
    const two = new MemoryGraph(new ShardLog(twoBackend, "n2"))
    await one.createEntities([{ name: "Ada", entityType: "person", observations: [] }], {
      idempotencyKey: "shared",
      request: { node: "n1" },
    })
    await two.createEntities([{ name: "Bob", entityType: "person", observations: [] }], {
      idempotencyKey: "shared",
      request: { node: "n2" },
    })
    const peerShard = await twoBackend.read("n2.jsonl")
    if (peerShard === undefined) {
      throw new Error("expected the peer shard")
    }
    await shared.append("n2.jsonl", peerShard)
    const client = connect(one)
    clients.push(client)
    await client.initialize()
    const response = await client.callTool("find_memory", { action: "read_conflicts" })
    expect(response.isError).toBeUndefined()
    expect(
      (response.structuredContent as { idempotencyConflicts?: unknown[] }).idempotencyConflicts,
    ).toHaveLength(1)
  })

  it("notifies changes but not the knowledge graph for a metadata-only decide_memory", async () => {
    const backend = new MemoryBackend()
    const one = new MemoryGraph(new ShardLog(backend, "n1"))
    const two = new MemoryGraph(new ShardLog(backend, "n2"))
    await one.appendDrafts([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "math" },
    ])
    await two.appendDrafts([{ type: "observation.add", entityName: "Ada", content: "math" }])
    const client = connect(one)
    clients.push(client)
    await client.initialize()
    await client.request("resources/subscribe", { uri: GRAPH_RESOURCE_URI })
    await client.request("resources/subscribe", { uri: "memory://changes" })
    const resolved = await client.callTool("decide_memory", {
      elements: [{ entityName: "Ada", content: "math", keep: true }],
    })
    expect(resolved.isError).toBeUndefined()
    await new Promise((resolve) => setImmediate(resolve))
    const notified = client
      .notificationParams("notifications/resources/updated")
      .map((params) => (params as { uri: string }).uri)
    expect(notified).toContain("memory://changes")
    expect(notified).not.toContain(GRAPH_RESOURCE_URI)
  })

  it("serves the 2026-07-28 era and notifies a subscriptions/listen subscriber", async () => {
    const client = start()
    const discovered = result<{ supportedVersions: string[] }>(await client.discoverModern())
    expect(discovered.supportedVersions).toEqual(["2026-07-28"])
    client.listen([GRAPH_RESOURCE_URI])
    const notified = client.nextNotification("notifications/resources/updated")
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    // The modern notification also carries the subscription id in `_meta`.
    expect(await notified).toMatchObject({ uri: GRAPH_RESOURCE_URI })
  })

  it("matches the official server's outputs and messages", async () => {
    const client = start()
    await client.initialize()

    const ada = { name: "Ada", entityType: "person", observations: ["math"] }
    const bob = { name: "Bob", entityType: "person", observations: [] }
    const relation = { from: "Ada", to: "Bob", relationType: "knows" }

    const created = await client.callTool("create_entities", { entities: [ada, bob] })
    expect(created.structuredContent).toEqual({ entities: [ada, bob] })
    expect(created.content?.[0]?.text).toBe(JSON.stringify([ada, bob], null, 2))

    const again = await client.callTool("create_entities", { entities: [ada] })
    expect(again.structuredContent).toEqual({ entities: [], skipped: ["Ada"] })
    expect(again.content?.[1]?.text).toBe(
      "Skipped 1 entity that already exists: Ada. Its observations were not added; " +
        "use add_observations for existing entities.",
    )
    expect(
      (await client.callTool("create_entities", { entities: [bob, bob] })).structuredContent,
    ).toEqual({ entities: [], skipped: ["Bob", "Bob"] })
    const cara = { name: "Cara", entityType: "person", observations: [] }
    expect(
      (await client.callTool("create_entities", { entities: [cara, cara] })).structuredContent,
    ).toEqual({ entities: [cara], skipped: ["Cara"] })

    expect(
      (await client.callTool("create_relations", { relations: [relation] })).structuredContent,
    ).toEqual({ relations: [relation] })

    expect(
      (
        await client.callTool("add_observations", {
          observations: [{ entityName: "Ada", contents: ["math", "logic"] }],
        })
      ).structuredContent,
    ).toEqual({ results: [{ entityName: "Ada", addedObservations: ["logic"] }] })

    expect(
      (
        await client.callTool("delete_observations", {
          deletions: [{ entityName: "Ada", observations: ["logic", "absent"] }],
        })
      ).content?.[0]?.text,
    ).toBe("Deleted 1 of 2 observations.")

    expect(
      (
        await client.callTool("delete_observations", {
          deletions: [{ entityName: "Ghost", observations: ["x"] }],
        })
      ).content?.[0]?.text,
    ).toBe("Deleted 0 of 1 observations. Entities not found: Ghost")

    const missingEndpoint = await client.callTool("create_relations", {
      relations: [{ from: "Ada", to: "Ghost", relationType: "knows" }],
    })
    expect(missingEndpoint.isError).toBe(true)

    expect(
      (await client.callTool("delete_entities", { entityNames: ["Ada", "Ghost"] })).content?.[0]
        ?.text,
    ).toBe("Deleted 1 of 2 entities. Not found: Ghost")

    expect((await client.callTool("read_graph")).structuredContent).toEqual({
      entities: [bob, cara],
      relations: [],
    })
    expect((await client.callTool("search_nodes", { query: "bob" })).structuredContent).toEqual({
      entities: [bob],
      relations: [],
    })
    expect((await client.callTool("open_nodes", { names: ["Bob"] })).structuredContent).toEqual({
      entities: [bob],
      relations: [],
    })
  })

  it("counts distinct names, pairs and relations in delete tool messages", async () => {
    const client = start()
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [
        { name: "Ada", entityType: "person", observations: ["x"] },
        { name: "Bob", entityType: "person", observations: [] },
      ],
    })
    await client.callTool("create_relations", {
      relations: [{ from: "Ada", to: "Bob", relationType: "knows" }],
    })
    expect(
      (
        await client.callTool("delete_observations", {
          deletions: [{ entityName: "Ada", observations: ["x", "x"] }],
        })
      ).content?.[0]?.text,
    ).toBe("Observations deleted successfully")
    expect(
      (
        await client.callTool("delete_relations", {
          relations: [
            { from: "Ada", to: "Bob", relationType: "knows" },
            { from: "Ada", to: "Bob", relationType: "knows" },
          ],
        })
      ).content?.[0]?.text,
    ).toBe("Relations deleted successfully")
    expect(
      (
        await client.callTool("delete_entities", {
          entityNames: ["Ada", "Ada", "Ghost", "Ghost"],
        })
      ).content?.[0]?.text,
    ).toBe("Deleted 1 of 2 entities. Not found: Ghost")
  })

  it("gives every tool a description and the annotations it should carry", async () => {
    const client = start()
    await client.initialize()
    const tools = result<{
      tools: { name: string; description?: string; annotations?: Record<string, boolean> }[]
    }>(await client.request("tools/list")).tools

    for (const tool of tools) {
      expect(tool.description?.trim(), `${tool.name} has no description`).toBeTruthy()
    }

    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    const expected: Record<
      string,
      { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint?: boolean }
    > = {}
    for (const name of [
      "read_graph",
      "search_nodes",
      "open_nodes",
      "find_memory",
      "export_graph",
      "validate_memory",
    ]) {
      expected[name] = { readOnlyHint: true, destructiveHint: false }
    }
    for (const name of ["create_entities", "create_relations", "add_observations"]) {
      // A create or an add that already exists changes nothing: the official server
      // advertises the three as idempotent, and the drop-in surface must match.
      expected[name] = { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
    }
    for (const name of [
      "delete_entities",
      "delete_observations",
      "delete_relations",
      "edit_memory",
      "decide_memory",
    ]) {
      expected[name] = { readOnlyHint: false, destructiveHint: true }
    }
    expected["import_graph"] = {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
    }
    expect([...byName.keys()].sort()).toEqual(Object.keys(expected).sort())
    for (const [name, annotations] of Object.entries(expected)) {
      expect(byName.get(name)?.annotations, name).toMatchObject(annotations)
    }
  })

  it("gives every tool a title and every property a description, items included", async () => {
    type SchemaNode = {
      description?: string
      properties?: Record<string, SchemaNode>
      items?: SchemaNode
      anyOf?: SchemaNode[]
      oneOf?: SchemaNode[]
    }
    const client = start()
    await client.initialize()
    const tools = result<{ tools: { name: string; title?: string; inputSchema?: SchemaNode }[] }>(
      await client.request("tools/list"),
    ).tools

    const missingIn = (where: string, node: SchemaNode): string[] =>
      Object.entries(node.properties ?? {}).flatMap(([name, child]) => {
        const path = where === "" ? name : `${where}.${name}`
        const here = (child.description ?? "").trim() === "" ? [path] : []
        const nested = missingIn(path, child)
        const items = child.items === undefined ? [] : missingIn(`${path}[]`, child.items)
        const variants = [...(child.anyOf ?? []), ...(child.oneOf ?? [])].flatMap((variant) =>
          missingIn(path, variant),
        )
        return [...here, ...nested, ...items, ...variants]
      })

    const missing = tools.flatMap((tool) => {
      expect(tool.title?.trim(), `${tool.name} has no title`).toBeTruthy()
      return missingIn(tool.name, tool.inputSchema ?? {})
    })
    expect(missing).toEqual([])
  })

  it("pins the nine: their input and output shapes, and the order they answer in", async () => {
    const client = start()
    await client.initialize()
    type Schema = { properties?: Record<string, unknown> }
    const tools = result<{
      tools: { name: string; inputSchema?: Schema; outputSchema?: Schema }[]
    }>(await client.request("tools/list")).tools
    const byName = new Map(tools.map((tool) => [tool.name, tool]))

    const expected: Record<string, { input: string[]; output: string[] }> = {
      create_entities: { input: ["entities"], output: ["entities", "skipped"] },
      create_relations: { input: ["relations"], output: ["relations", "skipped"] },
      add_observations: { input: ["observations"], output: ["results"] },
      delete_entities: { input: ["entityNames"], output: ["message", "success"] },
      delete_observations: { input: ["deletions"], output: ["message", "success"] },
      delete_relations: { input: ["relations"], output: ["message", "success"] },
      // Paging and the single-type filter are the project's extras; entityTypes and
      // observationLimit are the official server's own read options. Nothing else moves.
      read_graph: {
        input: ["entityTypes", "limit", "observationLimit", "offset"],
        output: ["entities", "relations"],
      },
      search_nodes: {
        input: ["entityType", "limit", "observationLimit", "offset", "query"],
        output: ["entities", "relations"],
      },
      open_nodes: { input: ["names", "observationLimit"], output: ["entities", "relations"] },
    }
    for (const [name, shape] of Object.entries(expected)) {
      const tool = byName.get(name)
      expect(tool, name).toBeDefined()
      expect(Object.keys(tool?.inputSchema?.properties ?? {}).sort(), name).toEqual(shape.input)
      expect(Object.keys(tool?.outputSchema?.properties ?? {}).sort(), name).toEqual(shape.output)
    }

    // Name order, whatever order the writes arrived in.
    await client.callTool("create_entities", {
      entities: [
        { name: "Zoe", entityType: "person", observations: [] },
        { name: "Ada", entityType: "person", observations: [] },
      ],
    })
    const read = result<{ structuredContent: { entities: { name: string }[] } }>(
      await client.request("tools/call", { name: "read_graph", arguments: {} }),
    )
    expect(read.structuredContent.entities.map((entity) => entity.name)).toEqual(["Ada", "Zoe"])
    const searched = result<{ structuredContent: { entities: { name: string }[] } }>(
      await client.request("tools/call", { name: "search_nodes", arguments: { query: "person" } }),
    )
    expect(searched.structuredContent.entities.map((entity) => entity.name)).toEqual(["Ada", "Zoe"])
  })

  it("takes the official read options: entityTypes and observationLimit", async () => {
    const client = start()
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [
        { name: "Ada", entityType: "person", observations: ["a", "b"] },
        { name: "Bob", entityType: "person", observations: [] },
        { name: "Disk", entityType: "device", observations: ["sdb"] },
      ],
    })
    await client.callTool("create_relations", {
      relations: [{ from: "Ada", to: "Disk", relationType: "uses" }],
    })
    const page = result<{
      structuredContent: {
        entities: { name: string; entityType: string; observations: string[] }[]
        relations: { from: string; to: string; relationType: string }[]
      }
    }>(
      await client.request("tools/call", {
        name: "read_graph",
        arguments: { entityTypes: ["person"], observationLimit: 1 },
      }),
    )
    expect(page.structuredContent.entities).toEqual([
      { name: "Ada", entityType: "person", observations: ["a"], observationCount: 2 },
      { name: "Bob", entityType: "person", observations: [], observationCount: 0 },
    ])
    // The relation touching a filtered entity is kept, its other endpoint included.
    expect(page.structuredContent.relations).toEqual([
      { from: "Ada", to: "Disk", relationType: "uses" },
    ])
  })

  it("names the extension tools in the instructions it hands the model", async () => {
    const client = start()
    const response = result<{ instructions?: string }>(await client.initialize())
    for (const name of [
      "find_memory",
      "edit_memory",
      "decide_memory",
      "import_graph",
      "export_graph",
      "validate_memory",
      "noonien_find",
      "noonien_edit",
      "noonien_decide",
      "attach_blob",
      "find_nodes",
      "expand_nodes",
      "read_conflicts",
      "read_history",
      "read_changes",
      "update_entities",
      "update_observations",
      "update_relations",
      "set_observations",
      "merge_entities",
      "delete_blob",
      "resolve_conflict",
      "limit",
      "memory://guide",
    ]) {
      expect(response.instructions, name).toContain(name)
    }
  })

  it("accepts deprecated flat extension names including attach_blob without listing them and replaces them with the grouped action", async () => {
    const client = start()
    await client.initialize()
    const listed = result<{ tools: { name: string }[] }>(await client.request("tools/list")).tools
    const listedNames = new Set(listed.map((tool) => tool.name))
    for (const legacy of [
      "noonien_find",
      "noonien_edit",
      "noonien_decide",
      "update_entities",
      "find_nodes",
      "set_observations",
      "resolve_conflict",
      "attach_blob",
    ]) {
      expect(listedNames.has(legacy)).toBe(false)
    }
    for (const listedName of ["find_memory", "edit_memory", "decide_memory"]) {
      expect(listedNames.has(listedName)).toBe(true)
    }
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: ["doc: report"] }],
    })
    const legacyCreated = await client.callTool("update_entities", {
      entities: [{ name: "Ada", newName: "Ada Lovelace" }],
    })
    expect(legacyCreated.structuredContent).toEqual({
      results: [{ name: "Ada", renamedTo: "Ada Lovelace", entityType: "person", updated: true }],
    })
    const emitted = result<{
      structuredContent: { entities: { name: string }[]; action?: string }
    }>(
      await client.request("tools/call", {
        name: "find_nodes",
        arguments: { query: "Ada" },
      }),
    )
    expect(emitted.structuredContent.entities.map((entity) => entity.name)).toEqual([
      "Ada Lovelace",
    ])
    expect(emitted.structuredContent.action).toBeUndefined()
    const grouped = await client.callTool("find_memory", { action: "find_nodes", query: "Ada" })
    expect(grouped.structuredContent).toMatchObject({ action: "find_nodes" })
    const legacyBlob = await client.callTool("attach_blob", {
      entityName: "Ada Lovelace",
      content: "doc: report",
      data: Buffer.from("hi").toString("base64"),
      mime: "text/plain",
      name: "hi.txt",
    })
    expect(legacyBlob.isError).toBeUndefined()
    expect(legacyBlob.structuredContent).toMatchObject({
      mime: "text/plain",
      size: 2,
      name: "hi.txt",
    })
    expect(legacyBlob.structuredContent).not.toHaveProperty("action")
  })

  it("lists exactly the registered tools in the README", async () => {
    const client = start()
    await client.initialize()
    const tools = result<{ tools: { name: string }[] }>(await client.request("tools/list")).tools
    expect((await readmeToolNames()).sort()).toEqual(tools.map((tool) => tool.name).sort())
  })

  it("edits an observation and merges entities through the tools", async () => {
    const client = start()
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [
        { name: "Ada", entityType: "person", observations: ["math"] },
        { name: "Ada Lovelace", entityType: "person", observations: [] },
      ],
    })
    expect(
      (
        await client.callTool("noonien_edit", {
          action: "update_observations",
          updates: [{ entityName: "Ada", oldContent: "math", newContent: "mathematics" }],
        })
      ).structuredContent,
    ).toEqual({
      action: "update_observations",
      results: [
        { entityName: "Ada", oldContent: "math", newContent: "mathematics", updated: true },
      ],
    })
    expect(
      (
        await client.callTool("edit_memory", {
          action: "merge_entities",
          merges: [{ from: "Ada", into: "Ada Lovelace" }],
        })
      ).structuredContent,
    ).toEqual({
      action: "merge_entities",
      results: [
        {
          from: "Ada",
          into: "Ada Lovelace",
          merged: true,
          observationsJoined: 1,
          relationsRepointed: 0,
          removedName: "Ada",
          applied: true,
        },
      ],
    })
    expect((await client.callTool("read_graph")).structuredContent).toEqual({
      entities: [{ name: "Ada Lovelace", entityType: "person", observations: ["mathematics"] }],
      relations: [],
    })
  })

  it("pages a read and reports that one node wrote nothing twice", async () => {
    const client = start()
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [
        { name: "A", entityType: "person", observations: [] },
        { name: "B", entityType: "person", observations: [] },
      ],
    })
    expect((await client.callTool("read_graph", { limit: 1 })).structuredContent).toEqual({
      entities: [{ name: "A", entityType: "person", observations: [] }],
      relations: [],
    })
    expect(
      (await client.callTool("search_nodes", { query: "", offset: 1 })).structuredContent,
    ).toMatchObject({ entities: [{ name: "B" }] })
    expect(
      (await client.callTool("find_memory", { action: "read_conflicts" })).structuredContent,
    ).toEqual({ action: "read_conflicts", conflicts: [] })
  })

  it("renames an entity, moving its observations and relations", async () => {
    const client = start()
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [
        { name: "Ada", entityType: "person", observations: ["math"] },
        { name: "Bob", entityType: "person", observations: [] },
      ],
    })
    await client.callTool("create_relations", {
      relations: [{ from: "Ada", to: "Bob", relationType: "knows" }],
    })

    const updated = await client.callTool("noonien_edit", {
      action: "update_entities",
      entities: [{ name: "Ada", newName: "Ada Lovelace", entityType: "mathematician" }],
    })
    expect(updated.structuredContent).toEqual({
      action: "update_entities",
      results: [
        { name: "Ada", renamedTo: "Ada Lovelace", entityType: "mathematician", updated: true },
      ],
    })
    expect((await client.callTool("read_graph")).structuredContent).toEqual({
      entities: [
        { name: "Ada Lovelace", entityType: "mathematician", observations: ["math"] },
        { name: "Bob", entityType: "person", observations: [] },
      ],
      relations: [{ from: "Ada Lovelace", to: "Bob", relationType: "knows" }],
    })
  })

  it("updates an entity type alone and a relation type", async () => {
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

    expect(
      (
        await client.callTool("noonien_edit", {
          action: "update_entities",
          entities: [{ name: "Ada", entityType: "engineer" }],
        })
      ).structuredContent,
    ).toEqual({
      action: "update_entities",
      results: [{ name: "Ada", entityType: "engineer", updated: true }],
    })
    expect(
      (
        await client.callTool("noonien_edit", {
          action: "update_relations",
          relations: [
            { from: "Ada", to: "Bob", relationType: "knows", newRelationType: "mentors" },
          ],
        })
      ).structuredContent,
    ).toEqual({
      action: "update_relations",
      results: [{ from: "Ada", to: "Bob", relationType: "knows", updated: true }],
    })
    expect((await client.callTool("read_graph")).structuredContent).toEqual({
      entities: [
        { name: "Ada", entityType: "engineer", observations: [] },
        { name: "Bob", entityType: "person", observations: [] },
      ],
      relations: [{ from: "Ada", to: "Bob", relationType: "mentors" }],
    })
  })

  it("refuses a rename onto an existing entity and reports a missing one", async () => {
    const client = start()
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [
        { name: "Ada", entityType: "person", observations: [] },
        { name: "Bob", entityType: "person", observations: [] },
      ],
    })

    const updated = await client.callTool("noonien_edit", {
      action: "update_entities",
      entities: [
        { name: "Ada", newName: "Bob" },
        { name: "Ghost", newName: "Ghost II" },
      ],
    })
    expect(updated.structuredContent).toEqual({
      action: "update_entities",
      results: [
        { name: "Ada", updated: false, reason: 'entity "Bob" already exists' },
        { name: "Ghost", updated: false, reason: "entity not found" },
      ],
    })
    expect((await client.callTool("read_graph")).structuredContent).toEqual({
      entities: [
        { name: "Ada", entityType: "person", observations: [] },
        { name: "Bob", entityType: "person", observations: [] },
      ],
      relations: [],
    })
  })

  it("keeps structured precondition refusals on grouped, deprecated and modern tool results", async () => {
    const graph = newGraph()
    const client = connect(graph)
    clients.push(client)
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    const version = (await graph.graphVersions()).entities.get("Ada")
    expect(version).toBeDefined()
    const current = { name: "Ada", entityType: "person", observations: [] }
    const grouped = await client.callTool("noonien_edit", {
      action: "update_entities",
      entities: [{ name: "Ada", entityType: "company", version: "stale-version" }],
    })
    expect(grouped.isError).toBe(true)
    expect(grouped.structuredContent).toEqual({
      action: "update_entities",
      refused: "precondition",
      expected: "stale-version",
      actual: version,
      current,
    })
    expect(grouped.content?.[0]?.text).toContain('precondition failed for entity "Ada"')
    const legacy = await client.callTool("update_entities", {
      entities: [{ name: "Ada", entityType: "company", version: "stale-version" }],
    })
    expect(legacy.isError).toBe(true)
    expect(legacy.structuredContent).toEqual({
      refused: "precondition",
      expected: "stale-version",
      actual: version,
      current,
    })
    const modern = connect(graph)
    clients.push(modern)
    await modern.discoverModern()
    const modernRefusal = await modern.callTool("noonien_edit", {
      action: "update_entities",
      entities: [{ name: "Ada", entityType: "company", version: "stale-version" }],
    })
    expect(modernRefusal.isError).toBe(true)
    expect(modernRefusal.structuredContent).toEqual({
      action: "update_entities",
      refused: "precondition",
      expected: "stale-version",
      actual: version,
      current,
    })
    expect((await client.callTool("read_graph")).structuredContent).toEqual({
      entities: [current],
      relations: [],
    })
  })

  it("accepts batch-only grouped writes, validates entries and aborts on a stale precondition", async () => {
    const graph = newGraph()
    const client = connect(graph)
    clients.push(client)
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    const batched = await client.callTool("noonien_edit", {
      action: "update_entities",
      batch: [
        { action: "update_entities", entities: [{ name: "Ada", newName: "Ada Lovelace" }] },
        {
          action: "set_observations",
          entries: [{ entityName: "Ada Lovelace", key: "role", value: "analyst" }],
        },
      ],
    })
    expect(batched.isError).toBeUndefined()
    expect(batched.structuredContent).toMatchObject({
      action: "update_entities",
      results: [
        {
          action: "update_entities",
          results: [
            { name: "Ada", renamedTo: "Ada Lovelace", entityType: "person", updated: true },
          ],
        },
        {
          action: "set_observations",
          results: [
            {
              entityName: "Ada Lovelace",
              key: "role",
              content: "role: analyst",
              action: "added",
            },
          ],
        },
      ],
    })
    expect(await graph.readGraph()).toMatchObject({
      entities: [{ name: "Ada Lovelace", entityType: "person", observations: ["role: analyst"] }],
    })

    const invalid = await client.callTool("noonien_edit", {
      action: "update_entities",
      batch: [{ action: "set_observations", entries: [{ entityName: "Ada Lovelace" }] }],
    })
    expect(invalid.isError).toBe(true)
    expect(invalid.content?.[0]?.text).toContain("entry is invalid")

    const preview = await client.callTool("noonien_edit", {
      action: "update_entities",
      dryRun: true,
      batch: [
        { action: "update_entities", entities: [{ name: "Ada Lovelace", entityType: "company" }] },
      ],
    })
    expect(preview.isError).toBeUndefined()
    expect(preview.structuredContent).toMatchObject({
      action: "update_entities",
      dryRun: true,
    })
    expect((await graph.readGraph()).entities[0]?.entityType).toBe("person")

    await client.request("resources/subscribe", { uri: "memory://changes" })
    const refused = await client.callTool("noonien_edit", {
      action: "update_entities",
      batch: [
        { action: "update_entities", entities: [{ name: "Ada Lovelace", entityType: "company" }] },
        {
          action: "update_entities",
          entities: [{ name: "Ada Lovelace", entityType: "org", version: "stale-version" }],
        },
      ],
    })
    expect(refused.isError).toBe(true)
    expect(refused.structuredContent).toMatchObject({
      refused: "precondition",
      expected: "stale-version",
      actual: expect.any(String),
    })
    expect((await graph.readGraph()).entities[0]).toMatchObject({
      name: "Ada Lovelace",
      entityType: "person",
      observations: ["role: analyst"],
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(client.notificationCount("notifications/resources/updated")).toBe(0)
  })

  it("reports a tool error for a null official-write arguments object", async () => {
    const client = start()
    await client.initialize()
    const response = await client.request("tools/call", {
      name: "create_entities",
      arguments: null,
    })
    expect((response.result as { isError?: boolean } | undefined)?.isError).toBe(true)
  })

  it("notifies a legacy subscriber of a concrete changes-template URI", async () => {
    const client = start()
    await client.initialize()
    const since = new Date(Date.now() - 60_000).toISOString()
    const uri = `memory://changes?since=${encodeURIComponent(since)}`
    await client.request("resources/subscribe", { uri })
    const notified = client.nextNotification("notifications/resources/updated")
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    expect(await notified).toEqual({ uri })
  })

  it("serves the changes window as a resource and a template, and reads both", async () => {
    const client = start()
    await client.initialize()
    const templates = result<{ resourceTemplates: { uriTemplate: string }[] }>(
      await client.request("resources/templates/list"),
    ).resourceTemplates
    expect(templates.map((template) => template.uriTemplate)).toContain(
      "memory://changes{?since,until,entity,entityType,relation,node,limit,offset}",
    )

    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    const read = result<{ contents: { text: string }[] }>(
      await client.request("resources/read", { uri: "memory://changes" }),
    )
    const body = JSON.parse(read.contents[0]?.text ?? "{}")
    expect(body.entities.map((entity: { name: string }) => entity.name)).toContain("Ada")
    expect(typeof body.until).toBe("string")

    // The template needs its query, which is why the bare URI is a resource of its own.
    const since = new Date(Date.now() - 3_600_000).toISOString()
    const windowed = result<{ contents: { text: string }[] }>(
      await client.request("resources/read", {
        uri: `memory://changes?since=${encodeURIComponent(since)}`,
      }),
    )
    expect(JSON.parse(windowed.contents[0]?.text ?? "{}").entities.length).toBeGreaterThan(0)

    // The tool rejects a malformed moment; the resource must not answer it with the default
    // window instead, or the two disagree on the same input.
    const malformed = await client.request("resources/read", { uri: "memory://changes?since=junk" })
    expect("error" in malformed).toBe(true)
  })

  it("serves a graph diff between two cuts as a resource", async () => {
    const client = start()
    await client.initialize()
    const from = new Date().toISOString()
    await new Promise((resolve) => setTimeout(resolve, 5))
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    const read = result<{ contents: { text: string }[] }>(
      await client.request("resources/read", {
        uri: `memory://diff?from=${encodeURIComponent(from)}`,
      }),
    )
    const body = JSON.parse(read.contents[0]?.text ?? "{}")
    expect(body.entities.added.map((entity: { name: string }) => entity.name)).toEqual(["Ada"])
    const missing = await client.request("resources/read", { uri: "memory://diff" })
    expect("error" in missing).toBe(true)
    const reversed = await client.request("resources/read", {
      uri: `memory://diff?from=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`,
    })
    expect("error" in reversed).toBe(true)
  })
})
