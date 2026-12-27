// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomUUID } from "node:crypto"
import { currentAuthoringContext, type OperationActor, withAuthoringContext } from "../actor.js"
import {
  BlobStore,
  blobLimitsFromEnv,
  isBlobHash,
  referencedBlobHashes,
  type StoredBlob,
} from "../blobs.js"
import { canonicalDigest, compareStrings } from "../canonical.js"
import { describe, warn } from "../diagnostics.js"
import { nonEmptyTrimmed } from "../env.js"
import { isIsoTimestamp, parseIsoTimestamp } from "../iso.js"
import type { Metrics } from "../metrics.js"
import { assertQuotaForDrafts } from "../quota.js"
import { buildSnapshot, planRestoreDrafts, type RestoreReport, type Snapshot } from "../snapshot.js"
import type { CheckpointStore } from "../store/checkpoint.js"
import type {
  CollectionGuard,
  CollectionResult,
  OperationLog,
  PruneResult,
  ShardSnapshot,
} from "../store/log.js"
import { nullProtoRecord } from "../string-map.js"
import type { SyncBackend } from "../sync/backend.js"
import {
  CHECKPOINT_SCHEMA_VERSION,
  type CheckpointData,
  deserializeFold,
  type ShardCheckpoint,
  serializeFold,
} from "./checkpoint.js"
import { encodeOperation } from "./codec.js"
import type {
  AliasRecord,
  FoldState,
  IdempotencyConflict,
  MetadataView,
  ObservationMetadataView,
} from "./fold.js"
import {
  findIdempotencyConflicts,
  foldOperations,
  foldOperationsAt,
  foldState,
  observationAttachmentKey,
} from "./fold.js"
import type { IdempotencyRecord, Operation, OperationDraft, Stamp } from "./operations.js"
import {
  annotationDraft,
  attachmentDraft,
  compareOperations,
  compareStamps,
  confirmationDraft,
  describeElement,
  elementGroup,
  hlcPhysicalMs,
  isGraphOperation,
  metadataClearDraft,
  namesIn,
  observationContentKey,
  relationKey,
  stampOf,
} from "./operations.js"
import { observationKeyToken, visibleOperations } from "./purge.js"
import {
  type Bm25Index,
  bm25ScoresFromIndex,
  buildBm25Index,
  fuzzyScoresFromIndex,
  observationMatches,
  observationSnippet,
} from "./search.js"
import {
  idempotencyRecordKey,
  incompleteTransactionGroups,
  transactionGroupKey,
  transactionGroups,
} from "./transactions.js"
import { compareRelation, type Entity, type KnowledgeGraph, type Relation } from "./types.js"

export interface ObservationInput {
  readonly entityName: string
  readonly contents: readonly string[]
}

export interface ObservationDeletionInput {
  readonly entityName: string
  readonly observations: readonly string[]
}

export interface AddedObservations {
  readonly entityName: string
  readonly addedObservations: string[]
}

export interface DeleteEntitiesResult {
  readonly deleted: string[]
  readonly notFound: string[]
}

export interface DeleteObservationsResult {
  readonly deletedCount: number
  readonly missingEntities: string[]
}

export interface DeleteRelationsResult {
  readonly deletedCount: number
}

/** F24: a write refused because the target moved since the caller read it. */
export class PreconditionFailedError extends Error {
  readonly expected: string
  readonly actual: string | null
  readonly current: Entity | undefined
  constructor(
    message: string,
    expected: string,
    actual: string | null,
    current: Entity | undefined,
  ) {
    super(message)
    this.name = "PreconditionFailedError"
    this.expected = expected
    this.actual = actual
    this.current = current
  }
}

/** Options shared by every graph write path (transactions, dry-run, idempotency). */
export interface WriteOptions {
  /** Preview the result without committing any operation. */
  readonly dryRun?: boolean | undefined
  /** Actor-scoped idempotency key; same-node retries return the stored result. */
  readonly idempotencyKey?: string | undefined
  /** Request payload hashed into the idempotency record (defaults to the action inputs). */
  readonly request?: unknown
  /** Explicit actor identity override for the idempotency scope. */
  readonly actor?: string | undefined
}

interface WriteIdempotencyScope {
  readonly key: string
  readonly actor: string
  readonly scope: string
  readonly requestHash: string
}

interface ActiveWriteState {
  readonly id: string
  readonly dryRun: boolean
  readonly canTransaction: boolean
  draftCount: number
}

/** A write refused because an idempotency key was already used for another payload. */
export class IdempotencyConflictError extends Error {
  readonly key: string
  constructor(key: string) {
    super(
      `idempotency key ${JSON.stringify(key)} was already used with a different request payload`,
    )
    this.name = "IdempotencyConflictError"
    this.key = key
  }
}

function actorIdentity(actor: OperationActor | undefined): string {
  if (actor === undefined) {
    return "anonymous"
  }
  const subject = actor.subject ?? actor.client?.name ?? actor.transport ?? "anonymous"
  return `${actor.kind}:${subject}`
}

/** JSON-normalize a result before storing it in the replicated idempotency record. */
function storableResult(value: unknown): unknown {
  if (value === undefined) {
    return null
  }
  return JSON.parse(JSON.stringify(value))
}

/** One F24 precondition target. */
export type PreconditionSpec =
  | { readonly kind: "entity"; readonly name: string; readonly expected: string | null }
  | {
      readonly kind: "observation"
      readonly entityName: string
      readonly content: string
      readonly expected: string | null
    }
  | {
      readonly kind: "relation"
      readonly from: string
      readonly to: string
      readonly relationType: string
      readonly expected: string | null
    }
  | {
      readonly kind: "key"
      readonly entityName: string
      readonly key: string
      readonly expected: string | null
    }

export interface UpdateEntityInput {
  readonly name: string
  readonly newName?: string | undefined
  readonly entityType?: string | undefined
  /** F24 precondition: the graph version the caller read for this entity. */
  readonly version?: string | undefined
}

export interface UpdatedEntity {
  readonly name: string
  readonly renamedTo?: string
  readonly entityType?: string
  readonly updated: boolean
  readonly reason?: string
}

export interface UpdateEntitiesResult {
  readonly results: readonly UpdatedEntity[]
  /** True when at least one entry wrote an operation. */
  readonly changed: boolean
}

export interface UpdateRelationInput {
  readonly from: string
  readonly to: string
  readonly relationType: string
  readonly newFrom?: string | undefined
  readonly newTo?: string | undefined
  readonly newRelationType?: string | undefined
  /** F24 precondition: the graph version the caller read for this relation. */
  readonly version?: string | undefined
}

export interface UpdatedRelation {
  readonly from: string
  readonly to: string
  readonly relationType: string
  readonly updated: boolean
  readonly reason?: string
}

export interface UpdateRelationsResult {
  readonly results: readonly UpdatedRelation[]
  /** True when at least one entry wrote an operation. */
  readonly changed: boolean
}

export interface MergeEntitiesInput {
  readonly from: string
  readonly into: string
  /** F24 preconditions for both endpoints. */
  readonly fromVersion?: string | undefined
  readonly intoVersion?: string | undefined
}

export interface MergedEntity {
  readonly from: string
  readonly into: string
  readonly merged: boolean
  readonly reason?: string
  /** Observations the target gains; present on a merge, dry run included. */
  readonly observationsJoined?: number
  /** Relations repointed to the target; present on a merge, dry run included. */
  readonly relationsRepointed?: number
  /** The name that disappears; present on a merge, dry run included. */
  readonly removedName?: string
  /** False for a dry run: the counts are what the real call would do. */
  readonly applied?: boolean
}

export interface MergeEntitiesResult {
  readonly results: readonly MergedEntity[]
}

/** One content-addressed attachment link removed from an observation. */
export interface DeletedBlobLink {
  readonly entityName: string
  readonly content: string
}

/** Input for removing blob attachment links from selected observations or all of them. */
export interface DeleteBlobInput {
  readonly hash: string
  readonly entityName?: string | undefined
  readonly content?: string | undefined
}

/** Result of removing blob attachment links and, when unreferenced, stored bytes. */
export interface DeleteBlobResult {
  readonly hash: string
  readonly detached: readonly DeletedBlobLink[]
  readonly remainingReferences: number
  readonly blobDeleted: boolean
}

export interface ObservationUpdateInput {
  readonly entityName: string
  readonly oldContent: string
  readonly newContent: string
  /** F24 precondition for the observation being replaced. */
  readonly version?: string | undefined
}

export interface UpdatedObservation {
  readonly entityName: string
  readonly oldContent: string
  readonly newContent: string
  readonly updated: boolean
  readonly reason?: string
}

export interface UpdateObservationsResult {
  readonly results: readonly UpdatedObservation[]
  /** True when at least one entry wrote an operation. */
  readonly changed: boolean
}

/** How much of a read to take back. Both fields are optional: absent means everything. */
export interface PageOptions {
  readonly limit?: number | undefined
  readonly offset?: number | undefined
}

/** A whole-graph read, with the official server's type filter on top of the page. */
export interface ReadGraphOptions extends PageOptions {
  /** Only entities of these exact types; absent means every type. */
  readonly entityTypes?: readonly string[] | undefined
}

export interface SearchOptions extends PageOptions {
  /** Only entities of this exact type; absent means any type. */
  readonly entityType?: string | undefined
}

/** The optional score components find_nodes returns. */
export interface ScoreComponents {
  readonly bm25?: number
  readonly fuzzy?: number
  readonly proximity?: number
}

/** F6's structured filters, proximity and expiry options. */
export interface FindNodesOptions extends SearchOptions {
  /** Observation key token filter (exact key or `key: ` prefix). */
  readonly key?: string | undefined
  /** Observation value filter (with `key`: that key's current value; alone: exact content). */
  readonly value?: string | undefined
  /** Keep entities related to this entity name (with optional relationType). */
  readonly relatedTo?: string | undefined
  readonly relationType?: string | undefined
  /** Keep entities touched by any operation (metadata included) since this ISO instant. */
  readonly updatedSince?: string | undefined
  /** F37 historical search: only entities touched by operations authored by this node. */
  readonly node?: string | undefined
  /** Result order: relevance (default) or newest touching operation first. */
  readonly sort?: "relevance" | "recent" | undefined
  /** Include graph neighbours up to this many hops of a strong match (default 0). */
  readonly depth?: number | undefined
  /** Hide observations whose TTL has expired (expired facts are shown by default). */
  readonly includeExpired?: boolean | undefined
  /** F28 alias resolution for the text query and every filter (default off). */
  readonly resolveAliases?: boolean | undefined
  /** F33/F37 historical options. */
  readonly asOf?: string | undefined
  readonly includeDeleted?: boolean | undefined
  /** Return at most this many matching observations per entity. */
  readonly observationLimit?: number | undefined
  /** Add an excerpt around the first query match for each returned observation. */
  readonly snippets?: boolean | undefined
}

/** The extended find_nodes result: entities, relations and optional F6 metadata. */
export interface FindNodesResult extends KnowledgeGraph {
  entities: (Entity & {
    readonly updatedAt?: string | undefined
    readonly changedBy?: string | undefined
  })[]
  readonly count: number
  readonly truncated?: boolean
  readonly historicalLimit?: string
  readonly scores?: Readonly<Record<string, ScoreComponents>>
  readonly scoring?: {
    readonly bm25: boolean
    readonly fuzzy?: boolean
    readonly proximity: boolean
  }
}

/** One node that wrote a contested element: what it wrote, and when it last did. */
export interface ConflictAuthor {
  readonly node: string
  readonly ts: string
  readonly value: string
}

/** An element more than one author has written, and who wrote it with what. */
export interface ConflictEntry {
  readonly element: string
  readonly authors: readonly ConflictAuthor[]
  readonly operations: number
}

export interface ConflictReport {
  readonly conflicts: readonly ConflictEntry[]
  /** Same-key writes from concurrent transactions; the losing effects are listed for revert. */
  readonly idempotencyConflicts?: readonly IdempotencyConflict[]
}

/** What a window of changes answers: the window used, the graph, and what went. */
export interface ChangesResult extends KnowledgeGraph {
  readonly since: string
  readonly until: string
  readonly deleted: readonly string[]
}

/** Options of a changes read: the paging, and F1's explicit `until` edge. */
export interface ChangesOptions extends PageOptions {
  /** When present, both window edges use F1's HLC-physical basis and there is no overlap. */
  readonly until?: Date | undefined
  /** F2 filters: only changes matching every supplied filter are returned. */
  readonly entity?: string | undefined
  readonly entityType?: string | undefined
  readonly relation?: string | undefined
  readonly node?: string | undefined
}

/** The content of one entity at a cut where it changed. */
export interface EntityVersion {
  /** The cut, as a canonical ISO-8601 instant of the HLC-physical millisecond. */
  readonly at: string
  /** The operation whose physical millisecond opened this cut (the newest at it). */
  readonly version: string
  readonly present: boolean
  readonly entity: Entity | null
}

/** Every version of one entity, oldest first. */
export interface EntityVersionsResult {
  readonly name: string
  readonly versions: readonly EntityVersion[]
}

/** How far out to walk, and how much of the result to keep. */
export interface ExpandOptions {
  readonly depth?: number | undefined
  readonly limit?: number | undefined
  /** F28: resolve aliases in the starting names (default off). */
  readonly resolveAliases?: boolean | undefined
  /** Only traverse and return relations of these types; omit for every type. */
  readonly relationTypes?: readonly string[] | undefined
}

export interface ExpandResult extends KnowledgeGraph {
  readonly truncated: boolean
}

/** One entity whose content changed between two cuts. */
export interface EntityDiff {
  readonly name: string
  readonly before: Entity
  readonly after: Entity
}

export interface DiffResult {
  readonly from: string
  readonly to: string
  readonly entities: {
    readonly added: readonly Entity[]
    readonly removed: readonly Entity[]
    readonly changed: readonly EntityDiff[]
  }
  readonly relations: {
    readonly added: readonly Relation[]
    readonly removed: readonly Relation[]
  }
}

/** One element an agent settles: an observation or a relation, and whether it stands. */
export interface ResolveInput {
  readonly entityName?: string | undefined
  readonly content?: string | undefined
  readonly from?: string | undefined
  readonly to?: string | undefined
  readonly relationType?: string | undefined
  readonly keep: boolean
  /** F24 precondition for the contested element. */
  readonly version?: string | undefined
}

export interface ResolvedElement {
  readonly element: string
  readonly keep: boolean
  readonly changed: boolean
}

export interface ResolveResult {
  readonly results: readonly ResolvedElement[]
  /** True when the write only records conflict.settle metadata, without a graph operation. */
  readonly metadataOnly?: boolean
}

/** One operation that touched an entity, as the history read reports it. */
export interface HistoryEntry {
  readonly entityName: string
  readonly ts: string
  readonly node: string
  readonly kind: string
  readonly detail: string
  /** F16 actor of the operation, when it carried one. */
  readonly actor?: OperationActor
  /** F34 operation session, when it carried one. */
  readonly session?: string
}

export interface HistoryOptions extends PageOptions {
  /** Entities to trace; omit with content or key to trace across all entities. */
  readonly entityNames?: readonly string[] | undefined
  /** F34: restrict to operations of this session id. */
  readonly session?: string | undefined
  /** Only operations whose observation content is exactly this string. */
  readonly content?: string | undefined
  /** Only operations on observations owned by this key (`key` or `key: ` prefix). */
  readonly key?: string | undefined
  /** Only operations at or after this ISO-8601 moment (HLC-physical). */
  readonly since?: string | undefined
  /** Only operations at or before this ISO-8601 moment (HLC-physical). */
  readonly until?: string | undefined
}

/** One current-state snapshot of the log, shared by health and reads. */
export interface GraphView {
  /** Complete, visible operations (incomplete transactions and purged operations excluded). */
  readonly ops: readonly Operation[]
  readonly state: FoldState
  readonly graph: KnowledgeGraph
  /** Purge-filtered operations, materialised only when a caller asks for them. */
  readonly visibleOps: readonly Operation[]
  /** Every raw operation in the log, including incomplete transaction fragments, for diagnostics. */
  readonly rawOps: readonly Operation[]
  readonly foldTimeMs: number
}

function makeGraphView(rawOps: readonly Operation[]): GraphView {
  const started = performance.now()
  const { complete, purge, visible } = visibleOperations(rawOps)
  const state = foldState(complete, { purge })
  const graph = state.graph()
  return {
    ops: visible,
    state,
    graph,
    visibleOps: visible,
    rawOps,
    foldTimeMs: Math.round(performance.now() - started),
  }
}

/** The numbers an operator acts on. */
export interface GraphStats {
  readonly entities: number
  readonly relations: number
  readonly observations: number
  readonly operations: number
  readonly deletions: number
  readonly lastMutation: string | undefined
  readonly byType: readonly { readonly entityType: string; readonly entities: number }[]
  readonly largest: readonly { readonly name: string; readonly observations: number }[]
  readonly stale: readonly string[]
}

/** One fact kept current: the key owns the content `key: value`. */
export interface ObservationSetInput {
  readonly entityName: string
  readonly key: string
  readonly value: string
  /** F3 provenance: a declared origin (URL or agent-readable name). */
  readonly source?: string | undefined
  /** F3 TTL; expired facts are flagged, not hidden (unless F18 retention enforce). */
  readonly expiresAt?: string | undefined
  /** F3: confirm an unchanged value without rewriting it. */
  readonly confirm?: boolean | undefined
  /** F24 precondition: newest observation graph version of this key. */
  readonly version?: string | undefined
}

export interface SetObservationResult {
  readonly entityName: string
  readonly key: string
  readonly content: string
  /** What the write did: the key was new, its value changed, or it already held this one. */
  readonly action: "added" | "replaced" | "unchanged"
  /** True when an unchanged value was confirmed (`confirm: true`). */
  readonly confirmed?: boolean
  /** True when metadata was written for an unchanged value. */
  readonly metadataUpdated?: boolean
}

/** One review item: a fact or entity that deserves a look, with its reason. */
export interface ReviewItem {
  readonly kind: "expired" | "unconfirmed" | "contested"
  readonly reason: string
  readonly entityName?: string
  readonly content?: string
  readonly expiresAt?: string
  readonly lastTouched?: string
  readonly element?: string
}

export interface ReviewResult {
  readonly days: number
  readonly items: readonly ReviewItem[]
}

export interface MemoryGraphOptions {
  /** The deployment environment (scope, node, config) for health and about reads. */
  readonly env?: NodeJS.ProcessEnv | undefined
  /** The original source environment before settings resolution, for migration hints. */
  readonly sourceEnv?: NodeJS.ProcessEnv | undefined
  /** The scope name this graph works in. */
  readonly scope?: string | undefined
  /** Compact the local shard after this many appended operations (0 disables the count). */
  readonly compactAfter?: number
  /** Compact once the own shard has grown by this many bytes since the last pass (0 disables). */
  readonly compactBytes?: number
  /**
   * Resolve the collection guard when a pass is due. A guard collects the
   * local shard's tombstones (physical deletion, like the official server); returning
   * `undefined` only prunes shadowed operations — what a directory where a daemon owns
   * collection does, because collecting safely there needs the peer knowledge it holds.
   */
  readonly collection?: () => Promise<CollectionGuard | undefined>
  /** F4 derived checkpoint store under `state/<node>/checkpoint.json`. */
  readonly checkpoint?: CheckpointStore | undefined
}

/** One cached shard's bookkeeping in the incremental fold. */
interface ShardFoldState {
  token: string
  size: number
  generation: number
  maxSeq: number
  appliedIds: Set<string>
}

/** The incremental fold state kept between reads. */
interface FoldCache {
  readonly state: FoldState
  graph: KnowledgeGraph
  readonly shards: Map<string, ShardFoldState>
  /** True when no shard has changed since the last graph computation. */
  readonly shardOps: Map<string, readonly Operation[]>
  /** False when incomplete transactions or purge operations require a full re-fold on change. */
  readonly incrementalSafe: boolean
}

interface IncrementalShardPlan {
  readonly snapshot: ShardSnapshot
  readonly saved: ShardFoldState
  readonly added: Operation[]
  /** True when the delta came from this log's trusted local append path. */
  readonly trustedAppend: boolean
}

/** Whether an operation set can be extended incrementally without re-folding transactions/purge. */
function incrementalFoldSafe(ops: Iterable<Operation>): boolean {
  const list = Array.isArray(ops) ? (ops as readonly Operation[]) : [...ops]
  return (
    incompleteTransactionGroups(list).length === 0 &&
    !list.some((op) => op.type === "purge.marker" || op.type === "purge.ack")
  )
}

function snapshotOperations(snapshots: readonly ShardSnapshot[]): Generator<Operation> {
  return (function* () {
    for (const snapshot of snapshots) {
      yield* snapshot.ops
    }
  })()
}

function snapshotsIncrementallySafe(snapshots: readonly ShardSnapshot[]): boolean {
  return incrementalFoldSafe(snapshotOperations(snapshots))
}

function shardFoldState(snapshot: ShardSnapshot): ShardFoldState {
  return {
    token: snapshot.token,
    size: snapshot.size,
    generation: snapshot.generation,
    maxSeq: snapshot.maxSeq,
    appliedIds: new Set(snapshot.ops.map((op) => op.id)),
  }
}

function foldCacheFor(
  state: FoldState,
  graph: KnowledgeGraph,
  ops: readonly Operation[],
  snapshots: readonly ShardSnapshot[],
): FoldCache {
  const shards = new Map<string, ShardFoldState>()
  const shardOps = new Map<string, readonly Operation[]>()
  for (const snapshot of snapshots) {
    shards.set(snapshot.name, shardFoldState(snapshot))
    shardOps.set(snapshot.name, snapshot.ops)
  }
  return {
    state,
    graph,
    shards,
    shardOps,
    incrementalSafe: incrementalFoldSafe(ops),
  }
}

function rewritePreservesApplied(cache: FoldCache, snapshot: ShardSnapshot): boolean {
  const previousById = new Map((cache.shardOps.get(snapshot.name) ?? []).map((op) => [op.id, op]))
  const currentById = new Map(snapshot.ops.map((op) => [op.id, op]))
  for (const [id, previous] of previousById) {
    const current = currentById.get(id)
    if (current === undefined || encodeOperation(current) !== encodeOperation(previous)) {
      return false
    }
  }
  return true
}

