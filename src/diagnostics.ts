// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * The single diagnostic channel for the package. Recoverable problems — a
 * malformed shard line, an unreachable peer — are written to stderr, the way the
 * official memory server reports them, so a running server or daemon surfaces
 * them without dying. `console` is banned in `src`, so this is the one writer.
 */

import { currentAuthoringContext } from "./actor.js"
import { nonEmptyTrimmed } from "./env.js"
import { describe } from "./errors.js"
import { effectiveEnv } from "./settings.js"

export { describe }

/** Prefix for the MCP server (`server-noonien`). */
export const MCP_PREFIX = "server-noonien"

/** Prefix for the maintenance CLI (`noonien`). */
export const CLI_PREFIX = "noonien"

/** Prefix for the replication daemon (`nooniend`). */
export const DAEMON_PREFIX = "nooniend"

/**
 * The prefix every message carries. Shared modules (the codec, the shard log) are
 * called from every entry point, so the process sets it once at startup and their
 * messages carry the right command name.
 */
let prefix = MCP_PREFIX

/** Set the process-wide diagnostic prefix, once per entry point. */
export function setPrefix(value: string): void {
  prefix = value
}

type NoticeSink = (level: "warning" | "error", message: string) => boolean
let noticeSink: NoticeSink | undefined

/** Route unsolicited warnings to an active legacy session when one is connected. */
export function setNoticeSink(sink: NoticeSink | undefined): void {
  noticeSink = sink
}

function emit(message: string): void {
  process.stderr.write(`${prefix}: ${message}\n`)
}

/** Report a recoverable problem from the running process. */
export function warn(message: string): void {
  if (currentAuthoringContext()?.notice?.("warning", message) === true) {
    return
  }
  if (noticeSink?.("warning", message) === true) {
    return
  }
  emit(message)
}

/**
 * Structured log line (F7): one JSON object per line on stderr when
 * `NOONIEN_LOG=json`, otherwise the regular diagnostic line. Never stdout,
 * which is the MCP protocol on stdio.
 */
export function logStructured(
  event: string,
  fields: Readonly<Record<string, unknown>> = {},
  level: "info" | "warn" | "error" = "info",
  sourceEnv: NodeJS.ProcessEnv = process.env,
): void {
  if (nonEmptyTrimmed(effectiveEnv(sourceEnv)["NOONIEN_LOG"])?.toLowerCase() === "json") {
    process.stderr.write(
      `${JSON.stringify({ ts: new Date().toISOString(), level, event, ...fields })}\n`,
    )
    return
  }
  const detail = Object.entries(fields)
    .map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`)
    .join(" ")
  emit(`${event}${detail === "" ? "" : ` ${detail}`}`)
}

/**
 * Report a fatal error and set a non-zero exit code. `process.exit` can drop a
 * pending write to a piped stderr, so the caller lets the now-idle loop drain.
 */
export function fatal(error: unknown): void {
  emit(describe(error))
  process.exitCode = 1
}
