// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/** The subset of a filesystem stat used to fingerprint a file's identity and content. */
export interface FileStatLike {
  readonly mtimeMs: number
  readonly ctimeMs: number
  readonly ino: number
  readonly size: number
  readonly mode?: number | undefined
}

/**
 * The change token of one file: modification and change time, inode and byte
 * length — optionally permissions too, for configuration and token files whose
 * mode is part of their validity.
 */
export function fileStatToken(stat: FileStatLike, includeMode = false): string {
  const base = `${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}:${stat.size}`
  return includeMode ? `${base}:${stat.mode ?? 0}` : base
}
