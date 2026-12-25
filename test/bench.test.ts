// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { evaluateBench } from "../scripts/bench-lib.mjs"

describe("F14 benchmark thresholds", () => {
  it("passes when every case is inside its budget and names each measurement", async () => {
    const evaluation = evaluateBench(
      [
        { name: "fold", ms: 12.4 },
        { name: "import", ms: 80 },
      ],
      { fold: 100, import: 100 },
    )
    expect(evaluation.failed).toBe(false)
    expect(evaluation.lines.join("\n")).toContain("fold: 12.4 ms (budget 100 ms)")
    expect(evaluation.lines.join("\n")).not.toContain("EXCEEDED")
  })

  it("fails on a seeded regression beyond the configured budget", async () => {
    const evaluation = evaluateBench(
      [
        { name: "fold", ms: 12.4 },
        { name: "read-after-write", ms: 2500 },
      ],
      { fold: 100, "read-after-write": 2000 },
    )
    expect(evaluation.failed).toBe(true)
    expect(evaluation.lines.join("\n")).toContain("read-after-write: 2500.0 ms")
    expect(evaluation.lines.join("\n")).toContain("EXCEEDED")
  })
})
