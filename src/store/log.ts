// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomUUID } from "node:crypto"
import { currentAuthoringContext } from "../actor.js"
import {
  closeTornTailText,
  decodeOperations,
  decodeShard,
  encodeOperation,
  encodeOperations,
} from "../graph/codec.js"
import {
  findIdempotencyConflicts,
  foldOperations,
  foldState,
  type IdempotencyConflict,
} from "../graph/fold.js"
import { Hlc, type HlcSnapshot } from "../graph/hlc.js"
import type { IdempotencyRecord, Operation, OperationDraft } from "../graph/operations.js"
import {
  compareOperations,
  describeElement,
  elementEffect,
  elementGroup,
  hlcOf,
  isObservationMetadataOperation,
  maxGeneration,
  OBSERVATION_METADATA_TYPES,
  OPERATION_VERSION,
  OperationSchema,
  observationContentKey,
  operationId,
  relationKey,
} from "../graph/operations.js"
import { collectPurgeState, visibleOperations } from "../graph/purge.js"
import {
  completeTransactionOperations,
  incompleteTransactionGroups,
  reconcileTransactionTags,
} from "../graph/transactions.js"
import {
  DAEMON_SHARD_SUFFIX,
  IMPORT_SHARD_SUFFIX,
  RESTORE_SHARD_SUFFIX,
  writeObjectBytes,
} from "../layout.js"
import type { Metrics } from "../metrics.js"
import {
  compactionContended,
  NO_SHARD,
  nodeOfShard,
  ShardChangedError,
  type SyncBackend,
  shardContended,
  shardName as shardFileName,
} from "../sync/backend.js"
import { type CheckpointInspection, CheckpointStore } from "./checkpoint.js"

/** How many times an append re-derives its sequence after losing the write race. */
const MAX_APPEND_ATTEMPTS = 3

/** One shard's decoded operations and fingerprint, for the F4 incremental fold. */
export interface ShardSnapshot {
  readonly name: string
  readonly token: string
  readonly size: number
  readonly generation: number
  readonly maxSeq: number
  readonly ops: readonly Operation[]
  /**
   * Operations appended to this shard by this log's trusted write-through path
   * since the last snapshot. A consumer may apply only this delta when its saved
   * token/generation still matches; absent means use the full validation path.
   */
  readonly appended?: readonly Operation[] | undefined
}

/** The read/append surface the knowledge graph needs from storage. */
export interface OperationLog {
  /** The node id this log authors for, when it authors at all. */
  readonly nodeId?: string
  /** Every operation from every shard, deduplicated by operation id. */
  read(): Promise<Operation[]>
  /** Per-shard snapshots when the log can expose them (the F4 incremental fold). */
  snapshots?(): Promise<ShardSnapshot[]>
  /** True while this log holds staged operations visible to the current write turn. */
  hasStagedTransaction?(): boolean
  /** Stamp the drafts as this node and append them to the node's own shard. */
  append(drafts: readonly OperationDraft[]): Promise<void>
  /** Rewrite the local shard, keeping only the operations no later one shadows. */
  compact(): Promise<CompactionResult>
  /** Prune the local shard, rewriting only when something was actually dropped. */
  prune(): Promise<PruneResult>
  /** Rewrite the local shard, also dropping the tombstones the guard clears. */
  gc(guard: CollectionGuard): Promise<CollectionResult>
  /** The bytes of the shard this node authors; a compaction threshold reads it. */
  ownShardSize(): Promise<number>
  /** Stage writes of one closed transaction in memory until its commit or abort. */
  beginTransaction?(txId: string): Promise<void>
  /** Atomically write the staged transaction batch with its additive metadata. */
  commitTransaction?(meta: TransactionCommit): Promise<void>
  /** Drop the staged transaction and restore the reserved clock/sequence. */
  abortTransaction?(): void
}

/** Additive metadata attached to one closed transaction batch on commit. */
export interface TransactionCommit {
  readonly txId: string
  readonly idempotency?: IdempotencyRecord | undefined
}

/** The operation counts before and after compacting a shard. */
export interface CompactionResult {
  readonly before: number
  readonly after: number
}

/** A prune's counts: like a compaction's, plus how many own operations it dropped. */
export interface PruneResult extends CompactionResult {
  /** Own operations the prune removed; zero when the shard was already pruned. */
  readonly dropped: number
}

/**
 * What one rewrite reports. `dropped` exists because `before`/`after` alone cannot say
 * whether an operation went: `after` also counts the `shard.compact` metadata operation
 * the rewrite appends, so dropping exactly one balances against it. Only `prune` needs it.
 */
interface RewriteResult extends CollectionResult {
  readonly dropped: number
}

/**
 * A guard a collection consults before dropping a tombstone: whether the element it
 * removes could still be contested by a peer off the mesh.
 */
export interface CollectionGuard {
  /** True when a reachable peer is behind, suspending every element this round. */
  readonly suspended: boolean
  /** True when no off-mesh peer could hold an unseen operation on this element. */
  allows(ops: readonly Operation[]): boolean
}

/** The outcome of one shard repair: whether it was rewritten and what was found. */
export interface ShardRepairReport {
  readonly rewritten: boolean
  readonly quarantined: number
  readonly lines: readonly { readonly line: number; readonly excerpt: string }[]
}

/** The counts of a collection: the compaction, plus the elements it had to keep. */
export interface CollectionResult extends CompactionResult {
  /** Elements whose tombstone was kept because a peer could still contest them. */
  readonly frozen: number
}

/** What a verification pass found; nothing here is fixed by the pass itself. */
export interface DoctorReport {
  readonly shards: number
  readonly operations: number
  /** Lines the codec rejected. */
  readonly parseErrors: number
  /** F12: machine-readable corrupt line locations (shard, line, excerpt). */
  readonly corruptLines: readonly {
    readonly shard: string
    readonly line: number
    readonly excerpt: string
  }[]
  /** Files whose last line has no newline: a write cut short. */
  readonly tornLines: number
  /** Relations whose winning operation is an add but whose endpoint is gone. */
  readonly orphanRelations: readonly string[]
  /** Shards nobody has touched for longer than the window; informational. */
  readonly unmovedShards: readonly string[]
  /** Per-shard compaction generation and last maintenance/modification time. */
  readonly shardsDetail: readonly {
    readonly name: string
    readonly generation: number
    readonly lastCompactionAt?: string | undefined
    readonly modifiedAt?: string | undefined
  }[]
  readonly foldMilliseconds: number
  /** F4 checkpoint status against the current shards. */
  readonly checkpoint: CheckpointInspection
  /** Transaction groups still missing operations (unapplied until completed). */
  readonly incompleteTransactions: readonly {
    readonly node: string
    readonly id: string
    readonly count: number
    readonly present: number
    readonly missing: readonly number[]
    readonly opIds: readonly string[]
  }[]
  /** Idempotency keys written with more than one transaction; the loser is listed for revert. */
  readonly idempotencyConflicts: readonly IdempotencyConflict[]
}

