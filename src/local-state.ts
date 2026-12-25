// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { join, resolve } from "node:path"
import { sha256Hex } from "./canonical.js"
import { loadConfig } from "./config.js"
import { homeDirectory, resolvePath } from "./paths.js"
import { effectiveEnv } from "./settings.js"

/** Stable store id: first 16 hex chars of SHA-256 of the canonical store identity. */
export function storeId(config: ReturnType<typeof loadConfig>): string {
  const identity =
    config.backend === "file"
      ? `file:${resolve(config.directory)}`
      : config.backend === "s3"
        ? `s3:${config.s3?.endpoint ?? ""}:${config.s3?.bucket ?? ""}:${config.s3?.prefix ?? ""}`
        : "memory"
  return sha256Hex(identity).slice(0, 16)
}

/** Default local daemon runtime file path, outside the store and never synced. */
export function defaultLocalStateFile(source: NodeJS.ProcessEnv = process.env): string {
  const env = effectiveEnv(source)
  const config = loadConfig(env)
  const explicit = env["NOONIEND_LOCAL_STATE_FILE"]?.trim()
  if (explicit !== undefined && explicit !== "") {
    return resolvePath(explicit, env)
  }
  const id = storeId(config)
  const stateDir = env["NOONIEND_LOCAL_STATE_DIR"]?.trim()
  if (stateDir !== undefined && stateDir !== "") {
    return join(resolvePath(stateDir, env), id, "daemon.json")
  }
  const runtimeDir = env["XDG_RUNTIME_DIR"]?.trim()
  if (runtimeDir !== undefined && runtimeDir !== "") {
    return join(runtimeDir, "noonien", id, "daemon.json")
  }
  return join(homeDirectory(env), ".local", "state", "noonien", id, "daemon.json")
}

export interface DaemonRuntimeFile {
  readonly url: string
  readonly token: string
  readonly pid?: number
  readonly startedAt?: string
  readonly scopes?: readonly string[]
}

export interface SyncView {
  readonly scope: string
  readonly peers: readonly {
    readonly node: string
    readonly health: string
    readonly lastExchangeAt?: string
    readonly clockSkewMs: number
    readonly shards: Readonly<
      Record<
        string,
        { readonly ackedSeq: number; readonly localMaxSeq: number; readonly lag: number }
      >
    >
  }[]
  readonly watermark: Readonly<Record<string, number>>
  readonly blockers: readonly string[]
  readonly now?: number
}

/** Read the local daemon runtime file, returning undefined when absent or unreadable. */
export async function readDaemonRuntime(
  source: NodeJS.ProcessEnv = process.env,
): Promise<DaemonRuntimeFile | undefined> {
  const env = effectiveEnv(source)
  const { readFile } = await import("node:fs/promises")
  try {
    const text = await readFile(defaultLocalStateFile(env), "utf8")
    const parsed = JSON.parse(text) as Partial<DaemonRuntimeFile>
    if (typeof parsed.url !== "string" || typeof parsed.token !== "string") {
      return undefined
    }
    return {
      url: parsed.url,
      token: parsed.token,
      ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
      ...(typeof parsed.startedAt === "string" ? { startedAt: parsed.startedAt } : {}),
      ...(Array.isArray(parsed.scopes) ? { scopes: parsed.scopes as string[] } : {}),
    }
  } catch {
    return undefined
  }
}

/** Fetch the daemon's local `/sync` view for this scope; undefined when unavailable. */
export async function fetchLocalSync(
  source: NodeJS.ProcessEnv = process.env,
  options: { readonly timeoutMs?: number | undefined } = {},
): Promise<SyncView | undefined> {
  const env = effectiveEnv(source)
  const config = loadConfig(env)
  if (config.backend !== "file") {
    return undefined
  }
  const runtime = await readDaemonRuntime(env)
  if (runtime === undefined) {
    return undefined
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 1000)
  try {
    const response = await fetch(
      `${runtime.url.replace(/\/$/, "")}/sync?scope=${encodeURIComponent(config.scope)}`,
      {
        headers: { "x-noonien-local-token": runtime.token },
        signal: controller.signal,
      },
    )
    if (!response.ok) {
      return undefined
    }
    return (await response.json()) as SyncView
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
