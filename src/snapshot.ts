// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { cliActor, withAuthoringContext } from "./actor.js"
import { canonicalJson, compareStrings, sha256Hex } from "./canonical.js"
import { describe } from "./errors.js"
import type { FoldState, Stamp } from "./graph/fold.js"
import { settleTargetKey } from "./graph/fold.js"
import type { Operation, OperationDraft } from "./graph/operations.js"
import { compareOperations, hlcOf, observationContentKey } from "./graph/operations.js"
import { collectPurgeState, visibleOperations } from "./graph/purge.js"
import type { Entity, KnowledgeGraph, Relation } from "./graph/types.js"
import { EntitySchema, KnowledgeGraphSchema, RelationSchema } from "./graph/types.js"
import { isIsoTimestamp, parseIsoTimestamp } from "./iso.js"
import { copyShardSequences, mergeShardSequences, shardSequences } from "./shard-map.js"

export const SNAPSHOT_FORMAT = "noonien-snapshot"
export const SNAPSHOT_FORMAT_VERSION = 1
export const SUPPORTED_SNAPSHOT_VERSIONS = [1] as const

export interface SnapshotAnnotation {
  readonly entityName: string
  readonly content: string
  readonly source?: string
  readonly expiresAt?: string
  readonly at: string
  readonly by: string
}

export interface SnapshotConfirmation {
  readonly entityName: string
  readonly content: string
  readonly at: string
  readonly by: string
}

export interface SnapshotAttachment {
  readonly entityName: string
  readonly content: string
  readonly hash: string
  readonly mime: string
  readonly name?: string
  readonly at: string
  readonly by: string
}

export interface SnapshotClear {
  readonly entityName: string
  readonly content: string
  readonly field: "annotation" | "confirmation" | "attachment"
  readonly at: string
  readonly by: string
}

export interface SnapshotAlias {
  readonly alias: string
  readonly target?: string
  readonly removed?: boolean
  readonly at: string
  readonly by: string
}

export interface SnapshotConflictSettle {
  readonly target: unknown
  readonly present: boolean
  readonly value: string
  readonly at: string
  readonly by: string
}

export interface SnapshotPurgeMarker {
  readonly markerId: string
  readonly targets: unknown
  readonly createdAt: string
  readonly at: string
  readonly by: string
}

export interface SnapshotPurgeRedacted {
  readonly markerId: string
  readonly targetOpId: string
  readonly kind: string
  readonly opaqueRef: string
  readonly preserve?: unknown
  readonly on?: string
  readonly at: string
  readonly by: string
}

export interface SnapshotPurgeAck {
  readonly markerId: string
  readonly ackingNode: string
  readonly shards: Record<string, number>
  readonly blobs?: readonly string[]
  readonly at: string
  readonly by: string
}

export interface SnapshotMetadata {
  readonly annotations: readonly SnapshotAnnotation[]
  readonly confirmations: readonly SnapshotConfirmation[]
  readonly attachments: readonly SnapshotAttachment[]
  readonly clears: readonly SnapshotClear[]
  readonly aliases?: readonly SnapshotAlias[]
  readonly conflictSettles?: readonly SnapshotConflictSettle[]
  readonly purgeMarkers?: readonly SnapshotPurgeMarker[]
  readonly purgeRedactions?: readonly SnapshotPurgeRedacted[]
  readonly purgeAcks?: readonly SnapshotPurgeAck[]
}

export interface SnapshotBlob {
  readonly hash: string
  readonly mime: string
  readonly name?: string
  readonly data: string
}

/** The versioned JSON snapshot (F15/F31). */
export interface Snapshot {
  readonly format: string
  readonly formatVersion: number
  readonly exportedAt?: string
  readonly node?: string
  readonly scope?: string
  readonly graph: KnowledgeGraph
  readonly metadata: SnapshotMetadata
  readonly blobs?: readonly SnapshotBlob[]
  readonly blobHashes?: readonly string[]
  readonly foldDigest?: string
}

function compareEntity(a: Entity, b: Entity): number {
  return compareStrings(a.name, b.name)
}

function compareRelation(a: Relation, b: Relation): number {
  return (
    compareStrings(a.from, b.from) ||
    compareStrings(a.to, b.to) ||
    compareStrings(a.relationType, b.relationType)
  )
}

function sortRecords<T>(records: readonly T[]): T[] {
  return [...records].sort((left, right) =>
    compareStrings(JSON.stringify(left), JSON.stringify(right)),
  )
}

