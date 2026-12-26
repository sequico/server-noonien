// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { isRecord } from "../canonical.js"
import { shardSequences } from "../shard-map.js"
import type {
  AnnotationRecord,
  AttachmentRecord,
  ClearRecord,
  ConfirmationRecord,
  FoldState,
  IdempotencyRecordView,
} from "./fold.js"
import {
  FoldState as FoldStateClass,
  observationAttachmentKey,
  observationClearKey,
} from "./fold.js"
import type { Operation, Stamp } from "./operations.js"
import {
  isPurgeDigestKind,
  OperationSchema,
  observationContentKey,
  settleTargetKey,
} from "./operations.js"
import { type PurgeDigestTarget, purgeAckKey, purgeRedactionKey } from "./purge.js"
import { idempotencyRecordKey } from "./transactions.js"

/**
 * Version of the checkpoint payload. Bump whenever a phase adds or changes a
 * metadata side map: a checkpoint with an older version is never read, it
 * triggers one full fold and is replaced.
 */
export const CHECKPOINT_SCHEMA_VERSION = 3

/** The checkpointed bookkeeping of one shard. */
export interface ShardCheckpoint {
  readonly name: string
  readonly token: string
  readonly size: number
  readonly generation: number
  readonly maxSeq: number
  readonly appliedIds: readonly string[]
}

/** One serialized winner of an entity/relation element. */
interface WinnerData {
  readonly op: Operation
  readonly present: boolean
}

/** One serialized observation group. */
interface ObservationData {
  readonly entityName: string
  readonly content: string
  readonly adds: readonly (readonly [number, Operation])[]
  readonly lastDelete?: Operation | undefined
}

/** The serialized fold, covering every side map present in the schema version. */
export interface SerializedFold {
  readonly entities: readonly (readonly [string, WinnerData])[]
  readonly relations: readonly (readonly [string, WinnerData])[]
  readonly observations: readonly (readonly [string, ObservationData])[]
  readonly annotations: readonly AnnotationRecord[]
  readonly confirmations: readonly ConfirmationRecord[]
  readonly attachments: readonly AttachmentRecord[]
  readonly clears: readonly ClearRecord[]
  readonly conflictSettles: readonly unknown[]
  readonly aliases: readonly unknown[]
  readonly purgeMarkers: readonly unknown[]
  readonly purgeRedactions: readonly unknown[]
  readonly purgeAcks: readonly unknown[]
  readonly idempotency: readonly unknown[]
}

/** The full checkpoint file payload. */
export interface CheckpointData {
  readonly schemaVersion: number
  readonly shards: readonly ShardCheckpoint[]
  readonly fold: SerializedFold
}

function serializeStamp(stamp: Stamp): Stamp {
  return { hlc: stamp.hlc, node: stamp.node, seq: stamp.seq }
}

function serializeRecord<T extends { readonly order: Stamp }>(record: T): T {
  return { ...record, order: serializeStamp(record.order) }
}

export function serializeFold(state: FoldState): SerializedFold {
  return {
    entities: [...state.entities.entries()].map(([key, winner]) => [
      key,
      { op: winner.op, present: winner.present },
    ]),
    relations: [...state.relations.entries()].map(([key, winner]) => [
      key,
      { op: winner.op, present: winner.present },
    ]),
    observations: [...state.observations.entries()].map(([key, group]) => [
      key,
      {
        entityName: group.entityName,
        content: group.content,
        adds: [...group.adds.entries()].map(([slot, op]) => [slot, op] as const),
        ...(group.lastDelete === undefined ? {} : { lastDelete: group.lastDelete }),
      },
    ]),
    annotations: [...state.annotations.values()].map((record) => serializeRecord(record)),
    confirmations: [...state.confirmations.values()].map((record) => serializeRecord(record)),
    attachments: [...state.attachments.values()].map((record) => serializeRecord(record)),
    clears: [...state.clears.values()].map((record) => serializeRecord(record)),
    conflictSettles: [...state.conflictSettles.values()].map((record) => serializeRecord(record)),
    aliases: [...state.aliases.values()].map((record) => serializeRecord(record)),
    purgeMarkers: [...state.purgeMarkers.values()].map((record) => serializeRecord(record)),
    purgeRedactions: [...state.purgeRedactions.values()].map((record) => serializeRecord(record)),
    purgeAcks: [...state.purgeAcks.values()].map((record) => serializeRecord(record)),
    idempotency: [...state.idempotency.values()].map((record) => serializeRecord(record)),
  }
}

