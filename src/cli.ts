// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomUUID } from "node:crypto"
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseArgs } from "node:util"
import { type AuthoringContext, cliActor, withAuthoringContext } from "./actor.js"
import { auditTrail } from "./audit.js"
import { BlobStore, blobLimitsFromEnv } from "./blobs.js"
import { canonicalDigest, isRecord } from "./canonical.js"
import {
  collectionDecision,
  createBackend,
  createImportGraph,
  createMemoryGraph,
  createRootBackend,
  createShardLog,
  IMPORT_SHARD_SUFFIX,
  loadConfig,
} from "./config.js"
import { diagnosticsFor, doctorDiagnostics } from "./diagnostics-view.js"
import { nonEmptyTrimmed } from "./env.js"
import { describe } from "./errors.js"
import { readExportMarker, writeExportMarker } from "./export-store.js"
import {
  applyForget,
  applyPendingPurgeMarkers,
  enforceRetentionForGraph,
  forgetStatusFor,
  parseForgetTarget,
} from "./forget.js"
import { parseStaticPeers } from "./gossip/bootstrap.js"
import { collectionGuard } from "./gossip/collection.js"
import { DEFAULT_GOSSIP_PORT } from "./gossip/config.js"
import { resealPeerKnowledgeFiles } from "./gossip/knowledge.js"
import { ReplicaStore } from "./gossip/replica.js"
import { type ClientTls, HttpTransport } from "./gossip/transport.js"
import { MemoryGraph } from "./graph/graph.js"
import { compareOperations, namesIn, type Operation } from "./graph/operations.js"
import {
  collectPurgeState,
  keyDigestValue,
  observationDigestValue,
  observationKeyToken,
  type PurgeDigestKind,
  purgeDigestMatches,
  relationDigestValue,
  visibleOperations,
} from "./graph/purge.js"
import { cliCommandHelp } from "./help.js"
import { loadTlsCredentials } from "./http-util.js"
import { parseIsoTimestamp } from "./iso.js"
import { isOwnShardNode } from "./layout.js"
import { fetchLocalSync } from "./local-state.js"
import { parseOfficialMemory } from "./migrate.js"
import { PACKAGE } from "./package.js"
import { scopeDirectory } from "./paths.js"
import { quotaUsage } from "./quota.js"
import { repairShards } from "./repair.js"
import { type RevertReport, revertEntity, revertSession } from "./revert.js"
import { loadSealingKey, SealedBackend } from "./sealing.js"
import { runStdioServer } from "./serve.js"
import { effectiveEnv, migrateLegacySettings } from "./settings.js"
import { runSetup } from "./setup.js"
import {
  escapeJsonForExport,
  parseSnapshot,
  planRestoreDrafts,
  renderSnapshotMarkdown,
  type Snapshot,
  type SnapshotBlob,
  verifySnapshotObject,
} from "./snapshot.js"
import { acquireStoreLock } from "./store/lock.js"
import type { CollectionResult, PruneResult } from "./store/log.js"
import { ShardLog } from "./store/log.js"
import { upgradeStore } from "./store/upgrade.js"
import { isSafeNodeId, nodeOfShard } from "./sync/backend.js"
import { FileBackend } from "./sync/file.js"
import { tlsPolicyFromEnv } from "./tls-policy.js"

export { verifySnapshotObject } from "./snapshot.js"

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`)
}

const HELP = `noonien — shared, serverless, conflict-free memory for AI agents

Usage: noonien <command> [arguments] [options]
       noonien help [command]
       noonien --help | -h
       noonien --version | -v

The MCP memory server is \`server-noonien\` (with no argument it serves over stdio;
\`server-noonien --transport streamable-http\` serves it over HTTP). \`serve\` starts
the stdio server here too. The replication
daemon is \`nooniend\` (run \`nooniend --help\`). With no command, \`noonien\` prints
this help; \`noonien help <command>\` or \`noonien <command> --help\` prints detailed
help and examples for one command.

Commands:
  serve              Run the MCP memory server over stdio
  import <file>      Import an official server-memory JSONL file or a versioned snapshot
                     (own -import shard, online)
  restore <file>     Restore a versioned JSON snapshot per element (online, idempotent;
                     --dry-run reports the merge without writing)
  forget <target…>   Erase chosen elements across the scope (prefix entity:/observation:/
                     content:/key:/relation:); --apply writes the purge marker, --status
                     lists markers and peer acknowledgements
  verify-backup <file>  Verify a JSON snapshot by restoring it into a temporary store
                     (--json); Markdown is refused as not restorable
  setup              Add the noonien entry to a detected MCP client's configuration;
                     --dry-run, --force, --print, --client <id>, --transport stdio
  export             Export the versioned snapshot (--format json|md); --out <dir> --keep <n>
                     writes a dated snapshot and prunes the oldest beyond <n> (7 by
                     default, 0 keeps every one), --verify checks JSON, --with-blobs
                     bundles referenced blobs, --dry-run reports without writing
  compact            Maintain this node's shard and every *-import shard now; delete
                     tombstones only where it is safe
  stats              Count the graph, name the biggest entities, list what has not been
                     touched in 90 days; --health shows the health summary (--json)
  review             List expired facts, entities unconfirmed for --days (default 30)
                     and contested elements (--json)
  doctor             Verify the store: parse errors, torn lines, orphan relations,
                     unmoved shards, incomplete transactions, idempotency conflicts,
                     hygiene and migration hints; read-only, exits 1 on parse errors,
                     torn lines, orphan relations, incomplete transactions or
                     idempotency conflicts (--json)
  upgrade [--check]  Validate the scope layout and create the scope container when a
                     non-default scope is configured; --check reports without writing
                     (the first-start v1 settings migration still writes the config once)
  reseal --new-key-file <path>  Seal a plaintext store or re-seal every shard and
                                object under a new key
  repair             Quarantine corrupt authored-shard lines and rewrite cleanly;
                     --pull-replicas re-pulls corrupt foreign replicas (--json)
  alias add|remove|list  Manage canonical retired-name aliases
  audit [--since <ISO>] [--session <id>] [--json]  Export the audit trail
  revert             Revert an entity (--entity <name> --to <version|ISO>) or a session
                     (--session <id> [--node <id>]); dry-run unless --apply
  status [--entity <name>] [--json]  Show store, mesh and entity reachability status
  quota [--json]     Show per-scope quota usage
  blob get|list|gc   Manage content-addressed blobs (gc --dry-run)
  help [command]     Show this help, or detailed help for one command

Global options:
  -h, --help         Show help (accepted after a command: noonien export --help)
  -v, --version      Print "server-noonien <version>"
  --session <id>     Stamp authored operations with this operation session id
                     (default a fresh id per CLI invocation; on audit it filters,
                     and on revert it selects the target session)
  --idempotency-key <key>  Actor/scope idempotency key for restore, revert and
                     alias add/remove (retry returns the stored result; a
                     different payload with the same key is refused)
  --dry-run          Preview a write without committing (where the command accepts it)

Run \`noonien help <command>\` for arguments, options, output and examples.

Configuration:
  Settings live in one versioned JSON file: $NOONIEN_CONFIG_FILE or
  $XDG_CONFIG_HOME/noonien/config.json (~/.config/noonien/config.json fallback).
  The JSON file is the single runtime source and CLI operation flags override it.
  On the first v2 start (or \`noonien upgrade\`) an unversioned v1 config file
  and recognised v1 setting environment variables (NOONIEN_*, NOONIEND_* and
  MEMORY_FILE_PATH) are migrated automatically into the v2 JSON (v1 precedence
  env > file > defaults;
  old file backed up as config.json.v1.bak; mode 0600). Afterwards those
  variables are ignored and status/doctor report a migration hint; all names
  are listed in docs/configuration-env.md. The automatic migration runs before
  every non-help/version command, so even dry-run and read-only commands may
  write the config file once.
  Shared/server keys: nodeId, dir, scope, backend, memoryFilePath, s3.*, profile,
  tools, limits.*, blobs.*, auth.*, http.*, keyring, keyFile, retention, hygiene,
  compactAfter, compactBytes, gc and log.
  Daemon keys: daemon.* (run \`nooniend --help\`).

Transactions and idempotency:
  Every v2 write that produces two or more operations is one closed transaction
  on the author shard (additive tx metadata; v2 peers apply it all-or-nothing;
  v1 operations stay untagged). A single-operation write stays a single
  operation. Extension write actions accept dryRun and idempotencyKey; HTTP
  extension write calls accept Idempotency-Key/X-Idempotency-Key and X-Dry-Run
  headers, and official tools ignore them. CLI commands accept --dry-run where
  documented and --idempotency-key on restore, revert and alias add/remove;
  other commands refuse the flags.

Exit status: 0 on success; 1 on a fatal error (doctor also exits 1 on parse
errors, torn lines, orphan relations, incomplete transactions or idempotency
conflicts; verify-backup on failure, revert dry-run when there is something to
revert).
`