/** Build the snapshot metadata payload from a folded state (F15). */
export function snapshotMetadataFromState(state: FoldState): SnapshotMetadata {
  const present = new Map<string, Set<string>>()
  for (const entity of state.graph().entities) {
    present.set(entity.name, new Set(entity.observations))
  }
  // The snapshot carries no observation-delete tombstones, so metadata for an
  // absent observation — or older than its latest delete — would become visible
  // again after restore. Clear tombstones are exported, so values hidden only by
  // a clear stay and are replayed in logical order.
  const observationVisible = (entityName: string, content: string, order: Stamp): boolean => {
    if (present.get(entityName)?.has(content) !== true) {
      return false
    }
    const lastDelete = state.observations.get(
      observationContentKey(entityName, content),
    )?.lastDelete
    if (lastDelete === undefined) {
      return true
    }
    return (
      compareOrders(order, {
        hlc: hlcOf(lastDelete),
        node: lastDelete.node,
        seq: lastDelete.seq,
      }) > 0
    )
  }
  const annotations: SnapshotAnnotation[] = [...state.annotations.values()]
    .filter((record) => observationVisible(record.entityName, record.content, record.order))
    .map((record) => ({
      entityName: record.entityName,
      content: record.content,
      ...(record.source === undefined ? {} : { source: record.source }),
      ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
      at: record.at,
      by: record.by,
    }))
  const confirmations: SnapshotConfirmation[] = [...state.confirmations.values()]
    .filter((record) => observationVisible(record.entityName, record.content, record.order))
    .map((record) => ({
      entityName: record.entityName,
      content: record.content,
      at: record.at,
      by: record.by,
    }))
  const attachments: SnapshotAttachment[] = [...state.attachments.values()]
    .filter((record) => observationVisible(record.entityName, record.content, record.order))
    .map((record) => ({
      entityName: record.entityName,
      content: record.content,
      hash: record.hash,
      mime: record.mime,
      ...(record.name === undefined ? {} : { name: record.name }),
      at: record.at,
      by: record.by,
    }))
  const clears: SnapshotClear[] = [...state.clears.values()]
    .filter((record) => observationVisible(record.entityName, record.content, record.order))
    .map((record) => ({
      entityName: record.entityName,
      content: record.content,
      field: record.field,
      at: record.at,
      by: record.by,
    }))
  const aliases: SnapshotAlias[] = [...state.aliases.values()].map((record) => ({
    alias: record.alias,
    ...(record.target === undefined ? {} : { target: record.target }),
    removed: record.removed,
    at: record.at,
    by: record.by,
  }))
  const conflictSettles: SnapshotConflictSettle[] = [...state.conflictSettles.values()].map(
    (record) => ({
      target: record.target,
      present: record.present,
      value: record.value,
      at: record.at,
      by: record.by,
    }),
  )
  const purgeMarkers: SnapshotPurgeMarker[] = [...state.purgeMarkers.values()].map((record) => ({
    markerId: record.markerId,
    targets: record.targets,
    createdAt: record.createdAt,
    at: record.at,
    by: record.by,
  }))
  const purgeRedactions: SnapshotPurgeRedacted[] = [...state.purgeRedactions.values()].map(
    (record) => ({
      markerId: record.markerId,
      targetOpId: record.targetOpId,
      kind: record.kind,
      opaqueRef: record.opaqueRef,
      ...(record.preserve === undefined ? {} : { preserve: record.preserve }),
      ...(record.on === undefined ? {} : { on: record.on }),
      at: record.at,
      by: record.by,
    }),
  )
  const purgeAcks: SnapshotPurgeAck[] = [...state.purgeAcks.values()].map((record) => ({
    markerId: record.markerId,
    ackingNode: record.ackingNode,
    shards: copyShardSequences(record.shards),
    blobs: [...record.blobs],
    at: record.at,
    by: record.by,
  }))
  return {
    annotations: sortRecords(annotations),
    confirmations: sortRecords(confirmations),
    attachments: sortRecords(attachments),
    clears: sortRecords(clears),
    aliases: sortRecords(aliases),
    conflictSettles: sortRecords(conflictSettles),
    purgeMarkers: sortRecords(purgeMarkers),
    purgeRedactions: sortRecords(purgeRedactions),
    purgeAcks: sortRecords(purgeAcks),
  }
}

function canonicalGraph(graph: KnowledgeGraph): KnowledgeGraph {
  return {
    entities: [...graph.entities].sort(compareEntity).map((entity) => ({
      name: entity.name,
      entityType: entity.entityType,
      observations: [...entity.observations],
    })),
    relations: [...graph.relations].sort(compareRelation).map((relation) => ({ ...relation })),
  }
}

/**
 * The normalized logical fold digest (F31): the canonical folded graph plus
 * every replicated metadata side map with logical stamps; excludes replay
 * envelope identity/time/node and ephemeral leases.
 */
export function snapshotFoldDigest(snapshot: Snapshot): string {
  const metadata = snapshot.metadata
  const canonical = {
    graph: canonicalGraph(snapshot.graph),
    metadata: {
      annotations: sortRecords(metadata.annotations),
      confirmations: sortRecords(metadata.confirmations),
      attachments: sortRecords(metadata.attachments),
      clears: sortRecords(metadata.clears),
      aliases: sortRecords(metadata.aliases ?? []),
      conflictSettles: sortRecords(metadata.conflictSettles ?? []),
      purgeMarkers: sortRecords(metadata.purgeMarkers ?? []),
      purgeRedactions: sortRecords(metadata.purgeRedactions ?? []),
      purgeAcks: sortRecords(metadata.purgeAcks ?? []),
    },
    blobHashes: [...(snapshot.blobHashes ?? snapshot.blobs?.map((blob) => blob.hash) ?? [])].sort(
      compareStrings,
    ),
  }
  return sha256Hex(canonicalJson(canonical))
}

/** Build a signed-by-digest snapshot from the folded graph and state. */
export function buildSnapshot(
  graph: KnowledgeGraph,
  state: FoldState,
  options: {
    readonly node?: string
    readonly scope?: string
    readonly exportedAt?: string
    readonly blobs?: readonly SnapshotBlob[]
    readonly blobHashes?: readonly string[]
  } = {},
): Snapshot {
  const unsiged: Snapshot = {
    format: SNAPSHOT_FORMAT,
    formatVersion: SNAPSHOT_FORMAT_VERSION,
    ...(options.exportedAt === undefined ? {} : { exportedAt: options.exportedAt }),
    ...(options.node === undefined ? {} : { node: options.node }),
    ...(options.scope === undefined ? {} : { scope: options.scope }),
    graph: canonicalGraph(graph),
    metadata: snapshotMetadataFromState(state),
    ...(options.blobs === undefined ? {} : { blobs: options.blobs }),
    ...(options.blobHashes === undefined ? {} : { blobHashes: options.blobHashes }),
  }
  return { ...unsiged, foldDigest: snapshotFoldDigest(unsiged) }
}

