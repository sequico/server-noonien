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
import { assertShardName, ObjectChangedError, SHARD_EXTENSION } from "../sync/backend.js"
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

/**
 * Validate the scope layout and create the missing scope container. The default
 * scope keeps the v1 layout at the store root, so no shard moves; a non-default
 * scope is configured under `scopes/<name>/`. Existing markers and derived files
 * are never dropped. On `file` it refuses while any process holds a shared lock.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: upgrade validates layout, locks, scope containers and retained markers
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
      try {
        const entries = await readdir(resolvedScopeDirectory, { withFileTypes: true })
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
    const shards = await scopeBackend.list()
    for (const shard of shards) {
      assertShardName(shard)
    }
    const stateObjects = await scopeBackend.listObjects("state/")
    for (const object of stateObjects) {
      assertLayoutKey(object.key)
    }
    const configObjects = await scopeBackend.listObjects("config/")
    for (const object of configObjects) {
      assertLayoutKey(object.key)
    }
    for (const prefix of ["blobs/", "quarantine/"] as const) {
      for (const object of await scopeBackend.listObjects(prefix)) {
        assertLayoutKey(object.key)
      }
    }
    if (config.scope !== DEFAULT_SCOPE) {
      if (config.backend === "file") {
        let exists = true
        try {
          await stat(resolvedScopeDirectory)
        } catch (error) {
          if (!isNotFound(error)) {
            throw error
          }
          exists = false
        }
        if (!exists && !check) {
          await mkdir(resolvedScopeDirectory, { recursive: true })
          created.push(`scopes/${config.scope}/`)
        }
      } else if (config.backend === "s3") {
        const container = root.scoped(config.scope)
        const existing = await container.statObject(".keep")
        if (existing === undefined) {
          if (!check) {
            const writer =
              config.keyFile === undefined
                ? container
                : new SealedBackend(container, loadSealingKey(config.keyFile, env), {
                    scope: config.scope,
                  })
            try {
              await writer.putObject(".keep", "", undefined)
              created.push(`scopes/${config.scope}/`)
            } catch (error) {
              if (!(error instanceof ObjectChangedError)) {
                throw error
              }
            }
          }
        }
      }
    }
    const configPath = configFilePath(env)
    let configFileCreated = false
    let configFileExists = configPath !== undefined && existsSync(configPath)
    if (!check && configPath !== undefined && !configFileExists) {
      await mkdir(dirname(configPath), { recursive: true })
      try {
        await writeFile(configPath, `${JSON.stringify(DEFAULT_CONFIG_TEMPLATE, null, 2)}\n`, {
          encoding: "utf8",
          flag: "wx",
          mode: 0o600,
        })
        configFileCreated = true
        configFileExists = true
        created.push(`config ${configPath}`)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
          throw error
        }
        configFileExists = true
      }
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
