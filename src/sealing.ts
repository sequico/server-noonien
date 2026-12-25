// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { sha256Hex } from "./canonical.js"
import { readKeyringSecret } from "./keyring.js"
import { resolvePath } from "./paths.js"
import { readSecretFile } from "./secrets.js"
import { effectiveEnv } from "./settings.js"
import {
  NO_SHARD,
  ObjectChangedError,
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
      key = decoded.length === 32 ? decoded : createHash("sha256").update(decoded).digest()
    } catch {
      key = createHash("sha256").update(raw).digest()
    }
  } else {
    key = raw.length === 32 ? raw : createHash("sha256").update(raw).digest()
  }
  if (key.length !== 32) {
    throw new Error(`sealing key at ${source} must decode to 32 bytes`)
  }
  return key
}

/**
 * Load a 32-byte key from a file (base64, hex or raw bytes), or `keyring:<name>`
 * from the OS keyring (with `NOONIEN_KEYRING_<name>` overriding it), and its `kid`.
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

/** Seal a plain object body with the same format as the object layer. */
export function sealText(key: SealingKey, text: string): string {
  return sealBytes(key, Buffer.from(text, "utf8")).toString("utf8")
}

/** Open a sealed object body, passing unsealed legacy text through unchanged. */
export function openText(key: SealingKey, raw: string): string {
  return openBytes(key, Buffer.from(raw, "utf8")).toString("utf8")
}

function sealBytes(key: SealingKey, bytes: Uint8Array): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key.key, iv)
  cipher.setAAD(Buffer.from(key.kid, "utf8"))
  const data = Buffer.concat([cipher.update(bytes), cipher.final()])
  const tag = cipher.getAuthTag()
  return Buffer.concat([
    Buffer.from(`${OBJECT_MAGIC}${key.kid}\n`, "utf8"),
    Buffer.from(`${iv.toString("base64")}\n${tag.toString("base64")}\n`, "utf8"),
    Buffer.from(data.toString("base64"), "utf8"),
  ])
}

function openBytes(key: SealingKey, raw: Buffer): Buffer {
  const text = raw.toString("utf8")
  if (!text.startsWith(OBJECT_MAGIC)) {
    return raw
  }
  const lines = text.split("\n")
  // magic, kid, iv, tag, ciphertext
  const kid = lines[1] ?? ""
  if (kid !== key.kid) {
    throw new Error(
      `sealed object uses key id ${JSON.stringify(kid)} but the configured key is ${JSON.stringify(key.kid)}; wrong key`,
    )
  }
  const iv = Buffer.from(lines[2] ?? "", "base64")
  const tag = Buffer.from(lines[3] ?? "", "base64")
  const data = Buffer.from(lines.slice(4).join(""), "base64")
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.key, iv)
    decipher.setAAD(Buffer.from(key.kid, "utf8"))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(data), decipher.final()])
  } catch {
    throw new Error(`sealed object cannot be decrypted with key ${JSON.stringify(key.kid)}`)
  }
}

function sealLine(key: SealingKey, line: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key.key, iv)
  cipher.setAAD(Buffer.from(key.kid, "utf8"))
  const data = Buffer.concat([cipher.update(Buffer.from(line, "utf8")), cipher.final()])
  const tag = cipher.getAuthTag()
  return JSON.stringify({
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: data.toString("base64"),
  })
}

function openLine(key: SealingKey, line: string): string {
  const parsed = JSON.parse(line) as { iv?: string; tag?: string; data?: string }
  if (
    typeof parsed.iv !== "string" ||
    typeof parsed.tag !== "string" ||
    typeof parsed.data !== "string"
  ) {
    throw new Error("malformed sealed shard record")
  }
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.key, Buffer.from(parsed.iv, "base64"))
    decipher.setAAD(Buffer.from(key.kid, "utf8"))
    decipher.setAuthTag(Buffer.from(parsed.tag, "base64"))
    return Buffer.concat([
      decipher.update(Buffer.from(parsed.data, "base64")),
      decipher.final(),
    ]).toString("utf8")
  } catch {
    throw new Error(`sealed shard record cannot be decrypted with key ${JSON.stringify(key.kid)}`)
  }
}

/** Seal plain shard JSONL text into the header-plus-sealed-records format. */
export function sealShardText(key: SealingKey, plain: string): string {
  const lines = plain.split("\n").filter((line) => line.trim() !== "")
  if (lines.length === 0) {
    return `${SHARD_MAGIC},"kid":${JSON.stringify(key.kid)}}\n`
  }
  return `${SHARD_MAGIC},"kid":${JSON.stringify(key.kid)}}\n${lines
    .map((line) => sealLine(key, line))
    .join("\n")}\n`
}

