// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomBytes, X509Certificate } from "node:crypto"
import { type FSWatcher, watch } from "node:fs"
import { mkdir, rm, unlink } from "node:fs/promises"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, join } from "node:path"
import { writeFileAtomic } from "../atomic-file.js"
import { BlobStore, blobLimitsFromEnv, referencedBlobHashes } from "../blobs.js"
import { compareStrings, sha256Hex } from "../canonical.js"
import { describe, warn } from "../diagnostics.js"
import { nonEmptyTrimmed, parseFlag } from "../env.js"
import { applyPendingPurgeMarkers, enforceRetentionForGraph } from "../forget.js"
import { foldState } from "../graph/fold.js"
import { MemoryGraph } from "../graph/graph.js"
import type { Operation } from "../graph/operations.js"
import { HEALTH_METRICS_TTL_MS, healthFor, publishOperationalMetrics } from "../health.js"
import { isLoopbackHost, loadTlsCredentials, sendJsonResponse } from "../http-util.js"
import { isOwnShardFile, isOwnShardNode, ownShardNodes } from "../layout.js"
import { type DaemonRuntimeFile, defaultLocalStateFile } from "../local-state.js"
import { Metrics } from "../metrics.js"
import { scopeDirectory } from "../paths.js"
import { quotaUsage } from "../quota.js"
import { loadSealingKey, SealedBackend, type SealingKey } from "../sealing.js"
import {
  freezeResolvedEnv,
  loadSettingsSnapshot,
  markCliOverrides,
  migrateLegacySettings,
} from "../settings.js"
import { acquireStoreLock } from "../store/lock.js"
import {
  type CollectionGuard,
  type CollectionResult,
  type CompactionResult,
  type OperationLog,
  type PruneResult,
  ShardLog,
} from "../store/log.js"
import type { SyncBackend } from "../sync/backend.js"
import { isSafeNodeId, shardName } from "../sync/backend.js"
import { FileBackend } from "../sync/file.js"
import { assertCertificateNodeId } from "../tls-policy.js"
import { Candidates, collectSeeds } from "./bootstrap.js"
import {
  collectionGuard,
  exceedsLocal,
  type Frontier,
  fullMeshPlacement,
  meshState,
  retainedPeers,
  withoutForfeited,
} from "./collection.js"
import { type GossipConfig, loadGossipConfig } from "./config.js"
import { type SyncResult, syncMembership, syncWith } from "./exchange.js"
import { notifyHook } from "./hook.js"
import { hasPeerKnowledge, loadPeerKnowledge, type PeerKnowledge, peersPath } from "./knowledge.js"
import { Membership, peerServesScope } from "./membership.js"
import { V2_CAPABILITIES } from "./protocol.js"
import { ReplicaStore } from "./replica.js"
import { seededRandom, selectPeers } from "./sampler.js"
import {
  buildSyncView,
  type GossipServer,
  type GossipServerOptions,
  type ServerTls,
  scopeDataFor,
  startGossipServer,
} from "./server.js"
import {
  BYTES_RECEIVED_METRIC,
  BYTES_SENT_METRIC,
  type ClientTls,
  HttpTransport,
  type PeerTransport,
} from "./transport.js"
import type { PeerEntry, Seed, ShardSummary } from "./types.js"

/** Peers contacted on the membership channel when the channels are split. */
const MEMBERSHIP_CHANNEL_PEERS = 1

/**
 * Peers exchanged with at once. The default fanout contacts the whole mesh, so an
 * unbounded `allSettled` would open one exchange — several requests each — per peer
 * in a single burst; batching bounds the sockets and the memory a round holds while
 * still visiting every sampled peer, exactly as the shard reconciliation bounds its own
 * concurrency.
 */
const CONCURRENT_PEERS = 8

/** Everything one round's data exchanges need. */
interface RoundExchanges {
  readonly sample: readonly PeerEntry[]
  readonly transportFor: (address: string) => PeerTransport
  readonly replica: ReplicaStore
  readonly membership: Membership
  readonly config: GossipConfig
  readonly ignored: ReadonlySet<string>
  readonly metrics: Metrics
  readonly log: (message: string) => void
  readonly scope?: string | undefined
  readonly forceReplace?: ReadonlySet<string> | undefined
}

interface ScopeMetricsCache {
  readonly ops: readonly Operation[]
  readonly at: number
  readonly health: Awaited<ReturnType<typeof healthFor>>
  readonly quota: Awaited<ReturnType<typeof quotaUsage>>
}

/** One scope's daemon state: shards, knowledge, watermark and collection gate. */
interface ScopeRuntime {
  readonly scope: string
  readonly directory: string
  readonly replica: ReplicaStore
  readonly shardLog: ShardLog | undefined
  readonly knowledge: PeerKnowledge
  readonly stable: Map<string, number>
  lastWatermark: Map<string, number> | undefined
  readonly absence: Set<string>
  /** Read-only health graph backed by the replica's decoded operations. */
  graph: MemoryGraph | undefined
  /** Short-lived health/quota cache shared by round refreshes and nearby scrapes. */
  metricsCache: ScopeMetricsCache | undefined
  /** Decoded attachment list cache keyed by the shared all-operations array. */
  wantedBlobs:
    | {
        readonly ops: readonly Operation[]
        readonly wanted: Map<string, { mime: string; name?: string | undefined }>
      }
    | undefined
  /** Missing blob hashes currently being fetched by an eager or round pull. */
  readonly blobInFlight: Set<string>
}

/**
 * An OperationLog view over ReplicaStore's already-decoded operations. The
 * daemon's health/metrics graph uses it so the daemon does not keep a second
 * full-text decode of every shard beside the replica cache.
 */
class ReplicaOperationLog implements OperationLog {
  readonly nodeId: string
  readonly storeBackend: SyncBackend
  private readonly replica: ReplicaStore

  constructor(replica: ReplicaStore, nodeId: string, backend: SyncBackend) {
    this.replica = replica
    this.nodeId = nodeId
    this.storeBackend = backend
  }

  read(): Promise<Operation[]> {
    return this.replica.allOps()
  }

  append(): Promise<void> {
    return Promise.reject(new Error("the daemon health graph is read-only"))
  }

  compact(): Promise<CompactionResult> {
    return Promise.reject(new Error("the daemon health graph is read-only"))
  }

  prune(): Promise<PruneResult> {
    return Promise.reject(new Error("the daemon health graph is read-only"))
  }

  gc(_guard: CollectionGuard): Promise<CollectionResult> {
    return Promise.reject(new Error("the daemon health graph is read-only"))
  }

  ownShardSize(): Promise<number> {
    return Promise.resolve(0)
  }
}

/**
 * Exchange with every sampled peer, a bounded number at a time, accounting for each
 * one. The results keep the sample's order — that is what the frontier recording
 * matches them against.
 */
async function exchangeWithSample(
  input: RoundExchanges,
): Promise<PromiseSettledResult<SyncResult>[]> {
  const { config, ignored, log, membership, metrics, replica, sample, transportFor } = input
  const results: PromiseSettledResult<SyncResult>[] = []
  for (let index = 0; index < sample.length; index += CONCURRENT_PEERS) {
    const batch = sample.slice(index, index + CONCURRENT_PEERS)
    results.push(
      ...(await Promise.allSettled(
        batch.map(async (peer) => {
          const result = await syncWith(peer, transportFor(peer.address), replica, membership, {
            membership: !config.channels,
            digestMinShards: config.digestMinShards,
            ignored,
            ...(input.scope === undefined ? {} : { scope: input.scope }),
            ...(input.forceReplace === undefined ? {} : { forceReplace: input.forceReplace }),
            onDigest: () =>
              metrics.counter(
                "noonien_gossip_digest_exchanges_total",
                "Exchanges that used the shard digest",
              ),
          })
          if (result.ok) {
            metrics.counter("noonien_gossip_peers_ok_total", "Successful peer exchanges")
            metrics.counter("noonien_gossip_ops_pulled_total", "Operations pulled", result.pulled)
            metrics.counter("noonien_gossip_ops_pushed_total", "Operations pushed", result.pushed)
          } else {
            metrics.counter("noonien_gossip_peers_failed_total", "Failed peer exchanges")
            log(`sync with ${peer.node} (${peer.address}) failed: ${result.error ?? "unknown"}`)
          }
          return result
        }),
      )),
    )
  }
  return results
}

