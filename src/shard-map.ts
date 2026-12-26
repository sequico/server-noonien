// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { nullProtoRecord } from "./string-map.js"

/** A map from shard node id to the applied sequence, safe for prototype names. */
export function shardSequences(
  entries: Iterable<readonly [string, number]> = [],
): Record<string, number> {
  const result = nullProtoRecord<number>()
  for (const [shard, sequence] of entries) {
    result[shard] = sequence
  }
  return result
}

/** Copy a shard-sequence map into a fresh prototype-free map. */
export function copyShardSequences(
  source: Readonly<Record<string, number>>,
): Record<string, number> {
  return shardSequences(Object.entries(source))
}

/** Per-shard maximum of two shard-sequence maps. */
export function mergeShardSequences(
  existing: Readonly<Record<string, number>>,
  incoming: Readonly<Record<string, number>>,
): Record<string, number> {
  const merged = copyShardSequences(existing)
  for (const [shard, sequence] of Object.entries(incoming)) {
    if (!Object.hasOwn(merged, shard) || sequence > (merged[shard] ?? Number.NEGATIVE_INFINITY)) {
      merged[shard] = sequence
    }
  }
  return merged
}
