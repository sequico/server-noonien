// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { sha256Hex } from "./canonical.js"
import { readKeyringSecret } from "./keyring.js"
import { LAYOUT_PREFIXES } from "./layout.js"
import { resolvePath } from "./paths.js"
import { readSecretFile } from "./secrets.js"
import { effectiveEnv } from "./settings.js"
import {
  NO_SHARD,
  type ObjectInfo,
  type ObjectRead,
  type ObjectStat,
  ShardChangedError,
  type ShardStat,
  type SyncBackend,
} from "./sync/backend.js"

export interface SealingKey {
  readonly path: string
  readonly key: Buffer
  readonly kid: string
}

const SHARD_MAGIC = '{"noonienSealed":1'
const OBJECT_MAGIC = "NOONIEN-SEALED-OBJECT-1\n"

function decodeKeyMaterial(raw: Buffer, source: string): Buffer {
  let key: Buffer
  const text = raw.toString("utf8").trim()
  if (/^[0-9a-fA-F]{64}$/.test(text)) {
    key = Buffer.from(text, "hex")
  } else if (/^[A-Za-z0-9+/=]{43,}={0,2}$/.test(text)) {
    try {
      const decoded = Buffer.from(text, "base64")
      key = decoded.length === 32 ? decoded : Buffer.from(sha256Hex(decoded), "hex")
    } catch {
      key = Buffer.from(sha256Hex(raw), "hex")
    }
  } else {
    key = raw.length === 32 ? raw : Buffer.from(sha256Hex(raw), "hex")
  }
  if (key.length !== 32) {
    throw new Error(`sealing key at ${source} must decode to 32 bytes`)
  }
  return key
}

/**
 * Load a 32-byte key from a file (base64, hex or raw bytes), or `keyring:<name>`
 * from the OS keyring (with `keyring.<name>` or the v1 `NOONIEN_KEYRING_<name>`
 * migration input overriding it), and its `kid`.
 */
export function loadSealingKey(path: string, source: NodeJS.ProcessEnv = process.env): SealingKey {
  const env = effectiveEnv(source)
  const keyring = path.startsWith("keyring:") ? path.slice("keyring:".length) : undefined
  const resolved = keyring === undefined ? resolvePath(path, env) : path
  const raw =
    keyring === undefined
      ? readSecretFile(resolved, env, { label: "sealing key", fileMode: "any" })
      : Buffer.from(readKeyringSecret(keyring, env), "utf8")
  const key = decodeKeyMaterial(raw, resolved)
  return { path: resolved, key, kid: sha256Hex(key).slice(0, 16) }
}

/** AAD binding one sealed value to the key and its position (object key or shard name). */
function sealAad(key: SealingKey, context: string, version: 1 | 2): Buffer {
  return Buffer.from(version === 2 ? `${key.kid}\u0000${context}` : key.kid, "utf8")
}

/** Seal a plain object body with the same format as the object layer. */
export function sealText(key: SealingKey, text: string, context = ""): string {
  return sealBytes(key, Buffer.from(text, "utf8"), context).toString("utf8")
}

/** Open a sealed object body, refusing unsealed or wrongly positioned data. */
export function openText(key: SealingKey, raw: string, context = ""): string {
  return openBytes(key, Buffer.from(raw, "utf8"), context).toString("utf8")
}

interface SealedPayload {
  readonly iv: Buffer
  readonly tag: Buffer
  readonly data: Buffer
}

function encryptBytes(key: SealingKey, bytes: Uint8Array, context: string): SealedPayload {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key.key, iv)
  cipher.setAAD(sealAad(key, context, 2))
  const data = Buffer.concat([cipher.update(bytes), cipher.final()])
  return { iv, tag: cipher.getAuthTag(), data }
}

function decryptBytes(
  key: SealingKey,
  iv: Buffer,
  tag: Buffer,
  data: Buffer,
  context: string,
  version: 1 | 2,
): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key.key, iv)
  decipher.setAAD(sealAad(key, context, version))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(data), decipher.final()])
}

function sealBytes(key: SealingKey, bytes: Uint8Array, context: string): Buffer {
  const sealed = encryptBytes(key, bytes, context)
  return Buffer.concat([
    Buffer.from(`${OBJECT_MAGIC}${key.kid}\nv2\n`, "utf8"),
    Buffer.from(`${sealed.iv.toString("base64")}\n${sealed.tag.toString("base64")}\n`, "utf8"),
    Buffer.from(sealed.data.toString("base64"), "utf8"),
  ])
}

