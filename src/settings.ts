// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { chmodSync, copyFileSync, mkdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join } from "node:path"
import { writeFileAtomicSync } from "./atomic-file.js"
import { describe } from "./errors.js"
import { expandPath, homeDirectory } from "./paths.js"

/** The settings file format version written and required by v2. */
export const SETTINGS_VERSION = 2

/**
 * One structured JSON file (`~/.config/noonien/config.json` or
 * `$NOONIEN_CONFIG_FILE`) is the single runtime settings source. v2 environment
 * variables are not read as settings; recognised v1 variables are accepted only
 * as migration inputs by {@link migrateLegacySettings}.
 */
type ConfigKind = "string" | "number" | "boolean" | "stringList" | "stringOrList" | "toggle"

interface ConfigField {
  readonly config: string
  readonly env: string
  readonly kind: ConfigKind
  readonly description: string
}

export const CONFIG_FIELDS: readonly ConfigField[] = [
  {
    config: "nodeId",
    env: "NOONIEN_NODE_ID",
    kind: "string",
    description: "Single-writer shard identity of this node.",
  },
  { config: "dir", env: "NOONIEN_DIR", kind: "string", description: "Store directory." },
  {
    config: "scope",
    env: "NOONIEN_SCOPE",
    kind: "string",
    description: "Scope this process works in.",
  },
  {
    config: "backend",
    env: "NOONIEN_BACKEND",
    kind: "string",
    description: "`file`, `memory` or `s3`.",
  },
  {
    config: "memoryFilePath",
    env: "MEMORY_FILE_PATH",
    kind: "string",
    description: "Official-server memory file auto-imported on first start.",
  },
  {
    config: "compactAfter",
    env: "NOONIEN_COMPACT_AFTER",
    kind: "number",
    description: "Online maintenance after this many appended operations (`0` off).",
  },
  {
    config: "compactBytes",
    env: "NOONIEN_COMPACT_BYTES",
    kind: "number",
    description: "Online maintenance after this many appended bytes (`0` off).",
  },
  {
    config: "gc",
    env: "NOONIEN_GC",
    kind: "boolean",
    description: "Declare this node the sole writer of a daemon-less directory.",
  },
  {
    config: "keyFile",
    env: "NOONIEN_KEY_FILE",
    kind: "string",
    description: "Encryption key file or `keyring:<name>`.",
  },
  {
    config: "retention",
    env: "NOONIEN_RETENTION",
    kind: "string",
    description: "`enforce` purges expired facts during maintenance.",
  },
  {
    config: "hygiene",
    env: "NOONIEN_HYGIENE",
    kind: "string",
    description: "`strict` or `permissive` content hygiene.",
  },
  {
    config: "profile",
    env: "NOONIEN_PROFILE",
    kind: "string",
    description: "Tool profile: `full`, `read-only` or `custom`.",
  },
  {
    config: "tools",
    env: "NOONIEN_TOOLS",
    kind: "stringList",
    description: "Tool list for the `custom` profile.",
  },
  {
    config: "log",
    env: "NOONIEN_LOG",
    kind: "string",
    description: "Structured log mode (`json`).",
  },
  { config: "s3.bucket", env: "NOONIEN_S3_BUCKET", kind: "string", description: "S3 bucket." },
  { config: "s3.prefix", env: "NOONIEN_S3_PREFIX", kind: "string", description: "S3 key prefix." },
  { config: "s3.region", env: "NOONIEN_S3_REGION", kind: "string", description: "S3 region." },
  {
    config: "s3.endpoint",
    env: "NOONIEN_S3_ENDPOINT",
    kind: "string",
    description: "S3-compatible endpoint.",
  },
  {
    config: "s3.forcePathStyle",
    env: "NOONIEN_S3_FORCE_PATH_STYLE",
    kind: "boolean",
    description: "Path-style S3 requests.",
  },
  {
    config: "limits.payloadBytes",
    env: "NOONIEN_LIMIT_PAYLOAD_BYTES",
    kind: "number",
    description: "Maximum tool-call payload bytes.",
  },
  {
    config: "limits.batch",
    env: "NOONIEN_LIMIT_BATCH",
    kind: "number",
    description: "Maximum entries per batch.",
  },
  {
    config: "limits.observation",
    env: "NOONIEN_LIMIT_OBSERVATION",
    kind: "number",
    description: "Maximum observation length.",
  },
  {
    config: "limits.entities",
    env: "NOONIEN_LIMIT_ENTITIES",
    kind: "number",
    description: "Soft entity count cap.",
  },
  {
    config: "limits.observations",
    env: "NOONIEN_LIMIT_OBSERVATIONS",
    kind: "number",
    description: "Soft observation count cap.",
  },
  {
    config: "limits.responseBytes",
    env: "NOONIEN_LIMIT_RESPONSE_BYTES",
    kind: "number",
    description: "Maximum unpaged response bytes.",
  },
  {
    config: "limits.toolInputElements",
    env: "NOONIEN_LIMIT_TOOL_INPUT_ELEMENTS",
    kind: "number",
    description: "Maximum combined elements in one tool call.",
  },
  {
    config: "limits.callsPerSecond",
    env: "NOONIEN_LIMIT_CALLS_PER_SECOND",
    kind: "number",
    description: "Per-subject call rate limit.",
  },
  {
    config: "limits.concurrent",
    env: "NOONIEN_LIMIT_CONCURRENT",
    kind: "number",
    description: "Per-subject concurrent call limit.",
  },
  {
    config: "limits.requestTimeoutMs",
    env: "NOONIEN_REQUEST_TIMEOUT_MS",
    kind: "number",
    description: "Per-request timeout in milliseconds.",
  },
  {
    config: "blobs.maxBytes",
    env: "NOONIEN_BLOB_MAX_BYTES",
    kind: "number",
    description: "Maximum blob size.",
  },
  {
    config: "blobs.mime",
    env: "NOONIEN_BLOB_MIME",
    kind: "stringList",
    description: "Allowed blob MIME types.",
  },
  {
    config: "blobs.graceMs",
    env: "NOONIEN_BLOB_GRACE",
    kind: "number",
    description: "Blob collection grace window in milliseconds.",
  },
  {
    config: "auth.mode",
    env: "NOONIEN_AUTH",
    kind: "string",
    description: "HTTP auth mode (`off` or `bearer`).",
  },
  {
    config: "auth.token",
    env: "NOONIEN_AUTH_TOKEN",
    kind: "string",
    description: "Single bearer token (default subject `operator`).",
  },
  {
    config: "auth.tokensFile",
    env: "NOONIEN_AUTH_TOKENS_FILE",
    kind: "string",
    description: "Bearer tokens and scopes file.",
  },
  {
    config: "http.host",
    env: "NOONIEN_HTTP_HOST",
    kind: "string",
    description: "Streamable HTTP bind host.",
  },
  {
    config: "http.port",
    env: "NOONIEN_HTTP_PORT",
    kind: "number",
    description: "Streamable HTTP port.",
  },
  {
    config: "http.allowedOrigins",
    env: "NOONIEN_HTTP_ALLOWED_ORIGINS",
    kind: "stringList",
    description: "Extra allowed browser origins.",
  },
  {
    config: "http.allowInsecure",
    env: "NOONIEN_HTTP_ALLOW_INSECURE",
    kind: "boolean",
    description: "Allow non-loopback plain HTTP without auth.",
  },
  {
    config: "http.behindProxy",
    env: "NOONIEN_HTTP_BEHIND_PROXY",
    kind: "boolean",
    description: "Allow non-loopback plain HTTP behind a trusted TLS-terminating proxy.",
  },
  {
    config: "http.tls.cert",
    env: "NOONIEN_HTTP_TLS_CERT",
    kind: "string",
    description: "Streamable HTTP TLS certificate.",
  },
  {
    config: "http.tls.key",
    env: "NOONIEN_HTTP_TLS_KEY",
    kind: "string",
    description: "Streamable HTTP TLS key.",
  },
  {
    config: "http.tls.ca",
    env: "NOONIEN_HTTP_TLS_CA",
    kind: "string",
    description: "Streamable HTTP CA bundle.",
  },
  {
    config: "http.tls.minVersion",
    env: "NOONIEN_HTTP_TLS_MIN_VERSION",
    kind: "string",
    description: "Minimum TLS version (`TLSv1.2` or `TLSv1.3`).",
  },
  {
    config: "http.tls.ciphers",
    env: "NOONIEN_HTTP_TLS_CIPHERS",
    kind: "string",
    description: "Colon-separated TLS cipher list.",
  },
  {
    config: "daemon.listen",
    env: "NOONIEND_LISTEN",
    kind: "string",
    description: "Gossip listen address.",
  },
  {
    config: "daemon.advertise",
    env: "NOONIEND_ADVERTISE",
    kind: "string",
    description: "Advertised host:port.",
  },
  {
    config: "daemon.peers",
    env: "NOONIEND_PEERS",
    kind: "stringOrList",
    description: "Static seed list.",
  },
  {
    config: "daemon.dnsSrv",
    env: "NOONIEND_DNS_SRV",
    kind: "string",
    description: "DNS SRV discovery domain.",
  },
  {
    config: "daemon.tailscale",
    env: "NOONIEND_TAILSCALE",
    kind: "boolean",
    description: "Discover seeds from `tailscale status`.",
  },
  {
    config: "daemon.discoverInterval",
    env: "NOONIEND_DISCOVER_INTERVAL",
    kind: "number",
    description: "Discovery refresh seconds.",
  },
  {
    config: "daemon.interval",
    env: "NOONIEND_INTERVAL",
    kind: "number",
    description: "Anti-entropy interval seconds.",
  },
  {
    config: "daemon.push",
    env: "NOONIEND_PUSH",
    kind: "boolean",
    description: "Reconcile on local shard change.",
  },
  {
    config: "daemon.fanout",
    env: "NOONIEND_FANOUT",
    kind: "number",
    description: "Peers sampled per round (`0` = all).",
  },
  {
    config: "daemon.digestMinShards",
    env: "NOONIEND_DIGEST_MIN_SHARDS",
    kind: "number",
    description: "Digest threshold.",
  },
  {
    config: "daemon.channels",
    env: "NOONIEND_CHANNELS",
    kind: "boolean",
    description: "Separate membership channel.",
  },
  {
    config: "daemon.relay",
    env: "NOONIEND_RELAY",
    kind: "stringList",
    description: "Relay/super-peer node ids.",
  },
  {
    config: "daemon.gc",
    env: "NOONIEND_GC",
    kind: "boolean",
    description: "Collect tombstones under the safety gate.",
  },
  {
    config: "daemon.forgetAfter",
    env: "NOONIEND_FORGET_AFTER",
    kind: "number",
    description: "Retirement window in seconds.",
  },
  {
    config: "daemon.suspectAfter",
    env: "NOONIEND_SUSPECT_AFTER",
    kind: "number",
    description: "Failures before suspect.",
  },
  {
    config: "daemon.deadAfter",
    env: "NOONIEND_DEAD_AFTER",
    kind: "number",
    description: "Failures before dead.",
  },
  {
    config: "daemon.deadRetry",
    env: "NOONIEND_DEAD_RETRY",
    kind: "number",
    description: "Seconds before retrying a dead peer.",
  },
  {
    config: "daemon.membershipTtl",
    env: "NOONIEND_MEMBERSHIP_TTL",
    kind: "number",
    description: "Seconds before forgetting a dead peer.",
  },
  {
    config: "daemon.hookUrl",
    env: "NOONIEND_HOOK_URL",
    kind: "string",
    description: "Watermark callback URL.",
  },
  {
    config: "daemon.revoked",
    env: "NOONIEND_REVOKED",
    kind: "stringList",
    description: "Revoked node ids.",
  },
  {
    config: "daemon.departed",
    env: "NOONIEND_DEPARTED",
    kind: "stringList",
    description: "Departed node ids.",
  },
  {
    config: "daemon.scopes",
    env: "NOONIEND_SCOPES",
    kind: "stringList",
    description: "Scopes this daemon serves and replicates.",
  },
  {
    config: "daemon.tls.cert",
    env: "NOONIEND_TLS_CERT",
    kind: "string",
    description: "Daemon TLS certificate.",
  },
  {
    config: "daemon.tls.key",
    env: "NOONIEND_TLS_KEY",
    kind: "string",
    description: "Daemon TLS key.",
  },
  {
    config: "daemon.tls.ca",
    env: "NOONIEND_TLS_CA",
    kind: "string",
    description: "Daemon CA bundle.",
  },
  {
    config: "daemon.tls.requireClient",
    env: "NOONIEND_TLS_REQUIRE_CLIENT",
    kind: "boolean",
    description: "Require client certificates (mTLS).",
  },
  {
    config: "daemon.tls.minVersion",
    env: "NOONIEND_TLS_MIN_VERSION",
    kind: "string",
    description: "Minimum TLS version.",
  },
  {
    config: "daemon.tls.ciphers",
    env: "NOONIEND_TLS_CIPHERS",
    kind: "string",
    description: "Colon-separated TLS cipher list.",
  },
  {
    config: "daemon.local.listen",
    env: "NOONIEND_LOCAL_LISTEN",
    kind: "string",
    description: "Loopback-only `/sync` listener address.",
  },
  {
    config: "daemon.local.status",
    env: "NOONIEND_LOCAL_STATUS",
    kind: "toggle",
    description: "Enable the local `/sync` listener.",
  },
  {
    config: "daemon.local.stateFile",
    env: "NOONIEND_LOCAL_STATE_FILE",
    kind: "string",
    description: "Runtime file with the local listener URL and token.",
  },
  {
    config: "daemon.local.stateDir",
    env: "NOONIEND_LOCAL_STATE_DIR",
    kind: "string",
    description: "Base directory for the runtime file.",
  },
]

