// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomBytes, randomUUID } from "node:crypto"
import { cliActor, currentAuthoringContext, withAuthoringContext } from "./actor.js"
import {
  BlobStore,
  blobLimitsFromEnv,
  DEFAULT_BLOB_GRACE_MS,
  isBlobHash,
  referencedBlobHashes,
} from "./blobs.js"
import { collectionDecision, createBackend, loadConfig } from "./config.js"
import { nonEmptyTrimmed } from "./env.js"
import { readAllExportMarkers } from "./export-store.js"
import { hasPeerKnowledge, loadPeerKnowledgeForScope } from "./gossip/knowledge.js"
import {
  type FoldState,
  foldState,
  type PurgeAckRecord,
  type PurgeMarkerRecord,
} from "./graph/fold.js"
import { MemoryGraph } from "./graph/graph.js"
import type { Operation, OperationDraft } from "./graph/operations.js"
import {
  collectPurgeState,
  isOperationPurged,
  keyDigestValue,
  matchingPurgeDigest,
  observationDigestValue,
  observationKeyToken,
  type PurgeDigestKind,
  type PurgeDigestTarget,
  purgeAckKey,
  purgeDigest,
  purgeDigestMatches,
  purgeTargetCount,
  relationDigestValue,
  visibleOperations,
} from "./graph/purge.js"
import {
  DAEMON_SHARD_SUFFIX,
  IMPORT_SHARD_SUFFIX,
  isOwnShardFile,
  RESTORE_SHARD_SUFFIX,
  stateKey,
} from "./layout.js"
import { scopeDirectory as resolveScopeDirectory } from "./paths.js"
import { effectiveEnv } from "./settings.js"
import { shardSequences } from "./shard-map.js"
import { readAllShardOperations, ShardLog } from "./store/log.js"
import { nodeOfShard, type SyncBackend } from "./sync/backend.js"

export type ForgetTarget =
  | { readonly kind: "entity"; readonly name: string }
  | { readonly kind: "observation"; readonly entityName: string; readonly content: string }
  | { readonly kind: "content"; readonly content: string }
  | { readonly kind: "key"; readonly entityName: string; readonly key: string }
  | {
      readonly kind: "relation"
      readonly from: string
      readonly to: string
      readonly relationType: string
    }

/** Parse one CLI target: prefixed form or `from|to|relationType`. */
export function parseForgetTarget(raw: string): ForgetTarget {
  if (raw.startsWith("entity:")) {
    return { kind: "entity", name: raw.slice("entity:".length) }
  }
  if (raw.startsWith("observation:")) {
    const rest = raw.slice("observation:".length)
    const colon = rest.indexOf(":")
    if (colon < 0) {
      throw new Error(
        `observation target must be observation:<entity>:<content>, got ${JSON.stringify(raw)}`,
      )
    }
    return {
      kind: "observation",
      entityName: rest.slice(0, colon),
      content: rest.slice(colon + 1),
    }
  }
  if (raw.startsWith("content:")) {
    return { kind: "content", content: raw.slice("content:".length) }
  }
  if (raw.startsWith("key:")) {
    const rest = raw.slice("key:".length)
    const colon = rest.indexOf(":")
    if (colon < 0) {
      throw new Error(`key target must be key:<entity>:<key>, got ${JSON.stringify(raw)}`)
    }
    return { kind: "key", entityName: rest.slice(0, colon), key: rest.slice(colon + 1) }
  }
  const relationTarget = (parts: readonly string[]): ForgetTarget => ({
    kind: "relation",
    from: parts[0] ?? "",
    to: parts[1] ?? "",
    relationType: parts[2] ?? "",
  })
  if (raw.startsWith("relation:")) {
    const parts = raw.slice("relation:".length).split("|")
    if (parts.length !== 3) {
      throw new Error(
        `relation target must be relation:<from>|<to>|<type>, got ${JSON.stringify(raw)}`,
      )
    }
    return relationTarget(parts)
  }
  if (raw.includes("|")) {
    const parts = raw.split("|")
    if (parts.length === 3) {
      return relationTarget(parts)
    }
  }
  // A bare argument is a content when it contains a colon-space or matches an
  // observation content, otherwise an entity name; callers may always prefix.
  if (raw.includes(": ")) {
    return { kind: "content", content: raw }
  }
  return { kind: "entity", name: raw }
}

function opHasObservation(op: Operation, entityName: string, content: string): boolean {
  switch (op.type) {
    case "observation.add":
    case "observation.delete":
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return op.entityName === entityName && op.content === content
    case "conflict.settle":
      return op.target.entityName === entityName && op.target.content === content
    default:
      return false
  }
}