export interface GossipHandle {
  readonly url: string
  readonly nodeId: string
  /** Run one anti-entropy round against the sampled peers. */
  syncOnce(): Promise<number>
  close(): Promise<void>
}

export interface StartOptions {
  readonly quiet?: boolean
}

interface Tls {
  readonly server: ServerTls
  readonly client: ClientTls
}

interface Watcher {
  close(): void
}

/** A peer counted in the watermark whose shard set we have not observed yet. */
const EMPTY_SHARDS: ReadonlyMap<string, number> = new Map()

/** Expand forbidden node ids into every own-shard variant they own. */
function ignoredPeerNodes(forbiddenPeers: ReadonlySet<string>): Set<string> {
  const ignored = new Set<string>()
  for (const node of forbiddenPeers) {
    if (isSafeNodeId(node)) {
      for (const variant of ownShardNodes(node)) {
        ignored.add(variant)
      }
    } else {
      ignored.add(node)
    }
  }
  return ignored
}

/** Log startup configuration warnings that do not stop the daemon. */
function logTlsConfigWarnings(config: GossipConfig, log: (message: string) => void): void {
  if (config.tls !== undefined && !config.tls.requireClient) {
    log(
      "daemon.tls.requireClient false: TLS encrypts but does not authenticate — any client " +
        "can push any node's shard, and daemon.revoked / daemon.departed cannot take effect",
    )
  }
  if ((config.revoked.size > 0 || config.departed.size > 0) && config.tls?.requireClient !== true) {
    log(
      "daemon.revoked / daemon.departed have no effect without mTLS: a peer has no " +
        "identity to refuse without a client certificate (set daemon.tls.cert/key/ca)",
    )
  }
}

/** Publish the TLS certificate expiry gauge and warn when renewal is near. */
function recordCertificateExpiry(
  metrics: Metrics,
  config: GossipConfig,
  tls: Tls | undefined,
  log: (message: string) => void,
): void {
  if (tls === undefined) {
    return
  }
  try {
    const expiryMs = Date.parse(new X509Certificate(tls.server.cert).validTo)
    const seconds = Math.max(0, Math.round((expiryMs - Date.now()) / 1000))
    for (const scope of config.scopes) {
      metrics.gauge(
        "noonien_gossip_cert_expiry_seconds",
        "Seconds until the TLS certificate expires",
        seconds,
        { scope },
      )
    }
    if (seconds < 30 * 24 * 60 * 60) {
      log(`TLS certificate expires in ${Math.round(seconds / 86400)} day(s)`)
    }
  } catch {
    // X509Certificate cannot parse a test/non-standard cert; skip the gauge.
  }
}

/** Create the per-scope runtime state, recording knowledge files this daemon created. */
async function initializeRuntimes(
  config: GossipConfig,
  metrics: Metrics,
  sealingKey: SealingKey | undefined,
  backendForDirectory: (scope: string, directory: string) => SyncBackend,
  createdKnowledge: string[],
): Promise<ScopeRuntime[]> {
  const runtimes: ScopeRuntime[] = []
  for (const scope of config.scopes) {
    const directory = scopeDirectory(config.directory, scope)
    await mkdir(directory, { recursive: true })
    const knowledgeExisted = await hasPeerKnowledge(directory)
    const knowledge = await loadPeerKnowledge(directory, sealingKey)
    if (!knowledgeExisted) {
      createdKnowledge.push(peersPath(directory))
    }
    // Write the record from the start, even when it is empty: that file is how a daemon
    // announces it owns the directory, and the server and `noonien compact` consult it
    // before deciding whether a collection without it is allowed.
    await knowledge.save()
    const backend = backendForDirectory(scope, directory)
    runtimes.push({
      scope,
      directory,
      replica: new ReplicaStore(directory, config.nodeId, undefined, backend),
      shardLog: config.gc ? new ShardLog(backend, config.nodeId, metrics) : undefined,
      knowledge,
      stable: new Map(),
      lastWatermark: undefined,
      absence: new Set(),
      graph: undefined,
      metricsCache: undefined,
      wantedBlobs: undefined,
      blobInFlight: new Set(),
    })
  }
  return runtimes
}

/** Watch every scope's owned shards when push-on-change is enabled. */
function watchOwnedShards(
  runtimes: readonly ScopeRuntime[],
  nodeId: string,
  onChange: () => void,
): Watcher[] {
  const watchers: Watcher[] = []
  for (const runtime of runtimes) {
    const watcher = watchDirectory(runtime.directory, nodeId, onChange)
    if (watcher !== undefined) {
      watchers.push(watcher)
    }
  }
  return watchers
}

/** Remove departed nodes' replicas and forget them in every scope's knowledge. */
async function departDeparted(
  runtimes: readonly ScopeRuntime[],
  departed: ReadonlySet<string>,
): Promise<void> {
  for (const runtime of runtimes) {
    await discardDeparted(runtime.directory, departed)
    for (const node of departed) {
      runtime.knowledge.depart(node)
    }
  }
}

/** Exchange the membership channel with its small peer sample. */
async function exchangeMembershipChannel(
  peers: readonly PeerEntry[],
  config: GossipConfig,
  random: () => number,
  transportFor: (address: string) => PeerTransport,
  membership: Membership,
  metrics: Metrics,
  log: (message: string) => void,
): Promise<void> {
  // Membership rides its own channel: a small sample exchanges the peer set,
  // so the data exchanges below carry none of it. A failure is surfaced like
  // a data exchange's, so a broken membership channel is not silent.
  const membershipPeers = selectPeers(peers, MEMBERSHIP_CHANNEL_PEERS, random, config.relay)
  const membershipResults = await Promise.allSettled(
    membershipPeers.map((peer) => syncMembership(transportFor(peer.address), membership)),
  )
  membershipResults.forEach((result, index) => {
    const peer = membershipPeers[index]
    if (peer !== undefined && !(result.status === "fulfilled" && result.value)) {
      metrics.counter(
        "noonien_gossip_membership_channel_failures_total",
        "Membership-channel exchanges that failed",
      )
      log(`membership gossip with ${peer.node} (${peer.address}) failed`)
    }
  })
}

function pruneTransports(transports: Map<string, PeerTransport>, membership: Membership): void {
  for (const address of [...transports.keys()]) {
    if (!membership.known().some((entry) => entry.address === address)) {
      transports.delete(address)
    }
  }
}

function peerCoveredScope(membership: Membership, scope: string, node: string): boolean {
  if (scope === "default") {
    return true
  }
  return (
    membership.capabilitiesOf(node)?.includes("scopes") === true &&
    membership.scopesOf(node)?.includes(scope) === true
  )
}

function recordPeerCoverage(
  runtime: ScopeRuntime,
  membership: Membership,
  scopePeers: readonly PeerEntry[],
  results: readonly PromiseSettledResult<SyncResult>[],
  local: readonly ShardSummary[],
  now: number,
): Set<string> {
  const covered = new Set<string>()
  const held = new Set(local.map((summary) => summary.node))
  results.forEach((result, index) => {
    const peer = scopePeers[index]
    if (
      peer !== undefined &&
      result.status === "fulfilled" &&
      result.value.ok &&
      peerCoveredScope(membership, runtime.scope, peer.node)
    ) {
      covered.add(peer.node)
      runtime.knowledge.record(
        peer.node,
        new Map([...result.value.shards].filter(([author]) => held.has(author))),
        now,
        {
          capabilities: membership.capabilitiesOf(peer.node),
          scopes: membership.scopesOf(peer.node),
        },
      )
    }
  })
  return covered
}

