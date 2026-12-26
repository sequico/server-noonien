// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * Typed client for server-noonien (F38), in two surfaces:
 *
 * - `NoonienHttpClient`: remote calls over the MCP Streamable HTTP endpoint
 *   (`/mcp`), speaking JSON-RPC initialize/tools/call/resources/read and
 *   honoring the server's bearer authentication policy.
 * - `inProcessClient`: Node-only access to the core package for administrative
 *   operations that are not MCP tools (export/verify/repair/...).
 */

export interface Entity {
  readonly name: string
  readonly entityType: string
  readonly observations: readonly string[]
}

export interface Relation {
  readonly from: string
  readonly to: string
  readonly relationType: string
}

export interface KnowledgeGraph {
  readonly entities: readonly Entity[]
  readonly relations: readonly Relation[]
}

export interface ScoreComponents {
  readonly bm25?: number
  readonly fuzzy?: number
  readonly proximity?: number
}

export interface SearchResult extends KnowledgeGraph {
  readonly entities: readonly (Entity & {
    readonly updatedAt?: string
    readonly changedBy?: string
  })[]
  readonly count: number
  readonly scores?: Readonly<Record<string, ScoreComponents>>
  readonly scoring?: Readonly<Record<string, boolean>>
  readonly truncated: boolean
}

export interface HistoryEntry {
  readonly entityName: string
  readonly ts: string
  readonly node: string
  readonly kind: string
  readonly detail: string
  readonly actor?: unknown
  readonly session?: string
}

export interface DiffResult {
  readonly from: string
  readonly to: string
  readonly entities: {
    readonly added: readonly Entity[]
    readonly removed: readonly Entity[]
    readonly changed: readonly {
      readonly name: string
      readonly before: Entity
      readonly after: Entity
    }[]
  }
  readonly relations: {
    readonly added: readonly Relation[]
    readonly removed: readonly Relation[]
  }
}

export interface ToolResult<T = unknown> {
  readonly content: readonly { readonly type: string; readonly text?: string }[]
  readonly structuredContent?: T
  readonly isError?: boolean
}

export interface NoonienClientOptions {
  readonly url: string
  readonly token?: string | undefined
  readonly headers?: Readonly<Record<string, string>> | undefined
  readonly fetch?: typeof fetch | undefined
}

interface ClientInfo {
  readonly name: string
  readonly version: string
}

let packageVersion: Promise<string> | undefined

function clientPackageVersion(): Promise<string> {
  packageVersion ??= import("node:fs/promises").then(async ({ readFile }) => {
    const raw = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")) as {
      version?: unknown
    }
    if (typeof raw.version !== "string" || raw.version === "") {
      throw new Error("packages/client/package.json must carry a non-empty version")
    }
    return raw.version
  })
  return packageVersion
}

interface JsonRpcResponse<T> {
  readonly jsonrpc: "2.0"
  readonly id: number | string
  readonly result?: T
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown }
}

function parseEventStreamPayload<T>(text: string): JsonRpcResponse<T> | undefined {
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) {
      continue
    }
    const parsed = JSON.parse(line.slice(5).trim()) as JsonRpcResponse<T>
    if (parsed.result !== undefined || parsed.error !== undefined) {
      return parsed
    }
  }
  return undefined
}

function parseJsonRpcPayload<T>(text: string): JsonRpcResponse<T> | undefined {
  if (text.trim().startsWith("{")) {
    return JSON.parse(text) as JsonRpcResponse<T>
  }
  return parseEventStreamPayload(text)
}

function unwrapJsonRpcResult<T>(payload: JsonRpcResponse<T> | undefined): T {
  if (payload?.error !== undefined) {
    throw new Error(`noonien ${payload.error.code}: ${payload.error.message}`)
  }
  if (payload?.result === undefined) {
    throw new Error("noonien returned no JSON-RPC result")
  }
  return payload.result
}

export class NoonienHttpClient {
  private readonly url: string
  private readonly token: string | undefined
  private readonly headers: Readonly<Record<string, string>>
  private readonly fetchImpl: typeof fetch
  private sessionId: string | undefined
  private nextId = 1

  constructor(options: NoonienClientOptions) {
    const base = options.url.replace(/\/+$/, "")
    this.url = base.endsWith("/mcp") ? base : `${base}/mcp`
    this.token = options.token
    this.headers = options.headers ?? {}
    this.fetchImpl = options.fetch ?? fetch
  }

  private requestHeaders(): Record<string, string> {
    return {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...this.headers,
      ...(this.token === undefined ? {} : { authorization: `Bearer ${this.token}` }),
      ...(this.sessionId === undefined ? {} : { "mcp-session-id": this.sessionId }),
    }
  }

