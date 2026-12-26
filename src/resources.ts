// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { McpServer, ReadResourceResult } from "@modelcontextprotocol/server"
import { ResourceTemplate } from "@modelcontextprotocol/server"
import { BlobStore, blobLimitsFromEnv } from "./blobs.js"
import type { MetadataView, ObservationMetadataView } from "./graph/fold.js"
import type { ChangesOptions, MemoryGraph } from "./graph/graph.js"
import { compareOperations, type Operation, observationContentKey } from "./graph/operations.js"
import { visibleOperations } from "./graph/purge.js"
import { operationsAtCut } from "./graph/transactions.js"
import type { KnowledgeGraph } from "./graph/types.js"
import { GUIDE_MARKDOWN } from "./guide.js"
import { healthFor } from "./health.js"
import { isIsoTimestamp } from "./iso.js"
import { quotaUsage } from "./quota.js"
import { nullProtoRecord } from "./string-map.js"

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
  const entities = nullProtoRecord<unknown>()
  for (const [name, op] of entityNewest) {
    if (op.actor !== undefined) {
      entities[name] = op.actor
    }
  }
  const observations = nullProtoRecord<Record<string, unknown>>()
  for (const { entityName, content, op } of observationNewest.values()) {
    if (op.actor === undefined) {
      continue
    }
    const byContent = Object.hasOwn(observations, entityName)
      ? (observations[entityName] ?? nullProtoRecord<unknown>())
      : nullProtoRecord<unknown>()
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

/** A parsed URI template: its host, path segments and whether it has variables. */
interface ParsedTemplate {
  readonly host: string
  readonly segments: readonly (string | { readonly variable: string })[]
  readonly template: boolean
}

/** A route paired with the parsed pattern that matches a concrete URI. */
interface ParsedRoute extends ParsedTemplate {
  readonly route: ResourceRoute
}

/** Parse a URI template into host, path segments and whether it has variables. */
function parseTemplate(template: string): ParsedTemplate | undefined {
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
  return { host, segments, template: hasVariable }
}

/** Whether a parsed URL matches one route pattern, returning its path variables. */
function matchParsed(
  parsed: ParsedTemplate,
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
    this.routes.push(route)
    this.parsed.set(route, { route, ...parsed })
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
    const candidates: {
      readonly route: ResourceRoute
      readonly vars: Record<string, string>
      readonly template: boolean
    }[] = []
    for (const route of this.routes) {
      const parsed = this.parsed.get(route)
      if (parsed === undefined) {
        continue
      }
      const matched = matchParsed(parsed, uri)
      if (matched !== undefined) {
        candidates.push({ route, vars: matched.vars, template: parsed.template })
      }
    }
    candidates.sort((left, right) => Number(left.template) - Number(right.template))
    for (const candidate of candidates) {
      const query = this.parseQuery(candidate.route, uri)
      return { route: candidate.route, uri, query, vars: candidate.vars }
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
      const hasPathVariable = this.parsed.get(route)?.template === true
      const config = {
        title: route.title,
        description: route.description,
        ...(route.mimeType === undefined ? {} : { mimeType: route.mimeType }),
      }
      const fallback = async (uri: URL): Promise<ReadResourceResult> => this.read(uri.href)
      if (!hasQueryTemplate && !hasPathVariable) {
        server.registerResource(route.name, base, config, async (uri) => fallback(uri))
      } else {
        server.registerResource(
          hasQueryTemplate ? `${route.name}-template` : route.name,
          new ResourceTemplate(route.uriTemplate, { list: undefined }),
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
    if (typeof uri !== "string" || !dispatcher.owns(uri)) {
      return next(request, ctx)
    }
    return dispatcher.read(uri)
  })
}

function observationMetadataEntry(
  entityName: string,
  observations: readonly string[],
  byContent: ReadonlyMap<string, ObservationMetadataView> | undefined,
  versions: ReturnType<MemoryGraph["graphVersionsOfOperations"]>,
  actors: ReturnType<typeof collectGraphActors>,
): Record<string, unknown> {
  const entry = nullProtoRecord<unknown>()
  for (const content of observations) {
    const fields = (byContent?.get(content) ?? {}) as Record<string, unknown>
    const version = versions.observations.get(observationContentKey(entityName, content))
    const actor = Object.hasOwn(actors.observations, entityName)
      ? actors.observations[entityName]?.[content]
      : undefined
    entry[content] = {
      ...fields,
      ...(version === undefined ? {} : { version }),
      ...(actor === undefined ? {} : { actor }),
    }
  }
  return entry
}

function collectObservationMetadata(
  graphValue: KnowledgeGraph,
  metadata: MetadataView,
  versions: ReturnType<MemoryGraph["graphVersionsOfOperations"]>,
  actors: ReturnType<typeof collectGraphActors>,
): Record<string, Record<string, unknown>> {
  const plain = nullProtoRecord<Record<string, unknown>>()
  for (const entity of graphValue.entities) {
    const byContent = metadata.observations.get(entity.name)
    plain[entity.name] = observationMetadataEntry(
      entity.name,
      entity.observations,
      byContent,
      versions,
      actors,
    )
  }
  return plain
}

async function metadataResourceBody(
  graph: MemoryGraph,
  graphValue: KnowledgeGraph,
  metadata: MetadataView,
  asOf: unknown,
  includeVersions: boolean,
): Promise<unknown> {
  const rawOps = await graph.readOperations()
  const cutMs = typeof asOf === "string" ? Date.parse(asOf) : undefined
  const visible = visibleOperations(rawOps).visible
  const visibleOps = cutMs === undefined ? visible : operationsAtCut(visible, cutMs)
  const versions = graph.graphVersionsOfOperations(visibleOps)
  const actors = collectGraphActors(visibleOps)
  const plain = collectObservationMetadata(graphValue, metadata, versions, actors)
  return {
    ...graphValue,
    metadata: plain,
    ...(includeVersions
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
}

function stringQueryValue(query: QueryParams, key: string): string | undefined {
  const value = query[key]
  return typeof value === "string" ? value : undefined
}

function numberQueryValue(query: QueryParams, key: string): number | undefined {
  const value = query[key]
  return typeof value === "number" ? value : undefined
}

function changesOptions(query: QueryParams): ChangesOptions {
  const options: {
    until?: Date
    entity?: string
    entityType?: string
    relation?: string
    node?: string
    limit?: number
    offset?: number
  } = {}
  const until = stringQueryValue(query, "until")
  if (until !== undefined) {
    options.until = new Date(until)
  }
  const entity = stringQueryValue(query, "entity")
  if (entity !== undefined) {
    options.entity = entity
  }
  const entityType = stringQueryValue(query, "entityType")
  if (entityType !== undefined) {
    options.entityType = entityType
  }
  const relation = stringQueryValue(query, "relation")
  if (relation !== undefined) {
    options.relation = relation
  }
  const node = stringQueryValue(query, "node")
  if (node !== undefined) {
    options.node = node
  }
  const limit = numberQueryValue(query, "limit")
  if (limit !== undefined) {
    options.limit = limit
  }
  const offset = numberQueryValue(query, "offset")
  if (offset !== undefined) {
    options.offset = offset
  }
  return options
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
    async read({ uri, query }) {
      const asOf = query["asOf"]
      const { graph: graphValue, metadata } = await graph.graphWithMetadata(
        typeof asOf === "string" ? new Date(asOf) : undefined,
      )
      if (query["meta"] === true || query["attachments"] === true) {
        const body = await metadataResourceBody(
          graph,
          graphValue,
          metadata,
          asOf,
          query["meta"] === true,
        )
        return jsonResource(uri, body)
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
  const readChanges = async ({ uri, query }: ResourceReadInput): Promise<ReadResourceResult> => {
    const since = query["since"]
    const value = await graph.changes(
      typeof since === "string" ? new Date(since) : undefined,
      changesOptions(query),
    )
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
    uriTemplate: `${CHANGES_RESOURCE_URI}{?since,until,entity,entityType,relation,node,limit,offset}`,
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
    description:
      "The memory's own health: stale facts, conflicts, expiry, purges, blobs and mesh health",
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