interface ParsedConfig {
  /** The settings format marker, or undefined for a legacy v1 file. */
  readonly version: number | undefined
  readonly values: Map<string, string>
  readonly dynamicValues: ReadonlyMap<string, string>
}

interface CachedConfig {
  readonly fingerprint: string
  readonly parsed: ParsedConfig
}

interface CachedStat {
  readonly checkedAt: number
  readonly missing: boolean
  readonly fingerprint: string
  readonly mode: number
}

interface ResolvedEnv {
  readonly path: string
  readonly fingerprint: string
}

/** One immutable resolved view of the JSON settings source. */
export interface SettingsSnapshot {
  readonly path: string | undefined
  readonly version: number
  readonly legacy: boolean
  readonly values: Readonly<Record<string, string>>
  readonly env: Readonly<NodeJS.ProcessEnv>
}

/** Outcome of the seamless v1 settings migration. */
export interface SettingsMigrationResult {
  readonly migrated: boolean
  readonly path: string | undefined
  readonly backup: string | undefined
  /** v1 setting env names still present in the source after migration. */
  readonly legacyEnvKeys: readonly string[]
  readonly reason: string | undefined
}

/** How long the hot path trusts one configuration-file stat; reload clears it immediately. */
const CONFIG_STAT_TTL_MS = 1000

