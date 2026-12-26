// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { cliActor, withAuthoringContext } from "./actor.js"
import { canonicalJson, compareStrings, isRecord, sha256Hex } from "./canonical.js"
import { describe } from "./errors.js"
import type { FoldState, PurgeAckRecord, PurgeMarkerRecord } from "./graph/fold.js"
import {
  observationAttachmentKey,
  observationClearKey,
  survivingObservationSlots,
} from "./graph/fold.js"
import type { Operation, OperationDraft, Stamp } from "./graph/operations.js"
import {
  annotationDraft,
  attachmentDraft,
  compareStamps,
  confirmationDraft,
  isPurgeDigestKind,
  metadataClearDraft,
  namesIn,
  observationContentKey,
  relationKey,
  settleTargetKey,
  stampOf,
} from "./graph/operations.js"
import {
  collectPurgeState,
  type PurgeDigestTarget,
  purgeAckKey,
  purgeRedactionKey,
  visibleOperations,
} from "./graph/purge.js"
import type { KnowledgeGraph } from "./graph/types.js"
import {
  compareEntity,
  compareRelation,
  type Entity,
  EntitySchema,
  KnowledgeGraphSchema,
  RelationSchema,
} from "./graph/types.js"
import { isIsoTimestamp, parseIsoTimestamp } from "./iso.js"
import { escapeUnsafeCharacters } from "./limits.js"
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
  readonly targets: {
    readonly opIds: readonly string[]
    readonly digests: readonly PurgeDigestTarget[]
  }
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

function sortRecords<T>(records: readonly T[]): T[] {
  return [...records].sort((left, right) =>
    compareStrings(JSON.stringify(left), JSON.stringify(right)),
  )
}

function canonicalSnapshotTimestamp(value: string): string {
  const parsed = parseIsoTimestamp(value)
  return parsed === undefined ? value : new Date(parsed).toISOString()
}

function normalizeSnapshotMetadata(metadata: SnapshotMetadata): SnapshotMetadata {
  return {
    annotations: metadata.annotations.map((entry) => ({
      ...entry,
      at: canonicalSnapshotTimestamp(entry.at),
    })),
    confirmations: metadata.confirmations.map((entry) => ({
      ...entry,
      at: canonicalSnapshotTimestamp(entry.at),
    })),
    attachments: metadata.attachments.map((entry) => ({
      ...entry,
      at: canonicalSnapshotTimestamp(entry.at),
    })),
    clears: metadata.clears.map((entry) => ({
      ...entry,
      at: canonicalSnapshotTimestamp(entry.at),
    })),
    ...(metadata.aliases === undefined
      ? {}
      : {
          aliases: metadata.aliases.map((entry) => ({
            ...entry,
            at: canonicalSnapshotTimestamp(entry.at),
          })),
        }),
    ...(metadata.conflictSettles === undefined
      ? {}
      : {
          conflictSettles: metadata.conflictSettles.map((entry) => ({
            ...entry,
            at: canonicalSnapshotTimestamp(entry.at),
          })),
        }),
    ...(metadata.purgeMarkers === undefined
      ? {}
      : {
          purgeMarkers: metadata.purgeMarkers.map((entry) => ({
            ...entry,
            createdAt: canonicalSnapshotTimestamp(entry.createdAt),
            at: canonicalSnapshotTimestamp(entry.at),
          })),
        }),
    ...(metadata.purgeRedactions === undefined
      ? {}
      : {
          purgeRedactions: metadata.purgeRedactions.map((entry) => ({
            ...entry,
            ...(entry.on === undefined ? {} : { on: canonicalSnapshotTimestamp(entry.on) }),
            at: canonicalSnapshotTimestamp(entry.at),
          })),
        }),
    ...(metadata.purgeAcks === undefined
      ? {}
      : {
          purgeAcks: metadata.purgeAcks.map((entry) => ({
            ...entry,
            at: canonicalSnapshotTimestamp(entry.at),
          })),
        }),
  }
}

