// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { join } from "node:path"
import { warn } from "./diagnostics.js"
import { nonEmptyTrimmed, parseFlag, parseInteger } from "./env.js"
import { collectionGuard } from "./gossip/collection.js"
import { hasPeerKnowledge } from "./gossip/knowledge.js"
import { MemoryGraph } from "./graph/graph.js"
import { resolveNodeId } from "./host.js"
import { IMPORT_SHARD_SUFFIX, isOwnShardFile, parseScopeName } from "./layout.js"
import type { Metrics } from "./metrics.js"
import { expandPath, homeDirectory, scopeDirectory } from "./paths.js"
import { loadSealingKey, SealedBackend } from "./sealing.js"
import { effectiveEnv } from "./settings.js"
import { CheckpointStore } from "./store/checkpoint.js"
import { ShardLog } from "./store/log.js"
import type { SyncBackend } from "./sync/backend.js"
import { FileBackend } from "./sync/file.js"
import { MemoryBackend } from "./sync/memory.js"
import type { S3Settings } from "./sync/s3.js"
import { S3Backend } from "./sync/s3.js"

export type BackendKind = "file" | "memory" | "s3"

export interface Config {
  readonly backend: BackendKind
  readonly directory: string
  readonly nodeId: string
  /** F5 scope this process works in; default keeps the legacy root layout. */
  readonly scope: string
  readonly s3: S3Settings | undefined
  /** Operations appended before the online maintenance runs (0 disables). */
  readonly compactAfter: number
  /** Bytes the own shard may grow by before a maintenance pass (0 disables). */
  readonly compactBytes: number
  /**
   * True when the operator declares this directory written by this node alone
   * (`NOONIEN_GC`): the promise that makes a physical collection without a daemon
   * sound. Nothing in the directory can prove it — see {@link collectionDecision}.
   */
  readonly collect: boolean
  /** F13: optional key file for encryption at rest. */
  readonly keyFile: string | undefined
}

/**
 * Resolve configuration from the environment.
 *
 * - `NOONIEN_BACKEND` — `file` (default), `memory` or `s3`.
 * - `NOONIEN_DIR` — shard directory, default `~/.noonien` (file backend).
 * - `NOONIEN_NODE_ID` — this node's shard name, default the hostname.
 * - `NOONIEN_S3_BUCKET` — bucket (required for the s3 backend).
 * - `NOONIEN_S3_PREFIX` — key prefix for the shards.
 * - `NOONIEN_S3_REGION` — region, default `us-east-1`.
 * - `NOONIEN_S3_ENDPOINT` — custom endpoint (MinIO, R2, ...).
 * - `NOONIEN_S3_FORCE_PATH_STYLE` — path-style requests (default: on when an
 *   endpoint is set, off otherwise).
 * - `NOONIEN_COMPACT_AFTER` — run the online maintenance after this many appended
 *   operations (default 1000; 0 disables): compact the local shard and, when
 *   collection is allowed, physically drop its tombstones.
 * - `NOONIEN_COMPACT_BYTES` — run it once the shard this node authors has grown by this
 *   many bytes since the last pass (default 8388608, 8 MiB; 0 disables). A count of
 *   operations cannot see size: one observation can weigh as much as a thousand.
 * - `NOONIEN_GC` — declare this directory written by this node alone, which is the
 *   only thing that makes a physical collection **without a daemon** sound (default
 *   off: prune only). It has no effect where a daemon owns the directory — the daemon
 *   holds the peer knowledge and collects.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): Config {
  const env = effectiveEnv(source)
  const backend = parseBackend(env["NOONIEN_BACKEND"])
  const home = homeDirectory(env)
  const keyFile = nonEmptyTrimmed(env["NOONIEN_KEY_FILE"])
  return {
    backend,
    directory: expandPath(env["NOONIEN_DIR"], env) ?? join(home, ".noonien"),
    nodeId: resolveNodeId(env),
    scope: parseScopeName(env["NOONIEN_SCOPE"]),
    s3: backend === "s3" ? parseS3Settings(env) : undefined,
    compactAfter: parseInteger(
      env["NOONIEN_COMPACT_AFTER"],
      DEFAULT_COMPACT_AFTER,
      "NOONIEN_COMPACT_AFTER",
      0,
    ),
    compactBytes: parseInteger(
      env["NOONIEN_COMPACT_BYTES"],
      DEFAULT_COMPACT_BYTES,
      "NOONIEN_COMPACT_BYTES",
      0,
    ),
    collect: parseFlag(env["NOONIEN_GC"], false, "NOONIEN_GC"),
    keyFile,
  }
}

/** Operations appended before the local shard is compacted online (0 disables). */
const DEFAULT_COMPACT_AFTER = 1000

