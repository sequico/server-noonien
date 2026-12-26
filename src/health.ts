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

async function peerKnowledgeForHealth(
  hasDaemon: boolean,
  scopeDirectory: string,
  keyFile: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<{ readonly peerNodes: string[]; readonly peersKnown: boolean }> {
  if (!hasDaemon) {
    return { peerNodes: [], peersKnown: true }
  }
  try {
    return {
      peerNodes: (await loadPeerKnowledgeForScope(scopeDirectory, keyFile, env)).nodes(),
      peersKnown: true,
    }
  } catch {
    return { peerNodes: [], peersKnown: false }
  }
}

async function foreignShardsOf(
  backend: MemoryGraph["storeBackend"],
  nodeId: string | undefined,
): Promise<string[]> {
  if (backend === undefined) {
    return []
  }
  return (await backend.list()).filter((shard) => !isOwnShardFile(nodeId ?? "", shard))
}

async function inspectHealthCheckpoint(
  graph: MemoryGraph,
  backend: MemoryGraph["storeBackend"],
  localShards: readonly string[],
  generations: ReadonlyMap<string, number>,
) {
  if (backend === undefined || graph.checkpointStore === undefined) {
    return undefined
  }
  return graph.checkpointStore.inspect(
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
}

function latestSequencesByNode(ops: readonly Operation[]): Record<string, number> {
  const localWatermarks = nullProtoRecord<number>()
  for (const op of ops) {
    if (op.seq > (localWatermarks[op.node] ?? -1)) {
      localWatermarks[op.node] = op.seq
    }
  }
  return localWatermarks
}

function buildMeshView(
  syncView: SyncView | undefined,
  localShards: readonly string[],
  localWatermarks: Record<string, number>,
  lastMutation: string | undefined,
): MemoryHealth["mesh"] {
  if (syncView === undefined) {
    return {
      available: false,
      blockers: [] as readonly string[],
      store: {
        shards: localShards,
        watermarks: localWatermarks,
        lastMutation,
      },
    }
  }
  return {
    available: true,
    peers: syncView.peers,
    blockers: syncView.blockers,
    watermark: syncView.watermark,
  }
}

function graphStateWarnings(
  graph: MemoryGraph,
  view: GraphView,
  conflicts: ReturnType<MemoryGraph["conflictsOfView"]>,
): string[] {
  const warnings: string[] = []
  const migrationHint = legacySettingsMigrationHint(graph.sourceEnv)
  if (migrationHint !== undefined) {
    warnings.push(migrationHint)
  }
  if (conflicts.idempotencyConflicts !== undefined) {
    warnings.push(
      `${conflicts.idempotencyConflicts.length} idempotency key conflict(s) from concurrent writes`,
    )
  }
  const incompleteTransactions = incompleteTransactionGroups(view.rawOps)
  if (incompleteTransactions.length > 0) {
    warnings.push(
      `${incompleteTransactions.length} incomplete transaction(s) are unapplied until repaired`,
    )
  }
  return warnings
}

function purgeBackupWarnings(
  purge: ReturnType<typeof collectPurgeState>,
  pendingPurges: number,
  lastVerified: ReturnType<typeof latestVerifiedMarker>,
  markers: ReadonlyMap<string, ExportMarker>,
): string[] {
  const warnings: string[] = []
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
  return warnings
}

async function sealedPeerWarnings(
  scopeDirectory: string,
  keyFile: string | undefined,
  hasDaemon: boolean,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  if (keyFile === undefined) {
    return []
  }
  if (!hasDaemon && !(await hasPeerKnowledge(scopeDirectory))) {
    return []
  }
  try {
    const knowledge = await loadPeerKnowledgeForScope(scopeDirectory, keyFile, env)
    const warnings: string[] = []
    for (const node of knowledge.nodes()) {
      const capabilities = knowledge.capabilities(node)
      if (capabilities === undefined || !capabilities.includes("v2")) {
        warnings.push(
          `sealed store observed v1 peer ${node}: a sealed shared area requires every writer to be v2`,
        )
      }
    }
    return warnings
  } catch {
    // A corrupt knowledge file is reported by doctor; health stays readable.
    return []
  }
}

function danglingAliasWarnings(aliases: ReturnType<MemoryGraph["aliasListOfView"]>): string[] {
  const danglingAliases = aliases.filter((alias) => alias.dangling)
  if (danglingAliases.length === 0) {
    return []
  }
  return [
    `dangling aliases: ${danglingAliases.map((alias) => `${alias.alias} -> ${alias.target ?? "?"}`).join(", ")}`,
  ]
}

function hygieneIssueCount(folded: GraphView["graph"]): number {
  let hygiene = 0
  // Hygiene inspection: control characters, bidi overrides and invisible format
  // characters that the permissive mode accepted and flagged.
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
  return hygiene
}

/** Compute the health view from the current fold and the scope's metadata. */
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
  const { peerNodes, peersKnown } = await peerKnowledgeForHealth(
    hasDaemon,
    scopeDirectory,
    keyFile,
    graph.env,
  )
  const foreignShards = await foreignShardsOf(backend, graph.nodeId)
  const pendingPurges = purgeMarkerStatuses(purge, {
    hasDaemon,
    peerNodes,
    peersKnown,
    foreignShards,
  }).filter((entry) => entry.status !== "complete").length
  const markers = backend === undefined ? new Map() : await readAllExportMarkers(backend)
  const lastVerified = latestVerifiedMarker(markers)
  const quota = options.quota ?? (await quotaUsage(graph, { view }))
  const sealedWarnings = await sealedPeerWarnings(scopeDirectory, keyFile, hasDaemon, graph.env)
  const danglingWarnings = danglingAliasWarnings(graph.aliasListOfView(view))
  const missingBlobs = (await graph.missingBlobsOfView(view)).length
  const syncView = await fetchLocalSync(graph.env)
  const localShards = backend === undefined ? [] : await backend.list()
  const generations = generationsByNode(ops)
  const checkpoint = await inspectHealthCheckpoint(graph, backend, localShards, generations)
  const shardCeiling = MAX_HELD_SHARDS
  const nearShardCeiling = localShards.length >= Math.ceil(shardCeiling * 0.8)
  const localWatermarks = latestSequencesByNode(ops)
  const mesh = buildMeshView(syncView, localShards, localWatermarks, stats.lastMutation)
  const hygiene = hygieneIssueCount(folded)
  const warnings = [
    ...graphStateWarnings(graph, view, conflicts),
    ...purgeBackupWarnings(purge, pendingPurges, lastVerified, markers),
    ...quota.warnings,
    ...quota.overQuota.map((entry) => `over quota: ${entry}`),
    ...sealedWarnings,
    ...danglingWarnings,
  ]
  if (nearShardCeiling) {
    warnings.push(
      `shard count ${localShards.length} is near the daemon ceiling of ${shardCeiling}: keep one graph small or partition with scopes`,
    )
  }
  return {
    staleEntities: stats.stale.length,
    openConflicts: conflicts.conflicts.length,
    expiredFacts,
    unconfirmed,
    observationsPerEntity:
      folded.entities.length === 0 ? 0 : stats.observations / folded.entities.length,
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