/** Build the snapshot metadata payload from a folded state (F15). */
export function snapshotMetadataFromState(state: FoldState): SnapshotMetadata {
  const present = new Map<string, Set<string>>()
  for (const entity of state.graph().entities) {
    present.set(entity.name, new Set(entity.observations))
  }
  // The snapshot carries no observation-delete tombstones, so metadata for an
  // absent observation — or older than its latest delete — would become visible
  // again after restore. Values hidden by a clear are omitted as well; clear
  // tombstones stay so a hidden section is not replayed as visible.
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
    return compareStamps(order, stampOf(lastDelete)) > 0
  }
  const fieldVisible = (
    entityName: string,
    content: string,
    field: SnapshotClear["field"],
    order: Stamp,
  ): boolean => {
    if (!observationVisible(entityName, content, order)) {
      return false
    }
    const clear = state.clears.get(
      observationClearKey(observationContentKey(entityName, content), field),
    )
    return clear === undefined || compareStamps(clear.order, order) <= 0
  }
  const annotations: SnapshotAnnotation[] = [...state.annotations.values()]
    .filter((record) => fieldVisible(record.entityName, record.content, "annotation", record.order))
    .map((record) => ({
      entityName: record.entityName,
      content: record.content,
      ...(record.source === undefined ? {} : { source: record.source }),
      ...(record.expiresAt === undefined ? {} : { expiresAt: record.expiresAt }),
      at: record.at,
      by: record.by,
    }))
  const confirmations: SnapshotConfirmation[] = [...state.confirmations.values()]
    .filter((record) =>
      fieldVisible(record.entityName, record.content, "confirmation", record.order),
    )
    .map((record) => ({
      entityName: record.entityName,
      content: record.content,
      at: record.at,
      by: record.by,
    }))
  const attachments: SnapshotAttachment[] = [...state.attachments.values()]
    .filter((record) => fieldVisible(record.entityName, record.content, "attachment", record.order))
    .map((record) => ({
      entityName: record.entityName,
      content: record.content,
      hash: record.hash,
      mime: record.mime,
      ...(record.name === undefined ? {} : { name: record.name }),
      at: record.at,
      by: record.by,
    }))
  const clearIsActive = (record: {
    readonly entityName: string
    readonly content: string
    readonly field: SnapshotClear["field"]
    readonly order: Stamp
  }): boolean => {
    if (!observationVisible(record.entityName, record.content, record.order)) {
      return false
    }
    const obsKey = observationContentKey(record.entityName, record.content)
    if (record.field === "annotation") {
      const current = state.annotations.get(obsKey)
      return current === undefined || compareStamps(current.order, record.order) <= 0
    }
    if (record.field === "confirmation") {
      const current = state.confirmations.get(obsKey)
      return current === undefined || compareStamps(current.order, record.order) <= 0
    }
    for (const attachment of state.attachments.values()) {
      if (
        attachment.entityName === record.entityName &&
        attachment.content === record.content &&
        compareStamps(attachment.order, record.order) > 0
      ) {
        return false
      }
    }
    return true
  }
  const clears: SnapshotClear[] = [...state.clears.values()]
    .filter(clearIsActive)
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
  return normalizeSnapshotMetadata({
    annotations: sortRecords(annotations),
    confirmations: sortRecords(confirmations),
    attachments: sortRecords(attachments),
    clears: sortRecords(clears),
    aliases: sortRecords(aliases),
    conflictSettles: sortRecords(conflictSettles),
    purgeMarkers: sortRecords(purgeMarkers),
    purgeRedactions: sortRecords(purgeRedactions),
    purgeAcks: sortRecords(purgeAcks),
  })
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
  const metadata = normalizeSnapshotMetadata(snapshot.metadata)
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