/** Bytes the own shard may grow by before a compaction pass (0 disables). */
const DEFAULT_COMPACT_BYTES = 8 * 1024 * 1024

/** Build the shard log described by the environment, optionally for another node id. */
export function createShardLog(env: NodeJS.ProcessEnv = process.env, nodeId?: string): ShardLog {
  const config = loadConfig(env)
  return new ShardLog(createBackend(config, env), nodeId ?? config.nodeId)
}

export { IMPORT_SHARD_SUFFIX }

/** Build the knowledge graph described by the environment. */
export function createMemoryGraph(
  source: NodeJS.ProcessEnv = process.env,
  backendOverride?: SyncBackend,
  metrics?: Metrics,
): MemoryGraph {
  const env = effectiveEnv(source)
  const config = loadConfig(env)
  const backend = backendOverride ?? createBackend(config, env)
  const scopedMetrics = metrics?.withDefaults({ scope: config.scope })
  const log = new ShardLog(backend, config.nodeId, scopedMetrics)
  // Only collect where it is sound, and report *once* when the operator's promise is
  // contradicted by what is actually in the directory (a peer's shard): collecting then
  // could lose that peer's unsynced writes.
  let reported = false
  return new MemoryGraph(log, scopedMetrics, {
    env,
    sourceEnv: source,
    scope: config.scope,
    compactAfter: config.compactAfter,
    compactBytes: config.compactBytes,
    checkpoint: new CheckpointStore(backend, config.nodeId),
    collection: async () => {
      const decision = await collectionDecision(config, log)
      if (decision.allowed) {
        return collectionGuard({ suspended: false, peers: [], local: new Map() })
      }
      if (decision.contradicted && !reported) {
        reported = true
        warn(decision.reason ?? "collection is not allowed")
      }
      if (decision.daemon) {
        // The daemon owns this directory and holds the peer knowledge, so it is the only
        // writer that may maintain the shard. Pruning here — even just the shadowed
        // operations — would drop the very evidence the daemon's gate reads to decide
        // whether a peer off the mesh could still contest an element, so keep our whole
        // view and let the daemon prune and collect with the knowledge it holds.
        return collectionGuard({ suspended: true, peers: [], local: new Map() })
      }
      // No daemon collects here, so no peer's gate reads the evidence: prune the shadowed
      // operations and keep the tombstones, as before.
      return undefined
    },
  })
}

/** What {@link collectionDecision} found; `reason` is written for the operator. */
export interface CollectionDecision {
  readonly allowed: boolean
  /** Why the tombstones must be kept; `undefined` when collection is allowed. */
  readonly reason: string | undefined
  /** True when `NOONIEN_GC` is set but the directory contradicts it (report loudly). */
  readonly contradicted: boolean
  /**
   * True when a daemon owns the directory and holds the peer knowledge. Its presence is
   * what makes the maintenance unsafe: the daemon collects against evidence the
   * maintenance may not drop, so the server and `noonien compact` keep their view whole.
   */
  readonly daemon: boolean
}

/**
 * Decide whether this node may physically delete its tombstones **without a daemon**.
 *
 * With `nooniend` the collection is gated per element on the durable peer knowledge —
 * what a peer could have known — which is the only thing that makes dropping a
 * tombstone safe while another node may still hold an older operation it beats. Without
 * a daemon there is no such knowledge, so the sound cases are only:
 *
 * - the `memory` backend: one process, nothing shared, nothing to lose;
 * - a directory this node is the **only** writer of. That cannot be read off the
 *   directory — a peer that is offline, or configured but not yet synced, is simply not
 *   there to be seen, and a collection would lose its unsynced write — so it is a
 *   **promise by the operator** (`NOONIEN_GC=true`), never an inference.
 *
 * Everything else keeps the tombstones and prunes the shadowed operations. Where a
 * daemon owns the directory it holds the knowledge and decides, and it is the only
 * writer allowed to maintain the shard: `noonien compact` and the online maintenance
 * must not prune the shadowed operations there either, because a shadowed operation is
 * exactly the evidence the daemon's gate reads. They keep their view whole instead. That
 * is why this is one function.
 */