function publishReplicationGauges(
  metrics: Metrics,
  config: GossipConfig,
  membership: Membership,
  runtime: ScopeRuntime,
  local: readonly ShardSummary[],
  now: number,
  startedAt: number,
): void {
  // F21 per-scope replication gauges: lag in operations and clock skew per peer.
  const labels = { scope: runtime.scope }
  for (const name of [
    "noonien_gossip_sync_lag_ops",
    "noonien_gossip_sync_lag_seconds",
    "noonien_gossip_clock_skew_seconds",
  ]) {
    metrics.removeMatching(name, labels)
  }
  const localMaxByNode = new Map(local.map((summary) => [summary.node, summary.maxSeq]))
  for (const entry of membership.known()) {
    if (entry.node === config.nodeId) {
      continue
    }
    const frontier = runtime.knowledge.frontier(entry.node)
    let lag = 0
    for (const [author, maxSeq] of localMaxByNode) {
      const acked = frontier?.get(author) ?? -1
      lag += Math.max(0, maxSeq - acked)
    }
    metrics.gauge(
      "noonien_gossip_sync_lag_ops",
      "Per-peer replication lag in operations for this scope",
      lag,
      { scope: runtime.scope, node: entry.node },
    )
    const lastSuccess = membership.lastSuccessOf(entry.node)
    metrics.gauge(
      "noonien_gossip_sync_lag_seconds",
      "Seconds since the peer was last reached",
      Math.max(0, (now - (lastSuccess ?? startedAt)) / 1000),
      { scope: runtime.scope, node: entry.node },
    )
    metrics.gauge(
      "noonien_gossip_clock_skew_seconds",
      "Median RTT-adjusted clock skew against a peer",
      membership.clockSkewOf(entry.node) / 1000,
      { scope: runtime.scope, node: entry.node },
    )
  }
}

async function notifyWatermarkAdvance(
  config: GossipConfig,
  metrics: Metrics,
  runtime: ScopeRuntime,
): Promise<void> {
  // Sorted, so two rounds with the same content produce the same string and the hook
  // does not fire on an insertion-order change alone.
  const watermark = Object.fromEntries(
    [...runtime.stable.entries()].sort(([left], [right]) => compareStrings(left, right)),
  )
  const previous = runtime.lastWatermark
  runtime.lastWatermark = new Map(runtime.stable)
  // Only an advance: the stable watermark drops when a peer joins with no frontier yet
  // (an unknown shard reads as -1), and that is not new data to announce.
  if (config.hookUrl !== undefined && advancedWatermark(previous, runtime.lastWatermark)) {
    await notifyHook(
      config.hookUrl,
      {
        node: config.nodeId,
        watermark,
        ...(runtime.scope === "default" ? {} : { scope: runtime.scope }),
      },
      { metrics },
    )
  }
}

function addWantedAttachment(
  wanted: Map<string, { mime: string; name?: string | undefined }>,
  attachment: { readonly hash: string; readonly mime: string; readonly name?: string | undefined },
): void {
  if (wanted.has(attachment.hash)) {
    return
  }
  wanted.set(attachment.hash, {
    mime: attachment.mime,
    ...(attachment.name === undefined ? {} : { name: attachment.name }),
  })
}

function collectWantedBlobs(
  state: ReturnType<typeof foldState>,
): Map<string, { mime: string; name?: string | undefined }> {
  const wanted = new Map<string, { mime: string; name?: string | undefined }>()
  for (const byContent of state.metadataView().observations.values()) {
    for (const entry of byContent.values()) {
      for (const attachment of entry.attachments ?? []) {
        addWantedAttachment(wanted, attachment)
      }
    }
  }
  return wanted
}

async function hasLocalBlob(blobStore: BlobStore, hash: string): Promise<boolean> {
  try {
    return (await blobStore.get(hash)) !== undefined
  } catch {
    // A corrupt blob object is worse than a missing one: remove it and re-fetch.
    await blobStore.delete(hash).catch(() => false)
    return false
  }
}

function peerAdvertisesBlobs(membership: Membership, node: string, scope: string): boolean {
  if (membership.capabilitiesOf(node)?.includes("blobs") !== true) {
    return false
  }
  return scope === "default" || membership.scopesOf(node)?.includes(scope) === true
}

async function fetchBlobFromPeer(
  runtime: ScopeRuntime,
  peer: PeerEntry,
  hash: string,
  meta: { readonly mime: string; readonly name?: string | undefined },
  membership: Membership,
  transportFor: (address: string) => PeerTransport,
  blobStore: BlobStore,
): Promise<boolean> {
  if (!peerAdvertisesBlobs(membership, peer.node, runtime.scope)) {
    return false
  }
  const transport = transportFor(peer.address)
  if (transport.blob === undefined) {
    return false
  }
  try {
    const bytes = await transport.blob(hash, runtime.scope)
    const actual = sha256Hex(bytes)
    if (actual !== hash) {
      return false
    }
    await blobStore.put(bytes, meta.mime, meta.name)
    return true
  } catch {
    // try the next peer; retry on the next round if none had it yet
    return false
  }
}

/** Missing blobs fetched in parallel; bounded so eager pulls do not flood peers. */
const BLOB_FETCH_CONCURRENCY = 8

async function pullMissingBlobs(
  runtime: ScopeRuntime,
  scopePeers: readonly PeerEntry[],
  membership: Membership,
  transportFor: (address: string) => PeerTransport,
  blobStore: BlobStore,
  wanted: ReadonlyMap<string, { mime: string; name?: string | undefined }>,
  metrics?: Metrics,
): Promise<void> {
  const entries = [...wanted]
  const fetchOne = async ([hash, meta]: [
    string,
    { readonly mime: string; readonly name?: string | undefined },
  ]): Promise<boolean> => {
    if (await hasLocalBlob(blobStore, hash)) {
      return true
    }
    if (runtime.blobInFlight.has(hash)) {
      return false
    }
    runtime.blobInFlight.add(hash)
    try {
      metrics?.counter("noonien_gossip_blob_fetches_total", "Blob fetch attempts")
      for (const peer of scopePeers) {
        if (
          await fetchBlobFromPeer(runtime, peer, hash, meta, membership, transportFor, blobStore)
        ) {
          metrics?.counter("noonien_gossip_blob_pulled_total", "Blobs fetched from peers")
          return true
        }
      }
      return false
    } finally {
      runtime.blobInFlight.delete(hash)
    }
  }
  let remaining = 0
  for (let index = 0; index < entries.length; index += BLOB_FETCH_CONCURRENCY) {
    const batch = entries.slice(index, index + BLOB_FETCH_CONCURRENCY)
    const results = await Promise.all(batch.map(fetchOne))
    remaining += results.filter((fetched) => !fetched).length
  }
  metrics?.gauge(
    "noonien_gossip_blob_pending",
    "Missing attached blobs still awaiting fetch",
    remaining,
    { scope: runtime.scope },
  )
}

function canCollectBlobs(collectionState: ReturnType<typeof meshState> | undefined): boolean {
  return (
    collectionState !== undefined &&
    !collectionState.suspended &&
    collectionState.peers.every(
      (peer) => peer !== undefined && !exceedsLocal(peer, collectionState.local),
    )
  )
}

interface SyncScopeBlobsInput {
  readonly runtime: ScopeRuntime
  readonly scopePeers: readonly PeerEntry[]
  readonly membership: Membership
  readonly transportFor: (address: string) => PeerTransport
  readonly backendForDirectory: (scope: string, directory: string) => SyncBackend
  readonly env: NodeJS.ProcessEnv
  readonly collectionState: ReturnType<typeof meshState> | undefined
  readonly log: (message: string) => void
  readonly metrics?: Metrics | undefined
}