function objectField(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${path} must be an object`)
  }
  return value
}

function metadataList(
  metadata: Record<string, unknown>,
  key: string,
): readonly Record<string, unknown>[] {
  const value = metadata[key]
  if (value === undefined) {
    return []
  }
  if (!Array.isArray(value)) {
    throw new Error(`snapshot metadata.${key} must be an array`)
  }
  return value.map((entry, index) => objectField(entry, `snapshot metadata.${key}[${index}]`))
}

function stringField(
  record: Record<string, unknown>,
  field: string,
  path = "snapshot metadata",
): string {
  const value = record[field]
  if (typeof value !== "string") {
    throw new Error(`${path} field ${field} must be a string`)
  }
  return value
}

function nonEmptyStringField(
  record: Record<string, unknown>,
  field: string,
  path = "snapshot metadata",
): string {
  const value = stringField(record, field, path)
  if (value === "") {
    throw new Error(`${path} field ${field} must be a non-empty string`)
  }
  return value
}

function optionalStringField(
  record: Record<string, unknown>,
  field: string,
  path = "snapshot metadata",
): string | undefined {
  return record[field] === undefined ? undefined : stringField(record, field, path)
}

function isoTimestampField(
  record: Record<string, unknown>,
  field: string,
  path = "snapshot metadata",
): string {
  const value = stringField(record, field, path)
  if (!isIsoTimestamp(value)) {
    throw new Error(`${path} field ${field} must be an ISO-8601 timestamp`)
  }
  return value
}

function optionalIsoTimestampField(
  record: Record<string, unknown>,
  field: string,
  path = "snapshot metadata",
): string | undefined {
  return record[field] === undefined ? undefined : isoTimestampField(record, field, path)
}

function canonicalTimestampField(
  record: Record<string, unknown>,
  field: string,
  path = "snapshot metadata",
): string {
  const value = stringField(record, field, path)
  const parsed = parseIsoTimestamp(value)
  if (parsed === undefined) {
    throw new Error(`${path} field ${field} must be an ISO-8601 timestamp`)
  }
  return new Date(parsed).toISOString()
}

function optionalCanonicalTimestampField(
  record: Record<string, unknown>,
  field: string,
  path = "snapshot metadata",
): string | undefined {
  return record[field] === undefined ? undefined : canonicalTimestampField(record, field, path)
}

function optionalBooleanField(
  record: Record<string, unknown>,
  field: string,
  path = "snapshot metadata",
): boolean | undefined {
  const value = record[field]
  if (value === undefined) {
    return undefined
  }
  if (typeof value !== "boolean") {
    throw new Error(`${path} field ${field} must be a boolean`)
  }
  return value
}

function stringArrayField(value: unknown, path: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new Error(`${path} must be an array of strings`)
  }
  return [...(value as string[])]
}

function parseLegacySnapshot(record: Record<string, unknown>): Snapshot {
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

function parseSnapshotAnnotations(metadata: Record<string, unknown>): SnapshotAnnotation[] {
  return metadataList(metadata, "annotations").map((entry) => {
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
}

function parseSnapshotConfirmations(metadata: Record<string, unknown>): SnapshotConfirmation[] {
  return metadataList(metadata, "confirmations").map((entry) => ({
    entityName: stringField(entry, "entityName"),
    content: stringField(entry, "content"),
    at: canonicalTimestampField(entry, "at"),
    by: stringField(entry, "by"),
  }))
}

function parseSnapshotAttachments(metadata: Record<string, unknown>): SnapshotAttachment[] {
  return metadataList(metadata, "attachments").map((entry) => ({
    entityName: stringField(entry, "entityName"),
    content: stringField(entry, "content"),
    hash: stringField(entry, "hash"),
    mime: stringField(entry, "mime"),
    ...(entry["name"] === undefined ? {} : { name: stringField(entry, "name") }),
    at: canonicalTimestampField(entry, "at"),
    by: stringField(entry, "by"),
  }))
}

function parseSnapshotClears(metadata: Record<string, unknown>): SnapshotClear[] {
  return metadataList(metadata, "clears").map((entry) => {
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
}

function parseSnapshotAliases(metadata: Record<string, unknown>): SnapshotAlias[] {
  return metadataList(metadata, "aliases").map((entry, index) => {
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
}

function parseConflictTarget(
  targetRecord: Record<string, unknown>,
  targetPath: string,
): SnapshotConflictSettle["target"] {
  return {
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
  }
}

function parseSnapshotConflictSettles(metadata: Record<string, unknown>): SnapshotConflictSettle[] {
  return metadataList(metadata, "conflictSettles").map((entry, index) => {
    const path = `snapshot metadata.conflictSettles[${index}]`
    const targetPath = `${path}.target`
    const targetRecord = objectField(entry["target"], targetPath)
    const present = entry["present"]
    if (typeof present !== "boolean") {
      throw new Error(`${path} field present must be a boolean`)
    }
    return {
      target: parseConflictTarget(targetRecord, targetPath),
      present,
      value: stringField(entry, "value", path),
      at: canonicalTimestampField(entry, "at", path),
      by: stringField(entry, "by", path),
    }
  })
}

function parsePurgeDigestTargets(
  digestsRaw: readonly unknown[],
  path: string,
): PurgeDigestTarget[] {
  return digestsRaw.map((digestRaw, digestIndex) => {
    const digestPath = `${path}.targets.digests[${digestIndex}]`
    const digest = objectField(digestRaw, digestPath)
    const kind = stringField(digest, "kind", digestPath)
    if (!isPurgeDigestKind(kind)) {
      throw new Error(`${digestPath} has unknown kind ${JSON.stringify(kind)}`)
    }
    return {
      kind,
      salt: nonEmptyStringField(digest, "salt", digestPath),
      sha256: nonEmptyStringField(digest, "sha256", digestPath),
    }
  })
}

function parseSnapshotPurgeMarkers(metadata: Record<string, unknown>): SnapshotPurgeMarker[] {
  return metadataList(metadata, "purgeMarkers").map((entry, index) => {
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
    const digests = parsePurgeDigestTargets(digestsRaw, path)
    return {
      markerId: nonEmptyStringField(entry, "markerId", path),
      targets: { opIds: [...(opIdsRaw as string[])], digests },
      createdAt: canonicalTimestampField(entry, "createdAt", path),
      at: canonicalTimestampField(entry, "at", path),
      by: stringField(entry, "by", path),
    }
  })
}

function parseSnapshotPurgeRedactions(metadata: Record<string, unknown>): SnapshotPurgeRedacted[] {
  return metadataList(metadata, "purgeRedactions").map((entry, index) => {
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
}

function parseSnapshotPurgeAcks(metadata: Record<string, unknown>): SnapshotPurgeAck[] {
  return metadataList(metadata, "purgeAcks").map((entry, index) => {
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
}

function parseSnapshotMetadata(raw: unknown): SnapshotMetadata {
  if (!isRecord(raw)) {
    throw new Error("snapshot metadata must be an object")
  }
  const metadata = raw
  const annotations = parseSnapshotAnnotations(metadata)
  const confirmations = parseSnapshotConfirmations(metadata)
  const attachments = parseSnapshotAttachments(metadata)
  const clears = parseSnapshotClears(metadata)
  const aliases = parseSnapshotAliases(metadata)
  const conflictSettles = parseSnapshotConflictSettles(metadata)
  const purgeMarkers = parseSnapshotPurgeMarkers(metadata)
  const purgeRedactions = parseSnapshotPurgeRedactions(metadata)
  const purgeAcks = parseSnapshotPurgeAcks(metadata)
  return {
    annotations,
    confirmations,
    attachments,
    clears,
    aliases,
    conflictSettles,
    purgeMarkers,
    purgeRedactions,
    purgeAcks,
  }
}

function parseSnapshotBlobs(record: Record<string, unknown>): SnapshotBlob[] | undefined {
  if (record["blobs"] === undefined) {
    return undefined
  }
  if (!Array.isArray(record["blobs"])) {
    throw new Error("snapshot blobs must be an array")
  }
  return record["blobs"].map((rawBlob, index) => {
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

function parseSnapshotFormatVersion(version: unknown): number {
  if (
    typeof version !== "number" ||
    !(SUPPORTED_SNAPSHOT_VERSIONS as readonly number[]).includes(version)
  ) {
    throw new Error(
      `unsupported snapshot formatVersion ${String(version)}; this build reads ${SUPPORTED_SNAPSHOT_VERSIONS.join("-")}`,
    )
  }
  return version
}

function buildParsedSnapshot(
  record: Record<string, unknown>,
  version: number,
  graph: KnowledgeGraph,
  metadata: SnapshotMetadata,
  blobs: SnapshotBlob[] | undefined,
  blobHashes: string[] | undefined,
  foldDigest: string | undefined,
): Snapshot {
  return {
    format: SNAPSHOT_FORMAT,
    formatVersion: version,
    ...(record["exportedAt"] === undefined
      ? {}
      : { exportedAt: isoTimestampField(record, "exportedAt", "snapshot") }),
    ...(record["node"] === undefined ? {} : { node: stringField(record, "node") }),
    ...(record["scope"] === undefined ? {} : { scope: stringField(record, "scope") }),
    graph,
    metadata,
    ...(blobs === undefined ? {} : { blobs }),
    ...(blobHashes === undefined ? {} : { blobHashes }),
    ...(foldDigest === undefined ? {} : { foldDigest }),
  }
}

/** Parse a snapshot file, accepting the untagged legacy graph shape as unversioned. */
export function parseSnapshot(raw: unknown): Snapshot {
  if (!isRecord(raw)) {
    throw new Error("snapshot must be a JSON object")
  }
  const record = raw
  if (record["format"] === undefined && record["formatVersion"] === undefined) {
    return parseLegacySnapshot(record)
  }
  if (record["format"] !== SNAPSHOT_FORMAT) {
    throw new Error(
      `unknown snapshot format ${JSON.stringify(record["format"])}; expected ${SNAPSHOT_FORMAT}`,
    )
  }
  const version = parseSnapshotFormatVersion(record["formatVersion"])
  const graph = KnowledgeGraphSchema.parse(record["graph"])
  const metadata = parseSnapshotMetadata(record["metadata"])
  const blobs = parseSnapshotBlobs(record)
  const blobHashes =
    record["blobHashes"] === undefined
      ? undefined
      : stringArrayField(record["blobHashes"], "snapshot blobHashes")
  const foldDigest =
    record["foldDigest"] === undefined ? undefined : stringField(record, "foldDigest", "snapshot")
  return buildParsedSnapshot(record, version, graph, metadata, blobs, blobHashes, foldDigest)
}

/** Logical stamp comparison: `at` first, then `by`. */
export function logicalNewer(at: string, by: string, livedAt: string, liveBy: string): boolean {
  return compareStrings(at, livedAt) > 0 || (at === livedAt && compareStrings(by, liveBy) > 0)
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
  const record = state.clears.get(observationClearKey(obsKey, field))
  return record === undefined ? undefined : { at: record.at, by: record.by }
}

/** Whether a live metadata record is visible under the fold's delete/clear rules. */
function liveMetadataVisible(
  state: FoldState,
  obsKey: string,
  order: Stamp,
  field: SnapshotClear["field"],
): boolean {
  const group = state.observations.get(obsKey)
  if (group?.lastDelete !== undefined && compareStamps(order, stampOf(group.lastDelete)) <= 0) {
    return false
  }
  const clear = state.clears.get(observationClearKey(obsKey, field))
  return clear === undefined || compareStamps(clear.order, order) <= 0
}

function contentCounts(contents: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const content of contents) {
    counts.set(content, (counts.get(content) ?? 0) + 1)
  }
  return counts
}

function restoreNewEntity(
  entity: Entity,
  liveState: FoldState,
  drafts: OperationDraft[],
  present: Set<string>,
): number {
  drafts.push({ type: "entity.create", name: entity.name, entityType: entity.entityType })
  present.add(entity.name)
  // A deleted entity can still have observation adds that survived its
  // content-level tombstone. Tombstone those before re-adding so they
  // cannot combine with the restored occurrences.
  for (const group of liveState.observations.values()) {
    if (
      group.entityName === entity.name &&
      survivingObservationSlots(liveState, group.entityName, group.content).length > 0
    ) {
      drafts.push({
        type: "observation.delete",
        entityName: entity.name,
        content: group.content,
      })
    }
  }
  let added = 0
  for (const [content, count] of contentCounts(entity.observations)) {
    for (let slot = 0; slot < count; slot += 1) {
      drafts.push({ type: "observation.add", entityName: entity.name, content, slot })
      added += 1
    }
  }
  return added
}

function restoreObservationSlots(
  entityName: string,
  content: string,
  have: number,
  wanted: number,
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  const taken = new Set(survivingObservationSlots(liveState, entityName, content))
  let nextSlot = Math.max(-1, ...taken) + 1
  let added = 0
  for (let count = have; count < wanted; count += 1) {
    while (taken.has(nextSlot)) {
      nextSlot += 1
    }
    drafts.push({ type: "observation.add", entityName, content, slot: nextSlot })
    taken.add(nextSlot)
    nextSlot += 1
    added += 1
  }
  return added
}

function restoreExistingEntity(
  entity: Entity,
  existing: Entity,
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  if (existing.entityType !== entity.entityType) {
    drafts.push({ type: "entity.create", name: entity.name, entityType: entity.entityType })
  }
  const currentCounts = contentCounts(existing.observations)
  const wantedCounts = contentCounts(entity.observations)
  let added = 0
  for (const [content, wanted] of wantedCounts) {
    const have = currentCounts.get(content) ?? 0
    added += restoreObservationSlots(entity.name, content, have, wanted, liveState, drafts)
  }
  return added
}

function restoreEntities(
  graph: KnowledgeGraph,
  currentByName: ReadonlyMap<string, Entity>,
  liveState: FoldState,
  drafts: OperationDraft[],
  present: Set<string>,
): { readonly entitiesCreated: number; readonly observationsAdded: number } {
  let entitiesCreated = 0
  let observationsAdded = 0
  for (const entity of graph.entities) {
    const existing = currentByName.get(entity.name)
    if (existing === undefined) {
      observationsAdded += restoreNewEntity(entity, liveState, drafts, present)
      entitiesCreated += 1
    } else {
      observationsAdded += restoreExistingEntity(entity, existing, liveState, drafts)
    }
  }
  return { entitiesCreated, observationsAdded }
}

function restoreRelations(
  graph: KnowledgeGraph,
  current: KnowledgeGraph,
  present: ReadonlySet<string>,
  drafts: OperationDraft[],
): number {
  const currentRelations = new Set(current.relations.map(relationKey))
  let created = 0
  for (const relation of graph.relations) {
    if (!present.has(relation.from) || !present.has(relation.to)) {
      continue
    }
    const key = relationKey(relation)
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
    created += 1
  }
  return created
}

function shouldReplayMetadata(
  liveState: FoldState,
  obsKey: string,
  field: SnapshotClear["field"],
  live: { readonly at: string; readonly by: string; readonly order: Stamp } | undefined,
  at: string,
  by: string,
): boolean {
  if (
    live !== undefined &&
    liveMetadataVisible(liveState, obsKey, live.order, field) &&
    !logicalNewer(at, by, live.at, live.by)
  ) {
    return false
  }
  const clear = latestClear(liveState, obsKey, field)
  return clear === undefined || logicalNewer(at, by, clear.at, clear.by)
}

function replayAnnotations(
  entries: SnapshotMetadata["annotations"],
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  let replayed = 0
  for (const entry of entries) {
    const obsKey = observationContentKey(entry.entityName, entry.content)
    const live = liveState.annotations.get(obsKey)
    if (!shouldReplayMetadata(liveState, obsKey, "annotation", live, entry.at, entry.by)) {
      continue
    }
    drafts.push(
      annotationDraft(entry.entityName, entry.content, {
        source: entry.source,
        expiresAt: entry.expiresAt,
        at: entry.at,
        by: entry.by,
      }),
    )
    replayed += 1
  }
  return replayed
}

function replayConfirmations(
  entries: SnapshotMetadata["confirmations"],
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  let replayed = 0
  for (const entry of entries) {
    const obsKey = observationContentKey(entry.entityName, entry.content)
    const live = liveState.confirmations.get(obsKey)
    if (!shouldReplayMetadata(liveState, obsKey, "confirmation", live, entry.at, entry.by)) {
      continue
    }
    drafts.push(confirmationDraft(entry.entityName, entry.content, { at: entry.at, by: entry.by }))
    replayed += 1
  }
  return replayed
}

function replayAttachments(
  entries: SnapshotMetadata["attachments"],
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  let replayed = 0
  for (const entry of entries) {
    const obsKey = observationContentKey(entry.entityName, entry.content)
    const live = liveState.attachments.get(observationAttachmentKey(obsKey, entry.hash))
    if (!shouldReplayMetadata(liveState, obsKey, "attachment", live, entry.at, entry.by)) {
      continue
    }
    drafts.push(
      attachmentDraft(entry.entityName, entry.content, {
        hash: entry.hash,
        mime: entry.mime,
        ...(entry.name === undefined ? {} : { name: entry.name }),
        at: entry.at,
        by: entry.by,
      }),
    )
    replayed += 1
  }
  return replayed
}

function latestVisibleAttachment(
  liveState: FoldState,
  obsKey: string,
  entry: SnapshotClear,
): { at: string; by: string } | undefined {
  let liveValue: { at: string; by: string } | undefined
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
  return liveValue
}

function liveClearValue(
  liveState: FoldState,
  obsKey: string,
  entry: SnapshotClear,
): { at: string; by: string } | undefined {
  if (entry.field === "annotation") {
    const record = liveState.annotations.get(obsKey)
    if (
      record === undefined ||
      !liveMetadataVisible(liveState, obsKey, record.order, "annotation")
    ) {
      return undefined
    }
    return record
  }
  if (entry.field === "confirmation") {
    const record = liveState.confirmations.get(obsKey)
    if (
      record === undefined ||
      !liveMetadataVisible(liveState, obsKey, record.order, "confirmation")
    ) {
      return undefined
    }
    return record
  }
  return latestVisibleAttachment(liveState, obsKey, entry)
}

function replayClears(
  entries: SnapshotMetadata["clears"],
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  let replayed = 0
  for (const entry of entries) {
    const obsKey = observationContentKey(entry.entityName, entry.content)
    const liveClear = latestClear(liveState, obsKey, entry.field)
    if (liveClear !== undefined && !logicalNewer(entry.at, entry.by, liveClear.at, liveClear.by)) {
      continue
    }
    const liveValue = liveClearValue(liveState, obsKey, entry)
    if (liveValue !== undefined && !logicalNewer(entry.at, entry.by, liveValue.at, liveValue.by)) {
      continue
    }
    drafts.push(
      metadataClearDraft(entry.entityName, entry.content, entry.field, {
        at: entry.at,
        by: entry.by,
      }),
    )
    replayed += 1
  }
  return replayed
}

function replayConflictSettles(
  entries: NonNullable<SnapshotMetadata["conflictSettles"]>,
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  let replayed = 0
  for (const entry of entries) {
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
    replayed += 1
  }
  return replayed
}

function replayAliases(
  entries: NonNullable<SnapshotMetadata["aliases"]>,
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  let replayed = 0
  for (const entry of entries) {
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
    replayed += 1
  }
  return replayed
}

function replayPurgeMarkers(
  entries: NonNullable<SnapshotMetadata["purgeMarkers"]>,
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  let replayed = 0
  for (const entry of entries) {
    if (liveState.purgeMarkers.has(entry.markerId)) {
      continue
    }
    drafts.push({
      type: "purge.marker",
      markerId: entry.markerId,
      targets: {
        opIds: [...entry.targets.opIds],
        digests: [...entry.targets.digests],
      },
      createdAt: entry.createdAt,
      at: entry.at,
      by: entry.by,
    })
    replayed += 1
  }
  return replayed
}

function replayPurgeRedactions(
  entries: NonNullable<SnapshotMetadata["purgeRedactions"]>,
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  let replayed = 0
  for (const entry of entries) {
    const key = purgeRedactionKey(entry.markerId, entry.targetOpId)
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
    replayed += 1
  }
  return replayed
}

function purgeAckNeedsUpdate(entry: SnapshotPurgeAck, live: PurgeAckRecord | undefined): boolean {
  if (live === undefined) {
    return true
  }
  if (Object.entries(entry.shards).some(([shard, seq]) => seq > (live.shards[shard] ?? -1))) {
    return true
  }
  if ((entry.blobs ?? []).some((blob) => !live.blobs.includes(blob))) {
    return true
  }
  return logicalNewer(entry.at, entry.by, live.at, live.by)
}

function replayPurgeAcks(
  entries: NonNullable<SnapshotMetadata["purgeAcks"]>,
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  let replayed = 0
  for (const entry of entries) {
    const key = purgeAckKey(entry.markerId, entry.ackingNode)
    const live = liveState.purgeAcks.get(key)
    if (!purgeAckNeedsUpdate(entry, live)) {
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
    replayed += 1
  }
  return replayed
}

function replayMetadata(
  metadata: SnapshotMetadata,
  liveState: FoldState,
  drafts: OperationDraft[],
): number {
  let replayed = 0
  replayed += replayAnnotations(metadata.annotations, liveState, drafts)
  replayed += replayConfirmations(metadata.confirmations, liveState, drafts)
  replayed += replayAttachments(metadata.attachments, liveState, drafts)
  replayed += replayClears(metadata.clears, liveState, drafts)
  replayed += replayConflictSettles(metadata.conflictSettles ?? [], liveState, drafts)
  replayed += replayAliases(metadata.aliases ?? [], liveState, drafts)
  replayed += replayPurgeMarkers(metadata.purgeMarkers ?? [], liveState, drafts)
  replayed += replayPurgeRedactions(metadata.purgeRedactions ?? [], liveState, drafts)
  replayed += replayPurgeAcks(metadata.purgeAcks ?? [], liveState, drafts)
  return replayed
}

function sortRestoreMetadataDrafts(metadataDrafts: OperationDraft[]): void {
  metadataDrafts.sort((left, right) => {
    const leftOrder = restoreMetadataOrder(left)
    const rightOrder = restoreMetadataOrder(right)
    return (
      compareStrings(leftOrder.at, rightOrder.at) ||
      compareStrings(leftOrder.by, rightOrder.by) ||
      leftOrder.clearRank - rightOrder.clearRank
    )
  })
}

/** Plan the per-element restore drafts (F8) and replay metadata monotonically. */
export function planRestoreDrafts(
  current: KnowledgeGraph,
  liveState: FoldState,
  snapshot: Snapshot,
): { readonly drafts: OperationDraft[]; readonly report: RestoreReport } {
  const drafts: OperationDraft[] = []
  const currentByName = new Map(current.entities.map((entity) => [entity.name, entity]))
  const present = new Set(current.entities.map((entity) => entity.name))
  const { entitiesCreated, observationsAdded } = restoreEntities(
    snapshot.graph,
    currentByName,
    liveState,
    drafts,
    present,
  )
  const relationsCreated = restoreRelations(snapshot.graph, current, present, drafts)
  const metadataStart = drafts.length
  const metadataReplayed = replayMetadata(snapshot.metadata, liveState, drafts)
  const metadataDrafts = drafts.splice(metadataStart)
  sortRestoreMetadataDrafts(metadataDrafts)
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
  return escapeUnsafeCharacters(text, true)
}

/** Escape invisible/format characters in JSON text without changing parsed values. */
export function escapeJsonForExport(text: string): string {
  return escapeUnsafeCharacters(text)
}

function markdownOperationLine(op: Operation, indent: string): string {
  return (
    `${indent}${visibleText(op.ts)} ${visibleText(op.node)} ${visibleText(op.type)} ` +
    `${visibleText(markdownOpDetail(op))}` +
    (op.actor === undefined ? "" : ` actor=${visibleText(JSON.stringify(op.actor))}`) +
    (op.session === undefined ? "" : ` session=${visibleText(op.session)}`)
  )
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

function snapshotPurgeMarkers(
  snapshot: Snapshot,
  purge: ReturnType<typeof collectPurgeState>,
): Map<string, PurgeMarkerRecord> {
  const markers = new Map(purge.markers)
  for (const marker of snapshot.metadata.purgeMarkers ?? []) {
    if (!markers.has(marker.markerId)) {
      markers.set(marker.markerId, {
        order: { hlc: "", node: "", seq: 0 },
        at: marker.at,
        by: marker.by,
        markerId: marker.markerId,
        targets: marker.targets,
        createdAt: marker.createdAt,
      })
    }
  }
  return markers
}

function snapshotPurgeAcks(
  snapshot: Snapshot,
  purge: ReturnType<typeof collectPurgeState>,
): Map<string, PurgeAckRecord> {
  const acks = new Map(purge.acks)
  for (const ack of snapshot.metadata.purgeAcks ?? []) {
    const key = purgeAckKey(ack.markerId, ack.ackingNode)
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
  return acks
}

function appendMarkdownHeader(snapshot: Snapshot, lines: string[]): void {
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
}

function appendEntityAnnotations(
  annotations: SnapshotMetadata["annotations"],
  entityName: string,
  lines: string[],
): void {
  for (const annotation of annotations) {
    if (annotation.entityName !== entityName) {
      continue
    }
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

function appendEntityConfirmations(
  confirmations: SnapshotMetadata["confirmations"],
  entityName: string,
  lines: string[],
): void {
  for (const confirmation of confirmations) {
    if (confirmation.entityName !== entityName) {
      continue
    }
    lines.push(
      `  - confirmed "${visibleText(confirmation.content)}" (at ${visibleText(confirmation.at)}, by ${visibleText(confirmation.by)})`,
    )
  }
}

function appendEntityAttachments(
  attachments: SnapshotMetadata["attachments"],
  entityName: string,
  lines: string[],
): void {
  for (const attachment of attachments) {
    if (attachment.entityName !== entityName) {
      continue
    }
    lines.push(
      `  - attachment "${visibleText(attachment.content)}": ${visibleText(attachment.name ?? attachment.hash)} (${visibleText(attachment.mime)})`,
    )
  }
}

function appendEntityHistory(
  entityName: string,
  options: { readonly operations?: readonly Operation[] },
  operations: readonly Operation[],
  lines: string[],
): void {
  if (options.operations === undefined) {
    return
  }
  const timeline = operations
    .filter((op) => namesIn(op).includes(entityName))
    .sort(compareHistoryOperation)
  for (const op of timeline) {
    lines.push(`  - history ${markdownOperationLine(op, "")}`)
  }
}

function appendMarkdownEntities(
  snapshot: Snapshot,
  options: { readonly operations?: readonly Operation[] },
  operations: readonly Operation[],
  lines: string[],
): void {
  lines.push("## Entities")
  lines.push("")
  for (const entity of snapshot.graph.entities) {
    lines.push(`### ${visibleText(entity.name)}`)
    lines.push("")
    lines.push(`- type: ${visibleText(entity.entityType)}`)
    for (const content of entity.observations) {
      lines.push(`- observation: ${visibleText(content)}`)
    }
    appendEntityAnnotations(snapshot.metadata.annotations, entity.name, lines)
    appendEntityConfirmations(snapshot.metadata.confirmations, entity.name, lines)
    appendEntityAttachments(snapshot.metadata.attachments, entity.name, lines)
    appendEntityHistory(entity.name, options, operations, lines)
    lines.push("")
  }
}

