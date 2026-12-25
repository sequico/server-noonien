// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomBytes } from "node:crypto"
import { chmodSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { chmod, open, rename, unlink } from "node:fs/promises"

export interface AtomicWriteOptions {
  readonly mode?: number
}

/** Write a file through a synced temporary sibling and an atomic rename. */
export async function writeFileAtomic(
  path: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    const handle = await open(temporary, "w", options.mode)
    try {
      await handle.writeFile(data)
      await handle.sync()
    } finally {
      await handle.close()
    }
    if (options.mode !== undefined) {
      await chmod(temporary, options.mode)
    }
    await rename(temporary, path)
    if (options.mode !== undefined) {
      await chmod(path, options.mode).catch(() => undefined)
    }
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
}

/** Synchronous sibling of {@link writeFileAtomic} for startup settings writes. */
export function writeFileAtomicSync(
  path: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    writeFileSync(temporary, data, {
      encoding: "utf8",
      ...(options.mode === undefined ? {} : { mode: options.mode }),
    })
    if (options.mode !== undefined) {
      chmodSync(temporary, options.mode)
    }
    renameSync(temporary, path)
    if (options.mode !== undefined) {
      chmodSync(path, options.mode)
    }
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // Keep the original failure when cleanup is not possible.
    }
    throw error
  }
}