/** How many dated snapshots `export --out` keeps when none is asked for. */
const EXPORT_KEEP_DEFAULT = 7

/** Run a mutating CLI operation while holding the store's shared lock on `file`. */
export async function withSharedStoreLock<T>(
  env: NodeJS.ProcessEnv,
  task: () => Promise<T>,
): Promise<T> {
  const config = loadConfig(env)
  if (config.backend !== "file") {
    return task()
  }
  const lock = await acquireStoreLock(config.directory, "shared")
  try {
    return await task()
  } finally {
    await lock.release()
  }
}

/** Parse one optional whole-number CLI option, refusing anything outside its bound. */
function cliInteger(
  value: string | undefined,
  fallback: number,
  name: string,
  minimum: number,
): number {
  if (value === undefined) {
    return fallback
  }
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < minimum) {
    const qualifier = minimum === 0 ? "non-negative" : "positive"
    throw new Error(`${name} must be a ${qualifier} whole number, got ${JSON.stringify(value)}`)
  }
  return parsed
}

/** The `--days` value of `review`: a positive whole number, 30 by default. */
function reviewDays(value: string | undefined): number {
  return cliInteger(value, 30, "--days", 1)
}

/** The `--keep` value: a whole number, `0` keeping every snapshot. A typo is refused. */
function exportKeep(value: string | undefined): number {
  return cliInteger(value, EXPORT_KEEP_DEFAULT, "--keep", 0)
}

async function storeSnapshotBlobs(store: BlobStore, blobs: readonly SnapshotBlob[]): Promise<void> {
  for (const blob of blobs) {
    const bytes = new Uint8Array(Buffer.from(blob.data, "base64"))
    const meta = await store.put(bytes, blob.mime, blob.name)
    if (meta.hash !== blob.hash) {
      throw new Error(`snapshot blob ${blob.hash} hashes to ${meta.hash}`)
    }
  }
}

function looksLikeSnapshot(value: unknown): boolean {
  if (!isRecord(value)) {
    return false
  }
  if (value["format"] !== undefined || value["graph"] !== undefined) {
    return true
  }
  return (
    value["entities"] !== undefined &&
    value["relations"] !== undefined &&
    value["type"] === undefined
  )
}

function detectSnapshot(text: string): Snapshot | undefined {
  const trimmed = text.trim()
  if (!trimmed.startsWith("{")) {
    return undefined
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (looksLikeSnapshot(parsed)) {
      return parseSnapshot(parsed)
    }
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined
    }
    throw error
  }
  return undefined
}

async function importSnapshot(graph: MemoryGraph, snapshot: Snapshot, file: string): Promise<void> {
  const scrubbed = await scrubSnapshotPurged(graph, snapshot)
  if (scrubbed.snapshot.blobs !== undefined) {
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("snapshot import requires a blob store")
    }
    await storeSnapshotBlobs(store, scrubbed.snapshot.blobs)
  }
  const report = await graph.restoreSnapshot(scrubbed.snapshot)
  const pruned = await graph.prune()
  process.stdout.write(
    `Imported snapshot from ${file}: ${report.entitiesCreated} entities, ` +
      `${report.observationsAdded} observations, ${report.relationsCreated} relations, ` +
      `${report.metadataReplayed} metadata records.` +
      (scrubbed.removed > 0 ? ` Purge view skipped ${scrubbed.removed} operation(s).` : "") +
      (pruned.dropped > 0 ? ` Pruned ${pruned.dropped} shadowed operation(s).` : "") +
      "\n",
  )
}

async function importOfficialMemory(graph: MemoryGraph, text: string, file: string): Promise<void> {
  const source = parseOfficialMemory(text)
  const { entities, relations, skippedRelations } = await graph.importGraph(source)
  const pruned = await graph.prune()
  process.stdout.write(
    `Imported ${entities.length} of ${source.entities.length} entities and ` +
      `${relations.length} of ${source.relations.length} relations from ${file}.` +
      (skippedRelations.missingEndpoint > 0
        ? ` Skipped ${skippedRelations.missingEndpoint} relation(s) with a missing endpoint.`
        : "") +
      (skippedRelations.existing > 0
        ? ` Skipped ${skippedRelations.existing} relation(s) already present or repeated.`
        : "") +
      (pruned.dropped > 0 ? ` Pruned ${pruned.dropped} shadowed operation(s).` : "") +
      "\n",
  )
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
  return withSharedStoreLock(env, () =>
    withAuthoringContext(cliAuthoring(), async () => {
      const text = await readFile(file, "utf8")
      const snapshot = detectSnapshot(text)
      const graph = createImportGraph(env)
      if (snapshot !== undefined) {
        await importSnapshot(graph, snapshot, file)
        return
      }
      await importOfficialMemory(graph, text, file)
    }),
  )
}

interface ExportOptions {
  readonly out: string | undefined
  readonly keep: number
  readonly dryRun: boolean
  readonly format: string
  readonly verify: boolean
  readonly withBlobs: boolean
}

export interface ExportResult {
  readonly snapshot: Snapshot
  readonly file?: string | undefined
  readonly format: string
  readonly dryRun: boolean
}

function validateExportOptions(options: ExportOptions): void {
  if (options.format !== "json" && options.format !== "md") {
    throw new Error(`unknown export format ${JSON.stringify(options.format)}; expected json or md`)
  }
  if (options.format !== "json" && options.verify) {
    throw new Error(
      `--verify cannot be used with --format ${options.format}: Markdown is a human view, not restorable`,
    )
  }
}

async function collectSnapshotBlobs(
  graph: MemoryGraph,
  referenced: readonly string[],
  withBlobs: boolean,
): Promise<SnapshotBlob[] | undefined> {
  if (!withBlobs) {
    if (referenced.length > 0) {
      process.stderr.write(
        `warning: snapshot does not bundle referenced blobs: ${referenced.join(", ")}\n`,
      )
    }
    return undefined
  }
  const snapshotBlobs: SnapshotBlob[] = []
  const store = graph.blobStore()
  for (const hash of referenced) {
    const blob = store === undefined ? undefined : await store.get(hash).catch(() => undefined)
    if (blob === undefined) {
      process.stderr.write(`warning: referenced blob ${hash} is missing from the store\n`)
      continue
    }
    snapshotBlobs.push({
      hash,
      mime: blob.mime,
      ...(blob.name === undefined ? {} : { name: blob.name }),
      data: Buffer.from(blob.bytes).toString("base64"),
    })
  }
  return snapshotBlobs
}

function verificationOutcome(verification: {
  readonly ok: boolean
  readonly verified: boolean
}): "ok" | "unverified" | "failed" {
  if (!verification.ok) {
    return "failed"
  }
  return verification.verified ? "ok" : "unverified"
}

function verificationRecord(
  file: string,
  verification: { readonly digest: string },
  result: "ok" | "unverified" | "failed",
): {
  readonly time: string
  readonly file: string
  readonly digest: string
  readonly result: "ok" | "unverified" | "failed"
} {
  return {
    time: new Date().toISOString(),
    file,
    digest: verification.digest,
    result,
  }
}

interface ExportOutputContext {
  readonly snapshot: Snapshot
  readonly text: string
  readonly format: string
  readonly exportedAt: string
  readonly backend: ReturnType<typeof createBackend>
  readonly nodeId: string
  readonly dryRun: boolean
  readonly verify: boolean
}

interface ExportDirectoryContext extends ExportOutputContext {
  readonly out: string
  readonly keep: number
}

async function exportToStdout(context: ExportOutputContext): Promise<ExportResult> {
  const { snapshot, text, format, exportedAt, backend, nodeId, dryRun, verify } = context
  if (dryRun) {
    process.stdout.write("would write snapshot to stdout\n")
    return { snapshot, format, dryRun: true }
  }
  process.stdout.write(text)
  const marker = (await readExportMarker(backend, nodeId)) ?? { retained: [] }
  let lastVerified = marker.lastVerified
  if (verify) {
    const verification = await verifySnapshotObject(snapshot)
    lastVerified = verificationRecord("stdout", verification, verificationOutcome(verification))
    await writeExportMarker(backend, nodeId, {
      ...marker,
      lastExport: { time: exportedAt, file: "stdout", format },
      retained: marker.retained,
      lastVerified,
    })
    if (!verification.ok) {
      throw new Error(verification.reason ?? "snapshot verification failed")
    }
    return { snapshot, format, dryRun: false }
  }
  await writeExportMarker(backend, nodeId, {
    ...marker,
    lastExport: { time: exportedAt, file: "stdout", format },
    retained: marker.retained,
    ...(lastVerified === undefined ? {} : { lastVerified }),
  })
  return { snapshot, format, dryRun: false }
}

