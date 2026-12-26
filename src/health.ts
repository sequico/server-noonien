// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { compareStrings } from "./canonical.js"
import { nonEmptyTrimmed } from "./env.js"
import { type ExportMarker, readAllExportMarkers } from "./export-store.js"
import { purgeMarkerStatuses } from "./forget.js"
import { hasPeerKnowledge, loadPeerKnowledgeForScope } from "./gossip/knowledge.js"
import { MAX_HELD_SHARDS } from "./gossip/replica.js"
import type { GraphView, MemoryGraph } from "./graph/graph.js"
import type { Operation } from "./graph/operations.js"
import { collectPurgeState, purgeTargetCount } from "./graph/purge.js"
import { incompleteTransactionGroups } from "./graph/transactions.js"
import { isOwnShardFile } from "./layout.js"
import { hasHygieneIssue } from "./limits.js"
import { fetchLocalSync, type SyncView } from "./local-state.js"
import type { Metrics } from "./metrics.js"
import { resolvePath, scopeDirectory as resolveScopeDirectory } from "./paths.js"
import { type QuotaUsage, quotaUsage } from "./quota.js"
import { legacySettingsMigrationHint } from "./settings.js"
import { nullProtoRecord } from "./string-map.js"
import { nodeOfShard } from "./sync/backend.js"

/** The newest verification marker across every node of a scope. */
function latestVerifiedMarker(
  markers: ReadonlyMap<string, ExportMarker>,
): ({ readonly node: string } & NonNullable<ExportMarker["lastVerified"]>) | undefined {
  return [...markers.entries()]
    .flatMap(([node, marker]) =>
      marker.lastVerified === undefined ? [] : [{ node, ...marker.lastVerified }],
    )
    .sort(
      (left, right) =>
        Date.parse(right.time) - Date.parse(left.time) || compareStrings(left.node, right.node),
    )[0]
}

/** Resolve the scope directory and daemon-owned state once for health checks. */
async function scopeContext(graph: MemoryGraph): Promise<{
  readonly scopeDirectory: string
  readonly keyFile: string | undefined
  readonly hasDaemon: boolean
}> {
  const directory = resolvePath(
    nonEmptyTrimmed(graph.env["NOONIEN_DIR"]) ?? "~/.noonien",
    graph.env,
  )
  const scopeDirectory = resolveScopeDirectory(directory, graph.scope)
  const keyFile = nonEmptyTrimmed(graph.env["NOONIEN_KEY_FILE"])
  const hasDaemon =
    graph.storeBackend?.kind === "file" &&
    (await hasPeerKnowledge(scopeDirectory).catch(() => false))
  return {
    scopeDirectory,
    keyFile,
    hasDaemon,
  }
}

/** One pass over the operations: each author's newest compaction generation. */
function generationsByNode(ops: readonly Operation[]): Map<string, number> {
  const generations = new Map<string, number>()
  for (const op of ops) {
    if (op.type === "shard.compact" && op.generation > (generations.get(op.node) ?? 0)) {
      generations.set(op.node, op.generation)
    }
  }
  return generations
}

/** Cost-model signals reported by health and doctor. */
export interface CostSignals {
  readonly shardsHeld: number
  readonly shardCeiling: number
  readonly nearShardCeiling: boolean
  readonly operationCount: number
  readonly foldTimeMs: number
  readonly checkpointAgeMs?: number | undefined
  readonly checkpointBytes?: number | undefined
  readonly checkpointMatches?: boolean | undefined
}

/** The numbers `memory://health`, `stats --health` and the gauges share (F11). */
/** How long repeated metrics scrapes may reuse one health/quota computation. */
export const HEALTH_METRICS_TTL_MS = 5_000

export interface MemoryHealth {
  readonly staleEntities: number
  readonly openConflicts: number
  readonly expiredFacts: number
  readonly unconfirmed: number
  readonly observationsPerEntity: number
  readonly pendingPurges: number
  readonly purgedFacts: number
  readonly missingBlobs: number
  readonly hygiene: number
  readonly mesh: {
    readonly available: boolean
    readonly peers?: SyncView["peers"]
    readonly blockers?: readonly string[]
    readonly watermark?: Readonly<Record<string, number>>
    readonly store?: {
      readonly shards: readonly string[]
      readonly watermarks: Readonly<Record<string, number>>
      readonly lastMutation: string | undefined
    }
  }
  readonly days: number
  readonly cost: CostSignals
  readonly lastVerified:
    | {
        readonly node: string
        readonly time: string
        readonly file: string
        readonly digest: string | undefined
        readonly result: string
      }
    | undefined

  readonly warnings: readonly string[]
}