function planIncrementalShard(
  cache: FoldCache,
  snapshot: ShardSnapshot,
): IncrementalShardPlan | "unchanged" | undefined {
  const saved = cache.shards.get(snapshot.name)
  if (saved === undefined || saved.generation !== snapshot.generation) {
    return undefined
  }
  if (saved.token === snapshot.token && saved.size === snapshot.size) {
    return "unchanged"
  }
  if (snapshot.appended !== undefined && snapshot.appended.length > 0) {
    const added = [...snapshot.appended]
    if (
      added.some((op) => op.type === "purge.marker" || op.type === "purge.ack") ||
      added.some((op) => saved.appliedIds.has(op.id))
    ) {
      return undefined
    }
    return { snapshot, saved, added, trustedAppend: true }
  }
  if (!retainsApplied(saved, snapshot)) {
    return undefined
  }
  if (!rewritePreservesApplied(cache, snapshot)) {
    return undefined
  }
  const added = snapshot.ops.filter((op) => !saved.appliedIds.has(op.id))
  if (added.some((op) => op.type === "purge.marker" || op.type === "purge.ack")) {
    // A new purge view can hide operations already in the checkpoint fold:
    // the incremental state stores winners only, so rebuild from the log.
    return undefined
  }
  return { snapshot, saved, added, trustedAppend: false }
}

function collectIncrementalPending(
  cache: FoldCache,
  snapshots: readonly ShardSnapshot[],
): IncrementalShardPlan[] | undefined {
  const pending: IncrementalShardPlan[] = []
  for (const snapshot of snapshots) {
    const plan = planIncrementalShard(cache, snapshot)
    if (plan === undefined) {
      return undefined
    }
    if (plan !== "unchanged") {
      pending.push(plan)
    }
  }
  return pending
}

function addedTransactionKeys(pending: readonly IncrementalShardPlan[]): Set<string> {
  const keys = new Set<string>()
  for (const entry of pending) {
    for (const op of entry.added) {
      const key = transactionGroupKey(op)
      if (key !== undefined) {
        keys.add(key)
      }
    }
  }
  return keys
}

function hasIncompleteAddedTransaction(
  snapshots: readonly ShardSnapshot[],
  pending: readonly IncrementalShardPlan[],
): boolean {
  // A local transaction is closed by construction before commit, so its delta
  // needs no re-scan of every shard's transaction groups.
  if (pending.every((entry) => entry.trustedAppend)) {
    return false
  }
  const addedTxKeys = addedTransactionKeys(pending)
  if (addedTxKeys.size === 0) {
    return false
  }
  const groups = transactionGroups(snapshotOperations(snapshots))
  for (const group of groups) {
    if (addedTxKeys.has(group.key) && !group.complete) {
      return true
    }
  }
  return false
}

function applyPendingIncremental(
  cache: FoldCache,
  pending: readonly IncrementalShardPlan[],
): boolean {
  let changed = false
  for (const { snapshot, saved, added } of pending) {
    for (const op of added) {
      cache.state.accumulate(op)
      saved.appliedIds.add(op.id)
      changed = true
    }
    saved.token = snapshot.token
    saved.size = snapshot.size
    saved.generation = snapshot.generation
    saved.maxSeq = snapshot.maxSeq
    cache.shardOps.set(snapshot.name, snapshot.ops)
  }
  return changed
}

/**
 * The content-level deletes to queue for one entity, and the observations left
 * after them. One delete is emitted per distinct content requested, and every
 * occurrence of that content is counted, matching the official server even when
 * a content was duplicated. It never touches the folded graph: it returns the
 * remaining observations so the caller can track removals without mutating the
 * memoized state a concurrent read may be holding.
 */
function observationDeletes(
  entityName: string,
  observations: readonly string[],
  contents: readonly string[],
): { readonly removed: number; readonly drafts: OperationDraft[]; readonly remaining: string[] } {
  const targets = new Set(contents)
  // One pass finds each targeted content that is present once, in stored order.
  // Scanning the whole list once per distinct content would be quadratic for a
  // single entity with tens of thousands of observations.
  const seen = new Set<string>()
  const matched: string[] = []
  for (const content of observations) {
    if (targets.has(content) && !seen.has(content)) {
      seen.add(content)
      matched.push(content)
    }
  }
  const drafts: OperationDraft[] = matched.map((content) => ({
    type: "observation.delete",
    entityName,
    content,
  }))
  return {
    removed: observations.filter((value) => targets.has(value)).length,
    drafts,
    remaining: observations.filter((value) => !targets.has(value)),
  }
}

/** Plan the creation drafts of every missing entity, deduplicating observations per entity. */
function planEntityCreations(
  entities: readonly Entity[],
  present: Set<string>,
  drafts: OperationDraft[],
): Entity[] {
  const created: Entity[] = []
  for (const entity of entities) {
    if (present.has(entity.name)) {
      continue
    }
    present.add(entity.name)
    // Upstream 2.2.4 stores a repeated observation within one created entity once.
    const observations = [...new Set(entity.observations)]
    created.push({ name: entity.name, entityType: entity.entityType, observations })
    drafts.push({ type: "entity.create", name: entity.name, entityType: entity.entityType })
    observationAddDrafts(drafts, entity.name, observations)
  }
  return created
}

/** Whether a cached shard still holds every operation it previously applied. */
function retainsApplied(
  saved: { readonly appliedIds: Iterable<string> },
  snapshot: ShardSnapshot,
): boolean {
  const currentIds = new Set(snapshot.ops.map((op) => op.id))
  for (const id of saved.appliedIds) {
    if (!currentIds.has(id)) {
      return false
    }
  }
  return true
}

/**
 * Plan the additions of one request against the running known-content sets. Like the
 * official server, a content the entity already holds is skipped, and a content
 * repeated within one request is added once. A new content is written at slot 0: it
 * is absent from the fold, so no occurrence of it can be live.
 */
function planAdditions(
  entity: Entity,
  input: ObservationInput,
  known: Map<string, Set<string>>,
  drafts: OperationDraft[],
): AddedObservations {
  let present = known.get(input.entityName)
  if (present === undefined) {
    present = new Set(entity.observations)
    known.set(input.entityName, present)
  }
  const added: string[] = []
  for (const content of input.contents) {
    if (present.has(content)) {
      continue
    }
    present.add(content)
    added.push(content)
    drafts.push({ type: "observation.add", entityName: input.entityName, content })
  }
  return { entityName: input.entityName, addedObservations: added }
}

/**
 * Queue one `observation.add` per occurrence, each at its own slot, so a content
 * repeated in the list stays as many distinct elements as it was written with.
 */
function observationAddDrafts(
  drafts: OperationDraft[],
  entityName: string,
  observations: readonly string[],
): void {
  const slots = new Map<string, number>()
  for (const content of observations) {
    const slot = slots.get(content) ?? 0
    slots.set(content, slot + 1)
    drafts.push({ type: "observation.add", entityName, content, slot })
  }
}

/** Queue the tombstones removing an entity and all its observations. */
function tombstoneEntityDrafts(
  drafts: OperationDraft[],
  entityName: string,
  observations: readonly string[],
): void {
  for (const content of new Set(observations)) {
    drafts.push({ type: "observation.delete", entityName, content })
  }
  drafts.push({ type: "entity.delete", name: entityName })
}

/** Repoint every relation touching one entity onto another in the working list. */
function repointIncidentRelations(
  drafts: OperationDraft[],
  relations: Relation[],
  fromName: string,
  toName: string,
): void {
  for (const [index, relation] of relations.entries()) {
    if (relation.from !== fromName && relation.to !== fromName) {
      continue
    }
    drafts.push({ type: "relation.delete", ...relation })
    const repointed = {
      from: relation.from === fromName ? toName : relation.from,
      to: relation.to === fromName ? toName : relation.to,
      relationType: relation.relationType,
    }
    relations[index] = repointed
    drafts.push({ type: "relation.add", ...repointed })
  }
}

/**
 * The drafts of a rename: tombstone the old entity together with its observations
 * (so a later re-creation of the old name cannot revive them) and repoint every
 * incident relation to the new endpoint. The additive counterpart — the new
 * entity and its observations — is queued by the caller. The repointed relation
 * replaces the old one in `relations`, the working list, so a later entry of the
 * same batch sees the endpoint it just moved.
 */
function renameDrafts(
  drafts: OperationDraft[],
  entity: Entity,
  newName: string,
  relations: Relation[],
): void {
  tombstoneEntityDrafts(drafts, entity.name, entity.observations)
  repointIncidentRelations(drafts, relations, entity.name, newName)
}

/**
 * Plan one entity update against the working view: a rename queues the tombstone
 * drafts and the additive ones, a type-only change queues a new `entity.create`
 * (the fold reads an entity's type from the latest create), and both update the
 * working view so a later entry of the batch sees the result.
 */
function planEntityUpdate(
  input: UpdateEntityInput,
  relations: Relation[],
  working: Map<string, Entity>,
  drafts: OperationDraft[],
  metadata: MutableMetadata,
): UpdatedEntity {
  const entity = working.get(input.name)
  if (entity === undefined) {
    return { name: input.name, updated: false, reason: "entity not found" }
  }
  const newName = input.newName ?? input.name
  const entityType = input.entityType ?? entity.entityType
  const renamed = newName !== input.name
  if (renamed && working.has(newName)) {
    return { name: input.name, updated: false, reason: `entity "${newName}" already exists` }
  }
  if (renamed) {
    renameDrafts(drafts, entity, newName, relations)
  } else if (entityType === entity.entityType) {
    return { name: input.name, entityType, updated: true }
  }
  drafts.push({ type: "entity.create", name: newName, entityType })
  if (renamed) {
    observationAddDrafts(drafts, newName, entity.observations)
    for (const content of new Set(entity.observations)) {
      metadataCopyDrafts(metadata, input.name, content, newName, content, drafts)
    }
    drafts.push({ type: "entity.alias", alias: input.name, target: newName })
  }
  working.delete(input.name)
  working.set(newName, { name: newName, entityType, observations: [...entity.observations] })
  return {
    name: input.name,
    ...(renamed ? { renamedTo: newName } : {}),
    entityType,
    updated: true,
  }
}

/** Relation types touched by the relation operations in one committed draft batch. */
function relationTypesInDrafts(drafts: readonly OperationDraft[]): string[] {
  const types = new Set<string>()
  for (const draft of drafts) {
    if (draft.type === "relation.add" || draft.type === "relation.delete") {
      types.add(draft.relationType)
    }
  }
  return [...types]
}

/**
 * Plan one relation update: verify the old key is present and the new endpoints
 * exist, then queue the tombstone of the old key and the add of the new one (a
 * no-op change queues nothing), updating the working set.
 */
function planRelationUpdate(
  input: UpdateRelationInput,
  names: ReadonlySet<string>,
  working: Map<string, Relation>,
  drafts: OperationDraft[],
): UpdatedRelation {
  const current = { from: input.from, to: input.to, relationType: input.relationType }
  if (!working.has(relationKey(current))) {
    return { ...current, updated: false, reason: "relation not found" }
  }
  const target = {
    from: input.newFrom ?? input.from,
    to: input.newTo ?? input.to,
    relationType: input.newRelationType ?? input.relationType,
  }
  const missing = [target.from, target.to].find((name) => !names.has(name))
  if (missing !== undefined) {
    return { ...current, updated: false, reason: `entity "${missing}" not found` }
  }
  if (relationKey(target) !== relationKey(current)) {
    working.delete(relationKey(current))
    working.set(relationKey(target), target)
    drafts.push({ type: "relation.delete", ...current })
    drafts.push({ type: "relation.add", ...target })
  }
  return { ...current, updated: true }
}

/** The slice a read asked for; an absent limit means everything from the offset. */
function page<T>(entities: readonly T[], options: PageOptions): T[] {
  const offset = options.offset ?? 0
  return options.limit === undefined
    ? entities.slice(offset)
    : entities.slice(offset, offset + options.limit)
}

/** Plan one observation replacement: tombstone the old content, add the new one once. */
function planObservationUpdate(
  input: ObservationUpdateInput,
  working: Map<string, Set<string>>,
  drafts: OperationDraft[],
  metadata: MutableMetadata,
): UpdatedObservation {
  const result = (updated: boolean, reason?: string): UpdatedObservation => ({
    entityName: input.entityName,
    oldContent: input.oldContent,
    newContent: input.newContent,
    updated,
    ...(reason === undefined ? {} : { reason }),
  })
  const present = working.get(input.entityName)
  if (present === undefined) {
    return result(false, "entity not found")
  }
  if (input.oldContent === input.newContent) {
    return present.has(input.oldContent) ? result(true) : result(false, "observation not found")
  }
  if (!present.has(input.oldContent)) {
    return result(false, "observation not found")
  }
  const targetAlreadyPresent = present.has(input.newContent)
  const targetHasMetadata = metadata.get(input.entityName)?.get(input.newContent) !== undefined
  present.delete(input.oldContent)
  drafts.push({
    type: "observation.delete",
    entityName: input.entityName,
    content: input.oldContent,
  })
  if (!targetAlreadyPresent) {
    present.add(input.newContent)
    drafts.push({
      type: "observation.add",
      entityName: input.entityName,
      content: input.newContent,
      slot: 0,
    })
  }
  if (!targetAlreadyPresent || !targetHasMetadata) {
    metadataCopyDrafts(
      metadata,
      input.entityName,
      input.oldContent,
      input.entityName,
      input.newContent,
      drafts,
    )
  }
  return result(true)
}

/** Plan one merge: union the observations, repoint the relations, tombstone the source. */
function planMerge(
  input: MergeEntitiesInput,
  relations: Relation[],
  working: Map<string, Entity>,
  drafts: OperationDraft[],
  metadata: MutableMetadata,
): MergedEntity {
  const failed = (reason: string): MergedEntity => ({
    from: input.from,
    into: input.into,
    merged: false,
    reason,
  })
  if (input.from === input.into) {
    return failed("an entity cannot be merged into itself")
  }
  const from = working.get(input.from)
  if (from === undefined) {
    return failed("entity not found")
  }
  const into = working.get(input.into)
  if (into === undefined) {
    return failed(`entity "${input.into}" not found`)
  }
  const present = new Set(into.observations)
  const added: string[] = []
  for (const content of from.observations) {
    if (present.has(content)) {
      continue
    }
    present.add(content)
    added.push(content)
  }
  repointIncidentRelations(drafts, relations, input.from, input.into)
  tombstoneEntityDrafts(drafts, input.from, from.observations)
  observationAddDrafts(drafts, input.into, added)
  for (const content of new Set(from.observations)) {
    if (added.includes(content) || metadata.get(input.into)?.get(content) === undefined) {
      metadataCopyDrafts(metadata, input.from, content, input.into, content, drafts)
    }
  }
  drafts.push({ type: "entity.alias", alias: input.from, target: input.into })
  working.delete(input.from)
  working.set(input.into, {
    name: input.into,
    entityType: into.entityType,
    observations: [...into.observations, ...added],
  })
  return { from: input.from, into: input.into, merged: true }
}

/**
 * The nine memory operations over an append-only operation log. Every mutation
 * reads the current graph, emits additive or tombstone operations, appends them
 * to the local shard and never touches shared state in place. Mutations are
 * serialized so concurrent tool calls cannot interleave drafts; reads are pure
 * and run outside the queue, and the folded graph is memoized so a read that
 * sees no change costs one backend poll.
 */
function assertNotCancelled(): void {
  const signal = currentAuthoringContext()?.signal
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : new Error("request cancelled")
  }
}

function canUseTransactions(log: OperationLog): boolean {
  return (
    typeof log.beginTransaction === "function" &&
    typeof log.commitTransaction === "function" &&
    typeof log.abortTransaction === "function"
  )
}

export class MemoryGraph {
  private readonly log: OperationLog
  private readonly metrics: Metrics | undefined
  private readonly compactAfter: number
  private readonly compactBytes: number
  private readonly collection: (() => Promise<CollectionGuard | undefined>) | undefined
  private uncompacted = 0
  private baselineBytes: number | undefined
  private nextAttemptAt = 0
  private backoffMs = 0
  /** A pass that lost its race is due again once the backoff allows, whatever the signals say. */
  private retryDue = false
  private queue: Promise<unknown> = Promise.resolve()
  private maintenanceQueue: Promise<unknown> = Promise.resolve()
  private cached: { readonly ops: Operation[]; readonly graph: KnowledgeGraph } | undefined
  private foldCache: FoldCache | undefined
  private lastView: { readonly ops: readonly Operation[]; readonly view: GraphView } | undefined
  private readonly bm25Indexes = new WeakMap<readonly Operation[], Bm25Index>()
  private readonly versionsCache = new WeakMap<
    readonly Operation[],
    {
      readonly entities: Map<string, string>
      readonly observations: Map<string, string>
      readonly relations: Map<string, string>
    }
  >()
  private readonly checkpoint: CheckpointStore | undefined
  private checkpointPending = false
  private checkpointPendingSince: number | undefined
  private envOption: NodeJS.ProcessEnv | undefined
  private sourceEnvOption: NodeJS.ProcessEnv | undefined
  private readonly scopeOption: string
  private activeWrite: ActiveWriteState | undefined

  constructor(log: OperationLog, metrics?: Metrics, options: MemoryGraphOptions = {}) {
    this.log = log
    this.metrics = metrics
    this.compactAfter = options.compactAfter ?? 0
    this.compactBytes = options.compactBytes ?? 0
    this.collection = options.collection
    this.checkpoint = options.checkpoint
    this.envOption = options.env
    this.sourceEnvOption = options.sourceEnv
    this.scopeOption = options.scope ?? "default"
  }

  /** Environment and identity accessors for health, about and export markers. */
  get env(): NodeJS.ProcessEnv {
    return this.envOption ?? process.env
  }

  /** Original source environment, for settings migration warnings. */
  get sourceEnv(): NodeJS.ProcessEnv {
    return this.sourceEnvOption ?? process.env
  }

  /** Adopt reloaded environment policy (retention, blob limits) without rebuilding the graph. */
  updateEnvironment(env: NodeJS.ProcessEnv, sourceEnv?: NodeJS.ProcessEnv): void {
    this.envOption = env
    if (sourceEnv !== undefined) {
      this.sourceEnvOption = sourceEnv
    }
  }

  get scope(): string {
    return this.scopeOption
  }

  get storeBackend(): SyncBackend | undefined {
    return (this.log as { storeBackend?: SyncBackend }).storeBackend
  }

  get checkpointStore(): CheckpointStore | undefined {
    return this.checkpoint
  }

  /** True when the derived checkpoint lags the in-memory fold. */
  get checkpointDirty(): boolean {
    return this.checkpointPending
  }

  /** How long the derived checkpoint has been waiting for a flush. */
  get checkpointDirtyMs(): number | undefined {
    return this.checkpointPendingSince === undefined
      ? undefined
      : Math.max(0, Date.now() - this.checkpointPendingSince)
  }

  /** The node id this graph authors operations as, when known. */
  get nodeId(): string | undefined {
    return this.log.nodeId
  }

  /**
   * Run one write through the shared transaction wrapper: optional dry-run preview,
   * actor/scope idempotency lookup and one closed append batch with additive `tx`
   * tags. Nested write methods join the active transaction.
   */
  private async writeTransaction<T>(options: WriteOptions, action: () => Promise<T>): Promise<T> {
    const staged = currentAuthoringContext()?.stagedWrite
    if (
      staged !== undefined &&
      staged.log === this.log &&
      this.activeWrite !== undefined &&
      this.activeWrite.id === staged.id
    ) {
      return action()
    }
    return this.run(() => this.executeWriteTransaction(options, action))
  }

  private resolveWriteIdempotency(options: WriteOptions): WriteIdempotencyScope | undefined {
    const key = nonEmptyTrimmed(options.idempotencyKey)
    if (options.idempotencyKey !== undefined && key === undefined) {
      throw new Error("idempotencyKey must be a non-empty string")
    }
    if (key !== undefined && key.length > 256) {
      throw new Error("idempotencyKey must be at most 256 characters")
    }
    if (key === undefined) {
      return undefined
    }
    return {
      key,
      actor: options.actor ?? actorIdentity(currentAuthoringContext()?.actor),
      scope: this.scope,
      requestHash: canonicalDigest(options.request ?? null),
    }
  }

  private async lookupIdempotency(
    idempotency: WriteIdempotencyScope,
  ): Promise<{ readonly requestHash: string; readonly result?: unknown } | undefined> {
    const state = foldState(await this.log.read())
    return state.idempotency.get(idempotencyRecordKey(idempotency))
  }

  private async executeWriteTransaction<T>(
    options: WriteOptions,
    action: () => Promise<T>,
  ): Promise<T> {
    const dryRun = options.dryRun === true
    const idempotency = this.resolveWriteIdempotency(options)
    if (idempotency !== undefined) {
      const existing = await this.lookupIdempotency(idempotency)
      if (existing !== undefined) {
        if (existing.requestHash !== idempotency.requestHash) {
          throw new IdempotencyConflictError(idempotency.key)
        }
        return existing.result as T
      }
    }
    const txId = randomUUID()
    const canTransaction = canUseTransactions(this.log)
    if (canTransaction) {
      await this.log.beginTransaction?.(txId)
    }
    const active: ActiveWriteState = { id: txId, dryRun, canTransaction, draftCount: 0 }
    this.activeWrite = active
    const rollbackActions = currentAuthoringContext()?.rollbackActions ?? []
    try {
      const result = await this.withWriteContext(txId, action)
      if (dryRun) {
        await this.abortWriteTransaction(canTransaction, rollbackActions)
        return result
      }
      return await this.completeWriteTransaction(
        txId,
        canTransaction,
        idempotency,
        active,
        result,
        rollbackActions,
      )
    } catch (error) {
      await this.abortWriteTransaction(canTransaction, rollbackActions)
      throw error
    } finally {
      this.activeWrite = undefined
    }
  }

  private async withWriteContext<T>(txId: string, action: () => Promise<T>): Promise<T> {
    const context = currentAuthoringContext()
    return withAuthoringContext(
      {
        ...(context ?? {}),
        stagedWrite: { log: this.log, id: txId },
      },
      action,
    )
  }