function parseOperation(value: unknown): Operation {
  return OperationSchema.parse(value)
}

function parseStamp(value: unknown): Stamp {
  if (
    !isRecord(value) ||
    typeof value["hlc"] !== "string" ||
    typeof value["node"] !== "string" ||
    typeof value["seq"] !== "number"
  ) {
    throw new Error("corrupt checkpoint: invalid stamp")
  }
  return { hlc: value["hlc"], node: value["node"], seq: value["seq"] }
}

function parseStrings(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`corrupt checkpoint: invalid ${field}`)
  }
  return value as string[]
}

function parseRecordBase(record: Record<string, unknown>): {
  order: Stamp
  at: string
  by: string
} {
  if (typeof record["at"] !== "string" || typeof record["by"] !== "string") {
    throw new Error("corrupt checkpoint: invalid metadata record stamp")
  }
  return {
    order: parseStamp(record["order"]),
    at: record["at"],
    by: record["by"],
  }
}

function parseObservationRecordBase(record: Record<string, unknown>): {
  order: Stamp
  at: string
  by: string
  entityName: string
  content: string
} {
  const base = parseRecordBase(record)
  if (typeof record["entityName"] !== "string" || typeof record["content"] !== "string") {
    throw new Error("corrupt checkpoint: invalid observation metadata record")
  }
  return { ...base, entityName: record["entityName"], content: record["content"] }
}

function parseConflictSettleTarget(record: Record<string, unknown>): {
  readonly entityName?: string | undefined
  readonly content?: string | undefined
  readonly from?: string | undefined
  readonly to?: string | undefined
  readonly relationType?: string | undefined
} {
  const raw = record["target"]
  if (!isRecord(raw)) {
    throw new Error("corrupt checkpoint: invalid conflict settle")
  }
  const target: {
    entityName?: string
    content?: string
    from?: string
    to?: string
    relationType?: string
  } = {}
  for (const field of ["entityName", "content", "from", "to", "relationType"] as const) {
    const value = raw[field]
    if (value !== undefined) {
      if (typeof value !== "string") {
        throw new Error("corrupt checkpoint: invalid conflict settle")
      }
      target[field] = value
    }
  }
  return target
}

function parsePurgeTargets(value: unknown): {
  readonly opIds: readonly string[]
  readonly digests: readonly PurgeDigestTarget[]
} {
  if (!isRecord(value)) {
    throw new Error("corrupt checkpoint: invalid purge marker")
  }
  const opIds = parseStrings(value["opIds"], "purge marker opIds")
  const rawDigests = value["digests"]
  if (!Array.isArray(rawDigests)) {
    throw new Error("corrupt checkpoint: invalid purge marker digests")
  }
  const digests: PurgeDigestTarget[] = []
  for (const rawDigest of rawDigests) {
    if (!isRecord(rawDigest)) {
      throw new Error("corrupt checkpoint: invalid purge marker digests")
    }
    const kind = optionalString(rawDigest, "kind")
    const salt = optionalString(rawDigest, "salt")
    const sha256 = optionalString(rawDigest, "sha256")
    if (
      !isPurgeDigestKind(kind) ||
      salt === undefined ||
      salt === "" ||
      sha256 === undefined ||
      sha256 === ""
    ) {
      throw new Error("corrupt checkpoint: invalid purge marker digests")
    }
    digests.push({ kind, salt, sha256 })
  }
  return { opIds, digests }
}

function optionalString(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field]
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== "string") {
    throw new Error(`corrupt checkpoint: invalid ${field}`)
  }
  return value
}

function hydrateElementMap(raw: unknown, field: "entities" | "relations", state: FoldState): void {
  const map = field === "entities" ? state.entities : state.relations
  for (const pair of parsePairs(raw, field)) {
    const data = parseWinner(pair[1])
    map.set(pair[0], data)
  }
}

