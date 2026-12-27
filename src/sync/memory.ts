// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { compareStrings } from "../canonical.js"
import {
  assertObjectKey,
  assertObjectPrefix,
  assertShardName,
  isShardName,
  NO_SHARD,
  type ObjectInfo,
  type ObjectRead,
  type ObjectStat,
  objectChanged,
  type ShardStat,
  type SyncBackend,
  shardChanged,
} from "./backend.js"

interface MemoryRoot {
  readonly objects: Map<string, Uint8Array>
  readonly versions: Map<string, number>
  readonly modified: Map<string, number>
}

/**
 * Shards and objects held in process memory. Nothing persists across restarts:
 * use it for tests, for a throwaway session, or as the base of a future remote
 * backend. Every shard name and object key is validated exactly as the file and
 * S3 backends do, so a test cannot rely on a path the real backends would reject.
 */
export class MemoryBackend implements SyncBackend {
  readonly kind = "memory" as const
  private readonly root: MemoryRoot
  private readonly prefix: string

  constructor(root?: MemoryRoot, prefix = "") {
    this.root = root ?? { objects: new Map(), versions: new Map(), modified: new Map() }
    this.prefix = prefix
  }

  scoped(scope: string): SyncBackend {
    if (scope === "default") {
      return this
    }
    return new MemoryBackend(this.root, `${this.prefix}scopes/${scope}/`)
  }

  private key(name: string): string {
    return `${this.prefix}${name}`
  }

  async list(): Promise<string[]> {
    const names: string[] = []
    for (const key of this.root.objects.keys()) {
      if (!key.startsWith(this.prefix)) {
        continue
      }
      const relative = key.slice(this.prefix.length)
      if (!isShardName(relative)) {
        continue
      }
      names.push(relative)
    }
    return names.sort()
  }

  async read(name: string): Promise<string | undefined> {
    assertShardName(name)
    const bytes = this.root.objects.get(this.key(name))
    return bytes === undefined ? undefined : Buffer.from(bytes).toString("utf8")
  }

  async stat(name: string): Promise<ShardStat | undefined> {
    assertShardName(name)
    const key = this.key(name)
    const bytes = this.root.objects.get(key)
    if (bytes === undefined) {
      return undefined
    }
    return {
      token: String(this.root.versions.get(key) ?? 0),
      size: bytes.byteLength,
    }
  }

  async append(name: string, text: string, expected?: string): Promise<ShardStat | undefined> {
    assertShardName(name)
    const key = this.key(name)
    if (expected !== undefined) {
      const current = this.root.objects.get(key)
      const token = current === undefined ? NO_SHARD : String(this.root.versions.get(key) ?? 0)
      if (token !== expected) {
        throw shardChanged(name)
      }
    }
    const previous = this.root.objects.get(key)
    const added = Buffer.from(text, "utf8")
    const next = previous === undefined ? added : Buffer.concat([previous, added])
    this.write(key, next)
    return {
      token: String(this.root.versions.get(key) ?? 0),
      size: next.byteLength,
    }
  }

  async replace(name: string, text: string, expected: string | undefined): Promise<void> {
    assertShardName(name)
    const key = this.key(name)
    const current = this.root.objects.get(key)
    const currentText = current === undefined ? undefined : Buffer.from(current).toString("utf8")
    if (currentText !== expected) {
      throw shardChanged(name)
    }
    this.write(key, Buffer.from(text, "utf8"))
  }

  private write(key: string, bytes: Uint8Array): void {
    this.root.objects.set(key, bytes)
    this.root.versions.set(key, (this.root.versions.get(key) ?? 0) + 1)
    this.root.modified.set(key, Date.now())
  }

  private objectMeta(full: string, bytes: Uint8Array): ObjectStat {
    return {
      token: String(this.root.versions.get(full) ?? 0),
      size: bytes.byteLength,
      modifiedAt: this.root.modified.get(full) ?? 0,
    }
  }

  async getObject(key: string): Promise<ObjectRead | undefined> {
    assertObjectKey(key)
    const full = this.key(key)
    const bytes = this.root.objects.get(full)
    if (bytes === undefined) {
      return undefined
    }
    return { bytes: new Uint8Array(bytes), ...this.objectMeta(full, bytes) }
  }

  async statObject(key: string): Promise<ObjectStat | undefined> {
    assertObjectKey(key)
    const full = this.key(key)
    const bytes = this.root.objects.get(full)
    return bytes === undefined ? undefined : this.objectMeta(full, bytes)
  }

  async putObject(
    key: string,
    bytes: Uint8Array | string,
    expected: string | undefined,
  ): Promise<void> {
    assertObjectKey(key)
    const full = this.key(key)
    const current = this.root.objects.get(full)
    const token = current === undefined ? undefined : String(this.root.versions.get(full) ?? 0)
    if (expected === undefined ? current !== undefined : token !== expected) {
      throw objectChanged(key)
    }
    const encoded = typeof bytes === "string" ? Buffer.from(bytes, "utf8") : bytes
    this.write(full, new Uint8Array(encoded))
  }

  async deleteObject(key: string, expected: string | undefined): Promise<void> {
    assertObjectKey(key)
    const full = this.key(key)
    const current = this.root.objects.get(full)
    if (current === undefined) {
      throw objectChanged(key)
    }
    const token = String(this.root.versions.get(full) ?? 0)
    if (token !== expected) {
      throw objectChanged(key)
    }
    this.root.objects.delete(full)
    // Keep the version counter so a recreated object never reuses a deleted token.
    this.root.versions.set(full, (this.root.versions.get(full) ?? 0) + 1)
    this.root.modified.delete(full)
  }

  async listObjects(prefix: string): Promise<ObjectInfo[]> {
    assertObjectPrefix(prefix)
    const fullPrefix = this.key(prefix)
    const objects: ObjectInfo[] = []
    for (const [full, bytes] of this.root.objects) {
      if (!full.startsWith(fullPrefix)) {
        continue
      }
      const key = full.slice(this.prefix.length)
      objects.push({ key, ...this.objectMeta(full, bytes) })
    }
    objects.sort((left, right) => compareStrings(left.key, right.key))
    return objects
  }
}