export async function collectionDecision(
  config: Config,
  log: ShardLog,
): Promise<CollectionDecision> {
  if (config.backend === "memory") {
    return { allowed: true, reason: undefined, contradicted: false, daemon: false }
  }
  // A daemon owns a local directory, never an object store; a stray knowledge file in
  // the root directory must not stop an s3 node from maintaining its shards.
  const directory = scopeDirectory(config.directory, config.scope)
  if (config.backend === "file" && (await hasPeerKnowledge(directory))) {
    return {
      allowed: false,
      contradicted: false,
      daemon: true,
      reason: "a daemon owns this directory: it holds the peer knowledge and collects",
    }
  }
  if (!config.collect) {
    return {
      allowed: false,
      contradicted: false,
      daemon: false,
      reason: "prune only: set NOONIEN_GC=true where this directory is written by this node alone",
    }
  }
  const foreign = (await log.shards()).filter((name) => !isOwnShardFile(config.nodeId, name))
  if (foreign.length > 0) {
    return {
      allowed: false,
      contradicted: true,
      daemon: false,
      reason:
        `NOONIEN_GC is set, but the directory holds another node's shard ` +
        `(${foreign.join(", ")}): collecting could lose its unsynced writes, so only ` +
        "the shadowed operations were pruned",
    }
  }
  return { allowed: true, reason: undefined, contradicted: false, daemon: false }
}

/**
 * Build the graph used by `noonien import`. It authors its own
 * `<node>-import` shard, so the import can run while the node's server is live:
 * a distinct author never collides on the node id and convergence merges the two
 * shards. Re-importing the same file is idempotent.
 */
export function createImportGraph(source: NodeJS.ProcessEnv = process.env): MemoryGraph {
  const env = effectiveEnv(source)
  const config = loadConfig(env)
  return new MemoryGraph(
    new ShardLog(createBackend(config, source), `${config.nodeId}${IMPORT_SHARD_SUFFIX}`),
    undefined,
    { env, sourceEnv: source, scope: config.scope },
  )
}

function parseBackend(value: string | undefined): BackendKind {
  const trimmed = nonEmptyTrimmed(value)?.toLowerCase()
  if (trimmed === undefined || trimmed === "file") {
    return "file"
  }
  if (trimmed === "memory" || trimmed === "s3") {
    return trimmed
  }
  throw new Error(`Unknown NOONIEN_BACKEND: ${value} (expected "file", "memory" or "s3")`)
}

function parseS3Settings(env: NodeJS.ProcessEnv): S3Settings {
  const bucket = nonEmptyTrimmed(env["NOONIEN_S3_BUCKET"])
  if (bucket === undefined) {
    throw new Error("NOONIEN_BACKEND=s3 requires NOONIEN_S3_BUCKET")
  }
  const endpoint = nonEmptyTrimmed(env["NOONIEN_S3_ENDPOINT"])
  return {
    bucket,
    region: nonEmptyTrimmed(env["NOONIEN_S3_REGION"]) ?? "us-east-1",
    endpoint,
    forcePathStyle: parseFlag(
      env["NOONIEN_S3_FORCE_PATH_STYLE"],
      endpoint !== undefined,
      "NOONIEN_S3_FORCE_PATH_STYLE",
    ),
    prefix: normalizePrefix(env["NOONIEN_S3_PREFIX"]),
  }
}

function normalizePrefix(value: string | undefined): string {
  const trimmed = nonEmptyTrimmed(value)
  if (trimmed === undefined) {
    return ""
  }
  return trimmed.endsWith("/") ? trimmed : `${trimmed}/`
}

export function createRootBackend(config: Config): SyncBackend {
  switch (config.backend) {
    case "file":
      return new FileBackend(config.directory)
    case "memory":
      return new MemoryBackend()
    case "s3":
      if (config.s3 === undefined) {
        throw new Error("S3 backend selected without S3 settings")
      }
      return S3Backend.fromConfig(config.s3)
  }
}

export function createBackend(
  config: Config,
  source: NodeJS.ProcessEnv = process.env,
  options: { readonly allowUnsealed?: boolean } = {},
): SyncBackend {
  const scoped = createRootBackend(config).scoped(config.scope)
  if (config.keyFile === undefined) {
    return scoped
  }
  return new SealedBackend(scoped, loadSealingKey(config.keyFile, source), {
    ...options,
    scope: config.scope,
  })
}