/** How long a shard may go untouched before a verification pass mentions it. */
const UNMOVED_AFTER_MS = 7 * 24 * 60 * 60_000

/**
 * The write time a backend fingerprint carries, when it carries one. A file backend's
 * token starts with the modification time in milliseconds; an object store's is an ETag,
 * which says nothing about age — so an unknown token is simply not judged.
 */
function tokenTime(token: string): number | undefined {
  const parts = token.split(":")
  if (parts.length !== 4) {
    return undefined
  }
  const first = parts[0]
  const millis = first === undefined ? Number.NaN : Number(first)
  return Number.isFinite(millis) && millis > 0 ? millis : undefined
}

/** Per-shard compaction and modification details for doctor. */
function shardCompactionDetail(
  name: string,
  ops: readonly Operation[],
  stat: { readonly token: string; readonly size: number } | undefined,
): DoctorReport["shardsDetail"][number] {
  let lastCompactionAt: string | undefined
  for (const entry of ops) {
    if (
      entry.type === "shard.compact" &&
      (lastCompactionAt === undefined || entry.ts > lastCompactionAt)
    ) {
      lastCompactionAt = entry.ts
    }
  }
  const touched = stat === undefined ? undefined : tokenTime(stat.token)
  return {
    name,
    generation: maxGeneration(ops),
    ...(lastCompactionAt === undefined ? {} : { lastCompactionAt }),
    ...(touched === undefined ? {} : { modifiedAt: new Date(touched).toISOString() }),
  }
}

/** The own-shard sequence high-water mark seen during a read. */
interface Scan {
  highestSequence: number
}

/** A decoded shard and the fingerprint it was decoded from. */
interface CachedShard {
  token: string
  size: number
  readonly ops: Operation[]
  /** Cached per-shard metadata so snapshots do not rescan every operation. */
  maxSeq: number
  generation: number
  /** True when the file's last line lost its newline: a write was cut short. */
  torn: boolean
}

/** The latest operation per element key across every shard, for compaction. */
interface ElementIndex {
  readonly latestByKey: Map<string, Operation>
  readonly latestDeleteByContent: Map<string, Operation>
}

function observeOwn(scan: Scan, nodeId: string, op: Operation): void {
  if (op.node === nodeId && op.seq > scan.highestSequence) {
    scan.highestSequence = op.seq
  }
}

function mergeUnique(byId: Map<string, Operation>, name: string, op: Operation): void {
  const existing = byId.get(op.id)
  if (existing === undefined) {
    byId.set(op.id, op)
    return
  }
  // A node id is a single-writer shard. Two different operations with the same
  // id mean two writers shared it; merging silently would drop one of them, so
  // fail loudly instead.
  if (encodeOperation(existing) !== encodeOperation(op)) {
    throw new Error(
      `Conflicting operations share id ${op.id}: two writers used the shard ` +
        `"${name}". Give each a unique nodeId.`,
    )
  }
}

/** How many times a compaction re-reads and retries after a concurrent write. */
const COMPACT_ATTEMPTS = 5

function buildIndex(ops: Iterable<Operation>): ElementIndex {
  const latestByKey = new Map<string, Operation>()
  const latestDeleteByContent = new Map<string, Operation>()
  for (const op of ops) {
    const key = elementEffect(op).key
    const current = latestByKey.get(key)
    if (current === undefined || compareOperations(op, current) > 0) {
      latestByKey.set(key, op)
    }
    if (op.type === "observation.delete") {
      const byContent = observationContentKey(op.entityName, op.content)
      const existing = latestDeleteByContent.get(byContent)
      if (existing === undefined || compareOperations(op, existing) > 0) {
        latestDeleteByContent.set(byContent, op)
      }
    }
  }
  return { latestByKey, latestDeleteByContent }
}

/** True when a later operation (from any node) makes this one irrelevant. */
function isShadowed(op: Operation, index: ElementIndex): boolean {
  const latest = index.latestByKey.get(elementEffect(op).key)
  if (latest !== undefined && compareOperations(latest, op) > 0) {
    return true
  }
  if (op.type === "observation.add") {
    const deleted = index.latestDeleteByContent.get(
      observationContentKey(op.entityName, op.content),
    )
    if (deleted !== undefined && compareOperations(deleted, op) > 0) {
      return true
    }
  }
  return false
}

/** True for an operation that tombstones an element (entity, relation, observation). */
function isTombstone(op: Operation): boolean {
  return (
    op.type === "entity.delete" || op.type === "relation.delete" || op.type === "observation.delete"
  )
}

/** The collection decision for one rewrite: which elements to drop, which to pin. */
interface CollectionPlan {
  /** Group keys whose own tombstone may be dropped. */
  readonly collectable: ReadonlySet<string>
  /** Group keys whose own operations are kept as witnesses for an off-mesh peer. */
  readonly pinned: ReadonlySet<string>
  /** Elements whose tombstone was kept because a peer could still contest them. */
  readonly frozen: number
}

/** The plan for a plain compaction: nothing is collected, nothing is pinned. */
const NO_COLLECTION: CollectionPlan = {
  collectable: new Set(),
  pinned: new Set(),
  frozen: 0,
}

/** The collection group of an operation: observation metadata joins its observation content. */
function collectionGroup(op: Operation): string {
  if (isObservationMetadataOperation(op)) {
    if (
      op.type === "observation.annotate" ||
      op.type === "observation.confirm" ||
      op.type === "observation.metadata.clear" ||
      op.type === "observation.attachment"
    ) {
      return observationContentKey(op.entityName, op.content)
    }
  }
  return elementGroup(op)
}

/** The operations of the merged view, grouped by the element a collection reasons about. */
function groupByElement(ops: readonly Operation[]): Map<string, Operation[]> {
  const byKey = new Map<string, Operation[]>()
  for (const op of ops) {
    const key = collectionGroup(op)
    const list = byKey.get(key)
    if (list === undefined) {
      byKey.set(key, [op])
    } else {
      list.push(op)
    }
  }
  return byKey
}

/** The last-writer-wins winner of a set of operations on one element. */
function latestOperation(ops: readonly Operation[]): Operation | undefined {
  let latest: Operation | undefined
  for (const op of ops) {
    if (latest === undefined || compareOperations(op, latest) > 0) {
      latest = op
    }
  }
  return latest
}

/**
 * True when dropping this node's operations on the element leaves it absent, so the
 * fold is unchanged. Only another node's surviving operation can decide otherwise.
 */
function keepsAbsent(ops: readonly Operation[], selfNode: string): boolean {
  const latest = latestOperation(ops.filter((op) => op.node !== selfNode))
  return latest === undefined || isTombstone(latest)
}

