// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { rm } from "node:fs/promises"
import { createServer } from "node:net"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { BlobStore } from "../../src/blobs.js"
import { type GossipHandle, startGossip } from "../../src/gossip/daemon.js"
import { MemoryGraph } from "../../src/graph/graph.js"
import { ShardLog } from "../../src/store/log.js"
import { FileBackend } from "../../src/sync/file.js"
import { createTempDirectory } from "../support/tmp.js"

const directories: string[] = []
const handles: GossipHandle[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-daemon-blobs-")
  directories.push(directory)
  return directory
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.on("error", reject)
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address()
      if (address === null || typeof address === "string") {
        reject(new Error("could not allocate a port"))
        return
      }
      probe.close(() => resolve(address.port))
    })
  })
}

async function startDaemon(
  node: string,
  directory: string,
  port: number,
  peers?: string,
): Promise<GossipHandle> {
  const handle = await startGossip(
    {
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: node,
      NOONIEN_CONFIG_FILE: "",
      NOONIEND_LISTEN: `127.0.0.1:${port}`,
      NOONIEND_ADVERTISE: `127.0.0.1:${port}`,
      ...(peers === undefined ? {} : { NOONIEND_PEERS: peers }),
      NOONIEND_INTERVAL: "3600",
      NOONIEND_PUSH: "true",
      NOONIEND_SUSPECT_AFTER: "10",
      NOONIEND_DEAD_AFTER: "10",
    },
    { quiet: true },
  )
  handles.push(handle)
  return handle
}

async function until(check: () => Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) {
      return
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error("condition was not met in time")
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()))
  await Promise.all(
    directories
      .splice(0)
      .map((directory) =>
        rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
      ),
  )
})

describe("daemon blob replication", () => {
  it("pulls a referenced blob by hash after the owning shard replicates", async () => {
    const dirA = await tempDirectory()
    const dirB = await tempDirectory()
    const backendA = new FileBackend(dirA)
    const graphA = new MemoryGraph(new ShardLog(backendA, "na"))
    await graphA.createEntities([
      { name: "Ada", entityType: "person", observations: ["note: attach"] },
    ])
    const blobStoreA = new BlobStore(backendA)
    const bytes = new TextEncoder().encode("binary attachment")
    const meta = await blobStoreA.put(bytes, "text/plain", "note.txt")
    await graphA.attachBlob({
      entityName: "Ada",
      content: "note: attach",
      hash: meta.hash,
      mime: "text/plain",
      name: "note.txt",
    })
    const portA = await freePort()
    const portB = await freePort()
    await startDaemon("na", dirA, portA)
    const b = await startDaemon("nb", dirB, portB, `na@127.0.0.1:${portA}`)
    await until(async () => {
      await b.syncOnce()
      const ops = await new ShardLog(new FileBackend(dirB), "na", undefined).read()
      if (!ops.some((operation) => operation.type === "observation.attachment")) {
        return false
      }
      const pulled = await new BlobStore(new FileBackend(dirB)).get(meta.hash)
      return pulled !== undefined && Buffer.from(pulled.bytes).equals(Buffer.from(bytes))
    })
    const storeB = new BlobStore(new FileBackend(join(dirB)))
    const pulled = await storeB.get(meta.hash)
    expect(pulled?.mime).toBe("text/plain")
    expect(pulled?.name).toBe("note.txt")
    expect(Buffer.from(pulled?.bytes ?? []).toString("utf8")).toBe("binary attachment")
  })

  it("does not pull a blob after its attachment metadata was cleared", async () => {
    const dirA = await tempDirectory()
    const dirB = await tempDirectory()
    const backendA = new FileBackend(dirA)
    const graphA = new MemoryGraph(new ShardLog(backendA, "na"))
    await graphA.createEntities([
      { name: "Ada", entityType: "person", observations: ["note: attach"] },
    ])
    const blobStoreA = new BlobStore(backendA)
    const meta = await blobStoreA.put(
      new TextEncoder().encode("cleared attachment"),
      "text/plain",
      "note.txt",
    )
    await graphA.attachBlob({
      entityName: "Ada",
      content: "note: attach",
      hash: meta.hash,
      mime: "text/plain",
      name: "note.txt",
    })
    await graphA.appendDrafts([
      {
        type: "observation.metadata.clear",
        entityName: "Ada",
        content: "note: attach",
        fields: ["attachment"],
      },
    ])
    const portA = await freePort()
    const portB = await freePort()
    await startDaemon("na", dirA, portA)
    const b = await startDaemon("nb", dirB, portB, `na@127.0.0.1:${portA}`)
    await until(async () => {
      await b.syncOnce()
      const ops = await new ShardLog(new FileBackend(dirB), "na").read()
      return ops.some((operation) => operation.type === "observation.metadata.clear")
    })
    expect(await new BlobStore(new FileBackend(dirB)).get(meta.hash)).toBeUndefined()
  })

  it("fetches an attachment eagerly when a pushed shard adds it, without waiting for a round", async () => {
    const dirA = await tempDirectory()
    const dirB = await tempDirectory()
    const backendA = new FileBackend(dirA)
    const graphA = new MemoryGraph(new ShardLog(backendA, "na"))
    await graphA.createEntities([
      { name: "Ada", entityType: "person", observations: ["note: attach"] },
    ])
    const blobStoreA = new BlobStore(backendA)
    const bytes = new TextEncoder().encode("eager attachment")
    const meta = await blobStoreA.put(bytes, "text/plain", "note.txt")
    const portA = await freePort()
    const portB = await freePort()
    const a = await startDaemon("na", dirA, portA, `nb@127.0.0.1:${portB}`)
    const b = await startDaemon("nb", dirB, portB, `na@127.0.0.1:${portA}`)
    await until(async () => {
      await b.syncOnce()
      const ops = await new ShardLog(new FileBackend(dirB), "na").read()
      return ops.some((operation) => operation.type === "entity.create")
    })
    await a.syncOnce()
    await graphA.attachBlob({
      entityName: "Ada",
      content: "note: attach",
      hash: meta.hash,
      mime: "text/plain",
      name: "note.txt",
    })
    await until(async () => {
      const pulled = await new BlobStore(new FileBackend(dirB)).get(meta.hash)
      return pulled !== undefined && Buffer.from(pulled.bytes).equals(Buffer.from(bytes))
    })
    const storeB = new BlobStore(new FileBackend(dirB))
    expect(await storeB.get(meta.hash)).toBeDefined()
  })
})