function appendMarkdownRelations(snapshot: Snapshot, lines: string[]): void {
  lines.push("## Relations")
  lines.push("")
  for (const relation of snapshot.graph.relations) {
    lines.push(
      `- ${visibleText(relation.from)} -[${visibleText(relation.relationType)}]-> ${visibleText(relation.to)}`,
    )
  }
  lines.push("")
}

function appendMarkdownAliases(snapshot: Snapshot, lines: string[]): void {
  const aliases = snapshot.metadata.aliases ?? []
  if (aliases.length === 0) {
    return
  }
  lines.push("## Aliases")
  lines.push("")
  for (const alias of aliases) {
    lines.push(
      `- ${visibleText(alias.alias)} -> ${alias.removed === true ? "(removed)" : visibleText(alias.target ?? "")} (at ${visibleText(alias.at)}, by ${visibleText(alias.by)})`,
    )
  }
  lines.push("")
}

function hasPurgeMetadata(metadata: SnapshotMetadata): boolean {
  return (
    (metadata.purgeMarkers ?? []).length > 0 ||
    (metadata.purgeRedactions ?? []).length > 0 ||
    (metadata.purgeAcks ?? []).length > 0
  )
}

function appendMarkdownPurges(snapshot: Snapshot, lines: string[]): void {
  if (!hasPurgeMetadata(snapshot.metadata)) {
    return
  }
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

function appendMarkdownHistory(
  options: { readonly operations?: readonly Operation[]; readonly compacted?: boolean },
  operations: readonly Operation[],
  lines: string[],
): void {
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
      lines.push(`- ${markdownOperationLine(op, "")}`)
    }
  }
  lines.push("")
}

