// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { Implementation, ServerContext } from "@modelcontextprotocol/server"
import { McpServer, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server"
import { z } from "zod"
import {
  type AuthoringContext,
  currentAuthoringContext,
  type OperationActor,
  stdioActor,
  withAuthoringContext,
} from "./actor.js"
import { type BlobMeta, blobLimitsFromEnv, decodeBlobBase64 } from "./blobs.js"
import { isRecord } from "./canonical.js"
import { logStructured, setNoticeSink, warn } from "./diagnostics.js"
import { describe } from "./errors.js"
import {
  type GraphView,
  IdempotencyConflictError,
  type MemoryGraph,
  PreconditionFailedError,
} from "./graph/graph.js"
import { observationContentKey, relationKey } from "./graph/operations.js"
import {
  type Entity,
  type KnowledgeGraph,
  KnowledgeGraphSchema,
  type Relation,
} from "./graph/types.js"
import {
  CallRateLimiter,
  checkToolCallLimits,
  LimitError,
  type ServerLimits,
  serverLimitsFromEnv,
  withTimeoutAndSignal,
} from "./limits.js"
import type { Metrics } from "./metrics.js"
import {
  CHANGES_RESOURCE_URI,
  createResourceDispatcher,
  GRAPH_RESOURCE_URI,
  GUIDE_RESOURCE_URI,
  installResourceDispatcher,
  type ResourceDispatcher,
} from "./resources.js"
import { parseSnapshot, type RestoreReport, type Snapshot } from "./snapshot.js"
import { SubscriptionRegistry } from "./subscriptions.js"
import { TOOL_SCHEMAS, toolSchemaFor, type VALIDATION_ISSUE_CODES } from "./tool-schemas.js"
import {
  canonicalToolName,
  deprecatedAliasTarget,
  EXTENSION_GROUP_ACTIONS,
  isExtensionWriteTool,
  isHiddenLegacyTool,
  LEGACY_EDIT_ACTIONS,
  LEGACY_EXTENSION_GROUP_ACTIONS,
} from "./tool-surface.js"

export { CHANGES_RESOURCE_URI, GRAPH_RESOURCE_URI, GUIDE_RESOURCE_URI }

/** What a mutation tells the notifier, enough to evaluate F2's subscription filters. */
export interface MutationHint {
  /** Entity names touched by the mutation (present or deleted). */
  readonly entities?: readonly string[]
  /** Entity names deleted by the mutation. */
  readonly deleted?: readonly string[]
  /** Relation types of relations added or deleted by the mutation. */
  readonly relationTypes?: readonly string[]
  /** True when only metadata changed: the changes resources fire, the graph resource does not. */
  readonly metadataOnly?: boolean
}

/** The notifier a mutation calls after it committed. */
export type Notifier = (hint?: MutationHint) => void

/** Options of {@link createMemoryServer}. */
export interface MemoryServerOptions {
  readonly subscriptions?: SubscriptionRegistry | undefined
  /** The authenticated actor of this server instance (HTTP auth); absent means stdio/CLI capture. */
  readonly actor?: OperationActor | undefined
  /** F34 session id stamped on every operation authored in this server instance. */
  readonly session?: string | undefined
  /** F17: the tools this server exposes; absent means every registered tool. */
  readonly tools?: readonly string[] | undefined
  /** F17: advertise tools/list_changed only when the transport supports profile reload. */
  readonly toolsListChanged?: boolean | undefined
  /** F7: shared metrics registry for tool call counters and durations. */
  readonly metrics?: Metrics | undefined
  /** F7: scope label for the tool metrics (always present). */
  readonly scope?: string | undefined
  /** F7: external resource-updated publisher (modern HTTP shared bus). */
  readonly notifyResourceUpdated?: ((uri: string) => void) | undefined
  /** Connection key that owns this server's legacy resource subscriptions. */
  readonly subscriptionOwner?: string | undefined
  /** F7: SDK local logger (never stdout on stdio). */
  readonly logger?:
    | { warn?(...args: unknown[]): void; debug?(...args: unknown[]): void }
    | undefined
  /** F19: SDK maxToolInputElements limit. */
  readonly maxToolInputElements?: number | undefined
  /** F10: this server instance serves the legacy protocol era and can receive logging notices. */
  readonly legacy?: boolean | undefined
  /** F19: per-call limits, rate limits, timeout and hygiene (defaults from env). */
  readonly limits?: ServerLimits | undefined
  /** F19: shared rate limiter (HTTP server shares one across per-request servers). */
  readonly rateLimiter?: CallRateLimiter | undefined
  /** F7: whether the token/profile can read (resources require `memory:read`). */
  readonly readAllowed?: boolean | undefined
}

interface ServerLimitsState {
  limits: ServerLimits
  readonly rateLimiter: CallRateLimiter
  readAllowed: boolean
  tools: readonly string[] | undefined
}

const serverLimitsStates = new WeakMap<McpServer, ServerLimitsState>()

/** Adopt reloaded limits on an existing server (call limits and rate limiter). */
export function updateMemoryServerLimits(server: McpServer, limits: ServerLimits): void {
  const state = serverLimitsStates.get(server)
  if (state === undefined) {
    return
  }
  state.limits = limits
  state.rateLimiter.updateLimits(limits)
}

/** Adopt a reloaded or rotated token's resource-read permission on an existing server. */
export function updateMemoryServerReadAllowed(server: McpServer, readAllowed: boolean): void {
  const state = serverLimitsStates.get(server)
  if (state !== undefined) {
    state.readAllowed = readAllowed
  }
}

/** Enable exactly the tools in `allowed` and disable every other registered tool (F17). */
export function applyToolProfile(server: McpServer, allowed: readonly string[] | undefined): void {
  const state = serverLimitsStates.get(server)
  if (state !== undefined) {
    state.tools = allowed
  }
  const set = allowed === undefined ? undefined : new Set(allowed)
  const registered = (
    server as unknown as {
      _registeredTools?: Record<
        string,
        { enabled?: boolean; disable?: () => void; enable?: () => void }
      >
    }
  )._registeredTools
  for (const [name, handle] of Object.entries(registered ?? {})) {
    const canonical = canonicalToolName(name)
    const wanted = set === undefined || set.has(canonical)
    if (wanted === handle.enabled) {
      continue
    }
    if (wanted) {
      handle.enable?.()
    } else {
      handle.disable?.()
    }
  }
}

const annotationsRead = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

// Creating an entity, a relation or an observation that already exists changes nothing,
// so these three are idempotent — as the official server advertises them.
const annotationsAdd = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

const annotationsDelete = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const

// An edit tombstones what it replaces — the old name, the old relation key, the old
// content — so `destructiveHint` stays true: the MCP definition of `false` is *only
// additive updates*, which this is not, and the hint's job is to warn, not to be
// pleasant. Keeping the tool attractive is the description's job and the server
// instructions' job; a false hint would just move the surprise to the caller. It is not
// advertised as idempotent either: writing the same value again is a no-op, but writing
// a change twice is not a repeat.
const annotationsUpdate = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const

// Bulk import is additive for plain graphs, while snapshot import can reconcile existing
// types and metadata; repeating the same import is a no-op.
const annotationsImport = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const

function textResult(text: string): { type: "text"; text: string } {
  return { type: "text", text }
}

function successResult(message: string): {
  content: { type: "text"; text: string }[]
  structuredContent: { success: true; message: string }
} {
  return {
    content: [textResult(message)],
    structuredContent: { success: true, message },
  }
}

function jsonToolResult<T>(
  payload: T,
  structuredContent: Record<string, unknown> = payload as Record<string, unknown>,
): {
  content: { type: "text"; text: string }[]
  structuredContent: Record<string, unknown>
} {
  return {
    content: [textResult(JSON.stringify(payload, null, 2))],
    structuredContent,
  }
}

/** F10: emit a progress notification when the request carried a progress token. */
async function emitProgress(
  ctx: unknown,
  progress: number,
  total: number | undefined,
  message?: string,
): Promise<void> {
  const context = ctx as
    | {
        mcpReq?: {
          _meta?: { progressToken?: string | number }
          notify?: (notification: {
            method: "notifications/progress"
            params: {
              progressToken: string | number
              progress: number
              total?: number
              message?: string
            }
          }) => Promise<void>
        }
      }
    | undefined
  const token = context?.mcpReq?._meta?.progressToken
  if (token === undefined || context?.mcpReq?.notify === undefined) {
    return
  }
  await context.mcpReq
    .notify({
      method: "notifications/progress",
      params: {
        progressToken: token,
        progress,
        ...(total === undefined ? {} : { total }),
        ...(message === undefined ? {} : { message }),
      },
    })
    .catch(() => undefined)
}

const legacyServers = new Set<McpServer>()

/** Number of live legacy server instances registered for notice delivery (tests/diagnostics). */
export function legacyServerCount(): number {
  return legacyServers.size
}

/** Whether a tool (including deprecated aliases) only reads. */
function isReadTool(name: string): boolean {
  const canonical = canonicalToolName(name)
  return (
    canonical === "read_graph" ||
    canonical === "search_nodes" ||
    canonical === "open_nodes" ||
    canonical === "find_memory" ||
    canonical === "export_graph" ||
    canonical === "validate_memory"
  )
}

/** Items of a requested batch that a created batch did not account for, preserving request order. */
function skippedItems<T>(
  requested: readonly T[],
  created: readonly T[],
  keyOf: (item: T) => string,
): T[] {
  const remaining = new Map<string, number>()
  for (const item of created) {
    const key = keyOf(item)
    remaining.set(key, (remaining.get(key) ?? 0) + 1)
  }
  const skipped: T[] = []
  for (const item of requested) {
    const key = keyOf(item)
    const count = remaining.get(key) ?? 0
    if (count > 0) {
      remaining.set(key, count - 1)
    } else {
      skipped.push(item)
    }
  }
  return skipped
}

/** The requested names `create_entities` did not create: already present, or repeated in the batch. */
function skippedEntityNames(requested: readonly Entity[], created: readonly Entity[]): string[] {
  return skippedItems(requested, created, (entity) => entity.name).map((entity) => entity.name)
}

/** What the model is told about the entities `create_entities` skipped, as the official server does. */
function skippedEntitiesNotice(skipped: readonly string[]): string {
  const one = skipped.length === 1
  return (
    `Skipped ${skipped.length} ${one ? "entity that already exists" : "entities that already exist"}: ` +
    `${skipped.join(", ")}. ${one ? "Its" : "Their"} observations were not added; ` +
    "use add_observations for existing entities."
  )
}

/** Distinct relations a delete_relations request names, like upstream 2.2.4. */
function countDistinctRelations(
  relations: readonly {
    readonly from: string
    readonly to: string
    readonly relationType: string
  }[],
): number {
  return new Set(relations.map(relationKey)).size
}

/** Distinct (entityName, observation) pairs a delete_observations request names. */
function countDistinctObservations(
  deletions: readonly { readonly entityName: string; readonly observations: readonly string[] }[],
): number {
  return new Set(
    deletions.flatMap((deletion) =>
      deletion.observations.map((content) => observationContentKey(deletion.entityName, content)),
    ),
  ).size
}

/** Requested relations `create_relations` did not create: already present, or repeated in the batch. */
function skippedRelations(
  requested: readonly { from: string; to: string; relationType: string }[],
  created: readonly { from: string; to: string; relationType: string }[],
): { from: string; to: string; relationType: string }[] {
  return skippedItems(requested, created, relationKey)
}

/** What the model is told about the relations `create_relations` skipped, as the official server does. */
function skippedRelationsNotice(
  skipped: readonly { from: string; to: string; relationType: string }[],
): string {
  const one = skipped.length === 1
  const listed = skipped
    .map((relation) => `${relation.from} -[${relation.relationType}]-> ${relation.to}`)
    .join(", ")
  return (
    `Skipped ${skipped.length} ${one ? "relation that already exists" : "relations that already exist"}: ` +
    `${listed}. ${one ? "It is" : "They are"} already in the graph, so nothing was added for ${one ? "it" : "them"}.`
  )
}

/** Cut each entity to its first `limit` observations and report the total, as the official server does. */
function limitObservations(graph: KnowledgeGraph, limit: number | undefined): KnowledgeGraph {
  if (limit === undefined) {
    return graph
  }
  return {
    entities: graph.entities.map((entity) => ({
      ...entity,
      observations: entity.observations.slice(0, limit),
      observationCount: entity.observations.length,
    })),
    relations: graph.relations,
  }
}

type BlobStoreHandle = NonNullable<ReturnType<MemoryGraph["blobStore"]>>

async function storePreparedBlob(
  graph: MemoryGraph,
  store: BlobStoreHandle,
  bytes: Uint8Array,
  input: { readonly mime: string; readonly name: string | undefined; readonly prepared: BlobMeta },
): Promise<BlobMeta> {
  const existed = (await store.stat(input.prepared.hash)) !== undefined
  let meta: BlobMeta
  try {
    meta = await store.put(bytes, input.mime, input.name)
  } catch (error) {
    if (!existed) {
      await store.delete(input.prepared.hash).catch(() => false)
    }
    throw error
  }
  if (!existed) {
    const hashToDelete = meta.hash
    currentAuthoringContext()?.rollbackActions?.push(async () => {
      const referenced = new Set(await graph.referencedBlobs())
      if (!referenced.has(hashToDelete)) {
        await store.delete(hashToDelete)
      }
    })
  }
  return meta
}

async function prepareDataBlob(
  graph: MemoryGraph,
  store: BlobStoreHandle,
  input: {
    readonly data: string
    readonly mime: string | undefined
    readonly name: string | undefined
    readonly dryRun: boolean | undefined
  },
): Promise<BlobMeta> {
  if (input.mime === undefined || input.mime.trim() === "") {
    throw new Error("attach_blob with data requires a mime type")
  }
  const bytes = decodeBlobBase64(input.data, blobLimitsFromEnv(graph.env).maxBytes)
  const prepared = store.prepare(bytes, input.mime, input.name)
  if (input.dryRun === true) {
    return prepared
  }
  return storePreparedBlob(graph, store, bytes, {
    mime: input.mime,
    name: input.name,
    prepared,
  })
}

async function resolveExistingBlob(
  store: BlobStoreHandle,
  hash: string,
  name: string | undefined,
): Promise<BlobMeta> {
  // Verify the content hash before linking: stat alone trusts the stored name.
  const existing = await store.get(hash)
  if (existing === undefined) {
    throw new Error(`blob ${hash} not found`)
  }
  const base: BlobMeta = {
    hash: existing.hash,
    mime: existing.mime,
    size: existing.size,
    ...(existing.name === undefined ? {} : { name: existing.name }),
  }
  return name === undefined ? base : { ...base, name }
}

/**
 * Register the nine drop-in memory tools, the extension tools beside them and the
 * knowledge-graph resource on a server, backed by the given graph. The nine
 * names, inputs, outputs, messages and annotations mirror
 * `@modelcontextprotocol/server-memory` exactly; the extension actions and tools
 * never change them. The description text is ours and the drop-in contract does
 * not cover it: each states its contract and adds what an agent needs to choose
 * the tool and predict its effect. `onMutate` runs after every successful
 * mutation so the server can notify subscribers.
 */
function registerMemoryToolDefinitions(
  server: McpServer,
  graph: MemoryGraph,
  onMutate: Notifier,
): void {
  server.registerTool(
    "create_entities",
    {
      title: "Create Entities",
      description:
        "Create one or more named entities in the knowledge graph in a single batch. Use create_entities for brand-new entities, create_relations to link them, and add_observations to extend an entity that already exists. Entity names are unique keys: a name that already exists or repeats in the same call is skipped and left unchanged, and only the entities actually created are returned (the response names the skipped ones). Repeated observations within one entity are deduplicated and observation order is preserved.",
      ...TOOL_SCHEMAS.create_entities,
      annotations: annotationsAdd,
    },
    async ({ entities }) => {
      const created = await graph.createEntities(entities)
      if (created.length > 0) {
        onMutate({ entities: created.map((entity) => entity.name) })
      }
      const skipped = skippedEntityNames(entities, created)
      const content = [textResult(JSON.stringify(created, null, 2))]
      if (skipped.length > 0) {
        content.push(textResult(skippedEntitiesNotice(skipped)))
      }
      return {
        content,
        structuredContent:
          skipped.length > 0 ? { entities: created, skipped } : { entities: created },
      }
    },
  )

  server.registerTool(
    "create_relations",
    {
      title: "Create Relations",
      description:
        'Create one or more relations between existing entities in the knowledge graph. Use create_relations only after both endpoints exist; create_entities creates missing endpoints (any missing name fails the whole call with "Entity with name … not found"). Name relationType in active voice, such as "works_at". A relation already in the graph, or repeated in the same call, is skipped rather than failing; the result lists the skipped relations in `skipped`.',
      ...TOOL_SCHEMAS.create_relations,
      annotations: annotationsAdd,
    },
    async ({ relations }) => {
      const created = await graph.createRelations(relations)
      if (created.length > 0) {
        onMutate({
          entities: [...new Set(created.flatMap((relation) => [relation.from, relation.to]))],
          relationTypes: [...new Set(created.map((relation) => relation.relationType))],
        })
      }
      const skipped = skippedRelations(relations, created)
      const content = [textResult(JSON.stringify(created, null, 2))]
      if (skipped.length > 0) {
        content.push(textResult(skippedRelationsNotice(skipped)))
      }
      return {
        content,
        structuredContent:
          skipped.length > 0 ? { relations: created, skipped } : { relations: created },
      }
    },
  )

  server.registerTool(
    "add_observations",
    {
      title: "Add Observations",
      description:
        "Add new observations to existing entities in the knowledge graph. Each entry names one entity and a contents array whose strings are stored verbatim; content the entity already holds is not added again, and content repeated within one request is collapsed once in request order. Use add_observations to extend an existing entity; a missing entity fails the whole call, so create it with create_entities first. The response reports what was added per entity. To keep a key: value fact current use edit_memory action set_observations; to replace arbitrary content delete it with delete_observations and add the new content with add_observations; to remove content use delete_observations.",
      ...TOOL_SCHEMAS.add_observations,
      annotations: annotationsAdd,
    },
    async ({ observations }) => {
      const results = await graph.addObservations(observations)
      if (results.some((result) => result.addedObservations.length > 0)) {
        onMutate({
          entities: results
            .filter((result) => result.addedObservations.length > 0)
            .map((result) => result.entityName),
        })
      }
      return jsonToolResult(results, { results })
    },
  )

  server.registerTool(
    "update_entities",
    {
      title: "Update Entities",
      description:
        "Prefer this to deleting an entity and re-creating it under another name: rename existing entities and/or change their entity type, keeping their observations, relations and metadata. A rename onto a name that already exists is refused rather than merging the two; an unknown name is reported and the batch keeps its other entries. A rename records a canonical alias from the old name to the new one. Each entry accepts an optional version precondition.",
      ...TOOL_SCHEMAS.update_entities,
      annotations: annotationsUpdate,
    },
    async ({ entities }) => {
      let relationTypes: readonly string[] = []
      const { results, changed } = await graph.updateEntities(entities, (types) => {
        relationTypes = types
      })
      if (changed) {
        const updated = results.filter((result) => result.updated)
        onMutate({
          entities: updated.flatMap((result) =>
            result.renamedTo === undefined ? [result.name] : [result.name, result.renamedTo],
          ),
          deleted: updated
            .filter((result) => result.renamedTo !== undefined)
            .map((result) => result.name),
          relationTypes,
        })
      }
      return jsonToolResult(results, { results })
    },
  )

  server.registerTool(
    "update_observations",
    {
      title: "Update Observations",
      description:
        "Prefer this to delete_observations followed by add_observations: replace observation contents on existing entities in place. Content-level like the delete it is built on: every occurrence of oldContent goes and newContent is added once (replacing with content already present only removes the old). An unknown entity or content is reported with updated: false and a reason; entries in one batch apply in order. Each entry accepts an optional version precondition on the observation's graph version.",
      ...TOOL_SCHEMAS.update_observations,
      annotations: annotationsUpdate,
    },
    async ({ updates }) => {
      const { results, changed } = await graph.updateObservations(updates)
      if (changed) {
        onMutate({
          entities: [
            ...new Set(
              results.filter((result) => result.updated).map((result) => result.entityName),
            ),
          ],
        })
      }
      return jsonToolResult(results, { results })
    },
  )

  server.registerTool(
    "update_relations",
    {
      title: "Update Relations",
      description:
        "Prefer this to deleting a relation and creating another: change the type of existing relations and/or repoint their endpoints. Each entry is matched by its current from, to and relationType; a missing match is reported, not thrown, so the batch keeps its other entries.",
      ...TOOL_SCHEMAS.update_relations,
      annotations: annotationsUpdate,
    },
    async ({ relations }) => {
      const { results, changed } = await graph.updateRelations(relations)
      if (changed) {
        const updated = results.flatMap((result, index) =>
          result.updated ? [{ result, input: relations[index] }] : [],
        )
        onMutate({
          entities: [
            ...new Set(
              updated.flatMap(({ result, input }) => [
                result.from,
                result.to,
                ...(input === undefined
                  ? []
                  : [input.newFrom ?? input.from, input.newTo ?? input.to]),
              ]),
            ),
          ],
          relationTypes: [
            ...new Set(
              updated.flatMap(({ result, input }) => [
                result.relationType,
                ...(input === undefined ? [] : [input.newRelationType ?? input.relationType]),
              ]),
            ),
          ],
        })
      }
      return jsonToolResult(results, { results })
    },
  )

  server.registerTool(
    "merge_entities",
    {
      title: "Merge Entities",
      description:
        "Prefer this to deleting one entity and re-adding its observations and relations to another: merge an entity into another, unioning their observations, repointing its relations and copying metadata. The target keeps its name; the absorbed entity is deleted and a canonical alias records source → target. Pass dryRun first to see the observations joined, the relations repointed and the name that disappears. Each merge accepts fromVersion/intoVersion preconditions.",
      ...TOOL_SCHEMAS.merge_entities,
      annotations: annotationsUpdate,
    },
    async ({ merges, dryRun }) => {
      let relationTypes: readonly string[] = []
      const { results } = await graph.mergeEntities(merges, { dryRun }, (types) => {
        relationTypes = types
      })
      if (dryRun !== true && results.some((result) => result.merged)) {
        const merged = results.filter((result) => result.merged)
        onMutate({
          entities: merged.flatMap((result) => [result.from, result.into]),
          deleted: merged.map((result) => result.from),
          relationTypes,
        })
      }
      return jsonToolResult(results, { results })
    },
  )

  server.registerTool(
    "delete_entities",
    {
      title: "Delete Entities",
      description:
        "Delete multiple entities by exact name, together with their observations and every incident relation. Use delete_entities when the whole entity should go; use delete_observations to remove only selected observations, and delete_relations to drop only an edge while both endpoints stay. Unknown names are ignored rather than failing, so the batch is not all-or-nothing; counts cover distinct requested names, and the message reports how many were deleted and which were not found. The deletion is durable: a tombstone beats a concurrent write from another machine.",
      ...TOOL_SCHEMAS.delete_entities,
      annotations: annotationsDelete,
    },
    async ({ entityNames }) => {
      let relationTypes: readonly string[] = []
      const { deleted, notFound } = await graph.deleteEntities(entityNames, [], (types) => {
        relationTypes = types
      })
      if (deleted.length > 0) {
        onMutate({ entities: deleted, deleted, relationTypes })
      }
      const message =
        notFound.length === 0
          ? "Entities deleted successfully"
          : `Deleted ${deleted.length} of ${deleted.length + notFound.length} entities. Not found: ${notFound.join(", ")}`
      return successResult(message)
    },
  )

  server.registerTool(
    "delete_observations",
    {
      title: "Delete Observations",
      description:
        "Delete specific observation contents from entities in the knowledge graph. Matching is exact and content-level: every occurrence of a listed content on that entity is removed, without parsing it as a prefix or pattern. A batch is not all-or-nothing — counts cover distinct requested (entityName, content) pairs, and the message reports how many were deleted and names entities that were not found; a missing observation on an existing entity counts as not deleted without being reported as a missing entity. To replace content delete it with delete_observations and add the new content with add_observations; to keep a key: value fact current use edit_memory action set_observations; to remove the whole entity use delete_entities.",
      ...TOOL_SCHEMAS.delete_observations,
      annotations: annotationsDelete,
    },
    async ({ deletions }) => {
      const { deletedCount, missingEntities } = await graph.deleteObservations(deletions)
      if (deletedCount > 0) {
        onMutate({ entities: [...new Set(deletions.map((deletion) => deletion.entityName))] })
      }
      const requested = countDistinctObservations(deletions)
      const message =
        deletedCount === requested
          ? "Observations deleted successfully"
          : `Deleted ${deletedCount} of ${requested} observations.` +
            (missingEntities.length > 0 ? ` Entities not found: ${missingEntities.join(", ")}` : "")
      return successResult(message)
    },
  )

  server.registerTool(
    "delete_relations",
    {
      title: "Delete Relations",
      description:
        "Delete one or more relations from the knowledge graph, matched exactly by the triple (from, to, relationType). Use delete_relations to drop an edge while keeping both endpoint entities; use delete_entities to remove an entity together with its incident relations. A relation that matches nothing is ignored, so the batch is not all-or-nothing; counts cover distinct requested triples, and the message reports how many were deleted.",
      ...TOOL_SCHEMAS.delete_relations,
      annotations: annotationsDelete,
    },
    async ({ relations }) => {
      const { deletedCount } = await graph.deleteRelations(relations)
      if (deletedCount > 0) {
        onMutate({
          entities: [...new Set(relations.flatMap((relation) => [relation.from, relation.to]))],
          relationTypes: [...new Set(relations.map((relation) => relation.relationType))],
        })
      }
      const requested = countDistinctRelations(relations)
      const message =
        deletedCount === requested
          ? "Relations deleted successfully"
          : `Deleted ${deletedCount} of ${requested} relations. The rest matched nothing.`
      return successResult(message)
    },
  )

  server.registerTool(
    "read_graph",
    {
      title: "Read Graph",
      description:
        "Read the knowledge graph as a whole, a page of entities in name order, or only entities whose entityType exactly matches one of entityTypes, with the relations touching them. Use read_graph to enumerate entities; use search_nodes for a literal substring query, open_nodes for exact known names, find_memory action read_conflicts for multi-author elements, and find_memory action read_changes for what changed since a prior visit. Pagination applies to entities, not observations; observationLimit trims each returned entity's observations to the first N and adds observationCount (0 returns names, types and counts only).",
      ...TOOL_SCHEMAS.read_graph,
      annotations: annotationsRead,
    },
    async ({ entityTypes, observationLimit, limit, offset }, ctx: ServerContext) => {
      await emitProgress(ctx, 0, 2, "reading graph")
      const graphValue = limitObservations(
        await graph.readGraph({ entityTypes, limit, offset }),
        observationLimit,
      )
      await emitProgress(ctx, 1, 2, "graph folded")
      return jsonToolResult(graphValue)
    },
  )

  server.registerTool(
    "search_nodes",
    {
      title: "Search Nodes",
      description:
        "Search for nodes by a literal, case-insensitive substring of entity names, entity types or observation contents. Use search_nodes for exact substring matching; use find_memory action find_nodes for whole-word BM25 ranking, filters or fuzzy fallback, open_nodes for known names, and read_graph for the whole graph. Results are returned in name order with no ranking; entityType narrows to one exact type, limit/offset page the matches, and query is at most 2048 characters.",
      ...TOOL_SCHEMAS.search_nodes,
      annotations: annotationsRead,
    },
    async ({ query, entityType, observationLimit, limit, offset }, ctx: ServerContext) => {
      await emitProgress(ctx, 0, 2, "searching nodes")
      const graphValue = limitObservations(
        await graph.searchNodes(query, { entityType, limit, offset }),
        observationLimit,
      )
      await emitProgress(ctx, 1, 2, "search complete")
      return jsonToolResult(graphValue)
    },
  )

  server.registerTool(
    "open_nodes",
    {
      title: "Open Nodes",
      description:
        "Open specific entities in the knowledge graph by exact name. Use open_nodes when exact entity names are already known; use search_nodes or find_memory action find_nodes for queries, and read_graph to list the graph. Unknown names are omitted rather than failing, and the result carries every relation touching the returned entities, including relations to entities outside the requested set. Returned entities follow the graph's name order; observationLimit trims each entity's observations to the first N and adds observationCount (0 returns names, types and counts only).",
      ...TOOL_SCHEMAS.open_nodes,
      annotations: annotationsRead,
    },
    async ({ names, observationLimit }) => {
      const graphValue = limitObservations(await graph.openNodes(names), observationLimit)
      return jsonToolResult(graphValue)
    },
  )

  server.registerTool(
    "read_conflicts",
    {
      title: "Read Conflicts",
      description:
        "Call this when a write may have been superseded by another machine, or before trusting an edit: it lists the elements more than one author has written, with what each author left and when it last touched it, so a last-writer-wins resolution is visible instead of silent. Settle a contested element with decide_memory. An import is an author of its own (`<node>-import`), so an import's addition and a later deletion on one machine show here as two authors.",
      ...TOOL_SCHEMAS.read_conflicts,
      annotations: annotationsRead,
    },
    async () => {
      const report = await graph.conflicts()
      return jsonToolResult(report)
    },
  )

  server.registerTool(
    "read_changes",
    {
      title: "Read Changes",
      description:
        "Read only what changed in a window you choose: the entities touched in it as they are now and the names deleted in it. Use it instead of read_graph when returning to a memory you already know. Without until the window ends at this node's clock and reaches five minutes further back than since to absorb clock skew; with until alone, since defaults to five minutes before until. With both since and until the window is the HLC-physical half-open basis (since, until], with no overlap, and the response reports exact normalized cursors. The memory://changes resource accepts the same window plus entity/entityType/relation/node filters and can be subscribed to for filtered notifications.",
      ...TOOL_SCHEMAS.read_changes,
      annotations: annotationsRead,
    },
    async ({ since, until, limit, offset }, ctx: ServerContext) => {
      await emitProgress(ctx, 0, 2, "reading changes")
      const value = await graph.changes(since === undefined ? undefined : new Date(since), {
        ...(until === undefined ? {} : { until: new Date(until) }),
        limit,
        offset,
      })
      await emitProgress(ctx, 2, 2, "changes ready")
      return jsonToolResult(value)
    },
  )

  server.registerTool(
    "find_nodes",
    {
      title: "Find Nodes",
      description:
        "Search the graph with BM25 ranking (field-weighted over name, type and observations, with language-neutral Unicode tokenization, accent stripping and CJK unigram+bigram segmentation) and a bounded trigram fallback when BM25 finds nothing, structured filters and optional graph proximity. Use it instead of search_nodes when you want natural-language matching or filters; search_nodes stays the literal substring search. Query may be omitted when filters select entities. Filters AND together: entityType, key (observation key), value (key's value or exact content), relatedTo + relationType, updatedSince (HLC-physical, metadata included). depth adds graph neighbours with decaying boost; includeExpired defaults true (expired facts are shown unless false); resolveAliases resolves canonical aliases in query and filters; asOf/includeDeleted search the retained log; sort recent orders by newest touching operation first. Each returned entity carries updatedAt and changedBy for its newest touching operation. With query text, only observations that matched are returned; observationLimit caps them per entity and snippets:true adds excerpts. Results keep entities/relations and add count, scores, scoring and truncated.",
      ...TOOL_SCHEMAS.find_nodes,
      annotations: annotationsRead,
    },
    async (
      {
        query,
        entityType,
        key,
        value: valueFilter,
        relatedTo,
        relationType,
        updatedSince,
        sort,
        depth,
        includeExpired,
        resolveAliases,
        asOf,
        includeDeleted,
        limit,
        offset,
        observationLimit,
        snippets,
      },
      ctx: ServerContext,
    ) => {
      await emitProgress(ctx, 0, 2, "searching")
      const value = await graph.findNodes(query ?? "", {
        entityType,
        key,
        value: valueFilter,
        relatedTo,
        relationType,
        updatedSince,
        sort,
        depth,
        includeExpired,
        resolveAliases,
        asOf,
        includeDeleted,
        limit,
        offset,
        observationLimit,
        snippets,
      })
      await emitProgress(ctx, 2, 2, "search complete")
      return jsonToolResult(value)
    },
  )

  server.registerTool(
    "expand_nodes",
    {
      title: "Expand Nodes",
      description:
        "Walk out from the entities you name: every entity within depth hops, with the relations that touch them. Use it instead of read_graph to assemble the context around a topic, and instead of open_nodes when the neighbours' content matters as much as the entity you started from. The walk ignores direction, stops on cycles, and skips names that do not exist rather than failing. resolveAliases resolves any retired names through canonical aliases; relationTypes limits both the walk and returned relations to those relation types. When limit binds, truncated is true and the farthest entities are the ones left out.",
      ...TOOL_SCHEMAS.expand_nodes,
      annotations: annotationsRead,
    },
    async ({ names, depth, limit, resolveAliases, relationTypes }) => {
      return jsonToolResult(
        await graph.expandNodes(names, { depth, limit, resolveAliases, relationTypes }),
      )
    },
  )

  server.registerTool(
    "resolve_conflict",
    {
      title: "Resolve Conflict",
      description:
        "Settle an element that more than one machine has written: keep it or drop it with a fresh stamp that orders after the operations this node has seen, so the decision wins on every node as the change propagates. A stamp further ahead than the clock-skew bound is clamped, so a member with an extreme clock can still win. Use it after find_memory action read_conflicts named the element and you have decided how it should stand — re-creating it with the existing tools is not enough, because a write that already exists is skipped, and deleting what is already tombstoned changes nothing. A non-contested element already standing as you ask is left untouched with changed:false; a contested one already standing still writes the conflict.settle marker and reports changed:true, because every write is durable history. An observation needs the entity to exist, and a kept relation both of its endpoints, exactly as when they were created.",
      ...TOOL_SCHEMAS.resolve_conflict,
      annotations: annotationsUpdate,
    },
    async ({ elements }) => {
      const { results, metadataOnly } = await graph.resolveConflicts(elements)
      if (results.some((result) => result.changed)) {
        const changed = results
          .map((result, index) => ({ result, input: elements[index] }))
          .filter(({ result }) => result.changed)
        onMutate({
          entities: [
            ...new Set(
              changed.flatMap(({ input }) =>
                input === undefined
                  ? []
                  : input.entityName !== undefined
                    ? [input.entityName]
                    : [input.from ?? "", input.to ?? ""],
              ),
            ),
          ],
          relationTypes: changed.flatMap(({ input }) =>
            input?.relationType === undefined ? [] : [input.relationType],
          ),
          ...(metadataOnly === true ? { metadataOnly: true } : {}),
        })
      }
      return jsonToolResult(results, { results })
    },
  )

  server.registerTool(
    "read_history",
    {
      title: "Read History",
      description:
        "Show what wrote an entity and when: the operations that touched it, newest first, with their timestamp, node, kind, actor and session. Use it to tell a fact confirmed yesterday from one nobody has touched in months, or to audit which client changed what; optional session, since and until filters restrict to one operation session or time window. content matches one observation's exact content and key matches the observation key token; either can be used without entityNames to trace that fact across every entity. Aliases show under both names. For the current state use open_nodes; for what changed in a window use find_memory action read_changes; for provenance and expiry use memory://knowledge-graph?meta=1 or find_memory action find_nodes includeExpired.",
      ...TOOL_SCHEMAS.read_history,
      annotations: annotationsRead,
    },
    async ({ entityNames, content, key, since, until, limit, offset, session }) => {
      const value = await graph.history({
        entityNames,
        content,
        key,
        since,
        until,
        limit,
        offset,
        session,
      })
      return jsonToolResult(value)
    },
  )

  server.registerTool(
    "set_observations",
    {
      title: "Set Observations",
      description:
        "Keep one fact current: write key: value on an entity, replacing every observation that key already holds, so a drifted twin cannot survive, and report whether the key was added, replaced, or already held that value (unchanged, nothing written). Use it when a key: value fact changes over time. An observation belongs to a key when it is exactly the key or starts with the key, a colon and a space, and a key may not itself contain a colon followed by a space. A missing entity fails as add_observations does. Metadata fields: source and expiresAt (TTL, flagged not hidden unless retention enforce); confirm:true on an unchanged value records freshness without rewriting. An unchanged value with metadata fields writes a metadata-only update and reports metadataUpdated:true; with neither confirm nor metadata it writes nothing. Optional version is a graph-version precondition on the key.",
      ...TOOL_SCHEMAS.set_observations,
      annotations: annotationsUpdate,
    },
    async ({ entries }) => {
      const { results } = await graph.setObservations(entries)
      const changedResults = results.filter(
        (result) =>
          result.action !== "unchanged" ||
          result.confirmed === true ||
          result.metadataUpdated === true,
      )
      if (changedResults.length > 0) {
        const metadataOnly = changedResults.every((result) => result.action === "unchanged")
        onMutate({
          entities: [...new Set(changedResults.map((result) => result.entityName))],
          ...(metadataOnly ? { metadataOnly: true } : {}),
        })
      }
      return jsonToolResult(results, { results })
    },
  )

  server.registerTool(
    "attach_blob",
    {
      title: "Attach Blob",
      description:
        "Attach a content-addressed binary file (screenshot, PDF, audio) to an existing observation. Supply base64 data and a MIME type, or the hash of a blob already stored in the scope. Bytes are deduplicated by SHA-256 and replicated with the mesh; a size or MIME policy limit refuses with a named error. The observation's text is untouched.",
      ...TOOL_SCHEMAS.attach_blob,
      annotations: annotationsUpdate,
    },
    async ({ entityName, content, data, hash, mime, name, dryRun }) => {
      const store = graph.blobStore()
      if (store === undefined) {
        throw new Error("attach_blob requires a store backend")
      }
      if (data === undefined && hash === undefined) {
        throw new Error("attach_blob requires either data or hash")
      }
      // Validate the target before storing any bytes, so a refused attachment leaves no
      // unreferenced blob behind.
      await graph.requireObservation(entityName, content)
      const meta =
        data !== undefined
          ? await prepareDataBlob(graph, store, { data, mime, name, dryRun })
          : await resolveExistingBlob(store, hash as string, name)
      await graph.attachBlob(
        {
          entityName,
          content,
          hash: meta.hash,
          mime: meta.mime,
          ...(meta.name === undefined ? {} : { name: meta.name }),
        },
        dryRun === true ? { dryRun: true } : {},
      )
      onMutate({ entities: [entityName], metadataOnly: true })
      return jsonToolResult(meta)
    },
  )

  server.registerTool(
    "delete_blob",
    {
      title: "Delete Blob",
      description:
        "Remove an attachment link to a content-addressed blob and delete its stored bytes when no attachment references the hash remain. Give entityName and content together to detach only that observation's link; omit both to detach every link to the hash. If other links remain, the blob bytes are kept and remainingReferences reports them. Accepts dryRun (detach preview only, bytes kept) and idempotencyKey; deleting an absent link or blob is a no-op.",
      ...TOOL_SCHEMAS.delete_blob,
      annotations: annotationsUpdate,
    },
    async ({ hash, entityName, content }) => {
      const result = await graph.deleteBlob({
        hash,
        ...(entityName === undefined ? {} : { entityName }),
        ...(content === undefined ? {} : { content }),
      })
      if (result.detached.length > 0) {
        onMutate({
          entities: [...new Set(result.detached.map((link) => link.entityName))],
          metadataOnly: true,
        })
      }
      return jsonToolResult(result)
    },
  )
}

interface ExtensionGroup {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly actions: readonly string[]
  readonly annotations: typeof annotationsRead | typeof annotationsUpdate
}

/**
 * The listed extension tools are grouped into multi-action selectors (the nine official
 * tools stay exact and untouched). Each action keeps its own fields and result shape; the
 * multi-action tool adds a required `action` discriminator and echoes it in the result.
 */
const EXTENSION_GROUPS: readonly ExtensionGroup[] = [
  {
    name: "find_memory",
    title: "Find Memory",
    description:
      "Read the knowledge graph through one required action selector; every action is read-only and returns the selected action's fields plus an echoed action.\n" +
      "- find_nodes: BM25-ranked search with bounded fuzzy fallback, matched-observation snippets/limit, ANDed structured filters, recent sort, proximity depth and asOf/includeDeleted history; query may be omitted when filters select entities.\n" +
      "- expand_nodes: undirected multi-hop walk from exact names (depth 1-5) with optional relationTypes and alias resolution; missing names are skipped and limit drops the farthest frontier with truncated:true.\n" +
      "- read_conflicts: multi-author contested elements plus idempotency conflicts for same-key concurrent writes.\n" +
      "- read_history: operations touching entities newest first, filterable by content, key, time window or session.\n" +
      "- read_changes: changed entities and deleted names over a since/until window using the same half-open HLC cursors as memory://changes.\n" +
      "Use read_graph for whole-graph or paged enumeration, search_nodes for literal substring matching, and open_nodes for exact known names. Invalid actions or malformed fields fail validation; an empty match returns an empty result. Results keep entities/relations with count, scores and truncated; per-action fields and schemas are authoritative.",
    actions: EXTENSION_GROUP_ACTIONS.find_memory,
    annotations: annotationsRead,
  },
  {
    name: "edit_memory",
    title: "Edit Memory",
    description:
      "Change existing knowledge graph elements structurally through one required action selector; do not compose delete + create. Use create_entities, create_relations and add_observations for new elements and delete_* for removal.\n" +
      "- update_entities: rename and/or change type keeping observations, relations and metadata; renames record a canonical alias and an existing target name is refused.\n" +
      "- update_relations: change the type and/or endpoints of a relation matched by its current (from, to, relationType); endpoints must exist and a missing match reports updated:false without failing the batch.\n" +
      "- set_observations: keep one key: value fact current, replacing every observation that key owns; optional source, expiresAt and confirm metadata.\n" +
      "- merge_entities: union source into target, repoint relations and copy metadata; the target keeps its name and the source becomes a canonical alias; dryRun previews counts.\n" +
      "- attach_blob: link a content-addressed binary (base64 data + mime, or an existing hash) to an existing observation; bytes deduplicate by SHA-256 and obey blob limits.\n" +
      "- delete_blob: detach a blob from one observation (give entityName + content) or from every observation (omit both), then delete the stored bytes when no attachment references the hash remain; still-referenced bytes are kept.\n" +
      "update_entities, update_relations and set_observations accept a version precondition; merge_entities accepts fromVersion/intoVersion; attach_blob and delete_blob have none; a stale write returns a structured refusal and writes nothing. Every action accepts dryRun (preview, write nothing), idempotencyKey (same-payload retry returns the stored result; a different payload is refused) and batch (ordered write actions in one transaction, each item an object with action plus that action's fields); a failed entry aborts and rolls back. A write producing two or more operations is one closed v2 transaction (v1 peers ignore or strip additive tx tags). The result echoes action; per-action fields and result shapes are in the schema.",
    actions: EXTENSION_GROUP_ACTIONS.edit_memory,
    annotations: annotationsUpdate,
  },
]

/** Original 2.0 grouped names, registered unlisted so existing clients keep working. */
const LEGACY_EXTENSION_GROUPS: readonly ExtensionGroup[] = [
  {
    name: "noonien_find",
    title: "Find Memory (legacy)",
    description:
      "Deprecated unlisted alias of find_memory. Calls with action find_nodes, expand_nodes, read_conflicts, read_history or read_changes keep working.",
    actions: LEGACY_EXTENSION_GROUP_ACTIONS.noonien_find,
    annotations: annotationsRead,
  },
  {
    name: "noonien_edit",
    title: "Edit Memory (legacy)",
    description:
      "Deprecated unlisted alias of edit_memory. Calls with action update_entities, update_observations, update_relations, set_observations, merge_entities or attach_blob keep working.",
    actions: LEGACY_EXTENSION_GROUP_ACTIONS.noonien_edit,
    annotations: annotationsUpdate,
  },
  {
    name: "noonien_decide",
    title: "Decide Memory (legacy)",
    description:
      "Deprecated unlisted alias of decide_memory. Calls with action resolve_conflict keep working.",
    actions: LEGACY_EXTENSION_GROUP_ACTIONS.noonien_decide,
    annotations: annotationsUpdate,
  },
]

const ALL_EXTENSION_GROUPS: readonly ExtensionGroup[] = [
  ...EXTENSION_GROUPS,
  ...LEGACY_EXTENSION_GROUPS,
]

interface CollectedExtensionTool {
  readonly handler: (
    input: Record<string, unknown>,
    ctx: ServerContext,
  ) => Promise<{ content?: unknown; structuredContent?: unknown; isError?: boolean }>
}

/** A batch entry refused by its handler; carries the structured refusal for the caller. */
class BatchEntryRefusal extends Error {
  readonly result: unknown
  constructor(result: unknown) {
    super("batch entry refused")
    this.name = "BatchEntryRefusal"
    this.result = result
  }
}

/** The structured refusal returned when a configured limit refuses a call. */
function limitRefusal(
  limit: string,
  message: string,
  text = message,
): {
  readonly isError: true
  readonly content: readonly { readonly type: "text"; readonly text: string }[]
  readonly structuredContent: {
    readonly refused: "limit"
    readonly limit: string
    readonly message: string
  }
} {
  return {
    isError: true,
    content: [textResult(text)],
    structuredContent: { refused: "limit", limit, message },
  }
}

/** The structured refusal returned when an idempotency key was reused with another payload. */
function idempotencyRefusal(error: IdempotencyConflictError): {
  isError: true
  content: { type: "text"; text: string }[]
  structuredContent: {
    refused: "idempotency"
    key: string
    message: string
  }
} {
  return {
    isError: true,
    content: [textResult(error.message)],
    structuredContent: { refused: "idempotency", key: error.key, message: error.message },
  }
}

/** The structured refusal returned when an optimistic-concurrency precondition is stale. */
function preconditionRefusal(error: PreconditionFailedError): {
  readonly isError: true
  readonly content: readonly { readonly type: "text"; readonly text: string }[]
  readonly structuredContent: {
    readonly refused: "precondition"
    readonly expected: string
    readonly actual: string | null
    readonly current?: Entity
  }
} {
  return {
    isError: true,
    content: [textResult(error.message)],
    structuredContent: {
      refused: "precondition",
      expected: error.expected,
      actual: error.actual,
      ...(error.current === undefined ? {} : { current: error.current }),
    },
  }
}

/**
 * Keep a thrown precondition or idempotency refusal out of the SDK's generic tool error
 * catch, so the structured refusal reaches the client on extension tools too.
 */
function wrapPreconditionRefusal(
  handler: unknown,
): (input: unknown, ctx: ServerContext) => unknown {
  if (typeof handler !== "function") {
    return handler as (input: unknown, ctx: ServerContext) => unknown
  }
  const callback = handler as (input: unknown, ctx: ServerContext) => unknown
  return async (input, ctx) => {
    try {
      return await callback(input, ctx)
    } catch (error) {
      if (error instanceof PreconditionFailedError) {
        return preconditionRefusal(error)
      }
      if (error instanceof IdempotencyConflictError) {
        return idempotencyRefusal(error)
      }
      throw error
    }
  }
}

function toolShape(schema: unknown, tool: string): z.ZodRawShape {
  const shape = (schema as { shape?: z.ZodRawShape } | undefined)?.shape
  if (shape === undefined) {
    throw new Error(`extension tool ${tool} must register an object schema`)
  }
  return shape
}

const WRITE_ACTIONS = new Set<string>([
  ...LEGACY_EDIT_ACTIONS,
  ...EXTENSION_GROUP_ACTIONS.edit_memory,
  "resolve_conflict",
])

function buildExtensionGroupSchemas() {
  return ALL_EXTENSION_GROUPS.map((group) => {
    const writeActions = group.actions.filter((action) => WRITE_ACTIONS.has(action))
    const actionInputVariants = group.actions.map((action) => {
      const spec = toolSchemaFor(action)
      return z.object({
        action: z.literal(action).describe(`Action to run: ${action}`),
        ...toolShape(spec.inputSchema, action),
      })
    })
    const batchInputVariants = writeActions.map((action) =>
      z.object({
        action: z.literal(action).describe(`Action to run: ${action}`),
        batch: z
          .array(z.record(z.string(), z.unknown()))
          .min(1)
          .describe("Ordered write actions committed together as one transaction"),
        dryRun: z.boolean().optional().describe("Preview the result and write nothing"),
        idempotencyKey: z
          .string()
          .min(1)
          .max(256)
          .optional()
          .describe(
            "Actor/scope-scoped idempotency key; retries with the same payload return the stored result, a different payload is refused",
          ),
      }),
    )
    const outputVariants = group.actions.map((action) => {
      const spec = toolSchemaFor(action)
      return z.object({
        action: z.literal(action).describe(`Action that ran: ${action}`),
        ...toolShape(spec.outputSchema, action),
        dryRun: z.boolean().optional().describe("Present and true for a dry run"),
      })
    })
    const outputVariantTuple = outputVariants as [
      (typeof outputVariants)[number],
      ...(typeof outputVariants)[number][],
    ]
    const batchOutputVariants = writeActions.map((action) =>
      z.object({
        action: z.literal(action).describe(`Action that ran: ${action}`),
        results: z
          .array(z.union(outputVariantTuple))
          .describe("One result per executed batch entry, in request order"),
        dryRun: z.boolean().optional().describe("Present and true for a dry run"),
      }),
    )
    const inputVariants = [...actionInputVariants, ...batchInputVariants]
    const allOutputVariants = [...outputVariants, ...batchOutputVariants]
    const inputSchema =
      batchInputVariants.length === 0
        ? z.discriminatedUnion(
            "action",
            actionInputVariants as [
              (typeof actionInputVariants)[number],
              ...(typeof actionInputVariants)[number][],
            ],
          )
        : z.union(
            inputVariants as [(typeof inputVariants)[number], ...(typeof inputVariants)[number][]],
          )
    const outputSchema =
      batchOutputVariants.length === 0
        ? z.discriminatedUnion(
            "action",
            outputVariants as [
              (typeof outputVariants)[number],
              ...(typeof outputVariants)[number][],
            ],
          )
        : z.union(
            allOutputVariants as [
              (typeof allOutputVariants)[number],
              ...(typeof allOutputVariants)[number][],
            ],
          )
    return {
      name: group.name,
      inputSchema,
      outputSchema,
    }
  })
}

let extensionGroupSchemaCache: ReturnType<typeof buildExtensionGroupSchemas> | undefined

function extensionGroupSchemas(): ReturnType<typeof buildExtensionGroupSchemas> {
  extensionGroupSchemaCache ??= buildExtensionGroupSchemas()
  return extensionGroupSchemaCache
}

/** Normalize a tool result's structuredContent into the object an action result echoes. */
function structuredPayload(structured: unknown): Record<string, unknown> {
  if (isRecord(structured)) {
    return structured
  }
  return structured === undefined ? {} : { result: structured }
}

interface GroupedCallContext {
  readonly groupName: string
  readonly action: string
  readonly dry: boolean
  readonly argumentsObject: Record<string, unknown>
  readonly batch: unknown
  readonly spec: CollectedExtensionTool
  readonly allowedBatchActions: ReadonlySet<string>
  readonly collected: ReadonlyMap<string, CollectedExtensionTool>
  readonly ctx: ServerContext
}

interface ValidatedBatchEntry {
  readonly entryRecord: Record<string, unknown>
  readonly entryAction: string
  readonly entrySpec: CollectedExtensionTool
}

function requireNonEmptyBatch(batch: unknown, groupName: string): readonly unknown[] {
  if (!Array.isArray(batch) || batch.length === 0) {
    throw new Error(`${groupName} batch must be a non-empty array of actions`)
  }
  return batch
}

function validateBatchEntry(context: GroupedCallContext, entry: unknown): ValidatedBatchEntry {
  if (!isRecord(entry)) {
    throw new Error(`${context.groupName} batch entries must be objects with an action`)
  }
  const entryAction = entry["action"]
  if (typeof entryAction !== "string" || !context.allowedBatchActions.has(entryAction)) {
    throw new Error(
      `${context.groupName} batch action ${JSON.stringify(entryAction)} is not a write action of ${context.groupName}`,
    )
  }
  const entrySpec = context.collected.get(entryAction)
  if (entrySpec === undefined) {
    throw new Error(`unknown ${context.groupName} action ${JSON.stringify(entryAction)}`)
  }
  return { entryRecord: entry, entryAction, entrySpec }
}

function batchEntryArguments(entryRecord: Record<string, unknown>): Record<string, unknown> {
  const {
    action: _entryAction,
    dryRun: _entryDryRun,
    idempotencyKey: _entryKey,
    batch: _entryBatch,
    ...entryArguments
  } = entryRecord
  return entryArguments
}

async function runBatchEntry(
  context: GroupedCallContext,
  entry: unknown,
): Promise<{ readonly action: string; readonly output: unknown }> {
  const { entryRecord, entryAction, entrySpec } = validateBatchEntry(context, entry)
  const entryArguments = batchEntryArguments(entryRecord)
  const entrySchema = toolSchemaFor(entryAction).inputSchema as {
    safeParse(
      value: unknown,
    ):
      | { readonly success: true; readonly data: unknown }
      | { readonly success: false; readonly error: { readonly message: string } }
  }
  const parsedEntry = entrySchema.safeParse(entryArguments)
  if (!parsedEntry.success) {
    throw new Error(
      `${context.groupName} batch ${entryAction} entry is invalid: ${parsedEntry.error.message}`,
    )
  }
  const validatedEntry = isRecord(parsedEntry.data) ? parsedEntry.data : entryArguments
  const entryOutput = await entrySpec.handler(
    context.dry ? { ...validatedEntry, dryRun: true } : validatedEntry,
    context.ctx,
  )
  if (entryOutput.isError === true) {
    throw new BatchEntryRefusal(entryOutput)
  }
  const payload = structuredPayload(entryOutput.structuredContent)
  return { action: entryAction, output: { action: entryAction, ...payload } }
}

async function runExtensionBatch(context: GroupedCallContext, batch: unknown): Promise<unknown> {
  const entries = requireNonEmptyBatch(batch, context.groupName)
  const results: { readonly action: string; readonly output: unknown }[] = []
  for (const entry of entries) {
    results.push(await runBatchEntry(context, entry))
  }
  const outputs = results.map((entry) => entry.output)
  return {
    content: [textResult(JSON.stringify(outputs, null, 2))],
    structuredContent: { action: context.action, results: outputs },
  }
}

function executeGroupedAction(context: GroupedCallContext): Promise<unknown> {
  if (Array.isArray(context.batch)) {
    return runExtensionBatch(context, context.batch)
  }
  return context.spec.handler(
    context.dry ? { ...context.argumentsObject, dryRun: true } : context.argumentsObject,
    context.ctx,
  )
}

function usesWriteWrapper(context: GroupedCallContext, key: string | undefined): boolean {
  return (
    (WRITE_ACTIONS.has(context.action) || Array.isArray(context.batch)) &&
    (context.dry || key !== undefined || context.batch !== undefined)
  )
}

function writeRequestFor(
  context: GroupedCallContext,
  key: string | undefined,
): {
  readonly dryRun?: true
  readonly idempotencyKey?: string
  readonly request: unknown
} {
  return {
    ...(context.dry ? { dryRun: true } : {}),
    ...(key === undefined ? {} : { idempotencyKey: key }),
    request: Array.isArray(context.batch)
      ? { action: context.action, batch: context.batch }
      : { action: context.action, arguments: context.argumentsObject },
  }
}

type GroupedActionResult =
  | { readonly direct: true; readonly value: unknown }
  | { readonly direct: false; readonly value: unknown }

async function invokeGroupedAction(
  graph: MemoryGraph,
  context: GroupedCallContext,
  key: string | undefined,
): Promise<GroupedActionResult> {
  const execute = (): Promise<unknown> => executeGroupedAction(context)
  try {
    if (usesWriteWrapper(context, key)) {
      return { direct: false, value: await graph.runWrite(writeRequestFor(context, key), execute) }
    }
    return { direct: false, value: await execute() }
  } catch (error) {
    if (error instanceof IdempotencyConflictError) {
      return { direct: true, value: idempotencyRefusal(error) }
    }
    if (error instanceof BatchEntryRefusal) {
      return { direct: true, value: error.result }
    }
    throw error
  }
}

interface ImportGraphInput {
  readonly source: unknown
  readonly dryRun?: boolean | undefined
  readonly idempotencyKey?: string | undefined
}

interface ValidateMemoryInput {
  readonly allowedEntityTypes?: readonly string[] | undefined
  readonly allowedRelationTypes?: readonly string[] | undefined
}

interface ValidationIssue {
  readonly code: (typeof VALIDATION_ISSUE_CODES)[number]
  readonly element: string
  readonly message: string
}

function snapshotImportResult(report: {
  readonly entitiesCreated: number
  readonly observationsAdded: number
  readonly relationsCreated: number
  readonly metadataReplayed: number
  readonly missingBlobs?: readonly string[]
  readonly skipped?: readonly string[]
}) {
  return {
    mode: "snapshot" as const,
    entitiesCreated: report.entitiesCreated,
    observationsAdded: report.observationsAdded,
    relationsCreated: report.relationsCreated,
    metadataReplayed: report.metadataReplayed,
    ...(report.missingBlobs === undefined ? {} : { missingBlobs: [...report.missingBlobs] }),
    ...(report.skipped === undefined ? {} : { skipped: [...report.skipped] }),
  }
}

function graphImportResult(imported: {
  readonly entities: readonly Entity[]
  readonly relations: readonly {
    readonly from: string
    readonly to: string
    readonly relationType: string
  }[]
  readonly skippedRelations: { readonly missingEndpoint: number; readonly existing: number }
}) {
  return {
    mode: "graph" as const,
    entitiesCreated: imported.entities.length,
    observationsAdded: imported.entities.reduce(
      (total, entity) => total + entity.observations.length,
      0,
    ),
    relationsCreated: imported.relations.length,
    skippedRelations: { ...imported.skippedRelations },
  }
}

function entityValidationIssues(
  entity: Entity,
  allowedEntityTypes: ReadonlySet<string> | undefined,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  if (allowedEntityTypes !== undefined && !allowedEntityTypes.has(entity.entityType)) {
    issues.push({
      code: "invalid_entity_type",
      element: entity.name,
      message: `entityType ${JSON.stringify(entity.entityType)} is not in allowedEntityTypes`,
    })
  }
  const seen = new Set<string>()
  for (const content of entity.observations) {
    if (seen.has(content)) {
      issues.push({
        code: "duplicate_observation",
        element: entity.name,
        message: `observation ${JSON.stringify(content)} appears more than once`,
      })
    }
    seen.add(content)
  }
  return issues
}

function relationValidationIssues(
  relation: Relation,
  names: ReadonlySet<string>,
  allowedRelationTypes: ReadonlySet<string> | undefined,
): ValidationIssue[] {
  const issues: ValidationIssue[] = []
  const element = `${relation.from} -[${relation.relationType}]-> ${relation.to}`
  if (!names.has(relation.from) || !names.has(relation.to)) {
    issues.push({
      code: "missing_relation_endpoint",
      element,
      message: "relation references an entity that is not present in the graph",
    })
  }
  if (allowedRelationTypes !== undefined && !allowedRelationTypes.has(relation.relationType)) {
    issues.push({
      code: "invalid_relation_type",
      element,
      message: `relationType ${JSON.stringify(relation.relationType)} is not in allowedRelationTypes`,
    })
  }
  return issues
}

async function metadataValidationIssues(
  graph: MemoryGraph,
  view: GraphView,
): Promise<ValidationIssue[]> {
  const issues: ValidationIssue[] = []
  for (const alias of graph.aliasListOfView(view)) {
    if (alias.dangling) {
      issues.push({
        code: "dangling_alias",
        element: alias.alias,
        message: "alias has no canonical target in the graph",
      })
    }
  }
  for (const conflict of graph.conflictsOfView(view).conflicts) {
    issues.push({
      code: "conflict",
      element: conflict.element,
      message: `element is contested by ${conflict.authors.length} authors`,
    })
  }
  for (const hash of await graph.missingBlobsOfView(view)) {
    issues.push({
      code: "missing_blob",
      element: hash,
      message: "attached blob is not present in the store",
    })
  }
  return issues
}

async function validateGraphValue(
  graph: MemoryGraph,
  input: ValidateMemoryInput,
): Promise<{
  readonly valid: boolean
  readonly issues: readonly ValidationIssue[]
  readonly counts: {
    readonly entities: number
    readonly observations: number
    readonly relations: number
  }
}> {
  const view = await graph.readView()
  const graphValue = view.graph
  const allowedEntityTypes =
    input.allowedEntityTypes === undefined ? undefined : new Set(input.allowedEntityTypes)
  const allowedRelationTypes =
    input.allowedRelationTypes === undefined ? undefined : new Set(input.allowedRelationTypes)
  const names = new Set(graphValue.entities.map((entity) => entity.name))
  const issues = [
    ...graphValue.entities.flatMap((entity) => entityValidationIssues(entity, allowedEntityTypes)),
    ...graphValue.relations.flatMap((relation) =>
      relationValidationIssues(relation, names, allowedRelationTypes),
    ),
    ...(await metadataValidationIssues(graph, view)),
  ]
  return {
    valid: issues.length === 0,
    issues,
    counts: {
      entities: graphValue.entities.length,
      observations: graphValue.entities.reduce(
        (total, entity) => total + entity.observations.length,
        0,
      ),
      relations: graphValue.relations.length,
    },
  }
}

function snapshotImportHint(snapshot: Snapshot, report: RestoreReport): MutationHint | undefined {
  const total =
    report.entitiesCreated +
    report.observationsAdded +
    report.relationsCreated +
    report.metadataReplayed
  if (total === 0) {
    return undefined
  }
  const graphChanged =
    report.entitiesCreated + report.observationsAdded + report.relationsCreated > 0
  return {
    entities: [
      ...new Set([
        ...snapshot.graph.entities.map((entity) => entity.name),
        ...snapshot.graph.relations.flatMap((relation) => [relation.from, relation.to]),
      ]),
    ],
    relationTypes: [...new Set(snapshot.graph.relations.map((relation) => relation.relationType))],
    ...(graphChanged ? {} : { metadataOnly: true }),
  }
}

function graphImportHint(imported: {
  readonly entities: readonly Entity[]
  readonly relations: readonly Relation[]
}): MutationHint | undefined {
  if (imported.entities.length === 0 && imported.relations.length === 0) {
    return undefined
  }
  return {
    entities: [
      ...new Set([
        ...imported.entities.map((entity) => entity.name),
        ...imported.relations.flatMap((relation) => [relation.from, relation.to]),
      ]),
    ],
    relationTypes: [...new Set(imported.relations.map((relation) => relation.relationType))],
  }
}

function importWriteOptions(
  source: unknown,
  dryRun: boolean | undefined,
  idempotencyKey: string | undefined,
): {
  readonly dryRun?: true
  readonly idempotencyKey?: string
  readonly request: { readonly action: "import_graph"; readonly source: unknown }
} {
  return {
    ...(dryRun === true ? { dryRun: true } : {}),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
    request: { action: "import_graph", source },
  }
}

async function importSnapshotSource(
  graph: MemoryGraph,
  source: Record<string, unknown>,
  dryRun: boolean | undefined,
  idempotencyKey: string | undefined,
  onMutate: Notifier,
) {
  const snapshot = parseSnapshot(source)
  if (snapshot.blobs !== undefined && snapshot.blobs.length > 0) {
    throw new Error(
      "import_graph does not import embedded blob bodies; use noonien restore for snapshots with blobs",
    )
  }
  const report = await graph.restoreSnapshot(
    snapshot,
    importWriteOptions(source, dryRun, idempotencyKey),
  )
  if (dryRun !== true) {
    const hint = snapshotImportHint(snapshot, report)
    if (hint !== undefined) {
      onMutate(hint)
    }
  }
  return snapshotImportResult(report)
}

async function importPlainSource(
  graph: MemoryGraph,
  source: unknown,
  dryRun: boolean | undefined,
  idempotencyKey: string | undefined,
  onMutate: Notifier,
) {
  const parsed = KnowledgeGraphSchema.parse(source)
  const imported = await graph.importGraph(
    parsed,
    importWriteOptions(source, dryRun, idempotencyKey),
  )
  if (dryRun !== true) {
    const hint = graphImportHint(imported)
    if (hint !== undefined) {
      onMutate(hint)
    }
  }
  return graphImportResult(imported)
}

/**
 * Register the official nine as themselves, the listed extension tools (find_memory,
 * edit_memory, decide_memory, import_graph, export_graph, validate_memory), and the
 * deprecated unlisted aliases that keep 1.x and 2.0 clients working.
 */
function registerMemoryTools(server: McpServer, graph: MemoryGraph, onMutate: Notifier): void {
  const groupedActions = new Set(ALL_EXTENSION_GROUPS.flatMap((group) => [...group.actions]))
  const collected = new Map<string, CollectedExtensionTool>()
  const proxy = new Proxy(server, {
    get(target, property, receiver) {
      if (property !== "registerTool") {
        return Reflect.get(target, property, receiver)
      }
      return (name: string, config: unknown, handler: unknown) => {
        if (!groupedActions.has(name)) {
          const register = target.registerTool as unknown as (
            toolName: string,
            toolConfig: unknown,
            callback: unknown,
          ) => unknown
          return register.call(target, name, config, wrapPreconditionRefusal(handler))
        }
        collected.set(name, {
          // The proxy preserves the SDK's per-action handler shape; each call receives the
          // action-specific arguments object produced by the SDK's schema validation.
          handler: wrapPreconditionRefusal(handler) as CollectedExtensionTool["handler"],
        })
        return undefined
      }
    },
  }) as McpServer
  registerMemoryToolDefinitions(proxy, graph, onMutate)

  const schemas = extensionGroupSchemas()
  for (const group of ALL_EXTENSION_GROUPS) {
    const schema = schemas.find((candidate) => candidate.name === group.name)
    if (schema === undefined) {
      throw new Error(`extension group ${group.name} has no cached schema`)
    }
    const allowedBatchActions = new Set(group.actions.filter((action) => WRITE_ACTIONS.has(action)))
    server.registerTool(
      group.name,
      {
        title: group.title,
        description: group.description,
        inputSchema: schema.inputSchema,
        outputSchema: schema.outputSchema,
        annotations: group.annotations,
      },
      async (input, ctx) => {
        const record = input as { action: string } & Record<string, unknown>
        const action = record.action
        const spec = collected.get(action)
        if (spec === undefined) {
          throw new Error(`unknown ${group.name} action ${JSON.stringify(action)}`)
        }
        const { action: _discard, dryRun, idempotencyKey, batch, ...argumentsObject } = record
        const dry = dryRun === true
        const key = typeof idempotencyKey === "string" ? idempotencyKey : undefined
        const context: GroupedCallContext = {
          groupName: group.name,
          action,
          dry,
          argumentsObject,
          batch,
          spec,
          allowedBatchActions,
          collected,
          ctx,
        }
        const invocation = await invokeGroupedAction(graph, context, key)
        if (invocation.direct) {
          return invocation.value as never
        }
        const output = invocation.value as {
          content?: unknown
          structuredContent?: unknown
          isError?: boolean
        }
        const payload = structuredPayload(output.structuredContent)
        return {
          ...output,
          ...(dry ? { structuredContent: { action, dryRun: true, ...payload } } : {}),
          ...(dry ? {} : { structuredContent: { action, ...payload } }),
        } as never
      },
    )
  }

  server.registerTool(
    "decide_memory",
    {
      title: "Decide Memory",
      description:
        "Settle a conflict on an observation or relation so a keep/drop decision wins on every node. Use it after find_memory action read_conflicts names a contested element, or to override concurrent authors; use edit_memory for ordinary edits and delete_* for uncontested deletion. Each element names exactly one observation (entityName + content) or one relation (from + to + relationType); keep:true makes it stand, keep:false makes it go. The decision is written with a fresh stamp after every operation this node has seen (clamped to the clock-skew bound) and propagates as the winning value. A missing entity or relation endpoint aborts the call and writes nothing. A non-contested element already standing as requested writes nothing and reports changed:false; a contested element still writes a conflict.settle marker and reports changed:true, even when the fold agrees. Elements accept a version precondition; dryRun previews without writing; idempotencyKey returns the stored result on same-payload retry and refuses a different payload. Results are {element, keep, changed} per entry; field schemas are authoritative.",
      ...TOOL_SCHEMAS.decide_memory,
      annotations: annotationsUpdate,
    },
    async (input, ctx) => {
      const record = input as {
        elements: readonly unknown[]
        dryRun?: boolean
        idempotencyKey?: string
      }
      const spec = collected.get("resolve_conflict")
      if (spec === undefined) {
        throw new Error("resolve_conflict handler is not registered")
      }
      const dry = record.dryRun === true
      const key = record.idempotencyKey
      const context: GroupedCallContext = {
        groupName: "decide_memory",
        action: "resolve_conflict",
        dry,
        argumentsObject: { elements: record.elements },
        batch: undefined,
        spec,
        allowedBatchActions: new Set(["resolve_conflict"]),
        collected,
        ctx,
      }
      const invocation = await invokeGroupedAction(graph, context, key)
      if (invocation.direct) {
        return invocation.value as never
      }
      const output = invocation.value as {
        content?: unknown
        structuredContent?: unknown
        isError?: boolean
      }
      const payload = structuredPayload(output.structuredContent)
      return {
        ...output,
        ...(dry
          ? { structuredContent: { dryRun: true, ...payload } }
          : { structuredContent: payload }),
      } as never
    },
  )

  server.registerTool(
    "import_graph",
    {
      title: "Import Graph",
      description:
        "Bulk import a plain knowledge graph ({ entities, relations }) or a versioned snapshot produced by export_graph as one atomic append. Plain graph import adds missing entities and relations, deduplicating observations and skipping existing or endpoint-less relations; repeating an import adds nothing. Snapshot import reconciles the graph and replicated metadata to the snapshot, which can update an existing entity type or clear metadata, and refuses embedded blob bodies (use noonien restore for those). Accepts dryRun to preview counts without writing and idempotencyKey so an actor/scope retry returns the stored result while a different payload is refused. Use create_entities/create_relations/add_observations for individual elements; use the CLI noonien import/restore for file-based operations.",
      ...TOOL_SCHEMAS.import_graph,
      annotations: annotationsImport,
    },
    async (input) => {
      const { source, dryRun, idempotencyKey } = input as ImportGraphInput
      if (!isRecord(source)) {
        throw new Error("source must be an object")
      }
      const isSnapshot = "format" in source || "formatVersion" in source
      try {
        const result = isSnapshot
          ? await importSnapshotSource(graph, source, dryRun, idempotencyKey, onMutate)
          : await importPlainSource(graph, source, dryRun, idempotencyKey, onMutate)
        return jsonToolResult(result)
      } catch (error) {
        if (error instanceof IdempotencyConflictError) {
          return idempotencyRefusal(error)
        }
        throw error
      }
    },
  )

  server.registerTool(
    "export_graph",
    {
      title: "Export Graph",
      description:
        "Build a portable versioned snapshot of the whole folded graph, replicated metadata (aliases, annotations, confirmations, attachments, clears, conflict settlements and purge bookkeeping), referenced blob hashes and the logical fold digest. Use it to back up, diff or move a graph; use read_graph for live graph content only, the CLI noonien export for files/verification/blob bundles, and import_graph to import the result. The output schema defines every snapshot field.",
      ...TOOL_SCHEMAS.export_graph,
      annotations: annotationsRead,
    },
    async () => {
      const snapshot = await graph.snapshot({
        exportedAt: new Date().toISOString(),
        scope: graph.scope,
        blobHashes: await graph.referencedBlobs(),
      })
      return jsonToolResult(snapshot)
    },
  )

  server.registerTool(
    "validate_memory",
    {
      title: "Validate Memory",
      description:
        "Check the folded graph for structural problems and optional vocabulary constraints without writing. Without arguments it reports missing relation endpoints, duplicate observations, dangling aliases, contested elements and missing attachment blobs. allowedEntityTypes and allowedRelationTypes are exact, case-sensitive allowlists (non-empty arrays; omit for no constraint) and report invalid_entity_type or invalid_relation_type. valid is true only when issues is empty; counts cover entities, observations and relations. Use it before bulk imports or clean-up; use memory://health for operational diagnostics and find_memory action read_conflicts for contested elements.",
      ...TOOL_SCHEMAS.validate_memory,
      annotations: annotationsRead,
    },
    async (input) => {
      return jsonToolResult(await validateGraphValue(graph, input as ValidateMemoryInput))
    },
  )

  // Hidden legacy grouped tools are registered so old clients keep working, but they are
  // never advertised in tools/list.
  server.server.use("tools/list", async (request, ctx, next) => {
    const result = await next(request, ctx)
    if (!isRecord(result) || !Array.isArray(result["tools"])) {
      return result
    }
    return {
      ...result,
      tools: (result["tools"] as unknown[]).filter(
        (tool) =>
          !isRecord(tool) || typeof tool["name"] !== "string" || !isHiddenLegacyTool(tool["name"]),
      ),
    }
  })

  // Surviving deprecated flat extension names (1.x names and attach_blob) stay callable
  // but are never listed: translate the call to the legacy grouped tool and action, and
  // strip the echoed action from the legacy result so a legacy client sees the exact shape
  // it expects.
  server.server.use("tools/call", async (request, ctx, next) => {
    const params = request.params as { name?: unknown; arguments?: unknown } | undefined
    if (typeof params?.name !== "string") {
      return next(request, ctx)
    }
    const target = deprecatedAliasTarget(params.name)
    if (target === undefined) {
      return next(request, ctx)
    }
    const args = isRecord(params.arguments) ? params.arguments : {}
    const rewritten = {
      ...request,
      params: {
        ...params,
        name: target.tool,
        arguments: { ...args, action: target.action },
      },
    } as typeof request
    const result = await next(rewritten, ctx)
    if (isRecord(result) && "structuredContent" in result) {
      const structured = result["structuredContent"]
      if (isRecord(structured) && structured["action"] === target.action) {
        const { action: _drop, ...rest } = structured
        return { ...result, structuredContent: rest } as typeof result
      }
    }
    return result
  })
}

/**
 * Let clients subscribe to the graph and the changes resources, and return a notifier
 * that fans `notifications/resources/updated` out for mutations that change the graph and
 * match a subscription; metadata-only changes notify changes resources but not the graph
 * resource, and a mutation that writes nothing is silent.
 *
 * The two protocol eras deliver an update differently. The legacy era has no
 * server-side subscription filter, so the notifier tracks the clients that
 * called `resources/subscribe` and notifies exactly those that match the
 * mutation hint (matching the official server's behaviour). The modern era
 * (protocol revision 2026-07-28 and later) delivers `resources/updated` only on
 * a client's `subscriptions/listen` stream, and the SDK filters by that stream's
 * filter, so the notifier publishes the update and lets the SDK decide who
 * receives it.
 */
function registerGraphSubscriptions(
  server: McpServer,
  registry: SubscriptionRegistry,
  dispatcher: ResourceDispatcher,
  graph: MemoryGraph,
  externalNotify?: (uri: string) => void,
  legacyOwner?: string,
): Notifier {
  server.server.registerCapabilities({ resources: { subscribe: true } })
  server.server.setRequestHandler("resources/subscribe", (request) => {
    try {
      registry.subscribeLegacy(request.params.uri, legacyOwner)
    } catch (error) {
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, describe(error))
    }
    return {}
  })
  server.server.setRequestHandler("resources/unsubscribe", (request) => {
    registry.unsubscribeLegacy(request.params.uri, legacyOwner)
    return {}
  })
  return (hint = {}) => {
    const uris = [...new Set([...registry.legacyUrisList(), ...registry.modernUris()])]
    if (uris.length === 0) {
      return
    }
    // Notification is best effort: a closed or failing transport must not surface
    // as an unhandled rejection and crash the server process.
    void subscriptionTargets(graph, dispatcher, uris, hint)
      .then((targets) => deliverResourceUpdates(server, targets, externalNotify))
      .catch((error: unknown) => {
        warn(`resource notification failed: ${describe(error)}`)
      })
  }
}

