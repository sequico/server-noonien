// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { z } from "zod"
import { BlobStore, blobLimitsFromEnv } from "./blobs.js"
import { isRecord } from "./canonical.js"
import type { GraphView, MemoryGraph } from "./graph/graph.js"
import type { OperationDraft } from "./graph/operations.js"
import type { KnowledgeGraph } from "./graph/types.js"
import { ownShardNodes, readConfigObject } from "./layout.js"

export interface QuotaConfig {
  readonly maxEntities?: number | undefined
  readonly maxRelations?: number | undefined
  readonly maxObservations?: number | undefined
  readonly maxBytes?: number | undefined
  readonly maxOpsPerWindow?: number | undefined
  readonly windowMs?: number | undefined
  readonly softWarnings?:
    | {
        readonly entities?: number | undefined
        readonly relations?: number | undefined
        readonly observations?: number | undefined
        readonly bytes?: number | undefined
      }
    | undefined
}

export interface QuotaUsage {
  readonly scope: string
  readonly entities: number
  readonly relations: number
  readonly observations: number
  readonly bytes: number
  readonly opsWindow: number
  readonly windowMs: number
  readonly limits: QuotaConfig
  readonly remaining: {
    readonly entities?: number
    readonly relations?: number
    readonly observations?: number
    readonly bytes?: number
    readonly opsWindow?: number
  }
  readonly overQuota: readonly string[]
  readonly warnings: readonly string[]
}

const nonNegativeNumber = z.number().finite().nonnegative()
const quotaSoftSchema = z.strictObject({
  entities: nonNegativeNumber.optional(),
  relations: nonNegativeNumber.optional(),
  observations: nonNegativeNumber.optional(),
  bytes: nonNegativeNumber.optional(),
})
const quotaSchema = z.strictObject({
  maxEntities: nonNegativeNumber.optional(),
  maxRelations: nonNegativeNumber.optional(),
  maxObservations: nonNegativeNumber.optional(),
  maxBytes: nonNegativeNumber.optional(),
  maxOpsPerWindow: nonNegativeNumber.optional(),
  windowMs: nonNegativeNumber.optional(),
  softWarnings: quotaSoftSchema.optional(),
})

/** Turn one quota schema issue into the named configuration error operators know. */
function quotaIssueMessage(issue: z.core.$ZodIssue): string {
  const path = issue.path.map(String).join(".")
  if (issue.code === "unrecognized_keys") {
    return path === ""
      ? `unknown field ${JSON.stringify(issue.keys[0] ?? "")}`
      : `unknown field ${path}.${JSON.stringify(issue.keys[0] ?? "")}`
  }
  if (issue.code === "invalid_type" && path === "softWarnings") {
    return "softWarnings must be an object"
  }
  return `${path} must be a non-negative number`
}

/** Load `config/quotas.json` from the scope, or undefined when not configured. */
export async function loadQuota(graph: MemoryGraph): Promise<QuotaConfig | undefined> {
  const loaded = await readConfigObject(graph.storeBackend, "config/quotas.json")
  if (loaded === undefined) {
    return undefined
  }
  if (!isRecord(loaded.value)) {
    throw new Error("malformed config/quotas.json: expected a JSON object")
  }
  const parsed = quotaSchema.safeParse(loaded.value)
  if (!parsed.success) {
    throw new Error(
      `malformed config/quotas.json: ${quotaIssueMessage(parsed.error.issues[0] as z.core.$ZodIssue)}`,
    )
  }
  return parsed.data
}

async function totalBytes(graph: MemoryGraph): Promise<number> {
  const backend = graph.storeBackend
  if (backend === undefined) {
    return 0
  }
  let total = 0
  for (const shard of await backend.list()) {
    total += (await backend.stat(shard))?.size ?? 0
  }
  const blobs = new BlobStore(backend, blobLimitsFromEnv(graph.env))
  for (const blob of await blobs.list()) {
    total += blob.size
  }
  return total
}