/** What one element contributes to a rewrite: keep it as evidence, collect it, or count it frozen. */
interface ElementPlan {
  /** Keep every own operation on the element, as the evidence a peer knew it. */
  readonly pin: boolean
  /** Mark the element collectable, so this node's tombstone may be dropped. */
  readonly collect: boolean
  /** Count the element as frozen (this node's tombstone is kept because it must be). */
  readonly freeze: boolean
}

const NOTHING_TO_DO: ElementPlan = { pin: false, collect: false, freeze: false }

/**
 * Decide, per element, what a collection may drop.
 *
 * Two things this node can lose are decided together: one of its own **tombstones**, which a
 * collection may physically drop once the guard clears the element, and one of its own
 * operations a later one **shadows**, which is the evidence that a peer knew the element.
 * Both are safe to drop only when the guard clears the element (`allows`) and no other
 * operation keeps the element alive — and only a tombstone is ever dropped by collection.
 * When the guard cannot clear the element (the collection is suspended, or a retained
 * off-mesh peer could still hold an unseen operation on it), every own operation on it is
 * **pinned**: kept as the evidence a later round reads. The operation the peer knew may be
 * on a different node's shard than the tombstone (a delete by one node of an element another
 * created), so its author must keep it just as the deleter keeps the tombstone, or the gate
 * would lose the proof the moment that node pruned its own shadowed operation.
 */
function planElement(
  ops: readonly Operation[],
  selfNode: string,
  collection: CollectionGuard,
): ElementPlan {
  // Metadata operations are never elements: only graph operations decide the
  // element's winner, contention and tombstone. Metadata joins the group only so
  // a collected element takes its metadata with it.
  const graphOps = ops.filter((op) => !isObservationMetadataOperation(op))
  const winner = latestOperation(graphOps)
  if (winner === undefined) {
    return NOTHING_TO_DO
  }
  const tombstone = winner.node === selfNode && isTombstone(winner)
  // Only two things of this node's can be dropped: a tombstone it authored (collection) and
  // one of its own operations a later one shadows (evidence). A group with neither needs no
  // judgement, so its `allows` is never computed — the common case, and the reason the loop
  // stays linear on a large, live graph.
  const shadowed = graphOps.some((op) => op.node === selfNode && op !== winner)
  if (!tombstone && !shadowed) {
    return NOTHING_TO_DO
  }
  if (!collection.suspended && collection.allows(graphOps)) {
    // The guard clears the element: nothing needs keeping, and only this node's tombstone —
    // and only while the fold still hides the element without it — may be dropped.
    if (!tombstone || !keepsAbsent(graphOps, selfNode)) {
      return { pin: false, collect: false, freeze: tombstone }
    }
    return { pin: false, collect: true, freeze: false }
  }
  // The guard cannot clear the element: keep every own operation as the evidence a later
  // round reads, and count this node's tombstone as frozen.
  return { pin: true, collect: false, freeze: tombstone }
}

/** Assemble the per-element decisions of a rewrite into the plan it applies. */
function collectionPlan(
  merged: readonly Operation[],
  selfNode: string,
  collection: CollectionGuard | undefined,
): CollectionPlan {
  if (collection === undefined) {
    return NO_COLLECTION
  }
  const collectable = new Set<string>()
  const pinned = new Set<string>()
  let frozen = 0
  for (const [key, ops] of groupByElement(merged)) {
    const decision = planElement(ops, selfNode, collection)
    if (decision.pin) {
      pinned.add(key)
    }
    if (decision.collect) {
      collectable.add(key)
    }
    if (decision.freeze) {
      frozen += 1
    }
  }
  return { collectable, pinned, frozen }
}

/** Whether one authored operation survives a rewrite under the collection plan. */
function keep(op: Operation, index: ElementIndex, plan: CollectionPlan): boolean {
  const key = collectionGroup(op)
  if (plan.pinned.has(key)) {
    return true
  }
  if (plan.collectable.has(key) && isObservationMetadataOperation(op)) {
    return false
  }
  if (isShadowed(op, index)) {
    return false
  }
  return !(isTombstone(op) && plan.collectable.has(key))
}

/**
 * The relations whose winning operation is an add while an endpoint is gone: an operation
 * that can never show, and the one thing worth calling an orphan. A relation that was added
 * and then properly deleted is not one, and a relation the fold hides because its endpoint
 * vanished is exactly what this finds.
 */
function findOrphanRelations(ops: readonly Operation[], present: ReadonlySet<string>): string[] {
  const latest = new Map<string, Operation>()
  for (const op of ops) {
    if (op.type !== "relation.add" && op.type !== "relation.delete") {
      continue
    }
    const key = relationKey(op)
    const current = latest.get(key)
    if (current === undefined || compareOperations(op, current) > 0) {
      latest.set(key, op)
    }
  }
  return [...latest.values()]
    .filter((op) => op.type === "relation.add" && (!present.has(op.from) || !present.has(op.to)))
    .map(describeElement)
    .sort()
}

/** The parsed lines of a shard repair: valid operations, raw line index and bad lines. */
interface RepairLines {
  readonly valid: Operation[]
  readonly linesByOpId: Map<string, { line: number; raw: string }[]>
  readonly bad: { line: number; raw: string }[]
}

/** Parse one non-empty shard line as an operation, or undefined when invalid. */
function parseRepairLine(trimmed: string): Operation | undefined {
  try {
    const parsed: unknown = JSON.parse(trimmed)
    const result = OperationSchema.safeParse(parsed)
    return result.success ? result.data : undefined
  } catch {
    return undefined
  }
}

/** Split a shard's text into valid operations, per-id raw lines and quarantinable lines. */
function parseRepairLines(text: string): RepairLines {
  const valid: Operation[] = []
  const linesByOpId = new Map<string, { line: number; raw: string }[]>()
  const bad: { line: number; raw: string }[] = []
  for (const [index, raw] of text.split("\n").entries()) {
    const trimmed = raw.trim()
    if (trimmed === "") {
      continue
    }
    const parsed = parseRepairLine(trimmed)
    if (parsed === undefined) {
      bad.push({ line: index + 1, raw })
      continue
    }
    valid.push(parsed)
    const entries = linesByOpId.get(parsed.id) ?? []
    entries.push({ line: index + 1, raw })
    linesByOpId.set(parsed.id, entries)
  }
  return { valid, linesByOpId, bad }
}

/**
 * The per-node operation log. Each node writes only its own `<node>.jsonl`
 * shard; reads merge every shard the backend exposes. The per-node sequence
 * counter never restarts, so an operation id is unique even across restarts.
 * Operations are ordered by `(hlc, node, seq)` — an HLC, so the order survives
 * clock skew and a node that has seen a claim can overtake it. Writes append;
 * `compact` is the only rewrite, a compare-and-swap that re-reads and retries so
 * a concurrent writer is never lost.
 *
 * Reading is incremental: each shard is decoded once and cached against its
 * backend fingerprint, so a read only re-parses the shards that changed, and a
 * read with nothing changed returns the very same merged array — which is what
 * lets {@link MemoryGraph} memoize the fold. Writes keep the cache of this
 * node's own shard in step, so growing the log never re-decodes it.
 */