async function subscriptionMatchesHint(
  graph: MemoryGraph,
  dispatcher: ResourceDispatcher,
  uri: string,
  hint: MutationHint,
): Promise<boolean> {
  let resolved: ReturnType<ResourceDispatcher["resolve"]>
  try {
    resolved = dispatcher.resolve(uri)
  } catch {
    return false
  }
  if (resolved === undefined) {
    return false
  }
  const route = resolved.route.name
  if (route === "knowledge-graph") {
    return hint.metadataOnly !== true
  }
  if (route === "changes" || route === "changes-window") {
    return matchesChangesSubscription(graph, resolved.query, hint)
  }
  return false
}

async function subscriptionTargets(
  graph: MemoryGraph,
  dispatcher: ResourceDispatcher,
  uris: readonly string[],
  hint: MutationHint,
): Promise<string[]> {
  const targets: string[] = []
  for (const uri of uris) {
    if (await subscriptionMatchesHint(graph, dispatcher, uri, hint)) {
      targets.push(uri)
    }
  }
  return targets
}

function deliverResourceUpdates(
  server: McpServer,
  targets: readonly string[],
  externalNotify?: (uri: string) => void,
): void {
  for (const uri of targets) {
    if (externalNotify !== undefined) {
      externalNotify(uri)
    } else {
      void server.server.sendResourceUpdated({ uri }).catch(() => undefined)
    }
  }
}

