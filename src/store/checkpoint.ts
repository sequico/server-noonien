// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { promisify } from "node:util"
import { gunzip as gunzipCallback, gzip as gzipCallback } from "node:zlib"
import { describe } from "../errors.js"
import {
  CHECKPOINT_SCHEMA_VERSION,
  type CheckpointData,
  parseCheckpoint,
} from "../graph/checkpoint.js"
import { stateKey, writeObjectBytes } from "../layout.js"
import type { SyncBackend } from "../sync/backend.js"

const gzipAsync = promisify(gzipCallback)
const gunzipAsync = promisify(gunzipCallback)

/** What doctor reports about the checkpoint's relation to the current shards. */
export interface CheckpointInspection {
  readonly exists: boolean
  readonly matches: boolean
  /** True when the checkpoint is a same-generation older snapshot the load can catch up from. */
  readonly behind?: boolean | undefined
  readonly ageMs: number | undefined
  readonly sizeBytes: number | undefined
  readonly reason: string | undefined
}

/**
 * Decode a checkpoint payload: gzip-compressed JSON (the current format) or a
 * plain JSON checkpoint written before compression. The gzip magic bytes make
 * the two unambiguous, so an older checkpoint is still loaded and replaced on
 * the next save.
 */
export async function decodeCheckpointPayload(bytes: Uint8Array): Promise<CheckpointData> {
  const buffer = Buffer.from(bytes)
  const body =
    buffer.byteLength >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b
      ? await gunzipAsync(buffer)
      : buffer
  return parseCheckpoint(JSON.parse(body.toString("utf8")))
}

type CheckpointShardState = "match" | "behind" | "mismatch"

function shardCheckpointState(
  saved: CheckpointData["shards"][number] | undefined,
  shard: { readonly token: string; readonly size: number; readonly generation: number },
): CheckpointShardState {
  if (saved === undefined) {
    return "mismatch"
  }
  if (saved.generation !== shard.generation || saved.size > shard.size) {
    return "mismatch"
  }
  if (saved.token === shard.token && saved.size === shard.size) {
    return "match"
  }
  return saved.size < shard.size ? "behind" : "mismatch"
}

/** Reads and writes the compressed derived fold checkpoint under `state/<node>/checkpoint.json`. */
export class CheckpointStore {
  readonly key: string
  private readonly backend: SyncBackend

  constructor(backend: SyncBackend, nodeId: string) {
    this.backend = backend
    this.key = stateKey(nodeId, "checkpoint.json")
  }

  /** Inspect the checkpoint against the current shard snapshots, read-only. */
  async inspect(
    shards: readonly {
      readonly name: string
      readonly token: string
      readonly size: number
      readonly generation: number
    }[],
  ): Promise<CheckpointInspection> {
    const object = await this.backend.getObject(this.key)
    if (object === undefined) {
      return {
        exists: false,
        matches: false,
        behind: false,
        ageMs: undefined,
        sizeBytes: undefined,
        reason: "no checkpoint",
      }
    }
    const ageMs = Math.max(0, Date.now() - object.modifiedAt)
    const sizeBytes = object.bytes.byteLength
    let data: CheckpointData
    try {
      data = await decodeCheckpointPayload(object.bytes)
    } catch (error) {
      return {
        exists: true,
        matches: false,
        behind: false,
        ageMs,
        sizeBytes,
        reason: describe(error),
      }
    }
    if (data.schemaVersion !== CHECKPOINT_SCHEMA_VERSION) {
      return {
        exists: true,
        matches: false,
        behind: false,
        ageMs,
        sizeBytes,
        reason: "checkpoint schema version differs",
      }
    }
    if (data.shards.length !== shards.length) {
      return {
        exists: true,
        matches: false,
        behind: false,
        ageMs,
        sizeBytes,
        reason: "shard set differs",
      }
    }
    const recorded = new Map(data.shards.map((shard) => [shard.name, shard]))
    const states = shards.map((shard) => shardCheckpointState(recorded.get(shard.name), shard))
    const mismatch = shards.find((_, index) => states[index] === "mismatch")
    if (mismatch !== undefined) {
      return {
        exists: true,
        matches: false,
        behind: false,
        ageMs,
        sizeBytes,
        reason: `shard ${mismatch.name} differs`,
      }
    }
    if (states.includes("behind")) {
      // Same generation and a smaller snapshot is the expected lazy-checkpoint state:
      // loading replays the shard tail instead of treating it as corruption.
      return {
        exists: true,
        matches: false,
        behind: true,
        ageMs,
        sizeBytes,
        reason: "checkpoint behind shards (tail replay on load)",
      }
    }
    return { exists: true, matches: true, behind: false, ageMs, sizeBytes, reason: undefined }
  }

  /** Load a valid checkpoint, or `undefined` when absent, corrupt or from another schema. */
  async load(): Promise<CheckpointData | undefined> {
    const object = await this.backend.getObject(this.key)
    if (object === undefined) {
      return undefined
    }
    try {
      return await decodeCheckpointPayload(object.bytes)
    } catch {
      return undefined
    }
  }

  /** Replace the fixed-name checkpoint file with compact gzip-compressed JSON. */
  async save(data: CheckpointData): Promise<void> {
    const compressed = await gzipAsync(Buffer.from(JSON.stringify(data), "utf8"))
    await writeObjectBytes(this.backend, this.key, compressed)
  }

  /** The checkpoint's last modification time, for doctor and about. */
  async modifiedAt(): Promise<number | undefined> {
    return (await this.backend.statObject(this.key))?.modifiedAt
  }
}
