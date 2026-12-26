// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createBackend, loadConfig } from "./config.js"
import { isOwnShardNode, quarantineKey } from "./layout.js"
import { acquireStoreLock } from "./store/lock.js"
import { ShardLog, type ShardRepairReport } from "./store/log.js"
import { nodeOfShard } from "./sync/backend.js"

/** One repaired shard: its name plus what the repair found. */
export interface RepairedShard extends ShardRepairReport {
  readonly shard: string
}

/** The outcome of a repair pass across this node's own shards. */
export interface RepairReport {
  readonly scope: string
  readonly shards: readonly RepairedShard[]
}

/** F12 repair: quarantine bad lines in this node's own shards and rewrite them cleanly. */
export async function repairShards(
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly lock?: boolean } = {},
): Promise<RepairReport> {
  const config = loadConfig(env)
  const backend = createBackend(config, env, { allowUnsealed: true })
  if (config.backend === "file" && options.lock !== false) {
    // repair holds the shared lock like any mutating command
    const lock = await acquireStoreLock(config.directory, "shared")
    try {
      return await repairWithBackend(backend, config)
    } finally {
      await lock.release()
    }
  }
  return repairWithBackend(backend, config)
}

async function repairWithBackend(
  backend: ReturnType<typeof createBackend>,
  config: ReturnType<typeof loadConfig>,
): Promise<RepairReport> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-")
  const result: RepairedShard[] = []
  for (const shard of await backend.list()) {
    const stem = nodeOfShard(shard)
    if (!isOwnShardNode(config.nodeId, stem)) {
      continue
    }
    const log = new ShardLog(backend, stem)
    const repaired = await log.repair(quarantineKey(shard, timestamp))
    result.push({
      shard,
      rewritten: repaired.rewritten,
      quarantined: repaired.quarantined,
      lines: repaired.lines,
    })
  }
  return { scope: config.scope, shards: result }
}