/** Parse a snapshot file, accepting the untagged legacy graph shape as unversioned. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: snapshot parsing validates graph, metadata, blobs and legacy shapes
export function parseSnapshot(raw: unknown): Snapshot {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("snapshot must be a JSON object")
  }
  const record = raw as Record<string, unknown>
  if (record["format"] === undefined && record["formatVersion"] === undefined) {
    const legacy = KnowledgeGraphSchema.parse(record)
    return {
      format: "unversioned",
      formatVersion: 0,
      graph: canonicalGraph(legacy),
      metadata: {
        annotations: [],
        confirmations: [],
        attachments: [],
        clears: [],
        aliases: [],
        conflictSettles: [],
        purgeMarkers: [],
        purgeRedactions: [],
        purgeAcks: [],
      },
    }
  }
  if (record["format"] !== SNAPSHOT_FORMAT) {
    throw new Error(
      `unknown snapshot format ${JSON.stringify(record["format"])}; expected ${SNAPSHOT_FORMAT}`,
    )
  }
  const version = record["formatVersion"]
  if (
    typeof version !== "number" ||
    !(SUPPORTED_SNAPSHOT_VERSIONS as readonly number[]).includes(version)
  ) {
    throw new Error(
      `unsupported snapshot formatVersion ${String(version)}; this build reads ${SUPPORTED_SNAPSHOT_VERSIONS.join("-")}`,
    )
  }
  const graph = KnowledgeGraphSchema.parse(record["graph"])
  const metadataRaw = record["metadata"]
  if (typeof metadataRaw !== "object" || metadataRaw === null || Array.isArray(metadataRaw)) {
    throw new Error("snapshot metadata must be an object")
  }
  const metadata = metadataRaw as Record<string, unknown>
  const objectField = (value: unknown, path: string): Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new Error(`${path} must be an object`)
    }
    return value as Record<string, unknown>
  }
  const list = (key: string): readonly Record<string, unknown>[] => {
    const value = metadata[key]
    if (value === undefined) {
      return []
    }
    if (!Array.isArray(value)) {
      throw new Error(`snapshot metadata.${key} must be an array`)
    }
    return value.map((entry, index) => objectField(entry, `snapshot metadata.${key}[${index}]`))
  }
  const stringField = (
    record: Record<string, unknown>,
    field: string,
    path = "snapshot metadata",
  ): string => {
    const value = record[field]
    if (typeof value !== "string") {
      throw new Error(`${path} field ${field} must be a string`)
    }
    return value
  }
  const nonEmptyStringField = (
    record: Record<string, unknown>,
    field: string,
    path = "snapshot metadata",
  ): string => {
    const value = stringField(record, field, path)
    if (value === "") {
      throw new Error(`${path} field ${field} must be a non-empty string`)
    }
    return value
  }
  const optionalStringField = (
    record: Record<string, unknown>,
    field: string,
    path = "snapshot metadata",
  ): string | undefined => {
    return record[field] === undefined ? undefined : stringField(record, field, path)
  }
  const isoTimestampField = (
    record: Record<string, unknown>,
    field: string,
    path = "snapshot metadata",
  ): string => {
    const value = stringField(record, field, path)
    if (!isIsoTimestamp(value)) {
      throw new Error(`${path} field ${field} must be an ISO-8601 timestamp`)
    }
    return value
  }
  const optionalIsoTimestampField = (
    record: Record<string, unknown>,
    field: string,
    path = "snapshot metadata",
  ): string | undefined => {
    return record[field] === undefined ? undefined : isoTimestampField(record, field, path)
  }
  const canonicalTimestampField = (
    record: Record<string, unknown>,
    field: string,
    path = "snapshot metadata",
  ): string => {
    const value = stringField(record, field, path)
    const parsed = parseIsoTimestamp(value)
    if (parsed === undefined) {
      throw new Error(`${path} field ${field} must be an ISO-8601 timestamp`)
    }
    return new Date(parsed).toISOString()
  }
  const optionalCanonicalTimestampField = (
    record: Record<string, unknown>,
    field: string,
    path = "snapshot metadata",
  ): string | undefined => {
    return record[field] === undefined ? undefined : canonicalTimestampField(record, field, path)
  }
  const optionalBooleanField = (
    record: Record<string, unknown>,
    field: string,
    path = "snapshot metadata",
  ): boolean | undefined => {
    const value = record[field]
    if (value === undefined) {
      return undefined
    }
    if (typeof value !== "boolean") {
      throw new Error(`${path} field ${field} must be a boolean`)
    }
    return value
  }
  const stringArrayField = (value: unknown, path: string): string[] => {
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      throw new Error(`${path} must be an array of strings`)
    }
    return [...(value as string[])]
  }
  const annotations: SnapshotAnnotation[] = list("annotations").map((entry) => {
    const expiresAt = optionalIsoTimestampField(entry, "expiresAt")
    return {
      entityName: stringField(entry, "entityName"),
      content: stringField(entry, "content"),
      ...(entry["source"] === undefined ? {} : { source: stringField(entry, "source") }),
      ...(expiresAt === undefined ? {} : { expiresAt }),
      at: canonicalTimestampField(entry, "at"),
      by: stringField(entry, "by"),
    }
  })
  const confirmations: SnapshotConfirmation[] = list("confirmations").map((entry) => ({
    entityName: stringField(entry, "entityName"),
    content: stringField(entry, "content"),
    at: canonicalTimestampField(entry, "at"),
    by: stringField(entry, "by"),
  }))
  const attachments: SnapshotAttachment[] = list("attachments").map((entry) => ({
    entityName: stringField(entry, "entityName"),
    content: stringField(entry, "content"),
    hash: stringField(entry, "hash"),
    mime: stringField(entry, "mime"),
    ...(entry["name"] === undefined ? {} : { name: stringField(entry, "name") }),
    at: canonicalTimestampField(entry, "at"),
    by: stringField(entry, "by"),
  }))
  const clears: SnapshotClear[] = list("clears").map((entry) => {
    const field = stringField(entry, "field")
    if (field !== "annotation" && field !== "confirmation" && field !== "attachment") {
      throw new Error(`snapshot metadata.clears has unknown field ${JSON.stringify(field)}`)
    }
    return {
      entityName: stringField(entry, "entityName"),
      content: stringField(entry, "content"),
      field,
      at: canonicalTimestampField(entry, "at"),
      by: stringField(entry, "by"),
    }
  })
  const aliases: SnapshotAlias[] = list("aliases").map((entry, index) => {
    const path = `snapshot metadata.aliases[${index}]`
    const target = optionalStringField(entry, "target", path)
    const removed = optionalBooleanField(entry, "removed", path)
    return {
      alias: stringField(entry, "alias", path),
      ...(target === undefined ? {} : { target }),
      ...(removed === undefined ? {} : { removed }),
      at: canonicalTimestampField(entry, "at", path),
      by: stringField(entry, "by", path),
    }
  })
  const conflictSettles: SnapshotConflictSettle[] = list("conflictSettles").map((entry, index) => {
    const path = `snapshot metadata.conflictSettles[${index}]`
    const targetPath = `${path}.target`
    const targetRecord = objectField(entry["target"], targetPath)
    const present = entry["present"]
    if (typeof present !== "boolean") {
      throw new Error(`${path} field present must be a boolean`)
    }
    return {
      target: {
        ...(targetRecord["entityName"] === undefined
          ? {}
          : { entityName: stringField(targetRecord, "entityName", targetPath) }),
        ...(targetRecord["content"] === undefined
          ? {}
          : { content: stringField(targetRecord, "content", targetPath) }),
        ...(targetRecord["from"] === undefined
          ? {}
          : { from: stringField(targetRecord, "from", targetPath) }),
        ...(targetRecord["to"] === undefined
          ? {}
          : { to: stringField(targetRecord, "to", targetPath) }),
        ...(targetRecord["relationType"] === undefined
          ? {}
          : { relationType: stringField(targetRecord, "relationType", targetPath) }),
      },
      present,
      value: stringField(entry, "value", path),
      at: canonicalTimestampField(entry, "at", path),
      by: stringField(entry, "by", path),
    }
  })
  const purgeMarkers: SnapshotPurgeMarker[] = list("purgeMarkers").map((entry, index) => {
    const path = `snapshot metadata.purgeMarkers[${index}]`
    const targetsRecord = objectField(entry["targets"], `${path}.targets`)
    const opIdsRaw = targetsRecord["opIds"]
    if (!Array.isArray(opIdsRaw) || opIdsRaw.some((opId) => typeof opId !== "string")) {
      throw new Error(`${path}.targets.opIds must be an array of strings`)
    }
    const digestsRaw = targetsRecord["digests"]
    if (!Array.isArray(digestsRaw)) {
      throw new Error(`${path}.targets.digests must be an array`)
    }
    const digests = digestsRaw.map((digestRaw, digestIndex) => {
      const digestPath = `${path}.targets.digests[${digestIndex}]`
      const digest = objectField(digestRaw, digestPath)
      const kind = stringField(digest, "kind", digestPath)
      if (
        kind !== "entityName" &&
        kind !== "observation" &&
        kind !== "content" &&
        kind !== "key" &&
        kind !== "relationKey"
      ) {
        throw new Error(`${digestPath} has unknown kind ${JSON.stringify(kind)}`)
      }
      return {
        kind,
        salt: nonEmptyStringField(digest, "salt", digestPath),
        sha256: nonEmptyStringField(digest, "sha256", digestPath),
      }
    })
    return {
      markerId: nonEmptyStringField(entry, "markerId", path),
      targets: { opIds: [...(opIdsRaw as string[])], digests },
      createdAt: canonicalTimestampField(entry, "createdAt", path),
      at: canonicalTimestampField(entry, "at", path),
      by: stringField(entry, "by", path),
    }
  })
  const purgeRedactions: SnapshotPurgeRedacted[] = list("purgeRedactions").map((entry, index) => {
    const path = `snapshot metadata.purgeRedactions[${index}]`
    const on = optionalCanonicalTimestampField(entry, "on", path)
    return {
      markerId: nonEmptyStringField(entry, "markerId", path),
      targetOpId: nonEmptyStringField(entry, "targetOpId", path),
      kind: nonEmptyStringField(entry, "kind", path),
      opaqueRef: nonEmptyStringField(entry, "opaqueRef", path),
      ...(entry["preserve"] === undefined ? {} : { preserve: entry["preserve"] }),
      ...(on === undefined ? {} : { on }),
      at: canonicalTimestampField(entry, "at", path),
      by: stringField(entry, "by", path),
    }
  })
  const purgeAcks: SnapshotPurgeAck[] = list("purgeAcks").map((entry, index) => {
    const path = `snapshot metadata.purgeAcks[${index}]`
    const shardsRecord = objectField(entry["shards"], `${path}.shards`)
    const shards = shardSequences()
    for (const [shard, sequence] of Object.entries(shardsRecord)) {
      if (typeof sequence !== "number" || !Number.isInteger(sequence)) {
        throw new Error(`${path}.shards field ${shard} must be an integer`)
      }
      shards[shard] = sequence
    }
    return {
      markerId: nonEmptyStringField(entry, "markerId", path),
      ackingNode: nonEmptyStringField(entry, "ackingNode", path),
      shards,
      ...(entry["blobs"] === undefined
        ? {}
        : { blobs: stringArrayField(entry["blobs"], `${path}.blobs`) }),
      at: canonicalTimestampField(entry, "at", path),
      by: stringField(entry, "by", path),
    }
  })
  let blobs: SnapshotBlob[] | undefined
  if (record["blobs"] !== undefined) {
    if (!Array.isArray(record["blobs"])) {
      throw new Error("snapshot blobs must be an array")
    }
    blobs = record["blobs"].map((rawBlob, index) => {
      const path = `snapshot blobs[${index}]`
      const blob = objectField(rawBlob, path)
      return {
        hash: stringField(blob, "hash", path),
        mime: stringField(blob, "mime", path),
        ...(blob["name"] === undefined ? {} : { name: stringField(blob, "name", path) }),
        data: stringField(blob, "data", path),
      }
    })
  }
  const blobHashes =
    record["blobHashes"] === undefined
      ? undefined
      : stringArrayField(record["blobHashes"], "snapshot blobHashes")
  const foldDigest =
    record["foldDigest"] === undefined ? undefined : stringField(record, "foldDigest", "snapshot")
  return {
    format: SNAPSHOT_FORMAT,
    formatVersion: version,
    ...(record["exportedAt"] === undefined
      ? {}
      : { exportedAt: isoTimestampField(record, "exportedAt", "snapshot") }),
    ...(record["node"] === undefined ? {} : { node: stringField(record, "node") }),
    ...(record["scope"] === undefined ? {} : { scope: stringField(record, "scope") }),
    graph,
    metadata: {
      annotations,
      confirmations,
      attachments,
      clears,
      aliases,
      conflictSettles,
      purgeMarkers,
      purgeRedactions,
      purgeAcks,
    },
    ...(blobs === undefined ? {} : { blobs }),
    ...(blobHashes === undefined ? {} : { blobHashes }),
    ...(foldDigest === undefined ? {} : { foldDigest }),
  }
}

/** Logical stamp comparison: `at` first, then `by`. */
export function logicalNewer(at: string, by: string, livedAt: string, liveBy: string): boolean {
  if (at !== livedAt) {
    return at > livedAt
  }
  return by > liveBy
}