async function syncScopeBlobs(input: SyncScopeBlobsInput): Promise<void> {
  const { runtime } = input
  try {
    const ops = await runtime.replica.allOps()
    let state: ReturnType<typeof foldState> | undefined
    let wanted = runtime.wantedBlobs?.ops === ops ? runtime.wantedBlobs.wanted : undefined
    if (wanted === undefined) {
      state = foldState(ops)
      wanted = collectWantedBlobs(state)
      runtime.wantedBlobs = { ops, wanted }
    }
    const blobStore = new BlobStore(
      input.backendForDirectory(runtime.scope, runtime.directory),
      blobLimitsFromEnv(input.env),
    )
    if (wanted.size > 0) {
      await pullMissingBlobs(
        runtime,
        input.scopePeers,
        input.membership,
        input.transportFor,
        blobStore,
        wanted,
        input.metrics,
      )
    }
    if (canCollectBlobs(input.collectionState)) {
      state ??= foldState(ops)
      const removed = await blobStore.collect(new Set(referencedBlobHashes(state)))
      if (removed.length > 0) {
        input.log(`blob gc collected ${removed.length} blob(s) for scope ${runtime.scope}`)
      }
    }
  } catch (error) {
    input.log(`blob sync failed for scope ${runtime.scope}: ${describe(error)}`)
  }
}

async function runScopeMaintenance(
  environmentForScope: (scope: string) => NodeJS.ProcessEnv,
  graphForScope: (runtime: ScopeRuntime) => MemoryGraph,
  runtime: ScopeRuntime,
  metrics: Metrics,
  log: (message: string) => void,
): Promise<void> {
  const scopeEnv = environmentForScope(runtime.scope)
  const scopeGraph = graphForScope(runtime)
  try {
    await applyPendingPurgeMarkers(scopeEnv).catch(() => undefined)
    await enforceRetentionForGraph(scopeGraph, scopeEnv).catch(() => undefined)
  } catch (error) {
    log(`maintenance failed for scope ${runtime.scope}: ${describe(error)}`)
  }
  try {
    await publishScopeMetrics(metrics, scopeGraph, runtime)
  } catch (error) {
    log(`health metrics failed for scope ${runtime.scope}: ${describe(error)}`)
  }
}

function publishRoundMetrics(
  metrics: Metrics,
  started: number,
  bytesBefore: number,
  membership: Membership,
  totalShards: number,
  totalReplicated: number,
): void {
  metrics.gauge("noonien_gossip_shards", "Shards held locally", totalShards)
  metrics.gauge(
    "noonien_gossip_stable_shards",
    "Shards caught up on every contactable peer",
    totalReplicated,
  )
  metrics.gauge(
    "noonien_gossip_membership_size",
    "Peers known by membership",
    membership.known().length,
  )
  metrics.gauge("noonien_gossip_up", "Daemon is up", 1)
  metrics.gauge(
    "noonien_gossip_round_seconds",
    "Duration of the last anti-entropy round",
    (performance.now() - started) / 1000,
  )
  metrics.gauge(
    "noonien_gossip_round_bytes",
    "Bytes sent and received in the last round",
    Math.max(0, bytesMoved(metrics) - bytesBefore),
  )
}

interface ScopeRoundInput {
  readonly runtime: ScopeRuntime
  readonly runtimes: readonly ScopeRuntime[]
  readonly config: GossipConfig
  readonly env: NodeJS.ProcessEnv
  readonly membership: Membership
  readonly ignored: ReadonlySet<string>
  readonly sample: readonly PeerEntry[]
  readonly peers: readonly PeerEntry[]
  readonly metrics: Metrics
  readonly log: (message: string) => void
  readonly transportFor: (address: string) => PeerTransport
  readonly transports: Map<string, PeerTransport>
  readonly backendForDirectory: (scope: string, directory: string) => SyncBackend
  readonly environmentForScope: (scope: string) => NodeJS.ProcessEnv
  readonly graphForScope: (runtime: ScopeRuntime) => MemoryGraph
  readonly startedAt: number
}

interface ScopeRoundResult {
  readonly succeeded: number
  readonly shards: number
  readonly replicated: number
}

async function runScopeRound(input: ScopeRoundInput): Promise<ScopeRoundResult> {
  const { runtime } = input
  const scopePeers = input.sample.filter((peer) =>
    peerServesScope(input.membership, peer.node, runtime.scope),
  )
  const corruptReplicas = new Set(
    (await runtime.replica.corruptShards()).filter(
      (node) => !isOwnShardNode(input.config.nodeId, node),
    ),
  )
  if (corruptReplicas.size > 0) {
    input.log(
      `corrupt replica shard(s) in scope ${runtime.scope}; re-pulling from owners: ${[...corruptReplicas].join(", ")}`,
    )
  }
  const results = await exchangeWithSample({
    sample: scopePeers,
    transportFor: input.transportFor,
    replica: runtime.replica,
    membership: input.membership,
    config: input.config,
    ignored: input.ignored,
    metrics: input.metrics,
    log: input.log,
    scope: runtime.scope,
    ...(corruptReplicas.size === 0 ? {} : { forceReplace: corruptReplicas }),
  })
  pruneTransports(input.transports, input.membership)
  const now = Date.now()
  const local = await runtime.replica.list()
  const covered = recordPeerCoverage(runtime, input.membership, scopePeers, results, local, now)
  await runtime.knowledge.save()
  const remotes = stableRemotes(input.peers, input.membership, runtime.scope, runtime.knowledge)
  const replicated = fillStableWatermark(runtime.stable, local, remotes)
  publishReplicationGauges(
    input.metrics,
    input.config,
    input.membership,
    runtime,
    local,
    now,
    input.startedAt,
  )
  await notifyWatermarkAdvance(input.config, input.metrics, runtime)
  const collectionState = await collect({
    shardLog: runtime.shardLog,
    membership: input.membership,
    ignored: input.ignored,
    covered,
    knowledge: runtime.knowledge,
    now,
    startedAt: input.startedAt,
    metrics: input.metrics,
    log: input.log,
    local: new Map(local.map((summary) => [summary.node, summary.maxSeq])),
    forgetAfterMs: input.config.forgetAfterMs,
    absence: runtime.absence,
    inScope: (node) => peerServesScope(input.membership, node, runtime.scope),
    scope: runtime.scope,
    discardMembership: (node) =>
      !input.runtimes.some((other) => other !== runtime && other.knowledge.nodes().includes(node)),
  })
  // Retirement mutates the durable knowledge after the pre-collection save;
  // persist it before the round can end or crash.
  await runtime.knowledge.save()
  await syncScopeBlobs({
    runtime,
    scopePeers,
    membership: input.membership,
    transportFor: input.transportFor,
    backendForDirectory: input.backendForDirectory,
    env: input.env,
    collectionState,
    log: input.log,
    metrics: input.metrics,
  })
  await runScopeMaintenance(
    input.environmentForScope,
    input.graphForScope,
    runtime,
    input.metrics,
    input.log,
  )
  return {
    succeeded: results.filter((result) => result.status === "fulfilled" && result.value.ok).length,
    shards: local.length,
    replicated,
  }
}

/**
 * Start the gossip daemon: serve this node's shards and membership over HTTP,
 * reconcile with peers on a timer and on local shard changes, keep the peer set up
 * to date and, when {@link GossipConfig.gc}, collect the shard it authors. It
 * never authors graph operations and writes metadata only to its own shards for
 * recovery, compaction, retention and purge acknowledgements, never a peer's.
 */
