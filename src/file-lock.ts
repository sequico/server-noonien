// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomBytes } from "node:crypto"
import { open, readFile, stat, unlink, utimes } from "node:fs/promises"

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

/** Remove a holder file only while it still carries this holder's token (CAS release). */
export async function removeOwnHolderFile(path: string, token: string): Promise<void> {
  try {
    if ((await readFile(path, "utf8")) === token) {
      await unlink(path)
    }
  } catch {
    // Missing already (released or stolen as stale): nothing of ours to remove.
  }
}

/** Keep a held lock fresh so a long operation is not mistaken for an abandoned one. */
export function startHolderHeartbeat(path: string, heartbeatMs: number): NodeJS.Timeout {
  const timer = setInterval(() => {
    const now = new Date()
    void utimes(path, now, now).catch(() => undefined)
  }, heartbeatMs)
  timer.unref()
  return timer
}

/** True when a holder file is older than the stale window (distance-based, clock-safe). */
export async function holderIsStale(path: string, staleMs: number): Promise<boolean> {
  try {
    const info = await stat(path)
    return Math.abs(Date.now() - info.mtimeMs) > staleMs
  } catch {
    return false
  }
}

/**
 * Remove a stale holder file, re-checking its mtime immediately before the unlink so
 * a live holder that just refreshed it is not stolen. Returns true when removed.
 */
export async function stealStaleHolderFile(path: string, staleMs: number): Promise<boolean> {
  try {
    const before = await stat(path)
    if (Math.abs(Date.now() - before.mtimeMs) <= staleMs) {
      return false
    }
    const again = await stat(path)
    if (again.mtimeMs !== before.mtimeMs) {
      return false
    }
    await unlink(path)
    return true
  } catch {
    return false
  }
}