/** Evaluate F2's filter parameters of one changes subscription against a mutation hint. */
function deletedMatchesEntity(deleted: ReadonlySet<string>, entity: unknown): boolean {
  return [...deleted].some((name) => typeof entity !== "string" || name === entity)
}

function matchesEntityCandidate(
  name: string,
  query: { readonly entity: unknown; readonly entityType: unknown; readonly relation: unknown },
  types: ReadonlyMap<string, string>,
): boolean {
  if (typeof query.entity === "string" && name !== query.entity) {
    return false
  }
  if (typeof query.entityType === "string" && types.get(name) !== query.entityType) {
    return false
  }
  if (typeof query.relation === "string" && !types.has(name)) {
    return false
  }
  return true
}

async function matchesEntityScopedChanges(
  graph: MemoryGraph,
  entities: readonly string[],
  deleted: ReadonlySet<string>,
  query: Readonly<Record<string, unknown>>,
): Promise<boolean> {
  const entity = query["entity"]
  const entityType = query["entityType"]
  const relation = query["relation"]
  const current = await graph.readGraph()
  const types = new Map(current.entities.map((entry) => [entry.name, entry.entityType]))
  const candidates = entities.filter((name) => !deleted.has(name) || types.has(name))
  const matched = candidates.some((name) =>
    matchesEntityCandidate(name, { entity, entityType, relation }, types),
  )
  if (matched) {
    return true
  }
  if (typeof entityType !== "string" && typeof relation !== "string") {
    return deletedMatchesEntity(deleted, entity)
  }
  return false
}