export async function startGossip(
  source: NodeJS.ProcessEnv = process.env,
  options: StartOptions = {},
): Promise<GossipHandle> {
  migrateLegacySettings(source, { allowDefaultPath: source["XDG_CONFIG_HOME"] !== undefined })
  const env = loadSettingsSnapshot(source).env as NodeJS.ProcessEnv
  const config = loadGossipConfig(env)
  const tls = await loadTls(config, env)
  const metrics = new Metrics()
  const log = (message: string): void => {
    if (options.quiet !== true) {
      warn(message)
    }
  }

  // Node ids whose writes are forfeited: they neither block collection nor may
  // contribute. Revoked nodes are refused; departed ones are also discarded. A
  // node's own shards include its import, restore and daemon suffixes, which are
  // its writes too.
  const forbiddenPeers = new Set([...config.revoked, ...config.departed])
  const ignored = ignoredPeerNodes(forbiddenPeers)
  logTlsConfigWarnings(config, log)
  recordCertificateExpiry(metrics, config, tls, log)
  const membership = new Membership({
    self: { node: config.nodeId, address: config.advertise, version: Date.now() },
    suspectAfter: config.suspectAfter,
    deadAfter: config.deadAfter,
    deadRetryMs: config.deadRetryMs,
    membershipTtlMs: config.membershipTtlMs,
  })
  const transports = new Map<string, PeerTransport>()
  const transportFor = (address: string): PeerTransport => {
    const existing = transports.get(address)
    if (existing !== undefined) {
      return existing
    }
    const created = new HttpTransport(
      address,
      tls?.client,
      undefined,
      metrics,
      undefined,
      membership.self(),
    )
    transports.set(address, created)
    return created
  }

  await mkdir(config.directory, { recursive: true })
  const keyFile = nonEmptyTrimmed(env["NOONIEN_KEY_FILE"])
  const sealingKey = keyFile === undefined ? undefined : loadSealingKey(keyFile, env)
  const backendForDirectory = (scope: string, directory: string): SyncBackend => {
    const rawBackend = new FileBackend(directory)
    return sealingKey === undefined
      ? rawBackend
      : new SealedBackend(rawBackend, sealingKey, { scope })
  }
  // Every running daemon holds the store's shared lock for its lifetime, so
  // `noonien upgrade` refuses while it is live.
  const storeLock = await acquireStoreLock(config.directory, "shared")
  const createdKnowledge: string[] = []
  const removeNewKnowledge = async (): Promise<void> => {
    for (const path of createdKnowledge) {
      await rm(path, { force: true })
    }
  }
  let runtimes: ScopeRuntime[]
  try {
    runtimes = await initializeRuntimes(
      config,
      metrics,
      sealingKey,
      backendForDirectory,
      createdKnowledge,
    )
  } catch (error) {
    await removeNewKnowledge()
    await storeLock.release()
    throw error
  }
  const environmentForScope = (scope: string): NodeJS.ProcessEnv =>
    freezeResolvedEnv(
      markCliOverrides(
        {
          ...env,
          ["NOONIEN_DIR"]: config.directory,
          ["NOONIEN_SCOPE"]: scope,
          ["NOONIEN_NODE_ID"]: config.nodeId,
        },
        ["NOONIEN_DIR", "NOONIEN_SCOPE", "NOONIEN_NODE_ID"],
      ),
    )
  // One health graph per scope shares the replica's decoded operations instead of
  // decoding every shard a second time; its fold view is released after each refresh.
  const graphForScope = (runtime: ScopeRuntime): MemoryGraph => {
    if (runtime.graph === undefined) {
      const backend = backendForDirectory(runtime.scope, runtime.directory)
      runtime.graph = new MemoryGraph(
        new ReplicaOperationLog(runtime.replica, config.nodeId, backend),
        undefined,
        {
          env: environmentForScope(runtime.scope),
          sourceEnv: env,
          scope: runtime.scope,
        },
      )
    }
    return runtime.graph
  }
  const runtimeFor = (scope: string): ScopeRuntime | undefined =>
    runtimes.find((runtime) => runtime.scope === scope)
  const defaultRuntime = runtimeFor("default")
  // Discovery proposes; membership disposes. A `node@host:port` static seed is
  // operator intent and enters membership directly, while a bare address (a Tailscale
  // or DNS-SRV candidate) is probed on `/info` and adopted only if it answers — its id
  // comes from the answer, never from the discovery source. A device that does not run
  // `nooniend` therefore never becomes a member and never blocks collection.
  const candidates = new Candidates(config.intervalMs, config.deadRetryMs)
  const addSeeds = (found: readonly Seed[], seedStatic: boolean): void => {
    const pending: string[] = []
    for (const seed of found) {
      if (seed.node === undefined) {
        pending.push(seed.address)
      } else if (seedStatic && seed.node !== config.nodeId) {
        // A `node@host:port` seed is operator intent and enters membership directly — on
        // the first discovery only. A static list is a constant, and `seed` clears the
        // retention TTL's forgotten marker, so re-seeding it on every refresh would keep
        // reviving a peer the TTL retired; a refresh only adds candidates.
        membership.seed([{ node: seed.node, address: seed.address, version: 0 }])
      }
    }
    candidates.add(pending)
  }
  const discover = async (seedStatic: boolean): Promise<void> => {
    addSeeds(
      await collectSeeds({
        staticPeers: config.staticPeers,
        dnsSrvDomain: config.dnsSrvDomain,
        tailscale: config.tailscale,
        port: config.listenPort,
      }),
      seedStatic,
    )
  }
  await discover(true)
  let discoveredAt = Date.now()

  const random = seededRandom(config.nodeId)
  const startedAt = Date.now()
  let server: GossipServer
  const gossipOptions: GossipServerOptions = {
    host: config.listenHost,
    port: config.listenPort,
    tls: tls?.server,
    ...(defaultRuntime === undefined ? {} : { replica: defaultRuntime.replica }),
    scopeData: (scope) => {
      const runtime = runtimeFor(scope)
      if (runtime === undefined) {
        return undefined
      }
      return {
        replica: runtime.replica,
        watermark: () => Object.fromEntries(runtime.stable),
        knowledge: runtime.knowledge,
        backend: backendForDirectory(runtime.scope, runtime.directory),
      }
    },
    onOpsReceived: (scope, _name, ops) => {
      if (!ops.some((operation) => operation.type === "observation.attachment")) {
        return
      }
      const runtime = runtimeFor(scope)
      if (runtime === undefined) {
        return
      }
      const scopePeers = membership
        .contactable()
        .filter(
          (peer) => !forbiddenPeers.has(peer.node) && peerServesScope(membership, peer.node, scope),
        )
      void syncScopeBlobs({
        runtime,
        scopePeers,
        membership,
        transportFor,
        backendForDirectory,
        env,
        collectionState: undefined,
        log,
        metrics,
      })
    },
    scopes: config.scopes,
    capabilities: V2_CAPABILITIES,
    membership,
    metrics,
    refreshMetrics: async () => {
      for (const runtime of runtimes) {
        try {
          await publishScopeMetrics(metrics, graphForScope(runtime), runtime)
        } catch (error) {
          log(`health metrics refresh failed for scope ${runtime.scope}: ${describe(error)}`)
        }
      }
    },
    revoked: ignored,
    // A caller that is not a member yet is probed on `/info` before it joins, on the
    // same terms as a discovery candidate: its id comes from its own answer, and a host
    // that does not answer never becomes a member and never blocks collection.
    inboundCandidate: (address) => {
      candidates.retainKnown(membership.known(), config.nodeId)
      candidates.add([address])
    },
  }
  try {
    server = await startGossipServer(gossipOptions)
  } catch (error) {
    // Remove the knowledge records written before the listener opened when this daemon
    // created them, so a failed start does not keep claiming ownership of the store.
    await removeNewKnowledge()
    await storeLock.release()
    throw error
  }

  const localSync = await startLocalSyncServer(gossipOptions, config.scopes, env).catch(
    async (error: unknown) => {
      await server.close()
      await removeNewKnowledge()
      await storeLock.release()
      throw error
    },
  )

  let running = false
  let pending = false
  // The last triggered round, so `close` can let an in-flight write finish before
  // the caller removes the directory.
  let inFlight: Promise<unknown> = Promise.resolve()
  const runRound = async (): Promise<number> => {
    const started = performance.now()
    const bytesBefore = bytesMoved(metrics)
    metrics.counter("noonien_gossip_rounds_total", "Anti-entropy rounds")
    await departDeparted(runtimes, config.departed)
    const roundAt = Date.now()
    candidates.retainKnown(membership.known(), config.nodeId)
    if (config.discoverIntervalMs > 0 && roundAt - discoveredAt >= config.discoverIntervalMs) {
      discoveredAt = roundAt
      await discover(false)
    }
    await resolveSeeds(candidates, config.nodeId, membership, transportFor, roundAt)
    membership.prune()
    const peers = membership.contactable().filter((peer) => !forbiddenPeers.has(peer.node))
    const sample = selectPeers(peers, config.fanout, random, config.relay)
    metrics.gauge("noonien_gossip_links", "Peers contacted in the last round", sample.length)
    metrics.gauge(
      "noonien_gossip_fanout",
      "Configured anti-entropy fanout (0 = every peer)",
      config.fanout,
    )
    if (config.channels) {
      await exchangeMembershipChannel(peers, config, random, transportFor, membership, metrics, log)
    }
    let totalSucceeded = 0
    let totalShards = 0
    let totalReplicated = 0
    for (const runtime of runtimes) {
      const result = await runScopeRound({
        runtime,
        runtimes,
        config,
        env,
        membership,
        ignored,
        sample,
        peers,
        metrics,
        log,
        transportFor,
        transports,
        backendForDirectory,
        environmentForScope,
        graphForScope,
        startedAt,
      })
      totalSucceeded += result.succeeded
      totalShards += result.shards
      totalReplicated += result.replicated
    }
    publishRoundMetrics(metrics, started, bytesBefore, membership, totalShards, totalReplicated)
    return totalSucceeded
  }
  const syncOnce = (): Promise<number> => {
    if (running) {
      // A change during a round is not lost and does not wait for the next
      // interval: it queues exactly one more round, drained by the running one.
      pending = true
      return inFlight.then(() => 0)
    }
    const task = (async (): Promise<number> => {
      running = true
      try {
        let succeeded = await runRound()
        while (pending) {
          pending = false
          succeeded = await runRound()
        }
        return succeeded
      } finally {
        running = false
      }
    })()
    // Track every round, including a direct syncOnce call, so close() awaits it.
    inFlight = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }
  const trigger = (): void => {
    void syncOnce().catch((error: unknown) => {
      log(`sync round failed: ${describe(error)}`)
    })
  }

  // Push on change watches every owned shard of every scope (base plus the F5
  // own suffixes), so writing a replica from a peer does not feed back into a round.
  const watchers = config.push ? watchOwnedShards(runtimes, config.nodeId, trigger) : []
  const timer = setInterval(trigger, config.intervalMs)
  log(
    `node ${config.nodeId} listening on ${config.listenHost}:${config.listenPort} (advertise ${config.advertise})`,
  )
  trigger()

  return {
    url: server.url,
    nodeId: config.nodeId,
    syncOnce,
    close: async (): Promise<void> => {
      clearInterval(timer)
      for (const watcher of watchers) {
        watcher.close()
      }
      // Let a round that is already running finish writing before the directory is
      // removed or the process exits.
      await inFlight
      await localSync?.close()
      await server.close()
      for (const runtime of runtimes) {
        await runtime.knowledge.save()
      }
      await storeLock.release()
    },
  }
}

