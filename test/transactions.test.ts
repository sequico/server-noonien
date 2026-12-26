// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { foldOperations, foldOperationsAt } from "../src/graph/fold.js"
import { IdempotencyConflictError, MemoryGraph } from "../src/graph/graph.js"
import type { Operation } from "../src/graph/operations.js"
import { transactionGroups } from "../src/graph/transactions.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { op } from "./support/operations.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-tx-")
  directories.push(directory)
  return directory
}

function graphAt(directory: string, node = "n1"): MemoryGraph {
  return new MemoryGraph(new ShardLog(new FileBackend(directory), node))
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("v2 transactions", () => {
  it("leaves a single-operation write untagged and tags a multi-operation write as one transaction", async () => {
    const directory = await tempDirectory()
    const graph = graphAt(directory)
    await graph.createEntities([{ name: "Solo", entityType: "t", observations: [] }])
    let ops = await graph.readOperations()
    expect(ops).toHaveLength(1)
    expect(ops[0]?.tx).toBeUndefined()

    await graph.createEntities([{ name: "Pair", entityType: "t", observations: ["fact"] }])
    ops = await graph.readOperations()
    const pair = ops.filter((op) => op.type === "entity.create" && op.name === "Pair")
    const observation = ops.find((op) => op.type === "observation.add")
    expect(pair).toHaveLength(1)
    expect(pair[0]?.tx).toEqual({ id: expect.any(String), index: 0, count: 2 })
    expect(observation?.tx).toEqual({ id: pair[0]?.tx?.id, index: 1, count: 2 })
  })

  it("applies a transaction all-or-nothing and reports an incomplete tail in doctor", async () => {
    const directory = await tempDirectory()
    const graph = graphAt(directory)
    await graph.createEntities([{ name: "Pair", entityType: "t", observations: ["fact"] }])
    const shard = join(directory, "n1.jsonl")
    const lines = (await readFile(shard, "utf8")).split("\n").filter((line) => line !== "")
    expect(lines).toHaveLength(2)
    await writeFile(shard, `${lines[0]}\n`, "utf8")

    const fresh = graphAt(directory)
    const folded = foldOperations(await fresh.readOperations())
    expect(folded.entities).toEqual([])
    const report = await new ShardLog(new FileBackend(directory), "n1").inspect()
    expect(report.incompleteTransactions).toHaveLength(1)
    expect(report.incompleteTransactions[0]).toMatchObject({ count: 2, present: 1, missing: [1] })
  })

  it("writes nothing on dryRun or failed validation", async () => {
    const directory = await tempDirectory()
    const graph = graphAt(directory)
    const preview = await graph.createEntities(
      [{ name: "Ada", entityType: "person", observations: [] }],
      { dryRun: true },
    )
    expect(preview).toEqual([{ name: "Ada", entityType: "person", observations: [] }])
    expect(await graph.readOperations()).toHaveLength(0)

    await expect(
      graph.createEntities(
        [
          { name: "Ada", entityType: "person", observations: [] },
          { name: "Bob", entityType: "person", observations: [] },
        ],
        { dryRun: true },
      ),
    ).resolves.toHaveLength(2)
    expect(await graph.readOperations()).toHaveLength(0)
    await expect(graph.addObservations([{ entityName: "Ghost", contents: ["x"] }])).rejects.toThrow(
      /not found/,
    )
    expect(await graph.readOperations()).toHaveLength(0)
  })

  it("retries idempotently, refuses a different payload and flags cross-node duplicates", async () => {
    const directory = await tempDirectory()
    const graph = graphAt(directory)
    const first = await graph.createEntities(
      [{ name: "Ada", entityType: "person", observations: [] }],
      { idempotencyKey: "create-ada", request: { name: "Ada" } },
    )
    const countAfterFirst = (await graph.readOperations()).length
    const retried = await graph.createEntities(
      [{ name: "Ada", entityType: "person", observations: [] }],
      { idempotencyKey: "create-ada", request: { name: "Ada" } },
    )
    expect(retried).toEqual(first)
    expect(await graph.readOperations()).toHaveLength(countAfterFirst)
    await expect(
      graph.createEntities([{ name: "Grace", entityType: "person", observations: [] }], {
        idempotencyKey: "create-ada",
        request: { name: "Grace" },
      }),
    ).rejects.toBeInstanceOf(IdempotencyConflictError)

    const otherDirectory = await tempDirectory()
    const nodeOne = graphAt(directory, "n1")
    const nodeTwo = graphAt(otherDirectory, "n2")
    await nodeOne.createEntities([{ name: "Linus", entityType: "person", observations: [] }], {
      idempotencyKey: "shared-key",
      request: { node: "n1" },
    })
    await nodeTwo.createEntities([{ name: "Grace", entityType: "person", observations: [] }], {
      idempotencyKey: "shared-key",
      request: { node: "n2" },
    })
    await writeFile(
      join(directory, "n2.jsonl"),
      await readFile(join(otherDirectory, "n2.jsonl"), "utf8"),
      "utf8",
    )
    const conflicts = await graph.conflicts()
    expect(conflicts.idempotencyConflicts?.length).toBeGreaterThan(0)
    expect(conflicts.idempotencyConflicts?.[0]?.key).toBe("shared-key")
    expect(conflicts.idempotencyConflicts?.[0]?.losing.length).toBeGreaterThan(0)
  })

  it("keeps staged transaction writes visible to the author and hidden from external reads", async () => {
    const directory = await tempDirectory()
    const graph = graphAt(directory)
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const write = graph.runWrite({}, async () => {
      await graph.createEntities([
        { name: "Ada", entityType: "person", observations: ["role: analyst"] },
      ])
      expect((await graph.readGraph()).entities.map((entity) => entity.name)).toEqual(["Ada"])
      entered()
      await gate
    })
    await started
    expect((await graph.readGraph()).entities).toEqual([])
    release()
    await write
    expect((await graph.readGraph()).entities.map((entity) => entity.name)).toEqual(["Ada"])
  })

  it("refuses complete-looking groups with duplicate or extra indexes", () => {
    const tagged = (seq: number, index: number, count: number, name: string): Operation => ({
      ...op(
        { type: "entity.create", name, entityType: "t" },
        { ts: "2026-01-01T00:00:00.000Z", seq },
      ),
      tx: { id: "tx-1", index, count },
    })
    const complete = [tagged(0, 0, 2, "Ada"), tagged(1, 1, 2, "Bob")]
    expect(transactionGroups(complete)[0]?.complete).toBe(true)
    const duplicateIndex = [tagged(0, 0, 2, "Ada"), tagged(1, 0, 2, "Bob")]
    expect(transactionGroups(duplicateIndex)[0]).toMatchObject({
      complete: false,
      missing: [1],
    })
    const extraOperation = [tagged(0, 0, 2, "Ada"), tagged(1, 1, 2, "Bob"), tagged(2, 1, 2, "Cyd")]
    expect(transactionGroups(extraOperation)[0]?.complete).toBe(false)
  })

  it("never folds part of a transaction at a historical cut", () => {
    const created = {
      ...op(
        { type: "entity.create", name: "Ada", entityType: "person" },
        { ts: "2026-01-01T00:00:00.000Z", seq: 0 },
      ),
      tx: { id: "tx-cut", index: 0, count: 2 },
    }
    const observed = {
      ...op(
        { type: "observation.add", entityName: "Ada", content: "role: analyst", slot: 0 },
        { ts: "2026-01-01T00:00:01.000Z", seq: 1 },
      ),
      tx: { id: "tx-cut", index: 1, count: 2 },
    }
    expect(
      foldOperationsAt([created, observed], Date.parse("2026-01-01T00:00:00.500Z")).entities,
    ).toEqual([])
    expect(
      foldOperationsAt([created, observed], Date.parse("2026-01-01T00:00:01.000Z")).entities,
    ).toEqual([{ name: "Ada", entityType: "person", observations: ["role: analyst"] }])
  })

  it("keeps staged transaction writes visible to a concurrent external write without hijacking it", async () => {
    const graph = graphAt(await tempDirectory())
    let release!: () => void
    let entered!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    const active = graph.runWrite({}, async () => {
      entered()
      await gate
    })
    await started
    const preview = graph.createEntities(
      [{ name: "Bob", entityType: "person", observations: [] }],
      { dryRun: true },
    )
    release()
    await active
    await expect(preview).resolves.toEqual([
      { name: "Bob", entityType: "person", observations: [] },
    ])
    expect((await graph.readGraph()).entities).toEqual([])
  })

  it("keeps v1 untagged operations convergent with v2 transactions", async () => {
    const directory = await tempDirectory()
    const log = new ShardLog(new FileBackend(directory), "v1")
    await log.append([{ type: "entity.create", name: "Legacy", entityType: "t" }])
    const v2 = graphAt(directory, "n1")
    await v2.createEntities([{ name: "Modern", entityType: "t", observations: ["fact"] }])
    const ops = await log.read()
    expect(ops.find((op) => op.node === "v1")?.tx).toBeUndefined()
    const graph = foldOperations(ops)
    expect(graph.entities.map((entity) => entity.name).sort()).toEqual(["Legacy", "Modern"])
  })
})