function opHasRelation(op: Operation, from: string, to: string, relationType: string): boolean {
  if (op.type === "relation.add" || op.type === "relation.delete") {
    return op.from === from && op.to === to && op.relationType === relationType
  }
  if (op.type === "conflict.settle") {
    return op.target.from === from && op.target.to === to && op.target.relationType === relationType
  }
  return false
}

function opHasKey(op: Operation, entityName: string | undefined, key: string): boolean {
  switch (op.type) {
    case "observation.add":
    case "observation.delete":
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return (
        (entityName === undefined || op.entityName === entityName) &&
        observationKeyToken(op.content) === key
      )
    default:
      return false
  }
}

function isPurgeOperation(op: Operation): boolean {
  return (
    op.type === "purge.marker" ||
    op.type === "purge.ack" ||
    op.type === "purge.redacted" ||
    op.type === "shard.compact"
  )
}

function shardFrontier(ops: readonly Operation[], nodeId: string): number {
  return ops.reduce((max, op) => (op.node === nodeId && op.seq > max ? op.seq : max), -1)
}

/** True when a shard belongs to this node's own authored set, optionally excluding the daemon shard. */
function isPurgeOwnShard(nodeId: string, shard: string, skipDaemon: boolean): boolean {
  return (
    isOwnShardFile(nodeId, shard) &&
    (!skipDaemon || nodeOfShard(shard) !== `${nodeId}${DAEMON_SHARD_SUFFIX}`)
  )
}

/** Scrub every own authored shard, optionally keeping the daemon-owned one intact. */
async function scrubOwnShards(
  backend: SyncBackend,
  nodeId: string,
  drop: (op: Operation) => boolean,
  skipDaemon: boolean,
): Promise<number> {
  let scrubbed = 0
  for (const shard of await backend.list()) {
    if (!isPurgeOwnShard(nodeId, shard, skipDaemon)) {
      continue
    }
    scrubbed += await new ShardLog(backend, nodeOfShard(shard)).scrub(drop)
  }
  return scrubbed
}

/** The author frontier of every own authored shard, optionally excluding the daemon one. */
async function ownShardFrontiers(
  backend: SyncBackend,
  nodeId: string,
  skipDaemon: boolean,
): Promise<Record<string, number>> {
  const ownShards = shardSequences()
  const shardNames = await backend.list()
  if (!shardNames.some((shard) => isPurgeOwnShard(nodeId, shard, skipDaemon))) {
    return ownShards
  }
  const ops = await readAllShardOperations(backend)
  for (const shard of shardNames) {
    if (!isPurgeOwnShard(nodeId, shard, skipDaemon)) {
      continue
    }
    const stem = nodeOfShard(shard)
    ownShards[stem] = shardFrontier(ops, stem)
  }
  return ownShards
}

/** Delete candidate blobs no longer referenced and report the hashes actually gone. */
async function eraseUnreferencedBlobs(
  blobStore: BlobStore,
  candidates: Iterable<string>,
  referenced: ReadonlySet<string>,
): Promise<string[]> {
  const erased: string[] = []
  for (const hash of candidates) {
    if (!isBlobHash(hash) || referenced.has(hash)) {
      continue
    }
    await blobStore.delete(hash).catch(() => false)
    if ((await blobStore.stat(hash).catch(() => undefined)) === undefined) {
      erased.push(hash)
    }
  }
  return erased.sort()
}

function opHasEntity(op: Operation, name: string): boolean {
  switch (op.type) {
    case "entity.create":
    case "entity.delete":
      return op.name === name
    case "observation.add":
    case "observation.delete":
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return op.entityName === name
    case "relation.add":
    case "relation.delete":
      return op.from === name || op.to === name
    case "entity.alias":
      return op.alias === name || op.target === name
    case "entity.alias.remove":
      return op.alias === name
    case "conflict.settle":
      return op.target.entityName === name || op.target.from === name || op.target.to === name
    default:
      return false
  }
}

function opHasContent(op: Operation, content: string): boolean {
  switch (op.type) {
    case "observation.add":
    case "observation.delete":
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return op.content === content || (op.type === "observation.annotate" && op.source === content)
    case "conflict.settle":
      return op.target.content === content || op.value === content
    default:
      return false
  }
}

type AddPurgeDigest = (kind: PurgeDigestKind, value: string) => void

function addEntityDigests(add: AddPurgeDigest, name: string, ops: readonly Operation[]): void {
  add("entityName", name)
  const contents = new Set<string>()
  for (const op of ops) {
    if (op.type === "observation.add" && op.entityName === name) {
      contents.add(op.content)
    }
  }
  for (const content of contents) {
    add("observation", observationDigestValue(name, content))
  }
}