let configCache = new Map<string, CachedConfig>()
let statCache = new Map<string, CachedStat>()
let resolvedEnvs = new WeakMap<NodeJS.ProcessEnv, ResolvedEnv>()
const cliOverrides = new WeakMap<NodeJS.ProcessEnv, ReadonlySet<string>>()

/**
 * Mark an environment copy whose named keys are explicit CLI operation flags
 * (allowed to override the JSON settings file, unlike ordinary v1 env aliases).
 */
export function markCliOverrides<T extends NodeJS.ProcessEnv>(env: T, keys: readonly string[]): T {
  cliOverrides.set(env, new Set(keys))
  return env
}

function isCliOverride(env: NodeJS.ProcessEnv, name: string): boolean {
  return cliOverrides.get(env)?.has(name) === true
}

const settingEnvNames = new Set(CONFIG_FIELDS.map((field) => field.env))
const dynamicEnvPrefixes = ["NOONIEN_KEYRING_"] as const

/** True when an environment name is a v1 setting alias, not ordinary process environment. */
export function isSettingEnvName(name: string): boolean {
  return (
    settingEnvNames.has(name) ||
    dynamicEnvPrefixes.some((prefix) => name.startsWith(prefix) && name.length > prefix.length)
  )
}

/** The recognised v1 setting variables present in a source environment. */
export function legacySettingEnvKeys(source: NodeJS.ProcessEnv = process.env): string[] {
  return Object.keys(source)
    .filter(
      (name) =>
        source[name] !== undefined && isSettingEnvName(name) && !isCliOverride(source, name),
    )
    .sort()
}

