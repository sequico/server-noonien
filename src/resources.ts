// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { McpServer, ReadResourceResult } from "@modelcontextprotocol/server"
import { ResourceTemplate } from "@modelcontextprotocol/server"
import { BlobStore, blobLimitsFromEnv } from "./blobs.js"
import type { MemoryGraph } from "./graph/graph.js"
import {
  compareOperations,
  hlcPhysicalMs,
  observationContentKey,
  type Operation,
} from "./graph/operations.js"
import { visibleOperations } from "./graph/purge.js"
import { GUIDE_MARKDOWN } from "./guide.js"
import { healthFor } from "./health.js"
import { isIsoTimestamp } from "./iso.js"
import { quotaUsage } from "./quota.js"

function jsonResource(
  uri: { readonly href: string },
  value: unknown,
): { contents: { uri: string; mimeType: string; text: string }[] } {
  return {
    contents: [
      { uri: uri.href, mimeType: "application/json", text: JSON.stringify(value, null, 2) },
    ],
  }
}

function collectGraphActors(ops: readonly Operation[]): {
  readonly entities: Record<string, unknown>
  readonly observations: Record<string, Record<string, unknown>>
} {
  const entityNewest = new Map<string, Operation>()
  const observationNewest = new Map<
    string,
    { entityName: string; content: string; op: Operation }
  >()
  const considerEntity = (name: string, op: Operation): void => {
    const current = entityNewest.get(name)
    if (current === undefined || compareOperations(op, current) > 0) {
      entityNewest.set(name, op)
    }
  }
  const considerObservation = (entityName: string, content: string, op: Operation): void => {
    const key = observationContentKey(entityName, content)
    const current = observationNewest.get(key)
    if (current === undefined || compareOperations(op, current.op) > 0) {
      observationNewest.set(key, { entityName, content, op })
    }
  }
  for (const op of ops) {
    switch (op.type) {
      case "entity.create":
      case "entity.delete":
        considerEntity(op.name, op)
        break
      case "observation.add":
      case "observation.delete":
      case "observation.annotate":
      case "observation.confirm":
      case "observation.metadata.clear":
      case "observation.attachment":
        considerEntity(op.entityName, op)
        considerObservation(op.entityName, op.content, op)
        break
      case "relation.add":
      case "relation.delete":
        considerEntity(op.from, op)
        considerEntity(op.to, op)
        break
      default:
        break
    }
  }
  const entities = Object.create(null) as Record<string, unknown>
  for (const [name, op] of entityNewest) {
    if (op.actor !== undefined) {
      entities[name] = op.actor
    }
  }
  const observations = Object.create(null) as Record<string, Record<string, unknown>>
  for (const { entityName, content, op } of observationNewest.values()) {
    if (op.actor === undefined) {
      continue
    }
    const byContent = Object.hasOwn(observations, entityName)
      ? observations[entityName]
      : (Object.create(null) as Record<string, unknown>)
    if (byContent !== undefined) {
      byContent[content] = op.actor
      observations[entityName] = byContent
    }
  }
  return { entities, observations }
}

/** The resource URI the official memory server exposes the whole graph at. */
export const GRAPH_RESOURCE_URI = "memory://knowledge-graph"

/** The self-contained field guide served by this server. */
export const GUIDE_RESOURCE_URI = "memory://guide"

/** The resource template that answers the same window as `read_changes`. */
export const CHANGES_RESOURCE_URI = "memory://changes"

/** A query parameter value parsed for one resource route. */
export type QueryParams = Readonly<Record<string, string | number | boolean | undefined>>

/** Input handed to one resource route when it is read. */
export interface ResourceReadInput {
  readonly uri: URL
  readonly rawUri: string
  readonly query: QueryParams
  readonly vars: Readonly<Record<string, string>>
}

