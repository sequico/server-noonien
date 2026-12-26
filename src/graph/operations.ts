// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { z } from "zod"
import { compareStrings } from "../canonical.js"
import { shardSequences } from "../shard-map.js"
import { COUNTER_DIGITS, decodeHlc, isHlc, legacyHlc, PHYSICAL_DIGITS } from "./hlc.js"

/**
 * A canonical UTC ISO-8601 timestamp with millisecond precision — exactly what
 * `Date.prototype.toISOString` produces, e.g. `2026-01-01T00:00:00.000Z`. The
 * fold orders operations by the *lexicographic* order of `ts`, so every node
 * must emit this one format; any other spelling (a missing millisecond part, a
 * numeric offset, ...) would no longer match chronology.
 */
function canonicalTimestamp() {
  return z.string().refine(
    (value) => {
      const parsed = new Date(value)
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value
    },
    {
      message: "must be a canonical UTC ISO-8601 timestamp, e.g. 2026-01-01T00:00:00.000Z",
    },
  )
}

/**
 * The operation envelope revision, stamped into every authored operation and
 * asserted by the schema, so the two can never drift.
 */
export const OPERATION_VERSION = 1

/**
 * The envelope every operation in the append-only log carries.
 *
 * `hlc`/`node`/`seq` form the last-writer-wins total order used by the fold:
 * a greater HLC wins, ties are broken by `node`, then `seq`. `hlc` is omitted by
 * operations written before it existed; {@link hlcOf} falls back to the physical
 * millisecond of `ts`, counter 0, so old and new operations interleave
 * correctly. `ts` stays the canonical wall-clock time of writing, and `id` is
 * the operation identity used to deduplicate a shard that was read twice.
 */
export const OperationActorSchema = z.object({
  kind: z.enum(["http", "stdio", "cli"]),
  subject: z.string().optional(),
  client: z
    .object({
      name: z.string(),
      version: z.string(),
    })
    .optional(),
  transport: z.string().optional(),
  advisory: z.boolean().optional(),
})

const ShardSequencesSchema = z.unknown().transform((value, ctx) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    ctx.addIssue({ code: "custom", message: "must be an object of integer shard sequences" })
    return shardSequences()
  }
  const entries: [string, number][] = []
  for (const [shard, sequence] of Object.entries(value as Record<string, unknown>)) {
    if (typeof sequence !== "number" || !Number.isInteger(sequence)) {
      ctx.addIssue({
        code: "custom",
        message: `shard sequence for ${JSON.stringify(shard)} must be an integer`,
      })
      return shardSequences()
    }
    entries.push([shard, sequence])
  }
  return shardSequences(entries)
})

/**
 * Transaction membership of one operation inside one closed append batch. Additive:
 * a v1 codec ignores and strips it and applies the operations as ordinary CRDT
 * operations; v2 peers apply a tagged batch all-or-nothing once every index of
 * `count` is present.
 */
export const TransactionSchema = z.object({
  id: z.string().min(1),
  index: z.number().int().min(0),
  count: z.number().int().min(1),
})

/** Replicated idempotency record carried additively by the operations of one write. */
export const IdempotencyRecordSchema = z.object({
  key: z.string().min(1),
  actor: z.string().min(1),
  scope: z.string().min(1),
  requestHash: z.string().min(1),
  result: z.unknown().optional(),
  txId: z.string().min(1),
  createdAt: canonicalTimestamp().optional(),
})

export type TransactionTag = z.infer<typeof TransactionSchema>
export type IdempotencyRecord = z.infer<typeof IdempotencyRecordSchema>

const envelope = {
  v: z.literal(OPERATION_VERSION),
  id: z.string().min(1),
  ts: canonicalTimestamp(),
  hlc: z
    .string()
    .refine(isHlc, {
      message: `must be an HLC stamp: ${PHYSICAL_DIGITS}-digit physical milliseconds : ${COUNTER_DIGITS}-digit counter`,
    })
    .optional(),
  node: z.string().min(1),
  seq: z.number().int().min(0),
  /** F16 actor stamped at authoring time; v1 codecs strip it, v2 preserves it. */
  actor: OperationActorSchema.optional(),
  /** F34 operation session id; ignored by v1 codecs. */
  session: z.string().min(1).optional(),
  /** Additive transaction tag; ignored by v1 codecs. */
  tx: TransactionSchema.optional(),
  /** Additive replicated idempotency record; ignored by v1 codecs. */
  idempotency: IdempotencyRecordSchema.optional(),
}