function snapshotFileName(directory: string, format: string, exportedAt: string): string {
  const stamp = exportedAt.replace(/[:.]/g, "-")
  const extension = format === "json" ? "json" : "md"
  return join(directory, `graph-${stamp}.${extension}`)
}

function doomedSnapshots(existing: readonly string[], keep: number): string[] {
  return keep > 0 ? existing.slice(0, Math.max(existing.length + 1 - keep, 0)) : []
}

async function writeDirectorySnapshot(
  directory: string,
  file: string,
  text: string,
  doomed: readonly string[],
): Promise<void> {
  await mkdir(directory, { recursive: true })
  await writeFile(file, text, { flag: "wx" })
  for (const name of doomed) {
    await unlink(join(directory, name))
    process.stdout.write(`deleted ${join(directory, name)}\n`)
  }
  process.stdout.write(`${file}\n`)
}

function retainedSnapshots(
  previous: { readonly retained: readonly string[] } | undefined,
  directory: string,
  doomed: readonly string[],
  file: string,
): string[] {
  const retained = (previous?.retained ?? []).filter(
    (path) => !doomed.some((name) => path === join(directory, name)),
  )
  if (!retained.includes(file)) {
    retained.push(file)
  }
  return retained
}

async function exportToDirectory(context: ExportDirectoryContext): Promise<ExportResult> {
  const { snapshot, text, format, exportedAt, backend, nodeId, dryRun, verify, out, keep } = context
  const existing = await snapshotNames(out, format)
  const file = snapshotFileName(out, format, exportedAt)
  const doomed = doomedSnapshots(existing, keep)
  if (dryRun) {
    for (const name of doomed) {
      process.stdout.write(`would delete ${join(out, name)}\n`)
    }
    process.stdout.write(`would write ${file}\n`)
    return { snapshot, file, format, dryRun: true }
  }
  await writeDirectorySnapshot(out, file, text, doomed)
  const previous = await readExportMarker(backend, nodeId)
  const retained = retainedSnapshots(previous, out, doomed, file)
  let lastVerified = previous?.lastVerified
  if (verify) {
    const verification = await verifySnapshotObject(snapshot)
    if (verification.ok && verification.verified) {
      lastVerified = verificationRecord(file, verification, "ok")
    } else {
      await writeExportMarker(backend, nodeId, {
        ...(previous ?? { retained }),
        lastExport: { time: exportedAt, file, format },
        retained,
        lastVerified: verificationRecord(file, verification, "failed"),
      })
      throw new Error(verification.reason ?? "snapshot verification failed")
    }
  }
  await writeExportMarker(backend, nodeId, {
    ...(previous ?? { retained }),
    lastExport: { time: exportedAt, file, format },
    retained,
    ...(lastVerified === undefined ? {} : { lastVerified }),
  })
  return { snapshot, file, format, dryRun: false }
}