/**
 * Replay order for metadata records restored from a snapshot. The fold decides
 * visibility between a value and a clear by envelope order, while a snapshot
 * carries only the logical `at`/`by` stamps, so the drafts must be appended in
 * logical order. A clear before a value at the same stamp preserves a value
 * re-emitted in the same batch (as revert does).
 */
function restoreMetadataOrder(draft: OperationDraft): {
  readonly at: string
  readonly by: string
  readonly clearRank: number
} {
  const stamp = draft as { readonly at?: string | undefined; readonly by?: string | undefined }
  return {
    at: stamp.at ?? "",
    by: stamp.by ?? "",
    clearRank: draft.type === "observation.metadata.clear" ? 0 : 1,
  }
}

function latestClear(
  state: FoldState,
  obsKey: string,
  field: SnapshotClear["field"],
): { at: string; by: string } | undefined {
  const record = state.clears.get(`${obsKey}\u0000${field}`)
  return record === undefined ? undefined : { at: record.at, by: record.by }
}

function compareOrders(left: Stamp, right: Stamp): number {
  if (left.hlc !== right.hlc) {
    return left.hlc < right.hlc ? -1 : 1
  }
  if (left.node !== right.node) {
    return left.node < right.node ? -1 : 1
  }
  return left.seq - right.seq
}

