// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe } from "../diagnostics.js"
import { maxGeneration } from "../graph/operations.js"
import { isOwnShardNode, ownShardNodes } from "../layout.js"
import {
  computeDigest,
  differingBuckets,
  rebuildRemoteState,
  stateByNode,
  supportsDigest,
} from "./digest.js"
import type { Membership } from "./membership.js"
import {
  hasCapability,
  type PeerInfoDto,
  SCOPES_CAPABILITY,
  type ShardSummaryDto,
  SNAPSHOTS_CAPABILITY,
} from "./protocol.js"
import type { ReplicaStore } from "./replica.js"
import { type FetchedSnapshot, type PeerTransport, UnreachableError } from "./transport.js"
import type { PeerEntry, ShardState } from "./types.js"

export interface SyncResult {
  readonly ok: boolean
  readonly pulled: number
  readonly pushed: number
  /** The peer's per-shard high-water marks, for the caller's stable-watermark view. */
  readonly shards: ReadonlyMap<string, number>
  readonly error: string | undefined
}

export interface SyncOptions {
  /**
   * Fetch and merge the peer's full membership list. `false` when membership is
   * gossiped on its own channel, so the data exchange carries no peer-set
   * metadata; the peer's own entry is still learned from its `/info`.
   */
  readonly membership?: boolean
  /**
   * Shard count at or above which the compact digest replaces the full shard
   * list. Below it the plain list is cheaper, so it is the default.
   */
  readonly digestMinShards?: number
  /** Called when the digest path was used, for the daemon's metrics. */
  readonly onDigest?: () => void
  /** Node ids whose shards are never pulled — a revoked or departed peer's replica. */
  readonly ignored?: ReadonlySet<string>
  /** F5 scope to exchange; absent means the default scope (the v1 wire shape). */
  readonly scope?: string | undefined
  /** F12: replica shards detected as corrupt, to replace fully ignoring max seq. */
  readonly forceReplace?: ReadonlySet<string> | undefined
}

interface ReconcileInput {
  readonly transport: PeerTransport
  readonly replica: ReplicaStore
  readonly local: ReadonlyMap<string, ShardState>
  readonly remote: ReadonlyMap<string, ShardState>
  readonly ignored: ReadonlySet<string> | undefined
  readonly scope?: string | undefined
  readonly forceReplace?: ReadonlySet<string> | undefined
  readonly snapshots?: boolean | undefined
}

interface Exchange {
  readonly pulled: number
  readonly pushed: number
}

/**
 * True when the local replica of a shard is a **new generation** the peer has not
 * adopted: its replica still holds the pre-compaction content, so the owner must not
 * push it a delta (which would carry the `shard.compact` metadata and strand the
 * operations the compaction dropped); the peer replaces the whole shard on its own
 * round. A peer with no replica yet (`maxSeq < 0`) is never superseded.
 */
function isSuperseded(local: ShardState, remote: ShardState): boolean {
  return remote.maxSeq >= 0 && remote.generation < local.generation
}

/**
 * What the peer holds after a successful exchange, as a per-shard high-water mark
 * (the knowledge frontier the daemon records). The peer's own report predates the
 * exchange, so for the shard this node authors the entry is raised to this node's
 * local high-water mark when the exchange delivered it that shard — a superseded
 * replica is excluded, because then the owner pushes nothing and the peer adopts the
 * current shard on its own round. Without this, a peer that goes away right after
 * being pushed would look like it never folded the element.
 */
function peerKnowledge(
  replica: ReplicaStore,
  local: ReadonlyMap<string, ShardState>,
  remote: ReadonlyMap<string, ShardState>,
): Map<string, number> {
  const shards = new Map([...remote].map(([node, state]) => [node, state.maxSeq]))
  for (const node of ownShardNodes(replica.ownNode)) {
    const own = local.get(node)
    if (own === undefined) {
      continue
    }
    const reported = remote.get(node) ?? { maxSeq: -1, generation: 0 }
    if (!isSuperseded(own, reported)) {
      shards.set(node, Math.max(shards.get(node) ?? -1, own.maxSeq))
    }
  }
  return shards
}