export class ShardLog implements OperationLog {
  readonly nodeId: string
  private readonly backend: SyncBackend
  private readonly metrics: Metrics | undefined
  private readonly shardOps = new Map<string, CachedShard>()
  /** Operations appended since the last snapshot, for the trusted delta fold. */
  private readonly recentAppend = new Map<string, readonly Operation[]>()
  private readonly clock = new Hlc()
  private merged: Operation[] | undefined
  private signature: string | undefined
  private sequence: number | undefined
  private sequenceFloorChecked = false
  private ackBaselineChecked = false
  private stagedTransaction:
    | {
        readonly id: string
        readonly startSequence: number
        readonly hlcBefore: HlcSnapshot
        readonly beforeToken: string
        readonly ops: Operation[]
      }
    | undefined

  constructor(backend: SyncBackend, nodeId: string, metrics?: Metrics) {
    this.backend = backend
    this.nodeId = nodeId
    this.metrics = metrics
  }

  /** The shard file this node owns. */
  get shardName(): string {
    return shardFileName(this.nodeId)
  }

  /** True only inside the write turn that staged the pending transaction. */
  private stagedVisible(): boolean {
    const staged = this.stagedTransaction
    if (staged === undefined) {
      return false
    }
    const scope = currentAuthoringContext()?.stagedWrite
    return scope !== undefined && scope.log === this && scope.id === staged.id
  }

  /** True while the current turn can see non-empty staged operations on this log. */
  hasStagedTransaction(): boolean {
    return this.stagedVisible() && (this.stagedTransaction?.ops.length ?? 0) > 0
  }

  /** The store backend this log reads and writes (used for scope config and derived files). */
  get storeBackend(): SyncBackend {
    return this.backend
  }

  /** The shard files the backend currently exposes. */
  async shards(): Promise<string[]> {
    return this.backend.list()
  }

  /** The bytes of the shard this node authors; zero when it does not exist yet. */
  async ownShardSize(): Promise<number> {
    const info = await this.backend.stat(this.shardName)
    return info?.size ?? 0
  }

  /** Drop the memoized read state after a rewrite of this node's shard. */
  private invalidateReadCache(resetSequence = false): void {
    this.shardOps.delete(this.shardName)
    this.recentAppend.delete(this.shardName)
    this.merged = undefined
    this.signature = undefined
    if (resetSequence) {
      this.sequence = undefined
      this.sequenceFloorChecked = false
      this.ackBaselineChecked = false
    }
  }

  /**
   * Walk every shard line by line and report what the store really holds: a line the
   * codec rejects, a file whose last line has no newline (a write cut short), a relation
   * whose endpoint is gone, and a shard nobody has touched in a week. Read-only: a repair
   * is a different decision, and a doctor that rewrites is a doctor that can destroy.
   */
  async inspect(): Promise<DoctorReport> {
    const names = await this.backend.list()
    const ops: Operation[] = []
    const shardFingerprints: {
      name: string
      token: string
      size: number
      generation: number
    }[] = []
    const shardsDetail: DoctorReport["shardsDetail"][number][] = []
    let parseErrors = 0
    let tornLines = 0
    const corruptLines: { shard: string; line: number; excerpt: string }[] = []
    const unmovedShards: string[] = []
    const cutoff = Date.now() - UNMOVED_AFTER_MS
    for (const name of names) {
      const text = (await this.backend.read(name)) ?? ""
      const decoded = decodeShard(text, name)
      ops.push(...decoded.ops)
      parseErrors += decoded.corruptDetails.length
      corruptLines.push(
        ...decoded.corruptDetails.map((entry) => ({
          shard: name,
          line: entry.line,
          excerpt: entry.excerpt,
        })),
      )
      if (decoded.torn) {
        tornLines += 1
      }
      const stat = await this.backend.stat(name)
      if (stat !== undefined) {
        shardFingerprints.push({
          name,
          token: stat.token,
          size: stat.size,
          generation: maxGeneration(decoded.ops),
        })
      }
      const touched = stat === undefined ? undefined : tokenTime(stat.token)
      shardsDetail.push(shardCompactionDetail(name, decoded.ops, stat))
      if (touched !== undefined && touched < cutoff) {
        unmovedShards.push(name)
      }
    }
    const { visible: visibleOps } = visibleOperations(ops)
    const start = performance.now()
    const graph = foldOperations(visibleOps)
    const foldMilliseconds = Math.round(performance.now() - start)
    const present = new Set(graph.entities.map((entity) => entity.name))
    const orphanRelations = findOrphanRelations(visibleOps, present)
    const checkpoint = await new CheckpointStore(this.backend, this.nodeId).inspect(
      shardFingerprints,
    )
    const incompleteTransactions = incompleteTransactionGroups(ops).map((group) => ({
      node: group.node,
      id: group.id,
      count: group.count,
      present: group.ops.length,
      missing: group.missing,
      opIds: group.ops.map((op) => op.id),
    }))
    const idempotencyState = foldState(ops)
    const idempotencyConflicts = findIdempotencyConflicts(ops, idempotencyState)
    return {
      shards: names.length,
      operations: visibleOps.length,
      parseErrors,
      corruptLines,
      tornLines,
      orphanRelations,
      unmovedShards,
      shardsDetail,
      foldMilliseconds,
      checkpoint,
      incompleteTransactions,
      idempotencyConflicts,
    }
  }

  async read(): Promise<Operation[]> {
    const stats = await this.shardStats()
    const staged = this.stagedVisible() ? (this.stagedTransaction?.ops ?? []) : []
    const stagedSignature =
      staged.length === 0 ? "" : `\u0002${staged.length}:${staged[staged.length - 1]?.id ?? ""}`
    const signature =
      stats.map((shard) => `${shard.name}\u0000${shard.token}\u0000${shard.size}`).join("\u0001") +
      stagedSignature
    if (signature === this.signature && this.merged !== undefined) {
      return this.merged
    }

    const { scan, ops, live } = await this.collect(stats, staged)
    for (const name of [...this.shardOps.keys()]) {
      if (!live.has(name)) {
        this.shardOps.delete(name)
      }
    }
    if (scan.highestSequence + 1 > (this.sequence ?? -1)) {
      this.sequence = scan.highestSequence + 1
    }
    this.merged = ops
    this.signature = signature
    this.metrics?.gauge("noonien_mcp_shards_merged", "Shards merged by the last read", live.size)
    return this.merged
  }

