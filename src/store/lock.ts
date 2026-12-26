// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { closeSync, fstatSync, openSync, readFileSync, statSync, unlinkSync } from "node:fs"
import { mkdir, open, readdir, rmdir, stat, unlink } from "node:fs/promises"
import { join } from "node:path"
import {
  createHolderFile,
  holderToken,
  removeOwnHolderFile,
  sameHolderFile,
  startHolderHeartbeat,
  stealStaleHolderFile,
} from "../file-lock.js"
import { delay } from "../sync/backend.js"

/** The directory that holds the store lock's holder files (ignored by shard listing). */
export const LOCKS_DIRECTORY = ".noonien-locks"
const GUARD_FILE = ".guard"
const EXCLUSIVE_FILE = "exclusive"
const SHARED_PREFIX = "shared-"

/** How long a holder file may live without a heartbeat before it is stale. */
const LOCK_STALE_MS = 30_000
/** How often a held lock refreshes its mtime. */
const HEARTBEAT_MS = 5_000
/** How long a waiter retries when the lock is contended. */
const DEFAULT_WAIT_MS = 30_000
const RETRY_MS = 25

/** True when another holder makes the requested lock unavailable. */
export class StoreLockedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "StoreLockedError"
  }
}

/** A held shared or exclusive store lock. */
export interface StoreLock {
  readonly directory: string
  readonly mode: "shared" | "exclusive"
  release(): Promise<void>
}

interface LockExitState {
  readonly held: Map<string, string>
  installed: boolean
}

const LOCK_EXIT_STATE = Symbol.for("server-noonien.store-lock-state")

/** Shared across module instances (tests isolate modules per file) so one exit hook suffices. */
function lockExitState(): LockExitState {
  const container = process as unknown as Record<symbol, LockExitState | undefined>
  let state = container[LOCK_EXIT_STATE]
  if (state === undefined) {
    state = { held: new Map(), installed: false }
    container[LOCK_EXIT_STATE] = state
  }
  return state
}

const exitState = lockExitState()

/** Remove only the lock files still carrying this process's token; a stolen lock is left alone. */
export function releaseHeldLocksSync(): void {
  for (const [path, token] of exitState.held) {
    let fd: number | undefined
    try {
      fd = openSync(path, "r")
      if (readFileSync(fd, "utf8") !== token) {
        continue
      }
      const info = fstatSync(fd)
      if (sameHolderFile(info, statSync(path))) {
        unlinkSync(path)
      }
    } catch {
      // already gone
    } finally {
      if (fd !== undefined) {
        try {
          closeSync(fd)
        } catch {
          // already closed
        }
      }
    }
  }
  exitState.held.clear()
}

function installExitHook(): void {
  if (exitState.installed) {
    return
  }
  exitState.installed = true
  process.on("exit", releaseHeldLocksSync)
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: guard acquisition retries with stale takeover and deadline checks
async function takeGuard(locksDir: string, deadline: number): Promise<string | undefined> {
  const guard = join(locksDir, GUARD_FILE)
  const token = holderToken()
  for (;;) {
    try {
      const handle = await open(guard, "wx")
      try {
        await handle.writeFile(token)
      } catch (error) {
        await handle.close()
        await unlink(guard).catch(() => undefined)
        throw error
      }
      await handle.close()
      return token
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ENOENT") {
        await mkdir(locksDir, { recursive: true })
        continue
      }
      if (code !== "EEXIST") {
        throw error
      }
      if (await stealStaleHolderFile(guard, LOCK_STALE_MS)) {
        continue
      }
      if (Date.now() >= deadline) {
        return undefined
      }
      await delay(RETRY_MS)
    }
  }
}

async function dropGuard(locksDir: string, token: string): Promise<void> {
  await removeOwnHolderFile(join(locksDir, GUARD_FILE), token)
}