/** Parse `host:port` for the local loopback listener; non-loopback hosts are refused. */
function parseLocalListen(raw: string | undefined): {
  readonly host: string
  readonly port: number
} {
  const value = nonEmptyTrimmed(raw)
  if (value === undefined) {
    return { host: "127.0.0.1", port: 0 }
  }
  const index = value.lastIndexOf(":")
  if (index <= 0) {
    throw new Error(`daemon.local.listen must be host:port, got ${JSON.stringify(value)}`)
  }
  const host = value.slice(0, index).replace(/^\[|\]$/g, "")
  const rawPort = value.slice(index + 1)
  const port = Number(rawPort)
  if (!/^\d+$/.test(rawPort) || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`daemon.local.listen has an invalid port in ${JSON.stringify(value)}`)
  }
  if (!isLoopbackHost(host)) {
    throw new Error(`daemon.local.listen must bind a loopback address, not ${JSON.stringify(host)}`)
  }
  return { host, port }
}

/**
 * F21: loopback-only `/sync` listener with a per-start random token, its runtime
 * file kept outside the store (0700/0600).
 */
async function startLocalSyncServer(
  gossipOptions: GossipServerOptions,
  scopes: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<
  | {
      readonly url: string
      close(): Promise<void>
    }
  | undefined
> {
  if (!parseFlag(env["NOONIEND_LOCAL_STATUS"], true, "daemon.local.status")) {
    return undefined
  }
  const listen = parseLocalListen(env["NOONIEND_LOCAL_LISTEN"])
  const token = randomBytes(24).toString("hex")
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const url = new URL(request.url ?? "/", "http://localhost")
    if (url.pathname !== "/sync") {
      sendJsonResponse(response, 404, { error: "not found" })
      return
    }
    const provided = request.headers["x-noonien-local-token"]
    if (typeof provided !== "string" || provided !== token) {
      sendJsonResponse(response, 403, { error: "invalid local token" })
      return
    }
    if (request.method !== "GET") {
      sendJsonResponse(response, 405, { error: "method not allowed" })
      return
    }
    const scope = url.searchParams.get("scope") ?? "default"
    if (!scopes.includes(scope)) {
      sendJsonResponse(response, 403, { error: `scope ${scope} is not served by this node` })
      return
    }
    const data = scopeDataFor(gossipOptions, scope)
    if (data === undefined) {
      sendJsonResponse(response, 403, { error: `scope ${scope} is not available on this node` })
      return
    }
    void buildSyncView(gossipOptions, scope, data)
      .then((view) => sendJsonResponse(response, 200, { ...view, now: Date.now() }))
      .catch(() => sendJsonResponse(response, 500, { error: "internal error" }))
  })
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(listen.port, listen.host, () => resolve())
  })
  const address = server.address() as AddressInfo
  const host = listen.host.includes(":") ? `[${listen.host}]` : listen.host
  const url = `http://${host}:${address.port}`
  const stateFile = defaultLocalStateFile(env)
  const runtime: DaemonRuntimeFile = {
    url,
    token,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    scopes,
  }
  try {
    await mkdir(dirname(stateFile), { recursive: true, mode: 0o700 })
    await writeFileAtomic(stateFile, `${JSON.stringify(runtime, null, 2)}\n`, { mode: 0o600 })
  } catch (error) {
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
    throw error
  }
  return {
    url,
    close: async (): Promise<void> => {
      await unlink(stateFile).catch(() => undefined)
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
    },
  }
}

/** Recompute time-dependent health and quota metrics for one scope on demand. */
async function publishScopeMetrics(
  metrics: Metrics,
  graph: MemoryGraph,
  runtime: ScopeRuntime,
): Promise<void> {
  const scope = runtime.scope
  const now = Date.now()
  const ops = await graph.readOperations()
  let cached = runtime.metricsCache
  if (cached === undefined || cached.ops !== ops || now - cached.at >= HEALTH_METRICS_TTL_MS) {
    const view = await graph.readView()
    const health = await healthFor(graph, { view })
    const quota = await quotaUsage(graph, { view })
    cached = { ops, at: now, health, quota }
    runtime.metricsCache = cached
  }
  // Release the fold and materialized graph after each refresh; the next TTL hit or
  // next round reuses the replica's shared operation objects.
  graph.releaseViewCache()
  const { health, quota } = cached
  publishOperationalMetrics(metrics, health, quota, scope)
}

/** The bytes sent and received so far, from the transport counters. */
function bytesMoved(metrics: Metrics): number {
  const values = metrics.snapshot()
  return (values[BYTES_SENT_METRIC] ?? 0) + (values[BYTES_RECEIVED_METRIC] ?? 0)
}