function addKeyDigests(
  add: AddPurgeDigest,
  entityName: string,
  key: string,
  ops: readonly Operation[],
): void {
  add("key", keyDigestValue(entityName, key))
  for (const op of ops) {
    if (
      op.type === "observation.add" &&
      op.entityName === entityName &&
      observationKeyToken(op.content) === key
    ) {
      add("observation", observationDigestValue(entityName, op.content))
    }
  }
}

function targetDigests(
  target: ForgetTarget,
  salt: string,
  ops: readonly Operation[],
): PurgeDigestTarget[] {
  const digests: PurgeDigestTarget[] = []
  const add: AddPurgeDigest = (kind, value): void => {
    digests.push({ kind, salt, sha256: purgeDigest(kind, value, salt) })
  }
  switch (target.kind) {
    case "entity":
      addEntityDigests(add, target.name, ops)
      break
    case "observation":
      add("observation", observationDigestValue(target.entityName, target.content))
      break
    case "content":
      add("content", target.content)
      break
    case "key":
      addKeyDigests(add, target.entityName, target.key, ops)
      break
    case "relation":
      add("relationKey", relationDigestValue(target.from, target.to, target.relationType))
      break
  }
  return digests
}

/** Resolve forget targets into the marker's contentless payload. */
export function planForget(
  ops: readonly Operation[],
  targets: readonly ForgetTarget[],
  salt: string,
): {
  readonly opIds: string[]
  readonly digests: PurgeDigestTarget[]
  readonly matched: Operation[]
} {
  const opIds = new Set<string>()
  const digests = new Map<string, PurgeDigestTarget>()
  const matched = new Map<string, Operation>()
  const liveOps = ops.filter((op) => !isPurgeOperation(op))
  for (const target of targets) {
    for (const digest of targetDigests(target, salt, liveOps)) {
      digests.set(`${digest.kind}\u0000${digest.sha256}`, digest)
    }
    for (const op of liveOps) {
      let matches = false
      switch (target.kind) {
        case "entity":
          matches = opHasEntity(op, target.name)
          break
        case "observation":
          matches = opHasObservation(op, target.entityName, target.content)
          break
        case "content":
          matches = opHasContent(op, target.content)
          break
        case "key":
          matches = opHasKey(op, target.entityName, target.key)
          break
        case "relation":
          matches = opHasRelation(op, target.from, target.to, target.relationType)
          break
      }
      if (matches) {
        opIds.add(op.id)
        matched.set(op.id, op)
      }
    }
  }
  return {
    opIds: [...opIds].sort(),
    digests: [...digests.values()],
    matched: [...matched.values()],
  }
}

export interface ForgetReport {
  readonly markerId: string
  readonly opIds: number
  readonly digests: number
  readonly scrubbed: number
  readonly redacted: number
  readonly status: "complete" | "pending"
  readonly pendingNodes: readonly string[]
  readonly markerAckStatus: "complete" | "pending"
  readonly pendingBlobs: readonly string[]
  readonly oldestPendingBlobAgeMs?: number | undefined
  readonly blobGraceMs: number
  readonly targetLabels: readonly string[]
  readonly warnings: readonly string[]
}

/** The graph over this node's daemon-owned purge shard. */
function daemonGraphFor(backend: SyncBackend, nodeId: string): MemoryGraph {
  return new MemoryGraph(new ShardLog(backend, `${nodeId}${DAEMON_SHARD_SUFFIX}`))
}

/** F18: quarantine files are derived copies of graph text; erase them on purge. */
async function clearQuarantine(backend: SyncBackend): Promise<void> {
  for (const object of await backend.listObjects("quarantine/")) {
    await backend.deleteObject(object.key, object.token).catch(() => undefined)
  }
}

/** Remove every derived copy of graph text (checkpoint and quarantine) after a purge. */
async function clearDerivedPurgeState(backend: SyncBackend, nodeId: string): Promise<void> {
  await deleteCheckpoint(backend, nodeId).catch(() => undefined)
  await clearQuarantine(backend).catch(() => undefined)
}

function isRedactionTarget(op: Operation): boolean {
  switch (op.type) {
    case "entity.create":
    case "entity.delete":
    case "observation.add":
    case "observation.delete":
    case "relation.add":
    case "relation.delete":
      return false
    default:
      return true
  }
}

