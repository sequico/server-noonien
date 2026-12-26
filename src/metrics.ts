// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { compareStrings } from "./canonical.js"

/**
 * A tiny, dependency-free metrics registry. It renders the Prometheus text
 * exposition format, so a daemon can expose `/metrics` without pulling a
 * client library, and it is cheap enough to bump on a hot path.
 */
type Kind = "counter" | "gauge"
type Labels = Readonly<Record<string, string>>

interface Series {
  readonly kind: Kind
  readonly name: string
  readonly help: string
  /** The already-rendered `{k="v"}` suffix, or an empty string. */
  readonly labels: string
  /** The merged label values this series was created with. */
  readonly labelValues: Labels
  value: number
}

function escapeLabel(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
}

/** Render labels deterministically, so a series has one stable key. */
function renderLabels(labels: Labels | undefined): string {
  if (labels === undefined) {
    return ""
  }
  const entries = Object.entries(labels).sort(([a], [b]) => compareStrings(a, b))
  if (entries.length === 0) {
    return ""
  }
  return `{${entries.map(([name, value]) => `${name}="${escapeLabel(value)}"`).join(",")}}`
}

export class Metrics {
  private readonly series: Map<string, Series>
  private readonly defaults: Labels | undefined

  constructor(defaults?: Labels, series?: Map<string, Series>) {
    this.defaults = defaults
    this.series = series ?? new Map<string, Series>()
  }

  /** A view over the same series with default labels merged into every call. */
  withDefaults(labels: Labels): Metrics {
    return new Metrics({ ...(this.defaults ?? {}), ...labels }, this.series)
  }

  private merged(labels: Labels | undefined): Labels | undefined {
    if (this.defaults === undefined) {
      return labels
    }
    return { ...this.defaults, ...(labels ?? {}) }
  }

  /** Add to a monotonic counter (created at `delta` on first use). */
  counter(name: string, help: string, delta = 1, labels?: Labels): void {
    const merged = this.merged(labels)
    const suffix = renderLabels(merged)
    const key = `${name}${suffix}`
    const existing = this.series.get(key)
    if (existing === undefined) {
      this.series.set(key, {
        kind: "counter",
        name,
        help,
        labels: suffix,
        labelValues: { ...(merged ?? {}) },
        value: delta,
      })
      return
    }
    existing.value += delta
  }

  /** Set a gauge to its current value. */
  gauge(name: string, help: string, value: number, labels?: Labels): void {
    const merged = this.merged(labels)
    const suffix = renderLabels(merged)
    this.series.set(`${name}${suffix}`, {
      kind: "gauge",
      name,
      help,
      labels: suffix,
      labelValues: { ...(merged ?? {}) },
      value,
    })
  }

  /** Drop a series, so a peer that no longer exists does not keep a metric forever. */
  remove(name: string, labels?: Labels): void {
    this.series.delete(`${name}${renderLabels(this.merged(labels))}`)
  }

  /** Drop every series with this name whose labels include all the given label values. */
  removeMatching(name: string, labels?: Labels): void {
    const selector = this.merged(labels) ?? {}
    const entries = Object.entries(selector)
    for (const [key, series] of this.series) {
      if (series.name !== name) {
        continue
      }
      const matches = entries.every(
        ([label, value]) =>
          Object.hasOwn(series.labelValues, label) && series.labelValues[label] === value,
      )
      if (matches) {
        this.series.delete(key)
      }
    }
  }

  /** The current values, for tests and diagnostics, keyed by name plus labels. */
  snapshot(): Record<string, number> {
    const values: Record<string, number> = {}
    for (const [key, series] of this.series) {
      values[key] = series.value
    }
    return values
  }

  /** Render every series in the Prometheus text exposition format. */
  render(): string {
    const described = new Set<string>()
    const lines: string[] = []
    for (const series of this.series.values()) {
      if (!described.has(series.name)) {
        described.add(series.name)
        lines.push(`# HELP ${series.name} ${series.help}`)
        lines.push(`# TYPE ${series.name} ${series.kind}`)
      }
      lines.push(`${series.name}${series.labels} ${series.value}`)
    }
    return `${lines.join("\n")}\n`
  }
}
