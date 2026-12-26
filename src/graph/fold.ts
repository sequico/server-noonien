// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { compareStrings } from "../canonical.js"
import { copyShardSequences, mergeShardSequences } from "../shard-map.js"
import type { IdempotencyRecord, Operation, Stamp } from "./operations.js"
import {
  compareOperations,
  compareStamps,
  elementKey,
  entityRef,
  hlcPhysicalMs,
  observationContentKey,
  relationKey,
  stampOf,
} from "./operations.js"
import {
  collectPurgeState,
  isOperationPurged,
  type PurgeDigestTarget,
  type PurgeState,
  purgeAckKey,
  purgeRedactionKey,
} from "./purge.js"
import {
  completeTransactionOperations,
  type IdempotencyCarrier,
  idempotencyCarriers,
  idempotencyRecordKey,
  transactionKey,
} from "./transactions.js"
import {
  compareEntity,
  compareRelation,
  type Entity,
  type KnowledgeGraph,
  type Relation,
} from "./types.js"

export interface Winner {
  readonly op: Operation
  readonly present: boolean
}

/**
 * The live state of one (entity, content) observation: the latest add per
 * occurrence slot, and the latest content-level delete. An observation is
 * present at a slot when its latest add is newer than the latest delete, which
 * is how `add_observations` and `create_entities` — both of which may carry
 * duplicate contents, like the official server — fall out of the same rule.
 */
export interface ObservationGroup {
  readonly entityName: string
  readonly content: string
  readonly adds: Map<number, Operation>
  lastDelete: Operation | undefined
}

interface OrderedRecord {
  readonly order: Stamp
  /** Logical write time, preserved across export/restore. */
  readonly at: string
  /** Logical author, preserved across export/restore. */
  readonly by: string
}

/** Visible annotation section of one observation. */
export interface AnnotationRecord extends OrderedRecord {
  readonly entityName: string
  readonly content: string
  readonly source?: string | undefined
  readonly expiresAt?: string | undefined
}

/** Visible confirmation section of one observation. */
export interface ConfirmationRecord extends OrderedRecord {
  readonly entityName: string
  readonly content: string
}

/** One attachment link of one observation (F32). */
export interface AttachmentRecord extends OrderedRecord {
  readonly entityName: string
  readonly content: string
  readonly hash: string
  readonly mime: string
  readonly name?: string | undefined
}

/** Per-field clear tombstone (F3 metadata.clear). */
export interface ClearRecord extends OrderedRecord {
  readonly entityName: string
  readonly content: string
  readonly field: "annotation" | "confirmation" | "attachment"
}

/** F12 settle record of one contested element. */
export interface ConflictSettleRecord extends OrderedRecord {
  readonly target: {
    readonly entityName?: string | undefined
    readonly content?: string | undefined
    readonly from?: string | undefined
    readonly to?: string | undefined
    readonly relationType?: string | undefined
  }
  readonly present: boolean
  readonly value: string
}

/** F28 alias record per retired name. */
export interface AliasRecord extends OrderedRecord {
  readonly alias: string
  readonly target?: string | undefined
  readonly removed: boolean
}

/** F18 durable purge marker record. */
export interface PurgeMarkerRecord extends OrderedRecord {
  readonly markerId: string
  readonly targets: {
    readonly opIds: readonly string[]
    readonly digests: readonly PurgeDigestTarget[]
  }
  readonly createdAt: string
}

/** F18 contentless redaction proof. */
export interface PurgeRedactedRecord extends OrderedRecord {
  readonly markerId: string
  readonly targetOpId: string
  readonly kind: string
  readonly opaqueRef: string
  readonly preserve?: unknown
  readonly on?: string | undefined
}

/** F18 per-peer purge acknowledgement. */
export interface PurgeAckRecord extends OrderedRecord {
  readonly markerId: string
  readonly ackingNode: string
  readonly shards: Readonly<Record<string, number>>
  readonly blobs: readonly string[]
}

/** The canonical idempotency record of one (actor, scope, key) under LWW order. */
export interface IdempotencyRecordView extends OrderedRecord {
  readonly node: string
  readonly opId: string
  readonly key: string
  readonly actor: string
  readonly scope: string
  readonly requestHash: string
  readonly result?: unknown
  readonly txId: string
}

