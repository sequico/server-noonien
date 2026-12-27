// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomBytes } from "node:crypto"
import type { Dirent, Stats } from "node:fs"
import {
  type FileHandle,
  link,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  stat,
  unlink,
} from "node:fs/promises"
import { dirname, join } from "node:path"
import { compareStrings, sha256Hex } from "../canonical.js"
import { isNotFound } from "../errors.js"
import {
  createHolderFile,
  holderToken,
  removeOwnHolderFile,
  startHolderHeartbeat,
  stealStaleHolderFile,
} from "../file-lock.js"
import { fileStatToken } from "../file-stat.js"
import { scopeDirectory } from "../paths.js"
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

/** How long a lock file may live before it is considered abandoned. */
const LOCK_STALE_MS = 10_000
/** How often a held lock's mtime is refreshed, well under the stale timeout. */
const LOCK_HEARTBEAT_MS = LOCK_STALE_MS / 3
/** Delay between lock attempts, in milliseconds. */
const LOCK_RETRY_MS = 20
/**
 * The longest a writer waits for a lock a live holder keeps refreshing. A lock is
 * stolen only when it goes stale; a compaction that legitimately runs longer than the
 * stale timeout is waited out (bounded) instead of failing the write. It is the
 * contention budget the object-store backend shares, so the two wait alike.
 */
const LOCK_MAX_WAIT_MS = CONTENTION_BUDGET_MS

/**
 * Shards as `<name>.jsonl` files inside one directory. Point the directory at
 * any folder a syncer replicates (Syncthing, Dropbox, a shared mount), at a git
 * working tree, or at a local path for a single machine.
 *
 * A shard has one writer by design, but `append` and `replace` from different
 * processes must not interleave: both take an exclusive `<name>.lock` file, so a
 * compaction running while a server appends fails loudly (or waits) instead of
 * silently dropping the append, and an append guarded by the token it was derived
 * from fails loudly instead of repeating a spent sequence. The lock is released on
 * every path and an abandoned one is stolen after {@link LOCK_STALE_MS}.
 */
export class FileBackend implements SyncBackend {
  readonly kind = "file" as const
  private readonly directory: string

  constructor(directory: string) {
    this.directory = directory
  }

  scoped(scope: string): SyncBackend {
    if (scope === "default") {
      return this
    }
    return new FileBackend(scopeDirectory(this.directory, scope))
  }

  /** Resolve one validated object key under the store directory. */
  private objectPath(key: string): string {
    assertObjectKey(key)
    return join(this.directory, ...key.split("/"))
  }

  async list(): Promise<string[]> {
    const entries = await readDirectory(this.directory)
    if (entries === undefined) {
      return []
    }
    return entries
      .filter((entry) => entry.isFile() && isShardName(entry.name))
      .map((entry) => entry.name)
      .sort()
  }

  async read(name: string): Promise<string | undefined> {
    assertShardName(name)
    try {
      return await readFile(join(this.directory, name), "utf8")
    } catch (error) {
      if (isNotFound(error)) {
        return undefined
      }
      throw error
    }
  }

  async stat(name: string): Promise<ShardStat | undefined> {
    assertShardName(name)
    try {
      const info = await stat(join(this.directory, name))
      // mtime alone has millisecond resolution and `rename` can reuse it, so the
      // inode and the change time are part of the token: a rewrite is a new inode and
      // a new ctime, even on mounts where the inode is `0`. The byte length is part of
      // it too: on a mount whose timestamps are coarse (a network mount, an old
      // filesystem) two writes in one tick share all three, and an append guarded by
      // that token would be allowed to spend a sequence already spent.
      return {
        token: fileStatToken(info),
        size: info.size,
      }
    } catch (error) {
      if (isNotFound(error)) {
        return undefined
      }
      throw error
    }
  }

