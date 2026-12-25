// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * Pure threshold evaluation for the F14 benchmark, shared by the script and its
 * regression test. A result over its configured budget fails the benchmark.
 */
export function evaluateBench(results, thresholds = {}) {
  const lines = []
  let failed = false
  for (const result of results) {
    const thresholdMs = result.thresholdMs ?? thresholds[result.name]
    const over = thresholdMs !== undefined && result.ms > thresholdMs
    if (over) {
      failed = true
    }
    lines.push(
      `${result.name}: ${result.ms.toFixed(1)} ms` +
        (thresholdMs === undefined
          ? ""
          : ` (budget ${thresholdMs} ms${over ? " — EXCEEDED" : ""})`),
    )
  }
  return { failed, lines }
}
