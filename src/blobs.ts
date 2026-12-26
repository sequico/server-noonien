// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { compareStrings, sha256Hex } from "./canonical.js"
import { nonEmptyTrimmed, parseCommaList } from "./env.js"
import type { FoldState } from "./graph/fold.js"
import { blobKey, blobMetaKey, writeJsonObject } from "./layout.js"
import { effectiveEnv } from "./settings.js"
import type { SyncBackend } from "./sync/backend.js"

/** Per-blob size and MIME policy (F19/F32). */
export interface BlobLimits {
  readonly maxBytes: number
  readonly allowedMime?: readonly string[] | undefined
  readonly graceMs: number
}

export const DEFAULT_BLOB_MAX_BYTES = 10 * 1024 * 1024
export const DEFAULT_BLOB_GRACE_MS = 24 * 60 * 60 * 1000

const BLOB_HASH = /^[0-9a-f]{64}$/

export function isBlobHash(hash: string): boolean {
  return BLOB_HASH.test(hash)
}

function collectableBlobHash(key: string, referenced: ReadonlySet<string>): string | undefined {
  const segments = key.split("/")
  if (segments.length !== 2) {
    return undefined
  }
  const hash = segments[1]
  if (hash === undefined || !isBlobHash(hash) || referenced.has(hash)) {
    return undefined
  }
  return hash
}

async function readBlobMeta(
  backend: SyncBackend,
  hash: string,
): Promise<Partial<BlobMeta> | undefined> {
  const metaObject = await backend.getObject(blobMetaKey(hash))
  if (metaObject === undefined) {
    return undefined
  }
  try {
    return JSON.parse(Buffer.from(metaObject.bytes).toString("utf8")) as Partial<BlobMeta>
  } catch {
    return undefined
  }
}

export function blobLimitsFromEnv(source: NodeJS.ProcessEnv = process.env): BlobLimits {
  const env = effectiveEnv(source)
  const rawMax = nonEmptyTrimmed(env["NOONIEN_BLOB_MAX_BYTES"])
  const maxBytes = rawMax === undefined ? DEFAULT_BLOB_MAX_BYTES : Number(rawMax)
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error(`blobs.maxBytes must be a positive byte count, got ${JSON.stringify(rawMax)}`)
  }
  const allowed = nonEmptyTrimmed(env["NOONIEN_BLOB_MIME"])
  let allowedMime: string[] | undefined
  if (allowed !== undefined) {
    allowedMime = parseCommaList(allowed)
    if (allowedMime.length === 0) {
      throw new Error("blobs.mime must name at least one MIME type")
    }
  }
  const rawGrace = nonEmptyTrimmed(env["NOONIEN_BLOB_GRACE"])
  const graceMs = rawGrace === undefined ? DEFAULT_BLOB_GRACE_MS : Number(rawGrace)
  if (!Number.isInteger(graceMs) || graceMs < 0) {
    throw new Error(`blobs.graceMs must be a non-negative millisecond count`)
  }
  return {
    maxBytes,
    ...(allowedMime === undefined ? {} : { allowedMime }),
    graceMs,
  }
}

export interface BlobMeta {
  readonly hash: string
  readonly mime: string
  readonly size: number
  readonly name?: string
}

export interface StoredBlob extends BlobMeta {
  readonly bytes: Uint8Array
}

/** Content-addressed blob store over a scope's object layer (F32). */
export class BlobStore {
  private readonly backend: SyncBackend
  private readonly limits: BlobLimits

  constructor(backend: SyncBackend, limits: BlobLimits = blobLimitsFromEnv()) {
    this.backend = backend
    this.limits = limits
  }

  /** Validate and describe bytes without writing them to the backend. */
  prepare(bytes: Uint8Array, mime: string, name?: string): BlobMeta {
    if (bytes.byteLength > this.limits.maxBytes) {
      throw new Error(
        `blob exceeds the size limit of ${this.limits.maxBytes} bytes (${bytes.byteLength} bytes)`,
      )
    }
    if (mime.trim() === "") {
      throw new Error("blob mime type is required")
    }
    if (this.limits.allowedMime !== undefined && !this.limits.allowedMime.includes(mime)) {
      throw new Error(
        `blob mime type ${JSON.stringify(mime)} is not allowed; allowed: ${this.limits.allowedMime.join(", ")}`,
      )
    }
    return {
      hash: sha256Hex(bytes),
      mime,
      size: bytes.byteLength,
      ...(name === undefined ? {} : { name }),
    }
  }

  /** Store bytes by their SHA-256; the same bytes are stored once. Returns metadata. */
  async put(bytes: Uint8Array, mime: string, name?: string): Promise<BlobMeta> {
    const meta = this.prepare(bytes, mime, name)
    const hash = meta.hash
    const existing = await this.backend.statObject(blobKey(hash))
    if (existing === undefined) {
      await this.backend.putObject(blobKey(hash), bytes, undefined).catch(async (error) => {
        if ((error as { name?: string }).name !== "ObjectChangedError") {
          throw error
        }
        // Another writer stored the same content; verify it is indeed the same bytes.
        const read = await this.get(hash)
        if (read === undefined) {
          throw error
        }
      })
    } else {
      const read = await this.get(hash)
      if (read === undefined) {
        throw new Error(`blob ${hash} disappeared during verification`)
      }
    }
    await writeJsonObject(this.backend, blobMetaKey(hash), meta)
    return meta
  }

