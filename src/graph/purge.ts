// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { sha256Hex } from "../canonical.js"
import { copyShardSequences, mergeShardSequences } from "../shard-map.js"
import type { PurgeAckRecord, PurgeMarkerRecord } from "./fold.js"
import {
  compareOperations,
  compareStamps,
  type Operation,
  type PurgeDigestKind,
  stampOf,
} from "./operations.js"
import { completeTransactionOperations, reconcileTransactionTags } from "./transactions.js"

export type { PurgeDigestKind }

export interface PurgeDigestTarget {
  readonly kind: PurgeDigestKind
  readonly salt: string
  readonly sha256: string
}

/** Canonical purge digest input: `kind\0value\0salt`, SHA-256 lowercase hex. */
export function purgeDigest(kind: PurgeDigestKind, canonicalValue: string, salt: string): string {
  return sha256Hex(`${kind}\u0000${canonicalValue}\u0000${salt}`)
}

/** True when one digest target matches a value of the given kind under the target's salt. */
export function purgeDigestMatches(
  target: PurgeDigestTarget,
  kind: PurgeDigestKind,
  value: string,
): boolean {
  return target.kind === kind && purgeDigest(kind, value, target.salt) === target.sha256
}

/** How many operation ids and digests a purge marker targets. */
export function purgeTargetCount(marker: PurgeMarkerRecord): number {
  return marker.targets.opIds.length + marker.targets.digests.length
}

/** The key token of an observation content: the text before the first `: `. */
export function observationKeyToken(content: string): string {
  const index = content.indexOf(": ")
  return index < 0 ? content : content.slice(0, index)
}

/** Canonical purge digest inputs, shared by planning, matching and scrubbing. */
export function observationDigestValue(entityName: string, content: string): string {
  return JSON.stringify([entityName, content])
}

export function keyDigestValue(entityName: string, key: string): string {
  return JSON.stringify([entityName, key])
}

export function relationDigestValue(from: string, to: string, relationType: string): string {
  return JSON.stringify([from, to, relationType])
}

/** The folded ack and redaction map keys, shared with checkpoint and snapshot code. */
export function purgeAckKey(markerId: string, ackingNode: string): string {
  return JSON.stringify(["purge-ack", markerId, ackingNode])
}

export function purgeRedactionKey(markerId: string, targetOpId: string): string {
  return JSON.stringify(["purge-redaction", markerId, targetOpId])
}

const DIGEST_VALUE_EXTRACTORS: Record<PurgeDigestKind, (op: Operation) => string[]> = {
  entityName: entityNameDigestValues,
  observation: observationDigestValues,
  content: contentDigestValues,
  key: keyDigestValues,
  relationKey: relationKeyDigestValues,
}

function compactValues(values: readonly (string | undefined)[]): string[] {
  return values.filter((value): value is string => value !== undefined)
}

function entityNameDigestValues(op: Operation): string[] {
  switch (op.type) {
    case "entity.create":
    case "entity.delete":
      return [op.name]
    case "observation.add":
    case "observation.delete":
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return [op.entityName]
    case "relation.add":
    case "relation.delete":
      return [op.from, op.to]
    case "entity.alias":
      return compactValues([op.alias, op.target])
    case "entity.alias.remove":
      return [op.alias]
    case "conflict.settle":
      return compactValues([op.target.entityName, op.target.from, op.target.to])
    default:
      return []
  }
}

function observationDigestValues(op: Operation): string[] {
  switch (op.type) {
    case "observation.add":
    case "observation.delete":
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return [observationDigestValue(op.entityName, op.content)]
    case "conflict.settle":
      if (op.target.entityName === undefined || op.target.content === undefined) {
        return []
      }
      return [observationDigestValue(op.target.entityName, op.target.content)]
    default:
      return []
  }
}

function contentDigestValues(op: Operation): string[] {
  switch (op.type) {
    case "observation.add":
    case "observation.delete":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return [op.content]
    case "observation.annotate":
      return compactValues([op.content, op.source])
    case "conflict.settle":
      return compactValues([op.target.content, op.value])
    default:
      return []
  }
}

function keyDigestValues(op: Operation): string[] {
  switch (op.type) {
    case "observation.add":
    case "observation.delete":
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return [keyDigestValue(op.entityName, observationKeyToken(op.content))]
    default:
      return []
  }
}

function relationKeyDigestValues(op: Operation): string[] {
  switch (op.type) {
    case "relation.add":
    case "relation.delete":
      return [relationDigestValue(op.from, op.to, op.relationType)]
    case "conflict.settle": {
      const { from, to, relationType } = op.target
      if (from === undefined || to === undefined || relationType === undefined) {
        return []
      }
      return [relationDigestValue(from, to, relationType)]
    }
    default:
      return []
  }
}

function valuesOfType(op: Operation, kind: PurgeDigestKind): string[] {
  return DIGEST_VALUE_EXTRACTORS[kind](op)
}

/** The first digest target matching an operation, or undefined. */
export function matchingPurgeDigest(
  op: Operation,
  digests: readonly PurgeDigestTarget[],
): PurgeDigestTarget | undefined {
  for (const target of digests) {
    for (const value of valuesOfType(op, target.kind)) {
      if (purgeDigestMatches(target, target.kind, value)) {
        return target
      }
    }
  }
  return undefined
}

/** True when an operation matches any digest target of a purge marker. */
export function operationMatchesDigest(op: Operation, marker: PurgeMarkerRecord): boolean {
  if (marker.targets.digests.length === 0) {
    return false
  }
  return matchingPurgeDigest(op, marker.targets.digests) !== undefined
}