/** The digest target kinds a purge marker may match, defined once for schema and code. */
export const PURGE_DIGEST_KINDS = [
  "entityName",
  "observation",
  "content",
  "key",
  "relationKey",
] as const

export type PurgeDigestKind = (typeof PURGE_DIGEST_KINDS)[number]

export function isPurgeDigestKind(value: unknown): value is PurgeDigestKind {
  return typeof value === "string" && (PURGE_DIGEST_KINDS as readonly string[]).includes(value)
}

/**
 * Payloads of the six graph operations, plus the `shard.compact` metadata
 * operation. Additive operations make a knowledge-graph element present;
 * `.delete` operations tombstone it; `shard.compact` is neither and is ignored
 * by the fold.
 *
 * Payload strings are intentionally unrestricted, empty included: the tool
 * contract mirrors the official server, whose input schemas put no minimum
 * length on names, contents or types. Constraining them here would reject
 * inputs the official server accepts.
 */
const payloads = {
  "entity.create": z.object({
    name: z.string(),
    entityType: z.string(),
  }),
  "entity.delete": z.object({
    name: z.string(),
  }),
  "observation.add": z.object({
    entityName: z.string(),
    content: z.string(),
    /**
     * The occurrence ordinal of this content on the entity. `create_entities`
     * preserves duplicate contents, as the official server does, by emitting one
     * `observation.add` per occurrence with a distinct slot; `add_observations`
     * writes one add per distinct content. Older operations without a slot are
     * read as occurrence 0.
     */
    slot: z.number().int().min(0).optional(),
  }),
  "observation.delete": z.object({
    entityName: z.string(),
    content: z.string(),
  }),
  "relation.add": z.object({
    from: z.string(),
    to: z.string(),
    relationType: z.string(),
  }),
  "relation.delete": z.object({
    from: z.string(),
    to: z.string(),
    relationType: z.string(),
  }),
  /**
   * A shard-owned metadata operation, written by the owner only when it compacts.
   * It is not a graph element: the fold ignores it. It carries the shard
   * `generation` (bumped on every compaction) and, through its own `seq`, the
   * durable authored high-water mark, so the sequence never regresses and a
   * compaction is never confused with a lost shard.
   */
  "shard.compact": z.object({
    generation: z.number().int().min(1),
  }),
  // F3/F33/F32 element-scoped metadata operations: not graph elements, folded
  // into side maps keyed by the element they describe.
  "observation.annotate": z.object({
    entityName: z.string(),
    content: z.string(),
    source: z.string().optional(),
    expiresAt: z.string().optional(),
    at: canonicalTimestamp().optional(),
    by: z.string().optional(),
  }),
  "observation.confirm": z.object({
    entityName: z.string(),
    content: z.string(),
    at: canonicalTimestamp().optional(),
    by: z.string().optional(),
  }),
  "observation.metadata.clear": z.object({
    entityName: z.string(),
    content: z.string(),
    fields: z.array(z.enum(["annotation", "confirmation", "attachment"])).min(1),
    at: canonicalTimestamp().optional(),
    by: z.string().optional(),
  }),
  "observation.attachment": z.object({
    entityName: z.string(),
    content: z.string(),
    hash: z.string().min(1),
    mime: z.string().min(1),
    name: z.string().optional(),
    at: canonicalTimestamp().optional(),
    by: z.string().optional(),
  }),
  // F12 conflict settle: an element-scoped metadata op that records the settled
  // value and presence; read_conflicts excludes an element whose settle is newer.
  "conflict.settle": z.object({
    target: z.object({
      entityName: z.string().optional(),
      content: z.string().optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      relationType: z.string().optional(),
    }),
    present: z.boolean(),
    value: z.string(),
    at: z.string().optional(),
    by: z.string().optional(),
  }),
  // F28 aliases: scope-scoped retired-name -> canonical-name map.
  "entity.alias": z.object({
    alias: z.string(),
    target: z.string(),
    at: canonicalTimestamp().optional(),
    by: z.string().optional(),
  }),
  "entity.alias.remove": z.object({
    alias: z.string(),
    at: canonicalTimestamp().optional(),
    by: z.string().optional(),
  }),
  // F18 verified deletion: contentless marker, redaction proof, per-peer ack.
  "purge.marker": z.object({
    markerId: z.string().min(1),
    targets: z.object({
      opIds: z.array(z.string()).max(1_000_000),
      digests: z
        .array(
          z.object({
            kind: z.enum(PURGE_DIGEST_KINDS),
            salt: z.string().min(1),
            sha256: z.string().min(1),
          }),
        )
        .max(1_000_000),
    }),
    createdAt: z.string(),
    at: z.string().optional(),
    by: z.string().optional(),
  }),
  "purge.redacted": z.object({
    markerId: z.string().min(1),
    targetOpId: z.string().min(1),
    kind: z.string().min(1),
    opaqueRef: z.string().min(1),
    preserve: z.unknown().optional(),
    on: z.string().optional(),
    at: z.string().optional(),
    by: z.string().optional(),
  }),
  "purge.ack": z.object({
    markerId: z.string().min(1),
    ackingNode: z.string().min(1),
    shards: ShardSequencesSchema,
    blobs: z.array(z.string()).optional(),
    at: z.string().optional(),
    by: z.string().optional(),
  }),
} as const