/**
 * Reconcile every shard with one peer by comparing per-shard high-water marks.
 * A node only ever pushes the shard it authors; for every other shard it pulls
 * the missing delta. Membership is merged on the way (unless the channels are
 * split) and the peer's reachability is updated from the outcome. Relay comes
 * for free: a node serves any replica it holds, so a third node's shard reaches
 * the others by being pulled through it. A node's own shard is only ever
 * recovered from a peer's replica (adopting a newer compacted generation, while
 * preserving newer local operations), never overwritten by a peer's stale copy.
 *
 * Above {@link SyncOptions.digestMinShards} the peer's shard set is compared
 * through a fixed-size digest (when the peer advertises it) and only the
 * differing buckets are fetched, so a large mesh exchanges O(buckets) metadata
 * per round instead of one summary per shard; below it — and with a peer that
 * cannot digest — the plain `/shards` list is used unchanged.
 */
export async function syncWith(
  peer: PeerEntry,
  transport: PeerTransport,
  replica: ReplicaStore,
  membership: Membership,
  options: SyncOptions = {},
): Promise<SyncResult> {
  try {
    const t0 = Date.now()
    const info = await transport.info()
    const t1 = Date.now()
    if (info.node !== peer.node) {
      // The address serves a different node than the entry claimed: the entry is
      // spoofed or stale, so drop it rather than trust it.
      membership.drop(peer.node)
      return {
        ok: false,
        pulled: 0,
        pushed: 0,
        shards: new Map(),
        error: `peer at ${transport.address} is ${info.node}, not ${peer.node}`,
      }
    }
    if (info.now !== undefined) {
      membership.sampleClock(info.node, info.now, t0, t1)
    }
    membership.merge(
      [
        {
          node: info.node,
          address: transport.address,
          version: info.version,
          capabilities: info.capabilities,
          ...(info.scopes === undefined ? {} : { scopes: info.scopes }),
        },
      ],
      true,
    )
    const scope = options.scope ?? "default"
    if (scope !== "default") {
      const advertised = info.scopes ?? []
      if (!hasCapability(info, SCOPES_CAPABILITY) || !advertised.includes(scope)) {
        // The peer does not serve this scope: it is absent from the scope's gate,
        // not a failed exchange.
        membership.recordSuccess(peer.node)
        return {
          ok: true,
          pulled: 0,
          pushed: 0,
          shards: new Map(),
          error: undefined,
        }
      }
    }
    if (options.membership !== false) {
      membership.merge(await transport.membership())
    }
    const localSummaries = await replica.list()
    const local = stateByNode(localSummaries)
    const remote = await remoteStates(transport, info, local, localSummaries, {
      ...options,
      scope,
    })
    const exchange = await reconcile({
      transport,
      replica,
      local,
      remote,
      ignored: options.ignored,
      scope,
      ...(options.forceReplace === undefined ? {} : { forceReplace: options.forceReplace }),
      snapshots: hasCapability(info, SNAPSHOTS_CAPABILITY),
    })
    membership.recordSuccess(peer.node)
    return {
      ok: true,
      ...exchange,
      shards: peerKnowledge(replica, local, remote),
      error: undefined,
    }
  } catch (error) {
    // Only a failed connection counts against liveness. An HTTP status, a schema
    // mismatch or a rejected push mean the peer answered, so it stays alive and
    // the error is surfaced for the operator to see.
    if (error instanceof UnreachableError) {
      membership.recordFailure(peer.node)
    } else {
      membership.recordSuccess(peer.node)
    }
    return {
      ok: false,
      pulled: 0,
      pushed: 0,
      shards: new Map(),
      error: describe(error),
    }
  }
}

/**
 * Gossip membership with one peer on the dedicated channel: fetch and merge its
 * peer set, nothing else. Used when the channels are split, so the data
 * anti-entropy no longer carries the full peer list on every exchange. Liveness
 * is left to the data channel, which contacts the mesh and records it, so a
 * membership-only fetch never counts twice.
 */
export async function syncMembership(
  transport: PeerTransport,
  membership: Membership,
): Promise<boolean> {
  try {
    membership.merge(await transport.membership())
    return true
  } catch {
    return false
  }
}

