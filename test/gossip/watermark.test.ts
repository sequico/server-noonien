// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { advancedWatermark, fillStableWatermark, stableRemotes } from "../../src/gossip/daemon.js"
import { Membership } from "../../src/gossip/membership.js"
import type { ShardSummary } from "../../src/gossip/types.js"

function shard(node: string, maxSeq: number): ShardSummary {
  return { node, count: maxSeq + 1, maxSeq, generation: 0 }
}

describe("advancedWatermark", () => {
  it("is false on the first round and on a regression, true only on an advance", () => {
    // The first round only establishes the watermark: nothing to announce yet.
    expect(advancedWatermark(undefined, new Map([["n1", 3]]))).toBe(false)
    expect(advancedWatermark(new Map([["n1", 3]]), new Map([["n1", 4]]))).toBe(true)
    // A peer joining with no frontier yet drops a shard to -1: not new data.
    expect(advancedWatermark(new Map([["n1", 3]]), new Map([["n1", -1]]))).toBe(false)
    expect(advancedWatermark(new Map([["n1", 3]]), new Map([["n1", 3]]))).toBe(false)
    // A shard that was not held before is an advance.
    expect(
      advancedWatermark(
        new Map([["n1", 3]]),
        new Map([
          ["n1", 3],
          ["n2", 0],
        ]),
      ),
    ).toBe(true)
  })
})

describe("fillStableWatermark", () => {
  it("confirms nothing when no peer was reached", () => {
    const stable = new Map<string, number>()
    expect(fillStableWatermark(stable, [shard("a", 1)], [])).toBe(0)
    expect(stable.get("a")).toBe(-1)
  })

  it("confirms a shard only when every reached peer holds it", () => {
    const stable = new Map<string, number>()
    const replicated = fillStableWatermark(
      stable,
      [shard("a", 1), shard("b", 0)],
      [
        new Map([["a", 1]]),
        new Map([
          ["a", 0],
          ["b", 0],
        ]),
      ],
    )
    expect(stable.get("a")).toBe(0)
    expect(stable.get("b")).toBe(-1)
    expect(replicated).toBe(0)
  })

  it("confirms a shard when the minimum equals the local high-water mark", () => {
    const stable = new Map<string, number>()
    const replicated = fillStableWatermark(
      stable,
      [shard("a", 1)],
      [new Map([["a", 1]]), new Map([["a", 1]])],
    )
    expect(stable.get("a")).toBe(1)
    expect(replicated).toBe(1)
  })

  it("includes every contactable peer even when fanout samples only some", () => {
    const membership = new Membership({
      self: { node: "self", address: "self:1", version: 1 },
      suspectAfter: 3,
      deadAfter: 6,
      deadRetryMs: 300_000,
      membershipTtlMs: 604_800_000,
    })
    membership.seed([
      { node: "b", address: "b:1", version: 1 },
      { node: "c", address: "c:1", version: 1 },
    ])
    const remotes = stableRemotes(membership.contactable(), membership, "default", {
      frontier: (node) =>
        node === "b" ? new Map([["a", 1]]) : node === "c" ? new Map([["a", 2]]) : undefined,
    })
    expect(remotes).toHaveLength(2)
    const stable = new Map<string, number>()
    expect(fillStableWatermark(stable, [shard("a", 2)], remotes)).toBe(0)
    expect(stable.get("a")).toBe(1)
  })
})