/** One route of the single query-aware resource dispatch table. */
export interface ResourceRoute {
  readonly name: string
  /** The registered URI or template, e.g. `memory://changes{?since,until}`. */
  readonly uriTemplate: string
  readonly title: string
  readonly description: string
  readonly mimeType?: string | undefined
  /** Query parameters accepted by this route; any other is refused by name. */
  readonly queryParameters: readonly string[]
  /** Parse and validate the query; throws a named error on a malformed value. */
  parseQuery(query: ReadonlyMap<string, string>): QueryParams
  read(input: ResourceReadInput): Promise<ReadResourceResult>
}

/** A route paired with the parsed pattern that matches a concrete URI. */
interface ParsedRoute {
  readonly route: ResourceRoute
  readonly host: string
  readonly segments: readonly (string | { readonly variable: string })[]
  readonly template: boolean
}

/** Parse a URI template into host, path segments and whether it has variables. */
function parseTemplate(template: string): ParsedRoute | undefined {
  if (!template.startsWith("memory://")) {
    return undefined
  }
  const withoutQuery = template.split("{?")[0] ?? template
  const rest = withoutQuery.slice("memory://".length)
  const slash = rest.indexOf("/")
  const host = slash < 0 ? rest : rest.slice(0, slash)
  if (host === "" || host.includes("{")) {
    return undefined
  }
  const path = slash < 0 ? "" : rest.slice(slash)
  const segments: (string | { readonly variable: string })[] = []
  let hasVariable = false
  for (const segment of path.split("/").filter((entry) => entry !== "")) {
    const match = /^\{([A-Za-z][A-Za-z0-9]*)\}$/.exec(segment)
    if (match?.[1] !== undefined) {
      hasVariable = true
      segments.push({ variable: match[1] })
    } else if (segment.includes("{") || segment.includes("}")) {
      return undefined
    } else {
      segments.push(segment)
    }
  }
  return {
    route: undefined as unknown as ResourceRoute,
    host,
    segments,
    template: hasVariable,
  }
}

/** Whether a parsed URL matches one route pattern, returning its path variables. */
function matchParsed(
  parsed: ParsedRoute,
  uri: URL,
): { readonly vars: Record<string, string> } | undefined {
  if (uri.hostname !== parsed.host) {
    return undefined
  }
  const segments = uri.pathname.split("/").filter((segment) => segment !== "")
  if (segments.length !== parsed.segments.length) {
    return undefined
  }
  const vars: Record<string, string> = {}
  for (const [index, pattern] of parsed.segments.entries()) {
    const raw = segments[index] ?? ""
    let segment: string
    try {
      segment = decodeURIComponent(raw)
    } catch {
      return undefined
    }
    if (typeof pattern === "string") {
      if (segment !== pattern) {
        return undefined
      }
    } else {
      vars[pattern.variable] = segment
    }
  }
  return { vars }
}

/** The URL of a route template with a parameter list, for listing/completions. */
function templateUri(template: string): string {
  return template
}

/** Parse a strict boolean query parameter (`1`/`true`/`0`/`false`). */
export function booleanParameter(name: string, value: string | undefined): boolean | undefined {
  if (value === undefined) {
    return undefined
  }
  if (value === "1" || value === "true") {
    return true
  }
  if (value === "0" || value === "false") {
    return false
  }
  throw new Error(`${name} must be 1 or 0, got ${JSON.stringify(value)}`)
}

/** Parse an ISO-8601 instant query parameter. */
export function isoParameter(name: string, value: string | undefined): string | undefined {
  if (value === undefined) {
    return undefined
  }
  if (!isIsoTimestamp(value)) {
    throw new Error(`${name} must be an ISO-8601 timestamp, got ${JSON.stringify(value)}`)
  }
  return value
}

/** Parse a page limit/offset query parameter. */
export function integerParameter(
  name: string,
  value: string | undefined,
  minimum: number,
): number | undefined {
  if (value === undefined) {
    return undefined
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < minimum || value.trim() === "") {
    throw new Error(`${name} must be a whole number >= ${minimum}, got ${JSON.stringify(value)}`)
  }
  return parsed
}

