// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { join } from "node:path"
import { compareStrings } from "../canonical.js"
import {
  closeTornTailText,
  decodeOperations,
  decodeShard,
  encodeOperations,
} from "../graph/codec.js"
import type { Operation } from "../graph/operations.js"
import { compareOperations, generationOf, maxGeneration } from "../graph/operations.js"
import { isOwnShardNode } from "../layout.js"
import {
  isSafeNodeId,
  NO_SHARD,
  nodeOfShard,
  ShardChangedError,
  type ShardStat,
  type SyncBackend,
  shardName,
} from "../sync/backend.js"
import { FileBackend } from "../sync/file.js"
import { MAX_LIST_ENTRIES } from "./protocol.js"
import type { ShardSummary } from "./types.js"

/**
 * The decoded state of one shard, kept between calls. `ids` and `maxSeq` are the
 * per-shard index the daemon deduplicates against and reports as its
 * high-water mark; both are maintained incrementally when the daemon appends,
 * so a merge never re-reads the file it just wrote.
 */
interface ShardIndex {
  token: string
  size: number
  readonly ops: Operation[]
  readonly ids: Set<string>
  maxSeq: number
  generation: number
  torn: boolean
}

function shardFile(directory: string, node: string): string {
  return join(directory, shardName(node))
}

/** Fail when an operation does not belong to the shard it is being written to. */
function assertBelongsTo(node: string, ops: readonly Operation[]): void {
  for (const op of ops) {
    if (op.node !== node) {
      throw new Error(`operation ${op.id} belongs to node "${op.node}", not "${node}"`)
    }
  }
}

/**
 * Ceiling on the shards this store holds. It is the same ceiling a peer may
 * advertise in one list, so what a peer can offer and what the store can accept
 * agree — and it is what keeps a peer from naming ten thousand node ids and
 * filling the directory with one file each. It is also the decode cache's cap: a
 * cache below it would not save memory above it, it would re-decode every shard on
 * every read — the same cost the model already accepts for holding the mesh (see
 * `docs/wayforward/v3.md`).
 */
export const MAX_HELD_SHARDS = MAX_LIST_ENTRIES

/** The operations of a request that are not already known, marking them known. */
function selectFresh(known: Set<string>, ops: readonly Operation[]): Operation[] {
  const fresh: Operation[] = []
  for (const op of ops) {
    if (!known.has(op.id)) {
      known.add(op.id)
      fresh.push(op)
    }
  }
  return fresh
}

/** Fold freshly appended operations into a shard's index. */
function absorb(index: ShardIndex, fresh: readonly Operation[]): void {
  for (const op of fresh) {
    index.ids.add(op.id)
    index.ops.push(op)
    if (op.seq > index.maxSeq) {
      index.maxSeq = op.seq
    }
    if (generationOf(op) > index.generation) {
      index.generation = generationOf(op)
    }
  }
}

function indexOf(info: ShardStat | undefined, ops: Operation[], torn = false): ShardIndex {
  const ids = new Set<string>()
  let maxSeq = -1
  for (const op of ops) {
    ids.add(op.id)
    if (op.seq > maxSeq) {
      maxSeq = op.seq
    }
  }
  return {
    token: info?.token ?? "",
    size: info?.size ?? -1,
    ops,
    ids,
    maxSeq,
    generation: maxGeneration(ops),
    torn,
  }
}

/** The expected token and prior byte size for appending to one shard. */
interface AppendTarget {
  readonly expected: string
  readonly previousSize: number
}

/** Throw when adopting a compacted replica would overwrite corrupt lines. */
function refuseCorruptCompacted(
  name: string,
  decoded: { readonly corruptedLines: readonly number[] } | undefined,
): void {
  if (decoded === undefined || decoded.corruptedLines.length === 0) {
    return
  }
  const where = decoded.corruptedLines.join(", ")
  throw new Error(
    `shard ${name} has ${decoded.corruptedLines.length} corrupt line(s) ` +
      `(${decoded.corruptedLines.length === 1 ? "line" : "lines"} ${where}); ` +
      "refusing to replace a compacted replica over them",
  )
}

/** Merge a compacted peer generation with local operations newer than its high-water mark. */
function mergeCompactedOps(ops: readonly Operation[], localOps: readonly Operation[]): Operation[] {
  const remoteIds = new Set(ops.map((op) => op.id))
  const remoteMaxSeq = ops.reduce((max, op) => Math.max(max, op.seq), -1)
  const newerLocal = localOps.filter((op) => op.seq > remoteMaxSeq && !remoteIds.has(op.id))
  return [...ops, ...newerLocal].sort(
    (left, right) => left.seq - right.seq || compareStrings(left.id, right.id),
  )
}