async function liveHolders(locksDir: string, prefix: string): Promise<string[]> {
  let entries: string[]
  try {
    entries = await readdir(locksDir)
  } catch {
    return []
  }
  const live: string[] = []
  for (const name of entries) {
    if (!name.startsWith(prefix)) {
      continue
    }
    const path = join(locksDir, name)
    try {
      const info = await stat(path)
      if (Date.now() - info.mtimeMs <= LOCK_STALE_MS) {
        live.push(name)
      } else if (!(await stealStaleHolderFile(path, LOCK_STALE_MS))) {
        // Refreshed between the two checks, or already gone; still present means live.
        if ((await stat(path).catch(() => undefined)) !== undefined) {
          live.push(name)
        }
      }
    } catch {
      // gone
    }
  }
  return live
}

/**
 * Acquire the store-wide shared or exclusive lock for a directory. A shared
 * lock is held by every running server/daemon and every mutating CLI command;
 * the exclusive lock is held by `noonien upgrade`/`reseal` and refused while a
 * shared holder is live.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: lock acquisition handles shared/exclusive modes, waiting and stale holders
export async function acquireStoreLock(
  directory: string,
  mode: "shared" | "exclusive",
  options: { readonly waitMs?: number } = {},
): Promise<StoreLock> {
  const waitMs = options.waitMs ?? (mode === "exclusive" ? 0 : DEFAULT_WAIT_MS)
  const deadline = Date.now() + waitMs
  const locksDir = join(directory, LOCKS_DIRECTORY)
  await mkdir(locksDir, { recursive: true })
  const token = holderToken()
  const filename =
    mode === "shared" ? `${SHARED_PREFIX}${process.pid}-${token.split(":")[1]}` : EXCLUSIVE_FILE
  const path = join(locksDir, filename)
  for (;;) {
    const guardToken = await takeGuard(locksDir, Math.max(deadline, Date.now() + 5_000))
    if (guardToken === undefined) {
      if (Date.now() >= deadline) {
        throw new StoreLockedError(
          `store ${directory} is busy: the lock guard did not free in time`,
        )
      }
      await delay(RETRY_MS)
      continue
    }
    let acquired = false
    let wait = false
    let failure: StoreLockedError | undefined
    try {
      const exclusiveLive = (await liveHolders(locksDir, EXCLUSIVE_FILE)).length > 0
      const sharedLive = await liveHolders(locksDir, SHARED_PREFIX)
      if (mode === "exclusive" && (exclusiveLive || sharedLive.length > 0)) {
        if (Date.now() >= deadline) {
          failure = new StoreLockedError(
            `store ${directory} is in use: another process holds a ${exclusiveLive ? "exclusive" : "shared"} lock`,
          )
        } else {
          wait = true
        }
      } else if (mode === "shared" && exclusiveLive) {
        if (Date.now() >= deadline) {
          failure = new StoreLockedError(
            `store ${directory} is locked exclusively by another process`,
          )
        } else {
          wait = true
        }
      } else {
        acquired = await createHolderFile(path, token)
      }
    } finally {
      await dropGuard(locksDir, guardToken)
    }
    if (failure !== undefined) {
      throw failure
    }
    if (wait) {
      await delay(RETRY_MS)
      continue
    }
    if (!acquired) {
      throw new StoreLockedError(`store ${directory} could not be locked`)
    }
    exitState.held.set(path, token)
    installExitHook()
    let released = false
    let releasing: Promise<void> | undefined
    const heartbeat = startHolderHeartbeat(path, HEARTBEAT_MS)
    return {
      directory,
      mode,
      release() {
        if (released) {
          return Promise.resolve()
        }
        if (releasing !== undefined) {
          return releasing
        }
        releasing = (async () => {
          const guardToken = await takeGuard(locksDir, Date.now() + 5_000)
          if (guardToken === undefined) {
            throw new StoreLockedError(
              `store ${directory} could not be released: the lock guard did not free in time`,
            )
          }
          released = true
          heartbeat.stop()
          exitState.held.delete(path)
          try {
            await removeOwnHolderFile(path, token)
          } finally {
            await dropGuard(locksDir, guardToken)
          }
          await rmdir(locksDir).catch(() => undefined)
        })().finally(() => {
          releasing = undefined
        })
        return releasing
      },
    }
  }
}