function openBytes(key: SealingKey, raw: Buffer, context: string, allowUnsealed = false): Buffer {
  const text = raw.toString("utf8")
  if (!text.startsWith(OBJECT_MAGIC)) {
    if (allowUnsealed) {
      return raw
    }
    throw new Error("refusing unsealed object data while a sealing key is configured")
  }
  const lines = text.split("\n")
  // magic, kid, [v2], iv, tag, ciphertext
  const kid = lines[1] ?? ""
  if (kid !== key.kid) {
    throw new Error(
      `sealed object uses key id ${JSON.stringify(kid)} but the configured key is ${JSON.stringify(key.kid)}; wrong key`,
    )
  }
  const version: 1 | 2 = lines[2] === "v2" ? 2 : 1
  const offset = version === 2 ? 3 : 2
  const iv = Buffer.from(lines[offset] ?? "", "base64")
  const tag = Buffer.from(lines[offset + 1] ?? "", "base64")
  const data = Buffer.from(lines.slice(offset + 2).join(""), "base64")
  try {
    return decryptBytes(key, iv, tag, data, context, version)
  } catch {
    throw new Error(`sealed object cannot be decrypted with key ${JSON.stringify(key.kid)}`)
  }
}

function sealLine(key: SealingKey, line: string, context: string): string {
  const sealed = encryptBytes(key, Buffer.from(line, "utf8"), context)
  return JSON.stringify({
    iv: sealed.iv.toString("base64"),
    tag: sealed.tag.toString("base64"),
    data: sealed.data.toString("base64"),
  })
}

function openLine(key: SealingKey, line: string, context: string, version: 1 | 2): string {
  const parsed = JSON.parse(line) as { iv?: string; tag?: string; data?: string }
  if (
    typeof parsed.iv !== "string" ||
    typeof parsed.tag !== "string" ||
    typeof parsed.data !== "string"
  ) {
    throw new Error("malformed sealed shard record")
  }
  try {
    return decryptBytes(
      key,
      Buffer.from(parsed.iv, "base64"),
      Buffer.from(parsed.tag, "base64"),
      Buffer.from(parsed.data, "base64"),
      context,
      version,
    ).toString("utf8")
  } catch {
    throw new Error(`sealed shard record cannot be decrypted with key ${JSON.stringify(key.kid)}`)
  }
}

/** Seal plain shard JSONL text into the header-plus-sealed-records format. */
export function sealShardText(key: SealingKey, plain: string, context = ""): string {
  const lines = plain.split("\n").filter((line) => line.trim() !== "")
  const header = `${SHARD_MAGIC},"kid":${JSON.stringify(key.kid)},"v":2}`
  if (lines.length === 0) {
    return `${header}\n`
  }
  return `${header}\n${lines.map((line) => sealLine(key, line, context)).join("\n")}\n`
}

/** Open a sealed shard, refusing unsealed or wrongly positioned data. */
export function openShardText(
  key: SealingKey,
  raw: string,
  context = "",
  allowUnsealed = false,
): string {
  if (!raw.startsWith(SHARD_MAGIC)) {
    if (allowUnsealed) {
      return raw
    }
    throw new Error("refusing unsealed shard data while a sealing key is configured")
  }
  const lines = raw.split("\n")
  const header = JSON.parse(lines[0] ?? "{}") as { kid?: string; v?: unknown }
  if (header.kid !== key.kid) {
    throw new Error(
      `sealed shard uses key id ${JSON.stringify(header.kid)} but the configured key is ${JSON.stringify(key.kid)}; wrong key`,
    )
  }
  const version: 1 | 2 = header.v === 2 ? 2 : 1
  const plainLines: string[] = []
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === undefined || line.trim() === "") {
      continue
    }
    plainLines.push(openLine(key, line, context, version))
  }
  return plainLines.length === 0 ? "" : `${plainLines.join("\n")}\n`
}

function sealedShardKid(raw: string): string | undefined {
  if (!raw.startsWith(SHARD_MAGIC)) {
    return undefined
  }
  try {
    const header = JSON.parse(raw.split("\n")[0] ?? "{}") as { kid?: unknown }
    return typeof header.kid === "string" ? header.kid : undefined
  } catch {
    return undefined
  }
}

