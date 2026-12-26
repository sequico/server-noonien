// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { SyncBackend } from "../src/sync/backend.js"
import { checkBackendContract } from "../src/sync/contract.js"
import { FileBackend } from "../src/sync/file.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { S3Backend, type S3Operations, type VersionedObject } from "../src/sync/s3.js"

const directories: string[] = []

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "noonien-contract-"))
  directories.push(directory)
  return directory
}

class FakeS3 implements S3Operations {
  private readonly objects = new Map<string, VersionedObject>()
  private versionCounter = 0
  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort()
  }
  async getVersioned(key: string): Promise<VersionedObject | undefined> {
    return this.objects.get(key)
  }
  async head(
    key: string,
  ): Promise<{ version: string; size: number; modifiedAt: number } | undefined> {
    const object = this.objects.get(key)
    return object === undefined
      ? undefined
      : {
          version: object.version,
          size: Buffer.byteLength(object.content),
          modifiedAt: object.modifiedAt ?? 0,
        }
  }
  async putConditional(
    key: string,
    content: string | Uint8Array,
    version: string | undefined,
  ): Promise<boolean> {
    const current = this.objects.get(key)
    if (version === undefined ? current !== undefined : current?.version !== version) {
      return false
    }
    this.versionCounter += 1
    this.objects.set(key, {
      content,
      version: `v${this.versionCounter}`,
      modifiedAt: Date.now(),
    })
    return true
  }
  async delete(key: string, version?: string): Promise<boolean> {
    const current = this.objects.get(key)
    if (current === undefined || (version !== undefined && current.version !== version)) {
      return false
    }
    this.objects.delete(key)
    return true
  }
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

describe("backend contract", () => {
  it("passes the backend contract on the three built-in backends", async () => {
    const directory = tempDirectory()
    const backends: SyncBackend[] = [
      new MemoryBackend(),
      new FileBackend(directory),
      new S3Backend("noonien/", () => Promise.resolve(new FakeS3())),
    ]
    for (const backend of backends) {
      await expect(checkBackendContract(backend)).resolves.toBeUndefined()
    }
  })

  it("never reuses a deleted memory object token", async () => {
    const backend = new MemoryBackend()
    await backend.putObject("blobs/token", "one", undefined)
    const first = await backend.statObject("blobs/token")
    expect(first).toBeDefined()
    if (first === undefined) {
      return
    }
    await backend.deleteObject("blobs/token", first.token)
    await backend.putObject("blobs/token", "two", undefined)
    await expect(backend.putObject("blobs/token", "stale", first.token)).rejects.toThrow(/changed/)
  })
})