export async function exportGraph(
  options: ExportOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ExportResult> {
  validateExportOptions(options)
  const format = options.format
  const config = loadConfig(env)
  const backend = createBackend(config, env)
  const graph = createMemoryGraph(env, backend)
  const view = await graph.readView()
  const operations = view.visibleOps
  const compacted = operations.some((op) => op.type === "shard.compact")
  const exportedAt = new Date().toISOString()
  const referenced = graph.referencedBlobsOfView(view)
  const snapshotBlobs = await collectSnapshotBlobs(graph, referenced, options.withBlobs)
  const snapshot = await graph.snapshot({
    exportedAt,
    scope: config.scope,
    blobHashes: referenced,
    ...(snapshotBlobs === undefined ? {} : { blobs: snapshotBlobs }),
  })
  const text =
    format === "json"
      ? `${escapeJsonForExport(JSON.stringify(snapshot, null, 2))}\n`
      : renderSnapshotMarkdown(snapshot, { operations, compacted })
  const context: ExportOutputContext = {
    snapshot,
    text,
    format,
    exportedAt,
    backend,
    nodeId: config.nodeId,
    dryRun: options.dryRun,
    verify: options.verify,
  }
  if (options.out === undefined) {
    return exportToStdout(context)
  }
  return exportToDirectory({ ...context, out: options.out, keep: options.keep })
}

interface PurgeTargetMatchers {
  readonly entityPurged: (name: string) => boolean
  readonly contentPurged: (content: string) => boolean
  readonly observationPurged: (entityName: string, content: string) => boolean
  readonly relationPurged: (from: string, to: string, relationType: string) => boolean
}

interface PurgeTargetFields {
  readonly entityName?: unknown
  readonly content?: unknown
  readonly from?: unknown
  readonly to?: unknown
  readonly relationType?: unknown
  readonly entities?: unknown
}

function entityContentTargetPurged(
  value: PurgeTargetFields,
  matchers: PurgeTargetMatchers,
): boolean {
  if (typeof value.entityName !== "string") {
    return false
  }
  if (matchers.entityPurged(value.entityName)) {
    return true
  }
  return (
    typeof value.content === "string" && matchers.observationPurged(value.entityName, value.content)
  )
}

function contentTargetPurged(value: PurgeTargetFields, matchers: PurgeTargetMatchers): boolean {
  return typeof value.content === "string" && matchers.contentPurged(value.content)
}

function endpointsTargetPurged(value: PurgeTargetFields, matchers: PurgeTargetMatchers): boolean {
  if (typeof value.from === "string" && matchers.entityPurged(value.from)) {
    return true
  }
  if (typeof value.to === "string" && matchers.entityPurged(value.to)) {
    return true
  }
  if (
    typeof value.from !== "string" ||
    typeof value.to !== "string" ||
    typeof value.relationType !== "string"
  ) {
    return false
  }
  return matchers.relationPurged(value.from, value.to, value.relationType)
}

function entitiesTargetPurged(value: PurgeTargetFields, matchers: PurgeTargetMatchers): boolean {
  return (
    Array.isArray(value.entities) &&
    value.entities.some((name) => typeof name === "string" && matchers.entityPurged(name))
  )
}

function targetPurged(target: unknown, matchers: PurgeTargetMatchers): boolean {
  if (!isRecord(target)) {
    return false
  }
  const value = target as PurgeTargetFields
  return (
    entityContentTargetPurged(value, matchers) ||
    contentTargetPurged(value, matchers) ||
    endpointsTargetPurged(value, matchers) ||
    entitiesTargetPurged(value, matchers)
  )
}

/** F18: scrub content matched by purge markers from a snapshot before restore/import. */
async function scrubSnapshotPurged(
  graph: MemoryGraph,
  snapshot: Snapshot,
): Promise<{ readonly snapshot: Snapshot; readonly removed: number }> {
  const liveMarkers = [...collectPurgeState(await graph.readOperations()).markers.values()].map(
    (marker) => marker.targets,
  )
  const snapshotMarkers = (snapshot.metadata.purgeMarkers ?? []).map((marker) => marker.targets)
  const targets = [...liveMarkers, ...snapshotMarkers]
  if (targets.length === 0) {
    return { snapshot, removed: 0 }
  }
  const matches = (kind: PurgeDigestKind, value: string): boolean =>
    targets.some((target) =>
      target.digests.some((digest) => purgeDigestMatches(digest, kind, value)),
    )
  let removed = 0
  const entityPurged = (name: string): boolean => matches("entityName", name)
  const contentPurged = (content: string): boolean => matches("content", content)
  const observationPurged = (entityName: string, content: string): boolean =>
    matches("observation", observationDigestValue(entityName, content)) ||
    matches("key", keyDigestValue(entityName, observationKeyToken(content))) ||
    contentPurged(content)
  const relationPurged = (from: string, to: string, relationType: string): boolean =>
    entityPurged(from) ||
    entityPurged(to) ||
    matches("relationKey", relationDigestValue(from, to, relationType))
  const removedEntities = new Set<string>()
  const entities = snapshot.graph.entities.flatMap((entity) => {
    if (entityPurged(entity.name)) {
      removed += 1
      removedEntities.add(entity.name)
      return []
    }
    const observations = entity.observations.filter((content) => {
      const purged = observationPurged(entity.name, content)
      if (purged) {
        removed += 1
      }
      return !purged
    })
    return [{ ...entity, observations }]
  })
  const relations = snapshot.graph.relations.filter((relation) => {
    const purged =
      removedEntities.has(relation.from) ||
      removedEntities.has(relation.to) ||
      relationPurged(relation.from, relation.to, relation.relationType)
    if (purged) {
      removed += 1
    }
    return !purged
  })
  const keptNames = new Set(entities.map((entity) => entity.name))
  const contentAlive = (entityName: string, content: string): boolean =>
    keptNames.has(entityName) &&
    (entities.find((entity) => entity.name === entityName)?.observations.includes(content) ?? false)
  const matchers: PurgeTargetMatchers = {
    entityPurged,
    contentPurged,
    observationPurged,
    relationPurged,
  }
  const annotations = snapshot.metadata.annotations.filter(
    (entry) =>
      contentAlive(entry.entityName, entry.content) &&
      (entry.source === undefined || (!entityPurged(entry.source) && !contentPurged(entry.source))),
  )
  const conflictSettles = (snapshot.metadata.conflictSettles ?? []).filter(
    (entry) => !targetPurged(entry.target, matchers) && !contentPurged(entry.value),
  )
  const metadata = {
    ...snapshot.metadata,
    annotations,
    confirmations: snapshot.metadata.confirmations.filter((entry) =>
      contentAlive(entry.entityName, entry.content),
    ),
    attachments: snapshot.metadata.attachments.filter((entry) =>
      contentAlive(entry.entityName, entry.content),
    ),
    clears: snapshot.metadata.clears.filter((entry) =>
      contentAlive(entry.entityName, entry.content),
    ),
    ...(snapshot.metadata.aliases === undefined
      ? {}
      : {
          aliases: snapshot.metadata.aliases.filter(
            (alias) =>
              !entityPurged(alias.alias) &&
              (alias.target === undefined || !entityPurged(alias.target)),
          ),
        }),
    ...(snapshot.metadata.conflictSettles === undefined ? {} : { conflictSettles }),
  }
  const metadataChanged =
    metadata.annotations.length !== snapshot.metadata.annotations.length ||
    metadata.confirmations.length !== snapshot.metadata.confirmations.length ||
    metadata.attachments.length !== snapshot.metadata.attachments.length ||
    metadata.clears.length !== snapshot.metadata.clears.length ||
    (metadata.aliases?.length ?? 0) !== (snapshot.metadata.aliases?.length ?? 0) ||
    (metadata.conflictSettles?.length ?? 0) !== (snapshot.metadata.conflictSettles?.length ?? 0)
  if (removed === 0 && !metadataChanged) {
    return { snapshot, removed: 0 }
  }
  const attachmentHashes = new Set(metadata.attachments.map((entry) => entry.hash))
  return {
    snapshot: {
      ...snapshot,
      graph: { entities, relations },
      metadata,
      ...(snapshot.blobHashes === undefined
        ? {}
        : { blobHashes: snapshot.blobHashes.filter((hash) => attachmentHashes.has(hash)) }),
      ...(snapshot.blobs === undefined
        ? {}
        : { blobs: snapshot.blobs.filter((blob) => attachmentHashes.has(blob.hash)) }),
    },
    removed,
  }
}

async function printRestorePlan(
  graph: MemoryGraph,
  snapshot: Snapshot,
  purgedSkipped: number,
): Promise<void> {
  const view = await graph.readView()
  const planned = planRestoreDrafts(view.graph, view.state, snapshot)
  printJson({ ...planned.report, purgedSkipped })
}

async function applyRestore(
  graph: MemoryGraph,
  file: string,
  snapshot: Snapshot,
  purgedSkipped: number,
  options: { readonly idempotencyKey?: string | undefined },
): Promise<void> {
  const report = await graph.restoreSnapshot(snapshot, {
    ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
    request: { action: "restore", file, snapshot: canonicalDigest(snapshot) },
  })
  process.stdout.write(
    `Restored ${file}: ${report.entitiesCreated} entities, ` +
      `${report.observationsAdded} observations, ${report.relationsCreated} relations, ` +
      `${report.metadataReplayed} metadata records.` +
      (purgedSkipped > 0 ? ` Purge view skipped ${purgedSkipped} operation(s).` : "") +
      "\n",
  )
}

/** Restore a versioned snapshot into this scope's one-off `<node>-restore` shard. */
export async function restoreFile(
  file: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  options: { readonly dryRun?: boolean; readonly idempotencyKey?: string } = {},
): Promise<void> {
  if (file === undefined) {
    throw new Error("usage: noonien restore <snapshot.json>")
  }
  if (file.endsWith(".md")) {
    throw new Error("restore accepts JSON snapshots only: Markdown is a human view, not restorable")
  }
  return withSharedStoreLock(env, () =>
    withAuthoringContext(cliAuthoring(), async () => {
      const snapshot = parseSnapshot(JSON.parse(await readFile(file, "utf8")))
      const effective = effectiveEnv(env)
      const config = loadConfig(effective)
      const backend = createBackend(config, env)
      const graph = new MemoryGraph(new ShardLog(backend, `${config.nodeId}-restore`), undefined, {
        env: effective,
        sourceEnv: env,
        scope: config.scope,
      })
      const scrubbed = await scrubSnapshotPurged(graph, snapshot)
      const effectiveSnapshot = scrubbed.snapshot
      if (options.dryRun === true) {
        await printRestorePlan(graph, effectiveSnapshot, scrubbed.removed)
        return
      }
      if (effectiveSnapshot.blobs !== undefined) {
        const store = new BlobStore(backend, blobLimitsFromEnv(env))
        await storeSnapshotBlobs(store, effectiveSnapshot.blobs)
      }
      await applyRestore(graph, file, effectiveSnapshot, scrubbed.removed, options)
    }),
  )
}

async function verifyBackup(
  file: string | undefined,
  json: boolean,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  if (file === undefined) {
    throw new Error("usage: noonien verify-backup <file>")
  }
  let result: {
    readonly ok: boolean
    readonly verified: boolean
    readonly digest?: string
    readonly reason?: string
  }
  if (file.endsWith(".md")) {
    result = { ok: false, verified: false, reason: "Markdown is not a restorable snapshot" }
  } else {
    try {
      const snapshot = parseSnapshot(JSON.parse(await readFile(file, "utf8")))
      result = await verifySnapshotObject(snapshot)
    } catch (error) {
      result = {
        ok: false,
        verified: false,
        reason: describe(error),
      }
    }
  }
  const output = { file, ...result }
  if (json) {
    printJson(output)
  } else if (result.ok && result.verified) {
    process.stdout.write(`verified ${file} (digest ${result.digest})\n`)
  } else if (result.ok && !result.verified) {
    process.stdout.write(`unverified ${file}: ${result.reason ?? "no digest"}\n`)
  } else {
    process.stdout.write(`FAILED ${file}: ${result.reason ?? "verification failed"}\n`)
  }
  // Record the verification result in this node's marker.
  if (!file.endsWith(".md")) {
    await withSharedStoreLock(env, async () => {
      const config = loadConfig(env)
      const backend = createBackend(config, env)
      const previous = await readExportMarker(backend, config.nodeId)
      await writeExportMarker(backend, config.nodeId, {
        ...(previous ?? { retained: [] }),
        ...(previous?.lastExport === undefined ? {} : { lastExport: previous.lastExport }),
        retained: previous?.retained ?? [],
        lastVerified: {
          time: new Date().toISOString(),
          file,
          digest: result.digest,
          result: result.ok && result.verified ? "ok" : result.ok ? "unverified" : "failed",
        },
      })
    })
  }
  return result.ok ? 0 : 1
}

/** The dated snapshots a directory already holds, oldest first, for one format. */
async function snapshotNames(directory: string, format: string): Promise<string[]> {
  const pattern = format === "json" ? /^graph-.*\.json$/ : /^graph-.*\.md$/
  try {
    const names = await readdir(directory)
    return names.filter((name) => pattern.test(name)).sort()
  } catch {
    return []
  }
}

/** The operator's numbers over the folded graph, as one screen or one JSON object. */
async function stats(json: boolean, health: boolean): Promise<void> {
  const graph = createMemoryGraph()
  const value = await graph.stats()
  if (health) {
    const { health: healthValue } = await diagnosticsFor(graph)
    if (json) {
      printJson({ ...value, health: healthValue })
    } else {
      process.stdout.write(
        `health: stale ${healthValue.staleEntities} · conflicts ${healthValue.openConflicts} · ` +
          `expired ${healthValue.expiredFacts} · ` +
          `unconfirmed ${healthValue.unconfirmed} · pendingPurges ${healthValue.pendingPurges} · ` +
          `pendingPurgeBlobs ${healthValue.pendingPurgeBlobs}\n`,
      )
    }
    return
  }
  if (json) {
    printJson(value)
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

type DoctorDiagnostics = Awaited<ReturnType<typeof doctorDiagnostics>>

function orphanRelationsLine(report: DoctorDiagnostics["report"]): string {
  const orphanRelations = report.orphanRelations
  return (
    `orphan relations ${orphanRelations.length}` +
    (orphanRelations.length > 0 ? ` (${orphanRelations.join("; ")})` : "")
  )
}

function incompleteTransactionsLine(report: DoctorDiagnostics["report"]): string {
  const entries = report.incompleteTransactions
  return (
    `incomplete transactions ${entries.length}` +
    (entries.length > 0
      ? ` (${entries
          .map((entry) => `${entry.node}/${entry.id}: ${entry.present}/${entry.count}`)
          .join("; ")})`
      : "")
  )
}

function idempotencyConflictsLine(report: DoctorDiagnostics["report"]): string {
  const entries = report.idempotencyConflicts
  return (
    `idempotency conflicts ${entries.length}` +
    (entries.length > 0
      ? ` (${entries
          .map((entry) => `${entry.key}: ${entry.losing.length} losing transaction(s)`)
          .join("; ")})`
      : "")
  )
}

function unmovedShardsLine(report: DoctorDiagnostics["report"]): string {
  const unmovedShards = report.unmovedShards
  return (
    `unmoved shards ${unmovedShards.length}` +
    (unmovedShards.length > 0 ? ` (${unmovedShards.join(", ")})` : "")
  )
}

function checkpointLine(report: DoctorDiagnostics["report"]): string {
  const checkpoint = report.checkpoint
  return (
    `checkpoint ${checkpoint.matches ? "matches" : (checkpoint.reason ?? "missing")}` +
    (checkpoint.ageMs === undefined ? "" : ` (age ${Math.round(checkpoint.ageMs / 1000)} s)`) +
    (checkpoint.sizeBytes === undefined ? "" : `, ${checkpoint.sizeBytes} bytes`)
  )
}

function doctorReportLines(
  report: DoctorDiagnostics["report"],
  health: DoctorDiagnostics["health"],
  warnings: readonly string[],
): string[] {
  return [
    `shards ${report.shards} · operations ${report.operations} · parse errors ${report.parseErrors} · torn lines ${report.tornLines}`,
    ...report.corruptLines.map(
      (entry) => `corrupt ${entry.shard}:${entry.line} ${JSON.stringify(entry.excerpt)}`,
    ),
    orphanRelationsLine(report),
    incompleteTransactionsLine(report),
    idempotencyConflictsLine(report),
    unmovedShardsLine(report),
    `hygiene findings ${health.hygiene}`,
    ...warnings.map((warning) => `warning: ${warning}`),
    `fold ${report.foldMilliseconds} ms`,
    checkpointLine(report),
    ...report.shardsDetail.map(
      (entry) =>
        `shard ${entry.name}: compaction generation ${entry.generation}` +
        (entry.lastCompactionAt === undefined ? "" : `, last compaction ${entry.lastCompactionAt}`),
    ),
  ]
}

/** Verify the store; the exit code is the answer a script reads. */
async function doctor(json: boolean): Promise<number> {
  const { report, health, warnings, defect } = await doctorDiagnostics()
  if (json) {
    printJson({
      ...report,
      hygiene: health.hygiene,
      warnings,
    })
  } else {
    process.stdout.write(`${doctorReportLines(report, health, warnings).join("\n")}\n`)
  }
  return defect ? 1 : 0
}

function replicaStoreFor(
  config: ReturnType<typeof loadConfig>,
  env: NodeJS.ProcessEnv,
  resolvedScopeDirectory: string,
): ReplicaStore {
  const rawBackend = new FileBackend(resolvedScopeDirectory)
  return new ReplicaStore(
    resolvedScopeDirectory,
    config.nodeId,
    undefined,
    config.keyFile === undefined
      ? rawBackend
      : new SealedBackend(rawBackend, loadSealingKey(config.keyFile, env), {
          scope: config.scope,
        }),
  )
}

function peerSeedAddresses(env: NodeJS.ProcessEnv): Map<string, string> {
  const seeds = new Map<string, string>()
  for (const seed of parseStaticPeers(env["NOONIEND_PEERS"] ?? "", DEFAULT_GOSSIP_PORT)) {
    if (seed.node !== undefined) {
      seeds.set(seed.node, seed.address)
    }
  }
  return seeds
}

async function resolvePullTls(env: NodeJS.ProcessEnv): Promise<ClientTls | undefined> {
  const certPath = nonEmptyTrimmed(env["NOONIEND_TLS_CERT"])
  const keyPath = nonEmptyTrimmed(env["NOONIEND_TLS_KEY"])
  const tlsPolicy = tlsPolicyFromEnv(env, "NOONIEND_TLS", "daemon.tls")
  if ((certPath === undefined) !== (keyPath === undefined)) {
    throw new Error(
      "repair --pull-replicas requires both daemon.tls.cert and daemon.tls.key (or neither)",
    )
  }
  if (certPath === undefined || keyPath === undefined) {
    return undefined
  }
  const caPath = nonEmptyTrimmed(env["NOONIEND_TLS_CA"])
  const credentials = await loadTlsCredentials(
    {
      cert: certPath,
      key: keyPath,
      ...(caPath === undefined ? {} : { ca: caPath }),
    },
    env,
  )
  return {
    ...credentials,
    ca: credentials.ca,
    rejectUnauthorized: true,
    minVersion: tlsPolicy.minVersion,
    ...(tlsPolicy.ciphers === undefined ? {} : { ciphers: tlsPolicy.ciphers }),
  }
}

async function fetchReplicaOperations(
  transport: HttpTransport,
  node: string,
  scope: string,
): Promise<readonly Operation[]> {
  if (transport.snapshot !== undefined) {
    return transport
      .snapshot(node, scope)
      .then((snapshot) => snapshot.ops)
      .catch(() => transport.opsAfter(node, -1, scope))
  }
  return transport.opsAfter(node, -1, scope)
}

/**
 * F12 `repair --pull-replicas`: re-pull a corrupt foreign replica in full from its
 * owner using the daemon's TLS material and static seed list. Never rewrites the
 * replica locally from partial data.
 */
export async function pullCorruptReplicas(source: NodeJS.ProcessEnv): Promise<{
  readonly pulled: readonly { readonly shard: string; readonly ops: number }[]
  readonly skipped: readonly { readonly shard: string; readonly reason: string }[]
}> {
  const env = effectiveEnv(source)
  const config = loadConfig(env)
  if (config.backend !== "file") {
    throw new Error("repair --pull-replicas requires the file backend")
  }
  const resolvedScopeDirectory = scopeDirectory(config.directory, config.scope)
  const replica = replicaStoreFor(config, env, resolvedScopeDirectory)
  const corrupt = (await replica.corruptShards()).filter(
    (node) => !isOwnShardNode(config.nodeId, node),
  )
  if (corrupt.length === 0) {
    return { pulled: [], skipped: [] }
  }
  const seeds = peerSeedAddresses(env)
  const tls = await resolvePullTls(env)
  const pulled: { shard: string; ops: number }[] = []
  const skipped: { shard: string; reason: string }[] = []
  for (const node of corrupt) {
    const address = seeds.get(node)
    if (address === undefined) {
      skipped.push({
        shard: node,
        reason: "owner address is not in daemon.peers (static node@host:port seeds)",
      })
      continue
    }
    try {
      const transport = new HttpTransport(address, tls)
      const ops = await fetchReplicaOperations(transport, node, config.scope)
      await replica.replace(node, [...ops])
      pulled.push({ shard: node, ops: ops.length })
    } catch (error) {
      skipped.push({
        shard: node,
        reason: describe(error),
      })
    }
  }
  return { pulled, skipped }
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
 * (`gc: true`), because there is no per-peer knowledge to gate on: a peer that is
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
  return withSharedStoreLock(env, async () => {
    const config = loadConfig(env)
    const log = createShardLog(env)
    await applyPendingPurgeMarkers(env).catch(() => undefined)
    await enforceRetentionForGraph(createMemoryGraph(env), env).catch(() => undefined)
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
  })
}

/** One line per pruned import shard, written for the operator. */
function pruneLine({ shard, result }: PrunedImport): string {
  return result.dropped === 0
    ? `Pruned ${shard}: nothing to drop.`
    : `Pruned ${shard}: dropped ${result.dropped} shadowed operation(s).`
}

/** Whether an operation names the entity, for status --entity reachability. */
function opTouchesEntity(op: Operation, name: string): boolean {
  return namesIn(op).includes(name)
}

let activeCliSession: string | undefined

function cliAuthoring(): AuthoringContext {
  return {
    actor: cliActor(),
    ...(activeCliSession === undefined ? {} : { session: activeCliSession }),
  }
}

/** Write controls for the alias mutations (`--dry-run`, `--idempotency-key`). */
function cliWriteOptions(
  values: {
    readonly "dry-run"?: boolean | undefined
    readonly "idempotency-key"?: string | undefined
  },
  request: unknown,
): {
  readonly dryRun?: boolean
  readonly idempotencyKey?: string
  readonly request: unknown
} {
  const key = nonEmptyTrimmed(values["idempotency-key"])
  return {
    ...(values["dry-run"] === true ? { dryRun: true } : {}),
    ...(key === undefined ? {} : { idempotencyKey: key }),
    request,
  }
}

function parseCliArgs(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      out: { type: "string" },
      keep: { type: "string" },
      json: { type: "boolean" },
      "dry-run": { type: "boolean" },
      force: { type: "boolean" },
      print: { type: "boolean" },
      client: { type: "string" },
      transport: { type: "string" },
      days: { type: "string" },
      check: { type: "boolean" },
      format: { type: "string" },
      verify: { type: "boolean" },
      "with-blobs": { type: "boolean" },
      apply: { type: "boolean" },
      status: { type: "boolean" },
      health: { type: "boolean" },
      session: { type: "string" },
      to: { type: "string" },
      entity: { type: "string" },
      since: { type: "string" },
      node: { type: "string" },
      "pull-replicas": { type: "boolean" },
      "new-key-file": { type: "string" },
      "idempotency-key": { type: "string" },
    },
  })
}