  /** Per-shard snapshots after ensuring the read cache is current. */
  async snapshots(): Promise<ShardSnapshot[]> {
    await this.read()
    const result: ShardSnapshot[] = []
    // The cache is the coherent state read() just verified; a second stat pass could
    // advance a token while the cached operations stay behind, pairing a new
    // fingerprint with an old fold and poisoning the checkpoint that persists it.
    for (const name of [...this.shardOps.keys()].sort()) {
      const cached = this.shardOps.get(name)
      if (cached === undefined) {
        continue
      }
      const appended = this.recentAppend.get(name)
      result.push({
        name,
        token: cached.token,
        size: cached.size,
        generation: cached.generation,
        maxSeq: cached.maxSeq,
        ops: cached.ops,
        ...(appended === undefined ? {} : { appended }),
      })
    }
    // The delta belongs to one snapshot pass; the graph either applies it or
    // falls back to a full read on the next change.
    this.recentAppend.clear()
    return result
  }

  /** The fingerprint of every shard the backend currently exposes. */
  private async shardStats(): Promise<{ name: string; token: string; size: number }[]> {
    const stats: { name: string; token: string; size: number }[] = []
    for (const name of await this.backend.list()) {
      const info = await this.backend.stat(name)
      this.metrics?.counter("noonien_mcp_shard_stat_total", "Shard stat calls during reads")
      if (info !== undefined) {
        stats.push({ name, token: info.token, size: info.size })
      }
    }
    return stats
  }

  /** Decode every shard (reusing the cache) and merge it into one operation set. */
  private async collect(
    stats: readonly { name: string; token: string; size: number }[],
    staged: readonly Operation[] = [],
  ): Promise<{ scan: Scan; ops: Operation[]; live: Set<string> }> {
    const scan: Scan = { highestSequence: -1 }
    const byId = new Map<string, Operation>()
    const live = new Set<string>()
    for (const shard of stats) {
      live.add(shard.name)
      const { ops, decoded } = await this.shardOperations(shard)
      for (const op of ops) {
        // Observe only a newly decoded shard: the clock already passed every
        // operation of a shard read before, so re-observing is wasted work (and
        // needlessly bumps the counter).
        if (decoded) {
          this.clock.observe(hlcOf(op))
        }
        observeOwn(scan, this.nodeId, op)
        mergeUnique(byId, shard.name, op)
      }
    }
    for (const op of staged) {
      mergeUnique(byId, this.shardName, op)
    }
    return { scan, ops: [...byId.values()], live }
  }

  /** The decoded operations of one shard, reusing the cache when it is unchanged. */
  private async shardOperations(shard: {
    name: string
    token: string
    size: number
  }): Promise<{ ops: Operation[]; decoded: boolean }> {
    const cached = this.shardOps.get(shard.name)
    if (cached !== undefined && cached.token === shard.token && cached.size === shard.size) {
      return { ops: cached.ops, decoded: false }
    }
    const text = await this.backend.read(shard.name)
    const ops = text === undefined ? [] : decodeOperations(text, shard.name)
    this.metrics?.counter(
      "noonien_mcp_ops_decoded_total",
      "Operations decoded while reading changed shards",
      ops.length,
    )
    this.recentAppend.delete(shard.name)
    let maxSeq = -1
    for (const op of ops) {
      if (op.seq > maxSeq) {
        maxSeq = op.seq
      }
    }
    this.shardOps.set(shard.name, {
      token: shard.token,
      size: shard.size,
      ops,
      maxSeq,
      generation: maxGeneration(ops),
      torn: text !== undefined && text !== "" && !text.endsWith("\n"),
    })
    return { ops, decoded: true }
  }

  /** Stamp one draft as this node at the given sequence. */
  private stamp(draft: OperationDraft, seq: number): Operation {
    const hlc = this.clock.next()
    const ts = new Date(this.clock.physical).toISOString()
    const payload = { ...draft } as Record<string, unknown>
    if (
      typeof payload["type"] === "string" &&
      (OBSERVATION_METADATA_TYPES as readonly string[]).includes(payload["type"])
    ) {
      // Every replicated metadata op carries its logical write time and author
      // explicitly, so export/restore preserves them unchanged.
      payload["at"] ??= ts
      payload["by"] ??= this.nodeId
    }
    const authoring = currentAuthoringContext()
    if (authoring?.actor !== undefined) {
      payload["actor"] = authoring.actor
    }
    if (authoring?.session !== undefined) {
      payload["session"] = authoring.session
    }
    return OperationSchema.parse({
      ...payload,
      v: OPERATION_VERSION,
      id: operationId(ts, this.nodeId, seq),
      ts,
      hlc,
      node: this.nodeId,
      seq,
    })
  }

  /**
   * Stamp the drafts with this node's sequence and append them to its shard.
   *
   * The append is guarded by the token the sequence was derived from, so a second
   * writer on the same node id cannot spend a sequence this write already used: it
   * loses the guard, both writers re-derive against the content that is there and
   * both land, instead of writing two operations on one sequence that no peer would
   * ever receive.
   */
  async append(drafts: readonly OperationDraft[]): Promise<void> {
    if (drafts.length === 0) {
      return
    }
    if (this.stagedTransaction === undefined) {
      await this.appendInTransaction(drafts)
      return
    }
    this.stageDrafts(drafts)
  }

  /** Wrap direct v2 writes in an implicit retrying transaction. */
  private async appendInTransaction(drafts: readonly OperationDraft[]): Promise<void> {
    // Every v2-authored write is one closed transaction; only legacy/v1
    // operations arriving from another shard stay untagged.
    for (let attempt = 1; attempt <= MAX_APPEND_ATTEMPTS; attempt += 1) {
      const txId = randomUUID()
      await this.beginTransaction(txId)
      try {
        await this.append(drafts)
        await this.commitTransaction({ txId })
        return
      } catch (error) {
        this.abortTransaction()
        if (!(error instanceof ShardChangedError)) {
          throw error
        }
        if (attempt === MAX_APPEND_ATTEMPTS) {
          throw shardContended(this.shardName)
        }
      }
    }
  }

  /** Stamp drafts into the staged transaction without writing them yet. */
  private stageDrafts(drafts: readonly OperationDraft[]): void {
    const staged = this.stagedTransaction
    if (staged === undefined) {
      throw new Error("transaction staging was cleared before append")
    }
    let seq = this.sequence ?? 0
    for (const draft of drafts) {
      staged.ops.push(this.stamp(draft, seq))
      seq += 1
    }
    this.sequence = seq
    this.merged = undefined
    this.signature = undefined
  }

  /** Recover until the read and the following stat observe the same shard version. */
  private async stabilizeShardStat(
    before: Awaited<ReturnType<SyncBackend["stat"]>>,
  ): Promise<Awaited<ReturnType<SyncBackend["stat"]>>> {
    let current = before
    for (let attempt = 0; attempt < MAX_APPEND_ATTEMPTS; attempt += 1) {
      try {
        await this.recover()
      } catch (error) {
        if (!(error instanceof ShardChangedError)) {
          throw error
        }
        // A torn-tail rewrite lost a compare-and-swap race; recover again from
        // the fresh shard instead of failing the transaction start.
        continue
      }
      const after = await this.backend.stat(this.shardName)
      const stable =
        current === undefined
          ? after === undefined
          : after !== undefined && after.token === current.token && after.size === current.size
      if (stable) {
        return after
      }
      current = after
    }
    throw shardContended(this.shardName)
  }

