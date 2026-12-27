// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/** The on-disk/object extension every shard carries. */
export const SHARD_EXTENSION = ".jsonl"

/**
 * A node id becomes a shard-file stem, so it must be path-safe: a bounded label
 * of letters, digits, dot, underscore and hyphen, starting alphanumeric and never
 * containing `..`. Remote node ids (a `daemon.peers` host, a digest summary, an
 * `/shards/{node}` path) all pass through here, so no caller can escape the
 * directory with a separator or a parent segment.
 */
const NODE_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/

/** True when a node id is safe to use as a shard-file stem. */
export function isSafeNodeId(node: string): boolean {
  return NODE_ID_PATTERN.test(node) && !node.includes("..")
}

/** The shard file name owned by a node. Rejects an unsafe node id outright. */
export function shardName(node: string): string {
  if (!isSafeNodeId(node)) {
    throw new Error(`unsafe node id: ${JSON.stringify(node)}`)
  }
  return `${node}${SHARD_EXTENSION}`
}

/** The node a shard file name belongs to (the inverse of {@link shardName}). */
export function nodeOfShard(fileName: string): string {
  return fileName.slice(0, -SHARD_EXTENSION.length)
}

/** True when a file name is a safe `<node>.jsonl` shard. */
export function isShardName(name: string): boolean {
  return name.endsWith(SHARD_EXTENSION) && isSafeNodeId(nodeOfShard(name))
}

/** Fail when a shard name is not a safe `<node>.jsonl`, guarding every backend path. */
export function assertShardName(name: string): string {
  if (!isShardName(name)) {
    throw new Error(`unsafe shard name: ${JSON.stringify(name)}`)
  }
  return name
}

/**
 * A cheap content fingerprint of a shard, used to skip re-decoding one that has
 * not changed. `token` changes whenever the content changes (mtime + inode for a
 * file, a version counter in memory, an ETag for an object); `size` is its byte
 * length. A caller that reads the same shard twice only re-parses it when the
 * fingerprint moved.
 */
export interface ShardStat {
  readonly token: string
  readonly size: number
}

/**
 * The token standing for "this shard does not exist". A real token is a fingerprint
 * (`mtime:ctime:inode`, a version counter, an ETag) and never contains a NUL, so it
 * can never collide with one.
 */
export const NO_SHARD = "\u0000absent"

/** The fingerprint of one stored object. */
export interface ObjectStat {
  readonly token: string
  readonly size: number
  readonly modifiedAt: number
}

/** One listed object: its key relative to the store root and its metadata. */
export interface ObjectInfo extends ObjectStat {
  readonly key: string
}

/** One object read: its bytes and metadata. */
export interface ObjectRead extends ObjectStat {
  readonly bytes: Uint8Array
}

/** The error an object conditional operation raises when the precondition failed. */
export class ObjectChangedError extends Error {
  constructor(key: string) {
    super(`object ${key} changed during a conditional operation`)
    this.name = "ObjectChangedError"
  }
}

/** Raise the error an object conditional operation reports on a lost race. */
export function objectChanged(key: string): ObjectChangedError {
  return new ObjectChangedError(key)
}

/** Validate a listObjects prefix before every backend turns it into paths or requests. */
export function assertObjectPrefix(prefix: string): string {
  if (
    prefix.includes("..") ||
    prefix.includes("\u0000") ||
    prefix.includes("\\") ||
    prefix.startsWith("/") ||
    prefix.split("/").some((segment) => segment === ".")
  ) {
    throw new Error(`unsafe object prefix: ${JSON.stringify(prefix)}`)
  }
  return prefix
}

/**
 * The object layer's key validation: a non-empty relative path of safe segments,
 * with no parent segment or NUL, so no caller can escape the store prefix.
 */
export function assertObjectKey(key: string): string {
  if (
    key === "" ||
    key.startsWith("/") ||
    key.endsWith("/") ||
    key.includes("\u0000") ||
    key.includes("\\") ||
    key.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`unsafe object key: ${JSON.stringify(key)}`)
  }
  return key
}

/**
 * The binary-safe object primitives every built-in backend exposes next to the
 * shard operations: state, config, quarantine and blobs live here. All writes
 * and deletes are conditional on the token read before them.
 */