  async append(name: string, text: string, expected?: string): Promise<ShardStat | undefined> {
    assertShardName(name)
    await mkdir(this.directory, { recursive: true })
    return withLock(this.directory, name, async () => {
      if (expected !== undefined && (await this.tokenOf(name)) !== expected) {
        // The caller stamped its content from a shard that has since moved: writing
        // now would spend a sequence another writer already spent.
        throw shardChanged(name)
      }
      // Opened, written and synced rather than `appendFile`: the caller answers the
      // agent once this returns, so the bytes must be on disk, not in the page cache.
      const handle = await open(join(this.directory, name), "a")
      try {
        await handle.writeFile(text)
        await handle.sync()
        // Stat while the lock is held: this token belongs to exactly the append we
        // just made, so the caller may safely update its write-through cache with it.
        const info = await handle.stat()
        return { token: fileStatToken(info), size: info.size }
      } finally {
        await handle.close()
      }
    })
  }

  /** The change token of a shard, or {@link NO_SHARD} when it does not exist. */
  private async tokenOf(name: string): Promise<string> {
    return (await this.stat(name))?.token ?? NO_SHARD
  }

  /** The object layer's token for a file, or `undefined` when it is absent. */
  private async objectStat(path: string): Promise<ObjectStat | undefined> {
    try {
      return objectStatOf(await stat(path))
    } catch (error) {
      if (isNotFound(error)) {
        return undefined
      }
      throw error
    }
  }

  async getObject(key: string): Promise<ObjectRead | undefined> {
    const path = this.objectPath(key)
    let handle: FileHandle
    try {
      handle = await open(path, "r")
    } catch (error) {
      if (isNotFound(error)) {
        return undefined
      }
      throw error
    }
    try {
      const info = await handle.stat()
      const bytes = await handle.readFile()
      return { bytes: new Uint8Array(bytes), ...objectStatOf(info) }
    } catch (error) {
      if (isNotFound(error)) {
        return undefined
      }
      throw error
    } finally {
      await handle.close()
    }
  }

  async statObject(key: string): Promise<ObjectStat | undefined> {
    return this.objectStat(this.objectPath(key))
  }

  async putObject(
    key: string,
    bytes: Uint8Array | string,
    expected: string | undefined,
  ): Promise<void> {
    const path = this.objectPath(key)
    const data = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes
    await mkdir(dirname(path), { recursive: true })
    if (expected === undefined) {
      const temp = join(dirname(path), `.noonien-${randomBytes(8).toString("hex")}.tmp`)
      try {
        const handle = await open(temp, "w")
        try {
          await handle.writeFile(data)
          await handle.sync()
        } finally {
          await handle.close()
        }
        try {
          await link(temp, path)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw objectChanged(key)
          }
          throw error
        }
      } finally {
        await unlink(temp).catch(() => undefined)
      }
      return
    }
    await withLock(this.directory, objectLockName(key), async () => {
      const current = await this.objectStat(path)
      if (current === undefined || current.token !== expected) {
        throw objectChanged(key)
      }
      const temp = join(dirname(path), `.noonien-${randomBytes(8).toString("hex")}.tmp`)
      try {
        const handle = await open(temp, "w")
        try {
          await handle.writeFile(data)
          await handle.sync()
        } finally {
          await handle.close()
        }
        const again = await this.objectStat(path)
        if (again === undefined || again.token !== expected) {
          throw objectChanged(key)
        }
        await rename(temp, path)
      } catch (error) {
        await unlink(temp).catch(() => undefined)
        throw error
      }
    })
  }

  async deleteObject(key: string, expected: string | undefined): Promise<void> {
    const path = this.objectPath(key)
    await mkdir(this.directory, { recursive: true })
    await withLock(this.directory, objectLockName(key), async () => {
      const current = await this.objectStat(path)
      if (current === undefined || expected === undefined || current.token !== expected) {
        throw objectChanged(key)
      }
      try {
        await unlink(path)
      } catch (error) {
        if (isNotFound(error)) {
          throw objectChanged(key)
        }
        throw error
      }
    })
  }

  async listObjects(prefix: string): Promise<ObjectInfo[]> {
    assertObjectPrefix(prefix)
    const objects: ObjectInfo[] = []
    await walkObjects(this.directory, "", prefix, objects)
    objects.sort((left, right) => compareStrings(left.key, right.key))
    return objects
  }

  /**
   * Rewrite a shard through a temporary file in the same directory, synced and
   * then renamed over the target, so readers see either the whole old shard or
   * the whole new one — a crash midway can never truncate the shard. The
   * read-check and the rename run while holding the shard lock, so an append
   * cannot slip in between and be dropped. The temporary file is removed on any
   * caught failure; only a hard crash can leave one behind, and `list` ignores
   * anything that is not a `.jsonl` shard.
   */
  async replace(name: string, text: string, expected: string | undefined): Promise<void> {
    assertShardName(name)
    await mkdir(this.directory, { recursive: true })
    await withLock(this.directory, name, async () => {
      const target = join(this.directory, name)
      const temp = join(this.directory, `${name}.${randomBytes(8).toString("hex")}.tmp`)
      try {
        const handle = await open(temp, "w")
        try {
          await handle.writeFile(text)
          await handle.sync()
        } finally {
          await handle.close()
        }
        if ((await this.read(name)) !== expected) {
          throw shardChanged(name)
        }
        await rename(temp, target)
      } catch (error) {
        await unlink(temp).catch(() => undefined)
        throw error
      }
    })
  }
}