  /** Stage the writes of one transaction in memory until commit or abort. */
  async beginTransaction(txId: string): Promise<void> {
    if (this.stagedTransaction !== undefined) {
      throw new Error("a transaction is already staged on this shard")
    }
    const before = await this.backend.stat(this.shardName)
    const cached = this.shardOps.get(this.shardName)
    const cacheCurrent =
      cached !== undefined &&
      before !== undefined &&
      cached.token === before.token &&
      cached.size === before.size
    const current =
      this.sequence === undefined || !cacheCurrent || cached?.torn === true
        ? await this.stabilizeShardStat(before)
        : before
    if (!this.sequenceFloorChecked || current === undefined) {
      // A recreated shard (missing or recovered at a lower sequence) must not reuse
      // sequences an old purge ack already covers; continue above every acknowledged
      // frontier for this shard.
      const floor = (await this.purgeAckFrontierForOwnShard()) + 1
      this.sequence = Math.max(this.sequence ?? 0, floor)
      this.sequenceFloorChecked = true
      this.ackBaselineChecked = false
    }
    this.stagedTransaction = {
      id: txId,
      startSequence: this.sequence ?? 0,
      hlcBefore: this.clock.snapshot(),
      beforeToken: current?.token ?? NO_SHARD,
      ops: [],
    }
  }

  /** Atomically write the staged batch with its transaction and idempotency metadata. */
  async commitTransaction(meta: TransactionCommit): Promise<void> {
    const staged = this.stagedTransaction
    if (staged === undefined) {
      return
    }
    if (staged.ops.length === 0) {
      this.stagedTransaction = undefined
      return
    }
    const count = staged.ops.length
    const transactional = count > 1
    const finalOps = staged.ops.map((op, index) =>
      OperationSchema.parse({
        ...op,
        ...(transactional ? { tx: { id: meta.txId, index, count } } : {}),
        ...(meta.idempotency === undefined ? {} : { idempotency: meta.idempotency }),
      }),
    )
    if (!this.ackBaselineChecked) {
      await this.ensureNewShardAck(finalOps, staged.startSequence - 1)
      this.ackBaselineChecked = true
    }
    const text = encodeOperations(finalOps)
    let appendedStat: Awaited<ReturnType<SyncBackend["append"]>>
    try {
      appendedStat = await this.backend.append(this.shardName, text, staged.beforeToken)
    } catch (error) {
      this.abortTransaction()
      throw error
    }
    this.stagedTransaction = undefined
    this.sequence = staged.startSequence + count
    // Keep the post-append stat as a consistency check (and as a crash point for
    // fault-injection tests): the fast path may only trust a token captured with
    // the append itself and still matching the shard after it.
    const statAfter = await this.backend.stat(this.shardName)
    if (
      appendedStat !== undefined &&
      statAfter !== undefined &&
      appendedStat.token === statAfter.token &&
      appendedStat.size === statAfter.size
    ) {
      this.recordTrustedAppend(staged.beforeToken, finalOps, appendedStat)
    } else {
      this.invalidateReadCache()
    }
  }

  /**
   * Keep the authored-shard cache in step with an append we just made, instead
   * of throwing the decoded shard and merged cache away and re-reading them.
   * Any missing cache, torn tail or stale pre-append token falls back to the
   * original full-read path.
   */
  private recordTrustedAppend(
    beforeToken: string,
    ops: readonly Operation[],
    stat: { readonly token: string; readonly size: number },
  ): void {
    const cached = this.shardOps.get(this.shardName)
    if (cached === undefined || cached.torn || cached.token !== beforeToken) {
      this.invalidateReadCache()
      return
    }
    const nextOps = [...cached.ops, ...ops]
    let maxSeq = cached.maxSeq
    for (const op of ops) {
      if (op.seq > maxSeq) {
        maxSeq = op.seq
      }
    }
    const next: CachedShard = {
      token: stat.token,
      size: stat.size,
      ops: nextOps,
      maxSeq,
      generation: Math.max(cached.generation, maxGeneration(ops)),
      torn: false,
    }
    this.shardOps.set(this.shardName, next)
    const previousDelta = this.recentAppend.get(this.shardName) ?? []
    this.recentAppend.set(this.shardName, [...previousDelta, ...ops])
    if (this.merged !== undefined) {
      if (this.signature !== undefined && !this.signature.includes("\u0002")) {
        this.merged = [...this.merged, ...ops]
        this.signature = this.cachedSignature()
      } else {
        // A read during the staged transaction had merged staged copies already;
        // rebuild the merged view on the next read instead of duplicating them.
        this.merged = undefined
        this.signature = undefined
      }
    }
  }

  /** The signature read() would compute from the current decoded-shard cache. */
  private cachedSignature(): string {
    return [...this.shardOps.keys()]
      .sort()
      .map((name) => {
        const shard = this.shardOps.get(name)
        return `${name}\u0000${shard?.token ?? ""}\u0000${shard?.size ?? 0}`
      })
      .join("\u0001")
  }

  /** Abort a staged transaction, restoring the reserved clock and sequence. */
  abortTransaction(): void {
    const staged = this.stagedTransaction
    if (staged === undefined) {
      return
    }
    this.stagedTransaction = undefined
    this.clock.restore(staged.hlcBefore)
    this.sequence = staged.startSequence
    this.merged = undefined
    this.signature = undefined
  }

  /** The base node id behind an authored, import, restore or daemon shard. */
  private baseNodeId(): string {
    if (this.nodeId.endsWith(DAEMON_SHARD_SUFFIX)) {
      return this.nodeId.slice(0, -DAEMON_SHARD_SUFFIX.length)
    }
    if (this.nodeId.endsWith(IMPORT_SHARD_SUFFIX)) {
      return this.nodeId.slice(0, -IMPORT_SHARD_SUFFIX.length)
    }
    if (this.nodeId.endsWith(RESTORE_SHARD_SUFFIX)) {
      return this.nodeId.slice(0, -RESTORE_SHARD_SUFFIX.length)
    }
    return this.nodeId
  }

  /** Every decoded operation the store currently holds, reusing the per-shard cache. */
  private async rawStoreOperations(): Promise<Operation[]> {
    const allOps: Operation[] = []
    for (const shard of await this.shardStats()) {
      const { ops } = await this.shardOperations(shard)
      allOps.push(...ops)
    }
    return allOps
  }

  /** The highest purge-ack frontier already recorded for this shard. */
  private async purgeAckFrontierForOwnShard(): Promise<number> {
    const purge = collectPurgeState(await this.rawStoreOperations())
    let highest = -1
    for (const ack of purge.acks.values()) {
      if (Object.hasOwn(ack.shards, this.nodeId)) {
        highest = Math.max(highest, ack.shards[this.nodeId] ?? -1)
      }
    }
    return highest
  }

