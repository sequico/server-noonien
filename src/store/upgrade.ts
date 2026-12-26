// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { existsSync } from "node:fs"
import { mkdir, readdir, stat, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { createRootBackend, loadConfig } from "../config.js"
import { isNotFound } from "../errors.js"
import { assertLayoutKey, DEFAULT_SCOPE } from "../layout.js"
import { scopeDirectory } from "../paths.js"
import { loadSealingKey, SealedBackend } from "../sealing.js"
import { configFilePath, DEFAULT_CONFIG_TEMPLATE, effectiveEnv } from "../settings.js"
import {
  assertShardName,
  ObjectChangedError,
  type ObjectInfo,
  SHARD_EXTENSION,
  type SyncBackend,
} from "../sync/backend.js"
import { acquireStoreLock, type StoreLock } from "./lock.js"

/** What `noonien upgrade` checked and created. */
export interface UpgradeReport {
  readonly scope: string
  readonly checked: {
    readonly shards: number
    readonly stateObjects: number
    readonly configObjects: number
  }
  readonly created: readonly string[]
  readonly changed: boolean
  readonly configFile: {
    readonly path: string
    readonly exists: boolean
    readonly created: boolean
  }
}

async function validateShardFiles(directory: string): Promise<void> {
  try {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(SHARD_EXTENSION)) {
        assertShardName(entry.name)
      }
    }
  } catch (error) {
    if (!isNotFound(error)) {
      throw error
    }
  }
}

async function validateShards(backend: SyncBackend): Promise<string[]> {
  const shards = await backend.list()
  for (const shard of shards) {
    assertShardName(shard)
  }
  return shards
}

async function validateObjects(backend: SyncBackend, prefix: string): Promise<ObjectInfo[]> {
  const objects = await backend.listObjects(prefix)
  for (const object of objects) {
    assertLayoutKey(object.key)
  }
  return objects
}

async function scopeDirectoryExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (!isNotFound(error)) {
      throw error
    }
    return false
  }
}

async function ensureFileScopeContainer(
  scope: string,
  directory: string,
  check: boolean,
  created: string[],
): Promise<void> {
  const exists = await scopeDirectoryExists(directory)
  if (!exists && !check) {
    await mkdir(directory, { recursive: true })
    created.push(`scopes/${scope}/`)
  }
}

async function putScopeKeep(writer: SyncBackend, scope: string, created: string[]): Promise<void> {
  try {
    await writer.putObject(".keep", "", undefined)
    created.push(`scopes/${scope}/`)
  } catch (error) {
    if (!(error instanceof ObjectChangedError)) {
      throw error
    }
  }
}

async function ensureS3ScopeContainer(
  root: SyncBackend,
  scope: string,
  keyFile: string | undefined,
  env: NodeJS.ProcessEnv,
  check: boolean,
  created: string[],
): Promise<void> {
  const container = root.scoped(scope)
  const existing = await container.statObject(".keep")
  if (existing !== undefined || check) {
    return
  }
  const writer =
    keyFile === undefined
      ? container
      : new SealedBackend(container, loadSealingKey(keyFile, env), { scope })
  await putScopeKeep(writer, scope, created)
}

async function writeConfigFile(
  configPath: string,
  created: string[],
): Promise<"created" | "exists"> {
  await mkdir(dirname(configPath), { recursive: true })
  try {
    await writeFile(configPath, `${JSON.stringify(DEFAULT_CONFIG_TEMPLATE, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    })
    created.push(`config ${configPath}`)
    return "created"
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      throw error
    }
    return "exists"
  }
}

/**
 * Validate the scope layout and create the missing scope container. The default
 * scope keeps the v1 layout at the store root, so no shard moves; a non-default
 * scope is configured under `scopes/<name>/`. Existing markers and derived files
 * are never dropped. On `file` it refuses while any process holds a shared lock.
 */
export async function upgradeStore(
  source: NodeJS.ProcessEnv = process.env,
  options: { readonly check?: boolean } = {},
): Promise<UpgradeReport> {
  const env = effectiveEnv(source)
  const config = loadConfig(env)
  const root = createRootBackend(config)
  const scopeBackend = root.scoped(config.scope)
  const resolvedScopeDirectory = scopeDirectory(config.directory, config.scope)
  let lock: StoreLock | undefined
  if (config.backend === "file" && options.check !== true) {
    lock = await acquireStoreLock(config.directory, "exclusive", { waitMs: 0 })
  }
  try {
    const created: string[] = []
    const check = options.check === true
    // Validate the root shard files; on `file` inspect the directory itself so an
    // unsafe `.jsonl` name is reported rather than silently skipped by list().
    if (config.backend === "file") {
      await validateShardFiles(resolvedScopeDirectory)
    }
    const shards = await validateShards(scopeBackend)
    const stateObjects = await validateObjects(scopeBackend, "state/")
    const configObjects = await validateObjects(scopeBackend, "config/")
    await validateObjects(scopeBackend, "blobs/")
    await validateObjects(scopeBackend, "quarantine/")
    if (config.scope !== DEFAULT_SCOPE) {
      if (config.backend === "file") {
        await ensureFileScopeContainer(config.scope, resolvedScopeDirectory, check, created)
      } else if (config.backend === "s3") {
        await ensureS3ScopeContainer(root, config.scope, config.keyFile, env, check, created)
      }
    }
    const configPath = configFilePath(env)
    let configFileCreated = false
    let configFileExists = configPath !== undefined && existsSync(configPath)
    if (!check && configPath !== undefined && !configFileExists) {
      configFileCreated = (await writeConfigFile(configPath, created)) === "created"
      configFileExists = true
    }
    return {
      scope: config.scope,
      checked: {
        shards: shards.length,
        stateObjects: stateObjects.length,
        configObjects: configObjects.length,
      },
      created,
      changed: created.length > 0,
      configFile: {
        path: configPath ?? "",
        exists: configFileExists,
        created: configFileCreated,
      },
    }
  } finally {
    await lock?.release()
  }
}
