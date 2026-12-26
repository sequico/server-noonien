// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomBytes, randomUUID } from "node:crypto"
import { cliActor, currentAuthoringContext, withAuthoringContext } from "./actor.js"
import { BlobStore, blobLimitsFromEnv, isBlobHash, referencedBlobHashes } from "./blobs.js"
import { createBackend, loadConfig } from "./config.js"
import { nonEmptyTrimmed } from "./env.js"
import { readAllExportMarkers } from "./export-store.js"
import { hasPeerKnowledge, loadPeerKnowledgeForScope } from "./gossip/knowledge.js"
import { foldState } from "./graph/fold.js"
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

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: digest collection covers every target and operation kind
function targetDigests(
  target: ForgetTarget,
  salt: string,
  ops: readonly Operation[],
): PurgeDigestTarget[] {
  const digests: PurgeDigestTarget[] = []
  const add = (kind: PurgeDigestKind, value: string): void => {
    digests.push({ kind, salt, sha256: purgeDigest(kind, value, salt) })
  }
  if (target.kind === "entity") {
    add("entityName", target.name)
    const contents = new Set<string>()
    for (const op of ops) {
      if (op.type === "observation.add" && op.entityName === target.name) {
        contents.add(op.content)
      }
    }
    for (const content of contents) {
      add("observation", observationDigestValue(target.name, content))
    }
  } else if (target.kind === "observation") {
    add("observation", observationDigestValue(target.entityName, target.content))
  } else if (target.kind === "content") {
    add("content", target.content)
  } else if (target.kind === "key") {
    add("key", keyDigestValue(target.entityName, target.key))
    for (const op of ops) {
      if (
        op.type === "observation.add" &&
        op.entityName === target.entityName &&
        observationKeyToken(op.content) === target.key
      ) {
        add("observation", observationDigestValue(target.entityName, op.content))
      }
    }
  } else {
    add("relationKey", relationDigestValue(target.from, target.to, target.relationType))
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
  readonly targetLabels: readonly string[]
  readonly warnings: readonly string[]
}

/** Apply a forget marker locally: marker + redactions + scrub + ack + checkpoint delete. */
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

export async function applyForget(
  env: NodeJS.ProcessEnv,
  targets: readonly ForgetTarget[],
): Promise<ForgetReport> {
  const authoring = currentAuthoringContext()
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: apply coordinates markers, redactions, scrub, acks and checkpoints
  return withAuthoringContext({ ...authoring, actor: authoring?.actor ?? cliActor() }, async () => {
    const config = loadConfig(env)
    const backend = createBackend(config, env)
    const log = new ShardLog(backend, config.nodeId)
    const ops = await log.read()
    const salt = randomBytes(16).toString("hex")
    const planned = planForget(ops, targets, salt)
    const markerId = randomUUID()
    const now = new Date().toISOString()
    const actor = cliActor()
    const daemonGraph = daemonGraphFor(backend, config.nodeId)
    const markerDraft: OperationDraft = {
      type: "purge.marker",
      markerId,
      targets: { opIds: planned.opIds, digests: planned.digests },
      createdAt: now,
      at: now,
      by: actor.subject ?? config.nodeId,
    }
    const redactionDrafts: OperationDraft[] = []
    let redacted = 0
    for (const op of planned.matched) {
      const isMetadata = !(
        op.type === "entity.create" ||
        op.type === "entity.delete" ||
        op.type === "observation.add" ||
        op.type === "observation.delete" ||
        op.type === "relation.add" ||
        op.type === "relation.delete"
      )
      if (!isMetadata) {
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
        by: actor.subject ?? config.nodeId,
      })
      redacted += 1
    }
    await daemonGraph.appendDrafts([markerDraft, ...redactionDrafts])
    const markers = collectPurgeState(await daemonGraph.readOperations())
    const drop = (op: Operation): boolean =>
      !isPurgeOperation(op) && isOperationPurged(op, markers.markers, markers.acks)
    const scrubbed = await scrubOwnShards(backend, config.nodeId, drop, true)
    // Remove the derived checkpoint so no erased text survives in derived files.
    await clearDerivedPurgeState(backend, config.nodeId)
    const ownShards = await ownShardFrontiers(backend, config.nodeId, true)
    const remainingOps = await readAllShardOperations(backend)
    const remaining = foldState(remainingOps)
    const referenced = new Set(referencedBlobHashes(remaining))
    const blobStore = new BlobStore(backend, blobLimitsFromEnv(env))
    const scopeDirectory = resolveScopeDirectory(config.directory, config.scope)
    const daemonOwnsStore = config.backend === "file" && (await hasPeerKnowledge(scopeDirectory))
    const localBlobCollection =
      config.backend === "memory" ||
      (config.backend === "file" && !daemonOwnsStore && config.collect)
    const erasedBlobs = localBlobCollection
      ? await blobStore.collect(referenced, { graceMs: 0, now: Date.parse(now) }).catch(() => [])
      : config.backend === "s3"
        ? await blobStore.collect(referenced, { graceMs: 0, now: Date.parse(now) }).catch(() => [])
        : []
    const ackDraft: OperationDraft = {
      type: "purge.ack",
      markerId,
      ackingNode: config.nodeId,
      shards: ownShards,
      blobs: [...erasedBlobs],
      at: now,
      by: actor.subject ?? config.nodeId,
    }
    await daemonGraph.appendDrafts([ackDraft])
    const status = await forgetStatusFor(env, markerId)
    const labels: string[] = []
    for (const target of targets) {
      switch (target.kind) {
        case "entity":
          labels.push(target.name)
          break
        case "observation":
          labels.push(`${target.entityName}: ${target.content}`)
          break
        case "content":
          labels.push(target.content)
          break
        case "key":
          labels.push(`${target.entityName}:${target.key}`)
          break
        case "relation":
          labels.push(`${target.from}|${target.to}|${target.relationType}`)
          break
      }
    }
    const retainedSnapshots = [...(await readAllExportMarkers(backend)).values()].flatMap(
      (marker) => marker.retained,
    )
    const warnings =
      retainedSnapshots.length === 0
        ? []
        : [
            `exported snapshots outside the store may still contain this content: ${retainedSnapshots.join(", ")}`,
          ]
    return {
      markerId,
      opIds: planned.opIds.length,
      digests: planned.digests.length,
      scrubbed,
      redacted,
      status: status.status,
      pendingNodes: status.pendingNodes,
      targetLabels: labels,
      warnings,
    }
  })
}