function buildForgetDrafts(
  planned: ReturnType<typeof planForget>,
  markerId: string,
  now: string,
  by: string,
  salt: string,
): {
  readonly markerDraft: OperationDraft
  readonly redactionDrafts: OperationDraft[]
  readonly redacted: number
} {
  const markerDraft: OperationDraft = {
    type: "purge.marker",
    markerId,
    targets: { opIds: planned.opIds, digests: planned.digests },
    createdAt: now,
    at: now,
    by,
  }
  const redactionDrafts: OperationDraft[] = []
  let redacted = 0
  for (const op of planned.matched) {
    if (!isRedactionTarget(op)) {
      continue
    }
    const digest = matchingPurgeDigest(op, planned.digests)
    redactionDrafts.push({
      type: "purge.redacted",
      markerId,
      targetOpId: op.id,
      kind: op.type,
      opaqueRef: `sha256:${digest?.sha256 ?? purgeDigest("content", op.id, salt)}`,
      on: now,
      at: now,
      by,
    })
    redacted += 1
  }
  return { markerDraft, redactionDrafts, redacted }
}

async function collectForgetBlobs(
  env: NodeJS.ProcessEnv,
  config: ReturnType<typeof loadConfig>,
  backend: SyncBackend,
  log: ShardLog,
  now: string,
): Promise<readonly string[]> {
  const remainingOps = await readAllShardOperations(backend)
  const remaining = foldState(remainingOps)
  const referenced = new Set(referencedBlobHashes(remaining))
  const blobStore = new BlobStore(backend, blobLimitsFromEnv(env))
  const blobCollectionAllowed =
    config.backend !== "file" || (await collectionDecision(config, log)).allowed
  if (!blobCollectionAllowed) {
    return []
  }
  return blobStore.collect(referenced, { graceMs: 0, now: Date.parse(now) }).catch(() => [])
}

function forgetTargetLabel(target: ForgetTarget): string {
  switch (target.kind) {
    case "entity":
      return target.name
    case "observation":
      return `${target.entityName}: ${target.content}`
    case "content":
      return target.content
    case "key":
      return `${target.entityName}:${target.key}`
    case "relation":
      return `${target.from}|${target.to}|${target.relationType}`
  }
}

async function forgetWarnings(backend: SyncBackend): Promise<string[]> {
  const retainedSnapshots = [...(await readAllExportMarkers(backend)).values()].flatMap(
    (marker) => marker.retained,
  )
  if (retainedSnapshots.length === 0) {
    return []
  }
  return [
    `exported snapshots outside the store may still contain this content: ${retainedSnapshots.join(", ")}`,
  ]
}

async function applyForgetInContext(
  env: NodeJS.ProcessEnv,
  targets: readonly ForgetTarget[],
): Promise<ForgetReport> {
  const config = loadConfig(env)
  const backend = createBackend(config, env)
  const log = new ShardLog(backend, config.nodeId)
  const ops = await log.read()
  const salt = randomBytes(16).toString("hex")
  const planned = planForget(ops, targets, salt)
  const markerId = randomUUID()
  const now = new Date().toISOString()
  const actor = cliActor()
  const by = actor.subject ?? config.nodeId
  const daemonGraph = daemonGraphFor(backend, config.nodeId)
  const { markerDraft, redactionDrafts, redacted } = buildForgetDrafts(
    planned,
    markerId,
    now,
    by,
    salt,
  )
  await daemonGraph.appendDrafts([markerDraft, ...redactionDrafts])
  const markers = collectPurgeState(await daemonGraph.readOperations())
  const drop = (op: Operation): boolean =>
    !isPurgeOperation(op) && isOperationPurged(op, markers.markers, markers.acks)
  const scrubbed = await scrubOwnShards(backend, config.nodeId, drop, true)
  // Remove the derived checkpoint so no erased text survives in derived files.
  await clearDerivedPurgeState(backend, config.nodeId)
  const ownShards = await ownShardFrontiers(backend, config.nodeId, true)
  const erasedBlobs = await collectForgetBlobs(env, config, backend, log, now)
  const ackDraft: OperationDraft = {
    type: "purge.ack",
    markerId,
    ackingNode: config.nodeId,
    shards: ownShards,
    blobs: [...erasedBlobs],
    at: now,
    by,
  }
  await daemonGraph.appendDrafts([ackDraft])
  const status = await forgetStatusFor(env, markerId)
  const labels = targets.map(forgetTargetLabel)
  const warnings = await forgetWarnings(backend)
  return {
    markerId,
    opIds: planned.opIds.length,
    digests: planned.digests.length,
    scrubbed,
    redacted,
    status: status.status,
    pendingNodes: status.pendingNodes,
    markerAckStatus: status.markerAckStatus,
    pendingBlobs: status.pendingBlobs,
    ...(status.oldestPendingBlobAgeMs === undefined
      ? {}
      : { oldestPendingBlobAgeMs: status.oldestPendingBlobAgeMs }),
    blobGraceMs: status.blobGraceMs,
    targetLabels: labels,
    warnings,
  }
}

