// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createBackend, loadConfig } from "./config.js"
import {
  DAEMON_SHARD_SUFFIX,
  IMPORT_SHARD_SUFFIX,
  quarantineKey,
  RESTORE_SHARD_SUFFIX,
} from "./layout.js"
import { acquireStoreLock } from "./store/lock.js"
import { ShardLog } from "./store/log.js"
import { nodeOfShard } from "./sync/backend.js"

/** F12 repair: quarantine bad lines in this node's own shards and rewrite them cleanly. */
export async function repairShards(
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly lock?: boolean } = {},
): Promise<{
  readonly scope: string
  readonly shards: readonly {
    readonly shard: string
    readonly rewritten: boolean
    readonly quarantined: number
    readonly lines: readonly { readonly line: number; readonly excerpt: string }[]
  }[]
}> {
  const config = loadConfig(env)
  const backend = createBackend(config, env)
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
): Promise<{
  readonly scope: string
  readonly shards: readonly {
    readonly shard: string
    readonly rewritten: boolean
    readonly quarantined: number
    readonly lines: readonly { readonly line: number; readonly excerpt: string }[]
  }[]
}> {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-")
  const own = new Set([
    config.nodeId,
    `${config.nodeId}${IMPORT_SHARD_SUFFIX}`,
    `${config.nodeId}${RESTORE_SHARD_SUFFIX}`,
    `${config.nodeId}${DAEMON_SHARD_SUFFIX}`,
  ])
  const result: {
    shard: string
    rewritten: boolean
    quarantined: number
    lines: readonly { line: number; excerpt: string }[]
  }[] = []
  for (const shard of await backend.list()) {
    const stem = nodeOfShard(shard)
    if (!own.has(stem)) {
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