/** The element-scoped metadata operation types introduced after the graph operations. */
export const OBSERVATION_METADATA_TYPES = [
  "observation.annotate",
  "observation.confirm",
  "observation.metadata.clear",
  "observation.attachment",
] as const

/** All replicated metadata operation types (not graph elements). */
export const METADATA_TYPES = [
  ...OBSERVATION_METADATA_TYPES,
  "conflict.settle",
  "entity.alias",
  "entity.alias.remove",
  "purge.marker",
  "purge.redacted",
  "purge.ack",
] as const

/** A metadata operation that is not a graph element. */
export function isObservationMetadataOperation(op: Operation): boolean {
  return (METADATA_TYPES as readonly string[]).includes(op.type)
}

/** True for the six graph operations (plus shard.compact). */
export function isGraphOperation(op: Operation): boolean {
  return !isObservationMetadataOperation(op)
}

const operations = z.discriminatedUnion("type", [
  payloads["entity.create"].extend({ ...envelope, type: z.literal("entity.create") }),
  payloads["entity.delete"].extend({ ...envelope, type: z.literal("entity.delete") }),
  payloads["observation.add"].extend({ ...envelope, type: z.literal("observation.add") }),
  payloads["observation.delete"].extend({ ...envelope, type: z.literal("observation.delete") }),
  payloads["relation.add"].extend({ ...envelope, type: z.literal("relation.add") }),
  payloads["relation.delete"].extend({ ...envelope, type: z.literal("relation.delete") }),
  payloads["shard.compact"].extend({ ...envelope, type: z.literal("shard.compact") }),
  payloads["observation.annotate"].extend({ ...envelope, type: z.literal("observation.annotate") }),
  payloads["observation.confirm"].extend({ ...envelope, type: z.literal("observation.confirm") }),
  payloads["observation.metadata.clear"].extend({
    ...envelope,
    type: z.literal("observation.metadata.clear"),
  }),
  payloads["observation.attachment"].extend({
    ...envelope,
    type: z.literal("observation.attachment"),
  }),
  payloads["conflict.settle"].extend({ ...envelope, type: z.literal("conflict.settle") }),
  payloads["entity.alias"].extend({ ...envelope, type: z.literal("entity.alias") }),
  payloads["entity.alias.remove"].extend({ ...envelope, type: z.literal("entity.alias.remove") }),
  payloads["purge.marker"].extend({ ...envelope, type: z.literal("purge.marker") }),
  payloads["purge.redacted"].extend({ ...envelope, type: z.literal("purge.redacted") }),
  payloads["purge.ack"].extend({ ...envelope, type: z.literal("purge.ack") }),
])

/**
 * An operation whose `id` is exactly the `(ts, node, seq)` triple it is derived
 * from. Enforcing the identity in the schema means a shard read twice — or a
 * corrupted one — is deduplicated by `id` without two different operations ever
 * sharing one.
 */
