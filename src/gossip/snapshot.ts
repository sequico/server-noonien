// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { promisify } from "node:util"
import { gzip as gzipCallback } from "node:zlib"
import { sha256Hex } from "../canonical.js"
import type { Operation } from "../graph/operations.js"

const gzipAsync = promisify(gzipCallback)

/** The versioned, content-addressed shard snapshot format. */
export const SNAPSHOT_FORMAT = "noonien-shard-snapshot"
export const SNAPSHOT_FORMAT_VERSION = 1

/** The manifest of one exact shard snapshot at `(generation, maxSeq)`. */
export interface ShardSnapshotManifest {
  readonly format: typeof SNAPSHOT_FORMAT
  readonly version: typeof SNAPSHOT_FORMAT_VERSION
  readonly scope: string
  readonly node: string
  readonly generation: number
  readonly maxSeq: number
  readonly sequenceCount: number
  /** Uncompressed NDJSON byte length. */
  readonly bytes: number
  /** SHA-256 of the uncompressed NDJSON body. */
  readonly sha256: string
  /** Compressed byte length. */
  readonly compressedBytes: number
  /** SHA-256 of the compressed body; also the content address of the artifact. */
  readonly compressedSha256: string
  /** Content address: the compressed body digest. */
  readonly address: string
}

/** One built snapshot artifact: its manifest and both representations. */
export interface ShardSnapshotArtifact {
  readonly manifest: ShardSnapshotManifest
  readonly body: Buffer
  readonly compressed: Buffer
}

/** Input of a snapshot build: the exact sequence at one generation/max sequence. */
export interface ShardSnapshotSource {
  readonly scope: string
  readonly node: string
  readonly generation: number
  readonly maxSeq: number
  readonly ops: readonly Operation[]
}

/** Build the versioned, content-addressed artifact for one shard snapshot. */
export async function buildShardSnapshot(
  source: ShardSnapshotSource,
): Promise<ShardSnapshotArtifact> {
  const body = Buffer.from(
    source.ops.map((operation) => `${JSON.stringify(operation)}\n`).join(""),
    "utf8",
  )
  const compressed = await gzipAsync(body)
  const digest = sha256Hex(body)
  const compressedDigest = sha256Hex(compressed)
  const manifest: ShardSnapshotManifest = {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_FORMAT_VERSION,
    scope: source.scope,
    node: source.node,
    generation: source.generation,
    maxSeq: source.maxSeq,
    sequenceCount: source.ops.length,
    bytes: body.byteLength,
    sha256: digest,
    compressedBytes: compressed.byteLength,
    compressedSha256: compressedDigest,
    address: compressedDigest,
  }
  return { manifest, body, compressed }
}

/** The wire headers carrying the snapshot manifest beside the body. */
export function snapshotHeaders(manifest: ShardSnapshotManifest): Record<string, string> {
  return {
    "x-noonien-node": manifest.node,
    "x-noonien-generation": String(manifest.generation),
    "x-noonien-max-seq": String(manifest.maxSeq),
    "x-noonien-length": String(manifest.bytes),
    "x-noonien-sha256": manifest.sha256,
    "x-noonien-compressed-sha256": manifest.compressedSha256,
    "x-noonien-snapshot-format": manifest.format,
    "x-noonien-snapshot-version": String(manifest.version),
    "x-noonien-snapshot-address": manifest.address,
  }
}

/** Read a single wire header as a string. */
export function headerValue(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  const value = headers[name]
  return Array.isArray(value) ? value[0] : value
}

/**
 * Validate the manifest headers of a snapshot response, or return `undefined` for a
 * peer that predates the versioned manifest (the body checks stay mandatory). A
 * malformed or unknown manifest is refused loudly rather than trusted.
 */
export function snapshotManifestFromHeaders(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  expected: {
    readonly node: string
    readonly scope: string
    readonly generation: number
    readonly maxSeq: number
    readonly opsCount: number
    readonly bytes: number
    readonly sha256: string
    readonly compressedBytes: number
    readonly compressedSha256: string
  },
): ShardSnapshotManifest | undefined {
  const format = headerValue(headers, "x-noonien-snapshot-format")
  if (format === undefined) {
    return undefined
  }
  if (format !== SNAPSHOT_FORMAT) {
    throw new Error(`unknown snapshot format ${JSON.stringify(format)}`)
  }
  const version = Number(headerValue(headers, "x-noonien-snapshot-version"))
  if (version !== SNAPSHOT_FORMAT_VERSION) {
    throw new Error(`unsupported snapshot format version ${JSON.stringify(version)}`)
  }
  const node = headerValue(headers, "x-noonien-node")
  if (node !== expected.node) {
    throw new Error("snapshot node header does not match the requested shard")
  }
  const generation = Number(headerValue(headers, "x-noonien-generation"))
  if (generation !== expected.generation) {
    throw new Error("snapshot generation header does not match its body")
  }
  const maxSeq = Number(headerValue(headers, "x-noonien-max-seq"))
  if (maxSeq !== expected.maxSeq) {
    throw new Error("snapshot max sequence header does not match its body")
  }
  const length = Number(headerValue(headers, "x-noonien-length"))
  if (length !== expected.bytes) {
    throw new Error("snapshot length header does not match its body")
  }
  const sha256 = headerValue(headers, "x-noonien-sha256")
  if (sha256 !== expected.sha256) {
    throw new Error("snapshot checksum header does not match its body")
  }
  const compressedSha256 = headerValue(headers, "x-noonien-compressed-sha256")
  if (compressedSha256 !== expected.compressedSha256) {
    throw new Error("snapshot compressed checksum header does not match its body")
  }
  const address = headerValue(headers, "x-noonien-snapshot-address")
  if (address === undefined || address !== expected.compressedSha256) {
    throw new Error("snapshot content address does not match its compressed body")
  }
  const manifest: ShardSnapshotManifest = {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_FORMAT_VERSION,
    scope: expected.scope,
    node: expected.node,
    generation: expected.generation,
    maxSeq: expected.maxSeq,
    sequenceCount: expected.opsCount,
    bytes: expected.bytes,
    sha256: expected.sha256,
    compressedBytes: expected.compressedBytes,
    compressedSha256: expected.compressedSha256,
    address,
  }
  if (manifest.compressedSha256 !== manifest.address) {
    throw new Error("snapshot address is not its compressed content digest")
  }
  return manifest
}