type CliValues = ReturnType<typeof parseCliArgs>["values"]
type CliHandler = (values: CliValues, rest: string[]) => Promise<void>

function showCliHelp(
  values: CliValues,
  command: string | undefined,
  rest: readonly string[],
): void {
  const topic = command === "help" ? rest[0] : values.help === true ? command : undefined
  if (topic === undefined || topic === "" || topic === "help") {
    process.stdout.write(HELP)
    return
  }
  const text = cliCommandHelp(topic)
  if (text === undefined) {
    throw new Error(`Unknown command: ${topic}`)
  }
  process.stdout.write(text)
}

function validateDryRunSupport(command: string, subcommand: string | undefined): void {
  const supported =
    ["setup", "restore", "forget", "export", "revert"].includes(command) ||
    (command === "alias" && (subcommand === "add" || subcommand === "remove")) ||
    ((command === "blob" || command === "blobs") && subcommand === "gc")
  if (!supported) {
    throw new Error(
      `--dry-run is not supported by ${command}${subcommand === undefined ? "" : ` ${subcommand}`}`,
    )
  }
}

function validateIdempotencySupport(command: string, subcommand: string | undefined): void {
  const supported =
    command === "restore" ||
    command === "revert" ||
    (command === "alias" && (subcommand === "add" || subcommand === "remove"))
  if (!supported) {
    throw new Error(
      `--idempotency-key is not supported by ${command}${subcommand === undefined ? "" : ` ${subcommand}`}`,
    )
  }
}