function parseObservationAdds(value: unknown): Map<number, Operation> {
  if (!Array.isArray(value)) {
    throw new Error("corrupt checkpoint: invalid observation adds")
  }
  const adds = new Map<number, Operation>()
  for (const entry of value) {
    if (!Array.isArray(entry) || typeof entry[0] !== "number") {
      throw new Error("corrupt checkpoint: invalid observation add")
    }
    adds.set(entry[0], parseOperation(entry[1]))
  }
  return adds
}

function hydrateObservations(raw: unknown, state: FoldState): void {
  for (const pair of parsePairs(raw, "observations")) {
    const [key, value] = pair
    if (
      !isRecord(value) ||
      typeof value["entityName"] !== "string" ||
      typeof value["content"] !== "string"
    ) {
      throw new Error("corrupt checkpoint: invalid observation group")
    }
    state.observations.set(key, {
      entityName: value["entityName"],
      content: value["content"],
      adds: parseObservationAdds(value["adds"]),
      lastDelete:
        value["lastDelete"] === undefined ? undefined : parseOperation(value["lastDelete"]),
    })
  }
}

function hydrateAnnotations(raw: unknown, state: FoldState): void {
  if (!Array.isArray(raw)) {
    throw new Error("corrupt checkpoint: missing annotations")
  }
  for (const record of raw) {
    if (!isRecord(record)) {
      throw new Error("corrupt checkpoint: invalid annotation")
    }
    const base = parseObservationRecordBase(record)
    const source = optionalString(record, "source")
    const expiresAt = optionalString(record, "expiresAt")
    const value: AnnotationRecord = {
      ...base,
      ...(source === undefined ? {} : { source }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    }
    const key = observationContentKey(base.entityName, base.content)
    state.annotations.set(key, value)
  }
}

const OBSERVATION_META_MAPS = ["confirmations", "attachments", "clears"] as const

function parseObservationMetaRecord(
  record: Record<string, unknown>,
  mapName: (typeof OBSERVATION_META_MAPS)[number],
  state: FoldState,
): void {
  const base = parseObservationRecordBase(record)
  const obsKey = observationContentKey(base.entityName, base.content)
  if (mapName === "confirmations") {
    state.confirmations.set(obsKey, base)
    return
  }
  if (mapName === "attachments") {
    const hash = optionalString(record, "hash")
    const mime = optionalString(record, "mime")
    if (hash === undefined || mime === undefined) {
      throw new Error("corrupt checkpoint: invalid attachment record")
    }
    const name = optionalString(record, "name")
    state.attachments.set(observationAttachmentKey(obsKey, hash), {
      ...base,
      hash,
      mime,
      ...(name === undefined ? {} : { name }),
    })
    return
  }
  const clearField = optionalString(record, "field")
  if (clearField !== "annotation" && clearField !== "confirmation" && clearField !== "attachment") {
    throw new Error("corrupt checkpoint: invalid clear field")
  }
  state.clears.set(observationClearKey(obsKey, clearField), { ...base, field: clearField })
}

function hydrateObservationMetaRecords(raw: Record<string, unknown>, state: FoldState): void {
  for (const mapName of OBSERVATION_META_MAPS) {
    const list = raw[mapName]
    if (!Array.isArray(list)) {
      throw new Error(`corrupt checkpoint: missing ${mapName}`)
    }
    for (const record of list) {
      if (!isRecord(record)) {
        throw new Error(`corrupt checkpoint: invalid ${mapName}`)
      }
      parseObservationMetaRecord(record, mapName, state)
    }
  }
}

function hydrateConflictSettles(raw: unknown, state: FoldState): void {
  for (const record of parseRecords(raw, "conflictSettles")) {
    const base = parseRecordBase(record)
    if (typeof record["present"] !== "boolean" || typeof record["value"] !== "string") {
      throw new Error("corrupt checkpoint: invalid conflict settle")
    }
    const target = parseConflictSettleTarget(record)
    state.conflictSettles.set(settleTargetKey(target), {
      order: base.order,
      at: base.at,
      by: base.by,
      target,
      present: record["present"],
      value: record["value"],
    })
  }
}

function hydrateAliases(raw: unknown, state: FoldState): void {
  for (const record of parseRecords(raw, "aliases")) {
    const base = parseRecordBase(record)
    const alias = optionalString(record, "alias")
    if (alias === undefined || typeof record["removed"] !== "boolean") {
      throw new Error("corrupt checkpoint: invalid alias")
    }
    const target = optionalString(record, "target")
    state.aliases.set(alias, {
      order: base.order,
      at: base.at,
      by: base.by,
      alias,
      ...(target === undefined ? {} : { target }),
      removed: record["removed"],
    })
  }
}

function hydratePurgeMarkers(raw: unknown, state: FoldState): void {
  for (const record of parseRecords(raw, "purgeMarkers")) {
    const base = parseRecordBase(record)
    const markerId = optionalString(record, "markerId")
    const createdAt = optionalString(record, "createdAt")
    if (markerId === undefined || markerId === "" || createdAt === undefined) {
      throw new Error("corrupt checkpoint: invalid purge marker")
    }
    const targets = parsePurgeTargets(record["targets"])
    state.purgeMarkers.set(markerId, {
      order: base.order,
      at: base.at,
      by: base.by,
      markerId,
      targets,
      createdAt,
    })
  }
}

function hydratePurgeRedactions(raw: unknown, state: FoldState): void {
  for (const record of parseRecords(raw, "purgeRedactions")) {
    const base = parseRecordBase(record)
    const markerId = optionalString(record, "markerId")
    const targetOpId = optionalString(record, "targetOpId")
    const kind = optionalString(record, "kind")
    const opaqueRef = optionalString(record, "opaqueRef")
    if (
      markerId === undefined ||
      targetOpId === undefined ||
      kind === undefined ||
      opaqueRef === undefined
    ) {
      throw new Error("corrupt checkpoint: invalid purge redaction")
    }
    const on = optionalString(record, "on")
    state.purgeRedactions.set(purgeRedactionKey(markerId, targetOpId), {
      order: base.order,
      at: base.at,
      by: base.by,
      markerId,
      targetOpId,
      kind,
      opaqueRef,
      ...(record["preserve"] === undefined ? {} : { preserve: record["preserve"] }),
      ...(on === undefined ? {} : { on }),
    })
  }
}

function hydratePurgeAcks(raw: unknown, state: FoldState): void {
  for (const record of parseRecords(raw, "purgeAcks")) {
    const base = parseRecordBase(record)
    const markerId = optionalString(record, "markerId")
    const ackingNode = optionalString(record, "ackingNode")
    const rawShards = record["shards"]
    if (
      markerId === undefined ||
      markerId === "" ||
      ackingNode === undefined ||
      ackingNode === "" ||
      !isRecord(rawShards)
    ) {
      throw new Error("corrupt checkpoint: invalid purge ack")
    }
    const shards = shardSequences()
    for (const [key, value] of Object.entries(rawShards)) {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        throw new Error("corrupt checkpoint: invalid purge ack shard sequence")
      }
      shards[key] = value
    }
    const blobs =
      record["blobs"] === undefined ? [] : [...parseStrings(record["blobs"], "purge ack blobs")]
    state.purgeAcks.set(purgeAckKey(markerId, ackingNode), {
      order: base.order,
      at: base.at,
      by: base.by,
      markerId,
      ackingNode,
      shards,
      blobs,
    })
  }
}