/** Build the single dispatch table of every query-bearing resource. */
export class ResourceDispatcher {
  private readonly routes: ResourceRoute[] = []
  private readonly parsed = new Map<ResourceRoute, ParsedRoute>()

  /** Add one route, rejecting a duplicate name or template. */
  add(route: ResourceRoute): void {
    if (this.routes.some((existing) => existing.name === route.name)) {
      throw new Error(`resource route "${route.name}" is already registered`)
    }
    if (this.routes.some((existing) => existing.uriTemplate === route.uriTemplate)) {
      throw new Error(`resource template "${route.uriTemplate}" is already registered`)
    }
    const parsed = parseTemplate(route.uriTemplate)
    if (parsed === undefined) {
      throw new Error(`resource template "${route.uriTemplate}" is not a valid memory:// URI`)
    }
    const bound: ParsedRoute = {
      route,
      host: parsed.host,
      segments: parsed.segments,
      template: parsed.template,
    }
    this.routes.push(route)
    this.parsed.set(route, bound)
  }

  /** Every route currently registered, in declaration order. */
  list(): readonly ResourceRoute[] {
    return this.routes
  }

  /**
   * Find the route that owns a URI. Fixed routes match before templates.
   * Returns undefined when no route pattern matches; throws when a route
   * matches but a query parameter is unknown or malformed.
   */
  resolve(uriString: string):
    | {
        readonly route: ResourceRoute
        readonly uri: URL
        readonly query: QueryParams
        readonly vars: Readonly<Record<string, string>>
      }
    | undefined {
    let uri: URL
    try {
      uri = new URL(uriString)
    } catch {
      return undefined
    }
    if (uri.protocol !== "memory:") {
      return undefined
    }
    const candidates = this.routes
      .filter((route) => {
        const parsed = this.parsed.get(route)
        return parsed !== undefined && matchParsed(parsed, uri) !== undefined
      })
      .sort((left, right) => {
        const leftParsed = this.parsed.get(left)
        const rightParsed = this.parsed.get(right)
        return Number(leftParsed?.template ?? false) - Number(rightParsed?.template ?? false)
      })
    for (const route of candidates) {
      const parsed = this.parsed.get(route)
      const matched = parsed === undefined ? undefined : matchParsed(parsed, uri)
      if (matched === undefined) {
        continue
      }
      const query = this.parseQuery(route, uri)
      return { route, uri, query, vars: matched.vars }
    }
    return undefined
  }

  private parseQuery(route: ResourceRoute, uri: URL): QueryParams {
    const raw = new Map<string, string>()
    for (const [key, value] of uri.searchParams) {
      if (!route.queryParameters.includes(key)) {
        throw new Error(`unknown parameter ${JSON.stringify(key)} for ${route.name}`)
      }
      if (raw.has(key)) {
        throw new Error(`duplicate parameter ${JSON.stringify(key)} for ${route.name}`)
      }
      raw.set(key, value)
    }
    return route.parseQuery(raw)
  }

  /** True when a route owns this URI (without validating query values). */
  owns(uriString: string): boolean {
    try {
      return this.resolve(uriString) !== undefined
    } catch {
      return true
    }
  }

  /** Read one URI through the dispatch table. */
  async read(uriString: string): Promise<ReadResourceResult> {
    const resolved = this.resolve(uriString)
    if (resolved === undefined) {
      throw new Error(`Resource ${uriString} is not provided by this server`)
    }
    return resolved.route.read({
      uri: resolved.uri,
      rawUri: uriString,
      query: resolved.query,
      vars: resolved.vars,
    })
  }