/** Same-key concurrent writes with the canonical winner and losing transactions. */
export interface IdempotencyConflict {
  readonly key: string
  readonly actor: string
  readonly scope: string
  readonly canonical: {
    readonly node: string
    readonly txId: string
    readonly requestHash: string
    readonly opId: string
  }
  readonly losing: readonly {
    readonly node: string
    readonly txId: string
    readonly requestHash: string
    readonly opIds: readonly string[]
  }[]
}

/** One observation's visible metadata in the resource and read views. */
export interface ObservationMetadataView {
  readonly source?: string
  readonly expiresAt?: string
  readonly expired?: boolean
  readonly confirmedAt?: string
  readonly confirmedBy?: string
  readonly attachments?: readonly {
    readonly hash: string
    readonly mime: string
    readonly name?: string
  }[]
}

/** Metadata side maps keyed by entity name then observation content. */
export interface MetadataView {
  readonly observations: ReadonlyMap<string, ReadonlyMap<string, ObservationMetadataView>>
}

/** The full folded state: the graph winners plus every metadata side map. */
export class FoldState {
  readonly entities = new Map<string, Winner>()
  readonly relations = new Map<string, Winner>()
  readonly observations = new Map<string, ObservationGroup>()
  readonly annotations = new Map<string, AnnotationRecord>()
  readonly confirmations = new Map<string, ConfirmationRecord>()
  readonly attachments = new Map<string, AttachmentRecord>()
  readonly clears = new Map<string, ClearRecord>()
  readonly conflictSettles = new Map<string, ConflictSettleRecord>()
  readonly aliases = new Map<string, AliasRecord>()
  readonly purgeMarkers = new Map<string, PurgeMarkerRecord>()
  readonly purgeRedactions = new Map<string, PurgeRedactedRecord>()
  readonly purgeAcks = new Map<string, PurgeAckRecord>()
  readonly idempotency = new Map<string, IdempotencyRecordView>()
  private graphCache: KnowledgeGraph | undefined

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: fold switch covers every operation type
  accumulate(op: Operation): void {
    this.graphCache = undefined
    if (op.idempotency !== undefined) {
      const record: IdempotencyRecord = op.idempotency
      const key = idempotencyRecordKey(record)
      const current = this.idempotency.get(key)
      const next: IdempotencyRecordView = {
        order: stampOf(op),
        at: record.createdAt ?? op.ts,
        by: op.node,
        node: op.node,
        opId: op.id,
        key: record.key,
        actor: record.actor,
        scope: record.scope,
        requestHash: record.requestHash,
        ...(record.result === undefined ? {} : { result: record.result }),
        txId: record.txId,
      }
      if (current === undefined || compareStamps(next.order, current.order) > 0) {
        this.idempotency.set(key, next)
      }
    }
    switch (op.type) {
      case "entity.create":
        keepLatest(this.entities, op.name, op, true)
        return
      case "entity.delete":
        keepLatest(this.entities, op.name, op, false)
        return
      case "relation.add":
        keepLatest(this.relations, relationKey(op), op, true)
        return
      case "relation.delete":
        keepLatest(this.relations, relationKey(op), op, false)
        return
      case "observation.add": {
        const group = observationGroup(this.observations, op.entityName, op.content)
        const slot = op.slot ?? 0
        const current = group.adds.get(slot)
        if (current === undefined || compareOperations(op, current) > 0) {
          group.adds.set(slot, op)
        }
        return
      }
      case "observation.delete": {
        const group = observationGroup(this.observations, op.entityName, op.content)
        if (group.lastDelete === undefined || compareOperations(op, group.lastDelete) > 0) {
          group.lastDelete = op
        }
        return
      }
      case "shard.compact":
        // A shard-owned metadata operation: it never affects the graph.
        return
      case "observation.annotate": {
        const key = observationContentKey(op.entityName, op.content)
        const record: AnnotationRecord = {
          order: stampOf(op),
          at: op.at ?? op.ts,
          by: op.by ?? op.node,
          entityName: op.entityName,
          content: op.content,
          ...(op.source === undefined ? {} : { source: op.source }),
          ...(op.expiresAt === undefined ? {} : { expiresAt: op.expiresAt }),
        }
        keepMetaLatest(this.annotations, key, record)
        return
      }
      case "observation.confirm": {
        const key = observationContentKey(op.entityName, op.content)
        const record: ConfirmationRecord = {
          order: stampOf(op),
          at: op.at ?? op.ts,
          by: op.by ?? op.node,
          entityName: op.entityName,
          content: op.content,
        }
        keepMetaLatest(this.confirmations, key, record)
        return
      }
      case "observation.attachment": {
        const key = observationAttachmentKey(
          observationContentKey(op.entityName, op.content),
          op.hash,
        )
        const record: AttachmentRecord = {
          order: stampOf(op),
          at: op.at ?? op.ts,
          by: op.by ?? op.node,
          entityName: op.entityName,
          content: op.content,
          hash: op.hash,
          mime: op.mime,
          ...(op.name === undefined ? {} : { name: op.name }),
        }
        keepMetaLatest(this.attachments, key, record)
        return
      }
      case "observation.metadata.clear": {
        for (const field of op.fields) {
          const key = observationClearKey(observationContentKey(op.entityName, op.content), field)
          const record: ClearRecord = {
            order: stampOf(op),
            at: op.at ?? op.ts,
            by: op.by ?? op.node,
            entityName: op.entityName,
            content: op.content,
            field,
          }
          keepMetaLatest(this.clears, key, record)
        }
        return
      }
      case "conflict.settle": {
        const key = settleTargetKey(op.target)
        const record: ConflictSettleRecord = {
          order: stampOf(op),
          at: op.at ?? op.ts,
          by: op.by ?? op.node,
          target: op.target,
          present: op.present,
          value: op.value,
        }
        keepMetaLatest(this.conflictSettles, key, record)
        return
      }
      case "entity.alias": {
        const record: AliasRecord = {
          order: stampOf(op),
          at: op.at ?? op.ts,
          by: op.by ?? op.node,
          alias: op.alias,
          target: op.target,
          removed: false,
        }
        keepMetaLatest(this.aliases, op.alias, record)
        return
      }
      case "entity.alias.remove": {
        const record: AliasRecord = {
          order: stampOf(op),
          at: op.at ?? op.ts,
          by: op.by ?? op.node,
          alias: op.alias,
          removed: true,
        }
        keepMetaLatest(this.aliases, op.alias, record)
        return
      }
      case "purge.marker": {
        const order = stampOf(op)
        const existing = this.purgeMarkers.get(op.markerId)
        if (existing === undefined || compareStamps(order, existing.order) > 0) {
          this.purgeMarkers.set(op.markerId, {
            order,
            at: op.at ?? op.createdAt ?? op.ts,
            by: op.by ?? op.node,
            markerId: op.markerId,
            targets: op.targets,
            createdAt: op.createdAt,
          })
        }
        return
      }
      case "purge.redacted": {
        const key = purgeRedactionKey(op.markerId, op.targetOpId)
        const record: PurgeRedactedRecord = {
          order: stampOf(op),
          at: op.at ?? op.ts,
          by: op.by ?? op.node,
          markerId: op.markerId,
          targetOpId: op.targetOpId,
          kind: op.kind,
          opaqueRef: op.opaqueRef,
          ...(op.preserve === undefined ? {} : { preserve: op.preserve }),
          ...(op.on === undefined ? {} : { on: op.on }),
        }
        keepMetaLatest(this.purgeRedactions, key, record)
        return
      }
      case "purge.ack": {
        const key = purgeAckKey(op.markerId, op.ackingNode)
        const existing = this.purgeAcks.get(key)
        if (existing === undefined) {
          this.purgeAcks.set(key, {
            order: stampOf(op),
            at: op.at ?? op.ts,
            by: op.by ?? op.node,
            markerId: op.markerId,
            ackingNode: op.ackingNode,
            shards: copyShardSequences(op.shards),
            blobs: [...(op.blobs ?? [])],
          })
          return
        }
        const shards = mergeShardSequences(existing.shards, op.shards)
        const blobs = [...new Set([...existing.blobs, ...(op.blobs ?? [])])].sort()
        const newer = compareStamps(stampOf(op), existing.order) > 0
        this.purgeAcks.set(key, {
          ...existing,
          shards,
          blobs,
          ...(newer ? { order: stampOf(op), at: op.at ?? op.ts, by: op.by ?? op.node } : {}),
        })
        return
      }
    }
  }