function hydrateIdempotency(raw: unknown, state: FoldState): void {
  for (const record of parseRecords(raw, "idempotency")) {
    const base = parseRecordBase(record)
    const node = optionalString(record, "node")
    const opId = optionalString(record, "opId")
    const key = optionalString(record, "key")
    const actor = optionalString(record, "actor")
    const scope = optionalString(record, "scope")
    const requestHash = optionalString(record, "requestHash")
    const txId = optionalString(record, "txId")
    if (
      node === undefined ||
      opId === undefined ||
      key === undefined ||
      actor === undefined ||
      scope === undefined ||
      requestHash === undefined ||
      txId === undefined
    ) {
      throw new Error("corrupt checkpoint: invalid idempotency record")
    }
    const view: IdempotencyRecordView = {
      order: base.order,
      at: base.at,
      by: base.by,
      node,
      opId,
      key,
      actor,
      scope,
      requestHash,
      ...(record["result"] === undefined ? {} : { result: record["result"] }),
      txId,
    }
    state.idempotency.set(idempotencyRecordKey(view), view)
  }
}

export function deserializeFold(raw: unknown): FoldState {
  if (!isRecord(raw)) {
    throw new Error("corrupt checkpoint: fold is not an object")
  }
  const state = new FoldStateClass()
  hydrateElementMap(raw["entities"], "entities", state)
  hydrateElementMap(raw["relations"], "relations", state)
  hydrateObservations(raw["observations"], state)
  hydrateAnnotations(raw["annotations"], state)
  hydrateObservationMetaRecords(raw, state)
  // Newer side maps: their records are self-describing JSON; validate the
  // common envelope fields and keep the exact logical payload.
  hydrateConflictSettles(raw["conflictSettles"], state)
  hydrateAliases(raw["aliases"], state)
  hydratePurgeMarkers(raw["purgeMarkers"], state)
  hydratePurgeRedactions(raw["purgeRedactions"], state)
  hydratePurgeAcks(raw["purgeAcks"], state)
  hydrateIdempotency(raw["idempotency"], state)
  return state
}