  private async completeWriteTransaction<T>(
    txId: string,
    canTransaction: boolean,
    idempotency: WriteIdempotencyScope | undefined,
    active: ActiveWriteState,
    result: T,
    rollbackActions: (() => Promise<void> | void)[],
  ): Promise<T> {
    if (canTransaction) {
      const record: IdempotencyRecord | undefined =
        idempotency === undefined
          ? undefined
          : {
              ...idempotency,
              result: storableResult(result),
              txId,
              createdAt: new Date().toISOString(),
            }
      await this.log.commitTransaction?.({
        txId,
        ...(record === undefined ? {} : { idempotency: record }),
      })
    }
    this.noteAppended(active.draftCount)
    rollbackActions.length = 0
    return result
  }

  private async abortWriteTransaction(
    canTransaction: boolean,
    rollbackActions: (() => Promise<void> | void)[],
  ): Promise<void> {
    if (canTransaction) {
      this.log.abortTransaction?.()
    }
    await this.rollbackWriteActions(rollbackActions)
  }

  private async rollbackWriteActions(
    rollbackActions: (() => Promise<void> | void)[],
  ): Promise<void> {
    for (const rollback of rollbackActions.splice(0).reverse()) {
      try {
        await rollback()
      } catch (rollbackError) {
        warn(`rollback failed: ${describe(rollbackError)}`)
      }
    }
  }

  /** Run a composite extension write (single action or batch) through one transaction. */
  async runWrite<T>(options: WriteOptions, action: () => Promise<T>): Promise<T> {
    return this.writeTransaction(options, action)
  }

  /** Account for appended drafts; the checkpoint is flushed lazily later. */
  private noteAppended(count: number): void {
    if (count <= 0) {
      return
    }
    this.uncompacted += count
    this.metrics?.counter("noonien_mcp_ops_appended_total", "Operations appended", count)
    if (this.checkpoint !== undefined) {
      this.markCheckpointDirty()
    }
  }

  private markCheckpointDirty(): void {
    if (this.checkpoint === undefined) {
      return
    }
    if (!this.checkpointPending) {
      this.checkpointPendingSince = Date.now()
    }
    this.checkpointPending = true
  }

  /** Flush the derived checkpoint on the maintenance/shutdown cadence, never on a write response. */
  async flushCheckpoint(): Promise<void> {
    if (this.checkpoint === undefined || !this.checkpointPending) {
      return
    }
    await this.currentGraph()
    const cache = this.foldCache
    if (cache?.incrementalSafe) {
      await this.persistCheckpoint(cache)
    }
  }

  /**
   * Append the drafts. Maintenance is **not** part of the write: a pass waits for the
   * timer (or the startup attempt) and never sits in front of the next mutation.
   */
  private async commit(drafts: readonly OperationDraft[]): Promise<void> {
    if (currentAuthoringContext()?.signal?.aborted === true) {
      throw new Error("request cancelled before commit")
    }
    if (drafts.length > 0) {
      await assertQuotaForDrafts(this, drafts)
    }
    if (this.activeWrite !== undefined) {
      if (this.activeWrite.dryRun && !this.activeWrite.canTransaction) {
        return
      }
      await this.log.append(drafts)
      this.activeWrite.draftCount += drafts.length
      return
    }
    await this.log.append(drafts)
    this.noteAppended(drafts.length)
  }