  /** The visible knowledge graph of the current state. */
  graph(): KnowledgeGraph {
    if (this.graphCache !== undefined) {
      return this.graphCache
    }
    const byName = presentEntities(this.entities)
    attachObservations(this.observations, byName)
    this.graphCache = {
      entities: [...byName.values()].sort(compareEntity),
      relations: presentRelations(this.relations, byName),
    }
    return this.graphCache
  }

  /**
   * The visible metadata side map: a section is shown only while its
   * observation is present, after the observation's latest content-level
   * delete, and when no newer per-field clear shadows it.
   */
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: metadata view merges annotations, confirmations, attachments and settlements
  metadataView(nowMs: number = Date.now()): MetadataView {
    const graph = this.graph()
    const present = new Map<string, Set<string>>()
    for (const entity of graph.entities) {
      present.set(entity.name, new Set(entity.observations))
    }
    const result = new Map<string, Map<string, ObservationMetadataView>>()
    const entryFor = (entityName: string, content: string): Record<string, unknown> | undefined => {
      if (!(present.get(entityName)?.has(content) ?? false)) {
        return undefined
      }
      let entityMap = result.get(entityName)
      if (entityMap === undefined) {
        entityMap = new Map()
        result.set(entityName, entityMap)
      }
      let entry = entityMap.get(content) as Record<string, unknown> | undefined
      if (entry === undefined) {
        entry = {}
        entityMap.set(content, entry as unknown as ObservationMetadataView)
      }
      return entry
    }
    const visible = (key: string, record: OrderedRecord, field: ClearRecord["field"]): boolean => {
      const clear = this.clears.get(observationClearKey(key, field))
      if (clear !== undefined && compareStamps(clear.order, record.order) > 0) {
        return false
      }
      const group = this.observations.get(key)
      if (
        group?.lastDelete !== undefined &&
        compareStamps(record.order, stampOf(group.lastDelete)) <= 0
      ) {
        return false
      }
      return true
    }

    for (const [key, record] of this.annotations) {
      if (!visible(key, record, "annotation")) {
        continue
      }
      const entry = entryFor(record.entityName, record.content)
      if (entry === undefined) {
        continue
      }
      if (record.source !== undefined) {
        entry["source"] = record.source
      }
      if (record.expiresAt !== undefined) {
        entry["expiresAt"] = record.expiresAt
        entry["expired"] = Date.parse(record.expiresAt) <= nowMs
      }
    }
    for (const [key, record] of this.confirmations) {
      if (!visible(key, record, "confirmation")) {
        continue
      }
      const entry = entryFor(record.entityName, record.content)
      if (entry !== undefined) {
        entry["confirmedAt"] = record.at
        entry["confirmedBy"] = record.by
      }
    }
    const attachmentRecords = [...this.attachments.values()].sort(
      (left, right) =>
        compareStamps(left.order, right.order) || compareStrings(left.hash, right.hash),
    )
    for (const record of attachmentRecords) {
      const key = observationContentKey(record.entityName, record.content)
      if (!visible(key, record, "attachment")) {
        continue
      }
      const entry = entryFor(record.entityName, record.content)
      if (entry === undefined) {
        continue
      }
      const attachments =
        (entry["attachments"] as { hash: string; mime: string; name?: string }[] | undefined) ?? []
      attachments.push({
        hash: record.hash,
        mime: record.mime,
        ...(record.name === undefined ? {} : { name: record.name }),
      })
      entry["attachments"] = attachments
    }
    const observationMaps = new Map<string, ReadonlyMap<string, ObservationMetadataView>>()
    for (const [entityName, entityMap] of result) {
      observationMaps.set(
        entityName,
        entityMap as unknown as ReadonlyMap<string, ObservationMetadataView>,
      )
    }
    return { observations: observationMaps }
  }
}