export function renderSnapshotMarkdown(
  snapshot: Snapshot,
  options: { readonly operations?: readonly Operation[]; readonly compacted?: boolean } = {},
): string {
  const rawOperations = options.operations ?? []
  const purgeFromOps = collectPurgeState(rawOperations)
  const markers = snapshotPurgeMarkers(snapshot, purgeFromOps)
  const acks = snapshotPurgeAcks(snapshot, purgeFromOps)
  const operations = visibleOperations(rawOperations, { markers, acks }).visible
  const lines: string[] = []
  appendMarkdownHeader(snapshot, lines)
  appendMarkdownEntities(snapshot, options, operations, lines)
  appendMarkdownRelations(snapshot, lines)
  appendMarkdownAliases(snapshot, lines)
  appendMarkdownPurges(snapshot, lines)
  appendMarkdownHistory(options, operations, lines)
  return `${lines.join("\n")}`
}

/** The result of restoring a snapshot into a temporary empty store to verify it. */
export interface SnapshotVerification {
  readonly ok: boolean
  readonly verified: boolean
  readonly digest: string
  readonly reason?: string
}

function verifySnapshotDigest(
  snapshot: Snapshot,
  digest: string,
): SnapshotVerification | undefined {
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
  return undefined
}

function verifySnapshotBlobs(snapshot: Snapshot, digest: string): SnapshotVerification | undefined {
  if (snapshot.blobs === undefined) {
    return undefined
  }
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
  return undefined
}

async function verifySnapshotRestore(
  snapshot: Snapshot,
  digest: string,
): Promise<SnapshotVerification> {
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

/** Verify a JSON snapshot by restoring it into a temporary empty store and comparing digests. */
export async function verifySnapshotObject(snapshot: Snapshot): Promise<SnapshotVerification> {
  const digest = snapshotFoldDigest(snapshot)
  const digestFailure = verifySnapshotDigest(snapshot, digest)
  if (digestFailure !== undefined) {
    return digestFailure
  }
  const blobFailure = verifySnapshotBlobs(snapshot, digest)
  if (blobFailure !== undefined) {
    return blobFailure
  }
  return verifySnapshotRestore(snapshot, digest)
}

export { EntitySchema, RelationSchema }