  /** Append raw drafts through the serialized write queue (F18/F25/F28/F35 helpers). */
  async appendDrafts(drafts: readonly OperationDraft[], options: WriteOptions = {}): Promise<void> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "appendDrafts", drafts } },
      () => this.commit(drafts),
    )
  }

  /** Append drafts atomically after checking F24 preconditions in the same write turn. */
  async appendDraftsWithPreconditions(
    specs: readonly PreconditionSpec[],
    drafts: readonly OperationDraft[],
    options: WriteOptions = {},
  ): Promise<void> {
    return this.writeTransaction(
      {
        ...options,
        request: options.request ?? { action: "appendDraftsWithPreconditions", specs, drafts },
      },
      async () => {
        await this.checkPreconditions(specs)
        await this.commit(drafts)
      },
    )
  }

  /** True when a pass is due: a failed one still owed, enough appends, or enough growth. */
  private passDue(size: number): boolean {
    if (this.retryDue) {
      return true
    }
    if (this.compactAfter > 0 && this.uncompacted >= this.compactAfter) {
      return true
    }
    if (this.compactBytes <= 0) {
      return false
    }
    const baseline = this.baselineBytes
    return baseline === undefined ? size >= this.compactBytes : size - baseline >= this.compactBytes
  }

  /**
   * Run a maintenance pass when one is due — by appended operations or by shard growth —
   * and not earlier than the backoff allows. The first call is the server's startup
   * attempt: a shard already larger than the byte threshold is maintained even though this
   * process has not grown it, because a stdio session may close before the timer fires.
   */
  async maintain(): Promise<void> {
    const result = this.maintenanceQueue.then(
      () => this.maintainNow(),
      () => this.maintainNow(),
    )
    this.maintenanceQueue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async maintainNow(): Promise<void> {
    // Retention and purge acknowledgement write through the graph's queue themselves,
    // so they run outside `this.run` to avoid waiting on the pass that called them.
    const { applyPendingPurgeMarkers, enforceRetentionForGraph } = await import("../forget.js")
    await applyPendingPurgeMarkers(this.env).catch(() => undefined)
    if (nonEmptyTrimmed(this.env["NOONIEN_RETENTION"]) === "enforce") {
      await enforceRetentionForGraph(this, this.env).catch(() => undefined)
    }
    return this.run(async () => {
      await this.flushCheckpoint()
      const now = Date.now()
      if (now < this.nextAttemptAt) {
        this.metrics?.counter("noonien_mcp_compaction_skipped_total", "Compaction passes skipped")
        return
      }
      const size = await this.log.ownShardSize()
      // Judged before the baseline is taken: on the startup attempt there is no baseline
      // yet, and the shard's absolute size is what decides whether it is over the threshold.
      const due = this.passDue(size)
      if (this.baselineBytes === undefined) {
        this.baselineBytes = size
      }
      if (!due) {
        return
      }
      try {
        const guard = this.collection === undefined ? undefined : await this.collection()
        if (guard === undefined) {
          await this.log.compact()
        } else {
          await this.log.gc(guard)
        }
        this.uncompacted = 0
        this.baselineBytes = await this.log.ownShardSize()
        this.backoffMs = 0
        this.nextAttemptAt = 0
        this.retryDue = false
      } catch (error) {
        // Maintenance is an optimisation, not part of a mutation: a concurrent
        // writer that keeps winning the compare-and-swap must not fail a write
        // that already succeeded, and the next attempt waits longer. It is due
        // again once that wait is over even if the size has not moved, or a pass
        // that failed at startup would never be retried.
        this.retryDue = true
        this.backoffMs = Math.min(
          Math.max(this.backoffMs * 2, COMPACTION_BACKOFF_MS),
          COMPACTION_MAX_BACKOFF_MS,
        )
        this.nextAttemptAt = Date.now() + this.backoffMs
        this.metrics?.counter("noonien_mcp_compaction_failed_total", "Failed compactions")
        warn(`compaction failed: ${describe(error)}; next attempt in ${this.backoffMs} ms`)
      }
    })
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation)
    this.queue = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  /** Record one full fold's count and duration in the shared metrics. */
  private recordFoldMetric(startedAt: number): void {
    this.metrics?.counter("noonien_mcp_folds_total", "Folds performed")
    this.metrics?.gauge(
      "noonien_mcp_fold_seconds",
      "Duration of the last fold",
      (performance.now() - startedAt) / 1000,
    )
  }

  /**
   * The folded graph, incrementally updated from the per-shard snapshots (F4)
   * and backed by `state/<node>/checkpoint.json`. A shard-set change, a
   * compaction generation change, a content rewrite that lost an applied
   * operation, a corrupt/older-schema checkpoint or a missing one falls back to
   * one full fold and writes a fresh checkpoint. Append-only changes and
   * out-of-order HLC arrivals apply only the new operations because the fold is
   * a per-element maximum.
   */
  private async currentGraph(): Promise<KnowledgeGraph> {
    assertNotCancelled()
    const snapshotSource =
      this.log.hasStagedTransaction?.() === true ? undefined : this.log.snapshots
    if (snapshotSource === undefined) {
      return this.currentGraphWithoutSnapshots()
    }
    const snapshots = await snapshotSource.call(this.log)
    const existing = this.foldCache
    if (existing !== undefined && sameShardSet(existing, snapshots)) {
      const graph = await this.applyCachedFold(existing, snapshots)
      if (graph !== undefined) {
        return graph
      }
    }
    const fromCheckpoint = await this.currentGraphFromCheckpoint(snapshots)
    if (fromCheckpoint !== undefined) {
      return fromCheckpoint
    }
    return this.fullFold(snapshots)
  }

  private async currentGraphWithoutSnapshots(): Promise<KnowledgeGraph> {
    const ops = await this.log.read()
    const cached = this.cached
    if (cached !== undefined && cached.ops === ops) {
      return cached.graph
    }
    const start = performance.now()
    const graph = foldOperations(ops)
    this.recordFoldMetric(start)
    this.cached = { ops, graph }
    return graph
  }

  private async applyCachedFold(
    cache: FoldCache,
    snapshots: readonly ShardSnapshot[],
    onReady?: () => void,
  ): Promise<KnowledgeGraph | undefined> {
    const updated = await this.applyIncremental(cache, snapshots)
    if (updated === undefined) {
      return undefined
    }
    onReady?.()
    if (updated.changed) {
      cache.graph = cache.state.graph()
    }
    if (updated.changed || updated.metadataChanged) {
      this.markCheckpointDirty()
    }
    return cache.graph
  }

  private async currentGraphFromCheckpoint(
    snapshots: readonly ShardSnapshot[],
  ): Promise<KnowledgeGraph | undefined> {
    if (this.checkpoint === undefined) {
      return undefined
    }
    const loaded = await this.checkpoint.load()
    if (loaded === undefined) {
      return undefined
    }
    const fromCheckpoint = this.restoreCheckpoint(loaded, snapshots)
    if (fromCheckpoint === undefined) {
      return undefined
    }
    return this.applyCachedFold(fromCheckpoint, snapshots, () => {
      this.foldCache = fromCheckpoint
    })
  }

  private async fullFold(snapshots: readonly ShardSnapshot[]): Promise<KnowledgeGraph> {
    // Full fold: the operation set is the merged, deduplicated read.
    const ops = await this.log.read()
    const start = performance.now()
    const state = foldState(ops)
    const graph = state.graph()
    this.recordFoldMetric(start)
    const cache = foldCacheFor(state, graph, ops, snapshots)
    this.foldCache = cache
    if (cache.incrementalSafe) {
      this.markCheckpointDirty()
    }
    return graph
  }

  /** Reconstruct the incremental cache from a validated checkpoint payload. */
  private restoreCheckpoint(
    data: CheckpointData,
    snapshots: readonly ShardSnapshot[],
  ): FoldCache | undefined {
    if (data.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) {
      return undefined
    }
    if (data.shards.length !== snapshots.length) {
      return undefined
    }
    if (!snapshotsIncrementallySafe(snapshots)) {
      return undefined
    }
    const recorded = new Map(data.shards.map((shard) => [shard.name, shard]))
    for (const snapshot of snapshots) {
      const saved = recorded.get(snapshot.name)
      if (saved === undefined || saved.generation !== snapshot.generation) {
        return undefined
      }
      if (saved.maxSeq > snapshot.maxSeq) {
        return undefined
      }
      if (!retainsApplied(saved, snapshot)) {
        return undefined
      }
    }
    let state: FoldState
    try {
      state = deserializeFold(data.fold)
    } catch {
      return undefined
    }
    const shards = new Map<string, ShardFoldState>()
    const shardOps = new Map<string, readonly Operation[]>()
    for (const snapshot of snapshots) {
      const saved = recorded.get(snapshot.name)
      if (saved === undefined) {
        return undefined
      }
      shards.set(snapshot.name, {
        token: saved.token,
        size: saved.size,
        generation: saved.generation,
        maxSeq: saved.maxSeq,
        appliedIds: new Set(saved.appliedIds),
      })
      shardOps.set(snapshot.name, snapshot.ops)
    }
    return {
      state,
      graph: state.graph(),
      shards,
      shardOps,
      incrementalSafe: snapshotsIncrementallySafe(snapshots),
    }
  }

  /**
   * Apply only the operations not yet in the cache. Returns undefined when the
   * cache must be invalidated (a compaction/generation change or a shard whose
   * previously applied operation disappeared).
   */
  private async applyIncremental(
    cache: FoldCache,
    snapshots: readonly ShardSnapshot[],
  ): Promise<{ readonly changed: boolean; readonly metadataChanged: boolean } | undefined> {
    // Validate every shard before mutating the state, so a later invalid shard
    // never leaves a half-applied cache behind.
    const pending = collectIncrementalPending(cache, snapshots)
    if (pending === undefined) {
      return undefined
    }
    if (pending.length === 0) {
      return { changed: false, metadataChanged: false }
    }
    if (!cache.incrementalSafe) {
      return undefined
    }
    if (hasIncompleteAddedTransaction(snapshots, pending)) {
      return undefined
    }
    const changed = applyPendingIncremental(cache, pending)
    if (changed) {
      this.metrics?.counter("noonien_mcp_folds_total", "Folds performed")
    }
    return { changed, metadataChanged: true }
  }

  private async persistCheckpoint(cache: FoldCache): Promise<boolean> {
    if (this.checkpoint === undefined) {
      return true
    }
    const shards: ShardCheckpoint[] = [...cache.shards.entries()]
      .sort(([left], [right]) => compareStrings(left, right))
      .map(([name, saved]) => ({
        name,
        token: saved.token,
        size: saved.size,
        generation: saved.generation,
        maxSeq: saved.maxSeq,
        appliedIds: [...saved.appliedIds],
      }))
    const data: CheckpointData = {
      schemaVersion: CHECKPOINT_SCHEMA_VERSION,
      shards,
      fold: serializeFold(cache.state),
    }
    try {
      await this.checkpoint.save(data)
      this.checkpointPending = false
      this.checkpointPendingSince = undefined
      return true
    } catch (error) {
      warn(`checkpoint flush failed: ${describe(error)}`)
      return false
    }
  }

  async createEntities(entities: readonly Entity[], options: WriteOptions = {}): Promise<Entity[]> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "create_entities", entities } },
      async () => {
        const graph = await this.currentGraph()
        const present = new Set(graph.entities.map((entity) => entity.name))
        const drafts: OperationDraft[] = []
        const created = planEntityCreations(entities, present, drafts)
        await this.commit(drafts)
        return created
      },
    )
  }

  /**
   * Import a parsed knowledge graph as one atomic append: missing entities are
   * created, relations whose endpoints exist are created, and present elements
   * are skipped. Used by both `noonien import` and `memoryFilePath` auto-import.
   */
  async importGraph(
    source: KnowledgeGraph,
    options: WriteOptions = {},
  ): Promise<{
    entities: Entity[]
    relations: Relation[]
    skippedRelations: { missingEndpoint: number; existing: number }
  }> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "import_graph", source } },
      async () => {
        const graph = await this.currentGraph()
        const present = new Set(graph.entities.map((entity) => entity.name))
        const drafts: OperationDraft[] = []
        const createdEntities = planEntityCreations(source.entities, present, drafts)
        const existingRelations = new Set(graph.relations.map(relationKey))
        const createdRelations: Relation[] = []
        const skippedRelations = { missingEndpoint: 0, existing: 0 }
        for (const relation of source.relations) {
          const key = relationKey(relation)
          if (existingRelations.has(key)) {
            skippedRelations.existing += 1
            continue
          }
          if (!present.has(relation.from) || !present.has(relation.to)) {
            skippedRelations.missingEndpoint += 1
            continue
          }
          existingRelations.add(key)
          createdRelations.push({ ...relation })
          drafts.push({
            type: "relation.add",
            from: relation.from,
            to: relation.to,
            relationType: relation.relationType,
          })
        }
        await this.commit(drafts)
        return { entities: createdEntities, relations: createdRelations, skippedRelations }
      },
    )
  }

  async createRelations(
    relations: readonly Relation[],
    options: WriteOptions = {},
  ): Promise<Relation[]> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "create_relations", relations } },
      async () => {
        const graph = await this.currentGraph()
        const names = new Set(graph.entities.map((entity) => entity.name))
        for (const relation of relations) {
          if (!names.has(relation.from)) {
            throw new Error(`Entity with name ${relation.from} not found`)
          }
          if (!names.has(relation.to)) {
            throw new Error(`Entity with name ${relation.to} not found`)
          }
        }
        const existing = new Set(graph.relations.map(relationKey))
        const created: Relation[] = []
        const drafts: OperationDraft[] = []
        for (const relation of relations) {
          const key = relationKey(relation)
          if (existing.has(key)) {
            continue
          }
          existing.add(key)
          created.push({ ...relation })
          drafts.push({
            type: "relation.add",
            from: relation.from,
            to: relation.to,
            relationType: relation.relationType,
          })
        }
        await this.commit(drafts)
        return created
      },
    )
  }

  async addObservations(
    observations: readonly ObservationInput[],
    options: WriteOptions = {},
  ): Promise<AddedObservations[]> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "add_observations", observations } },
      async () => {
        const graph = await this.currentGraph()
        const byName = new Map(graph.entities.map((entity) => [entity.name, entity]))
        const known = new Map<string, Set<string>>()
        const drafts: OperationDraft[] = []
        const results = observations.map((input) => {
          const entity = byName.get(input.entityName)
          if (entity === undefined) {
            throw new Error(`Entity with name ${input.entityName} not found`)
          }
          return planAdditions(entity, input, known, drafts)
        })
        await this.commit(drafts)
        return results
      },
    )
  }

  /**
   * Rename an entity, change its type, or both — as additive and tombstone
   * operations only. A rename tombstones the old name and its observations,
   * creates the new one with the same observations and repoints every incident
   * relation, so the graph is never mutated in place and the rename is one
   * append. A rename onto an existing name is refused instead of silently
   * merging the two entities; an unknown name is reported, not thrown, so a
   * batch keeps its other entries.
   */
  /** F24: verify graph versions inside the serialized write queue, before any draft. */
  async checkPreconditions(specs: readonly PreconditionSpec[]): Promise<void> {
    if (specs.length === 0) {
      return
    }
    const view = await this.readView()
    const versions = this.graphVersionsOfView(view)
    for (const spec of specs) {
      const { actual, current } = preconditionTarget(spec, view, versions)
      if (actual !== spec.expected) {
        throw preconditionError(spec, actual, current)
      }
    }
  }

  async updateEntities(
    inputs: readonly UpdateEntityInput[],
    onRelations?: (relationTypes: readonly string[]) => void,
    options: WriteOptions = {},
  ): Promise<UpdateEntitiesResult> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "update_entities", entities: inputs } },
      async () => {
        await this.checkPreconditions(
          inputs.flatMap((input) =>
            input.version === undefined
              ? []
              : [{ kind: "entity" as const, name: input.name, expected: input.version }],
          ),
        )
        const graph = await this.currentGraph()
        const metadata = mutableMetadata(foldState(await this.log.read()))
        // A working view so the entries of one batch see each other's effect and a
        // collision with a name another entry just vacated is still detected.
        const working = new Map(graph.entities.map((entity) => [entity.name, entity]))
        const relations = [...graph.relations]
        const drafts: OperationDraft[] = []
        let changed = false
        const results = inputs.map((input) => {
          const opening = drafts.length
          const result = planEntityUpdate(input, relations, working, drafts, metadata)
          if (drafts.length > opening) {
            changed = true
          }
          return result
        })
        await this.commit(drafts)
        onRelations?.(relationTypesInDrafts(drafts))
        return { results, changed }
      },
    )
  }

  /**
   * Change a relation's type or its endpoints. A relation is a set element keyed
   * by `(from, to, relationType)`, so an edit is a tombstone of the old key plus
   * an add of the new one; the endpoints must exist, as they must for a creation.
   * An unknown relation or missing endpoint is reported, not thrown, so a batch
   * keeps its other entries.
   */
  async updateRelations(
    inputs: readonly UpdateRelationInput[],
    options: WriteOptions = {},
  ): Promise<UpdateRelationsResult> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "update_relations", relations: inputs } },
      async () => {
        await this.checkPreconditions(
          inputs.flatMap((input) =>
            input.version === undefined
              ? []
              : [
                  {
                    kind: "relation" as const,
                    from: input.from,
                    to: input.to,
                    relationType: input.relationType,
                    expected: input.version,
                  },
                ],
          ),
        )
        const graph = await this.currentGraph()
        const names = new Set(graph.entities.map((entity) => entity.name))
        const working = new Map(
          graph.relations.map((relation) => [relationKey(relation), relation]),
        )
        const drafts: OperationDraft[] = []
        let changed = false
        const results = inputs.map((input) => {
          const opening = drafts.length
          const result = planRelationUpdate(input, names, working, drafts)
          if (drafts.length > opening) {
            changed = true
          }
          return result
        })
        await this.commit(drafts)
        return { results, changed }
      },
    )
  }

  async deleteEntities(
    entityNames: readonly string[],
    preconditions: readonly PreconditionSpec[] = [],
    onRelations?: (relationTypes: readonly string[]) => void,
    options: WriteOptions = {},
  ): Promise<DeleteEntitiesResult> {
    return this.writeTransaction(
      {
        ...options,
        request: options.request ?? {
          action: "delete_entities",
          entityNames,
          preconditions,
        },
      },
      async () => {
        await this.checkPreconditions(preconditions)
        const graph = await this.currentGraph()
        const present = new Set(graph.entities.map((entity) => entity.name))
        const requested = [...new Set(entityNames)]
        const deleted = requested.filter((name) => present.has(name))
        const notFound = requested.filter((name) => !present.has(name))
        const targets = new Set(deleted)
        const drafts: OperationDraft[] = []
        for (const entity of graph.entities) {
          if (targets.has(entity.name)) {
            tombstoneEntityDrafts(drafts, entity.name, entity.observations)
          }
        }
        for (const relation of graph.relations) {
          if (targets.has(relation.from) || targets.has(relation.to)) {
            drafts.push({
              type: "relation.delete",
              from: relation.from,
              to: relation.to,
              relationType: relation.relationType,
            })
          }
        }
        await this.commit(drafts)
        onRelations?.(relationTypesInDrafts(drafts))
        return { deleted, notFound }
      },
    )
  }

  async deleteObservations(
    deletions: readonly ObservationDeletionInput[],
    preconditions: readonly PreconditionSpec[] = [],
    options: WriteOptions = {},
  ): Promise<DeleteObservationsResult> {
    return this.writeTransaction(
      {
        ...options,
        request: options.request ?? {
          action: "delete_observations",
          deletions,
          preconditions,
        },
      },
      async () => {
        await this.checkPreconditions(preconditions)
        const graph = await this.currentGraph()
        const byName = new Map(graph.entities.map((entity) => [entity.name, entity]))
        // Work on copies so the memoized graph is never mutated; a second request
        // for the same entity must see the removals the first one already queued.
        const working = new Map<string, string[]>()
        const missingEntities: string[] = []
        const drafts: OperationDraft[] = []
        let deletedCount = 0
        for (const deletion of deletions) {
          const entity = byName.get(deletion.entityName)
          if (entity === undefined) {
            missingEntities.push(deletion.entityName)
            continue
          }
          const observations = working.get(entity.name) ?? [...entity.observations]
          const result = observationDeletes(entity.name, observations, deletion.observations)
          deletedCount += result.removed
          for (const draft of result.drafts) {
            drafts.push(draft)
          }
          working.set(entity.name, result.remaining)
        }
        await this.commit(drafts)
        return { deletedCount, missingEntities }
      },
    )
  }

  async deleteRelations(
    relations: readonly Relation[],
    options: WriteOptions = {},
  ): Promise<DeleteRelationsResult> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "delete_relations", relations } },
      async () => {
        const graph = await this.currentGraph()
        const present = new Set(graph.relations.map(relationKey))
        const drafts: OperationDraft[] = []
        let deletedCount = 0
        for (const relation of relations) {
          const key = relationKey(relation)
          if (!present.has(key)) {
            continue
          }
          present.delete(key)
          deletedCount += 1
          drafts.push({
            type: "relation.delete",
            from: relation.from,
            to: relation.to,
            relationType: relation.relationType,
          })
        }
        await this.commit(drafts)
        return { deletedCount }
      },
    )
  }

  /**
   * Replace one observation content with another on an entity — the edit an add and a
   * delete would need two calls for. It is content-level, like the delete it is built
   * on: every occurrence of the old content goes and the new one is added once, so
   * replacing a content with one the entity already holds only removes the old.
   */
  async updateObservations(
    inputs: readonly ObservationUpdateInput[],
    options: WriteOptions = {},
  ): Promise<UpdateObservationsResult> {
    return this.writeTransaction(
      {
        ...options,
        request: options.request ?? { action: "update_observations", updates: inputs },
      },
      async () => {
        await this.checkPreconditions(
          inputs.flatMap((input) =>
            input.version === undefined
              ? []
              : [
                  {
                    kind: "observation" as const,
                    entityName: input.entityName,
                    content: input.oldContent,
                    expected: input.version,
                  },
                ],
          ),
        )
        const graph = await this.currentGraph()
        const metadata = mutableMetadata(foldState(await this.log.read()))
        const working = new Map(
          graph.entities.map((entity) => [entity.name, new Set(entity.observations)]),
        )
        const drafts: OperationDraft[] = []
        let changed = false
        const results = inputs.map((input) => {
          const opening = drafts.length
          const result = planObservationUpdate(input, working, drafts, metadata)
          if (drafts.length > opening) {
            changed = true
          }
          return result
        })
        await this.commit(drafts)
        return { results, changed }
      },
    )
  }

  /**
   * Merge one entity into another: the union of their observations (a content the
   * target already holds is not duplicated), every incident relation of the merged
   * entity repointed to the target, and the merged entity tombstoned with its
   * observations. This is the way to combine two entities, which a rename onto an
   * existing name refuses to guess at.
   */
  async mergeEntities(
    inputs: readonly MergeEntitiesInput[],
    options: WriteOptions = {},
    onRelations?: (relationTypes: readonly string[]) => void,
  ): Promise<MergeEntitiesResult> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "merge_entities", merges: inputs } },
      async () => {
        await this.checkPreconditions(
          inputs.flatMap((input) => [
            ...(input.fromVersion === undefined
              ? []
              : [{ kind: "entity" as const, name: input.from, expected: input.fromVersion }]),
            ...(input.intoVersion === undefined
              ? []
              : [{ kind: "entity" as const, name: input.into, expected: input.intoVersion }]),
          ]),
        )
        const graph = await this.currentGraph()
        const metadata = mutableMetadata(foldState(await this.log.read()))
        const working = new Map(graph.entities.map((entity) => [entity.name, entity]))
        const relations = [...graph.relations]
        const drafts: OperationDraft[] = []
        const results = inputs.map((input): MergedEntity => {
          const start = drafts.length
          const merged = planMerge(input, relations, working, drafts, metadata)
          if (!merged.merged) {
            return { ...merged, applied: false }
          }
          const produced = drafts.slice(start)
          return {
            ...merged,
            observationsJoined: produced.filter((draft) => draft.type === "observation.add").length,
            relationsRepointed: produced.filter((draft) => draft.type === "relation.add").length,
            removedName: input.from,
            applied: options.dryRun !== true,
          }
        })
        await this.commit(drafts)
        onRelations?.(relationTypesInDrafts(drafts))
        return { results }
      },
    )
  }

  /**
   * Every element more than one author has written, with what each author left and when it
   * last touched it. The fold is last-writer-wins and resolves a concurrent write in
   * silence; this reads the operation log instead, so an agent can see the two versions
   * and settle them with `resolve_conflict`. An author is a shard, so an `import` — which
   * writes its own `<node>-import` shard — is one: its addition and a later deletion on
   * the same machine show as a conflict between those two authors.
   */
  async conflicts(): Promise<ConflictReport> {
    return this.conflictsOfView(await this.readView())
  }

  /** Conflicts computed from one already-read view (no second log scan or fold). */
  conflictsOfView(view: GraphView): ConflictReport {
    const ops = view.visibleOps
    const byKey = new Map<string, ConflictBucket>()
    for (const op of ops) {
      // Metadata operations are not graph elements and are never conflicts.
      if (!isGraphOperation(op) || op.type === "shard.compact") {
        continue
      }
      // The same group the fold and the collection reason about, so an add and a
      // content-level delete from two nodes count as one contested element.
      const key = elementGroup(op)
      const entry = byKey.get(key) ?? {
        element: describeElement(op),
        latest: new Map<string, Operation>(),
        operations: 0,
      }
      const known = entry.latest.get(op.node)
      if (known === undefined || compareOperations(op, known) > 0) {
        entry.latest.set(op.node, op)
      }
      entry.operations += 1
      byKey.set(key, entry)
    }
    const state = view.state
    const folded = view.graph
    const foldedRelations = new Set(folded.relations.map(relationKey))
    const people = new Map(folded.entities.map((entity) => [entity.name, entity]))
    const conflicts = [...byKey.entries()]
      .filter(([, entry]) => entry.latest.size > 1)
      .filter(([key, entry]) => conflictStillStands(key, entry, state, people, foldedRelations))
      .map(([, entry]) => ({
        element: entry.element,
        authors: [...entry.latest.values()]
          .map((op) => ({ node: op.node, ts: op.ts, value: opValue(op) }))
          .sort((left, right) => compareNames(left.node, right.node)),
        operations: entry.operations,
      }))
    const idempotencyConflicts = findIdempotencyConflicts(ops, state)
    return {
      conflicts,
      ...(idempotencyConflicts.length === 0 ? {} : { idempotencyConflicts }),
    }
  }

  async readGraph(options: ReadGraphOptions = {}): Promise<KnowledgeGraph> {
    assertNotCancelled()
    const graph = await this.currentGraph()
    assertNotCancelled()
    return pageGraph(graph, options)
  }

  /**
   * The graph as it stood at an HLC-physical cut (F1): the fold of every
   * operation whose HLC physical millisecond is at or below the instant,
   * independently of the current-state checkpoint.
   */
  async readGraphAsOf(asOf: Date, options: ReadGraphOptions = {}): Promise<KnowledgeGraph> {
    assertNotCancelled()
    if (Number.isNaN(asOf.getTime())) {
      throw new Error("asOf must be an ISO-8601 timestamp")
    }
    const ops = await this.log.read()
    return pageGraph(foldOperationsAt(ops, asOf.getTime()), options)
  }

  /** The graph and its visible observation metadata (F3), at now or an as-of cut. */
  async graphWithMetadata(
    asOf?: Date,
    nowMs: number = Date.now(),
  ): Promise<{ graph: KnowledgeGraph; metadata: MetadataView }> {
    if (asOf !== undefined && Number.isNaN(asOf.getTime())) {
      throw new Error("asOf must be an ISO-8601 timestamp")
    }
    const ops = await this.log.read()
    const state = foldState(ops, asOf === undefined ? {} : { cutMs: asOf.getTime() })
    return { graph: state.graph(), metadata: state.metadataView(nowMs) }
  }

  /** The visible observation metadata side map (F3). */
  async metadata(
    options: { readonly asOf?: Date | undefined; readonly nowMs?: number | undefined } = {},
  ): Promise<MetadataView> {
    return (await this.graphWithMetadata(options.asOf, options.nowMs ?? Date.now())).metadata
  }

  /** The merged operation log as read for the current fold. */
  async readOperations(): Promise<Operation[]> {
    return this.log.read()
  }

  /**
   * One current-state snapshot of the log (fold, graph and purge view), cached
   * against the merged operation array so health and search
   * share one fold instead of folding the same log repeatedly.
   */
  async readView(): Promise<GraphView> {
    const ops = await this.log.read()
    if (this.lastView?.ops === ops) {
      return this.lastView.view
    }
    const view = makeGraphView(ops)
    this.lastView = { ops, view }
    return view
  }

  /** Drop the cached fold/graph view so a long-lived metrics reader can release it. */
  releaseViewCache(): void {
    this.lastView = undefined
  }

  /** F24 graph versions from one already-read view. */
  graphVersionsOfView(view: GraphView): {
    readonly entities: Map<string, string>
    readonly observations: Map<string, string>
    readonly relations: Map<string, string>
  } {
    return this.versionsForOps(view.visibleOps)
  }

  /** F24 graph versions from an explicit operation set, for historical metadata. */
  graphVersionsOfOperations(ops: readonly Operation[]): {
    readonly entities: Map<string, string>
    readonly observations: Map<string, string>
    readonly relations: Map<string, string>
  } {
    return this.versionsForOps(ops)
  }

  private versionsForOps(ops: readonly Operation[]): {
    readonly entities: Map<string, string>
    readonly observations: Map<string, string>
    readonly relations: Map<string, string>
  } {
    const cachedVersions = this.versionsCache.get(ops)
    if (cachedVersions !== undefined) {
      return cachedVersions
    }
    const entities = new Map<string, { op: Operation }>()
    const observations = new Map<string, { op: Operation }>()
    const relations = new Map<string, { op: Operation }>()
    const setLatest = (map: Map<string, { op: Operation }>, key: string, op: Operation): void => {
      const current = map.get(key)
      if (current === undefined || compareOperations(op, current.op) > 0) {
        map.set(key, { op })
      }
    }
    for (const op of ops) {
      if (!isGraphOperation(op) || op.type === "shard.compact") {
        continue
      }
      switch (op.type) {
        case "entity.create":
        case "entity.delete":
          setLatest(entities, op.name, op)
          break
        case "observation.add":
        case "observation.delete":
          setLatest(entities, op.entityName, op)
          setLatest(observations, observationContentKey(op.entityName, op.content), op)
          break
        case "relation.add":
        case "relation.delete":
          setLatest(entities, op.from, op)
          setLatest(entities, op.to, op)
          setLatest(relations, relationKey(op), op)
          break
      }
    }
    const flatten = (map: Map<string, { op: Operation }>): Map<string, string> =>
      new Map([...map].map(([key, value]) => [key, value.op.id]))
    const result = {
      entities: flatten(entities),
      observations: flatten(observations),
      relations: flatten(relations),
    }
    this.versionsCache.set(ops, result)
    return result
  }

  /**
   * F24 graph versions: the operation id of the newest graph element operation
   * affecting each entity, observation content and relation. Metadata and
   * scope operations never count.
   */
  async graphVersions(): Promise<{
    readonly entities: Map<string, string>
    readonly observations: Map<string, string>
    readonly relations: Map<string, string>
  }> {
    return this.graphVersionsOfView(await this.readView())
  }

  /** The folded graph and the raw FoldState (for export and restore). */
  async readState(): Promise<{ readonly state: FoldState; readonly graph: KnowledgeGraph }> {
    const view = await this.readView()
    return { state: view.state, graph: view.graph }
  }

  /** The visible alias chain for one name (F28). */
  async aliasInfo(name: string): Promise<{
    readonly name: string
    readonly canonical: string | undefined
    readonly chain: readonly string[]
    readonly dangling: boolean
    readonly present: boolean
  }> {
    const view = await this.readView()
    return aliasInfoFrom(view.visibleOps, view.state, name)
  }

  /** Every visible alias (F28), for list/doctor/health. */
  async aliasList(): Promise<
    readonly {
      readonly alias: string
      readonly target: string | undefined
      readonly dangling: boolean
    }[]
  > {
    return this.aliasListOfView(await this.readView())
  }

  /** Every visible alias from one already-read view. */
  aliasListOfView(view: GraphView): readonly {
    readonly alias: string
    readonly target: string | undefined
    readonly dangling: boolean
  }[] {
    const result: { alias: string; target: string | undefined; dangling: boolean }[] = []
    for (const alias of view.state.aliases.keys()) {
      let info: ReturnType<typeof aliasInfoFrom>
      try {
        info = aliasInfoFrom(view.visibleOps, view.state, alias)
      } catch {
        const record = view.state.aliases.get(alias)
        result.push({ alias, target: record?.target, dangling: true })
        continue
      }
      if (info.chain.length > 1) {
        result.push({
          alias,
          target: info.canonical ?? info.chain[info.chain.length - 1],
          dangling: info.dangling,
        })
      }
    }
    return result.sort((left, right) => compareStrings(left.alias, right.alias))
  }

  /** Build the versioned snapshot of the current folded graph and metadata (F15). */
  async snapshot(
    options: {
      readonly exportedAt?: string
      readonly scope?: string
      readonly blobs?: readonly {
        readonly hash: string
        readonly mime: string
        readonly name?: string
        readonly data: string
      }[]
      readonly blobHashes?: readonly string[]
    } = {},
  ): Promise<Snapshot> {
    const { state, graph } = await this.readState()
    return buildSnapshot(graph, state, {
      ...(this.nodeId === undefined ? {} : { node: this.nodeId }),
      ...options,
    })
  }

  /** Restore a snapshot as a per-element merge with monotonic metadata replay (F8). */
  async restoreSnapshot(snapshot: Snapshot, options: WriteOptions = {}): Promise<RestoreReport> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "restore_snapshot", snapshot } },
      async () => {
        const graph = await this.currentGraph()
        const liveState = foldState(await this.log.read())
        const { drafts, report } = planRestoreDrafts(graph, liveState, snapshot)
        await this.commit(drafts)
        return report
      },
    )
  }

  /**
   * The content of one entity at each cut where it changed (F1): every
   * distinct HLC-physical millisecond that carries a content-level operation
   * for the name, folded up to that cut and compared with the previous cut.
   */
  async versions(name: string): Promise<EntityVersionsResult> {
    const ops = visibleOperations(await this.log.read()).visible
    const relevant = ops.filter((op) => entityContentTouches(op, name))
    const cuts = [...new Set(relevant.map((op) => hlcPhysicalMs(op)))].sort((a, b) => a - b)
    const versions: EntityVersion[] = []
    let previous: string | undefined
    for (const cut of cuts) {
      const graph = foldOperationsAt(ops, cut)
      const entity = graph.entities.find((candidate) => candidate.name === name)
      const snapshot = entity === undefined ? "null" : JSON.stringify(entity)
      if (snapshot === previous) {
        continue
      }
      previous = snapshot
      let newest: Operation | undefined
      for (const op of relevant) {
        if (
          hlcPhysicalMs(op) <= cut &&
          (newest === undefined || compareOperations(op, newest) > 0)
        ) {
          newest = op
        }
      }
      versions.push({
        at: new Date(cut).toISOString(),
        version: newest?.id ?? "",
        present: entity !== undefined,
        entity: entity ?? null,
      })
    }
    return { name, versions }
  }

  /**
   * Prune the local shard without collecting: the operations a later one shadows go, the
   * surviving tombstones stay. The maintenance for a shard that only ever adds — the
   * `<node>-import` shard — where nothing can be lost and no peer knowledge is needed.
   */
  async prune(): Promise<PruneResult> {
    return this.run(async () => {
      await this.flushCheckpoint()
      return this.log.prune()
    })
  }

  /** Compact the authored shard after flushing any pending checkpoint. */
  async compact(): Promise<CollectionResult> {
    return this.run(async () => {
      await this.flushCheckpoint()
      const guard = this.collection === undefined ? undefined : await this.collection()
      return guard === undefined ? { ...(await this.log.compact()), frozen: 0 } : this.log.gc(guard)
    })
  }

  async searchNodes(query: string, options: SearchOptions = {}): Promise<KnowledgeGraph> {
    assertNotCancelled()
    const graph = await this.currentGraph()
    assertNotCancelled()
    const needle = query.toLowerCase()
    const matched = graph.entities.filter(
      (entity) =>
        (options.entityType === undefined || entity.entityType === options.entityType) &&
        (entity.name.toLowerCase().includes(needle) ||
          entity.entityType.toLowerCase().includes(needle) ||
          entity.observations.some((content) => content.toLowerCase().includes(needle))),
    )
    const entities = page(matched, options)
    return { entities, relations: incidentRelations(graph, entities) }
  }

  async openNodes(names: readonly string[]): Promise<KnowledgeGraph> {
    const graph = await this.currentGraph()
    const wanted = new Set(names)
    const entities = graph.entities.filter((entity) => wanted.has(entity.name))
    return { entities, relations: incidentRelations(graph, entities) }
  }

  /**
   * What moved in a window: every entity an operation touched, as it is now, and the
   * names deleted in the window that the fold no longer holds. The window reaches a
   * constant five minutes further back than asked, so a peer whose clock lags does not
   * lose a change; `until` is this node's clock, never the newest operation's stamp,
   * because a peer hours ahead would otherwise push the next window into the future.
   */
  async changes(since: Date | undefined, options: ChangesOptions = {}): Promise<ChangesResult> {
    const ops = visibleOperations(await this.log.read()).visible
    if (since !== undefined && Number.isNaN(since.getTime())) {
      throw new Error("since must be an ISO-8601 timestamp")
    }
    if (options.until !== undefined) {
      if (Number.isNaN(options.until.getTime())) {
        throw new Error("until must be an ISO-8601 timestamp")
      }
      const untilMs = options.until.getTime()
      const sinceMs = since === undefined ? untilMs - SINCE_OVERLAP_MS : since.getTime()
      const sinceText = new Date(sinceMs).toISOString()
      const untilText = new Date(untilMs).toISOString()
      const graph = foldOperationsAt(ops, untilMs)
      const window = windowOfHlc(ops, sinceMs, untilMs)
      const { entities, deleted } = selectChanges(graph, window, options)
      const paged = page(entities, options)
      return {
        since: sinceText,
        until: untilText,
        entities: paged,
        relations: incidentRelations(graph, paged),
        deleted,
      }
    }
    const now = new Date()
    const until = now.toISOString()
    const asked = since === undefined || Number.isNaN(since.getTime()) ? now : since
    const from = new Date(Math.min(asked.getTime(), now.getTime()) - SINCE_OVERLAP_MS)
    const sinceText = from.toISOString()
    const graph = await this.currentGraph()
    const window = windowOf(ops, sinceText, until)
    const { entities, deleted } = selectChanges(graph, window, options)
    const paged = page(entities, options)
    return {
      since: sinceText,
      until,
      entities: paged,
      relations: incidentRelations(graph, paged),
      deleted,
    }
  }

  /**
   * Search the graph with BM25 over name, type and observations, structured
   * filters and optional graph proximity. The result keeps `entities`/`relations`
   * and adds `count`, `scores` and `scoring`.
   */
  async findNodes(query: string, options: FindNodesOptions = {}): Promise<FindNodesResult> {
    const context = await this.findNodesContext(query, options)
    const { cutMs, ops, graph, versions, metadata, effectiveOptions, resolvedQuery } = context
    const trimmedQuery = resolvedQuery.trim()
    let touchedSince: Set<string> | undefined
    if (options.updatedSince !== undefined) {
      const sinceMs = parseFindUpdatedSince(options.updatedSince)
      touchedSince = touchedSinceNames(ops, sinceMs, cutMs)
    }
    let nodeTouched: Set<string> | undefined
    if (options.node !== undefined) {
      nodeTouched = nodeTouchedNames(ops, options.node, cutMs)
    }
    // Cache the tokenised BM25 index by the merged operation array, which is the same
    // object for as long as the log is unchanged; historical/as-of views and expiry
    // filtering build fresh over the visible entities.
    const indexedEntities = expiryFilteredEntities(graph.entities, metadata)
    const cacheable =
      cutMs === undefined && options.includeDeleted !== true && metadata === undefined
    const bm25Index = this.bm25IndexFor(ops, indexedEntities, cacheable)
    const bm25 = bm25ScoresFromIndex(bm25Index, trimmedQuery)
    const { eligible, eligibleByName } = collectEligibleEntities(
      graph,
      effectiveOptions,
      touchedSince,
      nodeTouched,
      metadata,
    )
    const { fuzzy, matchScores } = selectMatchScores(trimmedQuery, eligible, bm25, bm25Index)
    const usingFuzzy = fuzzy !== undefined
    const queryTokens = trimmedQuery === "" ? [] : bm25Index.analyzer.analyze(trimmedQuery)
    const pool =
      trimmedQuery === "" ? eligible : eligible.filter((entity) => matchScores.has(entity.name))
    const queryContext: FindQueryContext = {
      trimmedQuery,
      queryTokens,
      analyzer: bm25Index.analyzer,
      usingFuzzy,
    }
    let scored = scorePool(pool, queryContext, matchScores)
    const depth = Math.max(0, options.depth ?? 0)
    if (trimmedQuery !== "" && depth > 0) {
      scored = applyProximity(scored, graph, depth, eligibleByName)
    }
    const latestByEntity = latestTouchingOperations(ops, cutMs)
    sortScoredEntities(scored, options, latestByEntity)
    const count = scored.length
    const pageEntries = page(scored, options)
    const entities = buildFindResultEntities(
      pageEntries,
      options,
      effectiveOptions,
      queryContext,
      versions,
      latestByEntity,
    )
    const returnedScores = nullProtoRecord<ScoreComponents>()
    const scores = new Map<string, ScoreComponents>()
    for (const entry of pageEntries) {
      const components = scoreComponentsFor(entry, trimmedQuery)
      scores.set(entry.entity.name, components)
      returnedScores[entry.entity.name] = components
    }
    return {
      entities,
      relations: incidentRelations(graph, entities),
      count,
      scores: returnedScores,
      ...findResultExtras(
        usingFuzzy,
        depth > 0 && trimmedQuery !== "",
        fuzzy,
        options.includeDeleted === true,
      ),
    }
  }

  private async findNodesContext(
    query: string,
    options: FindNodesOptions,
  ): Promise<FindNodesContext> {
    const source = await this.loadFindSource(options)
    const base = this.findFoldBase(source, options)
    const resolved = resolveFindQuery(query, options, source.cutOps, base.foldedState)
    const historical =
      options.includeDeleted === true ? collectHistorical(source.ops, source.cutMs) : undefined
    const graph =
      historical === undefined
        ? base.graph
        : mergeHistoricalGraph(base.graph, source.ops, source.cutMs, historical)
    return {
      cutMs: source.cutMs,
      ops: source.ops,
      graph,
      foldedState: base.foldedState,
      versions: base.versions,
      metadata: base.metadata,
      effectiveOptions: resolved.options,
      resolvedQuery: resolved.query,
    }
  }

  private async loadFindSource(options: FindNodesOptions): Promise<FindOperationSource> {
    if (options.asOf !== undefined && !isIsoTimestamp(options.asOf)) {
      throw new Error(`asOf must be an ISO-8601 timestamp, got ${JSON.stringify(options.asOf)}`)
    }
    assertNotCancelled()
    const cutMs = options.asOf === undefined ? undefined : Date.parse(options.asOf)
    const view =
      cutMs === undefined && options.includeDeleted !== true ? await this.readView() : undefined
    const rawOps = view?.rawOps ?? (await this.log.read())
    const ops = view !== undefined ? view.visibleOps : visibleOperations(rawOps).visible
    assertNotCancelled()
    const cutOps =
      cutMs === undefined ? ops : ops.filter((operation) => hlcPhysicalMs(operation) <= cutMs)
    return { cutMs, view, ops, cutOps }
  }

  private findFoldBase(source: FindOperationSource, options: FindNodesOptions): FindFoldBase {
    const foldedState =
      source.view?.state ??
      foldState(source.ops, source.cutMs === undefined ? {} : { cutMs: source.cutMs })
    const graph = source.view?.graph ?? foldedState.graph()
    const versions =
      source.view !== undefined
        ? this.graphVersionsOfView(source.view)
        : this.graphVersionsOfOperations(source.cutOps)
    const metadata =
      options.includeExpired === false ? foldedState.metadataView(Date.now()) : undefined
    return { foldedState, graph, versions, metadata }
  }

  private bm25IndexFor(
    ops: readonly Operation[],
    entities: readonly Entity[],
    cacheable: boolean,
  ): Bm25Index {
    if (!cacheable) {
      return buildBm25Index(entities)
    }
    let index = this.bm25Indexes.get(ops)
    if (index === undefined) {
      index = buildBm25Index(entities)
      this.bm25Indexes.set(ops, index)
    }
    return index
  }

  /**
   * Compare the graph at two cuts: entities and relations added, removed, and entities
   * whose type or observations changed between the two moments.
   */
  async diff(from: Date | string, to: Date | string = new Date()): Promise<DiffResult> {
    const fromDate = typeof from === "string" ? new Date(from) : from
    const toDate = typeof to === "string" ? new Date(to) : to
    if (Number.isNaN(fromDate.getTime())) {
      throw new Error("from must be an ISO-8601 timestamp")
    }
    if (Number.isNaN(toDate.getTime())) {
      throw new Error("to must be an ISO-8601 timestamp")
    }
    if (fromDate.getTime() > toDate.getTime()) {
      throw new Error("from must not be after to")
    }
    const ops = visibleOperations(await this.log.read()).visible
    const after = foldOperationsAt(ops, toDate.getTime())
    const before = foldOperationsAt(ops, fromDate.getTime())
    const beforeEntities = new Map(before.entities.map((entity) => [entity.name, entity]))
    const afterEntities = new Map(after.entities.map((entity) => [entity.name, entity]))
    const added: Entity[] = []
    const removed: Entity[] = []
    const changed: EntityDiff[] = []
    for (const [name, entity] of afterEntities) {
      const previous = beforeEntities.get(name)
      if (previous === undefined) {
        added.push(entity)
      } else if (!sameEntity(previous, entity)) {
        changed.push({ name, before: previous, after: entity })
      }
    }
    for (const [name, entity] of beforeEntities) {
      if (!afterEntities.has(name)) {
        removed.push(entity)
      }
    }
    const relationMap = (relations: readonly Relation[]): Map<string, Relation> =>
      new Map(relations.map((relation) => [relationKey(relation), relation]))
    const beforeRelations = relationMap(before.relations)
    const afterRelations = relationMap(after.relations)
    const addedRelations = [...afterRelations.entries()]
      .filter(([key]) => !beforeRelations.has(key))
      .map(([, relation]) => relation)
    const removedRelations = [...beforeRelations.entries()]
      .filter(([key]) => !afterRelations.has(key))
      .map(([, relation]) => relation)
    const byName = (left: Entity, right: Entity): number => compareNames(left, right)
    return {
      from: fromDate.toISOString(),
      to: toDate.toISOString(),
      entities: {
        added: added.sort(byName),
        removed: removed.sort(byName),
        changed: changed.sort((left, right) => byName(left.after, right.after)),
      },
      relations: {
        added: addedRelations.sort(compareRelation),
        removed: removedRelations.sort(compareRelation),
      },
    }
  }

  /**
   * The neighbourhood of the named entities, `depth` hops out and undirected. The walk
   * visits neighbours in name order, so the cap drops the far frontier rather than a
   * close one, and `truncated` says it did.
   */
  async expandNodes(names: readonly string[], options: ExpandOptions = {}): Promise<ExpandResult> {
    const view = await this.readView()
    const graph = view.graph
    const depth = Math.min(Math.max(options.depth ?? 1, 1), 5)
    const limit = Math.max(options.limit ?? 200, 1)
    const known = new Set(graph.entities.map((entity) => entity.name))
    const allowedTypes =
      options.relationTypes === undefined ? undefined : new Set(options.relationTypes)
    const neighbourhood = neighbourhoodIndex(graph)
    const adjacency = expansionAdjacency(neighbourhood, allowedTypes)
    const resolvedNames = resolveExpansionNames(names, view, options.resolveAliases === true)
    const start = [...new Set(resolvedNames)].filter((name) => known.has(name)).sort(compareNames)
    const { seen, truncated } = walkNeighbours(start, adjacency, depth, limit)
    const versions = this.graphVersionsOfView(view)
    const entities = graph.entities
      .filter((entity) => seen.has(entity.name))
      .map((entity) => versionedExpansionEntity(entity, versions))
    const relations = expansionRelations(graph, entities, allowedTypes)
    return { entities, relations, truncated }
  }

  /**
   * Settle an element two machines wrote: keep it or drop it, with a stamp newer than
   * anything in the log. Re-creating is not enough — a write that already exists is
   * skipped and a tombstone already in the log changes nothing — so the drafts are
   * committed directly. An element that already stands as asked writes nothing.
   */
  async resolveConflicts(
    inputs: readonly ResolveInput[],
    options: WriteOptions = {},
  ): Promise<ResolveResult> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "resolve_conflict", elements: inputs } },
      async () => {
        await this.checkPreconditions(
          inputs.flatMap<PreconditionSpec>((input): PreconditionSpec[] => {
            if (input.version === undefined) {
              return []
            }
            if (input.entityName !== undefined && input.content !== undefined) {
              return [
                {
                  kind: "observation",
                  entityName: input.entityName,
                  content: input.content,
                  expected: input.version,
                },
              ]
            }
            if (
              input.from !== undefined &&
              input.to !== undefined &&
              input.relationType !== undefined
            ) {
              return [
                {
                  kind: "relation",
                  from: input.from,
                  to: input.to,
                  relationType: input.relationType,
                  expected: input.version,
                },
              ]
            }
            return []
          }),
        )
        const view = await this.readView()
        const graph = view.graph
        const contested = new Set(
          this.conflictsOfView(view).conflicts.map((conflict) => conflict.element),
        )
        const entities = new Map(
          graph.entities.map((entity) => [
            entity.name,
            { ...entity, observations: [...entity.observations] },
          ]),
        )
        const relations = new Set(graph.relations.map(relationKey))
        const drafts: OperationDraft[] = []
        const results = inputs.map((input) =>
          planResolve(
            input,
            entities,
            relations,
            drafts,
            contested.has(elementSpec(input).element),
          ),
        )
        await this.commit(drafts)
        const metadataOnly =
          drafts.length > 0 && drafts.every((draft) => draft.type === "conflict.settle")
        return metadataOnly ? { results, metadataOnly: true } : { results }
      },
    )
  }

  /**
   * Every operation that touched the named entities, newest first. The fold carries no
   * dates, so this reads the log: it is how an agent tells a fact confirmed yesterday
   * from one nobody has confirmed in months.
   */
  async history(options: HistoryOptions): Promise<{ entries: HistoryEntry[] }> {
    assertNotCancelled()
    if (
      (options.entityNames === undefined || options.entityNames.length === 0) &&
      options.content === undefined &&
      options.key === undefined
    ) {
      throw new Error("entityNames, content or key is required")
    }
    const window = historyTimeWindow(options)
    const ops = visibleOperations(await this.log.read()).visible
    const wanted =
      options.entityNames === undefined || options.entityNames.length === 0
        ? undefined
        : new Set(options.entityNames)
    const matching: { op: Operation; entityName: string }[] = []
    for (const op of ops) {
      const entityName = matchingHistoryEntity(op, options, wanted, window)
      if (entityName !== undefined) {
        matching.push({ op, entityName })
      }
    }
    matching.sort((left, right) => compareNewest(left.op, right.op))
    const limit = Math.min(Math.max(options.limit ?? HISTORY_DEFAULT_LIMIT, 1), HISTORY_MAX_LIMIT)
    const offset = options.offset ?? 0
    const entries = matching.slice(offset, offset + limit).map(({ op, entityName }) => ({
      entityName,
      ts: op.ts,
      node: op.node,
      kind: op.type,
      detail: opDetail(op),
      ...(op.actor === undefined ? {} : { actor: op.actor }),
      ...(op.session === undefined ? {} : { session: op.session }),
    }))
    return { entries }
  }

  /**
   * What an operator should review (F3): expired facts, entities not
   * confirmed for N days (30 by default), and contested elements.
   */
  async review(
    options: { readonly days?: number; readonly now?: Date } = {},
  ): Promise<ReviewResult> {
    return this.reviewOfView(await this.readView(), options)
  }

  /** Review items computed from one already-read view. */
  reviewOfView(
    view: GraphView,
    options: { readonly days?: number; readonly now?: Date } = {},
  ): ReviewResult {
    const days = options.days ?? REVIEW_DAYS_DEFAULT
    const nowMs = (options.now ?? new Date()).getTime()
    const ops = view.visibleOps
    const state = view.state
    const graph = view.graph
    const metadata = state.metadataView(nowMs)
    const items: ReviewItem[] = []
    items.push(...expiredReviewItems(metadata, graph, nowMs))
    const freshness = freshnessFrom(ops, metadata)
    const cutoffMs = nowMs - days * DAY_MS
    items.push(...unconfirmedReviewItems(graph, freshness, cutoffMs, days))
    const conflicts = this.conflictsOfView(view)
    items.push(...contestedReviewItems(conflicts.conflicts))
    items.sort(compareReviewItems)
    return { days, items }
  }

  /** Counts, the type spread, the biggest entities, and what nobody has confirmed lately. */
  async stats(): Promise<GraphStats> {
    return this.statsOfView(await this.readView())
  }

  /** Stats computed from one already-read view. */
  statsOfView(view: GraphView, nowMs: number = Date.now()): GraphStats {
    const { ops, state, graph } = view
    const { operations, deletions, lastMutation } = opCounts(ops)
    const newest = freshnessFrom(view.visibleOps, state.metadataView(nowMs))
    const byType = new Map<string, number>()
    for (const entity of graph.entities) {
      byType.set(entity.entityType, (byType.get(entity.entityType) ?? 0) + 1)
    }
    const cutoff = new Date(nowMs - STALE_AFTER_MS).toISOString()
    const stale = graph.entities
      .filter((entity) => (newest.get(entity.name) ?? "") < cutoff)
      .sort(
        (left, right) =>
          compareStrings(newest.get(left.name) ?? "", newest.get(right.name) ?? "") ||
          compareNames(left, right),
      )
      .map((entity) => entity.name)
    return {
      entities: graph.entities.length,
      relations: graph.relations.length,
      observations: graph.entities.reduce((total, entity) => total + entity.observations.length, 0),
      operations,
      deletions,
      lastMutation,
      byType: [...byType.entries()]
        .map(([entityType, entities]) => ({ entityType, entities }))
        .sort(
          (left, right) =>
            right.entities - left.entities || compareStrings(left.entityType, right.entityType),
        ),
      largest: [...graph.entities]
        .sort(
          (left, right) =>
            right.observations.length - left.observations.length || compareNames(left, right),
        )
        .slice(0, LARGEST_LIMIT)
        .map((entity) => ({ name: entity.name, observations: entity.observations.length })),
      stale,
    }
  }

  /**
   * Keep one fact current: the content `key: value` replaces every observation the key
   * already owns, so a drifted twin cannot survive. Entries apply in order, so a second
   * entry for the same key sees what the first wrote.
   */
  /** The scope's content-addressed blob store (F32), or undefined for a backend-less log. */
  blobStore(): BlobStore | undefined {
    const backend = this.storeBackend
    if (backend === undefined) {
      return undefined
    }
    return new BlobStore(backend, blobLimitsFromEnv(this.env))
  }

  /** Fail unless the entity exists and carries the exact observation content. */
  async requireObservation(entityName: string, content: string): Promise<void> {
    const graph = await this.currentGraph()
    const entity = graph.entities.find((candidate) => candidate.name === entityName)
    if (entity === undefined) {
      throw new Error(`Entity with name ${entityName} not found`)
    }
    if (!entity.observations.includes(content)) {
      throw new Error(
        `Observation ${JSON.stringify(content)} not found on entity ${JSON.stringify(entityName)}`,
      )
    }
  }

  /** F32: link a stored blob to an existing observation. */
  async attachBlob(
    input: {
      readonly entityName: string
      readonly content: string
      readonly hash: string
      readonly mime: string
      readonly name?: string | undefined
    },
    options: WriteOptions = {},
  ): Promise<void> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "attach_blob", ...input } },
      async () => {
        await this.requireObservation(input.entityName, input.content)
        await this.commit([attachmentDraft(input.entityName, input.content, input)])
      },
    )
  }

  /** Remove attachment links to one blob and delete its bytes when no link remains. */
  async deleteBlob(input: DeleteBlobInput, options: WriteOptions = {}): Promise<DeleteBlobResult> {
    if (!isBlobHash(input.hash)) {
      throw new Error(`malformed blob hash ${JSON.stringify(input.hash)}`)
    }
    if ((input.entityName === undefined) !== (input.content === undefined)) {
      throw new Error("delete_blob requires entityName and content together")
    }
    let rollbackBlob: StoredBlob | undefined
    const result = await this.writeTransaction(
      { ...options, request: options.request ?? { action: "delete_blob", ...input } },
      async () => {
        const view = await this.readView()
        const metadata = view.state.metadataView()
        const targets = blobDetachTargets(metadata, input)
        const drafts = blobDetachDrafts(targets, input.hash)
        const remainingReferences = remainingBlobReferences(
          metadata,
          targets.map((target) => ({ entityName: target.entityName, content: target.content })),
          input.hash,
        )
        const base = {
          hash: input.hash,
          detached: targets.map((target) => ({
            entityName: target.entityName,
            content: target.content,
          })),
          remainingReferences,
        }
        let blobDeleted = false
        const store = this.blobStore()
        if (
          this.activeWrite?.dryRun !== true &&
          currentAuthoringContext()?.dryRun !== true &&
          remainingReferences === 0 &&
          store !== undefined
        ) {
          const existing = await store.get(input.hash)
          if (existing !== undefined) {
            rollbackBlob = existing
            blobDeleted = true
          }
        }
        await this.commit(drafts)
        return { ...base, blobDeleted }
      },
    )
    if (!result.blobDeleted || rollbackBlob === undefined) {
      return result
    }
    const store = this.blobStore()
    if (store === undefined) {
      return { ...result, blobDeleted: false }
    }
    const blobDeleted = await store.delete(result.hash)
    if (blobDeleted) {
      const existing = rollbackBlob
      currentAuthoringContext()?.rollbackActions?.push(async () => {
        await store.put(existing.bytes, existing.mime, existing.name)
      })
    }
    return { ...result, blobDeleted }
  }

  /** F32: hashes referenced by live visible attachment metadata. */
  async referencedBlobs(): Promise<string[]> {
    return this.referencedBlobsOfView(await this.readView())
  }

  /** F32: referenced blob hashes from one already-read view. */
  referencedBlobsOfView(view: GraphView): string[] {
    return referencedBlobHashes(view.state)
  }

  /** F12/F25: attached-blob liveness for the health view. */
  async missingBlobs(): Promise<string[]> {
    return this.missingBlobsOfView(await this.readView())
  }

  /** F12/F25: attached-blob liveness from one already-read view. */
  async missingBlobsOfView(view: GraphView): Promise<string[]> {
    const store = this.blobStore()
    if (store === undefined) {
      return []
    }
    const missing: string[] = []
    for (const hash of this.referencedBlobsOfView(view)) {
      if ((await store.stat(hash)) === undefined) {
        missing.push(hash)
      }
    }
    return missing
  }

  async setObservations(
    entries: readonly ObservationSetInput[],
    options: WriteOptions = {},
  ): Promise<{ results: SetObservationResult[] }> {
    return this.writeTransaction(
      { ...options, request: options.request ?? { action: "set_observations", entries } },
      async () => {
        await this.checkPreconditions(
          entries.flatMap((entry) =>
            entry.version === undefined
              ? []
              : [
                  {
                    kind: "key" as const,
                    entityName: entry.entityName,
                    key: entry.key,
                    expected: entry.version,
                  },
                ],
          ),
        )
        const graph = await this.currentGraph()
        const working = new Map(
          graph.entities.map((entity) => [entity.name, [...entity.observations]]),
        )
        const drafts: OperationDraft[] = []
        const results = entries.map((entry) => planObservationSet(entry, working, drafts))
        await this.commit(drafts)
        return { results }
      },
    )
  }
}

