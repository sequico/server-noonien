// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomUUID } from "node:crypto"
import type { McpRequestContext, McpServer, Transport } from "@modelcontextprotocol/server"
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio"
import { warn } from "./diagnostics.js"
import { describe } from "./errors.js"
import { serverLimitsFromEnv } from "./limits.js"
import { PACKAGE } from "./package.js"
import { ALL_TOOLS, effectiveTools, profileFromEnv } from "./profile.js"
import { bootstrapRuntime } from "./runtime.js"
import { applyToolProfile, createMemoryServer, updateMemoryServerLimits } from "./server.js"
import { installShutdownSignals } from "./signals.js"
import { SubscriptionRegistry, wrapTransportForSubscriptions } from "./subscriptions.js"

/**
 * Serve the memory MCP over a transport with the F2 subscription registry
 * wrapped in front of `serveStdio`, so modern listen filters are validated
 * before acknowledgement and tracked while their stream is open.
 */
export function serveMemoryStdio(
  factory: (registry: SubscriptionRegistry, ctx: McpRequestContext) => McpServer,
  options: { readonly transport?: Transport; readonly onerror?: (error: Error) => void } = {},
): { readonly close: () => Promise<void> } {
  const registry = new SubscriptionRegistry()
  const wire = wrapTransportForSubscriptions(
    options.transport ?? new StdioServerTransport(),
    registry,
  )
  return serveStdio((ctx) => factory(registry, ctx), {
    transport: wire,
    ...(options.onerror === undefined ? {} : { onerror: options.onerror }),
  })
}

/** Serve the memory MCP over stdio, one graph instance per process. */
export async function runStdioServer(source: NodeJS.ProcessEnv = process.env): Promise<void> {
  const runtime = await bootstrapRuntime({
    env: source,
    lock: true,
    autoImport: true,
    startMaintenance: false,
  })
  const graph = runtime.graph
  const config = runtime.config
  runtime.maintenance.start()
  // Maintenance runs outside the write path: once at startup, because a session may
  // close before the timer ever fires, and then on the shared tick.
  void runtime.maintenance.runNow()
  let env = runtime.env
  let profile = profileFromEnv(env)
  let tools = effectiveTools({
    registered: ALL_TOOLS,
    profile: profile.profile,
    customTools: profile.customTools,
    scopes: undefined,
  })
  let limits = serverLimitsFromEnv(env)
  const liveServers = new Set<McpServer>()
  const serving = serveMemoryStdio(
    (registry, ctx) => {
      const server = createMemoryServer(graph, PACKAGE, {
        subscriptions: registry,
        tools,
        limits,
        toolsListChanged: true,
        legacy: ctx.era === "legacy",
        scope: config.scope,
        session: randomUUID(),
      })
      liveServers.add(server)
      return server
    },
    {
      onerror: (error) => warn(error.message),
    },
  )
  const reload = (): void => {
    try {
      runtime.reload((nextEnv) => {
        const nextProfile = profileFromEnv(nextEnv)
        const nextTools = effectiveTools({
          registered: ALL_TOOLS,
          profile: nextProfile.profile,
          customTools: nextProfile.customTools,
          scopes: undefined,
        })
        const nextLimits = serverLimitsFromEnv(nextEnv)
        env = nextEnv
        profile = nextProfile
        tools = nextTools
        limits = nextLimits
        for (const server of liveServers) {
          applyToolProfile(server, tools)
          updateMemoryServerLimits(server, limits)
          server.sendToolListChanged()
        }
      })
    } catch (error) {
      warn(`config reload failed: ${describe(error)}`)
    }
  }
  process.on("SIGHUP", reload)
  let closed = false
  let removeShutdownSignals: (() => void) | undefined
  const close = async (): Promise<void> => {
    if (closed) {
      return
    }
    closed = true
    removeShutdownSignals?.()
    process.off("SIGHUP", reload)
    await serving.close()
    await runtime.close()
  }
  removeShutdownSignals = installShutdownSignals({
    close,
    onError: (error) => warn(`shutdown failed: ${describe(error)}`),
  })
}