/** Whether a live metadata record is visible under the fold's delete/clear rules. */
function liveMetadataVisible(
  state: FoldState,
  obsKey: string,
  order: Stamp,
  field: SnapshotClear["field"],
): boolean {
  const group = state.observations.get(obsKey)
  if (group?.lastDelete !== undefined) {
    const deleteOrder: Stamp = {
      hlc: hlcOf(group.lastDelete),
      node: group.lastDelete.node,
      seq: group.lastDelete.seq,
    }
    if (compareOrders(order, deleteOrder) <= 0) {
      return false
    }
  }
  const clear = state.clears.get(`${obsKey}\u0000${field}`)
  return clear === undefined || compareOrders(clear.order, order) <= 0
}

/** The slots of one observation content whose adds survive the latest content delete. */
function survivingObservationSlots(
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

/** Plan the per-element restore drafts (F8) and replay metadata monotonically. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: restore planning merges graph, metadata, aliases and purge records
export function planRestoreDrafts(
  current: KnowledgeGraph,
  liveState: FoldState,
  snapshot: Snapshot,
): { readonly drafts: OperationDraft[]; readonly report: RestoreReport } {
  const drafts: OperationDraft[] = []
  const currentByName = new Map(current.entities.map((entity) => [entity.name, entity]))
  let entitiesCreated = 0
  let observationsAdded = 0
  let relationsCreated = 0
  const present = new Set(current.entities.map((entity) => entity.name))
  for (const entity of snapshot.graph.entities) {
    const existing = currentByName.get(entity.name)
    if (existing === undefined) {
      drafts.push({ type: "entity.create", name: entity.name, entityType: entity.entityType })
      present.add(entity.name)
      entitiesCreated += 1
      const slots = new Map<string, number>()
      for (const content of entity.observations) {
        const slot = slots.get(content) ?? 0
        slots.set(content, slot + 1)
        drafts.push({ type: "observation.add", entityName: entity.name, content, slot })
        observationsAdded += 1
      }
      continue
    }
    const currentCounts = new Map<string, number>()
    for (const content of existing.observations) {
      currentCounts.set(content, (currentCounts.get(content) ?? 0) + 1)
    }
    const wantedCounts = new Map<string, number>()
    for (const content of entity.observations) {
      wantedCounts.set(content, (wantedCounts.get(content) ?? 0) + 1)
    }
    for (const [content, wanted] of wantedCounts) {
      const have = currentCounts.get(content) ?? 0
      const taken = new Set(survivingObservationSlots(liveState, entity.name, content))
      let nextSlot = Math.max(-1, ...taken) + 1
      for (let count = have; count < wanted; count += 1) {
        while (taken.has(nextSlot)) {
          nextSlot += 1
        }
        drafts.push({ type: "observation.add", entityName: entity.name, content, slot: nextSlot })
        taken.add(nextSlot)
        nextSlot += 1
        observationsAdded += 1
      }
    }
  }
  const currentRelations = new Set(
    current.relations.map((relation) =>
      JSON.stringify([relation.from, relation.to, relation.relationType]),
    ),
  )
  for (const relation of snapshot.graph.relations) {
    if (!present.has(relation.from) || !present.has(relation.to)) {
      continue
    }
    const key = JSON.stringify([relation.from, relation.to, relation.relationType])
    if (currentRelations.has(key)) {
      continue
    }
    currentRelations.add(key)
    drafts.push({
      type: "relation.add",
      from: relation.from,
      to: relation.to,
      relationType: relation.relationType,
    })
    relationsCreated += 1
  }

  let metadataReplayed = 0
  const metadataStart = drafts.length
  const metadata = snapshot.metadata
  for (const entry of metadata.annotations) {
    const obsKey = observationContentKey(entry.entityName, entry.content)
    const live = liveState.annotations.get(obsKey)
    if (
      live !== undefined &&
      liveMetadataVisible(liveState, obsKey, live.order, "annotation") &&
      !logicalNewer(entry.at, entry.by, live.at, live.by)
    ) {
      continue
    }
    const clear = latestClear(liveState, obsKey, "annotation")
    if (clear !== undefined && !logicalNewer(entry.at, entry.by, clear.at, clear.by)) {
      continue
    }
    drafts.push({
      type: "observation.annotate",
      entityName: entry.entityName,
      content: entry.content,
      ...(entry.source === undefined ? {} : { source: entry.source }),
      ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
      at: entry.at,
      by: entry.by,
    })
    metadataReplayed += 1
  }
  for (const entry of metadata.confirmations) {
    const obsKey = observationContentKey(entry.entityName, entry.content)
    const live = liveState.confirmations.get(obsKey)
    if (
      live !== undefined &&
      liveMetadataVisible(liveState, obsKey, live.order, "confirmation") &&
      !logicalNewer(entry.at, entry.by, live.at, live.by)
    ) {
      continue
    }
    const clear = latestClear(liveState, obsKey, "confirmation")
    if (clear !== undefined && !logicalNewer(entry.at, entry.by, clear.at, clear.by)) {
      continue
    }
    drafts.push({
      type: "observation.confirm",
      entityName: entry.entityName,
      content: entry.content,
      at: entry.at,
      by: entry.by,
    })
    metadataReplayed += 1
  }
  for (const entry of metadata.attachments) {
    const obsKey = observationContentKey(entry.entityName, entry.content)
    const live = liveState.attachments.get(`${obsKey}\u0000${entry.hash}`)
    if (
      live !== undefined &&
      liveMetadataVisible(liveState, obsKey, live.order, "attachment") &&
      !logicalNewer(entry.at, entry.by, live.at, live.by)
    ) {
      continue
    }
    const clear = latestClear(liveState, obsKey, "attachment")
    if (clear !== undefined && !logicalNewer(entry.at, entry.by, clear.at, clear.by)) {
      continue
    }
    drafts.push({
      type: "observation.attachment",
      entityName: entry.entityName,
      content: entry.content,
      hash: entry.hash,
      mime: entry.mime,
      ...(entry.name === undefined ? {} : { name: entry.name }),
      at: entry.at,
      by: entry.by,
    })
    metadataReplayed += 1
  }
  for (const entry of metadata.clears) {
    const obsKey = observationContentKey(entry.entityName, entry.content)
    const liveClear = latestClear(liveState, obsKey, entry.field)
    if (liveClear !== undefined && !logicalNewer(entry.at, entry.by, liveClear.at, liveClear.by)) {
      continue
    }
    let liveValue: { at: string; by: string } | undefined
    if (entry.field === "annotation") {
      const record = liveState.annotations.get(obsKey)
      liveValue =
        record !== undefined && liveMetadataVisible(liveState, obsKey, record.order, "annotation")
          ? record
          : undefined
    } else if (entry.field === "confirmation") {
      const record = liveState.confirmations.get(obsKey)
      liveValue =
        record !== undefined && liveMetadataVisible(liveState, obsKey, record.order, "confirmation")
          ? record
          : undefined
    } else {
      for (const record of liveState.attachments.values()) {
        if (
          record.entityName === entry.entityName &&
          record.content === entry.content &&
          liveMetadataVisible(liveState, obsKey, record.order, "attachment")
        ) {
          if (
            liveValue === undefined ||
            logicalNewer(record.at, record.by, liveValue.at, liveValue.by)
          ) {
            liveValue = record
          }
        }
      }
    }
    if (liveValue !== undefined && !logicalNewer(entry.at, entry.by, liveValue.at, liveValue.by)) {
      continue
    }
    drafts.push({
      type: "observation.metadata.clear",
      entityName: entry.entityName,
      content: entry.content,
      fields: [entry.field],
      at: entry.at,
      by: entry.by,
    })
    metadataReplayed += 1
  }
  // F12 conflict settles, F28 aliases, F18 purge.
  for (const entry of metadata.conflictSettles ?? []) {
    const target = entry.target as {
      entityName?: string
      content?: string
      from?: string
      to?: string
      relationType?: string
    }
    const key = settleTargetKey(target)
    const live = liveState.conflictSettles.get(key)
    if (live !== undefined && !logicalNewer(entry.at, entry.by, live.at, live.by)) {
      continue
    }
    drafts.push({
      type: "conflict.settle",
      target,
      present: entry.present,
      value: entry.value,
      at: entry.at,
      by: entry.by,
    })
    metadataReplayed += 1
  }
  for (const entry of metadata.aliases ?? []) {
    const live = liveState.aliases.get(entry.alias)
    if (live !== undefined && !logicalNewer(entry.at, entry.by, live.at, live.by)) {
      continue
    }
    if (entry.removed === true || entry.target === undefined) {
      drafts.push({ type: "entity.alias.remove", alias: entry.alias, at: entry.at, by: entry.by })
    } else {
      drafts.push({
        type: "entity.alias",
        alias: entry.alias,
        target: entry.target,
        at: entry.at,
        by: entry.by,
      })
    }
    metadataReplayed += 1
  }
  for (const entry of metadata.purgeMarkers ?? []) {
    if (liveState.purgeMarkers.has(entry.markerId)) {
      continue
    }
    drafts.push({
      type: "purge.marker",
      markerId: entry.markerId,
      targets: entry.targets as {
        opIds: string[]
        digests: {
          kind: "entityName" | "observation" | "content" | "key" | "relationKey"
          salt: string
          sha256: string
        }[]
      },
      createdAt: entry.createdAt,
      at: entry.at,
      by: entry.by,
    })
    metadataReplayed += 1
  }
  for (const entry of metadata.purgeRedactions ?? []) {
    const key = `${entry.markerId}\u0000${entry.targetOpId}`
    if (liveState.purgeRedactions.has(key)) {
      continue
    }
    drafts.push({
      type: "purge.redacted",
      markerId: entry.markerId,
      targetOpId: entry.targetOpId,
      kind: entry.kind,
      opaqueRef: entry.opaqueRef,
      ...(entry.preserve === undefined ? {} : { preserve: entry.preserve }),
      ...(entry.on === undefined ? {} : { on: entry.on }),
      at: entry.at,
      by: entry.by,
    })
    metadataReplayed += 1
  }
  for (const entry of metadata.purgeAcks ?? []) {
    const key = `${entry.markerId}\u0000${entry.ackingNode}`
    const live = liveState.purgeAcks.get(key)
    const needsUpdate =
      live === undefined ||
      Object.entries(entry.shards).some(([shard, seq]) => seq > (live.shards[shard] ?? -1)) ||
      (entry.blobs ?? []).some((blob) => !live.blobs.includes(blob)) ||
      logicalNewer(entry.at, entry.by, live.at, live.by)
    if (!needsUpdate) {
      continue
    }
    drafts.push({
      type: "purge.ack",
      markerId: entry.markerId,
      ackingNode: entry.ackingNode,
      shards: copyShardSequences(entry.shards),
      ...(entry.blobs === undefined ? {} : { blobs: [...entry.blobs] }),
      at: entry.at,
      by: entry.by,
    })
    metadataReplayed += 1
  }
  const metadataDrafts = drafts.splice(metadataStart)
  metadataDrafts.sort((left, right) => {
    const leftOrder = restoreMetadataOrder(left)
    const rightOrder = restoreMetadataOrder(right)
    return (
      (leftOrder.at < rightOrder.at ? -1 : leftOrder.at > rightOrder.at ? 1 : 0) ||
      (leftOrder.by < rightOrder.by ? -1 : leftOrder.by > rightOrder.by ? 1 : 0) ||
      leftOrder.clearRank - rightOrder.clearRank
    )
  })
  drafts.push(...metadataDrafts)
  return {
    drafts,
    report: {
      entitiesCreated,
      observationsAdded,
      relationsCreated,
      metadataReplayed,
    },
  }
}

/** What `restore` changed. */
export interface RestoreReport {
  readonly entitiesCreated: number
  readonly observationsAdded: number
  readonly relationsCreated: number
  readonly metadataReplayed: number
  readonly missingBlobs?: readonly string[]
  readonly skipped?: readonly string[]
}

/** Render a snapshot as deterministic, readable Markdown (F15). */
function compareHistoryOperation(left: Operation, right: Operation): number {
  return (
    compareStrings(left.ts, right.ts) ||
    compareStrings(left.node, right.node) ||
    left.seq - right.seq
  )
}

/** Escape control and invisible characters so Markdown export shows them visibly. */
function visibleText(text: string): string {
  let result = ""
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (
      code < 0x20 ||
      code === 0x7f ||
      code === 0x061c ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      result += `\\u${code.toString(16).padStart(4, "0")}`
    } else {
      result += character
    }
  }
  return result
}