export async function applyForget(
  env: NodeJS.ProcessEnv,
  targets: readonly ForgetTarget[],
): Promise<ForgetReport> {
  const authoring = currentAuthoringContext()
  return withAuthoringContext({ ...authoring, actor: authoring?.actor ?? cliActor() }, () =>
    applyForgetInContext(env, targets),
  )
}

function markerCandidateBlobs(
  ops: readonly Operation[],
  purge: ReturnType<typeof collectPurgeState>,
  marker: PurgeMarkerRecord,
): Set<string> {
  const hashes = new Set<string>()
  for (const op of ops) {
    if (
      op.type === "observation.attachment" &&
      (marker.targets.opIds.includes(op.id) ||
        matchingPurgeDigest(op, marker.targets.digests) !== undefined)
    ) {
      hashes.add(op.hash)
    }
  }
  for (const ack of purge.acks.values()) {
    if (ack.markerId === marker.markerId) {
      for (const hash of ack.blobs) {
        hashes.add(hash)
      }
    }
  }
  return hashes
}

function pendingCandidateBlobs(
  ops: readonly Operation[],
  purge: ReturnType<typeof collectPurgeState>,
  pending: readonly PurgeMarkerRecord[],
): Map<string, Set<string>> {
  const candidateBlobs = new Map<string, Set<string>>()
  for (const marker of pending) {
    candidateBlobs.set(marker.markerId, markerCandidateBlobs(ops, purge, marker))
  }
  return candidateBlobs
}

async function ownShardFrontiersFromOps(
  backend: SyncBackend,
  nodeId: string,
  ops: readonly Operation[],
  skipDaemon: boolean,
): Promise<Record<string, number>> {
  const ownShards = shardSequences()
  for (const shard of await backend.list()) {
    if (!isPurgeOwnShard(nodeId, shard, skipDaemon)) {
      continue
    }
    const stem = nodeOfShard(shard)
    ownShards[stem] = shardFrontier(ops, stem)
  }
  return ownShards
}

async function eraseBlobsByMarker(
  pending: readonly PurgeMarkerRecord[],
  candidateBlobs: ReadonlyMap<string, Set<string>>,
  blobStore: BlobStore,
  referenced: ReadonlySet<string>,
): Promise<Map<string, string[]>> {
  const erasedByMarker = new Map<string, string[]>()
  for (const marker of pending) {
    erasedByMarker.set(
      marker.markerId,
      await eraseUnreferencedBlobs(
        blobStore,
        candidateBlobs.get(marker.markerId) ?? [],
        referenced,
      ),
    )
  }
  return erasedByMarker
}

function pendingPurgeAckDrafts(
  pending: readonly PurgeMarkerRecord[],
  nodeId: string,
  ownShards: Record<string, number>,
  erasedByMarker: ReadonlyMap<string, string[]>,
  now: string,
  by: string,
): OperationDraft[] {
  return pending.map((marker) => ({
    type: "purge.ack" as const,
    markerId: marker.markerId,
    ackingNode: nodeId,
    shards: ownShards,
    blobs: erasedByMarker.get(marker.markerId) ?? [],
    at: now,
    by,
  }))
}

/**
 * Apply every purge marker this node has not acknowledged yet: scrub the
 * marker's matches out of this node's authored shards and write one purge.ack
 * keyed by the real node id. Safe to call repeatedly; already-acked markers are
 * skipped.
 */
export async function applyPendingPurgeMarkers(
  env: NodeJS.ProcessEnv = process.env,
  existingOps?: readonly Operation[],
): Promise<{ readonly markers: number; readonly scrubbed: number }> {
  const config = loadConfig(env)
  const backend = createBackend(config, env)
  const ops = existingOps ?? (await readAllShardOperations(backend))
  const purge = collectPurgeState(ops)
  const pending = [...purge.markers.values()].filter(
    (marker) => !purge.acks.has(purgeAckKey(marker.markerId, config.nodeId)),
  )
  if (pending.length === 0) {
    return { markers: 0, scrubbed: 0 }
  }
  const candidateBlobs = pendingCandidateBlobs(ops, purge, pending)
  const drop = (op: Operation): boolean =>
    !isPurgeOperation(op) && isOperationPurged(op, purge.markers, purge.acks)
  const scrubbed = await scrubOwnShards(backend, config.nodeId, drop, true)
  const remainingOps = await readAllShardOperations(backend)
  const ownShards = await ownShardFrontiersFromOps(backend, config.nodeId, remainingOps, true)
  const purgeAfter = collectPurgeState(remainingOps)
  const remainingFold = foldState(visibleOperations(remainingOps, purgeAfter).visible)
  const referenced = new Set(referencedBlobHashes(remainingFold))
  const blobStore = new BlobStore(backend, blobLimitsFromEnv(env))
  const erasedByMarker = await eraseBlobsByMarker(pending, candidateBlobs, blobStore, referenced)
  const now = new Date().toISOString()
  const actor = cliActor()
  const daemonGraph = daemonGraphFor(backend, config.nodeId)
  const by = actor.subject ?? config.nodeId
  await daemonGraph.appendDrafts(
    pendingPurgeAckDrafts(pending, config.nodeId, ownShards, erasedByMarker, now, by),
  )
  await clearDerivedPurgeState(backend, config.nodeId)
  return { markers: pending.length, scrubbed }
}