/** Open a shard; unsealed text passes through unchanged for a legacy/mixed area. */
export function openShardText(key: SealingKey, raw: string): string {
  if (!raw.startsWith(SHARD_MAGIC)) {
    // Accepting unsealed legacy lines lets a store be sealed on first write while
    // operators run `reseal`; a sealed record with another kid still fails loudly.
    return raw
  }
  const lines = raw.split("\n")
  const header = JSON.parse(lines[0] ?? "{}") as { kid?: string }
  if (header.kid !== key.kid) {
    throw new Error(
      `sealed shard uses key id ${JSON.stringify(header.kid)} but the configured key is ${JSON.stringify(key.kid)}; wrong key`,
    )
  }
  const plainLines: string[] = []
  for (let index = 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line === undefined || line.trim() === "") {
      continue
    }
    plainLines.push(openLine(key, line))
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
): { readonly text: string; readonly changed: boolean } {
  const kid = sealedObjectKid(Buffer.from(raw, "utf8"))
  if (kid === nextKey.kid) {
    return { text: raw, changed: false }
  }
  if (kid === undefined) {
    return { text: sealText(nextKey, raw), changed: true }
  }
  if (kid !== oldKey.kid) {
    throw new Error(
      `sealed object uses key id ${JSON.stringify(kid)} but the configured key is ${JSON.stringify(oldKey.kid)}; wrong key`,
    )
  }
  return { text: sealText(nextKey, openText(oldKey, raw)), changed: true }
}

/** A SyncBackend wrapper that seals shards and object bytes at rest (F13). */
export class SealedBackend implements SyncBackend {
  readonly kind: SyncBackend["kind"]
  private readonly raw: SyncBackend
  private readonly key: SealingKey

  constructor(raw: SyncBackend, key: SealingKey) {
    this.raw = raw
    this.kind = raw.kind
    this.key = key
  }

  scoped(scope: string): SyncBackend {
    return new SealedBackend(this.raw.scoped(scope), this.key)
  }

  async list(): Promise<string[]> {
    return this.raw.list()
  }

  async read(name: string): Promise<string | undefined> {
    const text = await this.raw.read(name)
    if (text === undefined) {
      return undefined
    }
    return openShardText(this.key, text)
  }

  async stat(name: string): Promise<ShardStat | undefined> {
    return this.raw.stat(name)
  }

  async append(name: string, text: string, expected?: string): Promise<void> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const existingRaw = await this.raw.read(name)
      const stat = await this.raw.stat(name)
      const currentToken = stat?.token ?? NO_SHARD
      if (expected !== undefined && expected !== currentToken) {
        throw new ShardChangedError(name)
      }
      const existingPlain = existingRaw === undefined ? "" : openShardText(this.key, existingRaw)
      const sealed = sealShardText(this.key, `${existingPlain}${text}`)
      try {
        await this.raw.replace(name, sealed, existingRaw)
        return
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
    const currentPlain =
      existingRaw === undefined ? undefined : openShardText(this.key, existingRaw)
    if (currentPlain !== expected) {
      throw new ShardChangedError(name)
    }
    const sealed = sealShardText(this.key, text)
    await this.raw.replace(name, sealed, existingRaw)
  }

  async getObject(key: string): Promise<ObjectRead | undefined> {
    const object = await this.raw.getObject(key)
    if (object === undefined) {
      return undefined
    }
    const plain = openBytes(this.key, Buffer.from(object.bytes))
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
    const sealed = sealBytes(this.key, plain)
    try {
      await this.raw.putObject(key, new Uint8Array(sealed), expected)
    } catch (error) {
      if (error instanceof ObjectChangedError) {
        throw error
      }
      throw error
    }
  }

  async deleteObject(key: string, expected: string | undefined): Promise<void> {
    return this.raw.deleteObject(key, expected)
  }

  async listObjects(prefix: string): Promise<ObjectInfo[]> {
    return this.raw.listObjects(prefix)
  }

  /** Re-seal every shard and object under this backend's scope with a new key. */
  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: reseal walks shards and objects through both key generations
  async reseal(next: SealingKey): Promise<{ readonly shards: number; readonly objects: number }> {
    let shards = 0
    let objects = 0
    for (const shard of await this.raw.list()) {
      const rawText = await this.raw.read(shard)
      if (rawText === undefined) {
        continue
      }
      const kid = sealedShardKid(rawText)
      if (kid === next.kid) {
        continue
      }
      let plain: string
      if (kid === undefined) {
        plain = rawText
      } else if (kid === this.key.kid) {
        plain = openShardText(this.key, rawText)
      } else {
        throw new Error(
          `sealed shard uses key id ${JSON.stringify(kid)} but the configured key is ${JSON.stringify(this.key.kid)}; wrong key`,
        )
      }
      await this.raw.replace(shard, sealShardText(next, plain), rawText)
      shards += 1
    }
    const seen = new Set<string>()
    for (const prefix of ["state/", "config/", "blobs/", "quarantine/"]) {
      for (const info of await this.raw.listObjects(prefix)) {
        if (seen.has(info.key) || info.key.endsWith(".jsonl")) {
          continue
        }
        seen.add(info.key)
        const object = await this.raw.getObject(info.key)
        if (object === undefined) {
          continue
        }
        const rawBytes = Buffer.from(object.bytes)
        const kid = sealedObjectKid(rawBytes)
        if (kid === next.kid) {
          continue
        }
        let plain: Buffer
        if (kid === undefined) {
          plain = rawBytes
        } else if (kid === this.key.kid) {
          plain = openBytes(this.key, rawBytes)
        } else {
          throw new Error(
            `sealed object uses key id ${JSON.stringify(kid)} but the configured key is ${JSON.stringify(this.key.kid)}; wrong key`,
          )
        }
        const sealed = sealBytes(next, plain)
        await this.raw.putObject(info.key, new Uint8Array(sealed), object.token)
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