interface FindOperationSource {
  readonly cutMs: number | undefined
  readonly view: GraphView | undefined
  readonly ops: readonly Operation[]
  readonly cutOps: readonly Operation[]
}

interface FindFoldBase {
  readonly foldedState: FoldState
  readonly graph: KnowledgeGraph
  readonly versions: GraphVersionMaps
  readonly metadata: MetadataView | undefined
}

interface FindNodesContext {
  readonly cutMs: number | undefined
  readonly ops: readonly Operation[]
  readonly graph: KnowledgeGraph
  readonly foldedState: FoldState
  readonly versions: GraphVersionMaps
  readonly metadata: MetadataView | undefined
  readonly effectiveOptions: FindNodesOptions
  readonly resolvedQuery: string
}

interface FindQueryContext {
  readonly trimmedQuery: string
  readonly queryTokens: readonly string[]
  readonly analyzer: Bm25Index["analyzer"]
  readonly usingFuzzy: boolean
}

interface ScoredEntity {
  readonly entity: Entity
  readonly score: number
  readonly components: Record<string, number>
}

type EntityWithHistoryState = Entity & {
  readonly state?: "current" | "historical" | "deleted" | undefined
  readonly version?: string | undefined
  readonly node?: string | undefined
  readonly ts?: string | undefined
  readonly actor?: OperationActor | undefined
}

type FindResultEntity = Entity & {
  readonly observationCount?: number | undefined
  readonly snippets?: Record<string, string> | undefined
  readonly version?: string | undefined
  readonly updatedAt?: string | undefined
  readonly changedBy?: string | undefined
}

function collectVisibleAliases(
  cutOps: readonly Operation[],
  foldedState: FoldState,
): Map<string, string> {
  const aliases = new Map<string, string>()
  for (const alias of foldedState.aliases.keys()) {
    try {
      const info = aliasInfoFrom(cutOps, foldedState, alias)
      if (info.canonical !== undefined && info.canonical !== alias) {
        aliases.set(alias, info.canonical)
      }
    } catch {
      // A cycle is refused by aliasInfo; searching stays literal.
    }
  }
  return aliases
}

function replaceAliasesInQuery(query: string, aliases: ReadonlyMap<string, string>): string {
  let resolved = query
  for (const [alias, canonical] of [...aliases.entries()].sort(
    (left, right) => right[0].length - left[0].length,
  )) {
    if (!resolved.includes(alias)) {
      continue
    }
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    const words = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, "gu")
    resolved = resolved.replace(words, () => canonical)
  }
  return resolved
}

