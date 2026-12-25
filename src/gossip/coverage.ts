// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { sha256Hex } from "../canonical.js"
import { encodeOperation } from "../graph/codec.js"
import type { Operation } from "../graph/operations.js"
import type { ReplicaStore } from "./replica.js"

/** One shard's F4 coverage summary, returned by `GET /shards/coverage`. */
export interface ShardCoverage {
  readonly node: string
  readonly generation: number
  readonly maxSeq: number
  readonly sequenceCount: number
  readonly coverageDigest: string
  readonly contentDigest: string
  readonly ranges: readonly (readonly [number, number])[]
}

/** Contiguous inclusive ranges `[from, to]` of a sorted sequence set. */
export function sequenceRanges(sequences: readonly number[]): (readonly [number, number])[] {
  const sorted = [...new Set(sequences)].sort((left, right) => left - right)
  const ranges: (readonly [number, number])[] = []
  let start: number | undefined
  let previous: number | undefined
  for (const seq of sorted) {
    if (start === undefined) {
      start = seq
    } else if (previous !== undefined && seq !== previous + 1) {
      ranges.push([start, previous])
      start = seq
    }
    previous = seq
  }
  if (start !== undefined && previous !== undefined) {
    ranges.push([start, previous])
  }
  return ranges
}

/** The canonical coverage digest of an operation sequence set. */
export function coverageDigest(ops: readonly Operation[]): string {
  const sequences = [...new Set(ops.map((op) => op.seq))].sort((left, right) => left - right)
  return sha256Hex(JSON.stringify(sequences))
}

/** The canonical content digest of operations in sequence order, envelope included. */
export function contentDigest(ops: readonly Operation[]): string {
  const ordered = [...ops].sort((left, right) => left.seq - right.seq)
  return sha256Hex(ordered.map(encodeOperation).join("\n"))
}

/** Compute the per-shard coverage summaries for one replica store. */
export async function computeCoverage(replica: ReplicaStore): Promise<ShardCoverage[]> {
  const summaries = await replica.list()
  const coverage: ShardCoverage[] = []
  for (const summary of summaries) {
    const ops = await replica.opsAfter(summary.node, -1)
    coverage.push({
      node: summary.node,
      generation: summary.generation,
      maxSeq: summary.maxSeq,
      sequenceCount: ops.length,
      coverageDigest: coverageDigest(ops),
      contentDigest: contentDigest(ops),
      ranges: sequenceRanges(ops.map((op) => op.seq)),
    })
  }
  return coverage.sort((left, right) =>
    left.node < right.node ? -1 : left.node > right.node ? 1 : 0,
  )
}