/**
 * The gossip daemon's view of the shard directory: it reads every shard — this
 * node's own plus the replicas of the peers' shards — and writes a peer's
 * replica when it merges one. The one exception is {@link recover}, which
 * re-appends this node's own lost operations from a peer's replica; every write
 * goes through the file backend's per-shard lock, so it serializes with the MCP
 * server even across processes.
 *
 * Each shard is decoded once and indexed: an id set for deduplication and a
 * `maxSeq` high-water mark, both updated in place when the daemon appends, so a
 * merge never re-reads the file it just wrote, and a reconciliation only
 * re-parses a shard whose modification time or size changed. A shard only
 * accepts operations of its own node, and writes are serialized, so a replica
 * received from one path cannot race a pull from another. How many shards it
 * takes on is bounded ({@link ReplicaStore.accepts}), because a peer chooses the
 * node id both when it pushes and when it advertises one.
 */
export class ReplicaStore {
  readonly ownNode: string
  private readonly directory: string
  private readonly backend: SyncBackend
  private readonly maxShards: number
  private readonly cache = new Map<string, ShardIndex>()
  /** Flattened all-operations view, shared by callers until a shard changes. */
  private flatOps: Operation[] | undefined
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    directory: string,
    ownNode: string,
    maxShards = MAX_HELD_SHARDS,
    backend?: SyncBackend,
  ) {
    this.directory = directory
    this.ownNode = ownNode
    this.backend = backend ?? new FileBackend(directory)
    this.maxShards = maxShards
  }

  /** The nodes this directory holds a shard for, safe ids only. */
  private async shardNodes(): Promise<string[]> {
    return (await this.backend.list())
      .map((name) => nodeOfShard(name))
      .filter((node) => isSafeNodeId(node))
      .sort()
  }

  /**
   * True when `node` may be taken on as a shard this store does not hold yet. A
   * shard already held is always fine; a new one is refused at the ceiling, so
   * neither a peer pushing to a node id it invented nor one advertising thousands
   * of them can grow the directory without bound.
   */
  async accepts(node: string): Promise<boolean> {
    if ((await this.backend.stat(shardName(node))) !== undefined) {
      return true
    }
    return (await this.shardNodes()).length < this.maxShards
  }

  /** Summary of every shard currently on disk, sorted by node. */
  async list(): Promise<ShardSummary[]> {
    const summaries: ShardSummary[] = []
    const stats =
      this.backend.listShardStats === undefined ? undefined : await this.backend.listShardStats()
    const nodes =
      stats === undefined
        ? await this.shardNodes()
        : stats
            .map((entry) => nodeOfShard(entry.name))
            .filter((node) => isSafeNodeId(node))
            .sort()
    const statByNode = new Map(
      (stats ?? []).map((entry) => [nodeOfShard(entry.name), entry.stat] as const),
    )
    for (const node of nodes) {
      const index = await this.index(node, statByNode.get(node))
      summaries.push({
        node,
        count: index.ops.length,
        maxSeq: index.maxSeq,
        generation: index.generation,
      })
    }
    return summaries.sort((a, b) => compareStrings(a.node, b.node))
  }

  /**
   * The operations of one shard with `seq` greater than `afterSeq`, in sequence order.
   *
   * The order is the sequence, not the fold order: `/shards/{node}/ops` is paged by
   * `after=<last seq received>`, so a truncated page must end on the highest sequence it
   * carried. Ordering by `(hlc, node, seq)` would let a recovered or legacy operation with
   * a higher sequence sort earlier and be skipped for ever at a page boundary.
   */
  async opsAfter(node: string, afterSeq: number): Promise<Operation[]> {
    const index = await this.index(node)
    return index.ops.filter((op) => op.seq > afterSeq).sort((left, right) => left.seq - right.seq)
  }

  /** F36: the exact sequence of one shard at its current generation and maxSeq. */
  async snapshotOf(node: string): Promise<{
    readonly generation: number
    readonly maxSeq: number
    readonly ops: readonly Operation[]
  }> {
    const index = await this.index(node)
    return {
      generation: index.generation,
      maxSeq: index.maxSeq,
      ops: index.ops
        .filter((op) => op.seq <= index.maxSeq)
        .sort((left, right) => left.seq - right.seq),
    }
  }

  /** Every operation the daemon holds across all shards, in shard then sequence order. */
  async allOps(): Promise<Operation[]> {
    const summaries = await this.list()
    if (this.flatOps !== undefined) {
      return this.flatOps
    }
    const ops: Operation[] = []
    for (const summary of summaries) {
      for (const op of await this.opsAfter(summary.node, -1)) {
        ops.push(op)
      }
    }
    this.flatOps = ops
    return ops
  }

  /** The highest sequence present in one shard, or `-1` when it does not exist. */
  async maxSeq(node: string): Promise<number> {
    return (await this.index(node)).maxSeq
  }

  /**
   * Merge received operations into the replica of `node`, skipping unknown or
   * already-present ids and appending only the new ones. Serialized against
   * other writes to the same store.
   */
  /** F12: shard nodes whose replica file contains corrupt lines. Read-only. */
  async corruptShards(): Promise<string[]> {
    const corrupt: string[] = []
    for (const shard of await this.backend.list()) {
      const node = nodeOfShard(shard)
      const text = await this.backend.read(shard)
      if (text === undefined) {
        continue
      }
      const decoded = decodeShard(text, shard)
      if (decoded.corruptedLines.length > 0) {
        corrupt.push(node)
      }
    }
    return corrupt.sort()
  }

  receive(node: string, ops: readonly Operation[]): Promise<number> {
    return this.enqueue(() => this.apply(node, ops, false))
  }

  /**
   * Re-append operations this node authored but lost, recovered from a peer's
   * replica of its own shard. This is the one case where the daemon writes the
   * local shard, and only with operations that already belong to it; the MCP
   * server refreshes its sequence from the shard on the next read, so the two
   * writers cannot collide on an id.
   */
  recover(ops: readonly Operation[], node = this.ownNode): Promise<number> {
    return this.enqueue(() => this.apply(node, ops, true))
  }

  /**
   * Adopt a newer compacted generation of this node's own shard from a peer's
   * replica. Appending the compacted operations to a stale local shard would retain
   * the pre-compaction and purged operations the owner dropped, so the local own shard
   * is rewritten to the peer's exact generation while preserving any local operation
   * whose sequence is beyond the peer's high-water mark (a newer write it has not
   * seen yet). The rewrite is guarded by the token of the content read, retrying on a
   * concurrent append.
   */
  recoverCompacted(ops: readonly Operation[], node = this.ownNode): Promise<number> {
    return this.enqueue(() => this.applyCompacted(node, ops))
  }

  /**
   * Replace a replica with the exact operations the owner serves. Used when the
   * owner compacted (a newer generation): the peer drops everything it held and
   * adopts the compacted shard, so replicas converge to the compacted content.
   */
  replace(node: string, ops: readonly Operation[]): Promise<number> {
    return this.enqueue(() => this.rewrite(node, ops))
  }

  private async rewrite(node: string, ops: readonly Operation[]): Promise<number> {
    if (isOwnShardNode(this.ownNode, node)) {
      throw new Error(`refusing to replace the local shard "${node}" from gossip`)
    }
    if (!(await this.accepts(node))) {
      throw this.refusal(node)
    }
    assertBelongsTo(node, ops)
    const name = shardName(node)
    const expected = await this.backend.read(name)
    await this.backend.replace(name, encodeOperations(ops), expected)
    const path = shardFile(this.directory, node)
    const info = await this.backend.stat(name)
    this.cacheShard(path, indexOf(info, [...ops]))
    return ops.length
  }

  private enqueue(task: () => Promise<number>): Promise<number> {
    const run = this.queue.then(task, task)
    this.queue = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async apply(node: string, ops: readonly Operation[], allowOwn: boolean): Promise<number> {
    if (!allowOwn && isOwnShardNode(this.ownNode, node)) {
      throw new Error(`refusing to write the local shard "${node}" from gossip`)
    }
    if (ops.length === 0) {
      return 0
    }
    assertBelongsTo(node, ops)
    if (!(await this.accepts(node))) {
      throw this.refusal(node)
    }
    const name = shardName(node)
    const path = shardFile(this.directory, node)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const index = await this.index(node)
      const fresh = selectFresh(new Set(index.ids), ops)
      if (fresh.length === 0) {
        return 0
      }
      fresh.sort(compareOperations)
      const target = await this.appendTarget(name, path, index, attempt)
      if (target === "retry") {
        continue
      }
      if (!(await this.appendFresh(name, path, index, fresh, target, attempt))) {
        continue
      }
      return fresh.length
    }
    throw new Error(`could not append to shard "${node}" after concurrent changes`)
  }

  /** Close a torn tail and return the token and size the append must guard against. */
  private async appendTarget(
    name: string,
    path: string,
    index: ShardIndex,
    attempt: number,
  ): Promise<AppendTarget | "retry"> {
    const base = {
      expected: index.size < 0 ? NO_SHARD : index.token,
      previousSize: Math.max(index.size, 0),
    }
    if (!index.torn) {
      return base
    }
    const raw = await this.backend.read(name)
    if (raw === undefined) {
      return base
    }
    const body = closeTornTailText(raw)
    if (body === raw) {
      return base
    }
    try {
      await this.backend.replace(name, body, raw)
    } catch (error) {
      if (error instanceof ShardChangedError && attempt < 3) {
        this.dropCached(path)
        return "retry"
      }
      throw error
    }
    this.dropCached(path)
    const repaired = await this.backend.stat(name)
    return {
      expected: repaired?.token ?? NO_SHARD,
      previousSize: repaired?.size ?? 0,
    }
  }

  /** Append fresh operations under the expected token and update the cached index. */
  private async appendFresh(
    name: string,
    path: string,
    index: ShardIndex,
    fresh: Operation[],
    target: AppendTarget,
    attempt: number,
  ): Promise<boolean> {
    const text = encodeOperations(fresh)
    // Write through the backend with the token the read saw: an append must never
    // spend a sequence another writer (the MCP server on an own shard) already used.
    try {
      await this.backend.append(name, text, target.expected)
    } catch (error) {
      if (error instanceof ShardChangedError && attempt < 3) {
        this.dropCached(path)
        return false
      }
      throw error
    }
    // The append succeeded, so the operations are now known. Advance the index from
    // what was just written instead of re-reading the file — but only when the file
    // grew by exactly what was written. An external write (the MCP server appending
    // to the own shard) leaves the cached copy stale, so drop it and let the next
    // read reload, instead of marking it fresh and hiding that write.
    const info = await this.backend.stat(name)
    if (info !== undefined && info.size === target.previousSize + Buffer.byteLength(text)) {
      index.token = info.token
      index.size = info.size
      absorb(index, fresh)
      this.cacheShard(path, index)
    } else {
      this.dropCached(path)
    }
    return true
  }

  private async applyCompacted(node: string, ops: readonly Operation[]): Promise<number> {
    if (!isOwnShardNode(this.ownNode, node)) {
      throw new Error(`refusing to replace a peer shard "${node}" during recovery`)
    }
    if (ops.length === 0) {
      return 0
    }
    assertBelongsTo(node, ops)
    if (!(await this.accepts(node))) {
      throw this.refusal(node)
    }
    const name = shardName(node)
    const path = shardFile(this.directory, node)
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const raw = await this.backend.read(name)
      const decoded = raw === undefined ? undefined : decodeShard(raw, name)
      refuseCorruptCompacted(name, decoded)
      const localOps = decoded?.ops ?? []
      if (maxGeneration(ops) <= maxGeneration(localOps)) {
        this.dropCached(path)
        return this.apply(node, ops, true)
      }
      const localIds = new Set(localOps.map((op) => op.id))
      const merged = mergeCompactedOps(ops, localOps)
      if (!(await this.replaceCompactedShard(name, path, raw, merged, attempt))) {
        continue
      }
      const info = await this.backend.stat(name)
      this.cacheShard(path, indexOf(info, merged, false))
      return ops.filter((op) => !localIds.has(op.id)).length
    }
    throw new Error(`could not recover compacted shard "${node}" after concurrent changes`)
  }

  /** Rewrite the shard with the merged compacted generation, retrying on a lost CAS. */
  private async replaceCompactedShard(
    name: string,
    path: string,
    raw: string | undefined,
    merged: readonly Operation[],
    attempt: number,
  ): Promise<boolean> {
    try {
      await this.backend.replace(name, encodeOperations(merged), raw)
      return true
    } catch (error) {
      if (error instanceof ShardChangedError && attempt < 3) {
        this.dropCached(path)
        return false
      }
      throw error
    }
  }

  /** The error a new shard gets when the store is already at its ceiling. */
  private refusal(node: string): Error {
    return new Error(
      `refusing a new shard for node "${node}": this store already holds ` +
        `${this.maxShards} shards, the same ceiling a peer may advertise`,
    )
  }

  /** The cached index of a shard, refreshed when the file changed on disk. */
  private async index(node: string, knownStat?: ShardStat): Promise<ShardIndex> {
    const path = shardFile(this.directory, node)
    const name = shardName(node)
    const info = knownStat ?? (await this.backend.stat(name))
    if (info === undefined) {
      this.dropCached(path)
      return indexOf(undefined, [])
    }
    const cached = this.cache.get(path)
    if (cached !== undefined && cached.token === info.token && cached.size === info.size) {
      return cached
    }
    const text = await this.backend.read(name)
    const index = indexOf(
      info,
      decodeOperations(text ?? ""),
      text !== undefined && text !== "" && !text.endsWith("\n"),
    )
    this.cacheShard(path, index)
    return index
  }

  private dropCached(path: string): void {
    this.cache.delete(path)
    this.flatOps = undefined
  }

  /** Cache a shard index, evicting the oldest entry past the cap. */
  private cacheShard(path: string, index: ShardIndex): void {
    this.flatOps = undefined
    // Re-insert so the entry becomes the most recently used (Map keeps insertion order).
    this.cache.delete(path)
    this.cache.set(path, index)
    while (this.cache.size > MAX_HELD_SHARDS) {
      const oldest = this.cache.keys().next().value
      if (oldest === undefined) {
        break
      }
      this.cache.delete(oldest)
    }
  }
}