function resolveFindQuery(
  query: string,
  options: FindNodesOptions,
  cutOps: readonly Operation[],
  foldedState: FoldState,
): { readonly options: FindNodesOptions; readonly query: string } {
  if (options.resolveAliases !== true) {
    return { options, query }
  }
  const aliases = collectVisibleAliases(cutOps, foldedState)
  return {
    options: {
      ...options,
      ...(options.relatedTo === undefined
        ? {}
        : { relatedTo: aliases.get(options.relatedTo) ?? options.relatedTo }),
      ...(options.value === undefined
        ? {}
        : { value: aliases.get(options.value) ?? options.value }),
    },
    query: replaceAliasesInQuery(query, aliases),
  }
}

function latestHistoricalEntityOperations(
  ops: readonly Operation[],
  cutMs: number | undefined,
): Map<string, Operation> {
  const latestByEntity = new Map<string, Operation>()
  for (const op of ops) {
    if (
      !isGraphOperation(op) ||
      op.type === "shard.compact" ||
      (cutMs !== undefined && hlcPhysicalMs(op) > cutMs)
    ) {
      continue
    }
    for (const name of namesIn(op)) {
      const current = latestByEntity.get(name)
      if (current === undefined || compareOperations(op, current) > 0) {
        latestByEntity.set(name, op)
      }
    }
  }
  return latestByEntity
}

function withLatestEntityMetadata(
  entity: Entity,
  latest: Operation | undefined,
): EntityWithHistoryState {
  return {
    ...entity,
    state: "current",
    ...(latest === undefined
      ? {}
      : {
          version: latest.id,
          node: latest.node,
          ts: latest.ts,
          ...(latest.actor === undefined ? {} : { actor: latest.actor }),
        }),
  }
}

function mergedEntityWithGhost(existing: Entity, ghost: HistoricalGhost): Entity {
  const present = new Set(existing.observations)
  const extras = ghost.observations.filter((content) => !present.has(content))
  const merged: EntityWithHistoryState = {
    ...existing,
    observations: [...existing.observations, ...extras],
    state: "historical",
  }
  return merged
}

function mergeHistoricalEntities(
  entities: readonly Entity[],
  ops: readonly Operation[],
  cutMs: number | undefined,
  ghosts: readonly HistoricalGhost[],
): Entity[] {
  const latestByEntity = latestHistoricalEntityOperations(ops, cutMs)
  const mergedEntities: Entity[] = entities.map((entity) =>
    withLatestEntityMetadata(entity, latestByEntity.get(entity.name)),
  )
  const mergedByName = new Map(mergedEntities.map((entity) => [entity.name, entity]))
  for (const ghost of ghosts) {
    const existing = mergedByName.get(ghost.name)
    if (existing === undefined) {
      mergedEntities.push(ghost)
      mergedByName.set(ghost.name, ghost)
      continue
    }
    if (ghost.state !== "historical") {
      continue
    }
    const merged = mergedEntityWithGhost(existing, ghost)
    const index = mergedEntities.indexOf(existing)
    if (index >= 0) {
      mergedEntities[index] = merged
    }
    mergedByName.set(ghost.name, merged)
  }
  return mergedEntities
}

function mergeHistoricalGraph(
  graph: KnowledgeGraph,
  ops: readonly Operation[],
  cutMs: number | undefined,
  historical: { readonly ghosts: HistoricalGhost[]; readonly relations: Relation[] },
): KnowledgeGraph {
  const mergedEntities = mergeHistoricalEntities(graph.entities, ops, cutMs, historical.ghosts)
  const relationByKey = new Map<string, Relation>()
  for (const relation of [...graph.relations, ...historical.relations]) {
    relationByKey.set(relationKey(relation), relation)
  }
  return { entities: mergedEntities, relations: [...relationByKey.values()] }
}

function parseFindUpdatedSince(updatedSince: string): number {
  const sinceMs = parseIsoTimestamp(updatedSince)
  if (sinceMs === undefined) {
    throw new Error(
      `updatedSince must be an ISO-8601 timestamp, got ${JSON.stringify(updatedSince)}`,
    )
  }
  return sinceMs
}

function touchedSinceNames(
  ops: readonly Operation[],
  sinceMs: number,
  cutMs: number | undefined,
): Set<string> {
  const touched = new Set<string>()
  for (const op of ops) {
    if (op.type === "shard.compact" || hlcPhysicalMs(op) < sinceMs) {
      continue
    }
    if (cutMs !== undefined && hlcPhysicalMs(op) > cutMs) {
      continue
    }
    for (const name of namesIn(op)) {
      touched.add(name)
    }
  }
  return touched
}

function nodeTouchedNames(
  ops: readonly Operation[],
  node: string,
  cutMs: number | undefined,
): Set<string> {
  const touched = new Set<string>()
  for (const op of ops) {
    if (op.type === "shard.compact" || op.node !== node) {
      continue
    }
    if (cutMs !== undefined && hlcPhysicalMs(op) > cutMs) {
      continue
    }
    for (const name of namesIn(op)) {
      touched.add(name)
    }
  }
  return touched
}

function expiryFilteredEntities(
  entities: readonly Entity[],
  metadata: MetadataView | undefined,
): readonly Entity[] {
  if (metadata === undefined) {
    return entities
  }
  const filtered: Entity[] = []
  for (const entity of entities) {
    const candidate = applyExpiryFilter(entity, metadata)
    if (candidate !== undefined) {
      filtered.push(candidate)
    }
  }
  return filtered
}

function collectEligibleEntities(
  graph: KnowledgeGraph,
  options: FindNodesOptions,
  touchedSince: ReadonlySet<string> | undefined,
  nodeTouched: ReadonlySet<string> | undefined,
  metadata: MetadataView | undefined,
): { readonly eligible: Entity[]; readonly eligibleByName: Map<string, Entity> } {
  const eligible: Entity[] = []
  const eligibleByName = new Map<string, Entity>()
  for (const entity of graph.entities) {
    if (nodeTouched !== undefined && !nodeTouched.has(entity.name)) {
      continue
    }
    if (!passesStructuredFilters(entity, graph, options, touchedSince)) {
      continue
    }
    const filtered = applyExpiryFilter(entity, metadata)
    if (filtered === undefined) {
      continue
    }
    eligible.push(filtered)
    if (!eligibleByName.has(filtered.name)) {
      eligibleByName.set(filtered.name, filtered)
    }
  }
  return { eligible, eligibleByName }
}

function matchesNoBm25Entity(
  entities: readonly Entity[],
  bm25: ReadonlyMap<string, number>,
): boolean {
  return entities.every((entity) => !bm25.has(entity.name))
}

function selectMatchScores(
  trimmedQuery: string,
  eligible: readonly Entity[],
  bm25: ReadonlyMap<string, number>,
  index: Bm25Index,
): {
  readonly fuzzy: { readonly scores: Map<string, number>; readonly truncated: boolean } | undefined
  readonly matchScores: ReadonlyMap<string, number>
} {
  if (trimmedQuery === "" || eligible.length === 0 || !matchesNoBm25Entity(eligible, bm25)) {
    return { fuzzy: undefined, matchScores: bm25 }
  }
  const fallback = fuzzyScoresFromIndex(index, trimmedQuery)
  if (fallback.scores.size === 0) {
    return { fuzzy: undefined, matchScores: bm25 }
  }
  return { fuzzy: fallback, matchScores: fallback.scores }
}

function scoreEntity(
  entity: Entity,
  query: FindQueryContext,
  matchScores: ReadonlyMap<string, number>,
): ScoredEntity {
  if (query.trimmedQuery === "") {
    return { entity, score: 0, components: { bm25: 0 } }
  }
  const score = matchScores.get(entity.name) ?? 0
  if (query.usingFuzzy) {
    return { entity, score, components: { fuzzy: score } }
  }
  return { entity, score, components: { bm25: score } }
}

function scorePool(
  pool: readonly Entity[],
  query: FindQueryContext,
  matchScores: ReadonlyMap<string, number>,
): ScoredEntity[] {
  return pool.map((entity) => scoreEntity(entity, query, matchScores))
}

function compareRelevance(left: ScoredEntity, right: ScoredEntity): number {
  return right.score - left.score || compareNames(left.entity, right.entity)
}

function sortScoredEntities(
  scored: ScoredEntity[],
  options: FindNodesOptions,
  latestByEntity: ReadonlyMap<string, Operation>,
): void {
  if (options.sort === "recent") {
    scored.sort((left, right) => compareRecency(latestByEntity, left, right))
    return
  }
  scored.sort(compareRelevance)
}

function observationMatchesFind(
  content: string,
  effectiveOptions: FindNodesOptions,
  query: FindQueryContext,
): boolean {
  return (
    observationMatchesFilters(content, effectiveOptions) &&
    (query.trimmedQuery === "" ||
      observationMatches(query.queryTokens, content, query.analyzer, query.usingFuzzy))
  )
}

function matchedResultObservations(
  entity: Entity,
  effectiveOptions: FindNodesOptions,
  query: FindQueryContext,
): string[] {
  return entity.observations.filter((content) =>
    observationMatchesFind(content, effectiveOptions, query),
  )
}

function resultSnippets(
  observations: readonly string[],
  options: FindNodesOptions,
  query: FindQueryContext,
): Record<string, string> | undefined {
  if (options.snippets !== true || query.trimmedQuery === "") {
    return undefined
  }
  return Object.fromEntries(
    observations.map((content) => [
      content,
      observationSnippet(query.queryTokens, content, query.analyzer, 160, query.usingFuzzy),
    ]),
  )
}

function findEntityVersion(entity: Entity, versions: GraphVersionMaps): string | undefined {
  const existing = (entity as { readonly version?: unknown }).version
  return typeof existing === "string" ? existing : versions.entities.get(entity.name)
}

function buildFindResultEntity(
  entry: ScoredEntity,
  options: FindNodesOptions,
  effectiveOptions: FindNodesOptions,
  query: FindQueryContext,
  versions: GraphVersionMaps,
  latestByEntity: ReadonlyMap<string, Operation>,
): FindResultEntity {
  const matchedObservations = matchedResultObservations(entry.entity, effectiveOptions, query)
  const limited =
    options.observationLimit === undefined
      ? matchedObservations
      : matchedObservations.slice(0, options.observationLimit)
  const snippets = resultSnippets(limited, options, query)
  const version = findEntityVersion(entry.entity, versions)
  const latest = latestByEntity.get(entry.entity.name)
  return {
    ...entry.entity,
    observations: limited,
    ...(options.observationLimit === undefined
      ? {}
      : { observationCount: matchedObservations.length }),
    ...(snippets === undefined ? {} : { snippets }),
    ...(version === undefined ? {} : { version }),
    ...(latest === undefined ? {} : { updatedAt: latest.ts, changedBy: latest.node }),
  }
}

function buildFindResultEntities(
  pageEntries: readonly ScoredEntity[],
  options: FindNodesOptions,
  effectiveOptions: FindNodesOptions,
  query: FindQueryContext,
  versions: GraphVersionMaps,
  latestByEntity: ReadonlyMap<string, Operation>,
): FindResultEntity[] {
  return pageEntries.map((entry) =>
    buildFindResultEntity(entry, options, effectiveOptions, query, versions, latestByEntity),
  )
}

function scoreComponentsFor(entry: ScoredEntity, trimmedQuery: string): Record<string, number> {
  const components: Record<string, number> = { ...entry.components }
  if (trimmedQuery === "") {
    components["bm25"] = 0
  }
  return components
}

function findResultExtras(
  usingFuzzy: boolean,
  proximity: boolean,
  fuzzy: { readonly truncated: boolean } | undefined,
  includeDeleted: boolean,
): Pick<FindNodesResult, "scoring" | "truncated" | "historicalLimit"> {
  return {
    scoring: {
      bm25: true,
      ...(usingFuzzy ? { fuzzy: true } : {}),
      proximity,
    },
    ...(fuzzy?.truncated === true ? { truncated: true } : {}),
    ...(includeDeleted ? { historicalLimit: "retained-log" } : {}),
  }
}

interface ConflictBucket {
  readonly element: string
  readonly latest: Map<string, Operation>
  operations: number
}

function newestConflictOperation(latest: Iterable<Operation>): Operation | undefined {
  let newest: Operation | undefined
  for (const op of latest) {
    if (newest === undefined || compareOperations(op, newest) > 0) {
      newest = op
    }
  }
  return newest
}

function settleTargetPresent(
  target: {
    readonly entityName?: string | undefined
    readonly content?: string | undefined
    readonly from?: string | undefined
    readonly to?: string | undefined
    readonly relationType?: string | undefined
  },
  people: ReadonlyMap<string, Entity>,
  foldedRelations: ReadonlySet<string>,
): boolean | undefined {
  if (target.entityName !== undefined && target.content !== undefined) {
    const entity = people.get(target.entityName)
    return entity?.observations.includes(target.content) === true
  }
  if (target.from !== undefined && target.to !== undefined && target.relationType !== undefined) {
    return foldedRelations.has(
      relationKey({ from: target.from, to: target.to, relationType: target.relationType }),
    )
  }
  if (target.entityName !== undefined) {
    return people.has(target.entityName)
  }
  return undefined
}

function conflictStillStands(
  key: string,
  entry: ConflictBucket,
  state: FoldState,
  people: ReadonlyMap<string, Entity>,
  foldedRelations: ReadonlySet<string>,
): boolean {
  const settle = state.conflictSettles.get(key)
  if (settle === undefined) {
    return true
  }
  const newestOp = newestConflictOperation(entry.latest.values())
  if (newestOp !== undefined && compareStamps(settle.order, stampOf(newestOp)) <= 0) {
    return true
  }
  // The settled value must still match the fold to keep the element quiet.
  const present = settleTargetPresent(settle.target, people, foldedRelations)
  return present === undefined ? true : present !== settle.present
}

interface GraphVersionMaps {
  readonly entities: ReadonlyMap<string, string>
  readonly observations: ReadonlyMap<string, string>
  readonly relations: ReadonlyMap<string, string>
}

function latestKeyObservation(
  ops: readonly Operation[],
  entityName: string,
  key: string,
): Operation | undefined {
  let latest: Operation | undefined
  for (const op of ops) {
    if (op.type !== "observation.add" && op.type !== "observation.delete") {
      continue
    }
    if (op.entityName !== entityName) {
      continue
    }
    if (observationKeyToken(op.content) !== key) {
      continue
    }
    if (latest === undefined || compareOperations(op, latest) > 0) {
      latest = op
    }
  }
  return latest
}

function preconditionTarget(
  spec: PreconditionSpec,
  view: GraphView,
  versions: GraphVersionMaps,
): { readonly actual: string | null; readonly current: Entity | undefined } {
  const findEntity = (name: string): Entity | undefined =>
    view.graph.entities.find((entity) => entity.name === name)
  switch (spec.kind) {
    case "entity":
      return {
        actual: versions.entities.get(spec.name) ?? null,
        current: findEntity(spec.name),
      }
    case "observation":
      return {
        actual:
          versions.observations.get(observationContentKey(spec.entityName, spec.content)) ?? null,
        current: findEntity(spec.entityName),
      }
    case "relation":
      return {
        actual:
          versions.relations.get(
            relationKey({
              from: spec.from,
              to: spec.to,
              relationType: spec.relationType,
            }),
          ) ?? null,
        current: undefined,
      }
    case "key": {
      const latest = latestKeyObservation(view.visibleOps, spec.entityName, spec.key)
      return {
        actual: latest?.id ?? null,
        current: findEntity(spec.entityName),
      }
    }
  }
}

function preconditionLabel(spec: PreconditionSpec): string {
  switch (spec.kind) {
    case "entity":
      return `entity ${JSON.stringify(spec.name)}`
    case "observation":
      return `observation ${JSON.stringify(spec.entityName)} ${JSON.stringify(spec.content)}`
    case "relation":
      return `relation ${spec.from}|${spec.to}|${spec.relationType}`
    case "key":
      return `key ${spec.entityName}:${spec.key}`
  }
}

function preconditionError(
  spec: PreconditionSpec,
  actual: string | null,
  current: Entity | undefined,
): PreconditionFailedError {
  return new PreconditionFailedError(
    `precondition failed for ${preconditionLabel(spec)}: expected version ${spec.expected ?? "none"}, actual ${actual ?? "none"}`,
    spec.expected ?? "none",
    actual,
    current,
  )
}

function latestEntityStamps(ops: readonly Operation[]): Map<string, Stamp> {
  const latestEntityOp = new Map<string, Stamp>()
  for (const op of ops) {
    if (op.type !== "entity.create" && op.type !== "entity.delete") {
      continue
    }
    const stamp = stampOf(op)
    const current = latestEntityOp.get(op.name)
    if (current === undefined || compareStamps(stamp, current) > 0) {
      latestEntityOp.set(op.name, stamp)
    }
  }
  return latestEntityOp
}

function visibleAliasRecord(
  alias: string,
  state: FoldState,
  present: ReadonlySet<string>,
  latestEntityOp: ReadonlyMap<string, Stamp>,
): AliasRecord | undefined {
  const record = state.aliases.get(alias)
  if (record === undefined || record.removed || present.has(alias)) {
    return undefined
  }
  const entityStamp = latestEntityOp.get(alias)
  if (entityStamp !== undefined && compareStamps(record.order, entityStamp) <= 0) {
    return undefined
  }
  return record
}

type AliasChainStep =
  | {
      readonly kind: "done"
      readonly dangling: boolean
      readonly canonical: string | undefined
    }
  | { readonly kind: "next"; readonly target: string }

function aliasChainStep(
  chain: string[],
  current: string,
  state: FoldState,
  present: ReadonlySet<string>,
  latestEntityOp: ReadonlyMap<string, Stamp>,
): AliasChainStep {
  const record = visibleAliasRecord(current, state, present, latestEntityOp)
  if (record === undefined) {
    const canonical = present.has(current) ? current : chain.length > 1 ? undefined : current
    return { kind: "done", dangling: false, canonical }
  }
  const target = record.target
  if (target === undefined) {
    return { kind: "done", dangling: false, canonical: undefined }
  }
  if (chain.includes(target)) {
    throw new Error(`alias cycle: ${[...chain, target].join(" -> ")}`)
  }
  chain.push(target)
  if (present.has(target)) {
    return { kind: "done", dangling: false, canonical: target }
  }
  if (visibleAliasRecord(target, state, present, latestEntityOp) === undefined) {
    return { kind: "done", dangling: true, canonical: undefined }
  }
  return { kind: "next", target }
}

function walkAliasChain(
  name: string,
  state: FoldState,
  present: ReadonlySet<string>,
  latestEntityOp: ReadonlyMap<string, Stamp>,
): {
  readonly chain: string[]
  readonly dangling: boolean
  readonly canonical: string | undefined
} {
  const chain = [name]
  let current = name
  for (let depth = 0; depth < 32; depth += 1) {
    const step = aliasChainStep(chain, current, state, present, latestEntityOp)
    if (step.kind === "done") {
      return { chain, dangling: step.dangling, canonical: step.canonical }
    }
    current = step.target
  }
  return { chain, dangling: false, canonical: undefined }
}

function aliasInfoFrom(
  ops: readonly Operation[],
  state: ReturnType<typeof foldState>,
  name: string,
): {
  readonly name: string
  readonly canonical: string | undefined
  readonly chain: readonly string[]
  readonly dangling: boolean
  readonly present: boolean
} {
  const present = new Set(state.graph().entities.map((entity) => entity.name))
  const latestEntityOp = latestEntityStamps(ops)
  const { chain, dangling, canonical } = walkAliasChain(name, state, present, latestEntityOp)
  return {
    name,
    canonical,
    chain,
    dangling,
    present: present.has(name),
  }
}

interface NeighbourhoodIndex {
  /** Undirected neighbours, including a self loop as its own neighbour. */
  readonly neighbours: Map<string, Set<string>>
  /** Neighbours per relation type, including self loops under their own node. */
  readonly byType: Map<string, Map<string, Set<string>>>
}

const neighbourhoodIndexes = new WeakMap<KnowledgeGraph, NeighbourhoodIndex>()

function addNeighbourSet(map: Map<string, Set<string>>, from: string, to: string): void {
  const set = map.get(from) ?? new Set<string>()
  set.add(to)
  map.set(from, set)
}

function addTypedNeighbour(
  byType: Map<string, Map<string, Set<string>>>,
  from: string,
  relationType: string,
  to: string,
): void {
  const types = byType.get(from) ?? new Map<string, Set<string>>()
  const neighbours = types.get(relationType) ?? new Set<string>()
  neighbours.add(to)
  types.set(relationType, neighbours)
  byType.set(from, types)
}

/** Adjacency by node and relation type, built once per folded graph object. */
function neighbourhoodIndex(graph: KnowledgeGraph): NeighbourhoodIndex {
  const cached = neighbourhoodIndexes.get(graph)
  if (cached !== undefined) {
    return cached
  }
  const neighbours = new Map<string, Set<string>>()
  const byType = new Map<string, Map<string, Set<string>>>()
  for (const relation of graph.relations) {
    addNeighbourSet(neighbours, relation.from, relation.to)
    addNeighbourSet(neighbours, relation.to, relation.from)
    addTypedNeighbour(byType, relation.from, relation.relationType, relation.to)
    addTypedNeighbour(byType, relation.to, relation.relationType, relation.from)
  }
  const index = { neighbours, byType }
  neighbourhoodIndexes.set(graph, index)
  return index
}

type VersionedEntity = Entity & { readonly version?: string | undefined }

function expansionAdjacency(
  index: NeighbourhoodIndex,
  allowedTypes: ReadonlySet<string> | undefined,
): ReadonlyMap<string, ReadonlySet<string>> {
  if (allowedTypes === undefined) {
    return index.neighbours
  }
  const filtered = new Map<string, Set<string>>()
  for (const [from, byType] of index.byType) {
    for (const [relationType, targets] of byType) {
      if (!allowedTypes.has(relationType)) {
        continue
      }
      for (const target of targets) {
        addNeighbourSet(filtered, from, target)
      }
    }
  }
  return filtered
}

