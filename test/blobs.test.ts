// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { BlobStore, blobLimitsFromEnv, decodeBlobBase64 } from "../src/blobs.js"
import { sha256Hex } from "../src/canonical.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { blobKey } from "../src/layout.js"
import { ShardLog } from "../src/store/log.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { connect } from "./support/rpc.js"

function newGraph(env?: NodeJS.ProcessEnv): MemoryGraph {
  return new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"), undefined, {
    ...(env === undefined ? {} : { env }),
  })
}

describe("F32 attachments and blobs", () => {
  it("rejects a blob MIME list that names no MIME type", () => {
    expect(() => blobLimitsFromEnv({ NOONIEN_CONFIG_FILE: "", NOONIEN_BLOB_MIME: ", ," })).toThrow(
      /at least one MIME type/,
    )
    expect(
      blobLimitsFromEnv({ NOONIEN_CONFIG_FILE: "", NOONIEN_BLOB_MIME: "   " }).allowedMime,
    ).toBeUndefined()
    expect(() =>
      blobLimitsFromEnv({ NOONIEN_CONFIG_FILE: "", NOONIEN_BLOB_MAX_BYTES: "1.5" }),
    ).toThrow(/positive byte count/)
    expect(() => blobLimitsFromEnv({ NOONIEN_CONFIG_FILE: "", NOONIEN_BLOB_GRACE: "0.5" })).toThrow(
      /non-negative millisecond count/,
    )
  })

  it("stores, deduplicates, verifies and deletes content-addressed blobs", async () => {
    const backend = new MemoryBackend()
    const store = new BlobStore(backend, { maxBytes: 100, allowedMime: ["text/plain"], graceMs: 0 })
    const bytes = new TextEncoder().encode("hello")
    const first = await store.put(bytes, "text/plain", "hello.txt")
    const second = await store.put(bytes, "text/plain", "again.txt")
    expect(first.hash).toBe(second.hash)
    expect(await store.list()).toHaveLength(1)
    const read = await store.get(first.hash)
    expect(Buffer.from(read?.bytes ?? []).toString("utf8")).toBe("hello")
    expect(read?.name).toBe("again.txt")
    if (read !== undefined) {
      read.bytes[0] = 0
    }
    expect(Buffer.from((await store.get(first.hash))?.bytes ?? []).toString("utf8")).toBe("hello")
    expect(await store.stat(first.hash)).toMatchObject({ hash: first.hash, mime: "text/plain" })

    await expect(store.put(bytes, "image/png")).rejects.toThrow(/not allowed/)
    await expect(store.put(new Uint8Array(101), "text/plain")).rejects.toThrow(/size limit/)
    expect(await store.collect(new Set([first.hash]), { graceMs: 0 })).toEqual([])
    expect(await store.collect(new Set(), { graceMs: 0 })).toEqual([first.hash])

    const blocked = new MemoryBackend()
    const blockedStore = new BlobStore(blocked, { maxBytes: 1024, graceMs: 0 })
    const kept = await blockedStore.put(new TextEncoder().encode("kept"), "text/plain")
    blocked.deleteObject = () => Promise.reject(new Error("conditional delete lost the race"))
    expect(await blockedStore.collect(new Set(), { graceMs: 0 })).toEqual([])
    expect(await blockedStore.get(kept.hash)).toBeDefined()

    const racing = new MemoryBackend()
    const racingStore = new BlobStore(racing, { maxBytes: 1024, graceMs: 0 })
    const originalPut = racing.putObject.bind(racing)
    let raced = false
    racing.putObject = async (key, data, expected) => {
      if (!raced && key.endsWith(".json")) {
        raced = true
        throw Object.assign(new Error("meta changed"), { name: "ObjectChangedError" })
      }
      return originalPut(key, data, expected)
    }
    const updated = await racingStore.put(
      new TextEncoder().encode("race"),
      "text/plain",
      "latest.txt",
    )
    expect((await racingStore.get(updated.hash))?.name).toBe("latest.txt")
    await expect(store.get("not-a-hash")).rejects.toThrow(/malformed blob hash/)
    expect(() => decodeBlobBase64("aGVsbG8=", 2)).toThrow(/size limit/)
  })

  it("attaches a blob to an observation, serves the resource and reports metadata", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["doc: report"] },
    ])
    const store = graph.blobStore()
    const blob = await store?.put(new TextEncoder().encode("pdf-bytes"), "application/pdf", "r.pdf")
    expect(blob).toBeDefined()
    await graph.attachBlob({
      entityName: "Ada",
      content: "doc: report",
      hash: blob?.hash as string,
      mime: "application/pdf",
      name: "r.pdf",
    })
    expect(
      (await graph.metadata()).observations.get("Ada")?.get("doc: report")?.attachments,
    ).toEqual([{ hash: blob?.hash, mime: "application/pdf", name: "r.pdf" }])
    expect(await graph.referencedBlobs()).toEqual([blob?.hash])
    expect(await graph.missingBlobs()).toEqual([])

    const client = connect(graph)
    await client.initialize()
    const resource = await client.request("resources/read", {
      uri: `memory://blobs/${blob?.hash}`,
    })
    const contents = (resource.result as { contents: { mimeType: string; blob: string }[] })
      .contents
    expect(contents[0]?.mimeType).toBe("application/pdf")
    expect(Buffer.from(contents[0]?.blob ?? "", "base64").toString("utf8")).toBe("pdf-bytes")
    const graphResource = await client.request("resources/read", {
      uri: "memory://knowledge-graph?attachments=1",
    })
    const body = JSON.parse(
      (graphResource.result as { contents: { text: string }[] }).contents[0]?.text as string,
    ) as { metadata: Record<string, Record<string, { attachments?: unknown[] }>> }
    expect(body.metadata["Ada"]?.["doc: report"]?.attachments).toHaveLength(1)
    await client.close()
  })

  it("leaves no blob behind when attach_blob is refused or rolled back", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["doc: report"] },
    ])
    const client = connect(graph)
    try {
      await client.initialize()
      const missing = await client.callTool("noonien_edit", {
        action: "attach_blob",
        entityName: "Ghost",
        content: "doc: report",
        data: Buffer.from("bytes").toString("base64"),
        mime: "text/plain",
      })
      expect(missing.isError).toBe(true)
      expect(await graph.blobStore()?.list()).toEqual([])

      const rolledBack = await client.callTool("noonien_edit", {
        action: "attach_blob",
        batch: [
          {
            action: "attach_blob",
            entityName: "Ada",
            content: "doc: report",
            data: Buffer.from("batch-bytes").toString("base64"),
            mime: "text/plain",
          },
          {
            action: "update_entities",
            entities: [{ name: "Ada", entityType: "company", version: "stale-version" }],
          },
        ],
      })
      expect(rolledBack.isError).toBe(true)
      expect(await graph.blobStore()?.list()).toEqual([])
      expect(
        (await graph.metadata()).observations.get("Ada")?.get("doc: report")?.attachments ?? [],
      ).toEqual([])

      const backend = graph.storeBackend
      if (backend === undefined) {
        throw new Error("expected a store backend")
      }
      const realHash = sha256Hex(new TextEncoder().encode("real"))
      await backend.putObject(blobKey(realHash), new TextEncoder().encode("tampered"), undefined)
      const corrupt = await client.callTool("noonien_edit", {
        action: "attach_blob",
        entityName: "Ada",
        content: "doc: report",
        hash: realHash,
        mime: "text/plain",
      })
      expect(corrupt.isError).toBe(true)
      expect(corrupt.content?.[0]?.text).toContain("integrity")
      expect(
        (await graph.metadata()).observations.get("Ada")?.get("doc: report")?.attachments ?? [],
      ).toEqual([])
    } finally {
      await client.close()
    }
  })

  it("keeps a stored blob on rollback when another reference uses it", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["doc: report"] },
    ])
    const bytes = new TextEncoder().encode("shared-bytes")
    const hash = sha256Hex(bytes)
    const client = connect(graph)
    const referenced = graph.referencedBlobs.bind(graph)
    graph.referencedBlobs = async () => [hash]
    try {
      await client.initialize()
      const rolledBack = await client.callTool("noonien_edit", {
        action: "attach_blob",
        batch: [
          {
            action: "attach_blob",
            entityName: "Ada",
            content: "doc: report",
            data: Buffer.from(bytes).toString("base64"),
            mime: "text/plain",
          },
          {
            action: "update_entities",
            entities: [{ name: "Ada", entityType: "company", version: "stale-version" }],
          },
        ],
      })
      expect(rolledBack.isError).toBe(true)
      expect(((await graph.blobStore()?.list()) ?? []).map((blob) => blob.hash)).toEqual([hash])
    } finally {
      graph.referencedBlobs = referenced
      await client.close()
    }
  })

  it("deletes a blob through the graph API and replays idempotent results", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["doc: report"] },
    ])
    const store = graph.blobStore()
    const blob = await store?.put(new TextEncoder().encode("graph-delete"), "text/plain", "g.txt")
    const hash = blob?.hash as string
    await graph.attachBlob({
      entityName: "Ada",
      content: "doc: report",
      hash,
      mime: "text/plain",
      name: "g.txt",
    })
    const first = await graph.deleteBlob({ hash }, { idempotencyKey: "delete-graph-blob" })
    expect(first).toEqual({
      hash,
      detached: [{ entityName: "Ada", content: "doc: report" }],
      remainingReferences: 0,
      blobDeleted: true,
    })
    expect(await store?.get(hash)).toBeUndefined()
    const replay = await graph.deleteBlob({ hash }, { idempotencyKey: "delete-graph-blob" })
    expect(replay).toEqual(first)
  })

  it("keeps the other attachments of an observation when one blob link is deleted", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["doc: report"] },
    ])
    const store = graph.blobStore()
    const first = await store?.put(new TextEncoder().encode("first"), "text/plain", "a.txt")
    const second = await store?.put(new TextEncoder().encode("second"), "image/png", "b.png")
    const firstHash = first?.hash as string
    const secondHash = second?.hash as string
    for (const blob of [first, second]) {
      await graph.attachBlob({
        entityName: "Ada",
        content: "doc: report",
        hash: blob?.hash as string,
        mime: blob?.mime as string,
        name: blob?.name,
      })
    }
    const deleted = await graph.deleteBlob({ hash: firstHash })
    expect(deleted).toEqual({
      hash: firstHash,
      detached: [{ entityName: "Ada", content: "doc: report" }],
      remainingReferences: 0,
      blobDeleted: true,
    })
    expect(
      (await graph.metadata()).observations.get("Ada")?.get("doc: report")?.attachments,
    ).toEqual([{ hash: secondHash, mime: "image/png", name: "b.png" }])
    expect(await graph.referencedBlobs()).toEqual([secondHash])
    expect(await store?.get(firstHash)).toBeUndefined()
    expect(await store?.get(secondHash)).toBeDefined()
  })

  it("stops counting cleared attachment metadata as a blob reference", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["doc: report"] },
    ])
    const store = graph.blobStore()
    const blob = await store?.put(new TextEncoder().encode("bytes"), "text/plain", "a.txt")
    await graph.attachBlob({
      entityName: "Ada",
      content: "doc: report",
      hash: blob?.hash as string,
      mime: "text/plain",
      name: "a.txt",
    })
    expect(await graph.referencedBlobs()).toEqual([blob?.hash])
    await graph.appendDrafts([
      {
        type: "observation.metadata.clear",
        entityName: "Ada",
        content: "doc: report",
        fields: ["attachment"],
      },
    ])
    expect(
      (await graph.metadata()).observations.get("Ada")?.get("doc: report")?.attachments,
    ).toBeUndefined()
    expect(await graph.referencedBlobs()).toEqual([])
  })

  it("copies attachment links on rename, content replace and merge", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["doc: report"] },
      { name: "Bob", entityType: "person", observations: [] },
    ])
    const store = graph.blobStore()
    const blob = await store?.put(new TextEncoder().encode("bytes"), "text/plain", "a.txt")
    await graph.attachBlob({
      entityName: "Ada",
      content: "doc: report",
      hash: blob?.hash as string,
      mime: "text/plain",
      name: "a.txt",
    })
    await graph.updateEntities([{ name: "Ada", newName: "Ada Lovelace" }])
    expect(
      (await graph.metadata()).observations.get("Ada Lovelace")?.get("doc: report")?.attachments,
    ).toHaveLength(1)
    await graph.updateObservations([
      { entityName: "Ada Lovelace", oldContent: "doc: report", newContent: "doc: final" },
    ])
    expect(
      (await graph.metadata()).observations.get("Ada Lovelace")?.get("doc: final")?.attachments,
    ).toHaveLength(1)
    await graph.mergeEntities([{ from: "Ada Lovelace", into: "Bob" }])
    expect(
      (await graph.metadata()).observations.get("Bob")?.get("doc: final")?.attachments,
    ).toHaveLength(1)
  })

  it("enforces the configured blob size and MIME limits through noonien_edit action attach_blob", async () => {
    const graph = newGraph({ NOONIEN_BLOB_MAX_BYTES: "3", NOONIEN_BLOB_MIME: "text/plain" })
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["doc: report"] },
    ])
    const client = connect(graph)
    await client.initialize()
    const tooLarge = await client.callTool("noonien_edit", {
      action: "attach_blob",
      entityName: "Ada",
      content: "doc: report",
      data: Buffer.from("hello").toString("base64"),
      mime: "text/plain",
    })
    expect(tooLarge.isError).toBe(true)
    expect(tooLarge.content?.[0]?.text).toContain("size limit")
    const wrongMime = await client.callTool("noonien_edit", {
      action: "attach_blob",
      entityName: "Ada",
      content: "doc: report",
      data: Buffer.from("hi").toString("base64"),
      mime: "image/png",
    })
    expect(wrongMime.isError).toBe(true)
    expect(wrongMime.content?.[0]?.text).toContain("not allowed")
    const ok = await client.callTool("noonien_edit", {
      action: "attach_blob",
      entityName: "Ada",
      content: "doc: report",
      data: Buffer.from("hi").toString("base64"),
      mime: "text/plain",
      name: "hi.txt",
    })
    expect(ok.isError).toBeUndefined()
    expect(ok.structuredContent).toMatchObject({ mime: "text/plain", size: 2, name: "hi.txt" })
    const legacy = await client.callTool("attach_blob", {
      entityName: "Ada",
      content: "doc: report",
      hash: (ok.structuredContent as { hash: string }).hash,
    })
    expect(legacy.isError).toBeUndefined()
    expect(legacy.structuredContent).toMatchObject({
      mime: "text/plain",
      size: 2,
      name: "hi.txt",
    })
    expect(legacy.structuredContent).not.toHaveProperty("action")
    expect(
      (await graph.metadata()).observations.get("Ada")?.get("doc: report")?.attachments,
    ).toEqual([
      {
        hash: (ok.structuredContent as { hash: string }).hash,
        mime: "text/plain",
        name: "hi.txt",
      },
    ])
    await client.close()
  })
})