export const OperationSchema = operations.superRefine((op, ctx) => {
  if (op.id !== operationId(op.ts, op.node, op.seq)) {
    ctx.addIssue({ code: "custom", message: "id must equal the ts|node|seq operation identity" })
  }
  if (op.tx !== undefined && op.tx.index >= op.tx.count) {
    ctx.addIssue({
      code: "custom",
      message: "tx.index must be lower than tx.count",
    })
  }
  if (op.tx !== undefined && op.tx.count < 2) {
    ctx.addIssue({
      code: "custom",
      message:
        "a transaction must contain at least two operations; a single operation has no tx tag",
    })
  }
})

export type Operation = z.infer<typeof OperationSchema>

type EnvelopeKey = keyof typeof envelope
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, Extract<keyof T, K>>
  : never

/** An operation targeting one element before the local node stamps the envelope. */
export type OperationDraft = DistributiveOmit<Operation, EnvelopeKey>

export type ObservationMetadataField = "annotation" | "confirmation" | "attachment"

export interface LogicalStampFields {
  readonly at?: string | undefined
  readonly by?: string | undefined
}

export interface AnnotationFields extends LogicalStampFields {
  readonly source?: string | undefined
  readonly expiresAt?: string | undefined
}

export interface AttachmentFields extends LogicalStampFields {
  readonly hash: string
  readonly mime: string
  readonly name?: string | undefined
}

/** Build one observation annotation draft with the optional logical stamp fields. */
export function annotationDraft(
  entityName: string,
  content: string,
  fields: AnnotationFields = {},
): OperationDraft {
  return {
    type: "observation.annotate",
    entityName,
    content,
    ...(fields.source === undefined ? {} : { source: fields.source }),
    ...(fields.expiresAt === undefined ? {} : { expiresAt: fields.expiresAt }),
    ...(fields.at === undefined ? {} : { at: fields.at }),
    ...(fields.by === undefined ? {} : { by: fields.by }),
  }
}

/** Build one observation confirmation draft with the optional logical stamp fields. */
export function confirmationDraft(
  entityName: string,
  content: string,
  fields: LogicalStampFields = {},
): OperationDraft {
  return {
    type: "observation.confirm",
    entityName,
    content,
    ...(fields.at === undefined ? {} : { at: fields.at }),
    ...(fields.by === undefined ? {} : { by: fields.by }),
  }
}

/** Build one observation attachment draft with the optional logical stamp fields. */
export function attachmentDraft(
  entityName: string,
  content: string,
  fields: AttachmentFields,
): OperationDraft {
  return {
    type: "observation.attachment",
    entityName,
    content,
    hash: fields.hash,
    mime: fields.mime,
    ...(fields.name === undefined ? {} : { name: fields.name }),
    ...(fields.at === undefined ? {} : { at: fields.at }),
    ...(fields.by === undefined ? {} : { by: fields.by }),
  }
}

/** Build one per-field observation metadata clear draft. */
export function metadataClearDraft(
  entityName: string,
  content: string,
  field: ObservationMetadataField,
  fields: LogicalStampFields = {},
): OperationDraft {
  return {
    type: "observation.metadata.clear",
    entityName,
    content,
    fields: [field],
    ...(fields.at === undefined ? {} : { at: fields.at }),
    ...(fields.by === undefined ? {} : { by: fields.by }),
  }
}

/**
 * The occurrence ordinal used for an `observation.delete` element key.
 * An observation delete is content-level — it removes every occurrence, like the
 * official server — so it is keyed apart from the per-occurrence adds and can
 * never be shadowed by one of them during compaction.
 */
const CONTENT_DELETE_SLOT = -1

/** A knowledge-graph element addressed by an operation. */
export type ElementRef =
  | { readonly kind: "entity"; readonly name: string }
  | {
      readonly kind: "observation"
      readonly entityName: string
      readonly content: string
      readonly slot: number
    }
  | {
      readonly kind: "relation"
      readonly from: string
      readonly to: string
      readonly relationType: string
    }
  | { readonly kind: "shard"; readonly node: string }

export function entityRef(name: string): ElementRef {
  return { kind: "entity", name }
}

export function observationRef(entityName: string, content: string, slot = 0): ElementRef {
  return { kind: "observation", entityName, content, slot }
}

export function relationRef(from: string, to: string, relationType: string): ElementRef {
  return { kind: "relation", from, to, relationType }
}

