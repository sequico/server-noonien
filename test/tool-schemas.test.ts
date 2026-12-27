// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { MemoryGraph } from "../src/graph/graph.js"
import { createMemoryServer } from "../src/server.js"
import { ShardLog } from "../src/store/log.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { canonicalToolName, deprecatedAliasTarget } from "../src/tool-surface.js"

function registeredSchemas(
  server: ReturnType<typeof createMemoryServer>,
): Record<string, { inputSchema?: unknown; outputSchema?: unknown } | undefined> {
  return (
    server as unknown as {
      _registeredTools: Record<string, { inputSchema?: unknown; outputSchema?: unknown }>
    }
  )._registeredTools
}

describe("deprecated extension aliases", () => {
  it("ignores inherited object properties", () => {
    expect(deprecatedAliasTarget("toString")).toBeUndefined()
    expect(deprecatedAliasTarget("constructor")).toBeUndefined()
    expect(deprecatedAliasTarget("__proto__")).toBeUndefined()
    expect(deprecatedAliasTarget("set_observations")).toEqual({
      tool: "noonien_edit",
      action: "set_observations",
    })
  })

  it("maps legacy grouped and flat names to the 2.1 listed tools", () => {
    expect(canonicalToolName("noonien_find")).toBe("find_memory")
    expect(canonicalToolName("noonien_edit")).toBe("edit_memory")
    expect(canonicalToolName("noonien_decide")).toBe("decide_memory")
    expect(canonicalToolName("find_nodes")).toBe("find_memory")
    expect(canonicalToolName("update_observations")).toBe("edit_memory")
    expect(canonicalToolName("resolve_conflict")).toBe("decide_memory")
    expect(canonicalToolName("import_graph")).toBe("import_graph")
  })
})

describe("per-request server schema reuse", () => {
  it("shares tool and grouped schemas across independently created servers", () => {
    const graph = new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
    const first = registeredSchemas(
      createMemoryServer(graph, { name: "server-noonien", version: "test" }),
    )
    const second = registeredSchemas(
      createMemoryServer(graph, { name: "server-noonien", version: "test" }),
    )
    for (const name of [
      "create_entities",
      "read_graph",
      "find_memory",
      "edit_memory",
      "decide_memory",
      "import_graph",
      "export_graph",
      "validate_memory",
      "noonien_find",
      "noonien_edit",
      "noonien_decide",
    ]) {
      expect(first[name]?.inputSchema).toBeDefined()
      expect(first[name]?.inputSchema).toBe(second[name]?.inputSchema)
      expect(first[name]?.outputSchema).toBe(second[name]?.outputSchema)
    }
  })
})