function legacySettingEnvEntries(source: NodeJS.ProcessEnv): Map<string, string> {
  const entries = new Map<string, string>()
  for (const name of legacySettingEnvKeys(source)) {
    entries.set(name, source[name] as string)
  }
  return entries
}

/** Resolve the configuration file path; an explicit empty value disables the file. */
export function configFilePath(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env["NOONIEN_CONFIG_FILE"]
  if (explicit !== undefined) {
    const trimmed = explicit.trim()
    if (trimmed === "") {
      return undefined
    }
    return expandPath(trimmed, env)
  }
  const base = env["XDG_CONFIG_HOME"]?.trim() || join(homeDirectory(env), ".config")
  return join(base, "noonien", "config.json")
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one branch per configuration value type with a named error
function formatScalar(path: string, value: unknown, kind: ConfigKind): string {
  switch (kind) {
    case "string":
      if (typeof value !== "string") {
        throw new Error(`configuration field ${path} must be a string`)
      }
      return value
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new Error(`configuration field ${path} must be a finite number`)
      }
      if (!Number.isInteger(value)) {
        throw new Error(`configuration field ${path} must be an integer`)
      }
      return String(value)
    case "boolean":
      if (typeof value !== "boolean") {
        throw new Error(`configuration field ${path} must be a boolean`)
      }
      return value ? "true" : "false"
    case "toggle":
      if (typeof value !== "boolean") {
        throw new Error(`configuration field ${path} must be a boolean`)
      }
      return value ? "on" : "off"
    case "stringList":
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
        throw new Error(`configuration field ${path} must be an array of strings`)
      }
      return (value as string[]).join(",")
    case "stringOrList":
      if (typeof value === "string") {
        return value
      }
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
        throw new Error(`configuration field ${path} must be a string or an array of strings`)
      }
      return (value as string[]).join(",")
  }
}

