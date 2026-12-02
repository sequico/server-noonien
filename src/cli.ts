// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"
import {
  collectionDecision,
  createImportGraph,
  createMemoryGraph,
  createShardLog,
  IMPORT_SHARD_SUFFIX,
  loadConfig,
} from "./config.js"
import { collectionGuard } from "./gossip/collection.js"
import { foldOperations } from "./graph/fold.js"
import { parseOfficialMemory } from "./migrate.js"
import { PACKAGE } from "./package.js"
import { runStdioServer } from "./serve.js"
import type { CollectionResult, PruneResult } from "./store/log.js"
import { nodeOfShard } from "./sync/backend.js"

const HELP = `noonien — shared, serverless, conflict-free memory for AI agents

Usage: noonien [command] [args]

The MCP memory server is \`server-noonien\` (with no command it serves over stdio);
\`serve\` starts it here too. With no command, \`noonien\` prints this help.

Commands:
  serve              Run the MCP memory server over stdio
  import <file>      Import an official server-memory JSONL file (own shard, online)
  export             Print the folded knowledge graph as JSON; --out <dir> --keep <n>
                     writes a dated snapshot and prunes the oldest beyond <n> (7 by
                     default, 0 keeps every one), --dry-run reports without writing
  merge              Fold every shard and report the merged state
  compact            Maintain this node's shards and every *-import shard now; delete
                     tombstones only where it is safe
  stats              Count the graph, name the biggest entities, list what nobody has
                     confirmed in 90 days (--json for a machine)
  doctor             Verify the store: parse errors, torn lines, orphan relations,
                     stale shards. Read-only; exits 1 on a defect
  query <text>       Search entities and print the matching subgraph
  help               Show this help

Environment:
  NOONIEN_BACKEND   file (default), memory or s3
  NOONIEN_DIR       shard directory (default ~/.noonien; a leading ~ expands)
  NOONIEN_NODE_ID   this node's shard name (default the hostname)
  NOONIEN_COMPACT_AFTER   maintain the shard after N appends (default 1000, 0 off)
  NOONIEN_COMPACT_BYTES   maintain the shard after it grows by N bytes (default 8 MiB, 0 off)
  NOONIEN_GC        delete tombstones without a daemon (only where this node is the directory's
                     only writer; default off) — see NOONIEND_* for the daemon
  NOONIEN_S3_BUCKET, NOONIEN_S3_PREFIX, NOONIEN_S3_REGION,
  NOONIEN_S3_ENDPOINT, NOONIEN_S3_FORCE_PATH_STYLE
`

/** How many dated snapshots `export --out` keeps when none is asked for. */
const EXPORT_KEEP_DEFAULT = 7

/** The `--keep` value: a whole number, `0` keeping every snapshot. A typo is refused. */
function exportKeep(value: string | undefined): number {
  if (value === undefined) {
    return EXPORT_KEEP_DEFAULT
  }
  const keep = Number(value)
  if (!Number.isInteger(keep) || keep < 0) {
    throw new Error(`--keep must be a non-negative whole number, got ${JSON.stringify(value)}`)
  }
  return keep
}

/**
 * Import an official `server-memory` JSONL file into this node's `<node>-import` shard,
 * then prune that shard: it only ever adds, so its shadowed operations can go without any
 * peer knowledge — and whatever is left is what the daemon replicates to every peer.
 */
export async function importFile(
  file: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (file === undefined) {
    throw new Error("usage: noonien import <file>")
  }
  const source = parseOfficialMemory(await readFile(file, "utf8"))
  const graph = createImportGraph(env)
  const entities = await graph.createEntities(source.entities)
  const present = new Set((await graph.readGraph()).entities.map((entity) => entity.name))
  const relations = source.relations.filter(
    (relation) => present.has(relation.from) && present.has(relation.to),
  )
  const created = await graph.createRelations(relations)
  const pruned = await graph.prune()
  const skipped = source.relations.length - relations.length
  process.stdout.write(
    `Imported ${entities.length} of ${source.entities.length} entities and ` +
      `${created.length} of ${source.relations.length} relations from ${file}.` +
      (skipped > 0 ? ` Skipped ${skipped} relation(s) with a missing endpoint.` : "") +
      (pruned.dropped > 0 ? ` Pruned ${pruned.dropped} shadowed operation(s).` : "") +
      "\n",
  )
}

