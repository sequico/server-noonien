// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { autoImportFromMemoryFile } from "./adoption.js"
import { HTTP_DEFAULT_HOST, HTTP_DEFAULT_PORT } from "./auth.js"
import { type Config, createBackend, createMemoryGraph, loadConfig } from "./config.js"
import { describe, warn } from "./diagnostics.js"
import { nonEmptyTrimmed } from "./env.js"
import type { MemoryGraph } from "./graph/graph.js"
import type { Metrics } from "./metrics.js"
import {
  loadSettingsSnapshot,
  migrateLegacySettings,
  reloadEffectiveEnv,
  restoreConfigResolution,
  type SettingsSnapshot,
  snapshotConfigResolution,
} from "./settings.js"
import { acquireStoreLock, type StoreLock } from "./store/lock.js"

/** How often the shared maintenance tick asks whether work is due. */
export const MAINTENANCE_INTERVAL_MS = 60_000

/** The one maintenance tick shared by every long-running runtime. */
export interface MaintenanceScheduler {
  /** Run one full pass now. */
  runNow(): Promise<void>
  /** Start the unref'd interval (idempotent). */
  start(): void
  /** Stop the interval and return the last in-flight pass. */
  stop(): Promise<void>
}

export function createMaintenanceScheduler(options: {
  readonly graph: MemoryGraph
  readonly intervalMs?: number
  readonly label?: string
}): MaintenanceScheduler {
  const intervalMs = options.intervalMs ?? MAINTENANCE_INTERVAL_MS
  const label = options.label ?? "maintenance"
  let timer: NodeJS.Timeout | undefined
  let inFlight: Promise<void> | undefined

  const runNow = (): Promise<void> => {
    if (inFlight !== undefined) {
      return inFlight
    }
    inFlight = options.graph
      .maintain()
      .catch((error: unknown) => warn(`${label} failed: ${describe(error)}`))
      .finally(() => {
        inFlight = undefined
      })
    return inFlight
  }

  return {
    runNow,
    start(): void {
      if (timer !== undefined) {
        return
      }
      timer = setInterval(() => {
        void runNow()
      }, intervalMs)
      timer.unref()
    },
    async stop(): Promise<void> {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
      await inFlight
    },
  }
}

/** Roll back settings caches when a reload's apply callback fails. */
export function reloadRuntimeSettings<T>(sourceEnv: NodeJS.ProcessEnv, apply: () => T): T {
  const cacheSnapshot = snapshotConfigResolution()
  try {
    reloadEffectiveEnv(sourceEnv)
    return apply()
  } catch (error) {
    restoreConfigResolution(cacheSnapshot)
    throw error
  }
}

export interface RuntimeBootstrapOptions {
  readonly env?: NodeJS.ProcessEnv | undefined
  readonly graph?: MemoryGraph | undefined
  readonly metrics?: Metrics | undefined
  /** Acquire the shared file-store lock when this runtime owns the graph. */
  readonly lock?: boolean | undefined
  /** Import memoryFilePath on first start (MCP server transports). */
  readonly autoImport?: boolean | undefined
  /** Start the maintenance tick immediately (long-running transports). */
  readonly startMaintenance?: boolean | undefined
  readonly maintenanceIntervalMs?: number | undefined
  /** HTTP bind fields fixed by the server invocation, overriding the settings. */
  readonly httpBindOverrides?: HttpBindOverrides | undefined
}

export interface HttpBindOverrides {
  readonly host?: boolean | undefined
  readonly port?: boolean | undefined
  readonly tls?: boolean | undefined
}

interface HttpBindSettings {
  readonly host: string
  readonly port: number
  readonly tls: string
}

function httpPortFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = nonEmptyTrimmed(env["NOONIEN_HTTP_PORT"])
  const port = raw === undefined ? HTTP_DEFAULT_PORT : Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`http.port must be a port number, got ${env["NOONIEN_HTTP_PORT"]}`)
  }
  return port
}

function httpTlsSignature(env: NodeJS.ProcessEnv): string {
  return JSON.stringify([
    nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_CERT"]) ?? "",
    nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_KEY"]) ?? "",
    nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_CA"]) ?? "",
    nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_MIN_VERSION"]) ?? "TLSv1.2",
    nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_CIPHERS"]) ?? "",
  ])
}

function httpBindFromEnv(env: NodeJS.ProcessEnv, overrides?: HttpBindOverrides): HttpBindSettings {
  return {
    host: nonEmptyTrimmed(env["NOONIEN_HTTP_HOST"]) ?? HTTP_DEFAULT_HOST,
    port: overrides?.port === true ? 0 : httpPortFromEnv(env),
    tls: httpTlsSignature(env),
  }
}