/** Same-key concurrent writes visible in a view, with the canonical winner and losers. */
export function findIdempotencyConflicts(
  ops: readonly Operation[],
  state: FoldState,
): IdempotencyConflict[] {
  const byKey = new Map<string, IdempotencyCarrier[]>()
  for (const carrier of idempotencyCarriers(ops)) {
    const key = idempotencyRecordKey(carrier.record)
    const list = byKey.get(key) ?? []
    list.push(carrier)
    byKey.set(key, list)
  }
  const conflicts: IdempotencyConflict[] = []
  for (const [key, carriers] of byKey) {
    const byTx = new Map<string, IdempotencyCarrier[]>()
    for (const carrier of carriers) {
      const txKey = transactionKey(carrier.op.node, carrier.record.txId)
      const list = byTx.get(txKey) ?? []
      list.push(carrier)
      byTx.set(txKey, list)
    }
    if (byTx.size <= 1) {
      continue
    }
    const canonical = state.idempotency.get(key)
    const first = carriers[0]
    if (canonical === undefined || first === undefined) {
      continue
    }
    const losing = [...byTx.entries()]
      .filter(([txKey]) => txKey !== transactionKey(canonical.node, canonical.txId))
      .map(([, list]) => {
        const carrier = list[0]
        return {
          node: carrier?.op.node ?? "",
          txId: carrier?.record.txId ?? "",
          requestHash: carrier?.record.requestHash ?? "",
          opIds: [...new Set(list.map((entry) => entry.op.id))].sort(),
        }
      })
    if (losing.length > 0) {
      conflicts.push({
        key: first.record.key,
        actor: first.record.actor,
        scope: first.record.scope,
        canonical: {
          node: canonical.node,
          txId: canonical.txId,
          requestHash: canonical.requestHash,
          opId: canonical.opId,
        },
        losing,
      })
    }
  }
  return conflicts
}