const fieldByPath = new Map(CONFIG_FIELDS.map((field) => [field.config, field]))
const objectPaths = new Set<string>()
for (const field of CONFIG_FIELDS) {
  const parts = field.config.split(".")
  for (let index = 1; index < parts.length; index += 1) {
    objectPaths.add(parts.slice(0, index).join("."))
  }
}
const dynamicPaths = new Set(["keyring"])

function parseConfigObject(raw: unknown): ParsedConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("configuration file must be a JSON object")
  }
  const root = raw as Record<string, unknown>
  let version: number | undefined
  if (Object.hasOwn(root, "version")) {
    if (root["version"] !== SETTINGS_VERSION) {
      throw new Error(
        `configuration version must be ${SETTINGS_VERSION}, got ${JSON.stringify(root["version"])}`,
      )
    }
    version = SETTINGS_VERSION
  }
  const values = new Map<string, string>()
  const dynamicValues = new Map<string, string>()
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: validates known leaves, nested sections and dynamic maps with named errors
  const visit = (node: unknown, prefix: string): void => {
    if (typeof node !== "object" || node === null || Array.isArray(node)) {
      throw new Error(`configuration field ${prefix || "<root>"} must be an object`)
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (prefix === "" && key === "version") {
        continue
      }
      const path = prefix === "" ? key : `${prefix}.${key}`
      const field = fieldByPath.get(path)
      if (field !== undefined) {
        values.set(field.env, formatScalar(path, value, field.kind))
        continue
      }
      if (dynamicPaths.has(path)) {
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          throw new Error(`configuration field ${path} must be an object of strings`)
        }
        for (const [name, entry] of Object.entries(value as Record<string, unknown>)) {
          if (typeof entry !== "string") {
            throw new Error(`configuration field ${path}.${name} must be a string`)
          }
          dynamicValues.set(`NOONIEN_KEYRING_${name}`, entry)
        }
        continue
      }
      if (objectPaths.has(path)) {
        visit(value, path)
        continue
      }
      throw new Error(`unknown configuration field ${JSON.stringify(path)}`)
    }
  }
  visit(raw, "")
  return { version, values, dynamicValues }
}

function statConfigFile(path: string, explicit: boolean): CachedStat {
  const now = Date.now()
  const cached = statCache.get(path)
  if (cached !== undefined && now - cached.checkedAt < CONFIG_STAT_TTL_MS) {
    if (cached.missing && explicit) {
      throw new Error(`configuration file ${path} does not exist`)
    }
    return cached
  }
  let next: CachedStat
  try {
    const info = statSync(path)
    next = {
      checkedAt: now,
      missing: false,
      fingerprint: `${info.mtimeMs}:${info.ctimeMs}:${info.ino}:${info.size}:${info.mode}`,
      mode: info.mode,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error
    }
    if (explicit) {
      throw new Error(`configuration file ${path} does not exist`)
    }
    next = { checkedAt: now, missing: true, fingerprint: "", mode: 0 }
  }
  statCache.set(path, next)
  return next
}

