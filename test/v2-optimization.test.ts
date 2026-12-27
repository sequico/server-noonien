// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ReplicaStore } from "../src/gossip/replica.js"
import { encodeOperation } from "../src/graph/codec.js"
import { foldOperations } from "../src/graph/fold.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { CheckpointStore } from "../src/store/checkpoint.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { op } from "./support/operations.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "noonien-v2-opt-"))
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

class CountingMemoryBackend extends MemoryBackend {
  reads = 0

  override async read(name: string): Promise<string | undefined> {
    this.reads += 1
    return super.read(name)
  }
}

describe("v2 write-through and delta fold", () => {
  it("keeps the authored shard cache warm across a local append and falls back on external change", async () => {
    const backend = new CountingMemoryBackend()
    const first = op({ type: "entity.create", name: "Ada", entityType: "person" }, { seq: 0 })
    await backend.append("n1.jsonl", `${encodeOperation(first)}\n`)
    const log = new ShardLog(backend, "n1")
    expect(await log.read()).toHaveLength(1)
    expect(backend.reads).toBe(1)

    await log.append([{ type: "observation.add", entityName: "Ada", content: "role: analyst" }])
    expect(backend.reads).toBe(1)
    const ops = await log.read()
    expect(ops).toHaveLength(2)
    expect(backend.reads).toBe(1)

    const snapshots = await log.snapshots()
    expect(snapshots[0]?.appended).toHaveLength(1)
    expect((await log.snapshots())[0]?.appended).toBeUndefined()
    const external = op(
      { type: "entity.create", name: "Grace", entityType: "person" },
      { seq: 1, node: "n1" },
    )
    await backend.append("n1.jsonl", `${encodeOperation(external)}\n`)
    expect(await log.read()).toHaveLength(3)
    expect(backend.reads).toBe(2)
  })

  it("passes the trusted append delta once and folds to the same graph as a full fold", async () => {
    const backend = new CountingMemoryBackend()
    const log = new ShardLog(backend, "n1")
    const first = op({ type: "entity.create", name: "Ada", entityType: "person" }, { seq: 0 })
    await backend.append("n1.jsonl", `${encodeOperation(first)}\n`)
    await log.read()
    await log.append([{ type: "observation.add", entityName: "Ada", content: "role: analyst" }])
    const snapshots = await log.snapshots()
    expect(snapshots[0]?.appended).toHaveLength(1)
    await log.read()
    expect((await log.snapshots())[0]?.appended).toBeUndefined()
    expect(foldOperations(await log.read())).toEqual(
      foldOperations(await new ShardLog(backend, "n1").read()),
    )
  })

  it("defers checkpoint persistence to the maintenance/close path", async () => {
    const directory = await tempDirectory()
    const backend = new FileBackend(directory)
    const graph = new MemoryGraph(new ShardLog(backend, "n1"), undefined, {
      checkpoint: new CheckpointStore(backend, "n1"),
    })
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    const file = "state/n1/checkpoint.json"
    expect(await backend.getObject(file)).toBeUndefined()
    expect(graph.checkpointDirty).toBe(true)
    expect(graph.checkpointDirtyMs).toBeGreaterThanOrEqual(0)

    await graph.flushCheckpoint()
    expect(graph.checkpointDirty).toBe(false)
    expect(await backend.getObject(file)).toBeDefined()

    await graph.createEntities([{ name: "Bob", entityType: "person", observations: [] }])
    expect(graph.checkpointDirty).toBe(true)
    await graph.maintain()
    expect(graph.checkpointDirty).toBe(false)

    const fresh = new MemoryGraph(new ShardLog(new FileBackend(directory), "n1"), undefined, {
      checkpoint: new CheckpointStore(new FileBackend(directory), "n1"),
    })
    expect((await fresh.readGraph()).entities.map((entity) => entity.name)).toEqual(["Ada", "Bob"])
  })
})

describe("v2 daemon and visibility helpers", () => {
  it("shares one all-operations array until a replica shard changes", async () => {
    const directory = await tempDirectory()
    await new ShardLog(new FileBackend(directory), "a").append([
      { type: "entity.create", name: "Ada", entityType: "person" },
    ])
    const store = new ReplicaStore(directory, "me")
    const first = await store.allOps()
    const second = await store.allOps()
    expect(second).toBe(first)

    await new ShardLog(new FileBackend(directory), "b").append([
      { type: "entity.create", name: "Bob", entityType: "person" },
    ])
    const third = await store.allOps()
    expect(third).not.toBe(first)
    expect(third).toHaveLength(2)
  })

  it("reports per-shard compaction generation and last compaction time in doctor", async () => {
    const directory = await tempDirectory()
    const log = new ShardLog(new FileBackend(directory), "n1")
    await log.append([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "role: analyst" },
      { type: "observation.add", entityName: "Ada", content: "role: analyst" },
    ])
    await log.compact()
    const report = await new ShardLog(new FileBackend(directory), "n1").inspect()
    const detail = report.shardsDetail.find((entry) => entry.name === "n1.jsonl")
    expect(detail?.generation).toBe(1)
    expect(detail?.lastCompactionAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })
})