  /**
   * F18: a node writing to an authored shard that has no purge-ack entry for it
   * (a fresh shard, or one recovered after deletion) writes that baseline before
   * the write, so deliberate writes survive the digest predicate while prior
   * operations on the shard stay covered and shards without an entry stay covered.
   */
  private async ensureNewShardAck(
    drafts: readonly OperationDraft[],
    baseline: number,
  ): Promise<void> {
    if (drafts.length === 0 || this.nodeId.endsWith(DAEMON_SHARD_SUFFIX)) {
      return
    }
    const baseNode = this.baseNodeId()
    const purge = collectPurgeState(await this.rawStoreOperations())
    const markerIds = new Set<string>()
    for (const ack of purge.acks.values()) {
      if (
        ack.ackingNode === baseNode &&
        purge.markers.has(ack.markerId) &&
        !Object.hasOwn(ack.shards, this.nodeId)
      ) {
        markerIds.add(ack.markerId)
      }
    }
    if (markerIds.size === 0) {
      return
    }
    const now = new Date().toISOString()
    const daemonLog = new ShardLog(this.backend, `${baseNode}${DAEMON_SHARD_SUFFIX}`)
    await daemonLog.append(
      [...markerIds].sort().map((markerId) => ({
        type: "purge.ack" as const,
        markerId,
        ackingNode: baseNode,
        shards: { [this.nodeId]: baseline },
        blobs: [],
        at: now,
        by: baseNode,
      })),
    )
  }

  /** Derive the next sequence from freshly decoded operations and advance the clock. */
  private nextSequenceFor(ops: readonly Operation[]): number {
    let highest = (this.sequence ?? 0) - 1
    for (const op of ops) {
      this.clock.observe(hlcOf(op))
      if (op.node === this.nodeId && op.seq > highest) {
        highest = op.seq
      }
    }
    this.sequence = highest + 1
    return this.sequence
  }

  /**
   * Recover the per-node sequence from the shard, and advance the clock past
   * everything in it, so the sequence never restarts across a restart and a
   * write after recovery is ordered after every recovered operation.
   */
  private async recover(): Promise<number> {
    const scan: Scan = { highestSequence: -1 }
    let text = await this.backend.read(this.shardName)
    if (text !== undefined) {
      text = await this.closeTornTail(text)
      for (const op of decodeOperations(text, this.shardName)) {
        this.clock.observe(hlcOf(op))
        observeOwn(scan, this.nodeId, op)
      }
    }
    if (scan.highestSequence + 1 > (this.sequence ?? -1)) {
      this.sequence = scan.highestSequence + 1
    }
    return this.sequence ?? 0
  }

  /**
   * Close a shard whose last write was cut short, so the next append starts on a line of
   * its own instead of being fused into the torn bytes. A fragment that does not parse as
   * JSON is exactly what the codec calls a torn append — it never was an operation — so it
   * is dropped; one that parses is kept (a complete operation that lost only its newline,
   * or a corrupt line a rewrite must not erase) and just gets the newline back.
   */
  private async closeTornTail(text: string): Promise<string> {
    const body = closeTornTailText(text)
    if (body === text) {
      return text
    }
    await this.backend.replace(this.shardName, body, text)
    // The file moved under the cache: the next read folds the closed content, and the
    // next append re-reads it rather than folding into a stale copy.
    this.invalidateReadCache()
    return body
  }

  /**
   * Rewrite this node's shard, per element keeping only the operations no later
   * one shadows — the winner of every element always survives, so the merged
   * graph is unchanged. Safe to run online: the rewrite is a compare-and-swap
   * against the content that was read, and a conflict (a concurrent append or a
   * gossip recovery) makes the whole compaction re-read and retry, so no write is
   * ever lost.
   *
   * Each compaction stamps a `shard.compact` metadata operation: its `generation`
   * (bumped every time) tells peers that a replica was superseded, and its `seq`
   * (the current sequence) is the shard's durable high-water mark, so the sequence
   * never regresses and a compaction is never mistaken for a lost shard.
   */
  async compact(): Promise<CompactionResult> {
    const result = await this.rewriteWithRetry(undefined, false)
    return { before: result.before, after: result.after }
  }

  /**
   * F18: rewrite this node's shard dropping own operations the purge predicate
   * matches, stamping a new compaction generation so peers refresh the replica.
   */
  async scrub(drop: (op: Operation) => boolean): Promise<number> {
    for (let attempt = 0; attempt < COMPACT_ATTEMPTS; attempt += 1) {
      try {
        const text = await this.backend.read(this.shardName)
        if (text === undefined) {
          return 0
        }
        const { ops: all, corruptedLines } = decodeShard(text, this.shardName)
        if (corruptedLines.length > 0) {
          throw new Error(
            `shard ${this.shardName} has ${corruptedLines.length} corrupt line(s); refusing to scrub over them`,
          )
        }
        const dropped = new Set(all.filter((op) => op.node === this.nodeId && drop(op)))
        if (dropped.size === 0) {
          return 0
        }
        const incompleteKeys = new Set(incompleteTransactionGroups(all).map((group) => group.key))
        const kept = reconcileTransactionTags(
          all.filter((op) => !dropped.has(op)),
          {
            preserveIncomplete: incompleteKeys,
          },
        )
        const seq = this.nextSequenceFor(all)
        const meta = this.stamp({ type: "shard.compact", generation: maxGeneration(all) + 1 }, seq)
        const rewritten = [...kept, meta]
        rewritten.sort(compareOperations)
        await this.backend.replace(this.shardName, encodeOperations(rewritten), text)
        this.invalidateReadCache(true)
        return dropped.size
      } catch (error) {
        if (!(error instanceof ShardChangedError)) {
          throw error
        }
        this.invalidateReadCache(true)
      }
    }
    throw compactionContended(this.shardName)
  }

  /**
   * F12 repair: quarantine corrupt lines verbatim, rewrite the shard cleanly with
   * a fresh compaction generation and high-water sequence. Returns what was found.
   */
  async repair(quarantineKey: string): Promise<ShardRepairReport> {
    for (let attempt = 0; attempt < COMPACT_ATTEMPTS; attempt += 1) {
      try {
        return await this.repairOnce(quarantineKey)
      } catch (error) {
        if (!(error instanceof ShardChangedError)) {
          throw error
        }
        this.invalidateReadCache(true)
      }
    }
    throw compactionContended(this.shardName)
  }