/** The peer's shard states, via the full list or the compact digest. */
async function remoteStates(
  transport: PeerTransport,
  info: PeerInfoDto,
  local: ReadonlyMap<string, ShardState>,
  localSummaries: readonly ShardSummaryDto[],
  options: SyncOptions,
): Promise<Map<string, ShardState>> {
  const threshold = options.digestMinShards ?? Number.POSITIVE_INFINITY
  if (!supportsDigest(info) || localSummaries.length < threshold) {
    return stateByNode(await transport.shards(options.scope))
  }
  const localDigest = computeDigest(localSummaries)
  const remoteDigest = await transport.digest(options.scope)
  options.onDigest?.()
  if (remoteDigest.root === localDigest.root) {
    // The two shard sets agree: the peer's state is the local one, so no list is
    // exchanged at all.
    return new Map(local)
  }
  const differing = differingBuckets(localDigest, remoteDigest)
  return rebuildRemoteState(
    local,
    differing,
    await transport.digestBuckets(differing, options.scope),
  )
}

/**
 * Shards reconciled at the same time. A peer may advertise up to the list ceiling
 * of shards, so this is both the speed-up — a fresh node pulls its shards in
 * batches instead of one round trip each — and the bound: a round never turns
 * into thousands of simultaneous requests. The writes stay serialized inside the
 * replica store, so the batches only overlap the network and the reads.
 */
export const CONCURRENT_SHARDS = 8

async function reconcile(input: ReconcileInput): Promise<Exchange> {
  let pulled = 0
  let pushed = 0
  // A revoked or departed node's replica is not re-pulled: pulling it back would
  // undo the discard that freed collection from it.
  const nodes = [...new Set([...input.remote.keys(), ...input.local.keys()])].filter(
    (node) => input.ignored?.has(node) !== true,
  )
  for (let index = 0; index < nodes.length; index += CONCURRENT_SHARDS) {
    const batch = await Promise.all(
      nodes.slice(index, index + CONCURRENT_SHARDS).map((node) => reconcileNode(input, node)),
    )
    for (const result of batch) {
      pulled += result.pulled
      pushed += result.pushed
    }
  }
  return { pulled, pushed }
}

async function snapshotFor(
  input: ReconcileInput,
  node: string,
  expectedGeneration: number,
): Promise<FetchedSnapshot | undefined> {
  const transport = input.transport
  if (input.snapshots !== true || transport.snapshot === undefined) {
    return undefined
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const snapshot = await transport.snapshot(node, input.scope)
      if (snapshot.generation === expectedGeneration) {
        return snapshot
      }
    } catch {
      // A generation that moved mid-transfer restarts once, then the paged path applies.
    }
  }
  return undefined
}

async function reconcileOwnShard(
  input: ReconcileInput,
  node: string,
  local: ShardState,
  remote: ShardState,
): Promise<Exchange> {
  const { replica, transport } = input
  // A peer whose replica is a superseded generation must replace the whole shard,
  // which it does on its own round: pushing the delta instead would deliver the
  // `shard.compact` metadata, advance the peer's generation, and leave the
  // operations the compaction dropped sitting in its replica for good. A peer with
  // no replica yet (`maxSeq < 0`) is never superseded — it must receive the shard,
  // otherwise a fresh node could never catch up once this node has compacted.
  if (!isSuperseded(local, remote) && remote.maxSeq < local.maxSeq) {
    return { pulled: 0, pushed: await push(input, node, remote.maxSeq) }
  }
  if (remote.generation > local.generation) {
    // A peer holds a newer compaction generation of one of this node's own shards:
    // adopt its exact compacted content (preserving local operations beyond its
    // high-water mark) instead of appending it over pre-compaction operations.
    const ops = await transport.opsAfter(node, -1, input.scope)
    return { pulled: await replica.recoverCompacted(ops, node), pushed: 0 }
  }
  if (remote.maxSeq > local.maxSeq) {
    // A peer holds more operations of this node's own shard: recover what it
    // authored and lost, back into its own shard.
    return {
      pulled: await replica.recover(
        await transport.opsAfter(node, local.maxSeq, input.scope),
        node,
      ),
      pushed: 0,
    }
  }
  return { pulled: 0, pushed: 0 }
}

