// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { nonEmptyTrimmed } from "./env.js"

/** The home directory a path expands against: HOME, then USERPROFILE, then the OS user. */
export function homeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return env["HOME"] || env["USERPROFILE"] || homedir()
}

/**
 * Expand a leading `~` (alone or `~/...`) and trim surrounding whitespace.
 * Returns undefined for an absent or empty value. Relative paths stay relative;
 * callers that need an absolute path use {@link resolvePath}.
 */
export function expandPath(
  value: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const trimmed = nonEmptyTrimmed(value)
  if (trimmed === undefined) {
    return undefined
  }
  const home = homeDirectory(env)
  if (trimmed === "~") {
    return home
  }
  return trimmed.startsWith("~/") ? join(home, trimmed.slice(2)) : trimmed
}

/** Expand `~` and resolve a relative path against the working directory. */
export function resolvePath(value: string, env: NodeJS.ProcessEnv = process.env): string {
  const expanded = expandPath(value, env) ?? ""
  return isAbsolute(expanded) ? expanded : resolve(expanded)
}

/** The directory of one scope inside a store root; `default` keeps the root itself. */
export function scopeDirectory(directory: string, scope: string): string {
  return scope === "default" ? directory : join(directory, "scopes", scope)
}