  /** One repair attempt: quarantine findings, rewrite the shard and report them. */
  private async repairOnce(quarantineKey: string): Promise<ShardRepairReport> {
    const text = await this.backend.read(this.shardName)
    if (text === undefined) {
      return { rewritten: false, quarantined: 0, lines: [] }
    }
    const { valid, linesByOpId, bad } = parseRepairLines(text)
    const incomplete = incompleteTransactionGroups(valid)
    const discardedIds = new Set(incomplete.flatMap((group) => group.ops.map((op) => op.id)))
    const discarded = [...discardedIds]
      .flatMap((id) => linesByOpId.get(id) ?? [])
      .sort((left, right) => left.line - right.line)
    if (bad.length === 0 && discarded.length === 0) {
      return { rewritten: false, quarantined: 0, lines: [] }
    }
    const quarantineLines = [...bad, ...discarded].sort((a, b) => a.line - b.line)
    const quarantineContent = `${quarantineLines
      .map((entry) => `${entry.line}\t${entry.raw}`)
      .join("\n")}\n`
    await writeObjectBytes(this.backend, quarantineKey, new TextEncoder().encode(quarantineContent))
    const kept = reconcileTransactionTags(valid.filter((op) => !discardedIds.has(op.id)))
    const seq = this.nextSequenceFor(valid)
    const meta = this.stamp({ type: "shard.compact", generation: maxGeneration(kept) + 1 }, seq)
    const rewritten = [...kept, meta].sort(compareOperations)
    await this.backend.replace(this.shardName, encodeOperations(rewritten), text)
    this.invalidateReadCache(true)
    return {
      rewritten: true,
      quarantined: quarantineLines.length,
      lines: quarantineLines.map((entry) => ({
        line: entry.line,
        excerpt: entry.raw.slice(0, 120),
      })),
    }
  }

  /**
   * Prune the local shard: drop the operations a later one shadows and keep every
   * surviving tombstone, rewriting **only when something was actually dropped**.
   *
   * This is what a shard that only ever adds needs. It can lose nothing, so it needs
   * neither the peer knowledge nor the operator's promise, and skipping the no-op rewrite
   * matters: a rewrite bumps the generation, and a bumped generation makes every peer
   * re-pull the whole shard. `noonien import` maintains its `<node>-import` shard this
   * way, and `noonien compact` prunes it too.
   */
  async prune(): Promise<PruneResult> {
    const { before, after, dropped } = await this.rewriteWithRetry(undefined, true)
    return { before, after, dropped }
  }

  /**
   * Collect the local shard: drop the operations a later one shadows (exactly as
   * `compact` does) and, for every element `guard` clears, drop the surviving
   * tombstone too, so the deletion becomes physical (no operation left in the log).
   *
   * A tombstone whose competitors are gone changes nothing once removed — the fold
   * is unchanged — but a peer off the mesh that folded the element may still hold an
   * unseen causally aware add it beats, so it could resurrect when it returns. The
   * caller decides that per element through {@link CollectionGuard}: it must be
   * sound, because the guard is the only thing standing between a drop and a
   * revival. When a peer could contest an element, the element is pinned — every own
   * operation on it is kept, so the operation the peer folded survives as the witness
   * the next round reads again.
   *
   * Only the shard this node authors is ever rewritten. The rewrite is a
   * compare-and-swap, and an unchanged shard is left untouched so the generation
   * does not churn.
   */
  async gc(guard: CollectionGuard): Promise<CollectionResult> {
    const { before, after, frozen } = await this.rewriteWithRetry(guard, true)
    return { before, after, frozen }
  }

  /** One rewrite attempt, retried against a fresh read on a lost CAS race. */
  private async rewriteWithRetry(
    collection: CollectionGuard | undefined,
    skipIfUnchanged: boolean,
  ): Promise<RewriteResult> {
    for (let attempt = 0; attempt < COMPACT_ATTEMPTS; attempt += 1) {
      try {
        return await this.rewriteShard(collection, skipIfUnchanged)
      } catch (error) {
        if (!(error instanceof ShardChangedError)) {
          throw error
        }
        // A concurrent write slipped in: drop the caches and retry against a
        // fresh read.
        this.invalidateReadCache(true)
      }
    }
    throw compactionContended(this.shardName)
  }

  /** One rewrite attempt; throws `ShardChangedError` on a lost CAS race. */
  private async rewriteShard(
    collection: CollectionGuard | undefined,
    skipIfUnchanged: boolean,
  ): Promise<RewriteResult> {
    const text = await this.backend.read(this.shardName)
    if (text === undefined) {
      return { before: 0, after: 0, frozen: 0, dropped: 0 }
    }
    const { ops: all, corruptedLines } = decodeShard(text, this.shardName)
    if (corruptedLines.length > 0) {
      // A rewrite re-encodes only decoded operations, so a corrupt line would be
      // erased for good. Refuse instead of losing data we could not parse — and name
      // the lines, so the operator has something to open rather than a count.
      const where = corruptedLines.join(", ")
      throw new Error(
        `shard ${this.shardName} has ${corruptedLines.length} corrupt line(s) ` +
          `(${corruptedLines.length === 1 ? "line" : "lines"} ${where}); ` +
          "refusing to rewrite over them",
      )
    }
    const own = all.filter((op) => op.node === this.nodeId && op.type !== "shard.compact")
    if (own.length === 0) {
      return { before: all.length, after: all.length, frozen: 0, dropped: 0 }
    }
    const incompleteGroups = incompleteTransactionGroups(all)
    const incompleteIds = new Set(incompleteGroups.flatMap((group) => group.ops.map((op) => op.id)))
    const incompleteKeys = new Set(incompleteGroups.map((group) => group.key))
    const merged = completeTransactionOperations(await this.read())
    const index = buildIndex(merged)
    const plan = collectionPlan(merged, this.nodeId, collection)
    const keptOwn = own.filter((op) => incompleteIds.has(op.id) || keep(op, index, plan))
    const kept = reconcileTransactionTags(
      [...all.filter((op) => op.node !== this.nodeId && op.type !== "shard.compact"), ...keptOwn],
      { preserveIncomplete: incompleteKeys },
    )
    // Nothing of ours was dropped: leave the shard (and its generation) untouched.
    if (skipIfUnchanged && keptOwn.length === own.length) {
      return { before: all.length, after: all.length, frozen: plan.frozen, dropped: 0 }
    }
    const seq = this.nextSequenceFor(all)
    const meta = this.stamp({ type: "shard.compact", generation: maxGeneration(all) + 1 }, seq)
    const rewritten = [...kept, meta]
    rewritten.sort(compareOperations)
    await this.backend.replace(this.shardName, encodeOperations(rewritten), text)
    this.metrics?.counter("noonien_mcp_compacted_total", "Shard compactions")
    this.invalidateReadCache(true)
    return {
      before: all.length,
      after: rewritten.length,
      frozen: plan.frozen,
      dropped: own.length - keptOwn.length,
    }
  }
}

/** Read every shard in a store through the regular shard log decoder. */
export async function readAllShardOperations(backend: SyncBackend): Promise<Operation[]> {
  const shards = await backend.list()
  const first = shards[0]
  if (first === undefined) {
    return []
  }
  return new ShardLog(backend, nodeOfShard(first)).read()
}