/** The slots of one observation content whose adds survive the latest content delete. */
export function survivingObservationSlots(
  state: FoldState,
  entityName: string,
  content: string,
): number[] {
  const group = state.observations.get(observationContentKey(entityName, content))
  if (group === undefined) {
    return []
  }
  return [...group.adds.entries()]
    .filter(
      ([, add]) => group.lastDelete === undefined || compareOperations(add, group.lastDelete) > 0,
    )
    .map(([slot]) => slot)
    .sort((left, right) => left - right)
}

/** Side-map keys of observation metadata, shared with checkpoint and snapshot code. */
export function observationAttachmentKey(observationKey: string, hash: string): string {
  return `${observationKey}\u0000${hash}`
}

export function observationClearKey(observationKey: string, field: ClearRecord["field"]): string {
  return `${observationKey}\u0000${field}`
}

/** Key one settle target by the element identity it addresses. */
export function settleTargetKey(target: {
  readonly entityName?: string | undefined
  readonly content?: string | undefined
  readonly from?: string | undefined
  readonly to?: string | undefined
  readonly relationType?: string | undefined
}): string {
  if (target.entityName !== undefined && target.content !== undefined) {
    return observationContentKey(target.entityName, target.content)
  }
  if (target.entityName !== undefined) {
    return elementKey(entityRef(target.entityName))
  }
  if (target.from !== undefined && target.to !== undefined && target.relationType !== undefined) {
    return relationKey({
      from: target.from,
      to: target.to,
      relationType: target.relationType,
    })
  }
  return JSON.stringify(target)
}

function keepLatest(map: Map<string, Winner>, key: string, op: Operation, present: boolean): void {
  const current = map.get(key)
  if (current === undefined || compareOperations(op, current.op) > 0) {
    map.set(key, { op, present })
  }
}

function keepMetaLatest<T extends OrderedRecord>(
  map: Map<string, T>,
  key: string,
  record: T,
): void {
  const current = map.get(key)
  // On an equal envelope (a duplicate id or the same restored logical record), keep the first.
  if (current === undefined || compareStamps(record.order, current.order) > 0) {
    map.set(key, record)
  }
}

function observationGroup(
  map: Map<string, ObservationGroup>,
  entityName: string,
  content: string,
): ObservationGroup {
  const key = observationContentKey(entityName, content)
  const existing = map.get(key)
  if (existing !== undefined) {
    return existing
  }
  const group: ObservationGroup = {
    entityName,
    content,
    adds: new Map(),
    lastDelete: undefined,
  }
  map.set(key, group)
  return group
}