/**
 * True when a shard's stable watermark is higher than it was a round ago. A shard the
 * previous round did not hold counts as an advance (it is new data); a lower value does
 * not, so the hook never announces a regression.
 */
export function advancedWatermark(
  previous: ReadonlyMap<string, number> | undefined,
  current: ReadonlyMap<string, number>,
): boolean {
  if (previous === undefined) {
    return false
  }
  for (const [node, seq] of current) {
    if (seq > (previous.get(node) ?? Number.NEGATIVE_INFINITY)) {
      return true
    }
  }
  return false
}

/**
 * Fill the stable watermark: the minimum high-water mark per shard across the
 * local replica and every contactable peer (each contributing its last observed
 * map, or nothing when never contacted). A peer that does not hold a shard counts
 * as -1, so a shard is only "stable" once everyone has it; with no peer nothing
 * is confirmed. Returns how many shards are caught up.
 */
/** The last observed frontier of every contactable peer in a scope, including unsampled ones. */
export function stableRemotes(
  peers: readonly { readonly node: string }[],
  membership: Membership,
  scope: string,
  knowledge: { frontier(node: string): ReadonlyMap<string, number> | undefined },
): readonly ReadonlyMap<string, number>[] {
  return peers
    .filter((peer) => peerServesScope(membership, peer.node, scope))
    .map((peer) => knowledge.frontier(peer.node) ?? EMPTY_SHARDS)
}

export function fillStableWatermark(
  target: Map<string, number>,
  local: readonly ShardSummary[],
  remotes: readonly ReadonlyMap<string, number>[],
): number {
  target.clear()
  const hasPeers = remotes.length > 0
  let replicated = 0
  for (const shard of local) {
    let minimum = hasPeers ? shard.maxSeq : -1
    for (const remote of remotes) {
      minimum = Math.min(minimum, remote.get(shard.node) ?? -1)
    }
    target.set(shard.node, minimum)
    if (hasPeers && minimum === shard.maxSeq) {
      replicated += 1
    }
  }
  return replicated
}

/**
 * Remove the replica of a departed node. Explicit and destructive: the operator has
 * decided the node will not come back and its writes are forfeited — the only thing
 * that frees a collection blocked on an absent node.
 */
async function discardDeparted(directory: string, departed: ReadonlySet<string>): Promise<void> {
  for (const node of departed) {
    if (!isSafeNodeId(node)) {
      continue
    }
    for (const variant of ownShardNodes(node)) {
      await rm(join(directory, shardName(variant)), { force: true })
    }
  }
}

interface CollectInput {
  readonly shardLog: ShardLog | undefined
  readonly membership: Membership
  readonly ignored: ReadonlySet<string>
  /** Peers exchanged with successfully this round, whose writes are merged locally. */
  readonly covered: ReadonlySet<string>
  readonly knowledge: PeerKnowledge
  readonly now: number
  readonly startedAt: number
  readonly metrics: Metrics
  readonly log: (message: string) => void
  /** The local replica's per-author high-water marks, to judge a peer's frontier against. */
  readonly local: Frontier
  /** Seconds of silence after which a peer is retired; `0` never retires. */
  readonly forgetAfterMs: number
  /** The peers with an `absent_seconds` series, carried across rounds so stale ones are removed. */
  readonly absence: Set<string>
  /** F5: a peer is in this scope's gate only when it can participate in the scope. */
  readonly inScope?: ((node: string) => boolean) | undefined
  readonly scope?: string | undefined
  /** Whether a retired peer may leave the shared membership (see RetireInput). */
  readonly discardMembership?: ((node: string) => boolean) | undefined
}

/**
 * Retire the peers nothing has heard from for the window: materialise what they
 * protect, then drop their live record so it stops costing a round.
 *
 * Materialising is the whole point of the policy — bounding the durable metadata must
 * never weaken the gate — so a peer is retired into exactly the statement it was
 * making (`docs/plan.md` — *Bounded retention*):
 *
 * - **accounted for** (its frontier is a subset of our high-water marks): its frontier
 *   is merged into the retired frontier, one elementwise maximum per author. The
 *   per-element decisions are unchanged, and the storage becomes one map bounded by
 *   the shards this node holds instead of one map per peer;
 * - **not accounted for** (it claims operations we cannot read): its frontier is not
 *   something we can verify, so it is replaced by a durable **blanket** — the same "it
 *   could hold anything" the gate already applied to it, now stated once instead of
 *   carried as an unverifiable map;
 * - **no record at all** (never reached): left alone, because there is nothing to
 *   materialise. The gate needs no blank for it either — {@link meshState} reads a
 *   never-reached peer as holding nothing this node pushed — so it gates nothing until
 *   it exchanges, at which point its own frontier gates it properly.
 *
 * Retiring also takes the node out of membership: its protection is durable now, and
 * the entry would keep a peer whose live record is gone in the peer set — contacted every
 * round, and counted as retained — for nothing.
 */
export function retireSilentPeers(input: RetireInput): void {
  if (input.forgetAfterMs <= 0) {
    return
  }
  for (const node of input.knowledge.nodes()) {
    const lastSeen = input.knowledge.lastSeen(node)
    if (lastSeen === undefined || input.now - lastSeen < input.forgetAfterMs) {
      continue
    }
    const frontier = withoutForfeited(
      input.knowledge.frontier(node) ?? EMPTY_SHARDS,
      input.forfeited,
    )
    if (exceedsLocal(frontier, input.local)) {
      input.knowledge.blanket(node)
      input.metrics?.counter(
        "noonien_gossip_retired_unaccounted_total",
        "Peers retired whose frontier could not be verified",
      )
      input.log?.(
        `retired ${node} with a blanket: it holds operations this node lacks, so it keeps blocking collection`,
      )
    } else {
      input.knowledge.retire(frontier)
      input.metrics?.counter("noonien_gossip_retired_total", "Peers retired into the frontier")
      input.log?.(`retired ${node} into the retired frontier`)
    }
    input.knowledge.forget(node)
    if (input.discardMembership?.(node) ?? true) {
      input.membership.discard(node)
    }
  }
}

/** What a retirement reads and writes: the durable record, membership and our marks. */
export interface RetireInput {
  readonly knowledge: PeerKnowledge
  readonly membership: Membership
  /** This node's per-author high-water marks, to judge a frontier against. */
  readonly local: Frontier
  readonly now: number
  /** Seconds of silence after which a peer is retired; `0` never retires. */
  readonly forgetAfterMs: number
  /**
   * Node ids whose writes are forfeited (`daemon.revoked` / `daemon.departed`). Their author
   * entries are dropped before the frontier is judged — see {@link withoutForfeited} —
   * or a forfeited node would make every other peer look unaccounted and blanket the mesh.
   */
  readonly forfeited: ReadonlySet<string>
  /**
   * Whether a retired peer may be discarded from the shared membership; defaults to
   * discarding it. A multi-scope daemon passes a predicate that keeps a peer still
   * live in another scope, so one scope's silence cannot drop its active membership.
   */
  readonly discardMembership?: ((node: string) => boolean) | undefined
  readonly metrics?: Metrics
  readonly log?: (message: string) => void
}

/**
 * Collect the shard this node authors, gated per element on what the peers off the
 * mesh could still hold.
 *
 * A tombstone may be dropped when no off-mesh peer could hold an unseen operation
 * on its element that it is *causally aware of*: a peer contests an element only
 * after folding it, so a peer that never folded the element can only mint a
 * coincident one, a concurrent genesis the fold decides — an element that
 * appeared while that peer was already away is collectable at once. A reachable peer
 * the round did not exchange with suspends collection entirely, since it may hold
 * writes this node has not pulled. The off-mesh peers' frontiers are durable, so a
 * machine gone for a year keeps blocking only the elements it knew; the gating set is
 * the membership's known and forgotten peers **plus every peer ever exchanged with**,
 * so a membership drop cannot silently unblock a deletion. How long each peer has been
 * away and how many elements stay frozen are published as metrics. A retained peer this
 * node has **never exchanged with** gates nothing: it holds nothing this node pushed, and
 * the authors of anything it can answer causally gate for themselves (`meshState`).
 */