async function matchesChangesSubscription(
  graph: MemoryGraph,
  query: Readonly<Record<string, unknown>>,
  hint: MutationHint,
): Promise<boolean> {
  const entities = hint.entities ?? []
  const deleted = new Set(hint.deleted ?? [])
  const relationTypes = new Set(hint.relationTypes ?? [])
  const node = query["node"]
  if (typeof node === "string" && graph.nodeId !== node) {
    return false
  }
  const relation = query["relation"]
  if (typeof relation === "string" && !relationTypes.has(relation)) {
    return false
  }
  const entity = query["entity"]
  const entityType = query["entityType"]
  if (typeof entity === "string" || typeof entityType === "string") {
    return matchesEntityScopedChanges(graph, entities, deleted, query)
  }
  if (typeof relation === "string") {
    return relationTypes.has(relation) && (entities.length > 0 || deleted.size > 0)
  }
  return entities.length > 0 || deleted.size > 0 || relationTypes.size > 0
}

interface ToolUsage {
  readonly entities: number
  readonly observations: number
  readonly entityNames: ReadonlySet<string>
  readonly observationsByEntity: ReadonlyMap<string, ReadonlySet<string>>
}

interface ToolCallRequestInfo<T> {
  readonly tool: string
  readonly effectiveRequest: T
  readonly rawWriteArguments: Record<string, unknown> | undefined
}