function configContainsSecrets(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return false
  }
  const record = raw as Record<string, unknown>
  const auth = record["auth"]
  if (typeof auth === "object" && auth !== null && !Array.isArray(auth)) {
    const authRecord = auth as Record<string, unknown>
    const token = authRecord["token"]
    if (typeof token === "string" && token.trim() !== "") {
      return true
    }
  }
  const keyring = record["keyring"]
  if (typeof keyring === "object" && keyring !== null && Object.keys(keyring).length > 0) {
    return true
  }
  return false
}

function readConfigFile(path: string, status: CachedStat): ParsedConfig {
  const cached = configCache.get(path)
  if (cached !== undefined && cached.fingerprint === status.fingerprint) {
    return cached.parsed
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new Error(`cannot read configuration file ${path}: ${describe(error)}`)
  }
  if (configContainsSecrets(raw) && (status.mode & 0o077) !== 0) {
    throw new Error(
      `configuration file ${path} contains secrets and must be mode 0600 (group/other permissions are refused)`,
    )
  }
  const parsed = parseConfigObject(raw)
  configCache.set(path, { fingerprint: status.fingerprint, parsed })
  return parsed
}

function parseBoolValue(path: string, raw: string): boolean {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed === "true" || trimmed === "1" || trimmed === "yes" || trimmed === "on") {
    return true
  }
  if (trimmed === "false" || trimmed === "0" || trimmed === "no" || trimmed === "off") {
    return false
  }
  throw new Error(`configuration field ${path} must be a boolean, got ${JSON.stringify(raw)}`)
}

function parseScalarValue(path: string, kind: ConfigKind, raw: string): unknown {
  switch (kind) {
    case "string":
      return raw
    case "number": {
      const parsed = Number(raw.trim())
      if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
        throw new Error(
          `configuration field ${path} must be an integer, got ${JSON.stringify(raw)}`,
        )
      }
      return parsed
    }
    case "boolean":
    case "toggle":
      return parseBoolValue(path, raw)
    case "stringList":
      return raw === "" ? [] : raw.split(",")
    case "stringOrList":
      return raw.includes(",") ? raw.split(",") : raw
  }
}

function setNestedPath(target: Record<string, unknown>, path: string, value: unknown): void {
  const parts = path.split(".")
  let current = target
  for (const [index, part] of parts.entries()) {
    if (index === parts.length - 1) {
      current[part] = value
    } else {
      const next = current[part]
      if (typeof next !== "object" || next === null || Array.isArray(next)) {
        const created: Record<string, unknown> = {}
        current[part] = created
        current = created
      } else {
        current = next as Record<string, unknown>
      }
    }
  }
}

/** Build the canonical JSON object for one resolved set of v1 env-name values. */
function configObjectFromEnvValues(all: ReadonlyMap<string, string>): Record<string, unknown> {
  const root: Record<string, unknown> = { version: SETTINGS_VERSION }
  for (const field of CONFIG_FIELDS) {
    const raw = all.get(field.env)
    if (raw === undefined) {
      continue
    }
    setNestedPath(root, field.config, parseScalarValue(field.config, field.kind, raw))
  }
  const keyring: Record<string, string> = {}
  for (const [name, raw] of all) {
    if (name.startsWith("NOONIEN_KEYRING_")) {
      keyring[name.slice("NOONIEN_KEYRING_".length)] = raw
    }
  }
  if (Object.keys(keyring).length > 0) {
    root["keyring"] = keyring
  }
  return root
}

function atomicWriteSettings(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileAtomicSync(path, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 })
}

function backupLegacySettings(path: string): string {
  const backup = `${path}.v1.bak`
  try {
    copyFileSync(path, backup)
    chmodSync(backup, 0o600)
  } catch (error) {
    throw new Error(`cannot back up legacy configuration ${path}: ${describe(error)}`)
  }
  return backup
}