async function collect(input: CollectInput): Promise<ReturnType<typeof meshState>> {
  // Retire before the sets below are computed: a retired peer is no longer a live
  // participant, and its protection already lives in the durable forms the gate reads.
  retireSilentPeers({
    knowledge: input.knowledge,
    membership: input.membership,
    local: input.local,
    now: input.now,
    forgetAfterMs: input.forgetAfterMs,
    forfeited: input.ignored,
    ...(input.discardMembership === undefined
      ? {}
      : { discardMembership: input.discardMembership }),
    metrics: input.metrics,
    log: input.log,
  })
  const inScope = input.inScope ?? (() => true)
  const retained = retainedPeers(input.membership.retainedNodes(), input.knowledge.nodes()).filter(
    inScope,
  )
  const blockers = retained.filter((node) => !input.ignored.has(node))
  const pending = blockers.filter((node) => !input.covered.has(node))
  const known = new Set(
    input.membership
      .known()
      .map((entry) => entry.node)
      .filter(inScope),
  )
  const reachable = (node: string) => known.has(node) && input.membership.healthOf(node) !== "dead"
  // Forfeited authors are dropped from every frontier the gate reads, so a revoked or
  // departed node stops holding the collection back through the peers that hold its
  // replica (see `withoutForfeited`). Its own blanket is forfeited with it, since the
  // operator declared its writes expendable.
  const blankets = input.knowledge.blanketCount(input.ignored)
  const state = meshState({
    pending,
    reachable,
    frontier: (node) => {
      const frontier = input.knowledge.frontier(node)
      return frontier === undefined ? undefined : withoutForfeited(frontier, input.ignored)
    },
    retired: withoutForfeited(input.knowledge.retiredFrontier(), input.ignored),
    blanket: blankets > 0,
    local: input.local,
    // The gate asks the placement source which replicas can contest an element;
    // full replication answers with the whole retained membership.
    placement: fullMeshPlacement,
  })
  input.metrics.gauge(
    "noonien_gossip_retained_peers",
    "Peers whose knowledge still gates collection",
    retained.length,
  )
  input.metrics.gauge(
    "noonien_gossip_unreached_peers",
    "Retained peers never exchanged with, whose ignorance gates no collection",
    pending.filter((node) => !reachable(node) && input.knowledge.frontier(node) === undefined)
      .length,
  )
  input.metrics.gauge(
    "noonien_gossip_retired_authors",
    "Authors whose thresholds survive in the retired frontier",
    input.knowledge.retiredFrontier().size,
  )
  input.metrics.gauge(
    "noonien_gossip_blankets",
    "Durable blankets in force (a retired peer that could hold anything)",
    blankets,
  )
  publishAbsence(input, blockers)
  if (input.shardLog === undefined) {
    return state
  }
  try {
    const result = await input.shardLog.gc(collectionGuard(state))
    input.metrics.gauge(
      "noonien_gossip_frozen_elements",
      "Deleted elements kept because a peer off the mesh may still contest them",
      result.frozen,
    )
  } catch (error) {
    input.log(`gc failed: ${describe(error)}`)
  }
  return state
}

/** Publish, per retained peer, how long it has been away, and how many are absent. */
function publishAbsence(input: CollectInput, retained: readonly string[]): void {
  const current = new Set(retained)
  // A peer no longer retained must not keep a series in `/metrics` forever.
  for (const node of input.absence) {
    if (!current.has(node)) {
      input.metrics.remove("noonien_gossip_absent_seconds", { node })
    }
  }
  input.absence.clear()
  let absent = 0
  for (const node of retained) {
    input.absence.add(node)
    const away = !input.covered.has(node)
    if (away) {
      absent += 1
    }
    const lastSeen = input.knowledge.lastSeen(node) ?? input.startedAt
    input.metrics.gauge(
      "noonien_gossip_absent_seconds",
      "Seconds since the last successful exchange with a peer",
      away ? Math.max(0, (input.now - lastSeen) / 1000) : 0,
      { node },
    )
  }
  input.metrics.gauge(
    "noonien_gossip_absent_nodes",
    "Peers not exchanged with in the last round",
    absent,
  )
}

/**
 * Probe the candidates whose next attempt is due at `now`. A candidate that answers
 * `/info` joins membership as an authoritative entry — its id comes from its own
 * answer, not from the discovery source — and leaves the candidate set; one that does
 * not answer is backed off. A candidate that never runs `nooniend` is therefore never a
 * member and never blocks collection, while a node that comes up is adopted on its next
 * due probe. Probes run in bounded parallel batches, so an unreachable address does not
 * delay the round and a candidate flood cannot open every probe at once.
 */
async function resolveSeeds(
  candidates: Candidates,
  selfNode: string,
  membership: Membership,
  transportFor: (address: string) => PeerTransport,
  now: number,
): Promise<void> {
  const due = candidates.due(now)
  if (due.length === 0) {
    return
  }
  for (let index = 0; index < due.length; index += CONCURRENT_PEERS) {
    const batch = due.slice(index, index + CONCURRENT_PEERS)
    await Promise.allSettled(
      batch.map(async (address) => {
        try {
          const info = await transportFor(address).info()
          if (info.node !== selfNode) {
            const knownAddress = membership.addressOf(info.node)
            if (knownAddress !== undefined && knownAddress !== address) {
              // A candidate cannot move an existing peer to a different address.
              candidates.failed(address, now)
              return
            }
            membership.merge(
              [
                {
                  node: info.node,
                  address,
                  version: info.version,
                  capabilities: info.capabilities,
                  ...(info.scopes === undefined ? {} : { scopes: info.scopes }),
                },
              ],
              true,
            )
          }
          candidates.adopted(address, info.node)
        } catch {
          candidates.failed(address, now)
        }
      }),
    )
  }
}

function watchDirectory(
  directory: string,
  nodeId: string,
  onChange: () => void,
): Watcher | undefined {
  try {
    let debounce: NodeJS.Timeout | undefined
    const watcher: FSWatcher = watch(directory, (_event, changed) => {
      if (changed !== null && !isOwnShardFile(nodeId, String(changed))) {
        return
      }
      if (debounce !== undefined) {
        clearTimeout(debounce)
      }
      debounce = setTimeout(onChange, 250)
    })
    watcher.on("error", () => undefined)
    return {
      close: () => {
        if (debounce !== undefined) {
          clearTimeout(debounce)
        }
        watcher.close()
      },
    }
  } catch {
    return undefined
  }
}

async function loadTls(config: GossipConfig, env: NodeJS.ProcessEnv): Promise<Tls | undefined> {
  if (config.tls === undefined) {
    return undefined
  }
  const { cert, key, ca } = await loadTlsCredentials(
    {
      cert: config.tls.cert,
      key: config.tls.key,
      ...(config.tls.ca === undefined ? {} : { ca: config.tls.ca }),
    },
    env,
  )
  try {
    assertCertificateNodeId(cert)
  } catch (error) {
    if (error instanceof Error && /not a safe node id/.test(error.message)) {
      throw error
    }
  }
  return {
    server: {
      cert,
      key,
      ca,
      requireClient: config.tls.requireClient,
      minVersion: config.tlsPolicy.minVersion,
      ...(config.tlsPolicy.ciphers === undefined ? {} : { ciphers: config.tlsPolicy.ciphers }),
    },
    // Always verify the peer's certificate. Without a configured CA the system trust
    // store applies; accepting any certificate would silently downgrade the very
    // channel that authenticates the mesh (MITM).
    client: {
      cert,
      key,
      ca,
      rejectUnauthorized: true,
      minVersion: config.tlsPolicy.minVersion,
      ...(config.tlsPolicy.ciphers === undefined ? {} : { ciphers: config.tlsPolicy.ciphers }),
    },
  }
}