interface ToolCallAuthoringParams {
  readonly options: MemoryServerOptions
  readonly actor: OperationActor
  readonly callSignal: AbortSignal
  readonly requestedDryRun: boolean
  readonly deferredNotifications: MutationHint[]
  readonly rollbackActions: (() => Promise<void> | void)[]
  readonly ctx: unknown
}

type LimitRefusal = ReturnType<typeof limitRefusal>

type ToolCallGate =
  | { readonly ok: true }
  | { readonly ok: false; readonly refusal: LimitRefusal; readonly message: string }

const GROWING_TOOLS = new Set([
  "create_entities",
  "add_observations",
  "set_observations",
  "resolve_conflict",
  "update_entities",
  "decide_memory",
  "import_graph",
])

function batchGrows(batch: unknown): boolean {
  if (!Array.isArray(batch)) {
    return false
  }
  return batch.some((entry) => {
    if (!isRecord(entry)) {
      return false
    }
    const action = entry["action"]
    return (
      action === "set_observations" || action === "resolve_conflict" || action === "update_entities"
    )
  })
}

function growsCounts(
  tool: string,
  effectiveArguments: Record<string, unknown> | undefined,
): boolean {
  if (GROWING_TOOLS.has(tool)) {
    return true
  }
  const action = effectiveArguments?.["action"]
  if (
    (tool === "noonien_edit" || tool === "edit_memory") &&
    (action === "set_observations" || action === "update_entities")
  ) {
    return true
  }
  if (tool === "noonien_decide" && action === "resolve_conflict") {
    return true
  }
  return batchGrows(effectiveArguments?.["batch"])
}

