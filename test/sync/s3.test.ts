// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it, vi } from "vitest"
import { MemoryGraph } from "../../src/graph/graph.js"
import { ShardLog } from "../../src/store/log.js"
import { CONTENTION_BUDGET_MS } from "../../src/sync/backend.js"
import type { S3Operations, VersionedObject } from "../../src/sync/s3.js"
import { S3Backend } from "../../src/sync/s3.js"

class FakeS3 implements S3Operations {
  private readonly objects = new Map<string, VersionedObject>()
  private versionCounter = 0
  /** How many conditional writes to refuse, as a competing writer would. */
  failConditionalTimes = 0
  /** Every attempt made, so a test can see how hard the backend tried. */
  attempts = 0

  list(prefix: string): Promise<string[]> {
    return Promise.resolve([...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort())
  }

  getVersioned(key: string): Promise<VersionedObject | undefined> {
    return Promise.resolve(this.objects.get(key))
  }

  head(key: string): Promise<{ version: string; size: number; modifiedAt: number } | undefined> {
    const object = this.objects.get(key)
    return Promise.resolve(
      object === undefined
        ? undefined
        : {
            version: object.version,
            size: Buffer.byteLength(object.content),
            modifiedAt: object.modifiedAt ?? 0,
          },
    )
  }

  putConditional(
    key: string,
    content: string | Uint8Array,
    version: string | undefined,
  ): Promise<boolean> {
    this.attempts += 1
    if (this.failConditionalTimes > 0) {
      this.failConditionalTimes -= 1
      return Promise.resolve(false)
    }
    const current = this.objects.get(key)
    if (version === undefined ? current !== undefined : current?.version !== version) {
      return Promise.resolve(false)
    }
    this.versionCounter += 1
    this.objects.set(key, {
      content,
      version: `v${this.versionCounter}`,
      modifiedAt: Date.now(),
    })
    return Promise.resolve(true)
  }

  delete(key: string, version?: string): Promise<boolean> {
    const current = this.objects.get(key)
    if (current === undefined || (version !== undefined && current.version !== version)) {
      return Promise.resolve(false)
    }
    this.objects.delete(key)
    return Promise.resolve(true)
  }

  seed(key: string, content: string): void {
    this.versionCounter += 1
    this.objects.set(key, { content, version: `v${this.versionCounter}` })
  }

  keys(): string[] {
    return [...this.objects.keys()]
  }
}

function backend(store: FakeS3): S3Backend {
  return new S3Backend("noonien/", () => Promise.resolve(store))
}

describe("S3Backend", () => {
  it("uses ListObjects metadata for shard stats and object listings without one HEAD per object", async () => {
    const entries = [
      { key: "noonien/n1.jsonl", version: "etag-1", size: 12, modifiedAt: 100 },
      { key: "noonien/n2.jsonl", version: "etag-2", size: 34, modifiedAt: 200 },
      { key: "noonien/state/a.json", version: "etag-3", size: 2, modifiedAt: 300 },
    ]
    const operations: S3Operations = {
      list: () => Promise.reject(new Error("list() should not be called when listEntries exists")),
      listEntries: (prefix) =>
        Promise.resolve(entries.filter((entry) => entry.key.startsWith(prefix))),
      getVersioned: () => Promise.resolve(undefined),
      head: () => Promise.reject(new Error("head() should not be called for listings")),
      putConditional: () => Promise.resolve(true),
      delete: () => Promise.resolve(true),
    }
    const backend = new S3Backend("noonien/", () => Promise.resolve(operations))
    expect(await backend.listShardStats()).toEqual([
      { name: "n1.jsonl", stat: { token: "etag-1", size: 12 } },
      { name: "n2.jsonl", stat: { token: "etag-2", size: 34 } },
    ])
    expect(await backend.listObjects("")).toEqual([
      { key: "n1.jsonl", token: "etag-1", size: 12, modifiedAt: 100 },
      { key: "n2.jsonl", token: "etag-2", size: 34, modifiedAt: 200 },
      { key: "state/a.json", token: "etag-3", size: 2, modifiedAt: 300 },
    ])
  })

  it("lists shards relative to the prefix", async () => {
    const store = new FakeS3()
    store.seed("noonien/n1.jsonl", "")
    store.seed("noonien/notes.txt", "")
    store.seed("other/n2.jsonl", "")
    expect(await backend(store).list()).toEqual(["n1.jsonl"])
  })

  it("reads a missing shard as undefined", async () => {
    expect(await backend(new FakeS3()).read("n1.jsonl")).toBeUndefined()
  })

  it("appends to the node's own object with a conditional write", async () => {
    const store = new FakeS3()
    const s3 = backend(store)
    await s3.append("n1.jsonl", "a\n")
    await s3.append("n1.jsonl", "b\n")
    expect(await s3.read("n1.jsonl")).toBe("a\nb\n")
    expect(store.keys()).toEqual(["noonien/n1.jsonl"])
  })

  it("retries an append when the object changed underneath it", async () => {
    const store = new FakeS3()
    const s3 = backend(store)
    store.failConditionalTimes = 1
    await s3.append("n1.jsonl", "a\n")
    expect(await s3.read("n1.jsonl")).toBe("a\n")
  })

  it("keeps waiting out contention until the budget runs out, not for five tries", async () => {
    // A competing writer on one node id is a documented mistake, not a reason to fail
    // the agent's write on the fifth collision: the two backends wait alike.
    vi.useFakeTimers()
    try {
      const store = new FakeS3()
      const s3 = backend(store)
      store.failConditionalTimes = Number.POSITIVE_INFINITY
      const giving: Promise<Error> = s3.append("n1.jsonl", "a\n").then(
        () => new Error("the append resolved against a writer that never stopped"),
        (error: unknown) => error as Error,
      )
      await vi.advanceTimersByTimeAsync(CONTENTION_BUDGET_MS + 5_000)
      expect((await giving).message).toMatch(/being written concurrently/)
      expect(store.attempts).toBeGreaterThan(5)
    } finally {
      vi.useRealTimers()
    }
  })

  it("replaces a shard object only while its content is unchanged", async () => {
    const store = new FakeS3()
    const s3 = backend(store)
    await s3.append("n1.jsonl", "a\n")
    await s3.replace("n1.jsonl", "b\n", "a\n")
    expect(await s3.read("n1.jsonl")).toBe("b\n")
    await expect(s3.replace("n1.jsonl", "c\n", "a\n")).rejects.toThrow(/changed during compaction/)
  })

  it("stores binary objects with modified time and conditional delete", async () => {
    const store = new FakeS3()
    const s3 = backend(store)
    const bytes = new Uint8Array([0, 255, 1, 254])
    await s3.putObject("blobs/abc", bytes, undefined)
    const read = await s3.getObject("blobs/abc")
    expect(read?.bytes).toEqual(bytes)
    expect(read?.modifiedAt).toBeGreaterThan(0)
    const list = await s3.listObjects("blobs/")
    expect(list[0]?.modifiedAt).toBeGreaterThan(0)
    await expect(s3.deleteObject("blobs/abc", "wrong")).rejects.toThrow(/changed/)
    await s3.deleteObject("blobs/abc", read?.token)
    expect(await s3.getObject("blobs/abc")).toBeUndefined()
  })

  it("converges across two nodes on a shared bucket", async () => {
    const store = new FakeS3()
    const nodeA = new MemoryGraph(new ShardLog(backend(store), "n1"))
    const nodeB = new MemoryGraph(new ShardLog(backend(store), "n2"))
    await nodeA.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    await nodeB.addObservations([{ entityName: "Ada", contents: ["from-b"] }])
    expect(await nodeA.readGraph()).toEqual({
      entities: [{ name: "Ada", entityType: "person", observations: ["from-b"] }],
      relations: [],
    })
  })
})
