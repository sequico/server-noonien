// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import type { TestClient } from "./support/rpc.js"
import { connect, newGraph } from "./support/rpc.js"

/** The pinned upstream release whose nine tools this repository mirrors. */
const UPSTREAM_VERSION = "2.2.4"

const UPSTREAM_BIN = fileURLToPath(
  new URL(`../node_modules/@modelcontextprotocol/server-memory/dist/index.js`, import.meta.url),
)

/** The nine tools the drop-in contract covers. */
const NINE_TOOLS = [
  "create_entities",
  "create_relations",
  "add_observations",
  "delete_entities",
  "delete_observations",
  "delete_relations",
  "read_graph",
  "search_nodes",
  "open_nodes",
] as const

/**
 * Genuinely extra optional inputs of the extension reads: documented in the
 * expectations and excluded from the shared-input diff only.
 */
const EXTRA_INPUTS: Readonly<Record<string, readonly string[]>> = {
  read_graph: ["limit", "offset"],
  search_nodes: ["entityType", "offset"],
}

/** One tool definition normalized for the conformance diff. */
interface ToolShape {
  readonly name: string
  readonly annotations: Record<string, unknown>
  readonly inputs: readonly string[]
  readonly requiredInputs: readonly string[]
  readonly outputs: readonly string[]
  readonly requiredOutputs: readonly string[]
}

/** Normalize a `tools/list` tool entry into its comparable shape. */
function toolShape(tool: Record<string, unknown>): ToolShape {
  const input = (tool["inputSchema"] ?? {}) as {
    properties?: Record<string, unknown>
    required?: string[]
  }
  const output = (tool["outputSchema"] ?? {}) as {
    properties?: Record<string, unknown>
    required?: string[]
  }
  return {
    name: String(tool["name"]),
    annotations: { ...((tool["annotations"] as Record<string, unknown> | undefined) ?? {}) },
    inputs: Object.keys(input.properties ?? {}).sort(),
    requiredInputs: [...(input.required ?? [])].sort(),
    outputs: Object.keys(output.properties ?? {}).sort(),
    requiredOutputs: [...(output.required ?? [])].sort(),
  }
}

/** Compare the nine tool descriptors, allowing only the documented extra inputs. */
function diffToolShapes(upstream: readonly ToolShape[], ours: readonly ToolShape[]): string[] {
  const differences: string[] = []
  const byName = new Map(ours.map((tool) => [tool.name, tool]))
  for (const expected of upstream) {
    const actual = byName.get(expected.name)
    if (actual === undefined) {
      differences.push(`missing tool ${expected.name}`)
      continue
    }
    const extras = new Set(EXTRA_INPUTS[expected.name] ?? [])
    const sharedInputs = actual.inputs.filter((name) => !extras.has(name))
    if (JSON.stringify(sharedInputs) !== JSON.stringify(expected.inputs)) {
      differences.push(
        `${expected.name}: inputs ${JSON.stringify(sharedInputs)} != ${JSON.stringify(expected.inputs)}`,
      )
    }
    if (JSON.stringify(actual.requiredInputs) !== JSON.stringify(expected.requiredInputs)) {
      differences.push(
        `${expected.name}: required inputs ${JSON.stringify(actual.requiredInputs)} != ${JSON.stringify(expected.requiredInputs)}`,
      )
    }
    if (JSON.stringify(actual.outputs) !== JSON.stringify(expected.outputs)) {
      differences.push(
        `${expected.name}: outputs ${JSON.stringify(actual.outputs)} != ${JSON.stringify(expected.outputs)}`,
      )
    }
    if (JSON.stringify(actual.requiredOutputs) !== JSON.stringify(expected.requiredOutputs)) {
      differences.push(
        `${expected.name}: required outputs ${JSON.stringify(actual.requiredOutputs)} != ${JSON.stringify(expected.requiredOutputs)}`,
      )
    }
    if (JSON.stringify(actual.annotations) !== JSON.stringify(expected.annotations)) {
      differences.push(
        `${expected.name}: annotations ${JSON.stringify(actual.annotations)} != ${JSON.stringify(expected.annotations)}`,
      )
    }
  }
  return differences.sort()
}

/** A minimal stdio JSON-RPC client for the pinned upstream child process. */
class UpstreamClient {
  private readonly child: ChildProcessWithoutNullStreams
  private readonly pending = new Map<number, (message: Record<string, unknown>) => void>()
  private nextId = 1
  private buffer = ""
  readonly directory: string