function readToolCallParams<T extends { params?: unknown }>(request: T): ToolCallRequestInfo<T> {
  const params = request.params as
    | { readonly name?: unknown; readonly arguments?: Record<string, unknown> }
    | undefined
  const rawName = params?.name
  const tool = typeof rawName === "string" ? rawName : "unknown"
  const rawArgumentsValue = params?.arguments as unknown
  const rawWriteArguments = isRecord(rawArgumentsValue) ? rawArgumentsValue : undefined
  const effectiveRequest =
    params !== undefined && rawArgumentsValue !== undefined && !isRecord(rawArgumentsValue)
      ? ({ ...request, params: { ...params, arguments: {} } } as T)
      : request
  return { tool, effectiveRequest, rawWriteArguments }
}

function toolCallArguments(request: { params?: unknown }): Record<string, unknown> | undefined {
  const value = (request.params as { arguments?: unknown } | undefined)?.arguments
  return isRecord(value) ? value : undefined
}

async function graphUsage(graph: MemoryGraph): Promise<ToolUsage> {
  const current = await graph.readGraph()
  const entityNames = new Set(current.entities.map((entity) => entity.name))
  const observationsByEntity = new Map(
    current.entities.map((entity) => [entity.name, new Set(entity.observations)] as const),
  )
  return {
    entities: entityNames.size,
    observations: current.entities.reduce((total, entity) => total + entity.observations.length, 0),
    entityNames,
    observationsByEntity,
  }
}