function resolveAliasName(name: string, view: GraphView): string {
  try {
    return aliasInfoFrom(view.visibleOps, view.state, name).canonical ?? name
  } catch {
    return name
  }
}

function resolveExpansionNames(
  names: readonly string[],
  view: GraphView,
  resolveAliases: boolean,
): readonly string[] {
  if (!resolveAliases) {
    return names
  }
  return names.map((name) => resolveAliasName(name, view))
}

function versionedExpansionEntity(entity: Entity, versions: GraphVersionMaps): VersionedEntity {
  const version = versions.entities.get(entity.name)
  return version === undefined ? entity : { ...entity, version }
}

function relationTypeAllowed(
  relation: Relation,
  allowedTypes: ReadonlySet<string> | undefined,
): boolean {
  return allowedTypes === undefined || allowedTypes.has(relation.relationType)
}

function expansionRelations(
  graph: KnowledgeGraph,
  entities: readonly Entity[],
  allowedTypes: ReadonlySet<string> | undefined,
): Relation[] {
  return incidentRelations(graph, entities).filter((relation) =>
    relationTypeAllowed(relation, allowedTypes),
  )
}

/** Whether one observation satisfies the key/value filters of find_nodes. */
function observationMatchesFilters(
  content: string,
  options: Pick<FindNodesOptions, "key" | "value">,
): boolean {
  if (options.key === undefined && options.value === undefined) {
    return true
  }
  if (
    options.key !== undefined &&
    content !== options.key &&
    !content.startsWith(`${options.key}: `)
  ) {
    return false
  }
  if (options.value === undefined) {
    return true
  }
  if (options.key === undefined) {
    return content === options.value
  }
  return (
    content === `${options.key}: ${options.value}` ||
    (content === options.key && options.value === "")
  )
}

/** Apply F6's structured filters to one entity. */
function passesStructuredFilters(
  entity: Entity,
  graph: KnowledgeGraph,
  options: FindNodesOptions,
  touchedSince: ReadonlySet<string> | undefined,
): boolean {
  if (options.entityType !== undefined && entity.entityType !== options.entityType) {
    return false
  }
  if (
    (options.key !== undefined || options.value !== undefined) &&
    !entity.observations.some((content) => observationMatchesFilters(content, options))
  ) {
    return false
  }
  if (options.relatedTo !== undefined) {
    const index = neighbourhoodIndex(graph)
    const related =
      options.relationType === undefined
        ? index.neighbours.get(options.relatedTo)?.has(entity.name) === true
        : index.byType.get(options.relatedTo)?.get(options.relationType)?.has(entity.name) === true
    if (!related) {
      return false
    }
  } else if (
    options.relationType !== undefined &&
    neighbourhoodIndex(graph).byType.get(entity.name)?.has(options.relationType) !== true
  ) {
    return false
  }
  if (touchedSince !== undefined && !touchedSince.has(entity.name)) {
    return false
  }
  return true
}

/** Hide expired observations from an entity when `includeExpired` is false. */
function applyExpiryFilter(entity: Entity, metadata: MetadataView | undefined): Entity | undefined {
  if (metadata === undefined) {
    return entity
  }
  const byContent = metadata.observations.get(entity.name)
  const observations = entity.observations.filter(
    (content) => byContent?.get(content)?.expired !== true,
  )
  if (observations.length === 0 && entity.observations.length > 0) {
    return undefined
  }
  return observations.length === entity.observations.length ? entity : { ...entity, observations }
}

/** Historical ghosts of F37: deleted entities, observations and relations in the retained log. */
interface HistoricalGhost extends Entity {
  readonly state: "deleted" | "historical"
  readonly version: string
  readonly node: string
  readonly ts: string
  readonly actor?: OperationActor | undefined
}

interface HistoricalEntityInfo {
  readonly entityType: string
  readonly op: Operation
}

interface HistoricalObservationEntry {
  added?: Operation
  deleted?: Operation
}

type HistoricalObservations = Map<string, Map<string, HistoricalObservationEntry>>

interface HistoricalRelationEntry {
  readonly relation: Relation
  readonly op: Operation
}

type HistoricalRelations = Map<string, HistoricalRelationEntry>

function historicalOperations(
  allOps: readonly Operation[],
  cutMs: number | undefined,
): Operation[] {
  return [...visibleOperations(allOps).visible]
    .filter((op) => op.type !== "shard.compact")
    .filter((op) => cutMs === undefined || hlcPhysicalMs(op) <= cutMs)
    .sort(compareOperations)
}

function historicalObservationEntry(
  observations: HistoricalObservations,
  entityName: string,
  content: string,
): HistoricalObservationEntry {
  let byContent = observations.get(entityName)
  if (byContent === undefined) {
    byContent = new Map()
    observations.set(entityName, byContent)
  }
  let entry = byContent.get(content)
  if (entry === undefined) {
    entry = {}
    byContent.set(content, entry)
  }
  return entry
}

function applyHistoricalOperation(
  entityInfo: Map<string, HistoricalEntityInfo>,
  observations: HistoricalObservations,
  relations: HistoricalRelations,
  op: Operation,
): void {
  switch (op.type) {
    case "entity.create":
      entityInfo.set(op.name, { entityType: op.entityType, op })
      break
    case "entity.delete": {
      const info = entityInfo.get(op.name)
      if (info !== undefined) {
        entityInfo.set(op.name, { entityType: info.entityType, op })
      }
      break
    }
    case "observation.add": {
      if (!entityInfo.has(op.entityName)) {
        entityInfo.set(op.entityName, { entityType: "unknown", op })
      }
      historicalObservationEntry(observations, op.entityName, op.content).added = op
      break
    }
    case "observation.delete":
      historicalObservationEntry(observations, op.entityName, op.content).deleted = op
      break
    case "relation.add":
    case "relation.delete": {
      const relation = { from: op.from, to: op.to, relationType: op.relationType }
      relations.set(relationKey(relation), { relation, op })
      break
    }
    default:
      break
  }
}

function historicalObservationEvents(
  contents: ReadonlyMap<string, HistoricalObservationEntry> | undefined,
): Operation[] {
  if (contents === undefined) {
    return []
  }
  const events: Operation[] = []
  for (const entry of contents.values()) {
    if (entry.added !== undefined) {
      events.push(entry.added)
    }
    if (entry.deleted !== undefined) {
      events.push(entry.deleted)
    }
  }
  return events
}

function historicalObservedContents(
  contents: ReadonlyMap<string, HistoricalObservationEntry> | undefined,
): string[] {
  if (contents === undefined) {
    return []
  }
  const observations: string[] = []
  for (const [content, entry] of contents) {
    if (entry.added !== undefined) {
      observations.push(content)
    }
  }
  return observations
}

function hasDeletedObservation(
  contents: ReadonlyMap<string, HistoricalObservationEntry> | undefined,
): boolean {
  if (contents === undefined) {
    return false
  }
  for (const entry of contents.values()) {
    if (entry.deleted !== undefined) {
      return true
    }
  }
  return false
}

function historicalEntityState(
  info: HistoricalEntityInfo,
  contents: ReadonlyMap<string, HistoricalObservationEntry> | undefined,
): HistoricalGhost["state"] | "current" {
  if (info.op.type === "entity.delete") {
    return "deleted"
  }
  return hasDeletedObservation(contents) ? "historical" : "current"
}

function newestHistoricalOperation(infoOp: Operation, events: readonly Operation[]): Operation {
  let newest = infoOp
  for (const op of events) {
    if (compareOperations(op, newest) > 0) {
      newest = op
    }
  }
  return newest
}

function historicalGhost(
  name: string,
  info: HistoricalEntityInfo,
  contents: ReadonlyMap<string, HistoricalObservationEntry> | undefined,
): HistoricalGhost | undefined {
  const state = historicalEntityState(info, contents)
  if (state === "current") {
    return undefined
  }
  const events = historicalObservationEvents(contents)
  const newest = newestHistoricalOperation(info.op, events)
  return {
    name,
    entityType: info.entityType,
    observations: historicalObservedContents(contents),
    state,
    version: newest.id,
    node: newest.node,
    ts: newest.ts,
    ...(newest.actor === undefined ? {} : { actor: newest.actor }),
  }
}

function collectHistorical(
  allOps: readonly Operation[],
  cutMs: number | undefined,
): {
  ghosts: HistoricalGhost[]
  relations: Relation[]
} {
  const entityInfo = new Map<string, HistoricalEntityInfo>()
  const observations: HistoricalObservations = new Map()
  const relations: HistoricalRelations = new Map()
  for (const op of historicalOperations(allOps, cutMs)) {
    applyHistoricalOperation(entityInfo, observations, relations, op)
  }
  const ghosts: HistoricalGhost[] = []
  for (const [name, info] of entityInfo) {
    const ghost = historicalGhost(name, info, observations.get(name))
    if (ghost !== undefined) {
      ghosts.push(ghost)
    }
  }
  return {
    ghosts,
    relations: [...relations.values()].map((entry) => entry.relation),
  }
}