export interface ObjectStore {
  /** Read an object and its fingerprint, or `undefined` when absent. */
  getObject(key: string): Promise<ObjectRead | undefined>
  /** Read an object's fingerprint without its body. */
  statObject(key: string): Promise<ObjectStat | undefined>
  /**
   * Write an object: `expected` `undefined` means create-if-absent, a token
   * means replace-if-that-token-still-matches. A lost precondition raises
   * {@link ObjectChangedError}.
   */
  putObject(key: string, bytes: Uint8Array | string, expected: string | undefined): Promise<void>
  /** Delete an object only while its token still matches `expected`. */
  deleteObject(key: string, expected: string | undefined): Promise<void>
  /** List every object whose key starts with `prefix`, sorted by key. */
  listObjects(prefix: string): Promise<ObjectInfo[]>
}

/**
 * A sync backend is the transport for per-node shards. A shard has a single
 * writer by design: it is appended to, and rewritten only by compaction, which
 * is a compare-and-swap so a concurrent writer is detected instead of lost.
 * Implementing this interface is all a storage medium needs to become a
 * noonien sync target (folder, object store, ...).
 */
export interface SyncBackend extends ObjectStore {
  /** Which built-in backend kind this is (the object layer and state helpers read it). */
  readonly kind: "file" | "memory" | "s3"
  /** A view rooted at one scope: the default scope is the root, others `scopes/<name>/`. */
  scoped(scope: string): SyncBackend
  /** Names of the shards currently present, in ascending order. */
  list(): Promise<string[]>
  /**
   * Optional: shard names with their stat from one listing pass (S3 uses ListObjects
   * size/ETag instead of one HEAD per shard); callers fall back to list() + stat().
   */
  listShardStats?(): Promise<readonly { readonly name: string; readonly stat: ShardStat }[]>
  /** The raw content of a shard, or `undefined` when it does not exist yet. */
  read(name: string): Promise<string | undefined>
  /** A change fingerprint for a shard, or `undefined` when it does not exist. */
  stat(name: string): Promise<ShardStat | undefined>
  /**
   * Append raw text to a shard, creating it when necessary.
   *
   * `expected` is the token the caller derived what it appends from — the author's
   * own sequence numbers, read from the shard. When given, the append happens only
   * if the shard still has that token ({@link NO_SHARD} for "did not exist yet"), so
   * a second writer cannot stamp a sequence another writer already spent; a lost race
   * raises {@link shardChanged} and the caller re-derives. An append that carries no
   * content-derived token (a replica absorbing a peer's operations) is order
   * independent and needs no guard.
   *
   * Returns the shard stat captured atomically with the write when the backend can
   * provide one; `undefined` tells the caller to re-read the shard instead of trusting
   * a cached post-append state.
   */
  append(name: string, text: string, expected?: string): Promise<ShardStat | undefined>
  /**
   * Overwrite a shard with exactly `text`, but only when its current content is
   * still `expected` (`undefined` when the shard does not exist). This is the
   * one rewrite in the otherwise append-only interface; the guard makes a
   * compaction that races a live writer fail loudly instead of dropping the
   * writer's operations.
   */
  replace(name: string, text: string, expected: string | undefined): Promise<void>
}

/** The error a backend raises when a shard changed between read and replace. */
export class ShardChangedError extends Error {
  constructor(name: string) {
    super(
      `Shard ${name} changed during compaction: another writer is active on this ` +
        `node id. Retrying against the new content.`,
    )
    this.name = "ShardChangedError"
  }
}

/** Raise the error a backend reports when a shard changed during compaction. */
export function shardChanged(name: string): ShardChangedError {
  return new ShardChangedError(name)
}

/** The error a backend raises when concurrent appends exhaust the retry budget. */
export function shardContended(name: string): Error {
  return new Error(`Shard ${name} is being written concurrently: give each writer a unique nodeId.`)
}

/**
 * How long a writer waits out contention before giving up. Both backends use it, so a
 * lost race costs the same whether the shard is a file (a lock a live holder keeps
 * refreshing) or an object (a conditional write another writer keeps winning): the
 * write waits, it does not fail on the first collision.
 */
export const CONTENTION_BUDGET_MS = 5 * 60_000

/** Wait `ms` before the next attempt. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** The error a compaction raises when it keeps losing the compare-and-swap. */
export function compactionContended(name: string): Error {
  return new Error(
    `Compaction of shard ${name} kept racing a concurrent writer; ` +
      `it will be retried at the next threshold.`,
  )
}