async function checkCallLimits(
  graph: MemoryGraph,
  tool: string,
  effectiveRequest: { params?: unknown },
  activeLimits: ServerLimits,
): Promise<void> {
  const effectiveArguments = toolCallArguments(effectiveRequest)
  const usage = growsCounts(tool, effectiveArguments) ? await graphUsage(graph) : undefined
  checkToolCallLimits(tool, effectiveArguments, activeLimits, usage)
}

async function beginToolCall(
  graph: MemoryGraph,
  rateLimiter: CallRateLimiter,
  tool: string,
  effectiveRequest: { params?: unknown },
  activeLimits: ServerLimits,
  scope: string,
  actor: OperationActor,
  onRelease: (release: () => void) => void,
): Promise<ToolCallGate> {
  try {
    const release = rateLimiter.acquire(
      `${scope}:${actor.subject ?? actor.client?.name ?? "anonymous"}`,
    )
    onRelease(release)
    await checkCallLimits(graph, tool, effectiveRequest, activeLimits)
    return { ok: true }
  } catch (error) {
    if (error instanceof LimitError) {
      return {
        ok: false,
        refusal: limitRefusal(error.limit, error.message),
        message: error.message,
      }
    }
    throw error
  }
}

function logToolNotice(ctx: unknown, level: "warning" | "error", message: string): boolean {
  const log = (
    ctx as {
      mcpReq?: { log?: (level: string, data: unknown) => Promise<void> }
    }
  ).mcpReq?.log
  if (typeof log !== "function") {
    return false
  }
  void log(level, message).catch(() => undefined)
  return true
}

function toolCallAuthoringContext(params: ToolCallAuthoringParams): AuthoringContext {
  return {
    actor: params.actor,
    ...(params.options.session === undefined ? {} : { session: params.options.session }),
    signal: params.callSignal,
    ...(params.requestedDryRun ? { dryRun: true } : {}),
    deferredNotifications: params.deferredNotifications,
    rollbackActions: params.rollbackActions,
    notice: (level, message) => logToolNotice(params.ctx, level, message),
  }
}

function mcpSignalOf(ctx: unknown): AbortSignal | undefined {
  return (ctx as { mcpReq?: { signal?: AbortSignal } }).mcpReq?.signal
}

function resultIsError(result: unknown): boolean {
  return (result as { isError?: unknown } | undefined)?.isError === true
}

function notifyDeferredMutations(notify: Notifier, deferredNotifications: MutationHint[]): void {
  for (const hint of deferredNotifications.splice(0)) {
    notify(hint)
  }
}

function textBlockBytes(block: unknown): number {
  if (typeof block !== "object" || block === null) {
    return 0
  }
  const text = (block as { text?: unknown }).text
  return typeof text === "string" ? Buffer.byteLength(text, "utf8") : 0
}

function responseContentBytes(content: readonly unknown[]): number {
  return content.reduce<number>((total, block) => total + textBlockBytes(block), 0)
}

function responseLimitRefusal(
  result: unknown,
  tool: string,
  maxResponseBytes: number,
): LimitRefusal | undefined {
  if (!isReadTool(tool)) {
    return undefined
  }
  const content = (result as { content?: unknown } | undefined)?.content
  if (!Array.isArray(content)) {
    return undefined
  }
  const responseBytes = responseContentBytes(content)
  if (responseBytes <= maxResponseBytes) {
    return undefined
  }
  return limitRefusal(
    "response",
    `response exceeds ${maxResponseBytes} bytes`,
    `response: response is ${responseBytes} bytes, above the ${maxResponseBytes}-byte limit; page the read with limit/offset`,
  )
}

function caughtToolRefusal(
  error: unknown,
): ReturnType<typeof preconditionRefusal> | ReturnType<typeof idempotencyRefusal> | undefined {
  if (error instanceof PreconditionFailedError) {
    return preconditionRefusal(error)
  }
  if (error instanceof IdempotencyConflictError) {
    return idempotencyRefusal(error)
  }
  return undefined
}

function activeServerLimits(server: McpServer, fallback: ServerLimits): ServerLimits {
  return serverLimitsStates.get(server)?.limits ?? fallback
}

function requestedDryRunFor(
  tool: string,
  rawWriteArguments: Record<string, unknown> | undefined,
): boolean {
  return isExtensionWriteTool(tool) && rawWriteArguments?.["dryRun"] === true
}