  private async request<T>(method: string, params?: Record<string, unknown>): Promise<T> {
    const response = await this.fetchImpl(this.url, {
      method: "POST",
      headers: this.requestHeaders(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method,
        params: params ?? {},
      }),
    })
    const session = response.headers.get("mcp-session-id")
    if (session !== null) {
      this.sessionId = session
    }
    if (!response.ok) {
      if (response.status === 404 && this.sessionId !== undefined) {
        // A restarted server no longer knows the session: drop it so a fresh
        // initialize can open a new one instead of replaying the stale id forever.
        this.sessionId = undefined
      }
      throw new Error(`noonien HTTP ${response.status}: ${await response.text()}`)
    }
    const text = await response.text()
    const payload = parseJsonRpcPayload<T>(text)
    return unwrapJsonRpcResult(payload)
  }

  /** Perform MCP initialize with the given client info. */
  async initialize(client?: ClientInfo): Promise<unknown> {
    const clientInfo = client ?? {
      name: "@sequico/noonien-htclient",
      version: await clientPackageVersion(),
    }
    return this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo,
    })
  }

  /** Call one MCP tool and return its structured result. */
  async callTool<T = unknown>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolResult<T>> {
    return this.request<ToolResult<T>>("tools/call", { name, arguments: args })
  }

  /** Read one resource and parse its JSON body when applicable. */
  async readResource<T = unknown>(uri: string): Promise<T> {
    const result = await this.request<{
      readonly contents: readonly {
        readonly uri: string
        readonly mimeType?: string
        readonly text?: string
        readonly blob?: string
      }[]
    }>("resources/read", { uri })
    const first = result.contents[0]
    if (first === undefined) {
      throw new Error(`resource ${uri} returned no contents`)
    }
    if (first.text === undefined) {
      return first as T
    }
    try {
      return JSON.parse(first.text) as T
    } catch {
      return first.text as T
    }
  }

  // Typed conveniences over the tools.
  readGraph(): Promise<KnowledgeGraph> {
    return this.callTool<KnowledgeGraph>("read_graph").then(
      (result) => result.structuredContent as KnowledgeGraph,
    )
  }

  findNodes(
    query: string,
    options: Record<string, unknown> = {},
  ): Promise<ToolResult<SearchResult>> {
    return this.callTool<SearchResult>("noonien_find", {
      action: "find_nodes",
      query,
      ...options,
    })
  }

  /** F6 structured search with no text query. */
  filterNodes(options: Record<string, unknown> = {}): Promise<ToolResult<SearchResult>> {
    return this.callTool<SearchResult>("noonien_find", { action: "find_nodes", ...options })
  }

  openNodes(names: readonly string[]): Promise<KnowledgeGraph> {
    return this.callTool<KnowledgeGraph>("open_nodes", { names }).then(
      (result) => result.structuredContent as KnowledgeGraph,
    )
  }

  readHistory(
    entityNames?: readonly string[],
    options: Record<string, unknown> = {},
  ): Promise<ToolResult<{ readonly entries: readonly HistoryEntry[] }>> {
    return this.callTool<{ readonly entries: readonly HistoryEntry[] }>("noonien_find", {
      action: "read_history",
      ...(entityNames === undefined ? {} : { entityNames }),
      ...options,
    })
  }

  readChanges(options: Record<string, unknown> = {}): Promise<ToolResult> {
    return this.callTool("noonien_find", { action: "read_changes", ...options })
  }

  readConflicts(): Promise<ToolResult> {
    return this.callTool("noonien_find", { action: "read_conflicts" })
  }

  /** F1 versions resource for one entity. */
  entityVersions(
    name: string,
    options: { readonly limit?: number; readonly offset?: number } = {},
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams()
    if (options.limit !== undefined) {
      params.set("limit", String(options.limit))
    }
    if (options.offset !== undefined) {
      params.set("offset", String(options.offset))
    }
    const suffix = params.size === 0 ? "" : `?${params.toString()}`
    return this.readResource<Record<string, unknown>>(
      `memory://entity/${encodeURIComponent(name)}/versions${suffix}`,
    )
  }

  /** F1/F33 as-of view of the graph. */
  graphAsOf(asOf: string): Promise<KnowledgeGraph> {
    return this.readResource<KnowledgeGraph>(
      `memory://knowledge-graph?asOf=${encodeURIComponent(asOf)}`,
    )
  }

  /** Graph diff between two cuts. */
  diff(from: string, to?: string): Promise<DiffResult> {
    const params = new URLSearchParams({ from })
    if (to !== undefined) {
      params.set("to", to)
    }
    return this.readResource<DiffResult>(`memory://diff?${params.toString()}`)
  }

  health(): Promise<Record<string, unknown>> {
    return this.readResource<Record<string, unknown>>("memory://health")
  }

  quota(): Promise<Record<string, unknown>> {
    return this.readResource<Record<string, unknown>>("memory://quota")
  }
}

/**
 * In-process Node handle for the administrative operations that are not MCP tools.
 * It imports the core package lazily so browser/edge consumers never pull Node-only code.
 */
export interface InProcessClient {
  readonly graph: unknown
  readonly env: NodeJS.ProcessEnv
  export(options?: {
    readonly out?: string
    readonly keep?: number
    readonly format?: "json" | "md"
    readonly verify?: boolean
    readonly withBlobs?: boolean
    readonly dryRun?: boolean
  }): Promise<unknown>
  restore(file: string, options?: { readonly dryRun?: boolean }): Promise<unknown>
  verifyBackup(file: string): Promise<{
    readonly ok: boolean
    readonly verified: boolean
    readonly digest?: string
    readonly reason?: string
  }>
  repair(): Promise<unknown>
  review(days?: number): Promise<unknown>
  audit(options?: {
    readonly since?: string
    readonly session?: string
  }): Promise<readonly unknown[]>
  status(): Promise<unknown>
  quota(): Promise<unknown>
  forget(targets: readonly string[], apply?: boolean): Promise<unknown>
}