function sealedObjectKid(raw: Buffer): string | undefined {
  const text = raw.toString("utf8")
  if (!text.startsWith(OBJECT_MAGIC)) {
    return undefined
  }
  const lines = text.split("\n")
  return lines[1] === undefined || lines[1] === "" ? undefined : lines[1]
}

/**
 * Re-seal one sealed-object text body (an object or the daemon knowledge file) under
 * the next key. Unsealed legacy text is sealed too; a body sealed under a third key
 * is refused instead of overwritten.
 */
export function resealObjectText(
  oldKey: SealingKey,
  nextKey: SealingKey,
  raw: string,
  context = "",
): { readonly text: string; readonly changed: boolean } {
  const kid = sealedObjectKid(Buffer.from(raw, "utf8"))
  if (kid === nextKey.kid) {
    return { text: raw, changed: false }
  }
  if (kid === undefined) {
    return { text: sealText(nextKey, raw, context), changed: true }
  }
  if (kid !== oldKey.kid) {
    throw new Error(
      `sealed object uses key id ${JSON.stringify(kid)} but the configured key is ${JSON.stringify(oldKey.kid)}; wrong key`,
    )
  }
  return { text: sealText(nextKey, openText(oldKey, raw, context), context), changed: true }
}

async function resealShard(
  raw: SyncBackend,
  oldKey: SealingKey,
  nextKey: SealingKey,
  shard: string,
  context: string,
): Promise<boolean> {
  const rawText = await raw.read(shard)
  if (rawText === undefined) {
    return false
  }
  const kid = sealedShardKid(rawText)
  if (kid === nextKey.kid) {
    return false
  }
  let plain: string
  if (kid === undefined) {
    plain = rawText
  } else if (kid === oldKey.kid) {
    plain = openShardText(oldKey, rawText, context)
  } else {
    throw new Error(
      `sealed shard uses key id ${JSON.stringify(kid)} but the configured key is ${JSON.stringify(oldKey.kid)}; wrong key`,
    )
  }
  await raw.replace(shard, sealShardText(nextKey, plain, context), rawText)
  return true
}

async function resealObject(
  raw: SyncBackend,
  oldKey: SealingKey,
  nextKey: SealingKey,
  key: string,
  context: string,
): Promise<boolean> {
  const object = await raw.getObject(key)
  if (object === undefined) {
    return false
  }
  const rawBytes = Buffer.from(object.bytes)
  const kid = sealedObjectKid(rawBytes)
  if (kid === nextKey.kid) {
    return false
  }
  let plain: Buffer
  if (kid === undefined) {
    plain = rawBytes
  } else if (kid === oldKey.kid) {
    plain = openBytes(oldKey, rawBytes, context)
  } else {
    throw new Error(
      `sealed object uses key id ${JSON.stringify(kid)} but the configured key is ${JSON.stringify(oldKey.kid)}; wrong key`,
    )
  }
  const sealed = sealBytes(nextKey, plain, context)
  await raw.putObject(key, new Uint8Array(sealed), object.token)
  return true
}

async function sealableObjects(raw: SyncBackend): Promise<Map<string, ObjectInfo>> {
  const candidates = new Map<string, ObjectInfo>()
  for (const prefix of LAYOUT_PREFIXES) {
    for (const info of await raw.listObjects(`${prefix}/`)) {
      if (!info.key.endsWith(".jsonl")) {
        candidates.set(info.key, info)
      }
    }
  }
  const keep = await raw.statObject(".keep")
  if (keep !== undefined) {
    candidates.set(".keep", { ...keep, key: ".keep" })
  }
  return candidates
}

/** A SyncBackend wrapper that seals shards and object bytes at rest (F13). */
export class SealedBackend implements SyncBackend {
  readonly kind: SyncBackend["kind"]
  private readonly raw: SyncBackend
  private readonly key: SealingKey
  private readonly allowUnsealed: boolean
  private readonly scope: string

  constructor(
    raw: SyncBackend,
    key: SealingKey,
    options: { readonly allowUnsealed?: boolean; readonly scope?: string } = {},
  ) {
    this.raw = raw
    this.kind = raw.kind
    this.key = key
    this.allowUnsealed = options.allowUnsealed === true
    this.scope = options.scope ?? "default"
  }