/**
 * Seamlessly migrate v1 settings (an unversioned configuration file and/or
 * recognised v1 setting environment variables) into the canonical v2 JSON file:
 * the old file is backed up, the merged JSON is written atomically with mode
 * 0600, and the result is idempotent once the v2 marker exists.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: migration detects legacy file/env inputs, backs up and writes atomically
export function migrateLegacySettings(
  source: NodeJS.ProcessEnv = process.env,
  options: { readonly allowDefaultPath?: boolean } = {},
): SettingsMigrationResult {
  const path = configFilePath(source)
  const legacyEnvKeys = legacySettingEnvKeys(source)
  if (path === undefined) {
    return {
      migrated: false,
      path: undefined,
      backup: undefined,
      legacyEnvKeys,
      reason: "configuration-file-disabled",
    }
  }
  const explicit = source["NOONIEN_CONFIG_FILE"] !== undefined
  if (!explicit && options.allowDefaultPath !== true && !source["XDG_CONFIG_HOME"]?.trim()) {
    return {
      migrated: false,
      path,
      backup: undefined,
      legacyEnvKeys,
      reason: "default-path-skipped",
    }
  }
  let exists = true
  let mode = 0
  try {
    const info = statSync(path)
    mode = info.mode
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error
    }
    exists = false
  }
  if (!exists) {
    if (explicit) {
      throw new Error(`configuration file ${path} does not exist`)
    }
    if (legacyEnvKeys.length === 0) {
      return {
        migrated: false,
        path,
        backup: undefined,
        legacyEnvKeys,
        reason: "no-legacy-settings",
      }
    }
    const entries = legacySettingEnvEntries(source)
    const object = configObjectFromEnvValues(entries)
    try {
      atomicWriteSettings(path, object)
    } catch (error) {
      throw new Error(`cannot migrate legacy settings to ${path}: ${describe(error)}`)
    }
    configCache = new Map()
    statCache = new Map()
    return { migrated: true, path, backup: undefined, legacyEnvKeys, reason: undefined }
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    throw new Error(`cannot read configuration file ${path}: ${describe(error)}`)
  }
  const parsed = parseConfigObject(raw)
  if (parsed.version === SETTINGS_VERSION) {
    return {
      migrated: false,
      path,
      backup: undefined,
      legacyEnvKeys,
      reason: "already-v2",
    }
  }
  if (configContainsSecrets(raw) && (mode & 0o077) !== 0) {
    throw new Error(
      `configuration file ${path} contains secrets and must be mode 0600 (group/other permissions are refused)`,
    )
  }
  const all = new Map<string, string>([...parsed.values, ...parsed.dynamicValues])
  for (const [name, value] of legacySettingEnvEntries(source)) {
    all.set(name, value)
  }
  const object = configObjectFromEnvValues(all)
  let backup: string
  try {
    backup = backupLegacySettings(path)
    atomicWriteSettings(path, object)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("cannot back up")) {
      throw error
    }
    throw new Error(`cannot migrate legacy settings to ${path}: ${describe(error)}`)
  }
  configCache = new Map()
  statCache = new Map()
  return { migrated: true, path, backup, legacyEnvKeys, reason: undefined }
}

/**
 * Resolve the JSON settings source into an environment-like map for existing
 * consumers. A v2 JSON file is the only runtime settings source: recognised v1
 * environment variables are ignored. Until migration writes the v2 marker, a
 * legacy file (and explicit test environments) resolve with the v1
 * env-over-file precedence so migration is in-memory transparent; entry points
 * call {@link migrateLegacySettings} first and persist it.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: resolves JSON settings with cached fingerprints and legacy migration fallback
export function effectiveEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const path = configFilePath(env)
  if (path === undefined) {
    return env
  }
  const status = statConfigFile(path, env["NOONIEN_CONFIG_FILE"] !== undefined)
  if (status.missing) {
    return env
  }
  const resolved = resolvedEnvs.get(env)
  if (
    resolved !== undefined &&
    resolved.path === path &&
    resolved.fingerprint === status.fingerprint
  ) {
    return env
  }
  const parsed = readConfigFile(path, status)
  const merged: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && !isSettingEnvName(name)) {
      merged[name] = value
    }
  }
  for (const [name, value] of parsed.values) {
    merged[name] = value
  }
  for (const [name, value] of parsed.dynamicValues) {
    merged[name] = value
  }
  if (parsed.version !== SETTINGS_VERSION) {
    for (const [name, value] of legacySettingEnvEntries(env)) {
      merged[name] = value
    }
  }
  const overrides = cliOverrides.get(env)
  if (overrides !== undefined) {
    for (const name of overrides) {
      const value = env[name]
      if (value !== undefined) {
        merged[name] = value
      }
    }
  }
  resolvedEnvs.set(merged, { path, fingerprint: status.fingerprint })
  return merged
}

/** Load the immutable resolved settings snapshot from the JSON source. */
export function loadSettingsSnapshot(source: NodeJS.ProcessEnv = process.env): SettingsSnapshot {
  const env = effectiveEnv(source)
  const path = configFilePath(source)
  const values: Record<string, string> = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && isSettingEnvName(name)) {
      values[name] = value
    }
  }
  let parsed: ParsedConfig | undefined
  let fingerprint: string | undefined
  if (path !== undefined) {
    try {
      const status = statConfigFile(path, source["NOONIEN_CONFIG_FILE"] !== undefined)
      if (!status.missing) {
        parsed = readConfigFile(path, status)
        fingerprint = status.fingerprint
      }
    } catch {
      parsed = undefined
    }
  }
  const snapshotEnv = Object.freeze({ ...env }) as NodeJS.ProcessEnv
  if (path !== undefined && fingerprint !== undefined) {
    resolvedEnvs.set(snapshotEnv, { path, fingerprint })
  }
  return Object.freeze({
    path,
    version: parsed?.version ?? SETTINGS_VERSION,
    legacy: parsed !== undefined && parsed.version !== SETTINGS_VERSION,
    values: Object.freeze(values),
    env: snapshotEnv,
  })
}