/** Escape invisible/format characters in JSON text without changing parsed values. */
export function escapeJsonForExport(text: string): string {
  let result = ""
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if (
      code === 0x7f ||
      code === 0x061c ||
      (code >= 0x200b && code <= 0x200f) ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0xfeff
    ) {
      result += `\\u${code.toString(16).padStart(4, "0")}`
    } else {
      result += character
    }
  }
  return result
}

function markdownEntitiesOf(op: Operation): string[] {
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
      return [op.alias, op.target]
    case "entity.alias.remove":
      return [op.alias]
    case "conflict.settle":
      return [op.target.entityName, op.target.from, op.target.to].filter(
        (name): name is string => name !== undefined,
      )
    default:
      return []
  }
}

function markdownOpDetail(op: Operation): string {
  switch (op.type) {
    case "entity.create":
      return `${JSON.stringify(op.name)} (${op.entityType})`
    case "entity.delete":
      return JSON.stringify(op.name)
    case "observation.add":
    case "observation.delete":
      return `${op.entityName}: ${op.content}`
    case "observation.annotate":
      return `${op.entityName}: ${op.content} source=${op.source ?? "-"} expires=${op.expiresAt ?? "-"}`
    case "observation.confirm":
      return `${op.entityName}: ${op.content}`
    case "observation.metadata.clear":
      return `${op.entityName}: ${op.content} fields=${op.fields.join(",")}`
    case "observation.attachment":
      return `${op.entityName}: ${op.content} blob=${op.hash} (${op.mime})`
    case "relation.add":
    case "relation.delete":
      return `${op.from} -[${op.relationType}]-> ${op.to}`
    case "entity.alias":
      return `${op.alias} -> ${op.target}`
    case "entity.alias.remove":
      return `${op.alias}`
    case "conflict.settle":
      return `${JSON.stringify(op.target)} present=${op.present} value=${JSON.stringify(op.value)}`
    case "purge.marker":
      return `marker ${op.markerId} (${op.targets.opIds.length} ids, ${op.targets.digests.length} digests)`
    case "purge.redacted":
      return `redacted ${op.opaqueRef} for ${op.targetOpId} (${op.kind})`
    case "purge.ack":
      return `${op.markerId} by ${op.ackingNode}`
    case "shard.compact":
      return `generation ${op.generation}`
    default:
      return ""
  }
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Markdown rendering formats graph, metadata and operation history sections
export function renderSnapshotMarkdown(
  snapshot: Snapshot,
  options: { readonly operations?: readonly Operation[]; readonly compacted?: boolean } = {},
): string {
  const rawOperations = options.operations ?? []
  const purgeFromOps = collectPurgeState(rawOperations)
  const markers = new Map(purgeFromOps.markers)
  for (const marker of snapshot.metadata.purgeMarkers ?? []) {
    if (!markers.has(marker.markerId)) {
      markers.set(marker.markerId, {
        order: { hlc: "", node: "", seq: 0 },
        at: marker.at,
        by: marker.by,
        markerId: marker.markerId,
        targets: marker.targets as {
          opIds: string[]
          digests: {
            kind: "entityName" | "observation" | "content" | "key" | "relationKey"
            salt: string
            sha256: string
          }[]
        },
        createdAt: marker.createdAt,
      })
    }
  }
  const acks = new Map(purgeFromOps.acks)
  for (const ack of snapshot.metadata.purgeAcks ?? []) {
    const key = `${ack.markerId}\u0000${ack.ackingNode}`
    const existing = acks.get(key)
    acks.set(key, {
      order: existing?.order ?? { hlc: "", node: "", seq: 0 },
      at: ack.at,
      by: ack.by,
      markerId: ack.markerId,
      ackingNode: ack.ackingNode,
      shards: mergeShardSequences(existing?.shards ?? {}, ack.shards),
      blobs: [...new Set([...(existing?.blobs ?? []), ...(ack.blobs ?? [])])].sort(),
    })
  }
  const operations = visibleOperations(rawOperations, { markers, acks }).visible
  const lines: string[] = []
  lines.push(`# Knowledge graph snapshot`)
  lines.push("")
  lines.push(`- format: ${snapshot.format} v${snapshot.formatVersion}`)
  if (snapshot.exportedAt !== undefined) {
    lines.push(`- exported: ${snapshot.exportedAt}`)
  }
  if (snapshot.foldDigest !== undefined) {
    lines.push(`- fold digest: ${snapshot.foldDigest}`)
  }
  lines.push("")
  lines.push("## Entities")
  lines.push("")
  for (const entity of snapshot.graph.entities) {
    lines.push(`### ${visibleText(entity.name)}`)
    lines.push("")
    lines.push(`- type: ${visibleText(entity.entityType)}`)
    for (const content of entity.observations) {
      lines.push(`- observation: ${visibleText(content)}`)
    }
    for (const annotation of snapshot.metadata.annotations) {
      if (annotation.entityName === entity.name) {
        const parts: string[] = []
        if (annotation.source !== undefined) {
          parts.push(`source ${visibleText(annotation.source)}`)
        }
        if (annotation.expiresAt !== undefined) {
          parts.push(`expires ${visibleText(annotation.expiresAt)}`)
        }
        lines.push(
          `  - metadata "${visibleText(annotation.content)}": ${parts.join(", ")} (at ${visibleText(annotation.at)}, by ${visibleText(annotation.by)})`,
        )
      }
    }
    for (const confirmation of snapshot.metadata.confirmations) {
      if (confirmation.entityName === entity.name) {
        lines.push(
          `  - confirmed "${visibleText(confirmation.content)}" (at ${visibleText(confirmation.at)}, by ${visibleText(confirmation.by)})`,
        )
      }
    }
    for (const attachment of snapshot.metadata.attachments) {
      if (attachment.entityName === entity.name) {
        lines.push(
          `  - attachment "${visibleText(attachment.content)}": ${visibleText(attachment.name ?? attachment.hash)} (${visibleText(attachment.mime)})`,
        )
      }
    }
    if (options.operations !== undefined) {
      const timeline = operations
        .filter((op) => markdownEntitiesOf(op).includes(entity.name))
        .sort(compareHistoryOperation)
      for (const op of timeline) {
        lines.push(
          `  - history ${visibleText(op.ts)} ${visibleText(op.node)} ${visibleText(op.type)} ${visibleText(markdownOpDetail(op))}` +
            (op.actor === undefined ? "" : ` actor=${visibleText(JSON.stringify(op.actor))}`) +
            (op.session === undefined ? "" : ` session=${visibleText(op.session)}`),
        )
      }
    }
    lines.push("")
  }
  lines.push("## Relations")
  lines.push("")
  for (const relation of snapshot.graph.relations) {
    lines.push(
      `- ${visibleText(relation.from)} -[${visibleText(relation.relationType)}]-> ${visibleText(relation.to)}`,
    )
  }
  lines.push("")
  if ((snapshot.metadata.aliases ?? []).length > 0) {
    lines.push("## Aliases")
    lines.push("")
    for (const alias of snapshot.metadata.aliases ?? []) {
      lines.push(
        `- ${visibleText(alias.alias)} -> ${alias.removed === true ? "(removed)" : visibleText(alias.target ?? "")} (at ${visibleText(alias.at)}, by ${visibleText(alias.by)})`,
      )
    }
    lines.push("")
  }
  if (
    (snapshot.metadata.purgeMarkers ?? []).length > 0 ||
    (snapshot.metadata.purgeRedactions ?? []).length > 0 ||
    (snapshot.metadata.purgeAcks ?? []).length > 0
  ) {
    lines.push("## Purges")
    lines.push("")
    for (const marker of snapshot.metadata.purgeMarkers ?? []) {
      lines.push(
        `- marker ${visibleText(marker.markerId)} (${visibleText(JSON.stringify(marker.targets))}) (at ${visibleText(marker.at)}, by ${visibleText(marker.by)})`,
      )
    }
    for (const redaction of snapshot.metadata.purgeRedactions ?? []) {
      lines.push(
        `- redaction ${visibleText(redaction.opaqueRef)} for ${visibleText(redaction.targetOpId)} (${visibleText(redaction.kind)}) (at ${visibleText(redaction.at)}, by ${visibleText(redaction.by)})`,
      )
    }
    for (const ack of snapshot.metadata.purgeAcks ?? []) {
      lines.push(
        `- ack ${visibleText(ack.markerId)} by ${visibleText(ack.ackingNode)} (at ${visibleText(ack.at)}, by ${visibleText(ack.by)})`,
      )
    }
    lines.push("")
  }
  lines.push("## History")
  lines.push("")
  if (options.compacted === true) {
    lines.push(
      "_Compacted shard generations are present: operations pruned by compaction are no longer in the retained history._",
    )
    lines.push("")
  }
  if (options.operations !== undefined) {
    const ops = [...operations].sort(compareHistoryOperation)
    for (const op of ops) {
      lines.push(
        `- ${visibleText(op.ts)} ${visibleText(op.node)} ${visibleText(op.type)} ${visibleText(markdownOpDetail(op))}` +
          (op.actor === undefined ? "" : ` actor=${visibleText(JSON.stringify(op.actor))}`) +
          (op.session === undefined ? "" : ` session=${visibleText(op.session)}`),
      )
    }
  }
  lines.push("")
  return `${lines.join("\n")}`
}

/** Validate a snapshot's declared digest against its normalized content. */
export function verifySnapshotDigest(snapshot: Snapshot): {
  readonly ok: boolean
  readonly digest: string
} {
  const digest = snapshotFoldDigest(snapshot)
  return { ok: snapshot.foldDigest === undefined || snapshot.foldDigest === digest, digest }
}

/** The result of restoring a snapshot into a temporary empty store to verify it. */
export interface SnapshotVerification {
  readonly ok: boolean
  readonly verified: boolean
  readonly digest: string
  readonly reason?: string
}

/** Verify a JSON snapshot by restoring it into a temporary empty store and comparing digests. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: verification checks digest, blobs, version and legacy shapes
export async function verifySnapshotObject(snapshot: Snapshot): Promise<SnapshotVerification> {
  const digest = snapshotFoldDigest(snapshot)
  if (snapshot.foldDigest === undefined) {
    return {
      ok: true,
      verified: false,
      digest,
      reason: "snapshot has no foldDigest (legacy unverified)",
    }
  }
  if (snapshot.foldDigest !== digest) {
    return {
      ok: false,
      verified: false,
      digest,
      reason: "snapshot foldDigest does not match its content",
    }
  }
  if (snapshot.blobs !== undefined) {
    const bundled = new Set<string>()
    for (const blob of snapshot.blobs) {
      const actual = sha256Hex(Buffer.from(blob.data, "base64"))
      if (actual !== blob.hash) {
        return { ok: false, verified: false, digest, reason: `blob ${blob.hash} hash mismatch` }
      }
      bundled.add(blob.hash)
    }
    for (const hash of snapshot.blobHashes ?? []) {
      if (!bundled.has(hash)) {
        return {
          ok: false,
          verified: false,
          digest,
          reason: `blob ${hash} is missing from the bundled snapshot blobs`,
        }
      }
    }
  }
  const [{ MemoryGraph }, { ShardLog }, { MemoryBackend }] = await Promise.all([
    import("./graph/graph.js"),
    import("./store/log.js"),
    import("./sync/memory.js"),
  ])
  const temporary = new MemoryGraph(new ShardLog(new MemoryBackend(), "verify"))
  try {
    await withAuthoringContext({ actor: cliActor() }, () => temporary.restoreSnapshot(snapshot))
    const restored = await temporary.snapshot({
      ...(snapshot.blobs === undefined ? {} : { blobs: snapshot.blobs }),
      ...(snapshot.blobHashes === undefined ? {} : { blobHashes: snapshot.blobHashes }),
    })
    const restoredDigest = snapshotFoldDigest(restored)
    if (restoredDigest !== digest) {
      return {
        ok: false,
        verified: false,
        digest: restoredDigest,
        reason: "restored fold digest differs from the snapshot",
      }
    }
    return { ok: true, verified: true, digest }
  } catch (error) {
    return {
      ok: false,
      verified: false,
      digest,
      reason: describe(error),
    }
  }
}

export { EntitySchema, RelationSchema }