/** The fold and compaction key of a relation, so it is defined in one place. */
export function relationKey(relation: {
  readonly from: string
  readonly to: string
  readonly relationType: string
}): string {
  return elementKey(relationRef(relation.from, relation.to, relation.relationType))
}

/** Parse a stored relation key (canonical element key or legacy triple) back to its parts. */
export function parseRelationKey(
  key: string,
): { readonly from: string; readonly to: string; readonly relationType: string } | undefined {
  try {
    const parsed = JSON.parse(key) as unknown
    if (!Array.isArray(parsed)) {
      return undefined
    }
    if (
      parsed.length === 4 &&
      parsed[0] === "relation" &&
      typeof parsed[1] === "string" &&
      typeof parsed[2] === "string" &&
      typeof parsed[3] === "string"
    ) {
      return { from: parsed[1], to: parsed[2], relationType: parsed[3] }
    }
    if (
      parsed.length === 3 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      typeof parsed[2] === "string"
    ) {
      return { from: parsed[0], to: parsed[1], relationType: parsed[2] }
    }
  } catch {
    // not a relation key
  }
  return undefined
}

/** The key identifying an observation's content, whatever its occurrence slot. */
export function observationContentKey(entityName: string, content: string): string {
  return JSON.stringify(["observation-content", entityName, content])
}

/** A collision-free string identity for an element, used as a fold map key. */
export function elementKey(ref: ElementRef): string {
  switch (ref.kind) {
    case "entity":
      return JSON.stringify(["entity", ref.name])
    case "observation":
      return JSON.stringify(["observation", ref.entityName, ref.content, ref.slot])
    case "relation":
      return JSON.stringify(["relation", ref.from, ref.to, ref.relationType])
    case "shard":
      return JSON.stringify(["shard", ref.node])
  }
}

export interface ElementEffect {
  readonly key: string
  readonly present: boolean
}

/** The element an operation targets and whether it makes it present. */
export function elementEffect(op: Operation): ElementEffect {
  switch (op.type) {
    case "entity.create":
      return { key: elementKey(entityRef(op.name)), present: true }
    case "entity.delete":
      return { key: elementKey(entityRef(op.name)), present: false }
    case "observation.add":
      return {
        key: elementKey(observationRef(op.entityName, op.content, op.slot ?? 0)),
        present: true,
      }
    case "observation.delete":
      return {
        key: elementKey(observationRef(op.entityName, op.content, CONTENT_DELETE_SLOT)),
        present: false,
      }
    case "relation.add":
      return { key: elementKey(relationRef(op.from, op.to, op.relationType)), present: true }
    case "relation.delete":
      return { key: elementKey(relationRef(op.from, op.to, op.relationType)), present: false }
    case "shard.compact":
      return { key: elementKey({ kind: "shard", node: op.node }), present: true }
    case "observation.annotate":
    case "observation.confirm":
      return {
        key: JSON.stringify(["meta", op.type, op.entityName, op.content]),
        present: true,
      }
    case "observation.metadata.clear":
      return {
        key: JSON.stringify([
          "meta-clear",
          op.entityName,
          op.content,
          [...new Set(op.fields)].sort(),
        ]),
        present: true,
      }
    case "observation.attachment":
      return {
        key: JSON.stringify(["meta-attachment", op.entityName, op.content, op.hash]),
        present: true,
      }
    case "conflict.settle":
      return { key: JSON.stringify(["meta-settle", JSON.stringify(op.target)]), present: true }
    case "entity.alias":
    case "entity.alias.remove":
      return { key: JSON.stringify(["meta-alias", op.alias]), present: true }
    case "purge.marker":
      return { key: JSON.stringify(["meta-purge-marker", op.markerId]), present: true }
    case "purge.redacted":
      return {
        key: JSON.stringify(["meta-purge-redacted", op.markerId, op.targetOpId]),
        present: true,
      }
    case "purge.ack":
      return {
        key: JSON.stringify([
          "meta-purge-ack",
          op.markerId,
          op.ackingNode,
          Object.entries(op.shards).sort(([left], [right]) => compareStrings(left, right)),
          [...new Set(op.blobs ?? [])].sort(),
        ]),
        present: true,
      }
  }
}