function parseRecords(value: unknown, field: string): readonly Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new Error(`corrupt checkpoint: missing ${field}`)
  }
  for (const entry of value) {
    if (!isRecord(entry)) {
      throw new Error(`corrupt checkpoint: invalid ${field}`)
    }
  }
  return value as Record<string, unknown>[]
}

function parsePairs(value: unknown, field: string): readonly (readonly [string, unknown])[] {
  if (!Array.isArray(value)) {
    throw new Error(`corrupt checkpoint: missing ${field}`)
  }
  const pairs: (readonly [string, unknown])[] = []
  for (const entry of value) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") {
      throw new Error(`corrupt checkpoint: invalid ${field} pair`)
    }
    pairs.push([entry[0], entry[1]])
  }
  return pairs
}

function parseWinner(value: unknown): WinnerData {
  if (!isRecord(value) || typeof value["present"] !== "boolean") {
    throw new Error("corrupt checkpoint: invalid element winner")
  }
  return { op: parseOperation(value["op"]), present: value["present"] }
}

/** Parse and validate a checkpoint payload against its schema version. */
export function parseCheckpoint(raw: unknown): CheckpointData {
  if (!isRecord(raw)) {
    throw new Error("corrupt checkpoint: not an object")
  }
  if (raw["schemaVersion"] !== CHECKPOINT_SCHEMA_VERSION) {
    throw new Error(
      `checkpoint schema version ${String(raw["schemaVersion"])} does not match ${CHECKPOINT_SCHEMA_VERSION}`,
    )
  }
  if (!Array.isArray(raw["shards"])) {
    throw new Error("corrupt checkpoint: missing shards")
  }
  const shards: ShardCheckpoint[] = []
  for (const entry of raw["shards"]) {
    if (
      !isRecord(entry) ||
      typeof entry["name"] !== "string" ||
      typeof entry["token"] !== "string" ||
      typeof entry["size"] !== "number" ||
      typeof entry["generation"] !== "number" ||
      typeof entry["maxSeq"] !== "number"
    ) {
      throw new Error("corrupt checkpoint: invalid shard entry")
    }
    shards.push({
      name: entry["name"],
      token: entry["token"],
      size: entry["size"],
      generation: entry["generation"],
      maxSeq: entry["maxSeq"],
      appliedIds: parseStrings(entry["appliedIds"], "appliedIds"),
    })
  }
  // Validate the folded payload now, so inspection never reports a corrupt fold as matching.
  deserializeFold(raw["fold"])
  return {
    schemaVersion: CHECKPOINT_SCHEMA_VERSION,
    shards,
    fold: raw["fold"] as SerializedFold,
  }
}