function validateTransportOption(command: string): void {
  if (command === "serve") {
    throw new Error(
      "--transport is not supported by serve; use server-noonien --transport streamable-http for HTTP",
    )
  }
  throw new Error(`--transport is not supported by ${command}`)
}

function validateCliOptions(command: string, rest: readonly string[], values: CliValues): void {
  if (values.apply === true && values["dry-run"] === true) {
    throw new Error("--apply and --dry-run are mutually exclusive")
  }
  if (values["dry-run"] === true) {
    validateDryRunSupport(command, rest[0])
  }
  if (values["idempotency-key"] !== undefined) {
    validateIdempotencySupport(command, rest[0])
  }
  if (values.transport !== undefined && command !== "setup") {
    validateTransportOption(command)
  }
}

async function printForgetStatus(json: boolean): Promise<void> {
  const status = await forgetStatusFor(process.env)
  if (json) {
    printJson(status)
    return
  }
  const lines = status.markers.map((marker) => {
    const ack =
      marker.markerAckStatus === "complete"
        ? "ack complete"
        : `ack pending${marker.pendingNodes.length > 0 ? `: ${marker.pendingNodes.join(", ")}` : ""}`
    const blobs =
      marker.pendingBlobs.length === 0
        ? "blobs complete"
        : `blobs deferred: ${marker.pendingBlobs.length} hash(es)` +
          (marker.pendingBlobAgeMs === undefined
            ? ""
            : `, age ${Math.round(marker.pendingBlobAgeMs / 1000)} s / grace ${Math.round(marker.blobGraceMs / 1000)} s`)
    return `${marker.markerId}: ${marker.status} (marker ${ack}; ${blobs})`
  })
  process.stdout.write(`${lines.length === 0 ? "No purge markers.\n" : `${lines.join("\n")}\n`}`)
}

async function handleForgetCommand(values: CliValues, rest: string[]): Promise<void> {
  if (values.status === true) {
    await printForgetStatus(values.json === true)
    return
  }
  if (rest.length === 0) {
    throw new Error("usage: noonien forget <target…> [--apply] | --status")
  }
  const targets = rest.map(parseForgetTarget)
  if (values.apply !== true) {
    process.stdout.write(
      `Would purge ${targets.length} target(s): ${rest.join(", ")}. Pass --apply to write the purge marker.\n`,
    )
    return
  }
  const report = await withSharedStoreLock(process.env, () =>
    withAuthoringContext(cliAuthoring(), () => applyForget(process.env, targets)),
  )
  if (values.json === true) {
    const { targetLabels, ...restReport } = report
    void targetLabels
    printJson(restReport)
  } else {
    process.stdout.write(
      `Forgot ${report.opIds} operation(s) and ${report.digests} digest target(s) for ` +
        `${report.targetLabels.join(", ")}: scrubbed ${report.scrubbed}, redacted ${report.redacted}, ` +
        `marker ${report.markerId} status ${report.status}` +
        (report.pendingNodes.length > 0 ? ` (pending: ${report.pendingNodes.join(", ")})` : "") +
        (report.pendingBlobs.length > 0 ? ` (deferred blobs: ${report.pendingBlobs.length})` : "") +
        "\n",
    )
    for (const warning of report.warnings) {
      process.stderr.write(`warning: ${warning}\n`)
    }
  }
}

async function handleReviewCommand(values: CliValues): Promise<void> {
  const days = reviewDays(values.days)
  const graph = createMemoryGraph()
  const report = await graph.review({ days })
  if (values.json === true) {
    printJson(report)
    return
  }
  const lines = report.items.map((item) => {
    const target =
      item.element ??
      (item.content === undefined
        ? (item.entityName ?? "")
        : `${item.entityName ?? ""}: ${JSON.stringify(item.content)}`)
    return `${item.kind} ${target} — ${item.reason}`
  })
  process.stdout.write(
    `${lines.length === 0 ? `Nothing to review (window ${days} days).\n` : `${lines.join("\n")}\n`}`,
  )
}

type UpgradeReport = Awaited<ReturnType<typeof upgradeStore>>

function upgradeReportLines(report: UpgradeReport): string[] {
  const configFile = report.configFile
  const configStatus =
    configFile.path === ""
      ? "config file disabled"
      : `config file ${configFile.path} (${
          configFile.created ? "created" : configFile.exists ? "present" : "missing"
        })`
  return [
    `scope ${report.scope}: checked ${report.checked.shards} shards, ` +
      `${report.checked.stateObjects} state objects, ${report.checked.configObjects} config objects`,
    report.created.length === 0 ? "created nothing" : `created ${report.created.join(", ")}`,
    configStatus,
  ]
}

async function handleUpgradeCommand(values: CliValues): Promise<void> {
  const report = await upgradeStore(process.env, { check: values.check === true })
  if (values.json === true) {
    printJson(report)
    return
  }
  process.stdout.write(`${upgradeReportLines(report).join("\n")}\n`)
}

async function handleCompactCommand(): Promise<void> {
  const { shard, result, reason, imports } = await withAuthoringContext(cliAuthoring(), () =>
    compactShard(),
  )
  const lines = [
    `Compacted ${shard}: ${result.before} -> ${result.after} operations (${result.frozen} frozen).`,
    ...(reason === undefined ? [] : [`Tombstones kept — ${reason}.`]),
    ...imports.map(pruneLine),
  ]
  process.stdout.write(`${lines.join("\n")}\n`)
}

