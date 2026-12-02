// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { compactShard, importFile, runCli } from "../src/cli.js"
import { foldOperations } from "../src/graph/fold.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { shardTypes } from "./support/gossip.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-compact-")
  directories.push(directory)
  return directory
}

function env(directory: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1", ...extra }
}

/** Author a create then a delete of E into this node's shard. */
async function author(directory: string): Promise<void> {
  const log = new ShardLog(new FileBackend(directory), "n1")
  await log.append([{ type: "entity.create", name: "E", entityType: "t" }])
  await log.append([{ type: "entity.delete", name: "E" }])
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("noonien doctor", () => {
  it("reports a malformed line, a torn final line and an orphan relation", async () => {
    const directory = await tempDirectory()
    const log = new ShardLog(new FileBackend(directory), "n1")
    await log.append([{ type: "entity.create", name: "E", entityType: "t" }])
    await log.append([{ type: "relation.add", from: "E", to: "Ghost", relationType: "knows" }])
    const backend = new FileBackend(directory)
    await backend.append("n1.jsonl", "not json\n")
    const clean = await log.inspect()
    expect(clean.parseErrors).toBe(1)
    expect(clean.tornLines).toBe(0)
    expect(clean.orphanRelations).toEqual(['relation "E" -> "Ghost" : knows'])

    // A relation that was added and then properly deleted is not an orphan, even when its
    // endpoint has gone since: only an add that still wins can name something missing.
    await log.append([{ type: "entity.create", name: "Gone", entityType: "t" }])
    await log.append([{ type: "relation.add", from: "Gone", to: "E", relationType: "knows" }])
    await log.append([{ type: "relation.delete", from: "Gone", to: "E", relationType: "knows" }])
    await log.append([{ type: "entity.delete", name: "Gone" }])
    expect((await log.inspect()).orphanRelations).toEqual(['relation "E" -> "Ghost" : knows'])

    await backend.append("n1.jsonl", '{"v":1}')
    expect((await log.inspect()).tornLines).toBe(1)
  })
})

describe("noonien export", () => {
  it("refuses a --keep that is not a whole number", async () => {
    await expect(runCli(["export", "--out", "/nonexistent", "--keep", "abc"])).rejects.toThrow(
      '--keep must be a non-negative whole number, got "abc"',
    )
  })
})

describe("noonien compact", () => {
  it("prunes only by default: deleting tombstones without a daemon is the operator's call", async () => {
    const directory = await tempDirectory()
    await author(directory)
    const { result, reason } = await compactShard(env(directory))
    // The directory cannot prove it is written by this node alone, so the tombstone is
    // kept and the reason says how to declare it.
    expect(result).toEqual({ before: 2, after: 2, frozen: 0 })
    expect(reason).toMatch(/NOONIEN_GC/)
    expect(await shardTypes(directory, "n1")).toEqual(["entity.delete", "shard.compact"])
  })

  it("physically deletes where NOONIEN_GC declares the directory this node's own", async () => {
    const directory = await tempDirectory()
    await author(directory)
    const { result, reason } = await compactShard(env(directory, { NOONIEN_GC: "true" }))
    expect(result).toEqual({ before: 2, after: 1, frozen: 0 })
    expect(reason).toBeUndefined()
    expect(await shardTypes(directory, "n1")).toEqual(["shard.compact"])
  })

  it("keeps the evidence where a daemon owns the directory", async () => {
    const directory = await tempDirectory()
    await author(directory)
    await writeFile(join(directory, ".nooniend-peers.json"), "{}")
    const { result, reason } = await compactShard(env(directory, { NOONIEN_GC: "true" }))
    // The daemon holds the peer knowledge and collects, so it is the only writer allowed to
    // prune: here nothing is dropped — the shadowed create is the evidence its gate reads.
    expect(result).toEqual({ before: 2, after: 2, frozen: 1 })
    expect(reason).toMatch(/daemon/)
    expect(await shardTypes(directory, "n1")).toEqual(["entity.create", "entity.delete"])
  })

  it("refuses to collect when the promise is contradicted by a peer's shard", async () => {
    // The server refuses in exactly the same place: running `compact` on a synced folder
    // must not delete what the server would keep.
    const directory = await tempDirectory()
    await author(directory)
    await new FileBackend(directory).append("other.jsonl", "")
    const { result, reason } = await compactShard(env(directory, { NOONIEN_GC: "true" }))
    expect(result).toEqual({ before: 2, after: 2, frozen: 0 })
    expect(reason).toMatch(/other\.jsonl/)
    expect(await shardTypes(directory, "n1")).toEqual(["entity.delete", "shard.compact"])
  })
})

describe("noonien import", () => {
  const RECORD = `${JSON.stringify({
    type: "entity",
    name: "Ada",
    entityType: "person",
    observations: ["math"],
  })}\n`

  /** Import one entity with one observation, and return the file imported. */
  async function importAda(directory: string): Promise<string> {
    const file = join(directory, "memory.jsonl")
    await writeFile(file, RECORD)
    await importFile(file, env(directory))
    return file
  }

  /**
   * Delete the imported observation from the local node, after reading the directory.
   *
   * The read is what makes "later" true: two independent clocks that stamp in the same
   * millisecond both start their counters at zero, so a delete written without having seen
   * the import's HLC can order *before* the add it means to shadow — and the prune then finds
   * nothing to drop.
   */
  async function deleteImported(directory: string): Promise<void> {
    const log = new ShardLog(new FileBackend(directory), "n1")
    await log.read()
    await log.append([{ type: "observation.delete", entityName: "Ada", content: "math" }])
  }

  it("prunes the import shard on the way out", async () => {
    const directory = await tempDirectory()
    const file = await importAda(directory)
    // A fresh import has nothing shadowed to drop, so both adds are there.
    expect(await shardTypes(directory, "n1-import")).toEqual(["entity.create", "observation.add"])

    // A later deletion shadows the imported observation; the next import prunes it.
    await deleteImported(directory)
    await importFile(file, env(directory))
    expect(await shardTypes(directory, "n1-import")).toEqual(["entity.create", "shard.compact"])
  })

  it("is pruned by compact too, which then leaves it untouched", async () => {
    const directory = await tempDirectory()
    await importAda(directory)
    await deleteImported(directory)

    const first = await compactShard(env(directory))
    expect(first.imports.map(({ shard }) => shard)).toEqual(["n1-import.jsonl"])
    expect(first.imports[0]?.result).toEqual({ before: 2, after: 2, dropped: 1 })
    expect(await shardTypes(directory, "n1-import")).toEqual(["entity.create", "shard.compact"])

    // A second pass finds nothing to drop: the file is untouched, so there is no rewrite
    // and no generation churn (which would make every peer re-pull the shard).
    const pruned = await readFile(join(directory, "n1-import.jsonl"), "utf8")
    const second = await compactShard(env(directory))
    expect(second.imports[0]?.result).toEqual({ before: 2, after: 2, dropped: 0 })
    expect(await readFile(join(directory, "n1-import.jsonl"), "utf8")).toBe(pruned)
  })

  it("prunes a peer's import shard too, which this host only replicates", async () => {
    const directory = await tempDirectory()
    // A peer's import reaches this host only as a replica, and its author has no process
    // here to maintain it: without this the add stays contested for ever.
    const peer = new ShardLog(new FileBackend(directory), "n0-import")
    await peer.append([{ type: "entity.create", name: "Ada", entityType: "person" }])
    await peer.append([{ type: "observation.add", entityName: "Ada", content: "math" }])
    // A later deletion by this node shadows the imported observation.
    await deleteImported(directory)
    const before = foldOperations(await new ShardLog(new FileBackend(directory), "n1").read())

    const { imports } = await compactShard(env(directory))
    expect(imports.map(({ shard, result }) => [shard, result.dropped])).toEqual([
      ["n0-import.jsonl", 1],
    ])
    expect(await shardTypes(directory, "n0-import")).toEqual(["entity.create", "shard.compact"])
    // What the whole pass promises: the operations go, the graph does not move.
    expect(foldOperations(await new ShardLog(new FileBackend(directory), "n1").read())).toEqual(
      before,
    )
  })
})