/** Compute the health view from the current fold and the scope's metadata. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: health gathers review, purge, backup, quota and mesh warnings
export async function healthFor(
  graph: MemoryGraph,
  options: {
    readonly days?: number
    readonly now?: Date
    readonly view?: GraphView | undefined
    /** Precomputed quota for this view, so callers do not measure it twice. */
    readonly quota?: QuotaUsage | undefined
  } = {},
): Promise<MemoryHealth> {
  const days = options.days ?? 30
  const now = options.now ?? new Date()
  const view = options.view ?? (await graph.readView())
  const stats = graph.statsOfView(view)
  const conflicts = graph.conflictsOfView(view)
  const review = graph.reviewOfView(view, {
    days,
    ...(options.now === undefined ? {} : { now }),
  })
  const { graph: folded } = view
  const foldTimeMs = view.foldTimeMs
  const expiredFacts = review.items.filter((item) => item.kind === "expired").length
  const unconfirmed = review.items.filter((item) => item.kind === "unconfirmed").length
  const ops = view.ops
  const purge = collectPurgeState(ops)
  const purgedFacts = [...purge.markers.values()].reduce(
    (total, marker) => total + purgeTargetCount(marker),
    0,
  )
  const backend = graph.storeBackend
  const { scopeDirectory, keyFile, hasDaemon } = await scopeContext(graph)
  let peerNodes: string[] = []
  let peersKnown = true
  if (hasDaemon) {
    try {
      peerNodes = (await loadPeerKnowledgeForScope(scopeDirectory, keyFile, graph.env)).nodes()
    } catch {
      peerNodes = []
      peersKnown = false
    }
  }
  const foreignShards =
    backend === undefined
      ? []
      : (await backend.list()).filter((shard) => !isOwnShardFile(graph.nodeId ?? "", shard))
  const pendingPurges = purgeMarkerStatuses(purge, {
    hasDaemon,
    peerNodes,
    peersKnown,
    foreignShards,
  }).filter((entry) => entry.status !== "complete").length
  const markers = backend === undefined ? new Map() : await readAllExportMarkers(backend)
  const lastVerified = latestVerifiedMarker(markers)
  const warnings: string[] = []
  const migrationHint = legacySettingsMigrationHint(process.env)
  if (migrationHint !== undefined) {
    warnings.push(migrationHint)
  }
  if (conflicts.idempotencyConflicts !== undefined) {
    warnings.push(
      `${conflicts.idempotencyConflicts.length} idempotency key conflict(s) from concurrent writes`,
    )
  }
  const incompleteTransactions = incompleteTransactionGroups(ops)
  if (incompleteTransactions.length > 0) {
    warnings.push(
      `${incompleteTransactions.length} incomplete transaction(s) are unapplied until repaired`,
    )
  }
  if (pendingPurges > 0) {
    warnings.push(`${pendingPurges} purge marker(s) still pending acknowledgement`)
  }
  if (lastVerified !== undefined && lastVerified.result !== "ok") {
    warnings.push(
      `last backup verification ${lastVerified.result === "failed" ? "failed" : "was unverified"}: ${lastVerified.file}`,
    )
  }
  const retainedSnapshots = [...markers.values()].flatMap((marker) => marker.retained)
  if (purge.markers.size > 0 && retainedSnapshots.length > 0) {
    warnings.push(
      `purge markers are present and exported snapshots remain outside the store: ${retainedSnapshots.join(", ")}`,
    )
  }
  const quota = options.quota ?? (await quotaUsage(graph, { view }))
  warnings.push(...quota.warnings, ...quota.overQuota.map((entry) => `over quota: ${entry}`))
  if (keyFile !== undefined) {
    if (hasDaemon || (await hasPeerKnowledge(scopeDirectory))) {
      try {
        const knowledge = await loadPeerKnowledgeForScope(scopeDirectory, keyFile, graph.env)
        for (const node of knowledge.nodes()) {
          const capabilities = knowledge.capabilities(node)
          if (capabilities === undefined || !capabilities.includes("v2")) {
            warnings.push(
              `sealed store observed v1 peer ${node}: a sealed shared area requires every writer to be v2`,
            )
          }
        }
      } catch {
        // A corrupt knowledge file is reported by doctor; health stays readable.
      }
    }
  }
  const danglingAliases = graph.aliasListOfView(view).filter((alias) => alias.dangling)
  if (danglingAliases.length > 0) {
    warnings.push(
      `dangling aliases: ${danglingAliases.map((alias) => `${alias.alias} -> ${alias.target ?? "?"}`).join(", ")}`,
    )
  }
  const missingBlobs = (await graph.missingBlobsOfView(view)).length
  const syncView = await fetchLocalSync(graph.env)
  const localShards = backend === undefined ? [] : await backend.list()
  const generations = generationsByNode(ops)
  const checkpoint =
    backend === undefined || graph.checkpointStore === undefined
      ? undefined
      : await graph.checkpointStore.inspect(
          await Promise.all(
            localShards.map(async (shard) => {
              const info = await backend.stat(shard)
              return {
                name: shard,
                token: info?.token ?? "",
                size: info?.size ?? 0,
                generation: generations.get(nodeOfShard(shard)) ?? 0,
              }
            }),
          ),
        )
  const shardCeiling = MAX_HELD_SHARDS
  const nearShardCeiling = localShards.length >= Math.ceil(shardCeiling * 0.8)
  if (nearShardCeiling) {
    warnings.push(
      `shard count ${localShards.length} is near the daemon ceiling of ${shardCeiling}: keep one graph small or partition with scopes`,
    )
  }
  const localWatermarks = nullProtoRecord<number>()
  for (const op of ops) {
    if (op.seq > (localWatermarks[op.node] ?? -1)) {
      localWatermarks[op.node] = op.seq
    }
  }
  const mesh =
    syncView === undefined
      ? {
          available: false,
          blockers: [] as readonly string[],
          store: {
            shards: localShards,
            watermarks: localWatermarks,
            lastMutation: stats.lastMutation,
          },
        }
      : {
          available: true,
          peers: syncView.peers,
          blockers: syncView.blockers,
          watermark: syncView.watermark,
        }
  const observations = folded.entities.reduce(
    (total, entity) => total + entity.observations.length,
    0,
  )
  // Hygiene inspection: control characters, bidi overrides and invisible format
  // characters that the permissive mode accepted and flagged.
  let hygiene = 0
  for (const entity of folded.entities) {
    for (const text of [entity.name, entity.entityType, ...entity.observations]) {
      if (hasHygieneIssue(text)) {
        hygiene += 1
      }
    }
  }
  for (const relation of folded.relations) {
    if (hasHygieneIssue(relation.relationType)) {
      hygiene += 1
    }
  }
  return {
    staleEntities: stats.stale.length,
    openConflicts: conflicts.conflicts.length,
    expiredFacts,
    unconfirmed,
    observationsPerEntity: folded.entities.length === 0 ? 0 : observations / folded.entities.length,
    pendingPurges,
    purgedFacts,
    missingBlobs,
    hygiene,
    mesh,
    days,
    cost: {
      shardsHeld: localShards.length,
      shardCeiling,
      nearShardCeiling,
      operationCount: ops.length,
      foldTimeMs,
      ...(checkpoint?.ageMs === undefined ? {} : { checkpointAgeMs: checkpoint.ageMs }),
      ...(checkpoint?.sizeBytes === undefined ? {} : { checkpointBytes: checkpoint.sizeBytes }),
      ...(checkpoint === undefined ? {} : { checkpointMatches: checkpoint.matches }),
    },
    lastVerified,
    warnings,
  }
}