/**
 * Named migration hint for status/doctor when legacy v1 setting variables are
 * still present after the v2 JSON file already exists (and is therefore ignored).
 */
export function legacySettingsMigrationHint(
  source: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const keys = legacySettingEnvKeys(source)
  if (keys.length === 0) {
    return undefined
  }
  const path = configFilePath(source)
  if (path === undefined) {
    return undefined
  }
  try {
    const status = statConfigFile(path, source["NOONIEN_CONFIG_FILE"] !== undefined)
    if (status.missing) {
      return undefined
    }
    const parsed = readConfigFile(path, status)
    if (parsed.version !== SETTINGS_VERSION) {
      return undefined
    }
  } catch {
    return undefined
  }
  return (
    `legacy v1 setting environment variables are ignored because ${path} is v2 settings: ` +
    `migrate/remove ${keys.join(", ")}`
  )
}

/** The starter configuration file `noonien upgrade` writes when none exists. */
export const DEFAULT_CONFIG_TEMPLATE = {
  version: SETTINGS_VERSION,
  dir: "~/.noonien",
  scope: "default",
  backend: "file",
  compactAfter: 1000,
  compactBytes: 8388608,
  gc: false,
  profile: "full",
  hygiene: "permissive",
  limits: {
    payloadBytes: 4194304,
    batch: 10000,
    observation: 1000000,
    entities: 1000000,
    observations: 10000000,
    responseBytes: 16777216,
    toolInputElements: 100000,
    callsPerSecond: 1000,
    concurrent: 64,
    requestTimeoutMs: 120000,
  },
  blobs: { maxBytes: 10485760, graceMs: 86400000 },
  http: { host: "127.0.0.1", port: 3001 },
  daemon: { listen: "0.0.0.0:49778", interval: 30, push: true, gc: true },
} as const

export interface ConfigResolutionSnapshot {
  readonly configCache: Map<string, CachedConfig>
  readonly statCache: Map<string, CachedStat>
  readonly resolvedEnvs: WeakMap<NodeJS.ProcessEnv, ResolvedEnv>
}

/** Capture the config resolution caches so a failed reload can leave the old state in force. */
export function snapshotConfigResolution(): ConfigResolutionSnapshot {
  return { configCache, statCache, resolvedEnvs }
}

/** Restore the caches captured by {@link snapshotConfigResolution}. */
export function restoreConfigResolution(snapshot: ConfigResolutionSnapshot): void {
  configCache = snapshot.configCache
  statCache = snapshot.statCache
  resolvedEnvs = snapshot.resolvedEnvs
}

/**
 * Re-read the JSON configuration file for an explicit reload, bypassing the
 * mtime cache, and roll back the previous resolution caches on failure.
 */
export function reloadEffectiveEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const previous = snapshotConfigResolution()
  configCache = new Map()
  statCache = new Map()
  resolvedEnvs = new WeakMap()
  try {
    return effectiveEnv(env)
  } catch (error) {
    restoreConfigResolution(previous)
    throw error
  }
}