  /**
   * Register every route with the SDK for listing, while the middleware
   * answers the actual reads. The SDK's exact-match and template handler only
   * sees URIs the middleware let through.
   */
  registerWith(server: McpServer): void {
    for (const route of this.routes) {
      const base = route.uriTemplate.split("{")[0] ?? route.uriTemplate
      const hasQueryTemplate = route.uriTemplate.includes("{?")
      const hasPathVariable = /\{[A-Za-z][A-Za-z0-9]*\}/.test(
        route.uriTemplate.split("{?")[0] ?? route.uriTemplate,
      )
      const config = {
        title: route.title,
        description: route.description,
        ...(route.mimeType === undefined ? {} : { mimeType: route.mimeType }),
      }
      const fallback = async (uri: URL): Promise<ReadResourceResult> => this.read(uri.href)
      if (hasQueryTemplate) {
        server.registerResource(
          `${route.name}-template`,
          new ResourceTemplate(templateUri(route.uriTemplate), { list: undefined }),
          config,
          async (uri) => fallback(uri),
        )
      }
      if (!hasQueryTemplate && !hasPathVariable) {
        server.registerResource(route.name, base, config, async (uri) => fallback(uri))
      } else if (hasPathVariable && !hasQueryTemplate) {
        server.registerResource(
          route.name,
          new ResourceTemplate(templateUri(route.uriTemplate), { list: undefined }),
          config,
          async (uri) => fallback(uri),
        )
      }
    }
  }
}

/**
 * Install the query-aware `resources/read` dispatcher as middleware: any URI
 * the dispatch table owns is validated and answered here, while unowned URIs
 * fall through to the SDK's own handler.
 */
export function installResourceDispatcher(server: McpServer, dispatcher: ResourceDispatcher): void {
  server.server.use("resources/read", async (request, ctx, next) => {
    const uri = request.params?.["uri"]
    if (typeof uri !== "string") {
      return next(request, ctx)
    }
    let owned: boolean
    try {
      owned = dispatcher.resolve(uri) !== undefined
    } catch {
      // The route matches but the query is malformed: answer with the named error.
      owned = true
    }
    if (!owned) {
      return next(request, ctx)
    }
    return dispatcher.read(uri)
  })
}

