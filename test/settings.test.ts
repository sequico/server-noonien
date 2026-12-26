// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { loadConfig } from "../src/config.js"
import { loadGossipConfig } from "../src/gossip/config.js"
import { serverLimitsFromEnv } from "../src/limits.js"
import { profileFromEnv, validateProfileOptions } from "../src/profile.js"
import {
  configFilePath,
  DEFAULT_CONFIG_TEMPLATE,
  effectiveEnv,
  legacySettingsMigrationHint,
  loadSettingsSnapshot,
  migrateLegacySettings,
  reloadEffectiveEnv,
} from "../src/settings.js"
import { acquireStoreLock } from "../src/store/lock.js"
import { upgradeStore } from "../src/store/upgrade.js"
import { createTempDirectory } from "./support/tmp.js"

describe("structured configuration file", () => {
  const directories: string[] = []

  async function configFile(content: unknown): Promise<string> {
    const directory = await createTempDirectory("noonien-settings-")
    directories.push(directory)
    const file = join(directory, "config.json")
    await writeFile(file, JSON.stringify(content, null, 2), { encoding: "utf8", mode: 0o600 })
    return file
  }

  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
    )
  })

  it("maps grouped sections to settings with legacy environment precedence before v2 migration", async () => {
    const file = await configFile({
      nodeId: "from-file",
      dir: "/var/lib/noonien",
      scope: "team",
      backend: "file",
      compactAfter: 42,
      gc: true,
      profile: "custom",
      tools: ["read_graph", "noonien_find"],
      limits: { batch: 99, callsPerSecond: 7 },
      blobs: { maxBytes: 1234, mime: ["text/plain", "image/png"], graceMs: 0 },
      http: { host: "127.0.0.1", port: 3111, allowedOrigins: ["https://app.example"] },
      auth: { mode: "bearer", token: "secret" },
      keyring: { sealing: "k" },
      daemon: {
        listen: "0.0.0.0:50000",
        peers: ["a:1", "b:2"],
        gc: false,
        scopes: ["team", "default"],
        local: { status: false },
        tls: {
          cert: "/etc/noonien/daemon.crt",
          key: "/etc/noonien/daemon.key",
          minVersion: "TLSv1.3",
        },
      },
    })
    const env = effectiveEnv({ NOONIEN_CONFIG_FILE: file, NOONIEN_NODE_ID: "from-env" })
    expect(env["NOONIEN_NODE_ID"]).toBe("from-env")
    expect(env["NOONIEN_DIR"]).toBe("/var/lib/noonien")
    expect(env["NOONIEN_SCOPE"]).toBe("team")
    expect(env["NOONIEN_COMPACT_AFTER"]).toBe("42")
    expect(env["NOONIEN_GC"]).toBe("true")
    expect(env["NOONIEN_TOOLS"]).toBe("read_graph,noonien_find")
    expect(env["NOONIEN_LIMIT_BATCH"]).toBe("99")
    expect(env["NOONIEN_BLOB_MIME"]).toBe("text/plain,image/png")
    expect(env["NOONIEN_HTTP_PORT"]).toBe("3111")
    expect(env["NOONIEN_HTTP_ALLOWED_ORIGINS"]).toBe("https://app.example")
    expect(env["NOONIEN_AUTH"]).toBe("bearer")
    expect(env["NOONIEN_KEYRING_sealing"]).toBe("k")
    expect(env["NOONIEND_PEERS"]).toBe("a:1,b:2")
    expect(env["NOONIEND_GC"]).toBe("false")
    expect(env["NOONIEND_SCOPES"]).toBe("team,default")
    expect(env["NOONIEND_LOCAL_STATUS"]).toBe("off")
    expect(env["NOONIEND_TLS_MIN_VERSION"]).toBe("TLSv1.3")

    expect(loadConfig(env).nodeId).toBe("from-env")
    expect(loadConfig(env).compactAfter).toBe(42)
    expect(serverLimitsFromEnv(env).maxBatchEntries).toBe(99)
    expect(profileFromEnv(env)).toEqual({
      profile: "custom",
      customTools: ["read_graph", "noonien_find"],
    })
    expect(loadGossipConfig(env)).toMatchObject({
      listenPort: 50000,
      staticPeers: "a:1,b:2",
      gc: false,
      scopes: ["team", "default"],
    })
    expect(() => profileFromEnv({ NOONIEN_PROFILE: "custom", NOONIEN_TOOLS: "toString" })).toThrow(
      /unknown tool "toString"/,
    )
    expect(() => profileFromEnv({ NOONIEN_PROFILE: "custom", NOONIEN_TOOLS: ", ," })).toThrow(
      /name at least one tool/,
    )
  })

  it("validates explicit CLI profile options without the default config file", async () => {
    const home = await createTempDirectory("noonien-profile-options-")
    directories.push(home)
    await mkdir(join(home, ".config", "noonien"), { recursive: true })
    await writeFile(
      join(home, ".config", "noonien", "config.json"),
      JSON.stringify({ profile: "custom", tools: ["read_graph"] }),
      "utf8",
    )
    const previousHome = process.env["HOME"]
    process.env["HOME"] = home
    try {
      expect(() => validateProfileOptions("custom", undefined)).toThrow(/requires tools/)
      expect(validateProfileOptions("read-only", undefined)).toEqual({
        profile: "read-only",
        customTools: undefined,
      })
    } finally {
      if (previousHome === undefined) {
        delete process.env["HOME"]
      } else {
        process.env["HOME"] = previousHome
      }
    }
  })

  it("refuses unknown fields and wrong value types with the field name", async () => {
    const unknown = await configFile({ limits: { batch: 1, unknown: 2 } })
    expect(() => effectiveEnv({ NOONIEN_CONFIG_FILE: unknown })).toThrow(
      /unknown configuration field "limits.unknown"/,
    )
    const wrongType = await configFile({ limits: { batch: "many" } })
    expect(() => effectiveEnv({ NOONIEN_CONFIG_FILE: wrongType })).toThrow(
      /limits.batch must be a finite number/,
    )
    const wrongList = await configFile({ tools: "read_graph" })
    expect(() => effectiveEnv({ NOONIEN_CONFIG_FILE: wrongList })).toThrow(
      /tools must be an array of strings/,
    )
  })

  it("reports a missing explicit file but ignores an absent default file", () => {
    const missing = join("/tmp", `noonien-missing-${String(Date.now())}.json`)
    expect(() => effectiveEnv({ NOONIEN_CONFIG_FILE: missing })).toThrow(/does not exist/)
    const env = { XDG_CONFIG_HOME: join("/tmp", `noonien-xdg-${String(Date.now())}`) }
    expect(effectiveEnv(env)).toBe(env)
    expect(configFilePath({ NOONIEN_CONFIG_FILE: "" })).toBeUndefined()
  })

  it("expands a leading tilde in an explicit config file path", async () => {
    const directory = await createTempDirectory("noonien-settings-tilde-")
    directories.push(directory)
    const configDir = join(directory, ".config", "noonien")
    await mkdir(configDir, { recursive: true })
    const file = join(configDir, "config.json")
    await writeFile(file, JSON.stringify({ scope: "tilde-scope" }), {
      encoding: "utf8",
      mode: 0o600,
    })
    const env = effectiveEnv({
      HOME: directory,
      NOONIEN_CONFIG_FILE: "~/.config/noonien/config.json",
    })
    expect(env["NOONIEN_SCOPE"]).toBe("tilde-scope")
  })

  it("migrates legacy env and config into v2 JSON with backup and ignores env afterwards", async () => {
    const file = await configFile({
      scope: "from-file",
      compactAfter: 5,
      auth: { token: "old-secret" },
    })
    const source: NodeJS.ProcessEnv = {
      NOONIEN_CONFIG_FILE: file,
      NOONIEN_SCOPE: "from-env",
      NOONIEN_COMPACT_AFTER: "7",
    }
    const result = migrateLegacySettings(source)
    expect(result.migrated).toBe(true)
    expect(result.backup).toBe(`${file}.v1.bak`)
    expect(JSON.parse(await readFile(`${file}.v1.bak`, "utf8"))).toMatchObject({
      scope: "from-file",
    })
    const migrated = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
    expect(migrated["version"]).toBe(2)
    expect(migrated["scope"]).toBe("from-env")
    expect(migrated["compactAfter"]).toBe(7)
    expect(migrated["auth"]).toEqual({ token: "old-secret" })
    // Idempotent and v2 is the single source: env overrides are now ignored.
    expect(migrateLegacySettings(source).migrated).toBe(false)
    const resolved = effectiveEnv({ NOONIEN_CONFIG_FILE: file, NOONIEN_SCOPE: "ignored" })
    expect(resolved["NOONIEN_SCOPE"]).toBe("from-env")
    expect(resolved["NOONIEN_COMPACT_AFTER"]).toBe("7")
    expect(legacySettingsMigrationHint(source)).toContain("NOONIEN_SCOPE")
  })

  it("migrates legacy env including MEMORY_FILE_PATH into a new v2 JSON file at the XDG config path", async () => {
    const directory = await createTempDirectory("noonien-settings-migrate-")
    directories.push(directory)
    const file = join(directory, "noonien", "config.json")
    const source = {
      XDG_CONFIG_HOME: directory,
      NOONIEN_DIR: "/var/lib/noonien",
      NOONIEN_NODE_ID: "node-migrated",
      MEMORY_FILE_PATH: "/var/lib/legacy-memory.jsonl",
    }
    const result = migrateLegacySettings(source)
    expect(result.migrated).toBe(true)
    expect(result.path).toBe(file)
    const migrated = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
    expect(migrated).toMatchObject({
      version: 2,
      dir: "/var/lib/noonien",
      nodeId: "node-migrated",
      memoryFilePath: "/var/lib/legacy-memory.jsonl",
    })
    const resolved = effectiveEnv({
      ...source,
      MEMORY_FILE_PATH: "/ignored/memory.jsonl",
    })
    expect(resolved["MEMORY_FILE_PATH"]).toBe("/var/lib/legacy-memory.jsonl")
    expect(legacySettingsMigrationHint(source)).toContain("MEMORY_FILE_PATH")
  })

  it("re-reads a changed legacy file on explicit reload while keeping legacy env precedence", async () => {
    const file = await configFile({ scope: "file-scope", limits: { batch: 5 } })
    const source = { NOONIEN_CONFIG_FILE: file, NOONIEN_SCOPE: "env-scope" }
    const resolved = effectiveEnv(source)
    expect(effectiveEnv(resolved)).toBe(resolved)
    expect(serverLimitsFromEnv(resolved).maxBatchEntries).toBe(5)
    await writeFile(file, JSON.stringify({ scope: "changed", limits: { batch: 9 } }), "utf8")
    const reloaded = reloadEffectiveEnv(source)
    expect(reloaded["NOONIEN_SCOPE"]).toBe("env-scope")
    expect(serverLimitsFromEnv(reloaded).maxBatchEntries).toBe(9)
  })

  it("keeps a loaded snapshot immutable until an explicit reload", async () => {
    const file = await configFile({ scope: "snapshot", limits: { batch: 5 } })
    const source = { NOONIEN_CONFIG_FILE: file }
    const snapshot = loadSettingsSnapshot(source)
    await writeFile(file, JSON.stringify({ scope: "changed", limits: { batch: 9 } }), "utf8")
    const reloaded = reloadEffectiveEnv(source)
    expect(reloaded["NOONIEN_SCOPE"]).toBe("changed")
    expect(serverLimitsFromEnv(reloaded).maxBatchEntries).toBe(9)
    expect(effectiveEnv(snapshot.env)).toBe(snapshot.env)
    expect(effectiveEnv(snapshot.env)["NOONIEN_SCOPE"]).toBe("snapshot")
    expect(serverLimitsFromEnv(effectiveEnv(snapshot.env)).maxBatchEntries).toBe(5)
    await writeFile(file, "{not json", "utf8")
    expect(() => reloadEffectiveEnv(source)).toThrow(/cannot read configuration file/)
    expect(effectiveEnv(snapshot.env)).toBe(snapshot.env)
    expect(serverLimitsFromEnv(effectiveEnv(snapshot.env)).maxBatchEntries).toBe(5)
  })

  it("requires mode 0600 for a config file that carries a secret", async () => {
    const directory = await createTempDirectory("noonien-settings-secret-")
    directories.push(directory)
    const file = join(directory, "config.json")
    await writeFile(file, JSON.stringify({ auth: { token: "secret" } }), {
      encoding: "utf8",
      mode: 0o644,
    })
    expect(() => effectiveEnv({ NOONIEN_CONFIG_FILE: file })).toThrow(/must be mode 0600/)
    await chmod(file, 0o600)
    expect(reloadEffectiveEnv({ NOONIEN_CONFIG_FILE: file })["NOONIEN_AUTH_TOKEN"]).toBe("secret")
    const keyringFile = await configFile({ keyring: { sealing: "secret" } })
    await chmod(keyringFile, 0o644)
    expect(() => effectiveEnv({ NOONIEN_CONFIG_FILE: keyringFile })).toThrow(/must be mode 0600/)
    await chmod(keyringFile, 0o600)
    expect(
      reloadEffectiveEnv({ NOONIEN_CONFIG_FILE: keyringFile })["NOONIEN_KEYRING_sealing"],
    ).toBe("secret")
  })

  it("restores the previous resolution when a reload fails to read the file", async () => {
    const file = await configFile({ scope: "stable", limits: { batch: 5 } })
    const source = { NOONIEN_CONFIG_FILE: file }
    const resolved = effectiveEnv(source)
    expect(effectiveEnv(resolved)).toBe(resolved)
    await writeFile(file, "{not json", "utf8")
    expect(() => reloadEffectiveEnv(source)).toThrow(/cannot read configuration file/)
    expect(effectiveEnv(resolved)).toBe(resolved)
    expect(serverLimitsFromEnv(effectiveEnv(resolved)).maxBatchEntries).toBe(5)
  })

  it("validates the configured non-default scope layout", async () => {
    const directory = await createTempDirectory("noonien-upgrade-scope-")
    try {
      const scopeDirectory = join(directory, "scopes", "team")
      await mkdir(scopeDirectory, { recursive: true })
      await writeFile(join(scopeDirectory, "bad name.jsonl"), "")
      const env = {
        NOONIEN_DIR: directory,
        NOONIEN_NODE_ID: "n1",
        NOONIEN_SCOPE: "team",
        NOONIEN_CONFIG_FILE: "",
      }
      await expect(upgradeStore(env, { check: true })).rejects.toThrow(/unsafe shard name/)
      await rm(join(scopeDirectory, "bad name.jsonl"))
      await writeFile(join(scopeDirectory, "n1.jsonl"), "")
      await writeFile(join(directory, "root.jsonl"), "")
      const report = await upgradeStore(env, { check: true })
      expect(report.checked.shards).toBe(1)
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("refuses upgrade without --check while a shared store lock is held, but --check does not need the lock", async () => {
    const directory = await createTempDirectory("noonien-upgrade-lock-")
    try {
      const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1", NOONIEN_CONFIG_FILE: "" }
      const lock = await acquireStoreLock(directory, "shared")
      try {
        await expect(upgradeStore(env)).rejects.toThrow(
          /in use: another process holds a shared lock/,
        )
        const report = await upgradeStore(env, { check: true })
        expect(report.scope).toBe("default")
      } finally {
        await lock.release()
      }
      await expect(upgradeStore(env)).resolves.toMatchObject({ scope: "default" })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it("writes a default config file from upgrade when it is missing", async () => {
    const directory = await createTempDirectory("noonien-upgrade-config-")
    directories.push(directory)
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1", XDG_CONFIG_HOME: directory }
    const configPath = join(directory, "noonien", "config.json")
    const check = await upgradeStore(env, { check: true })
    expect(check.configFile).toEqual({ path: configPath, exists: false, created: false })
    const created = await upgradeStore(env)
    expect(created.configFile).toEqual({ path: configPath, exists: true, created: true })
    expect(created.created).toContain(`config ${configPath}`)
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual(DEFAULT_CONFIG_TEMPLATE)
    const again = await upgradeStore(env)
    expect(again.configFile).toEqual({ path: configPath, exists: true, created: false })
    const disabled = await upgradeStore({ ...env, NOONIEN_CONFIG_FILE: "" })
    expect(disabled.configFile).toEqual({ path: "", exists: false, created: false })
  })
})
