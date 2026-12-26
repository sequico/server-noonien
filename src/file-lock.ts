// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomBytes } from "node:crypto"
import { closeSync, futimesSync, openSync, type Stats } from "node:fs"
import { open, stat, unlink } from "node:fs/promises"

/** The inode identity and freshness fields that pin a holder file to one path entry. */
export type HolderFileIdentity = Pick<Stats, "dev" | "ino" | "size" | "mtimeMs">

/** True when the path's current file is still the inode and content state opened earlier. */
export function sameHolderFile(
  opened: HolderFileIdentity,
  current: HolderFileIdentity | undefined,
): boolean {
  return (
    current !== undefined &&
    current.dev === opened.dev &&
    current.ino === opened.ino &&
    current.size === opened.size &&
    current.mtimeMs === opened.mtimeMs
  )
}

/** One holder token: process id plus random bytes, unique per lock acquisition. */
export function holderToken(bytes = 8): string {
  return `${process.pid}:${randomBytes(bytes).toString("hex")}`
}

/**
 * Create a lock/holder file exclusively and stamp it with the token. Returns false
 * when another holder already owns the path (`EEXIST`), never overwriting it.
 */
export async function createHolderFile(path: string, token: string): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, "wx")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return false
    }
    throw error
  }
  try {
    await handle.writeFile(token)
  } catch (error) {
    await handle.close()
    await unlink(path).catch(() => undefined)
    throw error
  }
  await handle.close()
  return true
}

/** Remove a holder file only while its pinned inode still carries this token. */
export async function removeOwnHolderFile(path: string, token: string): Promise<void> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, "r")
  } catch {
    return
  }
  try {
    const content = await handle.readFile("utf8")
    if (content !== token) {
      return
    }
    const info = await handle.stat()
    if (!sameHolderFile(info, await stat(path).catch(() => undefined))) {
      return
    }
    await unlink(path)
  } catch {
    // Missing already (released or stolen as stale): nothing of ours to remove.
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** A heartbeat tied to its holder's inode, stopped when the holder releases it. */
export interface HolderHeartbeat {
  stop(): void
}

/** Keep a held lock fresh without touching a replacement file at the same path. */
export function startHolderHeartbeat(path: string, heartbeatMs: number): HolderHeartbeat {
  let fd: number | undefined
  try {
    fd = openSync(path, "r")
  } catch {
    fd = undefined
  }
  const timer = setInterval(() => {
    if (fd === undefined) {
      return
    }
    const now = new Date()
    try {
      futimesSync(fd, now, now)
    } catch {
      // The inode is gone or no longer writable; stealing will resolve the lock.
    }
  }, heartbeatMs)
  timer.unref()
  return {
    stop() {
      clearInterval(timer)
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // Already closed.
        }
        fd = undefined
      }
    },
  }
}

/**
 * Remove a stale holder file only while the pinned inode is still the one at the
 * path and still stale; returns true when removed.
 */
export async function stealStaleHolderFile(path: string, staleMs: number): Promise<boolean> {
  let handle: Awaited<ReturnType<typeof open>>
  try {
    handle = await open(path, "r")
  } catch {
    return false
  }
  try {
    const info = await handle.stat()
    if (Date.now() - info.mtimeMs <= staleMs) {
      return false
    }
    const again = await stat(path)
    if (!sameHolderFile(info, again)) {
      return false
    }
    await unlink(path)
    return true
  } catch {
    return false
  } finally {
    await handle.close().catch(() => undefined)
  }
}
