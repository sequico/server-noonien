// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createMemoryGraph, createShardLog } from "./config.js"
import type { GraphView, MemoryGraph } from "./graph/graph.js"
import { healthFor, type MemoryHealth } from "./health.js"
import { type QuotaUsage, quotaUsage } from "./quota.js"

/** One operational status/health/metrics view computed from the shared fold. */
export interface OperationalDiagnostics {
  readonly health: MemoryHealth
  readonly quota: QuotaUsage
  readonly warnings: readonly string[]
}

/** Compute health, quota and warnings once for status, health resources and metrics. */
export async function diagnosticsFor(
  graph: MemoryGraph,
  options: {
    readonly view?: GraphView | undefined
    readonly days?: number | undefined
    readonly now?: Date | undefined
  } = {},
): Promise<OperationalDiagnostics> {
  const view = options.view ?? (await graph.readView())
  const quota = await quotaUsage(graph, { view })
  const health = await healthFor(graph, {
    view,
    quota,
    ...(options.days === undefined ? {} : { days: options.days }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  return {
    health,
    quota,
    warnings: health.warnings,
  }
}

/** The shared doctor view: store inspection plus health and store checks. */
export async function doctorDiagnostics(source: NodeJS.ProcessEnv = process.env): Promise<{
  readonly report: Awaited<ReturnType<ReturnType<typeof createShardLog>["inspect"]>>
  readonly health: MemoryHealth
  readonly warnings: readonly string[]
  readonly defect: boolean
}> {
  const report = await createShardLog(source).inspect()
  const graph = createMemoryGraph(source)
  const { health } = await diagnosticsFor(graph)
  const warnings = [
    ...health.warnings,
    ...(health.hygiene > 0
      ? [
          `hygiene: ${health.hygiene} content string(s) contain control, bidi or invisible characters`,
        ]
      : []),
  ]
  const defect =
    report.parseErrors > 0 ||
    report.tornLines > 0 ||
    report.orphanRelations.length > 0 ||
    report.incompleteTransactions.length > 0 ||
    report.idempotencyConflicts.length > 0
  return { report, health, warnings, defect }
}