/**
 * The group an operation belongs to when something reasons per element: the fold
 * element for entities and relations, and the observation **content** for observations —
 * a delete is content-level while an add is per occurrence, so grouping them by content
 * is what lets a surviving occurrence keep the delete. The fold, the collection and the
 * conflict report all reason about an element through this one definition.
 */
export function elementGroup(op: Operation): string {
  switch (op.type) {
    case "observation.add":
    case "observation.delete":
      return observationContentKey(op.entityName, op.content)
    default:
      return elementEffect(op).key
  }
}

/** A human-readable label for the element an operation targets, for a conflict report. */
export function describeElement(op: Operation): string {
  switch (op.type) {
    case "entity.create":
    case "entity.delete":
      return `entity "${op.name}"`
    case "observation.add":
    case "observation.delete":
      return `observation "${op.entityName}" "${op.content}"`
    case "relation.add":
    case "relation.delete":
      return `relation "${op.from}" -> "${op.to}" : ${op.relationType}`
    case "shard.compact":
      return `shard "${op.node}"`
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return `observation "${op.entityName}" "${op.content}" (${op.type})`
    case "conflict.settle":
      return `settle ${JSON.stringify(op.target)} (${op.type})`
    case "entity.alias":
      return `alias "${op.alias}" -> "${op.target}"`
    case "entity.alias.remove":
      return `alias "${op.alias}" removed`
    case "purge.marker":
      return `purge marker ${op.markerId}`
    case "purge.redacted":
      return `purge redacted ${op.opaqueRef}`
    case "purge.ack":
      return `purge ack ${op.markerId} by ${op.ackingNode}`
  }
}

/** The compaction generation a `shard.compact` operation records (0 otherwise). */
export function generationOf(op: Operation): number {
  return op.type === "shard.compact" ? op.generation : 0
}

/** The highest compaction generation among operations. */
export function maxGeneration(ops: Iterable<Operation>): number {
  let generation = 0
  for (const op of ops) {
    const value = generationOf(op)
    if (value > generation) {
      generation = value
    }
  }
  return generation
}

/** The envelope order of an operation or folded record, compared by (HLC, node, seq). */
export interface Stamp {
  readonly hlc: string
  readonly node: string
  readonly seq: number
}

/** The ordering stamp of an operation, or of an operation-shaped payload. */
export function stampOf(op: Pick<Operation, "hlc" | "ts" | "node" | "seq">): Stamp {
  return { hlc: hlcOf(op), node: op.node, seq: op.seq }
}

/** Compare two stamps in the same total order the fold uses. */
export function compareStamps(left: Stamp, right: Stamp): number {
  return (
    compareStrings(left.hlc, right.hlc) ||
    compareStrings(left.node, right.node) ||
    left.seq - right.seq
  )
}

/** Total last-writer-wins order: HLC (or the legacy timestamp), then node, then sequence. */
export function compareOperations(a: Operation, b: Operation): number {
  return compareStamps(stampOf(a), stampOf(b))
}

/** Every entity name an operation names: an entity, a content's owner, or both endpoints. */
export function namesIn(op: Operation): string[] {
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
    case "conflict.settle":
      return [op.target.entityName, op.target.from, op.target.to].filter(
        (name): name is string => name !== undefined,
      )
    case "entity.alias":
      return [op.alias, op.target]
    case "entity.alias.remove":
      return [op.alias]
    case "purge.marker":
    case "purge.redacted":
    case "purge.ack":
    case "shard.compact":
      return []
  }
}

/** The stamp an operation is ordered by: its HLC, or its ts for a legacy op. */
export function hlcOf(op: Pick<Operation, "hlc" | "ts">): string {
  return op.hlc ?? legacyHlc(op.ts)
}

/**
 * The physical millisecond an operation is cut at (F1's as-of basis): the
 * physical part of its HLC, or the wall-clock millisecond of a legacy op's ts.
 */
export function hlcPhysicalMs(op: Pick<Operation, "hlc" | "ts">): number {
  const decoded = decodeHlc(hlcOf(op))
  if (decoded !== undefined) {
    return decoded.physicalMs
  }
  const parsed = Date.parse(op.ts)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
}

export function operationId(ts: string, node: string, seq: number): string {
  return `${ts}|${node}|${seq}`
}