async function handleRepairCommand(values: CliValues): Promise<void> {
  const pull = values["pull-replicas"] === true
  const { report, pulled } = await withSharedStoreLock(process.env, async () => {
    const report = await withAuthoringContext(cliAuthoring(), () =>
      repairShards(process.env, { lock: false }),
    )
    const pulled = pull ? await pullCorruptReplicas(process.env) : { pulled: [], skipped: [] }
    return { report, pulled }
  })
  if (values.json === true) {
    printJson({ ...report, replicas: pulled })
    return
  }
  const lines = report.shards.map((entry) =>
    entry.rewritten
      ? `${entry.shard}: quarantined ${entry.quarantined} corrupt line(s) and rewrote cleanly`
      : `${entry.shard}: clean`,
  )
  for (const entry of pulled.pulled) {
    lines.push(`re-pulled ${entry.shard}: ${entry.ops} operation(s) from its owner`)
  }
  for (const entry of pulled.skipped) {
    lines.push(`left ${entry.shard}: ${entry.reason}`)
  }
  process.stdout.write(`${lines.length === 0 ? "No authored shards.\n" : `${lines.join("\n")}\n`}`)
}

async function aliasAdd(
  graph: MemoryGraph,
  alias: string | undefined,
  target: string | undefined,
  values: CliValues,
): Promise<void> {
  if (alias === undefined || target === undefined) {
    throw new Error("usage: noonien alias add <retired-name> <target-name>")
  }
  const current = await graph.readGraph()
  if (current.entities.some((entity) => entity.name === alias)) {
    throw new Error(`refusing to alias present entity ${JSON.stringify(alias)}`)
  }
  if (!current.entities.some((entity) => entity.name === target)) {
    throw new Error(`alias target ${JSON.stringify(target)} does not exist`)
  }
  await graph.appendDrafts(
    [{ type: "entity.alias", alias, target }],
    cliWriteOptions(values, { command: "alias", sub: "add", alias, target }),
  )
  process.stdout.write(
    `${values["dry-run"] === true ? "would add alias" : "alias"} ${alias} -> ${target}\n`,
  )
}

async function aliasRemove(
  graph: MemoryGraph,
  alias: string | undefined,
  values: CliValues,
): Promise<void> {
  if (alias === undefined) {
    throw new Error("usage: noonien alias remove <alias>")
  }
  await graph.appendDrafts(
    [{ type: "entity.alias.remove", alias }],
    cliWriteOptions(values, { command: "alias", sub: "remove", alias }),
  )
  process.stdout.write(
    `${values["dry-run"] === true ? "would remove alias" : "removed alias"} ${alias}\n`,
  )
}

async function aliasList(graph: MemoryGraph, json: boolean): Promise<void> {
  const aliases = await graph.aliasList()
  if (json) {
    printJson({ aliases })
    return
  }
  process.stdout.write(
    `${aliases.length === 0 ? "No aliases.\n" : `${aliases.map((entry) => `${entry.alias} -> ${entry.target ?? "?"}${entry.dangling ? " (dangling)" : ""}`).join("\n")}\n`}`,
  )
}

async function runAliasSubcommand(
  sub: string | undefined,
  args: readonly string[],
  values: CliValues,
  graph: MemoryGraph,
): Promise<void> {
  if (sub === "add") {
    await aliasAdd(graph, args[0], args[1], values)
    return
  }
  if (sub === "remove") {
    await aliasRemove(graph, args[0], values)
    return
  }
  if (sub === "list" || sub === undefined) {
    await aliasList(graph, values.json === true)
    return
  }
  throw new Error(`unknown alias command ${JSON.stringify(sub)}`)
}

async function handleAliasCommand(values: CliValues, rest: string[]): Promise<void> {
  const [sub, ...args] = rest
  await withSharedStoreLock(process.env, () =>
    withAuthoringContext(cliAuthoring(), async () => {
      const graph = createMemoryGraph()
      await runAliasSubcommand(sub, args, values, graph)
    }),
  )
}

async function handleAuditCommand(values: CliValues): Promise<void> {
  const graph = createMemoryGraph()
  const ops = await graph.readOperations()
  const sinceMs = values.since === undefined ? undefined : parseIsoTimestamp(values.since)
  if (values.since !== undefined && sinceMs === undefined) {
    throw new Error(`--since must be an ISO-8601 timestamp, got ${JSON.stringify(values.since)}`)
  }
  const since = sinceMs === undefined ? undefined : new Date(sinceMs)
  const entries = auditTrail(ops, {
    ...(since === undefined ? {} : { since }),
    ...(values.session === undefined ? {} : { session: values.session }),
  })
  if (values.json === true) {
    printJson({ entries })
    return
  }
  process.stdout.write(
    `${entries
      .map(
        (entry) =>
          `${entry.ts} ${entry.node} ${entry.type} ${entry.kind}` +
          (entry.actor === undefined ? "" : ` actor=${JSON.stringify(entry.actor)}`) +
          (entry.session === undefined ? "" : ` session=${entry.session}`),
      )
      .join("\n")}${entries.length === 0 ? "" : "\n"}`,
  )
}

function validateRevertSelection(values: CliValues): void {
  if (values.session !== undefined && (values.entity !== undefined || values.to !== undefined)) {
    throw new Error("revert accepts either --entity/--to or --session, not both")
  }
  if (values.node !== undefined && values.session === undefined) {
    throw new Error("revert --node requires --session <id>")
  }
}

async function planRevert(
  graph: MemoryGraph,
  values: CliValues,
  apply: boolean,
): Promise<RevertReport> {
  const key = nonEmptyTrimmed(values["idempotency-key"])
  const runRevert = <T>(request: unknown, action: () => Promise<T>): Promise<T> =>
    key === undefined
      ? action()
      : graph.runWrite(
          {
            idempotencyKey: key,
            ...(apply ? {} : { dryRun: true }),
            request: { command: "revert", ...((request ?? {}) as object) },
          },
          action,
        )
  if (values.session !== undefined) {
    const session = values.session
    return runRevert(
      {
        session,
        ...(values.node === undefined ? {} : { node: values.node }),
      },
      () =>
        revertSession(graph, session, {
          ...(values.node === undefined ? {} : { node: values.node }),
          apply,
        }),
    )
  }
  if (values.entity !== undefined) {
    const entity = values.entity
    if (values.to === undefined) {
      throw new Error("revert --entity requires --to <version|ISO>")
    }
    const to = values.to.includes("|") ? { version: values.to } : { iso: values.to }
    return runRevert({ entity, to }, () => revertEntity(graph, entity, to, { apply }))
  }
  throw new Error("revert requires --entity <name> --to <version|ISO> or --session <id>")
}

function printRevertReport(report: RevertReport, json: boolean): void {
  if (json) {
    printJson(report)
    return
  }
  process.stdout.write(
    `${report.applied ? "reverted" : report.changed ? "would revert" : "nothing to revert"}: ` +
      `${report.elements.length} element(s)` +
      (report.nonInvertible.length > 0
        ? `; non-invertible: ${report.nonInvertible.join(", ")}`
        : "") +
      (report.skipped.length > 0 ? `; skipped: ${report.skipped.join(", ")}` : "") +
      "\n",
  )
}

async function handleRevertCommand(values: CliValues): Promise<void> {
  validateRevertSelection(values)
  const graph = createMemoryGraph()
  const apply = values.apply === true
  const report = await withSharedStoreLock(process.env, () =>
    withAuthoringContext(cliAuthoring(), () => planRevert(graph, values, apply)),
  )
  printRevertReport(report, values.json === true)
  if (report.changed && !report.applied) {
    process.exitCode = 1
  }
}

async function entityReachability(
  graph: MemoryGraph,
  entity: string,
  sync: Awaited<ReturnType<typeof fetchLocalSync>>,
): Promise<unknown> {
  const ops = visibleOperations(await graph.readOperations()).visible
  const newest = ops
    .filter((op) => op.type !== "shard.compact" && opTouchesEntity(op, entity))
    .sort((left, right) => compareOperations(right, left))[0]
  const author = newest?.node
  const seq = newest?.seq
  return {
    entity,
    operation: newest === undefined ? undefined : { id: newest.id, node: author, seq },
    peers:
      author === undefined || seq === undefined || sync === undefined
        ? []
        : sync.peers
            .filter((peer) => (peer.shards[author]?.ackedSeq ?? -1) >= seq)
            .map((peer) => peer.node),
  }
}