/** The object metadata of one filesystem stat. */
function objectStatOf(info: Stats): ObjectStat {
  return { token: fileStatToken(info), size: info.size, modifiedAt: info.mtimeMs }
}

function isIgnoredStoreEntry(name: string): boolean {
  return (
    name.startsWith(".noonien-") ||
    name === ".nooniend-peers.json" ||
    name.endsWith(".lock") ||
    name.endsWith(".tmp")
  )
}

function relativeObjectKey(relative: string, name: string): string {
  return relative === "" ? name : `${relative}/${name}`
}

async function collectFileObject(
  path: string,
  key: string,
  prefix: string,
  objects: ObjectInfo[],
): Promise<void> {
  if (!key.startsWith(prefix)) {
    return
  }
  const info = await stat(path)
  objects.push({ key, ...objectStatOf(info) })
}

async function walkObjects(
  directory: string,
  relative: string,
  prefix: string,
  objects: ObjectInfo[],
): Promise<void> {
  const entries = await readDirectory(directory)
  if (entries === undefined) {
    return
  }
  for (const entry of entries) {
    if (isIgnoredStoreEntry(entry.name)) {
      continue
    }
    const key = relativeObjectKey(relative, entry.name)
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      await walkObjects(path, key, prefix, objects)
    } else if (entry.isFile()) {
      await collectFileObject(path, key, prefix, objects)
    }
  }
}

/** The per-object lock name guarding conditional writes and deletes. */
function objectLockName(key: string): string {
  return `object-${sha256Hex(key).slice(0, 24)}`
}

/** Read a directory, or `undefined` when it does not exist yet. */
async function readDirectory(directory: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (isNotFound(error)) {
      return undefined
    }
    throw error
  }
}

/** Run `task` while holding this shard's exclusive lock, then release it. */
async function withLock<T>(directory: string, name: string, task: () => Promise<T>): Promise<T> {
  const lockPath = join(directory, `${name}.lock`)
  // A random token names this holder, so a lock stolen as stale is never released
  // by the process that no longer owns it.
  const token = holderToken()
  const deadline = Date.now() + LOCK_MAX_WAIT_MS
  for (;;) {
    if (await createHolderFile(lockPath, token)) {
      // Keep the lock fresh while the task runs, so a long append or rewrite is
      // never mistaken for an abandoned lock and stolen by another process.
      const heartbeat = startHolderHeartbeat(lockPath, LOCK_HEARTBEAT_MS)
      try {
        return await task()
      } finally {
        heartbeat.stop()
        await removeOwnHolderFile(lockPath, token)
      }
    }
    if (await stealStaleHolderFile(lockPath, LOCK_STALE_MS)) {
      continue
    }
    if (Date.now() >= deadline) {
      throw shardContended(name)
    }
    await delay(LOCK_RETRY_MS)
  }
}