/** A peer's ack state for one marker. */
export interface MarkerStatus {
  readonly markerId: string
  readonly ackedBy: readonly string[]
  readonly pendingNodes: readonly string[]
  /** Combined overall status, kept for compatibility: complete only when ack and blobs are done. */
  readonly status: "complete" | "pending"
  /** Marker acknowledgement alone, independent of deferred blob collection. */
  readonly markerAckStatus: "complete" | "pending"
  readonly pendingBlobs: readonly string[]
  readonly blobCollectionDeferred: boolean
  readonly pendingBlobAgeMs?: number | undefined
  readonly blobGraceMs: number
}

export interface PurgeStatusContext {
  readonly hasDaemon: boolean
  readonly peerNodes: readonly string[]
  readonly peersKnown: boolean
  readonly foreignShards: readonly string[]
  readonly blobGraceMs?: number | undefined
  readonly nowMs?: number | undefined
}

/** Node ids a foreign shard can stand for: its base node for own suffixes first, then its stem. */
function shardNodeCandidates(shard: string): string[] {
  const stem = nodeOfShard(shard)
  const candidates: string[] = []
  for (const suffix of [DAEMON_SHARD_SUFFIX, IMPORT_SHARD_SUFFIX, RESTORE_SHARD_SUFFIX]) {
    if (stem.endsWith(suffix) && stem.length > suffix.length) {
      candidates.push(stem.slice(0, -suffix.length))
    }
  }
  candidates.push(stem)
  return candidates
}

function pendingNodesForMarker(
  acks: readonly PurgeAckRecord[],
  context: PurgeStatusContext,
): string[] {
  const ackedBy = acks.map((ack) => ack.ackingNode)
  const pending = context.hasDaemon
    ? context.peerNodes.filter((node) => !ackedBy.includes(node))
    : []
  if (context.hasDaemon || context.foreignShards.length === 0) {
    return pending
  }
  for (const shard of context.foreignShards) {
    const candidates = shardNodeCandidates(shard)
    if (candidates.some((node) => ackedBy.includes(node))) {
      continue
    }
    const node = candidates[0] ?? nodeOfShard(shard)
    if (!pending.includes(node)) {
      pending.push(node)
    }
  }
  return pending
}

function pendingBlobsForMarker(
  acks: readonly PurgeAckRecord[],
  context: PurgeStatusContext,
): string[] {
  if (!context.hasDaemon) {
    return []
  }
  const erasedBlobs = [...new Set(acks.flatMap((ack) => ack.blobs))].sort()
  return erasedBlobs.filter((hash) =>
    context.peerNodes.some((node) => {
      const ack = acks.find((entry) => entry.ackingNode === node)
      return ack === undefined || !ack.blobs.includes(hash)
    }),
  )
}

function markerStatusFor(
  marker: PurgeMarkerRecord,
  purge: ReturnType<typeof collectPurgeState>,
  context: PurgeStatusContext,
): MarkerStatus {
  const acks = [...purge.acks.values()].filter((ack) => ack.markerId === marker.markerId)
  const ackedBy = acks.map((ack) => ack.ackingNode)
  const pending = pendingNodesForMarker(acks, context)
  const complete = context.peersKnown && pending.length === 0
  const pendingBlobs = pendingBlobsForMarker(acks, context)
  const blobGraceMs = context.blobGraceMs ?? DEFAULT_BLOB_GRACE_MS
  const nowMs = context.nowMs ?? Date.now()
  const createdAtMs = Date.parse(marker.createdAt)
  const pendingBlobAgeMs =
    pendingBlobs.length > 0 && Number.isFinite(createdAtMs)
      ? Math.max(0, nowMs - createdAtMs)
      : undefined
  return {
    markerId: marker.markerId,
    ackedBy,
    pendingNodes: pending,
    status: complete && pendingBlobs.length === 0 ? "complete" : "pending",
    markerAckStatus: complete ? "complete" : "pending",
    pendingBlobs,
    blobCollectionDeferred: pendingBlobs.length > 0,
    ...(pendingBlobAgeMs === undefined ? {} : { pendingBlobAgeMs }),
    blobGraceMs,
  }
}