  /** Bind every sealed record to its scope as well as its local key/name. */
  private context(name: string): string {
    return this.scope === "default" ? name : `scopes/${this.scope}/${name}`
  }

  scoped(scope: string): SyncBackend {
    return new SealedBackend(this.raw.scoped(scope), this.key, {
      allowUnsealed: this.allowUnsealed,
      scope,
    })
  }

  async list(): Promise<string[]> {
    return this.raw.list()
  }

  async read(name: string): Promise<string | undefined> {
    const text = await this.raw.read(name)
    if (text === undefined) {
      return undefined
    }
    return openShardText(this.key, text, this.context(name), this.allowUnsealed)
  }

  async stat(name: string): Promise<ShardStat | undefined> {
    return this.raw.stat(name)
  }

  async append(name: string, text: string, expected?: string): Promise<ShardStat | undefined> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const existingRaw = await this.raw.read(name)
      const stat = await this.raw.stat(name)
      const currentToken = stat?.token ?? NO_SHARD
      if (expected !== undefined && expected !== currentToken) {
        throw new ShardChangedError(name)
      }
      const context = this.context(name)
      const existingPlain =
        existingRaw === undefined
          ? ""
          : openShardText(this.key, existingRaw, context, this.allowUnsealed)
      const sealed = sealShardText(this.key, `${existingPlain}${text}`, context)
      try {
        await this.raw.replace(name, sealed, existingRaw)
        // A sealed append rewrites the whole encrypted object; callers use the
        // full-read fallback rather than a cached delta for it.
        return undefined
      } catch (error) {
        if (!(error instanceof ShardChangedError)) {
          throw error
        }
      }
    }
    throw new ShardChangedError(name)
  }

  async replace(name: string, text: string, expected: string | undefined): Promise<void> {
    const existingRaw = await this.raw.read(name)
    const context = this.context(name)
    const currentPlain =
      existingRaw === undefined
        ? undefined
        : openShardText(this.key, existingRaw, context, this.allowUnsealed)
    if (currentPlain !== expected) {
      throw new ShardChangedError(name)
    }
    const sealed = sealShardText(this.key, text, context)
    await this.raw.replace(name, sealed, existingRaw)
  }

  async getObject(key: string): Promise<ObjectRead | undefined> {
    const object = await this.raw.getObject(key)
    if (object === undefined) {
      return undefined
    }
    const plain = openBytes(
      this.key,
      Buffer.from(object.bytes),
      this.context(key),
      this.allowUnsealed,
    )
    return {
      ...object,
      bytes: new Uint8Array(plain),
      size: plain.byteLength,
    }
  }

  async statObject(key: string): Promise<ObjectStat | undefined> {
    return this.raw.statObject(key)
  }

  async putObject(
    key: string,
    bytes: Uint8Array | string,
    expected: string | undefined,
  ): Promise<void> {
    const plain = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : Buffer.from(bytes)
    const sealed = sealBytes(this.key, plain, this.context(key))
    await this.raw.putObject(key, new Uint8Array(sealed), expected)
  }

  async deleteObject(key: string, expected: string | undefined): Promise<void> {
    return this.raw.deleteObject(key, expected)
  }

  async listObjects(prefix: string): Promise<ObjectInfo[]> {
    return this.raw.listObjects(prefix)
  }

  /** Re-seal every shard and object under this backend's scope with a new key. */
  async reseal(next: SealingKey): Promise<{ readonly shards: number; readonly objects: number }> {
    let shards = 0
    for (const shard of await this.raw.list()) {
      const context = this.context(shard)
      if (await resealShard(this.raw, this.key, next, shard, context)) {
        shards += 1
      }
    }
    let objects = 0
    const candidates = await sealableObjects(this.raw)
    for (const info of candidates.values()) {
      const context = this.context(info.key)
      if (await resealObject(this.raw, this.key, next, info.key, context)) {
        objects += 1
      }
    }
    return { shards, objects }
  }

  /** The unwrapped backend (used by daemon replication which transfers plain operations). */
  unwrapped(): SyncBackend {
    return this.raw
  }

  keyId(): string {
    return this.key.kid
  }
}
