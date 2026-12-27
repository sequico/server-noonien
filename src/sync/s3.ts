// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { compareStrings } from "../canonical.js"
import {
  assertObjectKey,
  assertObjectPrefix,
  assertShardName,
  CONTENTION_BUDGET_MS,
  delay,
  isShardName,
  NO_SHARD,
  type ObjectInfo,
  type ObjectRead,
  type ObjectStat,
  objectChanged,
  type ShardStat,
  type SyncBackend,
  shardChanged,
  shardContended,
} from "./backend.js"

/** An object and the version token a conditional write must match. */
export interface VersionedObject {
  readonly content: string | Uint8Array
  readonly version: string
  readonly modifiedAt?: number
}

/** One entry from an S3 ListObjects response: its key and cheap metadata. */
export interface S3ListEntry extends ObjectStamp {
  readonly key: string
}

/** The subset of S3 object operations a shard store needs. */
export interface S3Operations {
  list(prefix: string): Promise<string[]>
  /**
   * ListObjects with the size/ETag/LastModified the response already carries, avoiding
   * one HEAD per object. Optional: backends without it fall back to list() + head().
   */
  listEntries?(prefix: string): Promise<S3ListEntry[]>
  /** The object and its version token, or `undefined` when it does not exist. */
  getVersioned(key: string): Promise<VersionedObject | undefined>
  /** The object's version token and byte length without fetching the body. */
  head(key: string): Promise<ObjectStamp | undefined>
  /**
   * Write `content` only while the object still has `version` (`undefined` means
   * it must not exist yet). Returns `false` when the precondition failed, so the
   * caller can retry against the new version.
   */
  putConditional(
    key: string,
    content: string | Uint8Array,
    version: string | undefined,
  ): Promise<boolean>
  /** Delete an object conditionally on `version`; false when it no longer matches. */
  delete(key: string, version?: string): Promise<boolean>
}

/** An object's cheap fingerprint: its version token and byte length. */
export interface ObjectStamp {
  readonly version: string
  readonly size: number
  readonly modifiedAt?: number
}

/** The UTF-8 text of a versioned object's string or binary content. */
function versionedText(object: VersionedObject): string {
  return typeof object.content === "string"
    ? object.content
    : Buffer.from(object.content).toString("utf8")
}

/** The exact bytes of a versioned object's string or binary content. */
function versionedBytes(object: VersionedObject): Uint8Array {
  return typeof object.content === "string"
    ? new Uint8Array(Buffer.from(object.content, "utf8"))
    : new Uint8Array(object.content)
}

/** One listed object's store-relative info, or `undefined` when outside the key prefix. */
function entryObjectInfo(entry: S3ListEntry, prefix: string): ObjectInfo | undefined {
  if (!entry.key.startsWith(prefix)) {
    return undefined
  }
  return {
    key: entry.key.slice(prefix.length),
    token: entry.version,
    size: entry.size,
    modifiedAt: entry.modifiedAt ?? 0,
  }
}

function entriesToObjectInfos(entries: readonly S3ListEntry[], prefix: string): ObjectInfo[] {
  const objects: ObjectInfo[] = []
  for (const entry of entries) {
    const info = entryObjectInfo(entry, prefix)
    if (info !== undefined) {
      objects.push(info)
    }
  }
  return objects
}

async function keysToObjectInfos(
  operations: S3Operations,
  keys: readonly string[],
  prefix: string,
): Promise<ObjectInfo[]> {
  const objects: ObjectInfo[] = []
  for (const full of keys) {
    if (!full.startsWith(prefix)) {
      continue
    }
    const head = await operations.head(full)
    if (head === undefined) {
      continue
    }
    objects.push({
      key: full.slice(prefix.length),
      token: head.version,
      size: head.size,
      modifiedAt: head.modifiedAt ?? 0,
    })
  }
  return objects
}

/** Connection settings for an S3-compatible object store. */
export interface AwsS3Config {
  readonly bucket: string
  readonly region: string
  readonly endpoint: string | undefined
  readonly forcePathStyle: boolean
}