function prepareToolCall<T extends { params?: unknown }>(
  options: MemoryServerOptions,
  server: McpServer,
  limits: ServerLimits,
  clientInfo: { readonly name?: unknown; readonly version?: unknown } | undefined,
  request: T,
): {
  readonly activeLimits: ServerLimits
  readonly actor: OperationActor
  readonly requestInfo: ToolCallRequestInfo<T>
  readonly scope: string
  readonly requestedDryRun: boolean
  readonly started: number
} {
  const activeLimits = activeServerLimits(server, limits)
  const actor = options.actor ?? stdioActor(clientInfo)
  const requestInfo = readToolCallParams(request)
  const scope = options.scope ?? "default"
  const started = performance.now()
  const requestedDryRun = requestedDryRunFor(requestInfo.tool, requestInfo.rawWriteArguments)
  return { activeLimits, actor, requestInfo, scope, requestedDryRun, started }
}

/**
 * What the model is told about this surface, in the `initialize` result. A model already
 * knows the nine official tools and reaches for `delete_*` + `create_*` by habit, so the
 * value of an edit — and of `read_conflicts` in particular — has to be stated where the
 * client reads it, not only in each tool's own description.
 */
export const INSTRUCTIONS = `Shared, conflict-free knowledge-graph memory — entities with observations and typed relations — converged across machines without a server or merge conflicts.

TOOLS — 15 listed tools: the nine official @modelcontextprotocol/server-memory tools (create_entities, create_relations, add_observations, delete_entities, delete_observations, delete_relations, read_graph, search_nodes, open_nodes) behave exactly as upstream. Two grouped extension tools require an action field and echo it in structuredContent: find_memory (find_nodes, expand_nodes, read_conflicts, read_history, read_changes) and edit_memory (update_entities, update_relations, set_observations, merge_entities, attach_blob, delete_blob). decide_memory settles conflicts standalone; import_graph imports a plain graph or export_graph snapshot; export_graph returns a portable versioned snapshot; validate_memory checks structural and vocabulary constraints. Deprecated aliases (noonien_find, noonien_edit, noonien_decide and flat 1.x/2.0 names such as find_nodes, update_entities, update_observations, resolve_conflict, attach_blob) stay callable but unlisted. Page large graphs with limit/offset; read_graph also accepts entityTypes and the official reads accept observationLimit.

WRITING — To change what exists do not compose delete + create: use edit_memory actions update_entities (rename or retype), update_relations (change type or endpoints), set_observations (keep one key: value fact current) and merge_entities (union observations, repoint relations, copy metadata; pass dryRun first), plus attach_blob/delete_blob for attachments; decide_memory settles contested elements with keep/drop. Renames and merges record canonical aliases. update_entities, update_relations and set_observations accept an optional version precondition; merge_entities accepts fromVersion/intoVersion; attach_blob and delete_blob have no version precondition. A stale write returns isError: true with structuredContent { refused: "precondition", expected, actual, current? } and writes nothing (current is present for entity, observation and key targets). Every write producing two or more operations is one closed v2 transaction (additive tx tags, all-or-nothing on v2 peers; single operations stay plain; v1 operations are untagged). Extension writes accept dryRun (preview), idempotencyKey (same payload retry returns stored result; different payload refused with refused: "idempotency"); edit_memory actions and legacy write actions also accept batch (ordered actions in one transaction); HTTP extension write calls also accept Idempotency-Key/X-Idempotency-Key and X-Dry-Run headers; official tools ignore them. The nine official tools keep their exact schemas.

SEARCH — find_memory action "find_nodes" is BM25-ranked with language-neutral Unicode tokenization, accent stripping and CJK unigram+bigram segmentation, with a bounded trigram fallback when BM25 finds nothing; query may be omitted when filters are given. Filters: entityType, key, value, relatedTo, relationType, updatedSince (HLC-physical, metadata included). Options: sort (relevance or recent), depth (0-5 graph proximity), includeExpired (default true), resolveAliases, asOf, includeDeleted (historical search over the retained log), observationLimit (cap matched observations per entity), snippets (excerpts around query matches). Each returned entity carries updatedAt and changedBy from its newest touching operation. With query text only matching observations are returned. Results carry count, scores/scoring and truncated. search_nodes remains the literal substring search; action expand_nodes walks a neighbourhood out to depth, resolves aliases when asked, and accepts relationTypes to limit the walk and returned relations.

PROVENANCE AND HISTORY — set_observations accepts source, expiresAt (TTL) and confirm (record freshness for an unchanged value without rewriting). Expired facts are flagged, not hidden, unless retention enforcement is on. find_memory action read_changes returns changed entities and deleted names; with both since and until the window is the HLC-physical half-open (since, until] with no overlap, with until alone since defaults to five minutes before until, and without until the window ends at this node's clock and reaches five minutes before since. find_memory action read_history lists operations newest first with actor and session, and accepts content, key, since or until filters to trace one observation fact across entities or a time window. Use import_graph/export_graph for bulk graph transfer and validate_memory for structural checks.

RESOURCES AND WORKFLOWS — memory://guide is the self-contained field guide with workflows, limits and examples; read it for the full contract. memory://health reports stale facts, conflicts, expiry, unconfirmed facts, purges, missing blobs, hygiene and mesh health; memory://quota reports quotas. memory://knowledge-graph supports asOf, meta=1 and attachments=1; memory://diff{?from,to} compares two cuts and reports added, removed and changed entities and relations; memory://entity/{name}/versions pages history (aliases resolved); memory://changes{?since,until,entity,entityType,relation,node,limit,offset} and filtered subscriptions notify changes; memory://alias/{name} follows aliases; memory://blobs/{hash} reads attachments linked by edit_memory action attach_blob.

CONFLICTS AND OPERATIONS — find_memory action "read_conflicts" lists contested elements and decide_memory settles them. Tool profiles full/read-only/custom intersect with token scopes; scopes partition the mesh; AES-256-GCM seals at rest; the maintenance CLI (noonien help) includes review, repair, forget, audit, revert, doctor, status, quota, blobs and exports. Settings live in one versioned v2 JSON file (version: 2, $NOONIEN_CONFIG_FILE or $XDG_CONFIG_HOME/noonien/config.json, fallback ~/.config/noonien/config.json); v1 config and NOONIEN_*/NOONIEND_*/MEMORY_FILE_PATH environment settings migrate automatically on first start with mode 0600 (an existing v1 config file is backed up as .v1.bak; an environment-only migration has no config backup), then v1 variables are ignored and reported as a migration hint.

LIMITS — defaults are payload 4 MiB, batch 10,000 entries, observation 1,000,000 chars, response 16 MiB, tool-input elements 100,000, rate 1000/s, 64 concurrent calls per subject and 120 s timeout. Limit refusals return isError: true with structuredContent { refused: "limit", limit, message } and write nothing; page large reads with limit/offset. Strict hygiene refuses control/bidi/invisible characters with a structured limit refusal (refused: "limit", limit: "hygiene"); the default permissive mode stores and flags them.`

/** Build a fully wired memory MCP server. */
export function createMemoryServer(
  graph: MemoryGraph,
  serverInfo: Implementation,
  options: MemoryServerOptions = {},
): McpServer {
  const limits = options.limits ?? serverLimitsFromEnv(graph.env)
  const server = new McpServer(serverInfo, {
    capabilities: {
      tools: options.toolsListChanged === true ? { listChanged: true } : {},
      resources: {},
      logging: {},
    },
    instructions: INSTRUCTIONS,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    // The element limit is enforced by our middleware from the reloadable limits state;
    // keep the SDK ceiling out of the way so a reload can raise or lower it live.
    maxToolInputElements: options.maxToolInputElements ?? Number.MAX_SAFE_INTEGER,
  })
  if (options.legacy === true) {
    legacyServers.add(server)
    server.server.onclose = () => {
      legacyServers.delete(server)
    }
    setNoticeSink((level, message) => {
      let delivered = false
      for (const legacy of legacyServers) {
        const transport = (legacy.server as unknown as { transport?: unknown }).transport
        if (transport === undefined) {
          legacyServers.delete(legacy)
          continue
        }
        delivered = true
        void legacy.sendLoggingMessage({ level, data: message }).catch(() => undefined)
      }
      return delivered
    })
  }
  const registry = options.subscriptions ?? new SubscriptionRegistry()
  const rateLimiter = options.rateLimiter ?? new CallRateLimiter(limits)
  serverLimitsStates.set(server, {
    limits,
    rateLimiter,
    readAllowed: options.readAllowed !== false,
    tools: options.tools,
  })
  const dispatcher = createResourceDispatcher(graph)
  registry.setValidator((uri) => {
    if (dispatcher.resolve(uri) === undefined) {
      throw new Error(`unknown resource URI ${JSON.stringify(uri)}`)
    }
  })
  const notify = registerGraphSubscriptions(
    server,
    registry,
    dispatcher,
    graph,
    options.notifyResourceUpdated,
    options.subscriptionOwner,
  )
  const guardedNotify: Notifier = (hint) => {
    const context = currentAuthoringContext()
    if (context?.dryRun === true) {
      return
    }
    if (context?.deferredNotifications !== undefined) {
      context.deferredNotifications.push(hint ?? {})
      return
    }
    notify(hint)
  }
  registerMemoryTools(server, graph, guardedNotify)
  if (options.tools !== undefined) {
    applyToolProfile(server, options.tools)
  }
  const requireResourceRead: Parameters<typeof server.server.use>[1] = (request, ctx, next) => {
    if (serverLimitsStates.get(server)?.readAllowed === false) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        "resource read requires the memory:read scope",
      )
    }
    return next(request, ctx)
  }
  server.server.use("resources/read", requireResourceRead)
  server.server.use("resources/list", requireResourceRead)
  server.server.use("resources/templates/list", requireResourceRead)
  server.server.use("resources/subscribe", requireResourceRead)
  // F16: capture stdio clientInfo as an advisory actor and stamp every tool
  // call's operations with the authenticated or advisory actor and F34 session.
  let clientInfo: { name?: unknown; version?: unknown } | undefined
  server.server.use("initialize", (request, ctx, next) => {
    const params = request.params as
      | { clientInfo?: { name?: unknown; version?: unknown } }
      | undefined
    if (params?.clientInfo !== undefined) {
      clientInfo = params.clientInfo
    }
    return next(request, ctx)
  })
  server.server.use("tools/call", async (request, ctx, next) => {
    const { activeLimits, actor, requestInfo, scope, requestedDryRun, started } = prepareToolCall(
      options,
      server,
      limits,
      clientInfo,
      request,
    )
    const { tool, effectiveRequest } = requestInfo
    let outcome = "ok"
    let release: (() => void) | undefined
    try {
      const gate = await beginToolCall(
        graph,
        rateLimiter,
        tool,
        effectiveRequest,
        activeLimits,
        scope,
        actor,
        (permit) => {
          release = permit
        },
      )
      if (!gate.ok) {
        outcome = "refused"
        logStructured(
          "tool_call_refused",
          { scope, tool, outcome, error: gate.message },
          "info",
          graph.env,
        )
        return gate.refusal
      }
      const signal = mcpSignalOf(ctx)
      const deferredNotifications: MutationHint[] = []
      const rollbackActions: (() => Promise<void> | void)[] = []
      const result = await withTimeoutAndSignal(
        activeLimits.requestTimeoutMs,
        signal,
        (callSignal) =>
          withAuthoringContext(
            toolCallAuthoringContext({
              options,
              actor,
              callSignal,
              requestedDryRun,
              deferredNotifications,
              rollbackActions,
              ctx,
            }),
            () => next(effectiveRequest, ctx),
          ),
      )
      if (resultIsError(result)) {
        outcome = "error"
        logStructured("tool_call_refused", { scope, tool, outcome }, "info", graph.env)
      } else if (requestedDryRun !== true) {
        notifyDeferredMutations(notify, deferredNotifications)
      }
      deferredNotifications.length = 0
      rollbackActions.length = 0
      const refusal = responseLimitRefusal(result, tool, activeLimits.maxResponseBytes)
      if (refusal !== undefined) {
        outcome = "refused"
        return refusal
      }
      return result
    } catch (error) {
      const refusal = caughtToolRefusal(error)
      if (refusal !== undefined) {
        outcome = "refused"
        return refusal
      }
      outcome = "error"
      logStructured(
        "tool_call_refused",
        {
          scope,
          tool,
          outcome,
          error: describe(error),
        },
        "info",
        graph.env,
      )
      throw error
    } finally {
      release?.()
      options.metrics?.counter(
        "noonien_mcp_tool_calls_total",
        "MCP tool calls by scope, tool and outcome",
        1,
        { scope, tool, outcome },
      )
      options.metrics?.gauge(
        "noonien_mcp_tool_seconds",
        "Duration of the last MCP tool call",
        (performance.now() - started) / 1000,
        { scope, tool },
      )
    }
  })
  // Every query-bearing resource is routed through the one query-aware dispatch
  // table; the SDK registrations exist for listing and template completions.
  dispatcher.registerWith(server)
  installResourceDispatcher(server, dispatcher)
  return server
}