export async function inProcessClient(
  env: NodeJS.ProcessEnv = process.env,
): Promise<InProcessClient> {
  const load = async (file: string): Promise<Record<string, unknown>> => {
    const candidates = [
      `server-noonien/dist/${file}`,
      `../../../dist/${file}`,
      `../../../src/${file.replace(/\.js$/, ".ts")}`,
    ]
    let lastError: unknown
    for (const candidate of candidates) {
      try {
        return (await import(/* @vite-ignore */ candidate)) as Record<string, unknown>
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError))
  }
  const configModule = await load("config.js")
  const quotaModule = await load("quota.js")
  const repairModule = await load("repair.js")
  const cliModule = await load("cli.js")
  const snapshotModule = await load("snapshot.js")
  const auditModule = await load("audit.js")
  const healthModule = await load("health.js")
  const forgetModule = await load("forget.js")
  const createMemoryGraph = configModule["createMemoryGraph"] as (env: NodeJS.ProcessEnv) => unknown
  const quotaUsage = quotaModule["quotaUsage"] as (graph: unknown) => Promise<unknown>
  const repairShards = repairModule["repairShards"] as (env: NodeJS.ProcessEnv) => Promise<unknown>
  const verifySnapshotObject = cliModule["verifySnapshotObject"] as (snapshot: unknown) => Promise<{
    readonly ok: boolean
    readonly verified: boolean
    readonly digest?: string
    readonly reason?: string
  }>
  const parseSnapshot = snapshotModule["parseSnapshot"] as (raw: unknown) => unknown
  const exportGraph = cliModule["exportGraph"] as (
    options: Record<string, unknown>,
    env?: NodeJS.ProcessEnv,
  ) => Promise<unknown>
  const restoreFile = cliModule["restoreFile"] as (
    file: string | undefined,
    env?: NodeJS.ProcessEnv,
    options?: { readonly dryRun?: boolean },
  ) => Promise<unknown>
  const withSharedStoreLock = cliModule["withSharedStoreLock"] as <T>(
    env: NodeJS.ProcessEnv,
    task: () => Promise<T>,
  ) => Promise<T>
  const auditTrail = auditModule["auditTrail"] as (
    ops: readonly unknown[],
    options?: { readonly since?: Date; readonly session?: string },
  ) => readonly unknown[]
  const healthFor = healthModule["healthFor"] as (graph: unknown) => Promise<unknown>
  const applyForget = forgetModule["applyForget"] as (
    env: NodeJS.ProcessEnv,
    targets: readonly unknown[],
  ) => Promise<unknown>
  const parseForgetTarget = forgetModule["parseForgetTarget"] as (raw: string) => unknown
  const { readFile } = await import("node:fs/promises")
  const graph = createMemoryGraph(env)
  const graphObject = graph as {
    readOperations(): Promise<readonly unknown[]>
    review(options?: { readonly days?: number }): Promise<unknown>
  }
  return {
    graph,
    env,
    export: (options = {}) =>
      withSharedStoreLock(env, () =>
        exportGraph(
          {
            out: options.out,
            keep: options.keep ?? 7,
            dryRun: options.dryRun === true,
            format: options.format ?? "json",
            verify: options.verify === true,
            withBlobs: options.withBlobs === true,
          },
          env,
        ),
      ),
    restore: (file, options = {}) => restoreFile(file, env, options),
    verifyBackup: async (file: string) => {
      if (file.endsWith(".md")) {
        return {
          ok: false,
          verified: false,
          reason: "Markdown is not a restorable snapshot",
        }
      }
      try {
        const snapshot = parseSnapshot(JSON.parse(await readFile(file, "utf8")))
        return await verifySnapshotObject(snapshot)
      } catch (error) {
        return {
          ok: false,
          verified: false,
          reason: error instanceof Error ? error.message : String(error),
        }
      }
    },
    repair: () => repairShards(env),
    review: (days?: number) => graphObject.review(days === undefined ? {} : { days }),
    audit: async (options = {}) => {
      const entries = auditTrail(await graphObject.readOperations(), {
        ...(options.since === undefined ? {} : { since: new Date(options.since) }),
        ...(options.session === undefined ? {} : { session: options.session }),
      })
      return entries
    },
    status: async () => ({
      health: await healthFor(graph),
      scope: (graph as { scope?: string }).scope,
      node: (graph as { nodeId?: string }).nodeId,
    }),
    quota: async () => quotaUsage(graph),
    forget: async (targets: readonly string[], apply = false) => {
      const parsed = targets.map((target) => parseForgetTarget(target))
      if (!apply) {
        return { dryRun: true, targets: parsed }
      }
      return withSharedStoreLock(env, () => applyForget(env, parsed))
    },
  }
}
