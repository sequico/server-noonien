// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { decodeShard } from "../src/graph/codec.js"
import type { Operation } from "../src/graph/operations.js"
import { ShardLog } from "../src/store/log.js"
import type { ShardStat, SyncBackend } from "../src/sync/backend.js"
import { FileBackend } from "../src/sync/file.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { op } from "./support/operations.js"

const directories: string[] = []

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "noonien-fault-"))
  directories.push(directory)
  return directory
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

type BackendFactory = () => SyncBackend

const factories: readonly [string, BackendFactory][] = [
  ["file", () => new FileBackend(tempDirectory())],
  ["memory", () => new MemoryBackend()],
]

/** Wrapper letting a test inject one failure at a chosen backend call. */
class FaultBackend implements SyncBackend {
  readonly kind: SyncBackend["kind"]
  failStatAfterAppend = false
  failReplaceOnce = false
  raceReplaceOnce = false
  concurrentOps: readonly Operation[] = []
  private appended = false
  private readonly raw: SyncBackend

  constructor(raw: SyncBackend) {
    this.raw = raw
    this.kind = raw.kind
  }

  scoped(scope: string): SyncBackend {
    return new FaultBackend(this.raw.scoped(scope))
  }
  list(): Promise<string[]> {
    return this.raw.list()
  }
  read(name: string): Promise<string | undefined> {
    return this.raw.read(name)
  }
  async stat(name: string) {
    if (this.failStatAfterAppend && this.appended) {
      this.failStatAfterAppend = false
      this.appended = false
      throw new Error("injected crash after append")
    }
    return this.raw.stat(name)
  }
  async append(name: string, text: string, expected?: string): Promise<ShardStat | undefined> {
    const stat = await this.raw.append(name, text, expected)
    if (this.failStatAfterAppend) {
      this.appended = true
    }
    return stat
  }
  async replace(name: string, text: string, expected: string | undefined): Promise<void> {
    if (this.failReplaceOnce) {
      this.failReplaceOnce = false
      throw new Error("injected failed rename")
    }
    if (this.raceReplaceOnce) {
      this.raceReplaceOnce = false
      const lines = this.concurrentOps.map((operation) => JSON.stringify(operation)).join("\n")
      await this.raw.append(name, `${lines}\n`)
    }
    await this.raw.replace(name, text, expected)
  }
  getObject(key: string) {
    return this.raw.getObject(key)
  }
  statObject(key: string) {
    return this.raw.statObject(key)
  }
  putObject(key: string, bytes: Uint8Array | string, expected: string | undefined) {
    return this.raw.putObject(key, bytes, expected)
  }
  deleteObject(key: string, expected: string | undefined) {
    return this.raw.deleteObject(key, expected)
  }
  listObjects(prefix: string) {
    return this.raw.listObjects(prefix)
  }
}

function concurrentOperation(seq: number): Operation {
  return op(
    { type: "entity.create", name: `peer-${seq}`, entityType: "person" },
    { node: "peer", seq },
  )
}

describe("F14 fault injection on file and memory backends", () => {
  for (const [label, factory] of factories) {
    it(`${label}: a crash between append and stat loses no operation and reuses no sequence`, async () => {
      const backend = new FaultBackend(factory())
      const log = new ShardLog(backend, "n1")
      backend.failStatAfterAppend = true
      await expect(
        log.append([{ type: "entity.create", name: "Ada", entityType: "person" }]),
      ).rejects.toThrow(/injected crash/)
      const recovered = new ShardLog(backend, "n1")
      const ops = await recovered.read()
      expect(ops).toHaveLength(1)
      expect(ops[0]?.seq).toBe(0)
      await recovered.append([
        { type: "observation.add", entityName: "Ada", content: "role: analyst" },
      ])
      const after = await new ShardLog(backend, "n1").read()
      expect(after.map((operation) => operation.seq)).toEqual([0, 1])
      expect(after.map((operation) => operation.type)).toEqual(["entity.create", "observation.add"])
    })

    it(`${label}: a torn last line is dropped and the next append starts whole`, async () => {
      const backend = factory()
      const log = new ShardLog(backend, "n1")
      await log.append([{ type: "entity.create", name: "Ada", entityType: "person" }])
      await backend.append("n1.jsonl", '{"v":1,"id":"torn')
      const recovered = new ShardLog(backend, "n1")
      expect((await recovered.read()).map((operation) => operation.type)).toEqual(["entity.create"])
      await recovered.append([
        { type: "observation.add", entityName: "Ada", content: "role: analyst" },
      ])
      const text = await backend.read("n1.jsonl")
      expect(text).toBeDefined()
      expect(decodeShard(text as string, "n1.jsonl").corruptedLines).toEqual([])
      const after = await new ShardLog(backend, "n1").read()
      expect(after.map((operation) => operation.seq)).toEqual([0, 1])
    })

    it(`${label}: a failed rewrite leaves the old shard readable and a retry compacts it`, async () => {
      const backend = new FaultBackend(factory())
      const log = new ShardLog(backend, "n1")
      await log.append([
        { type: "entity.create", name: "Ada", entityType: "person" },
        { type: "observation.add", entityName: "Ada", content: "role: analyst" },
      ])
      backend.failReplaceOnce = true
      await expect(log.compact()).rejects.toThrow(/injected failed rename/)
      const beforeRetry = await new ShardLog(backend, "n1").read()
      expect(beforeRetry).toHaveLength(2)
      const result = await new ShardLog(backend, "n1").compact()
      expect(result.before).toBe(2)
      const after = await new ShardLog(backend, "n1").read()
      expect(after.some((operation) => operation.type === "observation.add")).toBe(true)
    })

    it(`${label}: compaction that loses its race retries and keeps the concurrent write`, async () => {
      const backend = new FaultBackend(factory())
      const log = new ShardLog(backend, "n1")
      await log.append([{ type: "entity.create", name: "Ada", entityType: "person" }])
      backend.concurrentOps = [concurrentOperation(0)]
      backend.raceReplaceOnce = true
      await log.compact()
      const ops = await new ShardLog(backend, "n1").read()
      expect(
        ops.some(
          (operation) =>
            operation.type === "entity.create" &&
            operation.node === "peer" &&
            operation.name === "peer-0",
        ),
      ).toBe(true)
      expect(
        ops.some(
          (operation) =>
            operation.type === "entity.create" &&
            operation.node === "n1" &&
            operation.name === "Ada",
        ),
      ).toBe(true)
    })
  }
})
