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

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: digest extraction branches over every operation type and target kind
function valuesOfType(op: Operation, kind: PurgeDigestKind): string[] {
  const values: string[] = []
  const add = (value: string | undefined): void => {
    if (value !== undefined) {
      values.push(value)
    }
  }
  switch (kind) {
    case "entityName": {
      switch (op.type) {
        case "entity.create":
        case "entity.delete":
          add(op.name)
          break
        case "observation.add":
        case "observation.delete":
        case "observation.annotate":
        case "observation.confirm":
        case "observation.metadata.clear":
        case "observation.attachment":
          add(op.entityName)
          break
        case "relation.add":
        case "relation.delete":
          add(op.from)
          add(op.to)
          break
        case "entity.alias":
          add(op.alias)
          add(op.target)
          break
        case "entity.alias.remove":
          add(op.alias)
          break
        case "conflict.settle":
          add(op.target.entityName)
          add(op.target.from)
          add(op.target.to)
          break
        default:
          break
      }
      break
    }
    case "observation": {
      switch (op.type) {
        case "observation.add":
        case "observation.delete":
        case "observation.annotate":
        case "observation.confirm":
        case "observation.metadata.clear":
        case "observation.attachment":
          add(observationDigestValue(op.entityName, op.content))
          break
        case "conflict.settle":
          if (op.target.entityName !== undefined && op.target.content !== undefined) {
            add(observationDigestValue(op.target.entityName, op.target.content))
          }
          break
        default:
          break
      }
      break
    }
    case "content": {
      switch (op.type) {
        case "observation.add":
        case "observation.delete":
        case "observation.annotate":
        case "observation.confirm":
        case "observation.metadata.clear":
        case "observation.attachment":
          add(op.content)
          if (op.type === "observation.annotate") {
            add(op.source)
          }
          break
        case "conflict.settle":
          add(op.target.content)
          add(op.value)
          break
        default:
          break
      }
      break
    }
    case "key": {
      switch (op.type) {
        case "observation.add":
        case "observation.delete":
        case "observation.annotate":
        case "observation.confirm":
        case "observation.metadata.clear":
        case "observation.attachment":
          add(keyDigestValue(op.entityName, observationKeyToken(op.content)))
          break
        default:
          break
      }
      break
    }
    case "relationKey": {
      switch (op.type) {
        case "relation.add":
        case "relation.delete":
          add(relationDigestValue(op.from, op.to, op.relationType))
          break
        case "conflict.settle":
          if (
            op.target.from !== undefined &&
            op.target.to !== undefined &&
            op.target.relationType !== undefined
          ) {
            add(relationDigestValue(op.target.from, op.target.to, op.target.relationType))
          }
          break
        default:
          break
      }
      break
    }
  }
  return values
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
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: purge tests match operation ids and every digest target
export function isOperationPurged(
  op: Operation,
  markers: ReadonlyMap<string, PurgeMarkerRecord>,
  acks: ReadonlyMap<string, PurgeAckRecord>,
): boolean {
  if (op.type === "purge.redacted" || op.type === "purge.marker" || op.type === "purge.ack") {
    return false
  }
  if (markers.size === 0) {
    return false
  }
  for (const marker of markers.values()) {
    if (marker.targets.opIds.includes(op.id)) {
      return true
    }
    if (!operationMatchesDigest(op, marker)) {
      continue
    }
    let found = false
    let maxSeq = Number.NEGATIVE_INFINITY
    for (const ack of acks.values()) {
      if (ack.markerId !== marker.markerId) {
        continue
      }
      if (Object.hasOwn(ack.shards, op.node)) {
        found = true
        const seq = ack.shards[op.node] ?? Number.NEGATIVE_INFINITY
        if (seq > maxSeq) {
          maxSeq = seq
        }
      }
    }
    if (!found || op.seq <= maxSeq) {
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

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: purge state collects markers, redactions and acks from the log
export function collectPurgeState(ops: readonly Operation[]): PurgeState {
  const markers = new Map<string, PurgeMarkerRecord>()
  const acks = new Map<string, PurgeAckRecord>()
  for (const op of completeTransactionOperations(ops)) {
    if (op.type === "purge.marker") {
      const order = stampOf(op)
      const existing = markers.get(op.markerId)
      if (existing === undefined || compareStamps(order, existing.order) > 0) {
        markers.set(op.markerId, {
          order,
          at: op.at ?? op.createdAt ?? op.ts,
          by: op.by ?? op.node,
          markerId: op.markerId,
          targets: op.targets,
          createdAt: op.createdAt,
        })
      }
    } else if (op.type === "purge.ack") {
      const key = purgeAckKey(op.markerId, op.ackingNode)
      const existing = acks.get(key)
      if (existing === undefined) {
        acks.set(key, {
          order: stampOf(op),
          at: op.at ?? op.ts,
          by: op.by ?? op.node,
          markerId: op.markerId,
          ackingNode: op.ackingNode,
          shards: copyShardSequences(op.shards),
          blobs: [...(op.blobs ?? [])],
        })
      } else {
        const shards = mergeShardSequences(existing.shards, op.shards)
        const blobs = [...new Set([...existing.blobs, ...(op.blobs ?? [])])].sort()
        const newer = compareStamps(stampOf(op), existing.order) > 0
        acks.set(key, {
          ...existing,
          shards,
          blobs,
          ...(newer ? { order: stampOf(op), at: op.at ?? op.ts, by: op.by ?? op.node } : {}),
        })
      }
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