function presentEntities(entities: Map<string, Winner>): Map<string, Entity> {
  const byName = new Map<string, Entity>()
  for (const [name, winner] of entities) {
    if (winner.present && winner.op.type === "entity.create") {
      byName.set(name, { name, entityType: winner.op.entityType, observations: [] })
    }
  }
  return byName
}

/** Append the additions of one observation group that no later delete has shadowed. */
function collectSurviving(group: ObservationGroup, into: Operation[]): void {
  for (const add of group.adds.values()) {
    if (group.lastDelete === undefined || compareOperations(add, group.lastDelete) > 0) {
      into.push(add)
    }
  }
}

/**
 * Attach every entity's surviving observations to it, in operation order.
 * Restricting the total order to a subsequence preserves it, so the result is
 * identical to one globally sorted list while staying below a global sort in
 * temporary memory.
 */
function attachObservations(
  observations: Map<string, ObservationGroup>,
  byName: Map<string, Entity>,
): void {
  const perEntity = new Map<string, Operation[]>()
  for (const group of observations.values()) {
    if (!byName.has(group.entityName)) {
      continue
    }
    const present = perEntity.get(group.entityName) ?? []
    collectSurviving(group, present)
    perEntity.set(group.entityName, present)
  }
  for (const [name, present] of perEntity) {
    const entity = byName.get(name)
    if (entity === undefined) {
      continue
    }
    present.sort(compareOperations)
    for (const add of present) {
      if (add.type === "observation.add") {
        entity.observations.push(add.content)
      }
    }
  }
}

function presentRelations(relations: Map<string, Winner>, byName: Map<string, Entity>): Relation[] {
  const present: Relation[] = []
  for (const winner of relations.values()) {
    if (winner.present && winner.op.type === "relation.add") {
      const { op } = winner
      if (byName.has(op.from) && byName.has(op.to)) {
        present.push({ from: op.from, to: op.to, relationType: op.relationType })
      }
    }
  }
  present.sort(compareRelation)
  return present
}

export interface FoldOptions {
  /** Include only operations whose HLC-physical millisecond is at or below this bound. */
  readonly cutMs?: number | undefined
  /** Include only operations this predicate accepts (the F18 purge view). */
  readonly include?: ((op: Operation) => boolean) | undefined
  /** Precomputed purge view, when the caller already scanned the same operation list. */
  readonly purge?: PurgeState | undefined
}

/** Fold an operation set into the complete state (graph plus metadata side maps). */
export function foldState(ops: Iterable<Operation>, options: FoldOptions = {}): FoldState {
  const raw = Array.isArray(ops) ? (ops as readonly Operation[]) : [...ops]
  const list = completeTransactionOperations(raw)
  const purge = options.purge ?? collectPurgeState(list)
  const state = new FoldState()
  for (const op of list) {
    // The purge view is always built from every marker/ack known in the current
    // log, regardless of the historical cut.
    if (isOperationPurged(op, purge.markers, purge.acks)) {
      continue
    }
    if (options.cutMs !== undefined && hlcPhysicalMs(op) > options.cutMs) {
      continue
    }
    if (options.include !== undefined && !options.include(op)) {
      continue
    }
    state.accumulate(op)
  }
  return state
}

/**
 * Fold an operation log into a knowledge graph.
 *
 * The fold is a pure function of the operation *set*: it does not depend on the
 * order in which shards or lines were read, so any two nodes that have seen the
 * same operations produce the identical graph (idempotent, commutative,
 * associative, convergent).
 */
export function foldOperations(ops: Iterable<Operation>): KnowledgeGraph {
  return foldState(ops).graph()
}

/**
 * Fold the operations whose HLC-physical millisecond is at or below `boundMs`,
 * together with every operation in the same millisecond. F1's point-in-time cut
 * uses this one basis; operations in the same millisecond are included as a group.
 */
export function foldOperationsAt(ops: Iterable<Operation>, boundMs: number): KnowledgeGraph {
  return foldState(ops, { cutMs: boundMs }).graph()
}