/**
 * The purge view: whether an operation is covered by any durable purge marker
 * and its acknowledgement rule. `purge.redacted` is explicitly excluded so it
 * stays visible as the proof of scrubbing.
 */
function isPurgeProofOperation(op: Operation): boolean {
  return op.type === "purge.redacted" || op.type === "purge.marker" || op.type === "purge.ack"
}

function purgedByAckRule(
  op: Operation,
  marker: PurgeMarkerRecord,
  acks: ReadonlyMap<string, PurgeAckRecord>,
): boolean {
  let found = false
  let maxSeq = Number.NEGATIVE_INFINITY
  for (const ack of acks.values()) {
    if (ack.markerId !== marker.markerId) {
      continue
    }
    if (!Object.hasOwn(ack.shards, op.node)) {
      continue
    }
    found = true
    const seq = ack.shards[op.node] ?? Number.NEGATIVE_INFINITY
    if (seq > maxSeq) {
      maxSeq = seq
    }
  }
  return !found || op.seq <= maxSeq
}

function purgedByMarker(
  op: Operation,
  marker: PurgeMarkerRecord,
  acks: ReadonlyMap<string, PurgeAckRecord>,
): boolean {
  if (marker.targets.opIds.includes(op.id)) {
    return true
  }
  if (!operationMatchesDigest(op, marker)) {
    return false
  }
  return purgedByAckRule(op, marker, acks)
}

export function isOperationPurged(
  op: Operation,
  markers: ReadonlyMap<string, PurgeMarkerRecord>,
  acks: ReadonlyMap<string, PurgeAckRecord>,
): boolean {
  if (isPurgeProofOperation(op) || markers.size === 0) {
    return false
  }
  for (const marker of markers.values()) {
    if (purgedByMarker(op, marker, acks)) {
      return true
    }
  }
  return false
}

/** Minimal marker/ack state folded from ops for the purge predicate. */
export interface PurgeState {
  readonly markers: Map<string, PurgeMarkerRecord>
  readonly acks: Map<string, PurgeAckRecord>
}

/** One operation stream split by transaction completeness and the purge view. */
export interface VisibleOperations {
  /** Every complete transaction visible before purge filtering. */
  readonly complete: readonly Operation[]
  readonly purge: PurgeState
  /** Complete, non-purged operations with transaction tags reconciled after filtering. */
  readonly visible: readonly Operation[]
}

/** Split raw operations into complete and purge-visible views in the one safe order. */
export function visibleOperations(
  raw: readonly Operation[],
  knownPurge?: PurgeState,
): VisibleOperations {
  const complete = completeTransactionOperations(raw)
  const purge = knownPurge ?? collectPurgeState(complete)
  const filtered = complete.filter((op) => !isOperationPurged(op, purge.markers, purge.acks))
  return { complete, purge, visible: reconcileTransactionTags(filtered) }
}

type PurgeMarkerOperation = Extract<Operation, { type: "purge.marker" }>
type PurgeAckOperation = Extract<Operation, { type: "purge.ack" }>

function recordPurgeMarker(
  markers: Map<string, PurgeMarkerRecord>,
  op: PurgeMarkerOperation,
): void {
  const order = stampOf(op)
  const existing = markers.get(op.markerId)
  if (existing !== undefined && compareStamps(order, existing.order) <= 0) {
    return
  }
  markers.set(op.markerId, {
    order,
    at: op.at ?? op.createdAt ?? op.ts,
    by: op.by ?? op.node,
    markerId: op.markerId,
    targets: op.targets,
    createdAt: op.createdAt,
  })
}

function initialPurgeAck(op: PurgeAckOperation): PurgeAckRecord {
  return {
    order: stampOf(op),
    at: op.at ?? op.ts,
    by: op.by ?? op.node,
    markerId: op.markerId,
    ackingNode: op.ackingNode,
    shards: copyShardSequences(op.shards),
    blobs: [...(op.blobs ?? [])],
  }
}

function mergePurgeAck(existing: PurgeAckRecord, op: PurgeAckOperation): PurgeAckRecord {
  const shards = mergeShardSequences(existing.shards, op.shards)
  const blobs = [...new Set([...existing.blobs, ...(op.blobs ?? [])])].sort()
  const newer = compareStamps(stampOf(op), existing.order) > 0
  return {
    ...existing,
    shards,
    blobs,
    ...(newer ? { order: stampOf(op), at: op.at ?? op.ts, by: op.by ?? op.node } : {}),
  }
}

function recordPurgeAck(acks: Map<string, PurgeAckRecord>, op: PurgeAckOperation): void {
  const key = purgeAckKey(op.markerId, op.ackingNode)
  const existing = acks.get(key)
  if (existing === undefined) {
    acks.set(key, initialPurgeAck(op))
    return
  }
  acks.set(key, mergePurgeAck(existing, op))
}

export function collectPurgeState(ops: readonly Operation[]): PurgeState {
  const markers = new Map<string, PurgeMarkerRecord>()
  const acks = new Map<string, PurgeAckRecord>()
  for (const op of completeTransactionOperations(ops)) {
    if (op.type === "purge.marker") {
      recordPurgeMarker(markers, op)
    } else if (op.type === "purge.ack") {
      recordPurgeAck(acks, op)
    }
  }
  return { markers, acks }
}

/** A signature of the purge markers and acks, for checkpoint invalidation. */
export function purgeSignature(ops: readonly Operation[]): string {
  const relevant = ops.filter(
    (op) => op.type === "purge.marker" || op.type === "purge.ack" || op.type === "purge.redacted",
  )
  if (relevant.length === 0) {
    return "none"
  }
  return sha256Hex(
    relevant
      .sort(compareOperations)
      .map((op) => `${op.id}\u0000`)
      .join(""),
  )
}
