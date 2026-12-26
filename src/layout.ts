// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { sha256Hex } from "./canonical.js"
import { describe } from "./diagnostics.js"
import type { SyncBackend } from "./sync/backend.js"
import { assertObjectKey, isSafeNodeId, SHARD_EXTENSION } from "./sync/backend.js"

/** The scope used when NOONIEN_SCOPE is unset and the only scope a v1 peer sees. */
export const DEFAULT_SCOPE = "default"

/** One-off shard suffixes owned by a node alongside its base shard. */
export const IMPORT_SHARD_SUFFIX = "-import"
export const RESTORE_SHARD_SUFFIX = "-restore"
export const DAEMON_SHARD_SUFFIX = "-daemon"

/** Parse and validate NOONIEN_SCOPE: safe and bounded like a node id. */
export function parseScopeName(value: string | undefined): string {
  const trimmed = value?.trim()
  if (trimmed === undefined || trimmed === "") {
    return DEFAULT_SCOPE
  }
  if (!isSafeNodeId(trimmed)) {
    throw new Error(
      `NOONIEN_SCOPE must be a safe scope name (letters, digits, dot, underscore, hyphen; ` +
        `at most 128 characters), got ${JSON.stringify(value)}`,
    )
  }
  return trimmed
}

/** All node ids whose shards belong to `nodeId` (base plus the F5 own suffixes). */
export function ownShardNodes(nodeId: string): readonly string[] {
  return [
    nodeId,
    `${nodeId}${IMPORT_SHARD_SUFFIX}`,
    `${nodeId}${RESTORE_SHARD_SUFFIX}`,
    `${nodeId}${DAEMON_SHARD_SUFFIX}`,
  ]
}

/** True when a shard stem belongs to this node's own author set. */
export function isOwnShardNode(nodeId: string, shardNode: string): boolean {
  return ownShardNodes(nodeId).includes(shardNode)
}

/** True when a shard file name belongs to this node's own author set. */
export function isOwnShardFile(nodeId: string, file: string): boolean {
  if (!file.endsWith(SHARD_EXTENSION)) {
    return false
  }
  return isOwnShardNode(nodeId, file.slice(0, -SHARD_EXTENSION.length))
}

/** The scope-relative object key of a node-local state file. */
export function stateKey(nodeId: string, file: string): string {
  return `state/${nodeId}/${file}`
}

/** The prefix of node-local state objects under `state/`. */
export function statePrefix(nodeId?: string): string {
  return nodeId === undefined ? "state/" : `state/${nodeId}/`
}

/** The scope-relative object key of an operator configuration file. */
export function configKey(file: string): string {
  return `config/${file}`
}

/** The scope-relative key of a quarantine file. */
export function quarantineKey(shard: string, timestamp: string): string {
  return `quarantine/${shard}.${timestamp}.corrupt`
}

/** The scope-relative key of one blob object (F32). */
export function blobKey(hash: string): string {
  return `blobs/${hash}`
}

/** The scope-relative key of one blob's MIME/name sidecar (F32). */
export function blobMetaKey(hash: string): string {
  return `blobs/meta/${hash}.json`
}

/** The four allowlisted object-key namespaces of a scope store. */
export const LAYOUT_PREFIXES = ["state", "config", "blobs", "quarantine"] as const
export type LayoutPrefix = (typeof LAYOUT_PREFIXES)[number]

/** One store-relative key identified by the shared layout validator. */
export interface LayoutKey {
  readonly key: string
  readonly prefix: LayoutPrefix
  readonly rest: string
}

/**
 * The one layout/object-key validator for `state/`, `config/`, `blobs/` and
 * `quarantine/`: safe segments from the backend contract plus the namespace shape
 * rules every consumer (upgrade, backup, doctor, backend checks) shares.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: one validator checks each store namespace shape
export function assertLayoutKey(key: string): LayoutKey {
  assertObjectKey(key)
  const segments = key.split("/")
  const prefix = segments[0]
  if (prefix === undefined || !(LAYOUT_PREFIXES as readonly string[]).includes(prefix)) {
    throw new Error(`object key is outside the store layout: ${JSON.stringify(key)}`)
  }
  if (prefix === "state") {
    if (segments.length < 3 || !isSafeNodeId(segments[1] ?? "")) {
      throw new Error(`malformed state layout: ${JSON.stringify(key)}`)
    }
  } else if (prefix === "config") {
    if (segments.length < 2 || segments[1] === undefined || segments[1] === "") {
      throw new Error(`malformed config layout: ${JSON.stringify(key)}`)
    }
  } else if (prefix === "blobs") {
    if (segments.length < 2 || segments[1] === undefined || segments[1] === "") {
      throw new Error(`malformed blob layout: ${JSON.stringify(key)}`)
    }
  } else if (segments.length < 2 || segments[1] === undefined || segments[1] === "") {
    throw new Error(`malformed quarantine layout: ${JSON.stringify(key)}`)
  }
  return { key, prefix: prefix as LayoutPrefix, rest: segments.slice(1).join("/") }
}

/** Read one validated scope configuration object with its bytes and content hash. */
export async function readConfigObject<T = unknown>(
  backend: SyncBackend | undefined,
  key: string,
  label = key,
): Promise<
  | {
      readonly value: T
      readonly bytes: Uint8Array
      readonly hash: string
    }
  | undefined
> {
  if (backend === undefined) {
    return undefined
  }
  const object = await backend.getObject(key)
  if (object === undefined) {
    return undefined
  }
  let value: T
  try {
    value = JSON.parse(Buffer.from(object.bytes).toString("utf8")) as T
  } catch (error) {
    throw new Error(`malformed ${label}: ${describe(error)}`)
  }
  return {
    value,
    bytes: object.bytes,
    hash: sha256Hex(object.bytes),
  }
}

/** Read a JSON object from the backend's object layer, or undefined when absent. */
export async function readJsonObject<T>(
  backend: SyncBackend,
  key: string,
): Promise<{ readonly value: T; readonly token: string; readonly modifiedAt: number } | undefined> {
  const object = await backend.getObject(key)
  if (object === undefined) {
    return undefined
  }
  return {
    value: JSON.parse(Buffer.from(object.bytes).toString("utf8")) as T,
    token: object.token,
    modifiedAt: object.modifiedAt,
  }
}

/**
 * Write an object's bytes conditionally: create-if-absent when absent, replace
 * the token read in this attempt when present. Retries a few lost races.
 */
export async function writeObjectBytes(
  backend: SyncBackend,
  key: string,
  bytes: Uint8Array | string,
): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await backend.statObject(key)
    try {
      await backend.putObject(key, bytes, current?.token)
      return
    } catch (error) {
      if ((error as { name?: string }).name !== "ObjectChangedError" || attempt === 3) {
        throw error
      }
    }
  }
}

/**
 * Write a JSON object conditionally: create-if-absent when absent, replace the
 * token read in this attempt when present. Retries a few lost races.
 */
export async function writeJsonObject(
  backend: SyncBackend,
  key: string,
  value: unknown,
): Promise<void> {
  await writeObjectBytes(backend, key, `${JSON.stringify(value, null, 2)}\n`)
}