/**
 * Apply every purge marker this node has not acknowledged yet: scrub the
 * marker's matches out of this node's authored shards and write one purge.ack
 * keyed by the real node id. Safe to call repeatedly; already-acked markers are
 * skipped.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: applying purge markers covers redactions, scrubbing, acks and checkpoint invalidation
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
  const candidateBlobs = new Map<string, Set<string>>()
  for (const marker of pending) {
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
    candidateBlobs.set(marker.markerId, hashes)
  }
  const drop = (op: Operation): boolean =>
    !isPurgeOperation(op) && isOperationPurged(op, purge.markers, purge.acks)
  const scrubbed = await scrubOwnShards(backend, config.nodeId, drop, true)
  const ownShards = shardSequences()
  const remainingOps = await readAllShardOperations(backend)
  for (const shard of await backend.list()) {
    if (isPurgeOwnShard(config.nodeId, shard, true)) {
      const stem = nodeOfShard(shard)
      ownShards[stem] = shardFrontier(remainingOps, stem)
    }
  }
  const purgeAfter = collectPurgeState(remainingOps)
  const remainingFold = foldState(visibleOperations(remainingOps, purgeAfter).visible)
  const referenced = new Set(referencedBlobHashes(remainingFold))
  const blobStore = new BlobStore(backend, blobLimitsFromEnv(env))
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
  const now = new Date().toISOString()
  const actor = cliActor()
  const daemonGraph = daemonGraphFor(backend, config.nodeId)
  await daemonGraph.appendDrafts(
    pending.map((marker) => ({
      type: "purge.ack" as const,
      markerId: marker.markerId,
      ackingNode: config.nodeId,
      shards: ownShards,
      blobs: erasedByMarker.get(marker.markerId) ?? [],
      at: now,
      by: actor.subject ?? config.nodeId,
    })),
  )
  await clearDerivedPurgeState(backend, config.nodeId)
  return { markers: pending.length, scrubbed }
}

/** A peer's ack state for one marker. */
export interface MarkerStatus {
  readonly markerId: string
  readonly ackedBy: readonly string[]
  readonly pendingNodes: readonly string[]
  readonly status: "complete" | "pending"
  readonly pendingBlobs: readonly string[]
}

