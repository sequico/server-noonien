// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { runCli, verifySnapshotObject } from "../src/cli.js"
import { createMemoryGraph } from "../src/config.js"
import { readExportMarker } from "../src/export-store.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { purgeDigest } from "../src/graph/purge.js"
import {
  parseSnapshot,
  renderSnapshotMarkdown,
  SUPPORTED_SNAPSHOT_VERSIONS,
  snapshotFoldDigest,
} from "../src/snapshot.js"
import { acquireStoreLock } from "../src/store/lock.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { op } from "./support/operations.js"
import { ownValue } from "./support/properties.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-export-")
  directories.push(directory)
  return directory
}

async function captureStdout(task: () => Promise<void>): Promise<string> {
  const chunks: string[] = []
  const original = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
    return true
  }) as typeof process.stdout.write
  try {
    await task()
  } finally {
    process.stdout.write = original
  }
  return chunks.join("")
}

async function withEnv<T>(patch: NodeJS.ProcessEnv, task: () => Promise<T>): Promise<T> {
  const previous = new Map<string, string | undefined>()
  const isolated = { NOONIEN_CONFIG_FILE: "", ...patch }
  for (const [key, value] of Object.entries(isolated)) {
    previous.set(key, process.env[key])
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
  try {
    return await task()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

async function richGraph(env: NodeJS.ProcessEnv): Promise<{
  graph: MemoryGraph
  blobHash: string
  snapshot: Awaited<ReturnType<MemoryGraph["snapshot"]>>
}> {
  const graph = createMemoryGraph(env)
  await graph.createEntities([
    { name: "Ada", entityType: "person", observations: [] },
    { name: "Bob", entityType: "person", observations: [] },
  ])
  await graph.createRelations([{ from: "Ada", to: "Bob", relationType: "knows" }])
  await graph.setObservations([
    {
      entityName: "Ada",
      key: "role",
      value: "analyst",
      source: "web",
      expiresAt: "2030-01-01T00:00:00.000Z",
    },
  ])
  await graph.setObservations([{ entityName: "Ada", key: "role", value: "analyst", confirm: true }])
  const store = graph.blobStore()
  if (store === undefined) {
    throw new Error("expected a store backend")
  }
  const blob = await store.put(new TextEncoder().encode("hello blob"), "text/plain", "note.txt")
  await graph.attachBlob({
    entityName: "Ada",
    content: "role: analyst",
    hash: blob.hash,
    mime: blob.mime,
    name: "note.txt",
  })
  await graph.updateEntities([{ name: "Ada", newName: "Grace" }])
  await graph.appendDrafts([
    {
      type: "conflict.settle",
      target: { entityName: "Grace" },
      present: true,
      value: "",
    },
    {
      type: "purge.marker",
      markerId: "dummy-marker",
      targets: { opIds: [], digests: [] },
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    {
      type: "purge.ack",
      markerId: "dummy-marker",
      ackingNode: "n1",
      shards: {},
      blobs: [],
    },
  ])
  const snapshot = await graph.snapshot({
    exportedAt: "2026-02-01T00:00:00.000Z",
    blobs: [
      {
        hash: blob.hash,
        mime: blob.mime,
        ...(blob.name === undefined ? {} : { name: blob.name }),
        data: Buffer.from("hello blob").toString("base64"),
      },
    ],
  })
  return { graph, blobHash: blob.hash, snapshot }
}

describe("F15/F31 versioned export, restore and verified backup", () => {
  it("exports format, version, digest and every metadata side map", async () => {
    const directory = await tempDirectory()
    const { snapshot } = await richGraph({ NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" })
    expect(snapshot.format).toBe("noonien-snapshot")
    expect(snapshot.formatVersion).toBe(1)
    expect(SUPPORTED_SNAPSHOT_VERSIONS).toContain(snapshot.formatVersion)
    expect(snapshot.foldDigest).toBe(snapshotFoldDigest(snapshot))
    expect(
      snapshot.metadata.annotations.some(
        (entry) => entry.entityName === "Grace" && entry.source === "web",
      ),
    ).toBe(true)
    expect(snapshot.metadata.confirmations.some((entry) => entry.entityName === "Grace")).toBe(true)
    expect(snapshot.metadata.attachments.some((entry) => entry.entityName === "Grace")).toBe(true)
    expect(snapshot.metadata.aliases?.length).toBeGreaterThan(0)
    expect(snapshot.metadata.conflictSettles).toHaveLength(1)
    expect(snapshot.metadata.purgeMarkers).toHaveLength(1)
    expect(snapshot.metadata.purgeAcks).toHaveLength(1)
    expect(snapshot.blobs).toHaveLength(1)
  })

  it("restores into another node/time with the same digest and round-trips parseSnapshot", async () => {
    const directory = await tempDirectory()
    const { snapshot } = await richGraph({ NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" })
    const parsed = parseSnapshot(JSON.parse(JSON.stringify(snapshot)))
    expect(parsed.foldDigest).toBe(snapshot.foldDigest)
    const restored = new MemoryGraph(new ShardLog(new MemoryBackend(), "other"))
    await restored.restoreSnapshot(parsed)
    const again = await restored.snapshot({
      exportedAt: "2027-01-01T00:00:00.000Z",
      ...(snapshot.blobs === undefined ? {} : { blobs: snapshot.blobs }),
    })
    expect(snapshotFoldDigest(again)).toBe(snapshotFoldDigest(snapshot))
    expect(again.metadata.aliases).toEqual(snapshot.metadata.aliases)
  })

  it("restores clears and re-emitted metadata in logical order", async () => {
    const source = new MemoryGraph(new ShardLog(new MemoryBackend(), "source"))
    await source.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst", "level: senior"] },
    ])
    await source.appendDrafts([
      {
        type: "observation.annotate",
        entityName: "Ada",
        content: "role: analyst",
        source: "old",
        at: "2026-01-01T00:00:00.000Z",
        by: "a",
      },
      {
        type: "observation.metadata.clear",
        entityName: "Ada",
        content: "role: analyst",
        fields: ["annotation"],
        at: "2026-01-02T00:00:00.000Z",
        by: "a",
      },
      {
        type: "observation.annotate",
        entityName: "Ada",
        content: "role: analyst",
        source: "new",
        at: "2026-01-03T00:00:00.000Z",
        by: "a",
      },
      {
        type: "observation.metadata.clear",
        entityName: "Ada",
        content: "level: senior",
        fields: ["annotation"],
        at: "2026-01-04T00:00:00.000Z",
        by: "a",
      },
      {
        type: "observation.annotate",
        entityName: "Ada",
        content: "level: senior",
        source: "reemitted",
        at: "2026-01-04T00:00:00.000Z",
        by: "a",
      },
    ])
    const snapshot = parseSnapshot(JSON.parse(JSON.stringify(await source.snapshot())))
    const restored = new MemoryGraph(new ShardLog(new MemoryBackend(), "restored"))
    await restored.restoreSnapshot(snapshot)
    const metadata = await restored.metadata()
    expect(metadata.observations.get("Ada")?.get("role: analyst")?.source).toBe("new")
    expect(metadata.observations.get("Ada")?.get("level: senior")?.source).toBe("reemitted")
    expect(snapshotFoldDigest(await restored.snapshot())).toBe(snapshotFoldDigest(snapshot))
  })

  it("omits metadata hidden by an observation delete so restore cannot revive it", async () => {
    const source = new MemoryGraph(new ShardLog(new MemoryBackend(), "source"))
    await source.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    await source.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "web" },
    ])
    await source.deleteObservations([{ entityName: "Ada", observations: ["role: analyst"] }])
    await source.addObservations([{ entityName: "Ada", contents: ["role: analyst"] }])
    expect((await source.metadata()).observations.get("Ada")?.get("role: analyst")).toBeUndefined()
    const snapshot = await source.snapshot()
    expect(snapshot.metadata.annotations).toEqual([])
    const target = new MemoryGraph(new ShardLog(new MemoryBackend(), "target"))
    await target.restoreSnapshot(snapshot)
    expect((await target.metadata()).observations.get("Ada")?.get("role: analyst")).toBeUndefined()
    expect(snapshotFoldDigest(await target.snapshot())).toBe(snapshot.foldDigest)
  })

  it("restores metadata hidden by a live observation deletion", async () => {
    const source = new MemoryGraph(new ShardLog(new MemoryBackend(), "source"))
    await source.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    await source.setObservations([
      { entityName: "Ada", key: "role", value: "analyst", source: "web" },
    ])
    const snapshot = parseSnapshot(JSON.parse(JSON.stringify(await source.snapshot())))
    await source.deleteObservations([{ entityName: "Ada", observations: ["role: analyst"] }])
    expect((await source.metadata()).observations.get("Ada")?.get("role: analyst")).toBeUndefined()
    await source.restoreSnapshot(snapshot)
    expect((await source.readGraph()).entities[0]?.observations).toEqual(["role: analyst"])
    const restored = (await source.metadata()).observations.get("Ada")?.get("role: analyst")
    expect(restored?.source).toBe("web")
  })

  it("omits metadata hidden by a clear and restores clears without reviving it", async () => {
    const source = new MemoryGraph(new ShardLog(new MemoryBackend(), "source"))
    await source.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    await source.appendDrafts([
      {
        type: "observation.annotate",
        entityName: "Ada",
        content: "role: analyst",
        source: "hidden",
        at: "2026-01-01T00:00:00.000Z",
        by: "alice",
      },
      {
        type: "observation.metadata.clear",
        entityName: "Ada",
        content: "role: analyst",
        fields: ["annotation"],
        at: "2026-01-02T00:00:00.000Z",
        by: "alice",
      },
    ])
    const snapshot = await source.snapshot()
    expect(snapshot.metadata.annotations).toEqual([])
    const restored = new MemoryGraph(new ShardLog(new MemoryBackend(), "restored"))
    await restored.restoreSnapshot(parseSnapshot(JSON.parse(JSON.stringify(snapshot))))
    expect(
      (await restored.metadata()).observations.get("Ada")?.get("role: analyst"),
    ).toBeUndefined()
    expect(snapshotFoldDigest(await restored.snapshot())).toBe(snapshot.foldDigest)
  })

  it("restores an absent entity without reviving hidden surviving observation slots", async () => {
    const source = new MemoryGraph(new ShardLog(new MemoryBackend(), "source"))
    await source.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    const snapshot = parseSnapshot(JSON.parse(JSON.stringify(await source.snapshot())))
    await source.deleteEntities(["Ada"])
    await source.appendDrafts([
      { type: "observation.add", entityName: "Ada", content: "role: analyst", slot: 1 },
    ])
    await source.restoreSnapshot(snapshot)
    const ada = (await source.readGraph()).entities.find((entity) => entity.name === "Ada")
    expect(ada?.observations).toEqual(["role: analyst"])
  })

  it("adds restored duplicate observations on free slots", async () => {
    const source = new MemoryGraph(new ShardLog(new MemoryBackend(), "source"))
    await source.appendDrafts([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "fact: twice", slot: 0 },
      { type: "observation.add", entityName: "Ada", content: "fact: twice", slot: 1 },
    ])
    const snapshot = parseSnapshot(JSON.parse(JSON.stringify(await source.snapshot())))
    const target = new MemoryGraph(new ShardLog(new MemoryBackend(), "target"))
    await target.appendDrafts([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "fact: twice", slot: 1 },
    ])
    await target.restoreSnapshot(snapshot)
    expect((await target.readGraph()).entities[0]?.observations).toEqual([
      "fact: twice",
      "fact: twice",
    ])
  })

  it("escapes invisible characters in every Markdown export field", async () => {
    const directory = await tempDirectory()
    const { snapshot } = await richGraph({ NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" })
    const hostile = "x\u202ey"
    const modified = {
      ...snapshot,
      metadata: {
        ...snapshot.metadata,
        attachments: snapshot.metadata.attachments.map((entry) => ({
          ...entry,
          mime: hostile,
        })),
        purgeMarkers: (snapshot.metadata.purgeMarkers ?? []).map((entry) => ({
          ...entry,
          markerId: hostile,
        })),
        purgeAcks: (snapshot.metadata.purgeAcks ?? []).map((entry) => ({
          ...entry,
          markerId: hostile,
        })),
      },
    }
    const operation = {
      ...op({ type: "observation.add", entityName: "Grace", content: "role: analyst" }, { seq: 0 }),
      actor: { kind: "cli" as const, subject: hostile },
      session: hostile,
    }
    const markdown = renderSnapshotMarkdown(modified, { operations: [operation] })
    expect(markdown).not.toContain("\u202e")
    expect(markdown).toContain("\\u202e")
  })

  it("orders Markdown history by numeric sequence within one timestamp and node", async () => {
    const directory = await tempDirectory()
    const { snapshot } = await richGraph({ NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" })
    const second = op(
      { type: "observation.add", entityName: "Grace", content: "second: value" },
      { seq: 2 },
    )
    const tenth = op(
      { type: "observation.add", entityName: "Grace", content: "tenth: value" },
      { seq: 10 },
    )
    const markdown = renderSnapshotMarkdown(snapshot, { operations: [tenth, second] })
    expect(markdown.indexOf("second: value")).toBeLessThan(markdown.indexOf("tenth: value"))
  })

  it("verifies valid snapshots and refuses digest, blob and legacy cases with named reasons", async () => {
    const directory = await tempDirectory()
    const { snapshot } = await richGraph({ NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" })
    expect(await verifySnapshotObject(snapshot)).toEqual({
      ok: true,
      verified: true,
      digest: snapshot.foldDigest,
    })
    const tampered = {
      ...snapshot,
      metadata: {
        ...snapshot.metadata,
        annotations: [
          { ...(snapshot.metadata.annotations[0] as object), source: "tampered" } as never,
        ],
      },
    }
    expect(await verifySnapshotObject(tampered)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("foldDigest"),
    })
    const { foldDigest: _withoutDigest, ...bare } = snapshot
    const missingBase = { ...bare, blobHashes: ["0".repeat(64)] }
    const missingBlob = { ...missingBase, foldDigest: snapshotFoldDigest(missingBase) }
    expect(await verifySnapshotObject(missingBlob)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("missing from the bundled snapshot blobs"),
    })
    const legacy = bare
    expect(await verifySnapshotObject(legacy)).toMatchObject({ ok: true, verified: false })
    expect(() => parseSnapshot({ format: "noonien-snapshot", formatVersion: 999 })).toThrow(
      /unsupported snapshot formatVersion 999.*this build reads 1/,
    )
  })

  it("rejects malformed snapshot metadata and blob records", async () => {
    const directory = await tempDirectory()
    const { snapshot } = await richGraph({ NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" })
    const withMetadata = (patch: Record<string, unknown>): unknown => ({
      ...snapshot,
      metadata: { ...snapshot.metadata, ...patch },
    })
    expect(() => parseSnapshot(withMetadata({ aliases: [null] }))).toThrow(/aliases\[0\]/)
    expect(() => parseSnapshot(withMetadata({ purgeAcks: [{ markerId: "m" }] }))).toThrow(
      /purgeAcks\[0\]/,
    )
    const protoAck = parseSnapshot(
      withMetadata({
        purgeAcks: [
          {
            markerId: "dummy-marker",
            ackingNode: "n1",
            shards: Object.fromEntries([["__proto__", 2]]),
            at: "2026-01-01T00:00:00.000Z",
            by: "n1",
          },
        ],
      }),
    )
    expect(Object.hasOwn(protoAck.metadata.purgeAcks?.[0]?.shards ?? {}, "__proto__")).toBe(true)
    expect(ownValue(protoAck.metadata.purgeAcks?.[0]?.shards, "__proto__")).toBe(2)
    expect(() => parseSnapshot({ ...snapshot, blobs: {} })).toThrow(
      /snapshot blobs must be an array/,
    )
    expect(() => parseSnapshot({ ...snapshot, blobHashes: [1] })).toThrow(/blobHashes/)
    expect(() => parseSnapshot({ ...snapshot, exportedAt: "yesterday" })).toThrow(
      /exportedAt must be an ISO-8601 timestamp/,
    )
    expect(() =>
      parseSnapshot(
        withMetadata({
          annotations: [
            { entityName: "Ada", content: "role: analyst", at: "not-a-time", by: "n1" },
          ],
        }),
      ),
    ).toThrow(/field at must be an ISO-8601 timestamp/)
  })

  it("canonicalizes snapshot metadata timestamps so offset forms restore and verify", async () => {
    const directory = await tempDirectory()
    const { graph } = await richGraph({ NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" })
    await graph.appendDrafts([
      {
        type: "observation.metadata.clear",
        entityName: "Grace",
        content: "role: analyst",
        fields: ["annotation"],
      },
      {
        type: "purge.redacted",
        markerId: "dummy-marker",
        targetOpId: "redacted-op",
        kind: "observation.add",
        opaqueRef: "sha256:redacted",
        on: "2026-01-01T00:00:00.000Z",
        at: "2026-01-01T00:00:00.000Z",
        by: "n1",
      },
    ])
    const snapshot = await graph.snapshot({ exportedAt: "2026-02-01T00:00:00.000Z" })
    const offset = (value: string): string =>
      new Date(Date.parse(value) + 2 * 60 * 60 * 1000).toISOString().replace("Z", "+02:00")
    const metadata = snapshot.metadata
    const recoded = {
      ...snapshot,
      metadata: {
        ...metadata,
        annotations: metadata.annotations.map((entry) => ({ ...entry, at: offset(entry.at) })),
        confirmations: metadata.confirmations.map((entry) => ({ ...entry, at: offset(entry.at) })),
        attachments: metadata.attachments.map((entry) => ({ ...entry, at: offset(entry.at) })),
        clears: metadata.clears.map((entry) => ({ ...entry, at: offset(entry.at) })),
        aliases: (metadata.aliases ?? []).map((entry) => ({ ...entry, at: offset(entry.at) })),
        conflictSettles: (metadata.conflictSettles ?? []).map((entry) => ({
          ...entry,
          at: offset(entry.at),
        })),
        purgeMarkers: (metadata.purgeMarkers ?? []).map((entry) => ({
          ...entry,
          createdAt: offset(entry.createdAt),
          at: offset(entry.at),
        })),
        purgeRedactions: (metadata.purgeRedactions ?? []).map((entry) => ({
          ...entry,
          ...(entry.on === undefined ? {} : { on: offset(entry.on) }),
          at: offset(entry.at),
        })),
        purgeAcks: (metadata.purgeAcks ?? []).map((entry) => ({
          ...entry,
          at: offset(entry.at),
        })),
      },
    }
    const parsed = parseSnapshot(JSON.parse(JSON.stringify(recoded)))
    expect(parsed.metadata.annotations).toEqual(metadata.annotations)
    expect(parsed.metadata.purgeRedactions).toEqual(metadata.purgeRedactions)
    expect(parsed.foldDigest).toBe(snapshot.foldDigest)
    expect(await verifySnapshotObject(parsed)).toEqual({
      ok: true,
      verified: true,
      digest: snapshot.foldDigest,
    })
  })

  it("renders deterministic Markdown with history and hides purged operations", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: hide me", "public: yes"] },
    ])
    const ops = await graph.readOperations()
    const secretOp = ops.find(
      (op) => op.type === "observation.add" && op.content === "secret: hide me",
    )
    await graph.appendDrafts([
      {
        type: "purge.marker",
        markerId: "m1",
        targets: { opIds: [secretOp?.id ?? ""], digests: [] },
        createdAt: new Date().toISOString(),
      },
    ])
    const operations = await graph.readOperations()
    const snapshot = await graph.snapshot({ exportedAt: "2026-02-01T00:00:00.000Z" })
    const first = renderSnapshotMarkdown(snapshot, { operations, compacted: false })
    const second = renderSnapshotMarkdown(snapshot, { operations, compacted: false })
    expect(first).toBe(second)
    expect(first).toContain("# Knowledge graph snapshot")
    expect(first).toContain("## Entities")
    expect(first).toContain("Ada")
    expect(first).toContain("history")
    expect(first).not.toContain("secret: hide me")
    expect(first).not.toContain("secretOp")
  })

  it("writes nothing and records no marker on a stdout dry-run", async () => {
    const directory = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    const output = await withEnv(env, () => captureStdout(() => runCli(["export", "--dry-run"])))
    expect(output).toContain("would write snapshot to stdout")
    expect(output).not.toContain('"entities"')
    expect(await readExportMarker(new FileBackend(directory), "n1")).toBeUndefined()
  })

  it("waits for the shared store lock before recording a backup verification marker", async () => {
    const directory = await tempDirectory()
    const backupDir = await tempDirectory()
    const env = {
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_CONFIG_FILE: "",
    }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    const file = join(backupDir, "snapshot.json")
    await writeFile(file, `${JSON.stringify(await graph.snapshot(), null, 2)}\n`)
    const lock = await acquireStoreLock(directory, "exclusive", { waitMs: 0 })
    let settled = false
    const running = withEnv(env, () =>
      captureStdout(async () => {
        await runCli(["verify-backup", file, "--json"])
        settled = true
      }),
    )
    const deadline = Date.now() + 300
    while (!settled && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    const settledBeforeRelease = settled
    const markerBeforeRelease = await readExportMarker(new FileBackend(directory), "n1")
    await lock.release()
    await running
    expect(settledBeforeRelease).toBe(false)
    expect(markerBeforeRelease).toBeUndefined()
    const marker = await readExportMarker(new FileBackend(directory), "n1")
    expect(marker?.lastVerified?.result).toBe("ok")
  })

  it("replaces an unreadable export marker instead of failing the export", async () => {
    const directory = await tempDirectory()
    const out = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    await new FileBackend(directory).putObject("state/n1/export.json", "{not json", undefined)
    await withEnv(env, () => captureStdout(() => runCli(["export", "--out", out])))
    const marker = await readExportMarker(new FileBackend(directory), "n1")
    expect(marker?.retained).toHaveLength(1)
  })

  it("replaces a malformed export marker instead of failing the export", async () => {
    const directory = await tempDirectory()
    const out = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    await new FileBackend(directory).putObject(
      "state/n1/export.json",
      JSON.stringify({ retained: "oops", lastExport: { time: 1 } }),
      undefined,
    )
    await withEnv(env, () => captureStdout(() => runCli(["export", "--out", out])))
    const marker = await readExportMarker(new FileBackend(directory), "n1")
    expect(marker?.retained).toHaveLength(1)
    expect(marker?.lastExport?.format).toBe("json")
  })

  it("writes retained snapshots with --keep and records the marker", async () => {
    const directory = await tempDirectory()
    const out = await tempDirectory()
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    await withEnv(env, async () => {
      await captureStdout(() => runCli(["export", "--out", out, "--keep", "1"]))
      await new Promise((resolve) => setTimeout(resolve, 5))
      await captureStdout(() => runCli(["export", "--out", out, "--keep", "1"]))
      await expect(
        captureStdout(() => runCli(["export", "--format", "md", "--verify"])),
      ).rejects.toThrow(/--verify cannot be used with --format md/)
    })
    const files = (await readdir(out)).filter((name) => name.endsWith(".json")).sort()
    expect(files).toHaveLength(1)
    const marker = await readExportMarker(new FileBackend(directory), "n1")
    expect(marker?.retained).toEqual([join(out, files[0] as string)])
    expect(marker?.lastExport?.format).toBe("json")
  })

  it("writes snapshot blobs only on a real restore and never for purged observations", async () => {
    const directory = await tempDirectory()
    const { snapshot, blobHash } = await richGraph({
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
    })
    const file = join(directory, "snapshot.json")
    await writeFile(file, `${JSON.stringify(snapshot, null, 2)}\n`)
    const { restoreFile } = await import("../src/cli.js")

    const dryDir = await tempDirectory()
    const dryEnv = { NOONIEN_DIR: dryDir, NOONIEN_NODE_ID: "n2" }
    await captureStdout(() => restoreFile(file, dryEnv, { dryRun: true }))
    expect(await createMemoryGraph(dryEnv).blobStore()?.get(blobHash)).toBeUndefined()

    const salt = "purge-salt"
    const purged = {
      ...snapshot,
      metadata: {
        ...snapshot.metadata,
        purgeMarkers: [
          {
            markerId: "purge-role",
            targets: {
              opIds: [],
              digests: [
                { kind: "content", salt, sha256: purgeDigest("content", "role: analyst", salt) },
              ],
            },
            createdAt: "2026-02-01T00:00:00.000Z",
            at: "2026-02-01T00:00:00.000Z",
            by: "n1",
          },
        ],
      },
    }
    const purgedFile = join(directory, "purged.json")
    await writeFile(purgedFile, `${JSON.stringify(purged, null, 2)}\n`)
    const purgedDir = await tempDirectory()
    const purgedEnv = { NOONIEN_DIR: purgedDir, NOONIEN_NODE_ID: "n3" }
    await captureStdout(() => restoreFile(purgedFile, purgedEnv))
    const restored = createMemoryGraph(purgedEnv)
    expect(await restored.blobStore()?.get(blobHash)).toBeUndefined()
    expect(
      (await restored.readGraph()).entities.some((entity) =>
        entity.observations.includes("role: analyst"),
      ),
    ).toBe(false)
  })

  it("scrubs purged references from settles and sources", async () => {
    const source = new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
    await source.createEntities([
      { name: "Secret", entityType: "person", observations: ["secret: value"] },
      { name: "Ada", entityType: "person", observations: ["public: ok"] },
    ])
    await source.appendDrafts([
      {
        type: "observation.annotate",
        entityName: "Ada",
        content: "public: ok",
        source: "Secret",
      },
      {
        type: "conflict.settle",
        target: { entityName: "Secret" },
        present: true,
        value: "secret: value",
      },
    ])
    const snapshot = await source.snapshot()
    const salt = "purge-salt"
    const purged = {
      ...snapshot,
      metadata: {
        ...snapshot.metadata,
        purgeMarkers: [
          {
            markerId: "purge-secret",
            targets: {
              opIds: [],
              digests: [
                { kind: "entityName", salt, sha256: purgeDigest("entityName", "Secret", salt) },
                { kind: "content", salt, sha256: purgeDigest("content", "secret: value", salt) },
                {
                  kind: "observation",
                  salt,
                  sha256: purgeDigest(
                    "observation",
                    JSON.stringify(["Secret", "secret: value"]),
                    salt,
                  ),
                },
              ],
            },
            createdAt: "2026-02-01T00:00:00.000Z",
            at: "2026-02-01T00:00:00.000Z",
            by: "n1",
          },
        ],
      },
    }
    const directory = await tempDirectory()
    const file = join(directory, "purged.json")
    await writeFile(file, `${JSON.stringify(purged, null, 2)}\n`)
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n3" }
    const { restoreFile } = await import("../src/cli.js")
    await captureStdout(() => restoreFile(file, env))
    const restored = createMemoryGraph(env)
    const serialized = JSON.stringify(await restored.readOperations())
    expect(serialized).not.toContain("Secret")
    expect(serialized).not.toContain("secret: value")
    const graph = await restored.readGraph()
    expect(graph.entities.map((entity) => entity.name)).toEqual(["Ada"])
    expect(graph.entities[0]?.observations).toEqual(["public: ok"])
  })

  it("restores a bundled snapshot with blobs and rejects unverified Markdown", async () => {
    const directory = await tempDirectory()
    const { snapshot, blobHash } = await richGraph({
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
    })
    const restoreDir = await tempDirectory()
    const file = join(restoreDir, "snapshot.json")
    await writeFile(file, `${JSON.stringify(snapshot, null, 2)}\n`)
    const env = { NOONIEN_DIR: restoreDir, NOONIEN_NODE_ID: "n2" }
    const { restoreFile } = await import("../src/cli.js")
    await captureStdout(() => restoreFile(file, env))
    const restored = createMemoryGraph(env)
    expect((await restored.readGraph()).entities.map((entity) => entity.name)).toEqual([
      "Bob",
      "Grace",
    ])
    const blob = await restored.blobStore()?.get(blobHash)
    expect(Buffer.from(blob?.bytes ?? []).toString("utf8")).toBe("hello blob")

    const markdown = join(restoreDir, "graph.md")
    await mkdir(restoreDir, { recursive: true })
    await writeFile(markdown, "# view\n")
    const exitCode = await withEnv(env, async () => {
      process.exitCode = 0
      await captureStdout(() => runCli(["verify-backup", markdown, "--json"]))
      return process.exitCode
    })
    expect(exitCode).toBe(1)
    process.exitCode = 0
    expect(await readFile(markdown, "utf8")).toContain("view")
  })
})