function authoredOpsInWindow(
  graph: MemoryGraph,
  ops: readonly { readonly node: string; readonly ts: string }[],
  windowMs: number,
  nowMs: number,
): number {
  const own = new Set(ownShardNodes(graph.nodeId ?? ""))
  const since = nowMs - windowMs
  return ops.filter((op) => own.has(op.node) && Date.parse(op.ts) >= since).length
}

type QuotaMeasure = "entities" | "relations" | "observations" | "bytes" | "opsWindow"

type SoftQuotaMeasure = "entities" | "relations" | "observations" | "bytes"

function compareQuotaLimit(
  name: QuotaMeasure,
  current: number,
  limit: number | undefined,
  remaining: Record<string, number | undefined>,
  overQuota: string[],
  warnings: string[],
): void {
  if (limit === undefined) {
    return
  }
  remaining[name] = Math.max(limit - current, 0)
  if (current > limit) {
    overQuota.push(`${name} ${current} exceeds limit ${limit}`)
  }
  if (current === limit) {
    warnings.push(`${name} is at its limit ${limit}`)
  }
}

function collectSoftWarnings(
  soft: NonNullable<QuotaConfig["softWarnings"]>,
  measures: Readonly<Record<SoftQuotaMeasure, number>>,
): string[] {
  const warnings: string[] = []
  for (const name of ["entities", "relations", "observations", "bytes"] as const) {
    const limit = soft[name]
    const current = measures[name]
    if (limit !== undefined && current >= limit) {
      warnings.push(`${name} ${current} above soft warning ${limit}`)
    }
  }
  return warnings
}

/** Current scope usage against `config/quotas.json` (F30). */
export async function quotaUsage(
  graph: MemoryGraph,
  options: { readonly now?: Date; readonly view?: GraphView | undefined } = {},
): Promise<QuotaUsage> {
  const limits = (await loadQuota(graph)) ?? {}
  const view = options.view ?? (await graph.readView())
  const ops = view.ops
  const folded = view.graph
  const nowMs = (options.now ?? new Date()).getTime()
  const windowMs = limits.windowMs ?? 60_000
  const entities = folded.entities.length
  const relations = folded.relations.length
  const observations = folded.entities.reduce(
    (total, entity) => total + entity.observations.length,
    0,
  )
  const bytes = await totalBytes(graph)
  const opsWindow = authoredOpsInWindow(graph, ops, windowMs, nowMs)
  const remaining: Record<string, number | undefined> = {}
  const overQuota: string[] = []
  const warnings: string[] = []
  compareQuotaLimit("entities", entities, limits.maxEntities, remaining, overQuota, warnings)
  compareQuotaLimit("relations", relations, limits.maxRelations, remaining, overQuota, warnings)
  compareQuotaLimit(
    "observations",
    observations,
    limits.maxObservations,
    remaining,
    overQuota,
    warnings,
  )
  compareQuotaLimit("bytes", bytes, limits.maxBytes, remaining, overQuota, warnings)
  compareQuotaLimit("opsWindow", opsWindow, limits.maxOpsPerWindow, remaining, overQuota, warnings)
  const soft = limits.softWarnings
  if (soft !== undefined) {
    warnings.push(...collectSoftWarnings(soft, { entities, relations, observations, bytes }))
  }
  return {
    scope: graph.scope,
    entities,
    relations,
    observations,
    bytes,
    opsWindow,
    windowMs,
    limits,
    remaining,
    overQuota,
    warnings,
  }
}

/**
 * Net folded-observation change of one draft batch. An observation delete is
 * content-level (it removes every occurrence), while each add is one occurrence,
 * so counting drafts alone overstates a rename that carries duplicates forward.
 */
function observationCounts(observations: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const content of observations) {
    counts.set(content, (counts.get(content) ?? 0) + 1)
  }
  return counts
}