/** Publish the health, quota and cost gauges for one scope; shared by HTTP and daemon metrics. */
export function publishOperationalMetrics(
  metrics: Metrics,
  health: MemoryHealth,
  quota: QuotaUsage,
  scope: string,
): void {
  const labels = { scope }
  metrics.gauge("noonien_memory_stale_entities", "Stale entities", health.staleEntities, labels)
  metrics.gauge("noonien_memory_open_conflicts", "Open conflicts", health.openConflicts, labels)
  metrics.gauge("noonien_memory_expired_facts", "Expired facts", health.expiredFacts, labels)
  metrics.gauge("noonien_memory_unconfirmed", "Unconfirmed entities", health.unconfirmed, labels)
  metrics.gauge("noonien_memory_pending_purges", "Pending purges", health.pendingPurges, labels)
  publishCostMetrics(metrics, health, scope)
  metrics.gauge("noonien_scope_entities", "Scope entities", quota.entities, labels)
  metrics.gauge("noonien_scope_relations", "Scope relations", quota.relations, labels)
  metrics.gauge("noonien_scope_observations", "Scope observations", quota.observations, labels)
  metrics.gauge("noonien_scope_bytes", "Scope stored bytes", quota.bytes, labels)
  metrics.gauge("noonien_scope_ops_window", "Scope authored ops in window", quota.opsWindow, labels)
}

/** Publish the cost-model gauges for one scope; called wherever health metrics render. */
export function publishCostMetrics(metrics: Metrics, health: MemoryHealth, scope: string): void {
  const labels = { scope }
  metrics.gauge("noonien_memory_shards", "Shards held locally", health.cost.shardsHeld, labels)
  metrics.gauge(
    "noonien_memory_shard_ceiling",
    "Daemon shard ceiling",
    health.cost.shardCeiling,
    labels,
  )
  metrics.gauge(
    "noonien_memory_operations",
    "Operations held locally",
    health.cost.operationCount,
    labels,
  )
  metrics.gauge(
    "noonien_memory_fold_seconds",
    "Duration of the last current-state fold",
    health.cost.foldTimeMs / 1000,
    labels,
  )
  if (health.cost.checkpointAgeMs !== undefined) {
    metrics.gauge(
      "noonien_memory_checkpoint_age_seconds",
      "Age of the fold checkpoint",
      health.cost.checkpointAgeMs / 1000,
      labels,
    )
  } else {
    metrics.remove("noonien_memory_checkpoint_age_seconds", labels)
  }
  if (health.cost.checkpointBytes !== undefined) {
    metrics.gauge(
      "noonien_memory_checkpoint_bytes",
      "Size of the fold checkpoint",
      health.cost.checkpointBytes,
      labels,
    )
  } else {
    metrics.remove("noonien_memory_checkpoint_bytes", labels)
  }
}
