// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { sha256Hex } from "./canonical.js"
import { createBackend, loadConfig } from "./config.js"
import { warn } from "./diagnostics.js"
import { MemoryGraph } from "./graph/graph.js"
import {
  DAEMON_SHARD_SUFFIX,
  IMPORT_SHARD_SUFFIX,
  RESTORE_SHARD_SUFFIX,
  readJsonObject,
  stateKey,
  writeJsonObject,
} from "./layout.js"
import { parseOfficialMemory } from "./migrate.js"
import { resolvePath } from "./paths.js"
import { effectiveEnv } from "./settings.js"
import { ShardLog } from "./store/log.js"
import type { SyncBackend } from "./sync/backend.js"

/** How the official server variable is expanded: `~` is the home directory. */
export function expandMemoryPath(value: string, home: string = homedir()): string {
  const env: NodeJS.ProcessEnv = {}
  env["HOME"] = home || homedir()
  return resolvePath(value, env)
}

/** One auto-import attempt's outcome. */
export interface AutoImportResult {
  readonly imported: boolean
  readonly reason: string | undefined
  readonly entities: number
  readonly relations: number
  readonly markerPath?: string
  readonly file?: string
}

/** True for a shard this node's auto-import may have authored or that a daemon owns. */
export function isOwnAutoImportShard(nodeId: string, shard: string): boolean {
  const name = shard.endsWith(".jsonl") ? shard : `${shard}.jsonl`
  const stem = name.slice(0, -".jsonl".length)
  return (
    stem === `${nodeId}${IMPORT_SHARD_SUFFIX}` ||
    stem === `${nodeId}${RESTORE_SHARD_SUFFIX}` ||
    stem === `${nodeId}${DAEMON_SHARD_SUFFIX}`
  )
}

/** The marker key under this scope's `state/<node>/`. */
export function importMarkerKey(nodeId: string): string {
  return stateKey(nodeId, "import.json")
}

/**
 * Honour `MEMORY_FILE_PATH` on the first start of the MCP server: import the
 * official memory file into the current scope as one atomic `<node>-import`
 * batch and write the content-hash marker. A present marker with the same hash
 * makes the call a no-op; a populated scope with foreign shards is never
 * auto-imported.
 */
export async function autoImportFromMemoryFile(
  sourceEnv: NodeJS.ProcessEnv,
  options: { readonly backend?: SyncBackend } = {},
): Promise<AutoImportResult> {
  const env = effectiveEnv(sourceEnv)
  const sourcePath = env["MEMORY_FILE_PATH"]?.trim()
  if (sourcePath === undefined || sourcePath === "") {
    return { imported: false, reason: "MEMORY_FILE_PATH is not set", entities: 0, relations: 0 }
  }
  const file = expandMemoryPath(sourcePath, env["HOME"] || homedir())
  let text: string
  try {
    text = await readFile(file, "utf8")
  } catch {
    return {
      imported: false,
      reason: `file ${file} does not exist`,
      entities: 0,
      relations: 0,
      file,
    }
  }
  const config = loadConfig(env)
  const backend = options.backend ?? createBackend(config, env)
  const sha256 = sha256Hex(text)
  const markerKey = importMarkerKey(config.nodeId)
  let markerSha: string | undefined
  try {
    const marker = await readJsonObject<unknown>(backend, markerKey)
    if (
      marker !== undefined &&
      typeof marker.value === "object" &&
      marker.value !== null &&
      !Array.isArray(marker.value)
    ) {
      const sha = (marker.value as { sha256?: unknown }).sha256
      if (typeof sha === "string") {
        markerSha = sha
      }
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error
    }
  }
  if (markerSha === sha256) {
    return {
      imported: false,
      reason: "already imported",
      entities: 0,
      relations: 0,
      file,
      markerPath: markerKey,
    }
  }
  const shards = await backend.list()
  if (shards.length > 0 && !shards.every((shard) => isOwnAutoImportShard(config.nodeId, shard))) {
    return {
      imported: false,
      reason: "the scope already holds user-authored shards",
      entities: 0,
      relations: 0,
      file,
    }
  }
  const source = parseOfficialMemory(text)
  const importGraph = new MemoryGraph(
    new ShardLog(backend, `${config.nodeId}${IMPORT_SHARD_SUFFIX}`),
  )
  const imported = await importGraph.importGraph(source)
  await importGraph.prune().catch(() => undefined)
  await writeJsonObject(backend, markerKey, {
    file,
    sha256,
    importedAt: new Date().toISOString(),
    entities: imported.entities.length,
    relations: imported.relations.length,
  })
  warn(
    `auto-imported ${imported.entities.length} entities and ${imported.relations.length} relations ` +
      `from ${file}`,
  )
  return {
    imported: true,
    reason: undefined,
    entities: imported.entities.length,
    relations: imported.relations.length,
    file,
    markerPath: markerKey,
  }
}