async function exportGraph(out: string | undefined, keep: number, dryRun: boolean): Promise<void> {
  const graph = await createMemoryGraph().readGraph()
  const text = `${JSON.stringify(graph, null, 2)}\n`
  if (out === undefined) {
    process.stdout.write(text)
    return
  }
  const directory = out
  const existing = await snapshotNames(directory)
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const file = join(directory, `graph-${stamp}.json`)
  // The new snapshot makes `existing.length + 1`, so the oldest beyond `keep` would go.
  const doomed = keep > 0 ? existing.slice(0, Math.max(existing.length + 1 - keep, 0)) : []
  if (dryRun) {
    for (const name of doomed) {
      process.stdout.write(`would delete ${join(directory, name)}\n`)
    }
    process.stdout.write(`would write ${file}\n`)
    return
  }
  await mkdir(directory, { recursive: true })
  // `wx` refuses to clobber: a snapshot that silently replaces another is not one. The
  // write comes first, so a failed one never costs an older snapshot.
  await writeFile(file, text, { flag: "wx" })
  for (const name of doomed) {
    await unlink(join(directory, name))
    process.stdout.write(`deleted ${join(directory, name)}\n`)
  }
  process.stdout.write(`${file}\n`)
}

/** The dated snapshots a directory already holds, oldest first. */
async function snapshotNames(directory: string): Promise<string[]> {
  try {
    const names = await readdir(directory)
    return names.filter((name) => /^graph-.*\.json$/.test(name)).sort()
  } catch {
    return []
  }
}

/** The operator's numbers over the folded graph, as one screen or one JSON object. */
async function stats(json: boolean): Promise<void> {
  const value = await createMemoryGraph().stats()
  if (json) {
    process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
    return
  }
  const largest = value.largest.map((entry) => `${entry.name} ${entry.observations}`).join(", ")
  const types = value.byType.map((entry) => `${entry.entityType} ${entry.entities}`).join(", ")
  const lines = [
    `entities ${value.entities} · relations ${value.relations} · observations ${value.observations} · operations ${value.operations} · deletions ${value.deletions}`,
    `largest: ${largest === "" ? "(none)" : largest}`,
    `types: ${types === "" ? "(none)" : types}`,
    `last mutation: ${value.lastMutation ?? "(none)"}`,
    `stale (90d): ${value.stale.length}${value.stale.length > 0 ? ` — ${value.stale.slice(0, 5).join(", ")}` : ""}`,
  ]
  process.stdout.write(`${lines.join("\n")}\n`)
}

/** Verify the store; the exit code is the answer a script reads. */
async function doctor(): Promise<number> {
  const report = await createShardLog().inspect()
  const lines = [
    `shards ${report.shards} · operations ${report.operations} · parse errors ${report.parseErrors} · torn lines ${report.tornLines}`,
    `orphan relations ${report.orphanRelations.length}` +
      (report.orphanRelations.length > 0 ? ` (${report.orphanRelations.join("; ")})` : ""),
    `unmoved shards ${report.unmovedShards.length}` +
      (report.unmovedShards.length > 0 ? ` (${report.unmovedShards.join(", ")})` : ""),
    `fold ${report.foldMilliseconds} ms`,
  ]
  process.stdout.write(`${lines.join("\n")}\n`)
  return report.parseErrors > 0 || report.tornLines > 0 || report.orphanRelations.length > 0 ? 1 : 0
}

async function mergeShards(): Promise<void> {
  const log = createShardLog()
  const config = loadConfig()
  const shards = await log.shards()
  const ops = await log.read()
  const graph = foldOperations(ops)
  process.stdout.write(
    `node: ${config.nodeId} (backend: ${config.backend})\n` +
      `shards: ${shards.length}${shards.length > 0 ? ` (${shards.join(", ")})` : ""}\n` +
      `operations: ${ops.length}\n` +
      `entities: ${graph.entities.length}\n` +
      `relations: ${graph.relations.length}\n`,
  )
}

/** One `*-import` shard a `compact` pass pruned, under its own author. */
interface PrunedImport {
  readonly shard: string
  readonly result: PruneResult
}