interface ReplacementPolicy {
  readonly replace: boolean
  readonly replaceWholeShard: boolean
}

function replicaReplacementPolicy(
  input: ReconcileInput,
  node: string,
  local: ShardState,
  remote: ShardState,
): ReplacementPolicy {
  // Replace a corrupt replica only from a peer that actually holds that shard with
  // operations: an absent shard would otherwise rewrite the corrupt copy to empty.
  const forceReplace =
    input.forceReplace?.has(node) === true && input.remote.has(node) && remote.maxSeq >= 0
  const generationAdvanced = remote.generation > local.generation
  const emptyReplica = local.maxSeq < 0 && remote.maxSeq >= 0
  return {
    replace: forceReplace || generationAdvanced || emptyReplica,
    replaceWholeShard: forceReplace || generationAdvanced,
  }
}

async function pullSnapshotReplacement(
  input: ReconcileInput,
  node: string,
  snapshot: FetchedSnapshot,
): Promise<Exchange> {
  const { replica, transport } = input
  let current = snapshot
  let tail = await transport.opsAfter(node, current.maxSeq, input.scope)
  if (maxGeneration(tail) > current.generation) {
    // The owner compacted between our snapshot and tail read. Mixing the old
    // snapshot with the newer-generation tail would retain compacted-away ops.
    const newer = await snapshotFor(input, node, maxGeneration(tail))
    if (newer !== undefined) {
      current = newer
      tail = await transport.opsAfter(node, current.maxSeq, input.scope)
    }
    if (maxGeneration(tail) > current.generation) {
      const ops = await transport.opsAfter(node, -1, input.scope)
      return { pulled: await replica.replace(node, ops), pushed: 0 }
    }
  }
  const replaced = await replica.replace(node, current.ops)
  const tailPulled = tail.length > 0 ? await replica.receive(node, tail) : 0
  return { pulled: replaced + tailPulled, pushed: 0 }
}

async function pullIncrementalDelta(
  input: ReconcileInput,
  node: string,
  local: ShardState,
  remote: ShardState,
): Promise<Exchange> {
  if (remote.maxSeq <= local.maxSeq) {
    return { pulled: 0, pushed: 0 }
  }
  return {
    pulled: await input.replica.receive(
      node,
      await input.transport.opsAfter(node, local.maxSeq, input.scope),
    ),
    pushed: 0,
  }
}

async function reconcileRemoteShard(
  input: ReconcileInput,
  node: string,
  local: ShardState,
  remote: ShardState,
): Promise<Exchange> {
  const { replica, transport } = input
  const policy = replicaReplacementPolicy(input, node, local, remote)
  if (policy.replace) {
    // A corrupt replica (F12), a compacted generation, or a fresh replica prefers a
    // verified exact snapshot when the peer serves one; otherwise the owner's shard
    // replaces the replica whole.
    const snapshot = await snapshotFor(input, node, remote.generation)
    if (snapshot !== undefined) {
      return pullSnapshotReplacement(input, node, snapshot)
    }
    if (policy.replaceWholeShard) {
      const ops = await transport.opsAfter(node, -1, input.scope)
      return { pulled: await replica.replace(node, ops), pushed: 0 }
    }
  }
  return pullIncrementalDelta(input, node, local, remote)
}

/** Reconcile one node's shard: push the own shard, replace/pull a stale replica. */
async function reconcileNode(input: ReconcileInput, node: string): Promise<Exchange> {
  const local = input.local.get(node) ?? { maxSeq: -1, generation: 0 }
  const remote = input.remote.get(node) ?? { maxSeq: -1, generation: 0 }
  if (isOwnShardNode(input.replica.ownNode, node)) {
    return reconcileOwnShard(input, node, local, remote)
  }
  return reconcileRemoteShard(input, node, local, remote)
}

async function push(input: ReconcileInput, node: string, afterSeq: number): Promise<number> {
  const ops = await input.replica.opsAfter(node, afterSeq)
  if (ops.length > 0) {
    await input.transport.pushOps(node, ops, input.scope)
  }
  return ops.length
}