/** Per-marker acknowledgement status from one collected purge view. */
export function purgeMarkerStatuses(
  purge: ReturnType<typeof collectPurgeState>,
  context: PurgeStatusContext,
  markerId?: string,
): MarkerStatus[] {
  const markers = [...purge.markers.values()].filter(
    (marker) => markerId === undefined || marker.markerId === markerId,
  )
  return markers.map((marker) => markerStatusFor(marker, purge, context))
}

export async function forgetStatusFor(
  env: NodeJS.ProcessEnv,
  markerId?: string,
  existingOps?: readonly Operation[],
): Promise<{
  readonly status: "complete" | "pending"
  readonly markerAckStatus: "complete" | "pending"
  readonly pendingNodes: readonly string[]
  readonly pendingBlobs: readonly string[]
  readonly oldestPendingBlobAgeMs?: number | undefined
  readonly blobGraceMs: number
  readonly markers: readonly MarkerStatus[]
  readonly purgedFacts: number
}> {
  const config = loadConfig(env)
  const backend = createBackend(config, env)
  const ops = existingOps ?? (await readAllShardOperations(backend))
  const purge = collectPurgeState(ops)
  const markers = [...purge.markers.values()].filter(
    (marker) => markerId === undefined || marker.markerId === markerId,
  )
  const scopeDirectory = resolveScopeDirectory(config.directory, config.scope)
  let peerNodes: string[] = []
  let peersKnown = true
  const hasDaemon = config.backend === "file" && (await hasPeerKnowledge(scopeDirectory))
  if (hasDaemon) {
    try {
      peerNodes = (await loadPeerKnowledgeForScope(scopeDirectory, config.keyFile, env)).nodes()
    } catch {
      // A corrupt knowledge file means unknown peers: remain pending.
      peerNodes = []
      peersKnown = false
    }
  }
  const foreignShards = (await backend.list()).filter(
    (shard) => !isOwnShardFile(config.nodeId, shard),
  )
  const blobGraceMs = blobLimitsFromEnv(env).graceMs
  const statuses = purgeMarkerStatuses(
    purge,
    { hasDaemon, peerNodes, peersKnown, foreignShards, blobGraceMs, nowMs: Date.now() },
    markerId,
  )
  const combined: "complete" | "pending" =
    statuses.length > 0 && statuses.every((entry) => entry.status === "complete")
      ? "complete"
      : "pending"
  const markerAckStatus: "complete" | "pending" =
    statuses.length > 0 && statuses.every((entry) => entry.markerAckStatus === "complete")
      ? "complete"
      : "pending"
  const pendingNodes = [...new Set(statuses.flatMap((entry) => entry.pendingNodes))].sort()
  const pendingBlobs = [...new Set(statuses.flatMap((entry) => entry.pendingBlobs))].sort()
  const ages = statuses.flatMap((entry) =>
    entry.pendingBlobAgeMs === undefined ? [] : [entry.pendingBlobAgeMs],
  )
  const oldestPendingBlobAgeMs = ages.length === 0 ? undefined : Math.max(...ages)
  return {
    status: combined,
    markerAckStatus,
    pendingNodes,
    pendingBlobs,
    ...(oldestPendingBlobAgeMs === undefined
      ? {}
      : { oldestPendingBlobAgeMs: oldestPendingBlobAgeMs }),
    blobGraceMs,
    markers: statuses,
    purgedFacts: markers.reduce((total, marker) => total + purgeTargetCount(marker), 0),
  }
}

function markerCoversDigestValues(
  marker: PurgeMarkerRecord,
  digestValues: readonly { readonly kind: PurgeDigestKind; readonly value: string }[],
): boolean {
  for (const target of marker.targets.digests) {
    const candidate = digestValues.find((entry) => entry.kind === target.kind)
    if (candidate !== undefined && purgeDigestMatches(target, candidate.kind, candidate.value)) {
      return true
    }
  }
  return false
}

function factDigestCovered(
  existing: ReturnType<typeof collectPurgeState>,
  digestValues: readonly { readonly kind: PurgeDigestKind; readonly value: string }[],
): boolean {
  for (const marker of existing.markers.values()) {
    if (markerCoversDigestValues(marker, digestValues)) {
      return true
    }
  }
  return false
}