async function handleStatusCommand(values: CliValues): Promise<void> {
  const graph = createMemoryGraph()
  const { health } = await diagnosticsFor(graph)
  const sync = await fetchLocalSync(process.env)
  const entity = values.entity
  const reachability =
    entity === undefined ? undefined : await entityReachability(graph, entity, sync)
  const payload = {
    node: graph.nodeId,
    scope: graph.scope,
    cost: health.cost,
    warnings: health.warnings,
    mesh: {
      available: sync !== undefined,
      ...(sync === undefined
        ? {
            fallback: health.mesh.store ?? {
              shards: [],
              watermarks: {},
              lastMutation: undefined,
            },
            blockers: health.mesh.blockers,
          }
        : {
            peers: sync.peers,
            watermark: sync.watermark,
            blockers: sync.blockers,
          }),
    },
    ...(reachability === undefined ? {} : { reachability }),
  }
  printJson(payload)
}

async function handleQuotaCommand(values: CliValues): Promise<void> {
  const value = await quotaUsage(createMemoryGraph())
  if (values.json === true) {
    printJson(value)
    return
  }
  process.stdout.write(
    `scope ${value.scope}: entities ${value.entities}, relations ${value.relations}, ` +
      `observations ${value.observations}, bytes ${value.bytes}, ops/window ${value.opsWindow}\n` +
      (value.overQuota.length > 0 ? `over quota: ${value.overQuota.join("; ")}\n` : "") +
      (value.warnings.length > 0 ? `warnings: ${value.warnings.join("; ")}\n` : ""),
  )
}

async function blobGet(
  store: BlobStore,
  hash: string | undefined,
  out: string | undefined,
): Promise<void> {
  if (hash === undefined) {
    throw new Error("usage: noonien blob get <hash> [--out <file>]")
  }
  const blob = await store.get(hash)
  if (blob === undefined) {
    throw new Error(`blob ${hash} not found`)
  }
  if (out !== undefined) {
    await writeFile(out, blob.bytes)
    process.stdout.write(`${out}\n`)
  } else {
    process.stdout.write(`${Buffer.from(blob.bytes).toString("base64")}\n`)
  }
}

async function blobList(store: BlobStore, json: boolean): Promise<void> {
  const blobs = await store.list()
  if (json) {
    printJson({ blobs })
    return
  }
  process.stdout.write(
    `${blobs.map((blob) => `${blob.hash} ${blob.size} ${blob.mime}${blob.name === undefined ? "" : ` ${blob.name}`}`).join("\n")}${blobs.length === 0 ? "" : "\n"}`,
  )
}

async function blobGc(
  store: BlobStore,
  config: ReturnType<typeof loadConfig>,
  backend: ReturnType<typeof createBackend>,
  dryRun: boolean,
): Promise<void> {
  const graph = createMemoryGraph()
  const referenced = new Set(await graph.referencedBlobs())
  if (config.backend === "file") {
    const decision = await collectionDecision(config, new ShardLog(backend, config.nodeId))
    if (!decision.allowed) {
      throw new Error(`blob gc refuses orphan collection on a file store — ${decision.reason}`)
    }
  }
  const removed = await store.collect(referenced, { dryRun })
  process.stdout.write(
    `${removed.length} blob(s) ${dryRun ? "would be collected" : "collected"}${removed.length > 0 ? `: ${removed.join(", ")}` : ""}\n`,
  )
}

async function runBlobSubcommand(
  sub: string | undefined,
  args: readonly string[],
  values: CliValues,
): Promise<void> {
  const config = loadConfig(process.env)
  const backend = createBackend(config, process.env)
  const store = new BlobStore(backend, blobLimitsFromEnv(process.env))
  if (sub === "get") {
    await blobGet(store, args[0], values.out)
    return
  }
  if (sub === "list") {
    await blobList(store, values.json === true)
    return
  }
  if (sub === "gc") {
    await blobGc(store, config, backend, values["dry-run"] === true)
    return
  }
  throw new Error("usage: noonien blob get|list|gc")
}

async function handleBlobCommand(values: CliValues, rest: string[]): Promise<void> {
  const [sub, ...args] = rest
  await withSharedStoreLock(process.env, () => runBlobSubcommand(sub, args, values))
}

async function handleResealCommand(values: CliValues): Promise<void> {
  const newKeyFile = values["new-key-file"]
  if (newKeyFile === undefined) {
    throw new Error("usage: noonien reseal --new-key-file <path>")
  }
  const config = loadConfig(process.env)
  if (config.keyFile === undefined) {
    throw new Error(
      "reseal requires keyFile in the settings file (set it to the key when sealing a plaintext store)",
    )
  }
  const lock =
    config.backend === "file"
      ? await acquireStoreLock(config.directory, "exclusive", { waitMs: 0 })
      : undefined
  try {
    const oldKey = loadSealingKey(config.keyFile)
    const nextKey = loadSealingKey(newKeyFile)
    const root = createRootBackend(config)
    const scopes = new Set<string>(["default", config.scope])
    for (const object of await root.listObjects("scopes/")) {
      const segments = object.key.split("/")
      if (segments[0] === "scopes" && segments[1] !== undefined && isSafeNodeId(segments[1])) {
        scopes.add(segments[1])
      }
    }
    let shards = 0
    let objects = 0
    for (const scope of [...scopes].sort()) {
      const sealed = new SealedBackend(root.scoped(scope), oldKey, { scope })
      const result = await sealed.reseal(nextKey)
      shards += result.shards
      objects += result.objects
    }
    const peerFiles =
      config.backend === "file"
        ? await resealPeerKnowledgeFiles(config.directory, oldKey, nextKey)
        : 0
    process.stdout.write(
      `resealed ${shards} shard(s), ${objects} object(s) and ${peerFiles} peer knowledge file(s) from ${oldKey.kid} to ${nextKey.kid}\n`,
    )
  } finally {
    await lock?.release()
  }
}

async function handleRestoreCommand(values: CliValues, rest: string[]): Promise<void> {
  const idempotencyKey = nonEmptyTrimmed(values["idempotency-key"])
  await restoreFile(rest[0], process.env, {
    dryRun: values["dry-run"] === true,
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  })
}

async function handleExportCommand(values: CliValues): Promise<void> {
  await withSharedStoreLock(process.env, () =>
    withAuthoringContext(cliAuthoring(), () =>
      exportGraph({
        out: values.out,
        keep: exportKeep(values.keep),
        dryRun: values["dry-run"] === true,
        format: values.format ?? "json",
        verify: values.verify === true,
        withBlobs: values["with-blobs"] === true,
      }),
    ),
  )
}

const CLI_HANDLERS: Readonly<Record<string, CliHandler>> = {
  serve: async () => {
    await runStdioServer()
  },
  import: async (_values, rest) => {
    await importFile(rest[0])
  },
  setup: async (values) => {
    await runSetup({
      client: values.client,
      dryRun: values["dry-run"] === true,
      force: values.force === true,
      print: values.print === true,
      transport: values.transport,
    })
  },
  restore: handleRestoreCommand,
  forget: handleForgetCommand,
  "verify-backup": async (values, rest) => {
    process.exitCode = await verifyBackup(rest[0], values.json === true)
  },
  export: handleExportCommand,
  stats: async (values) => {
    await stats(values.json === true, values.health === true)
  },
  review: handleReviewCommand,
  doctor: async (values) => {
    process.exitCode = await doctor(values.json === true)
  },
  upgrade: handleUpgradeCommand,
  compact: handleCompactCommand,
  repair: handleRepairCommand,
  alias: handleAliasCommand,
  audit: handleAuditCommand,
  revert: handleRevertCommand,
  status: handleStatusCommand,
  quota: handleQuotaCommand,
  blob: handleBlobCommand,
  blobs: handleBlobCommand,
  reseal: handleResealCommand,
}

/** Every command name routed by runCli, including the documented `blobs` alias. */
export const CLI_COMMAND_NAMES: readonly string[] = Object.keys(CLI_HANDLERS)

export async function runCli(
  argv: string[],
  options: { readonly allowDefaultPath?: boolean } = {},
): Promise<void> {
  const { values, positionals } = parseCliArgs(argv)
  if (values.version === true) {
    process.stdout.write(`${PACKAGE.name} ${PACKAGE.version}\n`)
    return
  }
  const [command, ...rest] = positionals
  if (values.help === true || command === undefined || command === "help") {
    showCliHelp(values, command, rest)
    return
  }
  validateCliOptions(command, rest, values)
  migrateLegacySettings(process.env, {
    allowDefaultPath: options.allowDefaultPath === true,
  })
  const previousCliSession = activeCliSession
  const explicitSession = nonEmptyTrimmed(values.session)
  activeCliSession =
    command === "revert" && explicitSession !== undefined
      ? randomUUID()
      : (explicitSession ?? randomUUID())
  try {
    const handler = CLI_HANDLERS[command]
    if (handler === undefined) {
      throw new Error(`Unknown command: ${command}`)
    }
    await handler(values, rest)
  } finally {
    activeCliSession = previousCliSession
  }
}