function assertHttpBindUnchanged(
  initial: HttpBindSettings,
  next: HttpBindSettings,
  overrides: HttpBindOverrides | undefined,
): void {
  const changed: string[] = []
  if (overrides?.host !== true && next.host !== initial.host) {
    changed.push("http.host")
  }
  if (overrides?.port !== true && next.port !== initial.port) {
    changed.push("http.port")
  }
  if (overrides?.tls !== true && next.tls !== initial.tls) {
    changed.push("http.tls")
  }
  if (changed.length > 0) {
    throw new Error(
      `configuration reload cannot change ${changed.join(", ")}; restart the process to apply`,
    )
  }
}

/** The runtime-owned settings, graph, lock, services and timers shared by entry points. */
export interface RuntimeHandle {
  readonly settings: SettingsSnapshot
  readonly config: Config
  readonly graph: MemoryGraph
  readonly ownsGraph: boolean
  readonly storeLock: StoreLock | undefined
  readonly maintenance: MaintenanceScheduler
  /** The current resolved environment; updated by {@link reload}. */
  readonly env: NodeJS.ProcessEnv
  /** Re-read the JSON settings and apply the non-bind policy atomically. */
  reload<T>(apply?: (nextEnv: NodeJS.ProcessEnv) => T): T
  close(): Promise<void>
}

/** Build the shared runtime: settings snapshot, backend/graph, lock and tick. */
export async function bootstrapRuntime(
  options: RuntimeBootstrapOptions = {},
): Promise<RuntimeHandle> {
  const sourceEnv = options.env ?? process.env
  migrateLegacySettings(sourceEnv, {
    allowDefaultPath: sourceEnv["XDG_CONFIG_HOME"] !== undefined,
  })
  let settings = loadSettingsSnapshot(sourceEnv)
  let currentEnv = settings.env as NodeJS.ProcessEnv
  const config = loadConfig(currentEnv)
  const initialHttpBind = httpBindFromEnv(currentEnv, options.httpBindOverrides)
  let ownsGraph = false
  let storeLock: StoreLock | undefined
  let graph = options.graph
  if (graph === undefined) {
    ownsGraph = true
    if (config.backend === "file" && options.lock !== false) {
      storeLock = await acquireStoreLock(config.directory, "shared")
    }
    try {
      if (options.autoImport === true) {
        const backend = createBackend(config, currentEnv)
        await autoImportFromMemoryFile(currentEnv, { backend }).catch((error: unknown) => {
          warn(`auto-import failed: ${describe(error)}`)
        })
      }
      graph = createMemoryGraph(currentEnv, undefined, options.metrics)
      graph.updateEnvironment(currentEnv, sourceEnv)
    } catch (error) {
      await storeLock?.release()
      throw error
    }
  }
  const activeGraph = graph
  const maintenance = createMaintenanceScheduler({
    graph: activeGraph,
    ...(options.maintenanceIntervalMs === undefined
      ? {}
      : { intervalMs: options.maintenanceIntervalMs }),
  })
  if (options.startMaintenance !== false) {
    maintenance.start()
    void maintenance.runNow()
  }
  const reload = <T>(apply: (nextEnv: NodeJS.ProcessEnv) => T = () => undefined as T): T => {
    return reloadRuntimeSettings(sourceEnv, () => {
      const nextSettings = loadSettingsSnapshot(sourceEnv)
      const nextEnv = nextSettings.env as NodeJS.ProcessEnv
      const nextConfig = loadConfig(nextEnv)
      const restartOnly = [
        ["backend", "backend"],
        ["directory", "dir"],
        ["nodeId", "nodeId"],
        ["scope", "scope"],
        ["s3", "s3"],
        ["compactAfter", "compactAfter"],
        ["compactBytes", "compactBytes"],
        ["collect", "gc"],
        ["keyFile", "keyFile"],
      ] as const
      const changed = restartOnly
        .filter(([field]) => JSON.stringify(config[field]) !== JSON.stringify(nextConfig[field]))
        .map(([, name]) => name)
      if (changed.length > 0) {
        throw new Error(
          `configuration reload cannot change ${changed.join(", ")}; restart the process to apply`,
        )
      }
      assertHttpBindUnchanged(
        initialHttpBind,
        httpBindFromEnv(nextEnv, options.httpBindOverrides),
        options.httpBindOverrides,
      )
      const result = apply(nextEnv)
      settings = nextSettings
      currentEnv = nextEnv
      activeGraph.updateEnvironment(nextEnv, sourceEnv)
      return result
    })
  }
  return {
    get settings() {
      return settings
    },
    get env() {
      return currentEnv
    },
    config,
    graph: activeGraph,
    ownsGraph,
    storeLock,
    maintenance,
    reload,
    async close(): Promise<void> {
      await maintenance.stop()
      await graph.flushCheckpoint().catch((error: unknown) => {
        warn(`checkpoint flush failed: ${describe(error)}`)
      })
      await storeLock?.release()
    },
  }
}