/** An {@link AwsS3Config} plus the key prefix all shards live under. */
export interface S3Settings extends AwsS3Config {
  readonly prefix: string
}

/** Loads the concrete S3 operations on first use, keeping the SDK optional. */
export type S3OperationsLoader = () => Promise<S3Operations>

/** First wait between two conditional attempts, doubling up to a cap. */
const CONTENTION_BACKOFF_MS = 20
/** Longest wait between two conditional attempts: contention is a wait, not a spin. */
const CONTENTION_BACKOFF_MAX_MS = 1000

/**
 * Shards as objects in an S3-compatible bucket (AWS S3, Cloudflare R2,
 * Contabo, MinIO, ...). Appends and rewrites are conditional writes guarded by
 * the object's version token: if another writer touched the object in between,
 * the write is retried against the new version, so a shared node id can no
 * longer lose an append silently. One writer per node id stays the recommended
 * setup.
 */
export class S3Backend implements SyncBackend {
  readonly kind = "s3" as const
  private readonly prefix: string
  private readonly load: S3OperationsLoader
  private loaded: Promise<S3Operations> | undefined

  constructor(prefix: string, load: S3OperationsLoader) {
    this.prefix = prefix
    this.load = load
  }

  /** Build a backend that loads `@aws-sdk/client-s3` on first use. */
  static fromConfig(settings: S3Settings): S3Backend {
    return new S3Backend(settings.prefix, () =>
      import("./s3-aws.js").then((module) => module.createAwsS3Operations(settings)),
    )
  }

  scoped(scope: string): SyncBackend {
    if (scope === "default") {
      return this
    }
    return new S3Backend(`${this.prefix}scopes/${scope}/`, this.load)
  }

  async getObject(key: string): Promise<ObjectRead | undefined> {
    assertObjectKey(key)
    const operations = await this.operations()
    const object = await operations.getVersioned(this.prefix + key)
    if (object === undefined) {
      return undefined
    }
    const bytes = versionedBytes(object)
    return {
      bytes,
      token: object.version,
      size: bytes.byteLength,
      modifiedAt: object.modifiedAt ?? 0,
    }
  }

  async statObject(key: string): Promise<ObjectStat | undefined> {
    assertObjectKey(key)
    const operations = await this.operations()
    const object = await operations.head(this.prefix + key)
    return object === undefined
      ? undefined
      : { token: object.version, size: object.size, modifiedAt: object.modifiedAt ?? 0 }
  }

  async putObject(
    key: string,
    bytes: Uint8Array | string,
    expected: string | undefined,
  ): Promise<void> {
    assertObjectKey(key)
    const operations = await this.operations()
    if (!(await operations.putConditional(this.prefix + key, bytes, expected))) {
      throw objectChanged(key)
    }
  }

  async deleteObject(key: string, expected: string | undefined): Promise<void> {
    assertObjectKey(key)
    if (expected === undefined) {
      throw objectChanged(key)
    }
    const operations = await this.operations()
    if ((await operations.delete(this.prefix + key, expected)) === false) {
      throw objectChanged(key)
    }
  }

  async listObjects(prefix: string): Promise<ObjectInfo[]> {
    assertObjectPrefix(prefix)
    const operations = await this.operations()
    const fullPrefix = this.prefix + prefix
    const objects =
      operations.listEntries !== undefined
        ? entriesToObjectInfos(await operations.listEntries(fullPrefix), this.prefix)
        : await keysToObjectInfos(operations, await operations.list(fullPrefix), this.prefix)
    objects.sort((left, right) => compareStrings(left.key, right.key))
    return objects
  }