export interface PurgeStatusContext {
  readonly hasDaemon: boolean
  readonly peerNodes: readonly string[]
  readonly peersKnown: boolean
  readonly foreignShards: readonly string[]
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

/** Per-marker acknowledgement status from one collected purge view. */
export function purgeMarkerStatuses(
  purge: ReturnType<typeof collectPurgeState>,
  context: PurgeStatusContext,
  markerId?: string,
): MarkerStatus[] {
  const markers = [...purge.markers.values()].filter(
    (marker) => markerId === undefined || marker.markerId === markerId,
  )
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: purge marker view composes acks, daemon state and pending targets
  return markers.map((marker) => {
    const acks = [...purge.acks.values()].filter((ack) => ack.markerId === marker.markerId)
    const ackedBy = acks.map((ack) => ack.ackingNode)
    const pending = context.hasDaemon
      ? context.peerNodes.filter((node) => !ackedBy.includes(node))
      : []
    if (!context.hasDaemon && context.foreignShards.length > 0) {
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
    }
    const complete = context.peersKnown && pending.length === 0
    const erasedBlobs = [...new Set(acks.flatMap((ack) => ack.blobs))].sort()
    const pendingBlobs = erasedBlobs.filter((hash) =>
      context.hasDaemon
        ? context.peerNodes.some((node) => {
            const ack = acks.find((entry) => entry.ackingNode === node)
            return ack === undefined || !ack.blobs.includes(hash)
          })
        : false,
    )
    return {
      markerId: marker.markerId,
      ackedBy,
      pendingNodes: pending,
      status: complete && pendingBlobs.length === 0 ? "complete" : "pending",
      pendingBlobs,
    }
  })
}

export async function forgetStatusFor(
  env: NodeJS.ProcessEnv,
  markerId?: string,
  existingOps?: readonly Operation[],
): Promise<{
  readonly status: "complete" | "pending"
  readonly pendingNodes: readonly string[]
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
  const statuses = purgeMarkerStatuses(
    purge,
    { hasDaemon, peerNodes, peersKnown, foreignShards },
    markerId,
  )
  const combined: "complete" | "pending" =
    statuses.length > 0 && statuses.every((entry) => entry.status === "complete")
      ? "complete"
      : "pending"
  const pendingNodes = [...new Set(statuses.flatMap((entry) => entry.pendingNodes))].sort()
  return {
    status: combined,
    pendingNodes,
    markers: statuses,
    purgedFacts: markers.reduce((total, marker) => total + purgeTargetCount(marker), 0),
  }
}

/**
 * F18 active retention: purge facts whose TTL has passed when
 * NOONIEN_RETENTION=enforce. Idempotent across nodes: a fact already covered by
 * an existing marker digest is skipped.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: retention plans and applies every expired fact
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
  const nowMs = now.getTime()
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
      let covered = false
      for (const marker of existing.markers.values()) {
        for (const target of marker.targets.digests) {
          const candidate = digestValues.find((entry) => entry.kind === target.kind)
          if (
            candidate !== undefined &&
            purgeDigestMatches(target, candidate.kind, candidate.value)
          ) {
            covered = true
            break
          }
        }
        if (covered) {
          break
        }
      }
      if (!covered) {
        targets.push({ kind: "observation", entityName, content })
      }
    }
  }
  if (targets.length === 0) {
    return { markers: 0, facts: 0 }
  }
  const salt = randomBytes(16).toString("hex")
  const planned = planForget(ops, targets, salt)
  const markerId = randomUUID()
  const nowIso = now.toISOString()
  const by = cliActor().subject ?? graph.nodeId ?? "retention"
  await graph.appendDrafts([
    {
      type: "purge.marker",
      markerId,
      targets: { opIds: planned.opIds, digests: planned.digests },
      createdAt: nowIso,
      at: nowIso,
      by,
    },
  ])
  const backend = graph.storeBackend
  if (backend === undefined) {
    return { markers: 0, facts: 0 }
  }
  const after = await graph.readOperations()
  const purge = collectPurgeState(after)
  const drop = (op: Operation): boolean =>
    !isPurgeOperation(op) && isOperationPurged(op, purge.markers, purge.acks)
  await scrubOwnShards(backend, graph.nodeId ?? "", drop, false)
  const ownShards = await ownShardFrontiers(backend, graph.nodeId ?? "", false)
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
  let erased: string[] = []
  if (candidateBlobs.size > 0) {
    const remainingFold = foldState(await graph.readOperations())
    const referenced = new Set(referencedBlobHashes(remainingFold))
    const blobStore = new BlobStore(backend, blobLimitsFromEnv(env))
    erased = await eraseUnreferencedBlobs(blobStore, candidateBlobs, referenced)
  }
  await graph.appendDrafts([
    {
      type: "purge.ack",
      markerId,
      ackingNode: graph.nodeId ?? by,
      shards: ownShards,
      blobs: erased,
      at: nowIso,
      by,
    },
  ])
  await clearDerivedPurgeState(backend, graph.nodeId ?? by)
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