/** Build the v2 dispatch table over a graph (extended by later phases). */
export function createResourceDispatcher(graph: MemoryGraph): ResourceDispatcher {
  const dispatcher = new ResourceDispatcher()

  dispatcher.add({
    name: "knowledge-graph",
    uriTemplate: GRAPH_RESOURCE_URI,
    title: "Knowledge Graph",
    description: "The full knowledge graph with all entities and relations",
    mimeType: "application/json",
    queryParameters: ["asOf", "meta", "attachments"],
    parseQuery(raw) {
      return {
        asOf: isoParameter("asOf", raw.get("asOf")),
        meta: booleanParameter("meta", raw.get("meta")),
        attachments: booleanParameter("attachments", raw.get("attachments")),
      }
    },
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: graph read composes as-of, metadata and attachments options
    async read({ uri, query }) {
      const asOf = query["asOf"]
      const { graph: graphValue, metadata } = await graph.graphWithMetadata(
        typeof asOf === "string" ? new Date(asOf) : undefined,
      )
      if (query["meta"] === true || query["attachments"] === true) {
        const rawOps = await graph.readOperations()
        const cutMs = typeof asOf === "string" ? Date.parse(asOf) : undefined
        const visibleOps = visibleOperations(rawOps).visible.filter(
          (op) => cutMs === undefined || hlcPhysicalMs(op) <= cutMs,
        )
        const versions = graph.graphVersionsOfOperations(visibleOps)
        const actors = collectGraphActors(visibleOps)
        const observationVersion = (name: string, content: string): string | undefined =>
          versions.observations.get(observationContentKey(name, content))
        const plain = Object.create(null) as Record<string, Record<string, unknown>>
        for (const entity of graphValue.entities) {
          const byContent = metadata.observations.get(entity.name)
          const entry = Object.create(null) as Record<string, unknown>
          for (const content of entity.observations) {
            const fields = (byContent?.get(content) ?? {}) as Record<string, unknown>
            const version = observationVersion(entity.name, content)
            const actor = Object.hasOwn(actors.observations, entity.name)
              ? actors.observations[entity.name]?.[content]
              : undefined
            entry[content] = {
              ...fields,
              ...(version === undefined ? {} : { version }),
              ...(actor === undefined ? {} : { actor }),
            }
          }
          plain[entity.name] = entry
        }
        const metaBody = {
          ...graphValue,
          metadata: plain,
          ...(query["meta"] === true
            ? {
                versions: {
                  entities: Object.fromEntries(versions.entities),
                  observations: Object.fromEntries(versions.observations),
                  relations: Object.fromEntries(versions.relations),
                },
                actors: {
                  entities: actors.entities,
                  observations: actors.observations,
                },
              }
            : {}),
        }
        return jsonResource(uri, metaBody)
      }
      return jsonResource(uri, graphValue)
    },
  })

  dispatcher.add({
    name: "diff",
    uriTemplate: "memory://diff{?from,to}",
    title: "Graph Diff",
    description:
      "Entities and relations added, removed or changed between two ISO-8601 cuts; to defaults to now",
    mimeType: "application/json",
    queryParameters: ["from", "to"],
    parseQuery(raw) {
      return {
        from: isoParameter("from", raw.get("from")),
        to: isoParameter("to", raw.get("to")),
      }
    },
    async read({ uri, query }) {
      if (typeof query["from"] !== "string") {
        throw new Error("memory://diff requires the from parameter")
      }
      const value = await graph.diff(
        query["from"],
        typeof query["to"] === "string" ? query["to"] : new Date(),
      )
      return jsonResource(uri, value)
    },
  })

  const changesQueryParameters = [
    "since",
    "until",
    "entity",
    "entityType",
    "relation",
    "node",
    "limit",
    "offset",
  ]
  const parseChanges = (raw: ReadonlyMap<string, string>): QueryParams => ({
    since: isoParameter("since", raw.get("since")),
    until: isoParameter("until", raw.get("until")),
    entity: raw.get("entity"),
    entityType: raw.get("entityType"),
    relation: raw.get("relation"),
    node: raw.get("node"),
    limit: integerParameter("limit", raw.get("limit"), 1),
    offset: integerParameter("offset", raw.get("offset"), 0),
  })
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: changes resource maps each filter parameter to the changes query
  const readChanges = async ({ uri, query }: ResourceReadInput): Promise<ReadResourceResult> => {
    const since = query["since"]
    const until = query["until"]
    const value = await graph.changes(typeof since === "string" ? new Date(since) : undefined, {
      ...(typeof until === "string" ? { until: new Date(until) } : {}),
      ...(typeof query["entity"] === "string" ? { entity: query["entity"] } : {}),
      ...(typeof query["entityType"] === "string" ? { entityType: query["entityType"] } : {}),
      ...(typeof query["relation"] === "string" ? { relation: query["relation"] } : {}),
      ...(typeof query["node"] === "string" ? { node: query["node"] } : {}),
      ...(typeof query["limit"] === "number" ? { limit: query["limit"] } : {}),
      ...(typeof query["offset"] === "number" ? { offset: query["offset"] } : {}),
    })
    return jsonResource(uri, value)
  }
  dispatcher.add({
    name: "changes",
    uriTemplate: CHANGES_RESOURCE_URI,
    title: "Changes",
    description:
      "What moved in the last five minutes: the same body as read_changes, the window it used included",
    mimeType: "application/json",
    queryParameters: changesQueryParameters,
    parseQuery: parseChanges,
    read: readChanges,
  })
  dispatcher.add({
    name: "changes-window",
    uriTemplate: `${CHANGES_RESOURCE_URI}{?since,until,entity,entityType,relation,node}`,
    title: "Changes since",
    description: "What moved since an ISO-8601 moment: the same body as read_changes",
    mimeType: "application/json",
    queryParameters: changesQueryParameters,
    parseQuery: parseChanges,
    read: readChanges,
  })

  dispatcher.add({
    name: "guide",
    uriTemplate: GUIDE_RESOURCE_URI,
    title: "Memory Guide",
    description:
      "Self-contained field guide: tools, actions, resources, limits, workflows and examples",
    mimeType: "text/markdown",
    queryParameters: [],
    parseQuery: () => ({}),
    async read({ uri }) {
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: GUIDE_MARKDOWN }],
      }
    },
  })

  dispatcher.add({
    name: "health",
    uriTemplate: "memory://health",
    title: "Memory Health",
    description: "The memory's own health: stale, conflicts, duplicates, expiry and purges",
    mimeType: "application/json",
    queryParameters: ["days"],
    parseQuery(raw) {
      return { days: integerParameter("days", raw.get("days"), 1) }
    },
    async read({ uri, query }) {
      const value = await healthFor(graph, {
        ...(typeof query["days"] === "number" ? { days: query["days"] } : {}),
      })
      return jsonResource(uri, value)
    },
  })

  dispatcher.add({
    name: "entity-versions",
    uriTemplate: "memory://entity/{name}/versions",
    title: "Entity Versions",
    description: "The content of an entity at each cut where it changed",
    mimeType: "application/json",
    queryParameters: ["limit", "offset"],
    parseQuery(raw) {
      return {
        limit: integerParameter("limit", raw.get("limit"), 1),
        offset: integerParameter("offset", raw.get("offset"), 0),
      }
    },
    async read({ uri, vars, query }) {
      const name = vars["name"] ?? ""
      const info = await graph.aliasInfo(name)
      const target = info.canonical ?? name
      const value = await graph.versions(target)
      const offset = typeof query["offset"] === "number" ? query["offset"] : 0
      const limit = typeof query["limit"] === "number" ? query["limit"] : undefined
      const paged = {
        ...value,
        versions: value.versions.slice(offset, limit === undefined ? undefined : offset + limit),
      }
      const payload =
        info.canonical === undefined || info.canonical === name
          ? paged
          : {
              ...paged,
              alias: { name, canonical: info.canonical, chain: info.chain },
            }
      return jsonResource(uri, payload)
    },
  })

  dispatcher.add({
    name: "alias",
    uriTemplate: "memory://alias/{name}",
    title: "Alias",
    description: "The canonical target and redirect chain of a retired entity name",
    mimeType: "application/json",
    queryParameters: [],
    parseQuery: () => ({}),
    async read({ uri, vars }) {
      const value = await graph.aliasInfo(vars["name"] ?? "")
      return jsonResource(uri, value)
    },
  })

  dispatcher.add({
    name: "quota",
    uriTemplate: "memory://quota",
    title: "Quota",
    description: "Current scope usage against configured quotas",
    mimeType: "application/json",
    queryParameters: [],
    parseQuery: () => ({}),
    async read({ uri }) {
      const value = await quotaUsage(graph)
      return jsonResource(uri, value)
    },
  })

  dispatcher.add({
    name: "blob",
    uriTemplate: "memory://blobs/{hash}",
    title: "Blob",
    description: "A content-addressed attachment blob by its SHA-256 hash",
    mimeType: "application/octet-stream",
    queryParameters: [],
    parseQuery: () => ({}),
    async read({ uri, vars }) {
      const backend = graph.storeBackend
      if (backend === undefined) {
        throw new Error("blob resources require a store backend")
      }
      const store = new BlobStore(backend, blobLimitsFromEnv(graph.env))
      const blob = await store.get(vars["hash"] ?? "")
      if (blob === undefined) {
        throw new Error(`blob ${vars["hash"]} not found`)
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: blob.mime,
            blob: Buffer.from(blob.bytes).toString("base64"),
          },
        ],
      }
    },
  })

  return dispatcher
}