/**
 * Maintain this node's shard in one pass: prune the operations a later one shadows and,
 * only where it is sound, physically drop the surviving tombstones.
 *
 * Without a daemon that is sound only where this node is the directory's only writer
 * (`NOONIEN_GC`), because there is no per-peer knowledge to gate on: a peer that is
 * offline, or configured but not yet synced, is simply not in the directory and its
 * unsynced write would be lost. Where a daemon owns the directory it holds the knowledge
 * and maintains the shard, so this keeps its view whole — pruning a shadowed operation
 * would drop the evidence the daemon collects against. `collectionDecision` is the one
 * place that judgment lives and the MCP server's online maintenance consults the very
 * same one — so running `compact` on a synced folder cannot collect where the server
 * would refuse, nor prune where the daemon needs the evidence.
 *
 * Every `*-import` shard in the directory is pruned as well, this node's or a peer's: an
 * import only ever adds, so its shadowed operations are all that can go and no knowledge
 * or promise is needed — while a replica nobody prunes keeps them contested for ever.
 */
export async function compactShard(env: NodeJS.ProcessEnv = process.env): Promise<{
  readonly shard: string
  readonly result: CollectionResult
  /** Why the tombstones were kept, when they were: written for the operator. */
  readonly reason: string | undefined
  /** Every `*-import` shard the directory holds, pruned under its own author. */
  readonly imports: readonly PrunedImport[]
}> {
  const config = loadConfig(env)
  const log = createShardLog(env)
  const decision = await collectionDecision(config, log)
  let result: CollectionResult
  if (decision.allowed) {
    result = await log.gc(collectionGuard({ suspended: false, peers: [], local: new Map() }))
  } else if (decision.daemon) {
    // The daemon maintains this directory and holds the peer knowledge: keep our whole
    // view so its gate still reads the evidence (see `collectionDecision`).
    result = await log.gc(collectionGuard({ suspended: true, peers: [], local: new Map() }))
  } else {
    result = { ...(await log.compact()), frozen: 0 }
  }
  // Every `*-import` shard is written by an author that only ever adds, on this machine or
  // on a peer's, and a replica keeps it until someone prunes it: it needs neither the peer
  // knowledge nor the promise, so pruning it is always safe. Its author may long be gone —
  // the shard outlives the import — and the only thing that ever clears the conflicts a
  // migration leaves behind is dropping its shadowed operations, from any node.
  const imports: PrunedImport[] = []
  for (const shard of await log.shards()) {
    const node = nodeOfShard(shard)
    if (!node.endsWith(IMPORT_SHARD_SUFFIX)) {
      continue
    }
    imports.push({ shard, result: await createShardLog(env, node).prune() })
  }
  return {
    shard: log.shardName,
    result,
    reason: decision.allowed ? undefined : decision.reason,
    imports,
  }
}

/** One line per pruned import shard, written for the operator. */
function pruneLine({ shard, result }: PrunedImport): string {
  return result.dropped === 0
    ? `Pruned ${shard}: nothing to drop.`
    : `Pruned ${shard}: dropped ${result.dropped} shadowed operation(s).`
}

async function query(text: string): Promise<void> {
  if (text.trim() === "") {
    throw new Error("usage: noonien query <text>")
  }
  const graph = await createMemoryGraph().searchNodes(text)
  process.stdout.write(`${JSON.stringify(graph, null, 2)}\n`)
}

/** The maintenance CLI, run by the `noonien` entry point. */
export async function runCli(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      out: { type: "string" },
      keep: { type: "string" },
      json: { type: "boolean" },
      "dry-run": { type: "boolean" },
    },
  })
  if (values.version === true) {
    process.stdout.write(`${PACKAGE.name} ${PACKAGE.version}\n`)
    return
  }
  const [command, ...rest] = positionals
  if (values.help === true || command === undefined || command === "help") {
    process.stdout.write(HELP)
    return
  }
  switch (command) {
    case "serve":
      runStdioServer()
      return
    case "import":
      await importFile(rest[0])
      return
    case "export":
      await exportGraph(values.out, exportKeep(values.keep), values["dry-run"] === true)
      return
    case "stats":
      await stats(values.json === true)
      return
    case "doctor":
      process.exitCode = await doctor()
      return
    case "merge":
      await mergeShards()
      return
    case "compact": {
      const { shard, result, reason, imports } = await compactShard()
      const lines = [
        `Compacted ${shard}: ${result.before} -> ${result.after} operations ` +
          `(${result.frozen} frozen).`,
        ...(reason === undefined ? [] : [`Tombstones kept — ${reason}.`]),
        ...imports.map(pruneLine),
      ]
      process.stdout.write(`${lines.join("\n")}\n`)
      return
    }
    case "query":
      await query(rest.join(" "))
      return
    default:
      throw new Error(`Unknown command: ${command}`)
  }
}