  /** Read one blob, verifying its SHA-256 before returning it. */
  async get(hash: string): Promise<StoredBlob | undefined> {
    if (!isBlobHash(hash)) {
      throw new Error(`malformed blob hash ${JSON.stringify(hash)}`)
    }
    const object = await this.backend.getObject(blobKey(hash))
    if (object === undefined) {
      return undefined
    }
    const actual = sha256Hex(object.bytes)
    if (actual !== hash) {
      throw new Error(`blob ${hash} failed its integrity check (content hashes to ${actual})`)
    }
    const meta = await readBlobMeta(this.backend, hash)
    return {
      hash,
      bytes: object.bytes,
      mime: typeof meta?.mime === "string" ? meta.mime : "application/octet-stream",
      size: object.bytes.byteLength,
      ...(typeof meta?.name === "string" ? { name: meta.name } : {}),
    }
  }

  async stat(hash: string): Promise<BlobMeta | undefined> {
    if (!isBlobHash(hash)) {
      return undefined
    }
    const info = await this.backend.statObject(blobKey(hash))
    if (info === undefined) {
      return undefined
    }
    const meta = await readBlobMeta(this.backend, hash)
    return {
      hash,
      mime: typeof meta?.mime === "string" ? meta.mime : "application/octet-stream",
      size: typeof meta?.size === "number" ? meta.size : info.size,
      ...(typeof meta?.name === "string" ? { name: meta.name } : {}),
    }
  }

  async list(): Promise<BlobMeta[]> {
    const objects = await this.backend.listObjects("blobs/")
    const result: BlobMeta[] = []
    for (const object of objects) {
      const segments = object.key.split("/")
      if (segments.length !== 2 || segments[1] === undefined) {
        continue
      }
      const hash = segments[1]
      if (!isBlobHash(hash)) {
        continue
      }
      const meta = await this.stat(hash)
      if (meta !== undefined) {
        result.push(meta)
      }
    }
    return result.sort((left, right) => compareStrings(left.hash, right.hash))
  }

  /**
   * Remove blobs with no reference. When `graceMs` is set only blobs older than the
   * grace window are collected. Returns hashes removed (or that would be removed on dry run).
   */
  async collect(
    referenced: ReadonlySet<string>,
    options: {
      readonly dryRun?: boolean
      readonly now?: number
      readonly graceMs?: number | undefined
    } = {},
  ): Promise<readonly string[]> {
    const now = options.now ?? Date.now()
    const graceMs = options.graceMs ?? this.limits.graceMs
    const removed: string[] = []
    const objects = await this.backend.listObjects("blobs/")
    for (const object of objects) {
      const hash = collectableBlobHash(object.key, referenced)
      if (hash === undefined || now - object.modifiedAt < graceMs) {
        continue
      }
      if (options.dryRun === true) {
        removed.push(hash)
        continue
      }
      try {
        await this.deleteBlobObjects(hash, object.token)
      } catch {
        continue
      }
      removed.push(hash)
    }
    return removed.sort()
  }

  private async deleteBlobObjects(hash: string, token: string): Promise<void> {
    await this.backend.deleteObject(blobKey(hash), token)
    const metaInfo = await this.backend.statObject(blobMetaKey(hash))
    if (metaInfo !== undefined) {
      await this.backend.deleteObject(blobMetaKey(hash), metaInfo.token).catch(() => undefined)
    }
  }

  async delete(hash: string): Promise<boolean> {
    if (!isBlobHash(hash)) {
      throw new Error(`malformed blob hash ${JSON.stringify(hash)}`)
    }
    const info = await this.backend.statObject(blobKey(hash))
    if (info === undefined) {
      return false
    }
    await this.deleteBlobObjects(hash, info.token)
    return true
  }
}

/** Decode a bounded base64 payload for `attach_blob`. */
export function decodeBlobBase64(data: string, maxBytes: number): Uint8Array {
  const normalized = data.replace(/\s+/g, "")
  if (normalized.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new Error("blob data is not valid base64")
  }
  const padding = normalized.endsWith("==") ? 2 : normalized.endsWith("=") ? 1 : 0
  const decodedLength = (normalized.length / 4) * 3 - padding
  if (decodedLength > maxBytes) {
    throw new Error(`blob exceeds the size limit of ${maxBytes} bytes`)
  }
  const bytes = new Uint8Array(Buffer.from(normalized, "base64"))
  if (bytes.length > maxBytes) {
    throw new Error(`blob exceeds the size limit of ${maxBytes} bytes`)
  }
  return bytes
}

/** Collect the blob hashes referenced by visible live attachment metadata. */
export function referencedBlobHashes(state: FoldState): string[] {
  const hashes = new Set<string>()
  for (const byContent of state.metadataView().observations.values()) {
    for (const entry of byContent.values()) {
      for (const attachment of entry.attachments ?? []) {
        hashes.add(attachment.hash)
      }
    }
  }
  return [...hashes].sort()
}