  /**
   * Shard summaries from one ListObjects pass when the backend supplies metadata
   * (S3 avoids one HEAD per shard); otherwise falls back to list() + head().
   */
  async listShardStats(): Promise<readonly { readonly name: string; readonly stat: ShardStat }[]> {
    const operations = await this.operations()
    let entries: readonly S3ListEntry[]
    if (operations.listEntries !== undefined) {
      entries = await operations.listEntries(this.prefix)
    } else {
      const listed: S3ListEntry[] = []
      for (const key of await operations.list(this.prefix)) {
        const head = await operations.head(key)
        if (head === undefined) {
          continue
        }
        listed.push({
          key,
          version: head.version,
          size: head.size,
          ...(head.modifiedAt === undefined ? {} : { modifiedAt: head.modifiedAt }),
        })
      }
      entries = listed
    }
    const shards: { name: string; stat: ShardStat }[] = []
    for (const entry of entries) {
      if (!entry.key.startsWith(this.prefix)) {
        continue
      }
      const name = entry.key.slice(this.prefix.length)
      if (!isShardName(name)) {
        continue
      }
      shards.push({ name, stat: { token: entry.version, size: entry.size } })
    }
    return shards.sort((left, right) => compareStrings(left.name, right.name))
  }

  async list(): Promise<string[]> {
    const operations = await this.operations()
    return (await operations.list(this.prefix))
      .map((key) => key.slice(this.prefix.length))
      .filter(isShardName)
      .sort()
  }

  async read(name: string): Promise<string | undefined> {
    assertShardName(name)
    const operations = await this.operations()
    const object = await operations.getVersioned(this.prefix + name)
    return object === undefined ? undefined : versionedText(object)
  }

  async stat(name: string): Promise<ShardStat | undefined> {
    assertShardName(name)
    const operations = await this.operations()
    const object = await operations.head(this.prefix + name)
    return object === undefined ? undefined : { token: object.version, size: object.size }
  }

  async append(name: string, text: string, expected?: string): Promise<ShardStat | undefined> {
    assertShardName(name)
    await this.conditional(name, (current) => {
      if (expected !== undefined && (current?.version ?? NO_SHARD) !== expected) {
        // The object moved under the content this caller derived from, so appending
        // would write a sequence another writer already spent.
        throw shardChanged(name)
      }
      const currentText = current === undefined ? "" : versionedText(current)
      return `${currentText}${text}`
    })
    // Object stores have no in-place append: their conditional put returns no
    // post-write stat here, so callers fall back to a full shard read.
    return undefined
  }

  async replace(name: string, text: string, expected: string | undefined): Promise<void> {
    assertShardName(name)
    await this.conditional(name, (current) => {
      const currentText = current === undefined ? undefined : versionedText(current)
      if (currentText !== expected) {
        throw shardChanged(name)
      }
      return text
    })
  }

  /**
   * Run one conditional write, re-reading the object on a lost race and waiting
   * between attempts until the contention budget runs out: two writers on one node id
   * serialize instead of one of them failing on the first collision.
   *
   * `build` gets the object as it is now and returns what to write; it throws when what
   * it read cannot be used — a stale token, content that moved — which is the caller's
   * own refusal, not contention, so it is never retried.
   */
  private async conditional(
    name: string,
    build: (current: VersionedObject | undefined) => string,
  ): Promise<void> {
    const operations = await this.operations()
    const key = this.prefix + name
    const deadline = Date.now() + CONTENTION_BUDGET_MS
    for (let attempt = 0; ; attempt += 1) {
      const current = await operations.getVersioned(key)
      const content = build(current)
      if (await operations.putConditional(key, content, current?.version)) {
        return
      }
      if (Date.now() >= deadline) {
        throw shardContended(name)
      }
      await delay(Math.min(CONTENTION_BACKOFF_MAX_MS, CONTENTION_BACKOFF_MS * 2 ** attempt))
    }
  }

  private operations(): Promise<S3Operations> {
    if (this.loaded === undefined) {
      // Clearing `loaded` on failure means a transient load error is retried on
      // the next call instead of being cached as a permanently rejected promise.
      this.loaded = this.load().catch((error: unknown) => {
        this.loaded = undefined
        throw error
      })
    }
    return this.loaded
  }
}