function expiredRetentionTargets(
  metadata: ReturnType<FoldState["metadataView"]>,
  existing: ReturnType<typeof collectPurgeState>,
  nowMs: number,
): ForgetTarget[] {
  const targets: ForgetTarget[] = []
  for (const [entityName, byContent] of metadata.observations) {
    for (const [content, entry] of byContent) {
      const expiredTtl = entry.expiresAt !== undefined && Date.parse(entry.expiresAt) <= nowMs
      if (!expiredTtl) {
        continue
      }
      const digestValues: { kind: PurgeDigestKind; value: string }[] = [
        { kind: "observation", value: observationDigestValue(entityName, content) },
        { kind: "content", value: content },
      ]
      if (!factDigestCovered(existing, digestValues)) {
        targets.push({ kind: "observation", entityName, content })
      }
    }
  }
  return targets
}

function retentionCandidateBlobs(
  ops: readonly Operation[],
  planned: ReturnType<typeof planForget>,
): Set<string> {
  const targetOpIds = new Set(planned.opIds)
  const candidateBlobs = new Set<string>()
  for (const op of ops) {
    if (
      op.type === "observation.attachment" &&
      (targetOpIds.has(op.id) || matchingPurgeDigest(op, planned.digests) !== undefined)
    ) {
      candidateBlobs.add(op.hash)
    }
  }
  return candidateBlobs
}

async function eraseRetentionBlobs(
  graph: MemoryGraph,
  backend: SyncBackend,
  env: NodeJS.ProcessEnv,
  candidateBlobs: ReadonlySet<string>,
): Promise<string[]> {
  if (candidateBlobs.size === 0) {
    return []
  }
  const remainingFold = foldState(await graph.readOperations())
  const referenced = new Set(referencedBlobHashes(remainingFold))
  const blobStore = new BlobStore(backend, blobLimitsFromEnv(env))
  return eraseUnreferencedBlobs(blobStore, candidateBlobs, referenced)
}

/**
 * F18 active retention: purge facts whose TTL has passed when
 * `retention: "enforce"`. Idempotent across nodes: a fact already covered by
 * an existing marker digest is skipped.
 */
export async function enforceRetentionForGraph(
  graph: MemoryGraph,
  source: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Promise<{ readonly markers: number; readonly facts: number }> {
  const env = effectiveEnv(source)
  if (nonEmptyTrimmed(env["NOONIEN_RETENTION"]) !== "enforce") {
    return { markers: 0, facts: 0 }
  }
  const ops = await graph.readOperations()
  const state = foldState(ops)
  const metadata = state.metadataView(now.getTime())
  const existing = collectPurgeState(ops)
  const targets = expiredRetentionTargets(metadata, existing, now.getTime())
  if (targets.length === 0) {
    return { markers: 0, facts: 0 }
  }
  const salt = randomBytes(16).toString("hex")
  const planned = planForget(ops, targets, salt)
  const markerId = randomUUID()
  const nowIso = now.toISOString()
  const by = cliActor().subject ?? graph.nodeId ?? "retention"
  const nodeId = graph.nodeId ?? by
  const backend = graph.storeBackend
  if (backend === undefined) {
    return { markers: 0, facts: 0 }
  }
  const daemonGraph = daemonGraphFor(backend, nodeId)
  await daemonGraph.appendDrafts([
    {
      type: "purge.marker",
      markerId,
      targets: { opIds: planned.opIds, digests: planned.digests },
      createdAt: nowIso,
      at: nowIso,
      by,
    },
  ])
  const after = await graph.readOperations()
  const purge = collectPurgeState(after)
  const drop = (op: Operation): boolean =>
    !isPurgeOperation(op) && isOperationPurged(op, purge.markers, purge.acks)
  await scrubOwnShards(backend, nodeId, drop, true)
  const ownShards = await ownShardFrontiers(backend, nodeId, true)
  const candidateBlobs = retentionCandidateBlobs(ops, planned)
  const erased = await eraseRetentionBlobs(graph, backend, env, candidateBlobs)
  await daemonGraph.appendDrafts([
    {
      type: "purge.ack",
      markerId,
      ackingNode: nodeId,
      shards: ownShards,
      blobs: erased,
      at: nowIso,
      by,
    },
  ])
  await clearDerivedPurgeState(backend, nodeId)
  return { markers: 1, facts: targets.length }
}

/** Clear a stale checkpoint after a purge if needed (used by retention). */
export async function deleteCheckpoint(backend: SyncBackend, nodeId: string): Promise<void> {
  const key = stateKey(nodeId, "checkpoint.json")
  const object = await backend.getObject(key)
  if (object !== undefined) {
    await backend.deleteObject(key, object.token).catch(() => undefined)
  }
}
