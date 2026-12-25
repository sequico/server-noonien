// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * F14 benchmark with thresholds (scripts/bench-config.json). Run after `npm run build`
 * so it measures the same bundle the deployment serves; not part of `npm run gate`.
 *
 * Besides the in-memory cases it runs the scaling cost model on the `file` backend:
 * fold, `read_graph` after a write, checkpoint write/load, checkpoint size and heap
 * at 20k and 50k operations.
 */
import { readFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { evaluateBench } from "./bench-lib.mjs"

const config = JSON.parse(readFileSync(new URL("./bench-config.json", import.meta.url), "utf8"))
const root = fileURLToPath(new URL("..", import.meta.url))

let modules
try {
  modules = await Promise.all([
    import(`${root}dist/graph/graph.js`),
    import(`${root}dist/graph/fold.js`),
    import(`${root}dist/graph/operations.js`),
    import(`${root}dist/store/log.js`),
    import(`${root}dist/store/checkpoint.js`),
    import(`${root}dist/sync/memory.js`),
    import(`${root}dist/sync/file.js`),
  ])
} catch (error) {
  process.stderr.write(
    `bench: build dist first with npm run build (${error instanceof Error ? error.message : String(error)})\n`,
  )
  process.exit(1)
}
const [
  { MemoryGraph },
  { foldOperations },
  ,
  { ShardLog },
  { CheckpointStore },
  { MemoryBackend },
  { FileBackend },
] = modules

const count = config.operations ?? 20_000
const base = Date.parse("2026-01-01T00:00:00.000Z")
function generatedOps(total) {
  const ops = []
  for (let index = 0; index < total; index += 1) {
    const ts = new Date(base + index).toISOString()
    const type = index % 5 === 0 ? "entity.create" : "observation.add"
    ops.push(
      type === "entity.create"
        ? {
            v: 1,
            id: `${ts}|bench|${index}`,
            ts,
            hlc: `${String(base + index).padStart(15, "0")}:00000:0000`,
            node: "bench",
            seq: index,
            type,
            name: `entity-${index % 500}`,
            entityType: "bench",
          }
        : {
            v: 1,
            id: `${ts}|bench|${index}`,
            ts,
            hlc: `${String(base + index).padStart(15, "0")}:00000:0000`,
            node: "bench",
            seq: index,
            type,
            entityName: `entity-${index % 500}`,
            content: `key: value ${index}`,
            slot: 0,
          },
    )
  }
  return ops
}

const ops = generatedOps(count)
const results = []
const measure = async (name, fn, thresholdMs) => {
  const started = performance.now()
  await fn()
  const ms = performance.now() - started
  results.push({ name, ms, thresholdMs: thresholdMs ?? config.thresholds?.[name] })
}
await measure("fold", () => foldOperations(ops))
const log = new ShardLog(new MemoryBackend(), "bench")
const graph = new MemoryGraph(log)
await measure("import", async () => {
  await graph.importGraph({
    entities: Array.from({ length: 500 }, (_, index) => ({
      name: `entity-${index}`,
      entityType: "bench",
      observations: [`key: value ${index}`],
    })),
    relations: [],
  })
})
await measure("read-after-write", async () => {
  await graph.createEntities([
    { name: "after-write", entityType: "bench", observations: ["ok: yes"] },
  ])
  await graph.readGraph()
})

const informational = []
for (const size of config.scaling?.sizes ?? []) {
  const directory = await mkdtemp(join(tmpdir(), `noonien-bench-${size}-`))
  try {
    const backend = new FileBackend(directory)
    const drafts = []
    for (let index = 0; index < size / 2; index += 1) {
      const name = `entity-${index}`
      drafts.push({
        type: "entity.create",
        name,
        entityType: "bench",
      })
      drafts.push({
        type: "observation.add",
        entityName: name,
        content: `key: value ${index}`,
      })
    }
    const seed = new MemoryGraph(new ShardLog(backend, "bench"))
    await seed.appendDrafts(drafts)
    const rawOps = await new ShardLog(new FileBackend(directory), "bench").read()

    const threshold = (caseName) => config.scaling?.thresholds?.[`file-${size}-${caseName}`]
    await measure(`file-${size}-fold`, () => foldOperations(rawOps), threshold("fold"))

    const writer = new MemoryGraph(new ShardLog(new FileBackend(directory), "bench"), undefined, {
      checkpoint: new CheckpointStore(new FileBackend(directory), "bench"),
    })
    await measure(
      `file-${size}-checkpoint-write`,
      async () => {
        await writer.readGraph()
      },
      threshold("checkpoint-write"),
    )
    const reader = new MemoryGraph(new ShardLog(new FileBackend(directory), "bench"), undefined, {
      checkpoint: new CheckpointStore(new FileBackend(directory), "bench"),
    })
    await measure(
      `file-${size}-checkpoint-load`,
      async () => {
        await reader.readGraph()
      },
      threshold("checkpoint-load"),
    )
    await measure(
      `file-${size}-read-after-write`,
      async () => {
        await writer.createEntities([
          { name: "after-write", entityType: "bench", observations: ["ok: yes"] },
        ])
        await writer.readGraph()
      },
      threshold("read-after-write"),
    )
    const checkpoint = await backend.getObject(new CheckpointStore(backend, "bench").key)
    const checkpointBytes = checkpoint?.bytes.byteLength ?? 0
    informational.push(`file-${size}-checkpoint-size: ${checkpointBytes} bytes`)
    const shardBytes = (await backend.stat("bench.jsonl"))?.size ?? 0
    informational.push(`file-${size}-shard-size: ${shardBytes} bytes`)
    if (typeof globalThis.gc === "function") {
      globalThis.gc()
    }
    const heapUsed = process.memoryUsage().heapUsed
    informational.push(`file-${size}-heap-used: ${(heapUsed / (1024 * 1024)).toFixed(1)} MB`)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const evaluation = evaluateBench(results, config.thresholds)
for (const line of evaluation.lines) {
  process.stdout.write(`${line}\n`)
}
for (const line of informational) {
  process.stdout.write(`${line}\n`)
}
if (evaluation.failed) {
  process.exit(1)
}