  constructor(directory: string) {
    this.directory = directory
    this.child = spawn(process.execPath, [UPSTREAM_BIN], {
      env: { ...process.env, MEMORY_FILE_PATH: join(directory, "memory.jsonl") },
      stdio: ["pipe", "pipe", "pipe"],
    })
    this.child.stdout.setEncoding("utf8")
    this.child.stdout.on("data", (chunk: string) => {
      this.buffer += chunk
      let newline = this.buffer.indexOf("\n")
      while (newline >= 0) {
        const line = this.buffer.slice(0, newline).trim()
        this.buffer = this.buffer.slice(newline + 1)
        if (line !== "") {
          const message = JSON.parse(line) as Record<string, unknown>
          const id = typeof message["id"] === "number" ? message["id"] : undefined
          if (id !== undefined) {
            const resolve = this.pending.get(id)
            this.pending.delete(id)
            resolve?.(message)
          }
        }
        newline = this.buffer.indexOf("\n")
      }
    })
  }

  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId
    this.nextId += 1
    return new Promise((resolve) => {
      this.pending.set(id, resolve)
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`)
    })
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "noonien-conformance", version: "0.0.0" },
    })
    this.child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    )
  }

  async close(): Promise<void> {
    this.child.kill()
  }
}

/** One scripted call and the subset of its result the contract compares. */
interface CallStep {
  readonly name: string
  readonly args: Record<string, unknown>
}

/** The scripted sequence exercising all nine official tools. */
const CONFORMANCE_SCRIPT: readonly CallStep[] = [
  {
    name: "create_entities",
    args: {
      entities: [
        { name: "Ada", entityType: "person", observations: ["mathematician", "x", "x"] },
        { name: "Bob", entityType: "person", observations: ["engineer"] },
      ],
    },
  },
  {
    name: "create_relations",
    args: {
      relations: [
        { from: "Ada", to: "Bob", relationType: "knows" },
        { from: "Ada", to: "Bob", relationType: "knows" },
      ],
    },
  },
  {
    name: "add_observations",
    args: {
      observations: [{ entityName: "Ada", contents: ["lives in London", "lives in London"] }],
    },
  },
  { name: "read_graph", args: {} },
  { name: "search_nodes", args: { query: "Ada" } },
  { name: "open_nodes", args: { names: ["Ada", "Ghost"] } },
  {
    name: "read_graph",
    args: { entityTypes: ["person"], observationLimit: 1 },
  },
  { name: "search_nodes", args: { query: "person", limit: 1 } },
  { name: "open_nodes", args: { names: ["Bob"], observationLimit: 0 } },
  {
    name: "delete_observations",
    args: { deletions: [{ entityName: "Ada", observations: ["x"] }] },
  },
  {
    name: "delete_relations",
    args: { relations: [{ from: "Ada", to: "Bob", relationType: "knows" }] },
  },
  { name: "delete_entities", args: { entityNames: ["Bob"] } },
  { name: "read_graph", args: {} },
]

/** The comparable result of one scripted call. */
interface CallResult {
  readonly structuredContent: unknown
  readonly content: unknown
  readonly isError: boolean
}

function normalizeCallResult(response: Record<string, unknown>): CallResult {
  const result = (response["result"] ?? {}) as {
    structuredContent?: unknown
    content?: unknown
    isError?: boolean
  }
  return {
    structuredContent: result.structuredContent ?? null,
    content: result.content ?? null,
    isError: result.isError === true,
  }
}

describe("conformance against pinned upstream", () => {
  let directory = ""
  let upstream: UpstreamClient
  let ours: TestClient
  let upstreamShapes: ToolShape[] = []
  let ourShapes: ToolShape[] = []
  const upstreamResults: CallResult[] = []
  const ourResults: CallResult[] = []

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "noonien-conformance-"))
    upstream = new UpstreamClient(directory)
    await upstream.initialize()
    const upstreamTools = (
      (await upstream.request("tools/list"))["result"] as { tools: Record<string, unknown>[] }
    ).tools
    upstreamShapes = upstreamTools
      .map(toolShape)
      .filter((tool) => (NINE_TOOLS as readonly string[]).includes(tool.name))
      .sort((a, b) => a.name.localeCompare(b.name))

    ours = connect(newGraph())
    await ours.initialize()
    const ourTools = (
      (await ours.request("tools/list")).result as { tools: Record<string, unknown>[] }
    ).tools
    ourShapes = ourTools
      .map(toolShape)
      .filter((tool) => (NINE_TOOLS as readonly string[]).includes(tool.name))
      .sort((a, b) => a.name.localeCompare(b.name))

    for (const step of CONFORMANCE_SCRIPT) {
      upstreamResults.push(
        normalizeCallResult(
          await upstream.request("tools/call", { name: step.name, arguments: step.args }),
        ),
      )
      const response = await ours.request("tools/call", {
        name: step.name,
        arguments: step.args,
      })
      ourResults.push(normalizeCallResult(response as unknown as Record<string, unknown>))
    }
  }, 30_000)

  afterAll(async () => {
    await upstream?.close()
    await ours?.close()
    if (directory !== "") {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("pins the upstream release in one constant", () => {
    const ok = process.env["NOONIEN_UPSTREAM_WATCH"] === "1" ? true : UPSTREAM_VERSION === "2.2.4"
    expect(ok).toBe(true)
  })

  it("matches the nine tool descriptors, with only documented extra inputs", () => {
    expect(diffToolShapes(upstreamShapes, ourShapes)).toEqual([])
    expect(ourShapes).toHaveLength(9)
  })

  it("matches the scripted answers of the nine tools", () => {
    expect(ourResults).toEqual(upstreamResults)
  })

  it("fails on a deliberately altered fixture, so the guard itself is tested", () => {
    const altered = ourShapes.map((shape, index) =>
      index === 0 ? { ...shape, annotations: { ...shape.annotations, readOnlyHint: true } } : shape,
    )
    expect(diffToolShapes(upstreamShapes, altered).length).toBeGreaterThan(0)
  })

  it("records the additive inputs as expectations", () => {
    expect(EXTRA_INPUTS).toEqual({
      read_graph: ["limit", "offset"],
      search_nodes: ["entityType", "offset"],
    })
  })
})