function applyObservationDraft(
  byEntity: Map<string, Map<string, number>>,
  draft: OperationDraft,
): void {
  switch (draft.type) {
    case "entity.create":
      if (!byEntity.has(draft.name)) {
        byEntity.set(draft.name, new Map())
      }
      break
    case "entity.delete":
      byEntity.delete(draft.name)
      break
    case "observation.add": {
      const counts = byEntity.get(draft.entityName)
      if (counts !== undefined) {
        counts.set(draft.content, (counts.get(draft.content) ?? 0) + 1)
      }
      break
    }
    case "observation.delete":
      byEntity.get(draft.entityName)?.delete(draft.content)
      break
    default:
      break
  }
}

function applyObservationDrafts(
  byEntity: Map<string, Map<string, number>>,
  drafts: readonly OperationDraft[],
): void {
  for (const draft of drafts) {
    applyObservationDraft(byEntity, draft)
  }
}

function netObservationChange(graph: KnowledgeGraph, drafts: readonly OperationDraft[]): number {
  const byEntity = new Map<string, Map<string, number>>()
  let before = 0
  for (const entity of graph.entities) {
    byEntity.set(entity.name, observationCounts(entity.observations))
    before += entity.observations.length
  }
  applyObservationDrafts(byEntity, drafts)
  let after = 0
  for (const counts of byEntity.values()) {
    for (const count of counts.values()) {
      after += count
    }
  }
  return after - before
}

/**
 * F30 write-path guard: project the net change of a local authored write and
 * refuse only when it would raise an already-over or over-limit measure.
 * Cleanup operations (deletes, tombstones, metadata, purges) are always allowed.
 */
export async function assertQuotaForDrafts(
  graph: MemoryGraph,
  drafts: readonly OperationDraft[],
): Promise<void> {
  const backend = graph.storeBackend
  if (backend === undefined) {
    return
  }
  const limits = await loadQuota(graph)
  if (limits === undefined) {
    return
  }
  const view = await graph.readView()
  const usage = await quotaUsage(graph, { view })
  const existingEntities = new Set(view.graph.entities.map((entity) => entity.name))
  const finalEntities = new Set(existingEntities)
  for (const draft of drafts) {
    if (draft.type === "entity.create") {
      finalEntities.add(draft.name)
    } else if (draft.type === "entity.delete") {
      finalEntities.delete(draft.name)
    }
  }
  const netEntities = finalEntities.size - existingEntities.size
  const netObservations = netObservationChange(view.graph, drafts)
  const addsRel = drafts.filter((draft) => draft.type === "relation.add").length
  const deletesRel = drafts.filter((draft) => draft.type === "relation.delete").length
  const netRelations = addsRel - deletesRel
  const writtenDrafts = drafts.filter(
    (draft) =>
      draft.type !== "entity.delete" &&
      draft.type !== "observation.delete" &&
      draft.type !== "relation.delete" &&
      draft.type !== "observation.metadata.clear" &&
      draft.type !== "purge.marker" &&
      draft.type !== "purge.redacted" &&
      draft.type !== "purge.ack",
  )
  const netBytes = writtenDrafts.reduce(
    (total, draft) => total + Buffer.byteLength(JSON.stringify(draft), "utf8") + 96,
    0,
  )
  const refuse = (
    measure: string,
    current: number,
    net: number,
    limit: number | undefined,
  ): void => {
    if (limit === undefined || net <= 0) {
      return
    }
    if (current >= limit || current + net > limit) {
      throw new Error(
        `quota exceeded for scope ${usage.scope}: ${measure} ${current} + ${net} > limit ${limit}`,
      )
    }
  }
  refuse("entities", usage.entities, netEntities, limits.maxEntities)
  refuse("observations", usage.observations, netObservations, limits.maxObservations)
  refuse("relations", usage.relations, netRelations, limits.maxRelations)
  refuse("bytes", usage.bytes, netBytes, limits.maxBytes)
  refuse("opsWindow", usage.opsWindow, writtenDrafts.length, limits.maxOpsPerWindow)
}