function expandProximityFrontier(
  frontier: readonly string[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  eligible: ReadonlyMap<string, Entity>,
  visited: Set<string>,
  boost: number,
  proximity: Map<string, number>,
): string[] {
  const next: string[] = []
  for (const name of frontier) {
    for (const neighbour of adjacency.get(name) ?? []) {
      if (!eligible.has(neighbour) || visited.has(neighbour)) {
        continue
      }
      visited.add(neighbour)
      next.push(neighbour)
      if (boost > (proximity.get(neighbour) ?? 0)) {
        proximity.set(neighbour, boost)
      }
    }
  }
  return next
}

function proximityBoosts(
  entries: readonly ScoredEntity[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  depth: number,
  eligible: ReadonlyMap<string, Entity>,
): Map<string, number> {
  const proximity = new Map<string, number>()
  for (const seed of entries) {
    if (seed.score <= 0) {
      continue
    }
    const visited = new Set<string>([seed.entity.name])
    let frontier: string[] = [seed.entity.name]
    for (let hop = 1; hop <= depth && frontier.length > 0; hop += 1) {
      const boost = seed.score * 0.5 ** hop
      frontier = expandProximityFrontier(frontier, adjacency, eligible, visited, boost, proximity)
    }
  }
  return proximity
}

function boostedProximityEntry(
  entry: ScoredEntity,
  proximity: ReadonlyMap<string, number>,
): ScoredEntity {
  const boost = proximity.get(entry.entity.name) ?? 0
  const components: Record<string, number> = {
    ...entry.components,
    ...(boost > 0 ? { proximity: boost } : {}),
  }
  return {
    entity: entry.entity,
    score: Math.max(entry.score, boost),
    components,
  }
}

function mergeProximityEntries(
  entries: readonly ScoredEntity[],
  proximity: ReadonlyMap<string, number>,
  eligible: ReadonlyMap<string, Entity>,
): ScoredEntity[] {
  const byName = new Map(entries.map((entry) => [entry.entity.name, entry]))
  const result = entries.map((entry) => boostedProximityEntry(entry, proximity))
  for (const [name, boost] of proximity) {
    if (byName.has(name)) {
      continue
    }
    const entity = eligible.get(name)
    if (entity === undefined) {
      continue
    }
    result.push({
      entity,
      score: boost,
      components: { bm25: 0, proximity: boost },
    })
  }
  return result
}

/** Add graph-proximity neighbours with a decaying boost that never overtakes a seed. */
function applyProximity(
  entries: readonly ScoredEntity[],
  graph: KnowledgeGraph,
  depth: number,
  eligible: ReadonlyMap<string, Entity>,
): ScoredEntity[] {
  const adjacency = neighbourhoodIndex(graph).neighbours
  const proximity = proximityBoosts(entries, adjacency, depth, eligible)
  return mergeProximityEntries(entries, proximity, eligible)
}

/** True when the cache covers exactly the current shard set. */
function sameShardSet(cache: FoldCache, snapshots: readonly ShardSnapshot[]): boolean {
  if (cache.shards.size !== snapshots.length) {
    return false
  }
  return snapshots.every((snapshot) => cache.shards.has(snapshot.name))
}

function incidentRelations(graph: KnowledgeGraph, entities: readonly Entity[]): Relation[] {
  const names = new Set(entities.map((entity) => entity.name))
  return graph.relations.filter((relation) => names.has(relation.from) || names.has(relation.to))
}

/** Apply a whole-graph read's type filter and page, with the incident relations. */
function pageGraph(graph: KnowledgeGraph, options: ReadGraphOptions): KnowledgeGraph {
  const matched =
    options.entityTypes === undefined
      ? graph.entities
      : graph.entities.filter((entity) => options.entityTypes?.includes(entity.entityType))
  const entities = page(matched, options)
  return { entities, relations: incidentRelations(graph, entities) }
}

/** True when an operation can change the content of the named entity. */
function entityContentTouches(op: Operation, name: string): boolean {
  switch (op.type) {
    case "entity.create":
    case "entity.delete":
      return op.name === name
    case "observation.add":
    case "observation.delete":
      return op.entityName === name
    case "relation.add":
    case "relation.delete":
    case "shard.compact":
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
    case "conflict.settle":
    case "entity.alias":
    case "entity.alias.remove":
    case "purge.marker":
    case "purge.redacted":
    case "purge.ack":
      return false
  }
}

/** The overlap a changes window reaches back, so a lagging peer clock loses nothing. */
const SINCE_OVERLAP_MS = 5 * 60_000

/** The default review window for entities not confirmed lately. */
const REVIEW_DAYS_DEFAULT = 30

/** One day in milliseconds. */
const DAY_MS = 24 * 60 * 60 * 1000

/** How long an entity may go unconfirmed before `stats` calls it stale. */
const STALE_AFTER_MS = 90 * 24 * 60 * 60_000

/** The first wait after a failed compaction pass, and the longest it may grow to. */
const COMPACTION_BACKOFF_MS = 30_000
const COMPACTION_MAX_BACKOFF_MS = 15 * 60_000

/** The page a history read returns when none is asked for, and the most it will take. */
const HISTORY_DEFAULT_LIMIT = 50
export const HISTORY_MAX_LIMIT = 500

/** How many entries the largest list reports. */
const LARGEST_LIMIT = 10

/** A name order that does not depend on the locale of the machine. */
function compareNames(
  left: string | { readonly name: string },
  right: string | { readonly name: string },
): number {
  return compareStrings(
    typeof left === "string" ? left : left.name,
    typeof right === "string" ? right : right.name,
  )
}

/** What the operation wrote, as a value an agent can read beside its node and stamp. */
function opValue(op: Operation): string {
  switch (op.type) {
    case "entity.create":
      return op.entityType
    case "entity.delete":
    case "observation.delete":
    case "relation.delete":
      return "(deleted)"
    case "observation.add":
      return op.content
    case "relation.add":
      return "(present)"
    case "shard.compact":
      return "(compaction)"
    case "observation.annotate":
      return "(annotation)"
    case "observation.confirm":
      return "(confirmed)"
    case "observation.metadata.clear":
      return "(metadata cleared)"
    case "observation.attachment":
      return `(attachment ${op.hash})`
    case "conflict.settle":
      return `(settled ${op.value})`
    case "entity.alias":
      return op.target
    case "entity.alias.remove":
      return "(alias removed)"
    case "purge.marker":
      return `(purge marker ${op.markerId})`
    case "purge.redacted":
      return `(redacted ${op.opaqueRef})`
    case "purge.ack":
      return `(purge ack ${op.markerId})`
  }
}

/** The payload of an operation as one line, for a history entry. */
function opDetail(op: Operation): string {
  switch (op.type) {
    case "entity.create":
      return op.entityType
    case "entity.delete":
      return "(deleted)"
    case "observation.add":
    case "observation.delete":
      return op.content
    case "relation.add":
    case "relation.delete":
      return `${op.from} -> ${op.to} : ${op.relationType}`
    case "shard.compact":
      return `generation ${op.generation}`
    case "observation.annotate": {
      const parts: string[] = [`observes ${JSON.stringify(op.content)}`]
      if (op.source !== undefined) {
        parts.push(`source=${op.source}`)
      }
      if (op.expiresAt !== undefined) {
        parts.push(`expiresAt=${op.expiresAt}`)
      }
      return parts.join(" ")
    }
    case "observation.confirm":
      return `confirms ${JSON.stringify(op.content)}`
    case "observation.metadata.clear":
      return `clears ${op.fields.join(",")} on ${JSON.stringify(op.content)}`
    case "observation.attachment":
      return `attaches ${op.hash} (${op.mime}) to ${JSON.stringify(op.content)}`
    case "conflict.settle":
      return `settle ${JSON.stringify(op.target)} present=${op.present}`
    case "entity.alias":
      return `${op.alias} -> ${op.target}`
    case "entity.alias.remove":
      return `remove alias ${op.alias}`
    case "purge.marker":
      return `marker ${op.markerId} (${op.targets.opIds.length} ids, ${op.targets.digests.length} digests)`
    case "purge.redacted":
      return `${op.opaqueRef} for ${op.targetOpId}`
    case "purge.ack":
      return `${op.markerId} by ${op.ackingNode}`
  }
}

/** Whether two entities carry the same type and observation list. */
function sameEntity(left: Entity, right: Entity): boolean {
  return (
    left.entityType === right.entityType &&
    left.observations.length === right.observations.length &&
    left.observations.every((content, index) => content === right.observations[index])
  )
}

/** The observation content an operation touches, when it touches one. */
function historyObservationContent(op: Operation): string | undefined {
  switch (op.type) {
    case "observation.add":
    case "observation.delete":
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return op.content
    case "conflict.settle":
      return op.target.content
    default:
      return undefined
  }
}

/** Sort two scored entities by newest touching operation first. */
function compareRecency(
  latestByEntity: ReadonlyMap<string, Operation>,
  left: { readonly entity: Entity; readonly score: number },
  right: { readonly entity: Entity; readonly score: number },
): number {
  const leftOp = latestByEntity.get(left.entity.name)
  const rightOp = latestByEntity.get(right.entity.name)
  const leftMs = leftOp === undefined ? 0 : hlcPhysicalMs(leftOp)
  const rightMs = rightOp === undefined ? 0 : hlcPhysicalMs(rightOp)
  if (leftMs !== rightMs) {
    return rightMs - leftMs
  }
  if (leftOp !== undefined && rightOp !== undefined) {
    const operationOrder = compareOperations(rightOp, leftOp)
    if (operationOrder !== 0) {
      return operationOrder
    }
  }
  return compareNames(left.entity, right.entity)
}

interface HistoryWindow {
  readonly sinceMs?: number | undefined
  readonly untilMs?: number | undefined
}

/** Parse and validate the optional since/until window of read_history. */
function historyTimeWindow(options: Pick<HistoryOptions, "since" | "until">): HistoryWindow {
  const sinceMs = options.since === undefined ? undefined : parseIsoTimestamp(options.since)
  if (options.since !== undefined && sinceMs === undefined) {
    throw new Error(`since must be an ISO-8601 timestamp, got ${JSON.stringify(options.since)}`)
  }
  const untilMs = options.until === undefined ? undefined : parseIsoTimestamp(options.until)
  if (options.until !== undefined && untilMs === undefined) {
    throw new Error(`until must be an ISO-8601 timestamp, got ${JSON.stringify(options.until)}`)
  }
  if (sinceMs !== undefined && untilMs !== undefined && sinceMs > untilMs) {
    throw new Error("since must not be after until")
  }
  return { sinceMs, untilMs }
}

/** The entity name a history entry reports for one operation, or undefined when filtered out. */
function matchingHistoryEntity(
  op: Operation,
  options: HistoryOptions,
  wanted: ReadonlySet<string> | undefined,
  window: HistoryWindow,
): string | undefined {
  if (op.type === "shard.compact") {
    return undefined
  }
  if (options.session !== undefined && op.session !== options.session) {
    return undefined
  }
  const physical = hlcPhysicalMs(op)
  if (window.sinceMs !== undefined && physical < window.sinceMs) {
    return undefined
  }
  if (window.untilMs !== undefined && physical > window.untilMs) {
    return undefined
  }
  const observationContent = historyObservationContent(op)
  if (options.content !== undefined && observationContent !== options.content) {
    return undefined
  }
  if (
    options.key !== undefined &&
    (observationContent === undefined || observationKeyToken(observationContent) !== options.key)
  ) {
    return undefined
  }
  const names = namesIn(op)
  const candidates = wanted === undefined ? names : names.filter((name) => wanted.has(name))
  return candidates[0]
}

/** The newest touching operation for every entity name up to an optional cut. */
function latestTouchingOperations(
  ops: readonly Operation[],
  cutMs: number | undefined,
): Map<string, Operation> {
  const latest = new Map<string, Operation>()
  for (const op of ops) {
    if (op.type === "shard.compact") {
      continue
    }
    if (cutMs !== undefined && hlcPhysicalMs(op) > cutMs) {
      continue
    }
    for (const name of namesIn(op)) {
      const current = latest.get(name)
      if (current === undefined || compareOperations(op, current) > 0) {
        latest.set(name, op)
      }
    }
  }
  return latest
}

/** Newest first, with the sequence breaking a tie inside one millisecond. */
function compareNewest(left: Operation, right: Operation): number {
  return compareStrings(right.ts, left.ts) || right.seq - left.seq
}

/** One element to settle: either an observation or a relation, with its label. */
interface ElementSpec {
  readonly element: string
  readonly observation?: { readonly entityName: string; readonly content: string }
  readonly relation?: { readonly from: string; readonly to: string; readonly relationType: string }
}

/** Read one settle request, refusing an entry that names nothing or both shapes. */
function elementSpec(input: ResolveInput): ElementSpec {
  const hasObservation = input.entityName !== undefined && input.content !== undefined
  const hasRelation =
    input.from !== undefined && input.to !== undefined && input.relationType !== undefined
  if (hasObservation === hasRelation) {
    throw new Error(
      "each element names either an observation (entityName and content) or a relation " +
        "(from, to and relationType), never both and never neither",
    )
  }
  if (hasObservation) {
    return {
      element: `observation "${input.entityName}" "${input.content}"`,
      observation: { entityName: input.entityName ?? "", content: input.content ?? "" },
    }
  }
  return {
    element: `relation "${input.from}" -> "${input.to}" : ${input.relationType}`,
    relation: {
      from: input.from ?? "",
      to: input.to ?? "",
      relationType: input.relationType ?? "",
    },
  }
}

/** One level of the walk: add what fits, and report the next frontier. */
function visitLevel(
  frontier: readonly string[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  seen: Set<string>,
  limit: number,
): { next: Set<string>; truncated: boolean } {
  const next = new Set<string>()
  let truncated = false
  for (const name of frontier) {
    if (seen.has(name)) {
      continue
    }
    if (seen.size >= limit) {
      truncated = true
      continue
    }
    seen.add(name)
    for (const neighbour of adjacency.get(name) ?? []) {
      if (!seen.has(neighbour)) {
        next.add(neighbour)
      }
    }
  }
  return { next, truncated }
}

/** Breadth-first walk over an undirected adjacency map, capped in name order. */
function walkNeighbours(
  start: readonly string[],
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  depth: number,
  limit: number,
): { seen: Set<string>; truncated: boolean } {
  const seen = new Set<string>()
  let frontier = [...start]
  let truncated = false
  for (let hop = 0; hop <= depth && frontier.length > 0; hop += 1) {
    const level = visitLevel(frontier, adjacency, seen, limit)
    truncated = truncated || level.truncated
    frontier = [...level.next].sort(compareNames)
  }
  return { seen, truncated }
}

/** Whether the fold currently holds the element a settle request names. */
function isPresent(
  spec: ElementSpec,
  entities: ReadonlyMap<string, Entity>,
  relations: ReadonlySet<string>,
): boolean {
  const { observation, relation } = spec
  if (observation !== undefined) {
    return entities.get(observation.entityName)?.observations.includes(observation.content) ?? false
  }
  return relations.has(relationKey(relation ?? { from: "", to: "", relationType: "" }))
}

/** The one operation a settle writes, for the outcome it asks for. */
function settleDraft(input: ResolveInput, spec: ElementSpec): OperationDraft | undefined {
  const { observation, relation } = spec
  if (observation !== undefined) {
    return input.keep
      ? { type: "observation.add", ...observation, slot: 0 }
      : { type: "observation.delete", ...observation }
  }
  if (relation !== undefined) {
    return input.keep
      ? { type: "relation.add", ...relation }
      : { type: "relation.delete", ...relation }
  }
  return undefined
}

/** The conflict.settle marker that closes a contested element. */
function settleMarkerDraft(input: ResolveInput, spec: ElementSpec): OperationDraft {
  if (spec.observation !== undefined) {
    const { entityName, content } = spec.observation
    return {
      type: "conflict.settle",
      target: { entityName, content },
      present: input.keep,
      value: input.keep ? `${entityName}: ${content}` : "",
    }
  }
  const relation = spec.relation ?? { from: "", to: "", relationType: "" }
  return {
    type: "conflict.settle",
    target: relation,
    present: input.keep,
    value: input.keep ? `${relation.from}|${relation.to}|${relation.relationType}` : "",
  }
}

function validateResolveTargets(
  spec: ElementSpec,
  entities: ReadonlyMap<string, Entity>,
  keep: boolean,
): void {
  const { observation, relation } = spec
  if (observation !== undefined && !entities.has(observation.entityName)) {
    throw new Error(`Entity with name ${observation.entityName} not found`)
  }
  if (relation !== undefined && keep) {
    for (const name of [relation.from, relation.to]) {
      if (!entities.has(name)) {
        throw new Error(`Entity with name ${name} not found`)
      }
    }
  }
}

function updatedResolveObservations(entity: Entity, content: string, keep: boolean): string[] {
  return keep
    ? [...entity.observations, content]
    : entity.observations.filter((value) => value !== content)
}

function applySettleToWorking(
  input: ResolveInput,
  spec: ElementSpec,
  entities: Map<string, Entity>,
  relations: Set<string>,
): void {
  const { observation, relation } = spec
  if (observation !== undefined) {
    const entity = entities.get(observation.entityName)
    if (entity === undefined) {
      return
    }
    entities.set(observation.entityName, {
      ...entity,
      observations: updatedResolveObservations(entity, observation.content, input.keep),
    })
    return
  }
  if (relation !== undefined) {
    const key = relationKey(relation)
    if (input.keep) {
      relations.add(key)
    } else {
      relations.delete(key)
    }
  }
}

/** Plan one settle: no draft when the fold already agrees, one draft otherwise. */
function planResolve(
  input: ResolveInput,
  entities: Map<string, Entity>,
  relations: Set<string>,
  drafts: OperationDraft[],
  contested: boolean,
): ResolvedElement {
  const spec = elementSpec(input)
  validateResolveTargets(spec, entities, input.keep)
  const agrees = isPresent(spec, entities, relations) === input.keep
  if (agrees && !contested) {
    return { element: spec.element, keep: input.keep, changed: false }
  }
  if (!agrees) {
    const draft = settleDraft(input, spec)
    if (draft !== undefined) {
      drafts.push(draft)
      applySettleToWorking(input, spec, entities, relations)
    }
  }
  if (contested) {
    drafts.push(settleMarkerDraft(input, spec))
  }
  return { element: spec.element, keep: input.keep, changed: true }
}

/** What the operations of one window touched, per entity, and what they deleted. */
interface WindowInfo {
  readonly touched: Map<
    string,
    { readonly nodes: Set<string>; readonly relationTypes: Set<string> }
  >
  readonly removed: Map<string, Set<string>>
}

function touch(
  window: WindowInfo,
  name: string,
  op: Operation,
): { readonly nodes: Set<string>; readonly relationTypes: Set<string> } {
  let entry = window.touched.get(name)
  if (entry === undefined) {
    entry = { nodes: new Set(), relationTypes: new Set() }
    window.touched.set(name, entry)
  }
  entry.nodes.add(op.node)
  return entry
}

function observeWindowOp(window: WindowInfo, op: Operation): void {
  for (const name of namesIn(op)) {
    const entry = touch(window, name, op)
    if (op.type === "relation.add" || op.type === "relation.delete") {
      entry.relationTypes.add(op.relationType)
    }
  }
  if (op.type === "entity.delete") {
    const nodes = window.removed.get(op.name) ?? new Set<string>()
    nodes.add(op.node)
    window.removed.set(op.name, nodes)
  }
}

/** The entities an operation in the legacy ts-based window touched, and the names it deleted. */
function windowOf(ops: readonly Operation[], sinceText: string, untilText: string): WindowInfo {
  const window: WindowInfo = { touched: new Map(), removed: new Map() }
  for (const op of ops) {
    if (op.type === "shard.compact" || op.ts < sinceText || op.ts > untilText) {
      continue
    }
    observeWindowOp(window, op)
  }
  return window
}

/** F1's explicit half-open window `(sinceMs, untilMs]` on the HLC-physical basis. */
function windowOfHlc(ops: readonly Operation[], sinceMs: number, untilMs: number): WindowInfo {
  const window: WindowInfo = { touched: new Map(), removed: new Map() }
  for (const op of ops) {
    if (op.type === "shard.compact") {
      continue
    }
    const physical = hlcPhysicalMs(op)
    if (physical <= sinceMs || physical > untilMs) {
      continue
    }
    observeWindowOp(window, op)
  }
  return window
}

/**
 * Apply F2's composed filters to a window and the graph at its cut. A deleted
 * name matches `entity` and `node` but is omitted when `entityType` or
 * `relation` is asked, because the fold no longer holds its type/relations.
 */
function selectChanges(
  graph: KnowledgeGraph,
  window: WindowInfo,
  options: ChangesOptions,
): { entities: Entity[]; deleted: string[] } {
  const byName = new Map(graph.entities.map((entity) => [entity.name, entity]))
  const entities = graph.entities.filter((entity) => {
    const entry = window.touched.get(entity.name)
    if (entry === undefined) {
      return false
    }
    return matchesFilters(entity.name, entry.nodes, entry.relationTypes, entity.entityType, options)
  })
  const deleted = [...window.removed.entries()]
    .filter(([name, nodes]) => {
      if (byName.has(name)) {
        return false
      }
      if (options.entityType !== undefined || options.relation !== undefined) {
        return false
      }
      return matchesDeletedFilters(name, nodes, options)
    })
    .map(([name]) => name)
    .sort(compareNames)
  return { entities, deleted }
}

function matchesFilters(
  name: string,
  nodes: ReadonlySet<string>,
  relationTypes: ReadonlySet<string>,
  entityType: string,
  options: ChangesOptions,
): boolean {
  if (options.entity !== undefined && name !== options.entity) {
    return false
  }
  if (options.node !== undefined && !nodes.has(options.node)) {
    return false
  }
  if (options.entityType !== undefined && entityType !== options.entityType) {
    return false
  }
  if (options.relation !== undefined && !relationTypes.has(options.relation)) {
    return false
  }
  return true
}

function matchesDeletedFilters(
  name: string,
  nodes: ReadonlySet<string>,
  options: ChangesOptions,
): boolean {
  if (options.entity !== undefined && name !== options.entity) {
    return false
  }
  if (options.node !== undefined && !nodes.has(options.node)) {
    return false
  }
  return true
}

/** Validate the optional metadata fields of one `set_observations` entry. */
function validateObservationSetMetadata(entry: ObservationSetInput): void {
  if (entry.expiresAt !== undefined && !isIsoTimestamp(entry.expiresAt)) {
    throw new Error(
      `expiresAt must be an ISO-8601 timestamp, got ${JSON.stringify(entry.expiresAt)}`,
    )
  }
}

type MutableMetadata = Map<string, Map<string, ObservationMetadataView>>

interface LogicalStamp {
  readonly at: string
  readonly by: string
}

interface MetadataStamps {
  readonly annotation?: LogicalStamp | undefined
  readonly attachments: ReadonlyMap<string, LogicalStamp>
}

const metadataStamps = new WeakMap<ObservationMetadataView, MetadataStamps>()

function cloneObservationMetadata(entry: ObservationMetadataView): ObservationMetadataView {
  return {
    ...entry,
    ...(entry.attachments === undefined
      ? {}
      : { attachments: entry.attachments.map((attachment) => ({ ...attachment })) }),
  }
}

function metadataStampsFor(
  state: FoldState,
  entityName: string,
  content: string,
  entry: ObservationMetadataView,
): MetadataStamps {
  const obsKey = observationContentKey(entityName, content)
  const annotation = state.annotations.get(obsKey)
  const attachments = new Map<string, LogicalStamp>()
  for (const attachment of entry.attachments ?? []) {
    const record = state.attachments.get(observationAttachmentKey(obsKey, attachment.hash))
    if (record !== undefined) {
      attachments.set(attachment.hash, { at: record.at, by: record.by })
    }
  }
  return {
    ...(annotation === undefined ? {} : { annotation: { at: annotation.at, by: annotation.by } }),
    attachments,
  }
}

function mutableMetadata(state: FoldState): MutableMetadata {
  const metadata = state.metadataView()
  const copy: MutableMetadata = new Map()
  for (const [entityName, byContent] of metadata.observations) {
    const entries = new Map<string, ObservationMetadataView>()
    for (const [content, entry] of byContent) {
      const cloned = cloneObservationMetadata(entry)
      metadataStamps.set(cloned, metadataStampsFor(state, entityName, content, entry))
      entries.set(content, cloned)
    }
    copy.set(entityName, entries)
  }
  return copy
}

/** Draft the fresh metadata ops that copy one observation's metadata to a new key. */
function metadataCopyDrafts(
  metadata: MutableMetadata,
  fromEntity: string,
  fromContent: string,
  toEntity: string,
  toContent: string,
  drafts: OperationDraft[],
): void {
  const entry = metadata.get(fromEntity)?.get(fromContent)
  if (entry === undefined) {
    return
  }
  const stamps = metadataStamps.get(entry)
  if (entry.source !== undefined || entry.expiresAt !== undefined) {
    drafts.push(
      annotationDraft(toEntity, toContent, {
        source: entry.source,
        expiresAt: entry.expiresAt,
        ...(stamps?.annotation === undefined
          ? {}
          : { at: stamps.annotation.at, by: stamps.annotation.by }),
      }),
    )
  }
  if (entry.confirmedAt !== undefined) {
    drafts.push(
      confirmationDraft(toEntity, toContent, {
        at: entry.confirmedAt,
        ...(entry.confirmedBy === undefined ? {} : { by: entry.confirmedBy }),
      }),
    )
  }
  for (const attachment of entry.attachments ?? []) {
    const stamp = stamps?.attachments.get(attachment.hash)
    drafts.push(
      attachmentDraft(toEntity, toContent, {
        ...attachment,
        ...(stamp === undefined ? {} : { at: stamp.at, by: stamp.by }),
      }),
    )
  }
  const byContent = metadata.get(toEntity) ?? new Map<string, ObservationMetadataView>()
  const cloned = cloneObservationMetadata(entry)
  if (stamps !== undefined) {
    metadataStamps.set(cloned, stamps)
  }
  byContent.set(toContent, cloned)
  metadata.set(toEntity, byContent)
}

function observationSetTarget(
  entry: ObservationSetInput,
  working: Map<string, string[]>,
): string[] {
  if (entry.key.includes(": ")) {
    throw new Error(
      `a key must not contain a colon followed by a space (got ${JSON.stringify(entry.key)})`,
    )
  }
  validateObservationSetMetadata(entry)
  const observations = working.get(entry.entityName)
  if (observations === undefined) {
    throw new Error(`Entity with name ${entry.entityName} not found`)
  }
  return observations
}

function planObservationSetContent(
  entry: ObservationSetInput,
  observations: readonly string[],
  working: Map<string, string[]>,
  drafts: OperationDraft[],
): { readonly content: string; readonly action: SetObservationResult["action"] } {
  const opening = drafts.length
  const prefix = `${entry.key}: `
  const owned = observations.filter(
    (content) => content === entry.key || content.startsWith(prefix),
  )
  const content = `${prefix}${entry.value}`
  // Writing the value the key already holds must not delete it: only the contents that
  // differ from the chosen one are tombstoned, and the chosen one is added only when absent.
  const stale = owned.filter((previous) => previous !== content)
  for (const previous of new Set(stale)) {
    drafts.push({ type: "observation.delete", entityName: entry.entityName, content: previous })
  }
  const present = owned.includes(content)
  if (!present) {
    drafts.push({ type: "observation.add", entityName: entry.entityName, content, slot: 0 })
  }
  working.set(entry.entityName, [
    ...observations.filter((value) => value === content || !stale.includes(value)),
    ...(present ? [] : [content]),
  ])
  const action = owned.length === 0 ? "added" : drafts.length > opening ? "replaced" : "unchanged"
  return { content, action }
}

function observationSetAnnotationDraft(
  entry: ObservationSetInput,
  content: string,
): OperationDraft {
  return annotationDraft(entry.entityName, content, {
    source: entry.source,
    expiresAt: entry.expiresAt,
  })
}

function unchangedObservationSetResult(
  entry: ObservationSetInput,
  content: string,
  hasAnnotation: boolean,
  drafts: OperationDraft[],
): SetObservationResult {
  let confirmed = false
  let metadataUpdated = false
  if (entry.confirm === true) {
    drafts.push(confirmationDraft(entry.entityName, content))
    confirmed = true
  }
  if (hasAnnotation) {
    drafts.push(observationSetAnnotationDraft(entry, content))
    metadataUpdated = true
  }
  return {
    entityName: entry.entityName,
    key: entry.key,
    content,
    action: "unchanged",
    ...(confirmed ? { confirmed: true } : {}),
    ...(metadataUpdated ? { metadataUpdated: true } : {}),
  }
}

/** Plan one `key: value` write against the working view, and report what it did. */
function planObservationSet(
  entry: ObservationSetInput,
  working: Map<string, string[]>,
  drafts: OperationDraft[],
): SetObservationResult {
  const observations = observationSetTarget(entry, working)
  const { content, action } = planObservationSetContent(entry, observations, working, drafts)
  const hasAnnotation = entry.source !== undefined || entry.expiresAt !== undefined
  if (action === "unchanged") {
    return unchangedObservationSetResult(entry, content, hasAnnotation, drafts)
  }
  if (hasAnnotation) {
    drafts.push(observationSetAnnotationDraft(entry, content))
  }
  return {
    entityName: entry.entityName,
    key: entry.key,
    content,
    action,
  }
}

function compareReviewItems(left: ReviewItem, right: ReviewItem): number {
  return (
    compareStrings(left.kind, right.kind) ||
    compareStrings(left.entityName ?? "", right.entityName ?? "") ||
    compareStrings(left.content ?? "", right.content ?? "") ||
    compareStrings(left.element ?? "", right.element ?? "")
  )
}

function liveObservationContents(graph: KnowledgeGraph, entityName: string): Set<string> {
  const entity = graph.entities.find((candidate) => candidate.name === entityName)
  return new Set(entity?.observations ?? [])
}

function liveExpiry(
  content: string,
  expiry: string | undefined,
  nowMs: number,
  liveContents: ReadonlySet<string>,
): string | undefined {
  if (expiry === undefined) {
    return undefined
  }
  const expiresMs = Date.parse(expiry)
  return Number.isFinite(expiresMs) && expiresMs <= nowMs && liveContents.has(content)
    ? expiry
    : undefined
}

function expiredReviewItems(
  metadata: MetadataView,
  graph: KnowledgeGraph,
  nowMs: number,
): ReviewItem[] {
  const items: ReviewItem[] = []
  for (const [entityName, byContent] of metadata.observations) {
    const liveContents = liveObservationContents(graph, entityName)
    for (const [content, entry] of byContent) {
      const expiry = liveExpiry(content, entry.expiresAt, nowMs, liveContents)
      if (expiry === undefined) {
        continue
      }
      items.push({
        kind: "expired",
        reason: `expired since ${expiry}`,
        entityName,
        content,
        expiresAt: expiry,
      })
    }
  }
  return items
}

function unconfirmedReviewItem(
  entityName: string,
  days: number,
  newest: string | undefined,
): ReviewItem {
  return {
    kind: "unconfirmed",
    reason: `not confirmed for ${days} days`,
    entityName,
    ...(newest === undefined ? {} : { lastTouched: newest }),
  }
}

interface BlobDetachTarget {
  readonly entityName: string
  readonly content: string
  readonly attachments: readonly {
    readonly hash: string
    readonly mime: string
    readonly name?: string | undefined
  }[]
}

function blobDetachTargets(metadata: MetadataView, input: DeleteBlobInput): BlobDetachTarget[] {
  const targets: BlobDetachTarget[] = []
  for (const [entityName, byContent] of metadata.observations) {
    if (input.entityName !== undefined && entityName !== input.entityName) {
      continue
    }
    for (const [content, entry] of byContent) {
      if (input.content !== undefined && content !== input.content) {
        continue
      }
      const attachments = entry.attachments ?? []
      if (attachments.some((attachment) => attachment.hash === input.hash)) {
        targets.push({ entityName, content, attachments })
      }
    }
  }
  return targets
}

function blobDetachDrafts(targets: readonly BlobDetachTarget[], hash: string): OperationDraft[] {
  const drafts: OperationDraft[] = []
  for (const target of targets) {
    drafts.push(metadataClearDraft(target.entityName, target.content, "attachment"))
    for (const attachment of target.attachments) {
      if (attachment.hash === hash) {
        continue
      }
      drafts.push(
        attachmentDraft(target.entityName, target.content, {
          hash: attachment.hash,
          mime: attachment.mime,
          ...(attachment.name === undefined ? {} : { name: attachment.name }),
        }),
      )
    }
  }
  return drafts
}

function remainingBlobReferences(
  metadata: MetadataView,
  detached: readonly DeletedBlobLink[],
  hash: string,
): number {
  const detachedKeys = new Set(
    detached.map((link) => observationContentKey(link.entityName, link.content)),
  )
  let count = 0
  for (const [entityName, byContent] of metadata.observations) {
    for (const [content, entry] of byContent) {
      if (detachedKeys.has(observationContentKey(entityName, content))) {
        continue
      }
      if ((entry.attachments ?? []).some((attachment) => attachment.hash === hash)) {
        count += 1
      }
    }
  }
  return count
}

function unconfirmedReviewItems(
  graph: KnowledgeGraph,
  freshness: ReadonlyMap<string, string>,
  cutoffMs: number,
  days: number,
): ReviewItem[] {
  const items: ReviewItem[] = []
  for (const entity of graph.entities) {
    const newest = freshness.get(entity.name)
    if (newest === undefined || Date.parse(newest) < cutoffMs) {
      items.push(unconfirmedReviewItem(entity.name, days, newest))
    }
  }
  return items
}

function contestedReviewItems(conflicts: readonly ConflictEntry[]): ReviewItem[] {
  return conflicts.map((entry) => ({
    kind: "contested",
    reason: "contested by multiple authors",
    element: entry.element,
  }))
}

/**
 * Freshness per entity for stats, health and review: the newest graph
 * operation touching it, or the logical time of its newest visible confirmation.
 */
function freshnessFrom(ops: readonly Operation[], metadata: MetadataView): Map<string, string> {
  const newest = new Map<string, string>()
  const update = (name: string, at: string): void => {
    const current = newest.get(name)
    if (current === undefined || at > current) {
      newest.set(name, at)
    }
  }
  for (const op of ops) {
    if (!isGraphOperation(op) || op.type === "shard.compact") {
      continue
    }
    for (const name of namesIn(op)) {
      update(name, op.ts)
    }
  }
  for (const [entityName, byContent] of metadata.observations) {
    for (const entry of byContent.values()) {
      if (entry.confirmedAt !== undefined) {
        update(entityName, entry.confirmedAt)
      }
    }
  }
  return newest
}

/** Count the operations and the deletions, and the newest authored timestamp. */
function opCounts(ops: readonly Operation[]): {
  operations: number
  deletions: number
  lastMutation: string | undefined
} {
  let operations = 0
  let deletions = 0
  let lastMutation: string | undefined
  for (const op of ops) {
    if (op.type === "shard.compact") {
      continue
    }
    operations += 1
    if (op.type.endsWith(".delete")) {
      deletions += 1
    }
    if (lastMutation === undefined || compareStrings(op.ts, lastMutation) > 0) {
      lastMutation = op.ts
    }
  }
  return { operations, deletions, lastMutation }
}
