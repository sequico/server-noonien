// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ReplicaStore } from "../src/gossip/replica.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { loadSealingKey, openText, SealedBackend, sealShardText, sealText } from "../src/sealing.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-sealing-")
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

async function keyFile(directory: string, name: string, byte: string): Promise<string> {
  const path = join(directory, name)
  await writeFile(path, `${Buffer.alloc(32, byte).toString("hex")}\n`)
  return path
}

describe("F13 encryption at rest", () => {
  it("appends, compacts and reads sealed shards with the same key and fails on the wrong key", async () => {
    const directory = await tempDirectory()
    const key = loadSealingKey(await keyFile(directory, "key-a.txt", "a"))
    const sealed = new SealedBackend(new FileBackend(join(directory, "store")), key)
    const log = new ShardLog(sealed, "n1")
    const graph = new MemoryGraph(log)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: value"] },
    ])
    await graph.addObservations([{ entityName: "Ada", contents: ["second: line"] }])
    await log.compact()
    expect((await graph.readGraph()).entities[0]?.observations).toContain("secret: value")
    const raw = await new FileBackend(join(directory, "store")).read("n1.jsonl")
    expect(raw).not.toContain("secret: value")
    expect(raw).toContain("noonienSealed")

    const wrong = loadSealingKey(await keyFile(directory, "key-b.txt", "b"))
    const wrongBackend = new SealedBackend(new FileBackend(join(directory, "store")), wrong)
    await expect(new ShardLog(wrongBackend, "n1").read()).rejects.toThrow(/wrong key/)
  })

  it("refuses plaintext downgrade and ciphertext swapped between positions", async () => {
    const directory = await tempDirectory()
    const storeDir = join(directory, "store")
    const key = loadSealingKey(await keyFile(directory, "key.txt", "e"))
    const raw = new FileBackend(storeDir)
    const sealed = new SealedBackend(raw, key)
    const bytes = new TextEncoder().encode("payload")
    await sealed.putObject("blobs/a", bytes, undefined)
    await sealed.putObject("blobs/b", bytes, undefined)
    const a = await raw.getObject("blobs/a")
    const b = await raw.getObject("blobs/b")
    expect(a).toBeDefined()
    expect(b).toBeDefined()
    if (a !== undefined && b !== undefined) {
      await raw.putObject("blobs/a", b.bytes, a.token)
    }
    await expect(sealed.getObject("blobs/a")).rejects.toThrow(/cannot be decrypted/)
    const keyed = sealText(key, "secret", "state/a")
    expect(openText(key, keyed, "state/a")).toBe("secret")
    await expect(async () => openText(key, keyed, "state/b")).rejects.toThrow(/cannot be decrypted/)
    await raw.putObject("n1.jsonl", "plain words\n", undefined)
    await expect(new ShardLog(sealed, "n1").read()).rejects.toThrow(/unsealed/)
  })

  it("binds sealed objects and shards to their scope as well as their local name", async () => {
    const directory = await tempDirectory()
    const storeDir = join(directory, "store")
    const key = loadSealingKey(await keyFile(directory, "scope-key.txt", "f"))
    const raw = new FileBackend(storeDir)
    const alpha = new SealedBackend(raw.scoped("alpha"), key, { scope: "alpha" })
    const bytes = new TextEncoder().encode("alpha secret")
    await alpha.putObject("blobs/shared", bytes, undefined)
    const stored = await raw.getObject("scopes/alpha/blobs/shared")
    expect(stored).toBeDefined()
    if (stored === undefined) {
      return
    }
    await raw.putObject("blobs/shared", stored.bytes, undefined)
    const defaultScope = new SealedBackend(raw, key)
    await expect(defaultScope.getObject("blobs/shared")).rejects.toThrow(/cannot be decrypted/)
  })

  it("reseals the sealed scope container marker", async () => {
    const directory = await tempDirectory()
    const oldKey = loadSealingKey(await keyFile(directory, "scope-old.txt", "a"))
    const newKey = loadSealingKey(await keyFile(directory, "scope-new.txt", "b"))
    const raw = new MemoryBackend()
    const alpha = new SealedBackend(raw.scoped("alpha"), oldKey, { scope: "alpha" })
    await alpha.putObject(".keep", "", undefined)
    expect(await raw.getObject("scopes/alpha/.keep")).toBeDefined()
    expect(await alpha.reseal(newKey)).toEqual({ shards: 0, objects: 1 })
    await expect(
      new SealedBackend(raw.scoped("alpha"), oldKey, { scope: "alpha" }).getObject(".keep"),
    ).rejects.toThrow(/wrong key/)
    const rotated = await new SealedBackend(raw.scoped("alpha"), newKey, {
      scope: "alpha",
    }).getObject(".keep")
    expect(rotated?.bytes).toEqual(new Uint8Array())
  })

  it("encrypts binary objects, checkpoints and replica reads, and reseals idempotently", async () => {
    const directory = await tempDirectory()
    const storeDir = join(directory, "store")
    const oldKey = loadSealingKey(await keyFile(directory, "old.txt", "c"))
    const newKey = loadSealingKey(await keyFile(directory, "new.txt", "d"))
    const raw = new FileBackend(storeDir)
    const sealed = new SealedBackend(raw, oldKey)
    const bytes = new Uint8Array([0, 1, 2, 255, 254])
    await sealed.putObject("blobs/deadbeef", bytes, undefined)
    expect((await sealed.getObject("blobs/deadbeef"))?.bytes).toEqual(bytes)
    const rawObject = await raw.getObject("blobs/deadbeef")
    expect(rawObject?.bytes).not.toEqual(bytes)

    const keyObject = await raw.getObject("state/n1/checkpoint.json")
    expect(keyObject).toBeUndefined()
    await sealed.putObject("state/n1/checkpoint.json", '{"ok":true}', undefined)
    expect(await raw.getObject("state/n1/checkpoint.json")).toBeDefined()

    const graph = new MemoryGraph(new ShardLog(sealed, "n1"))
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["plain: data"] },
    ])
    const secondGraph = new MemoryGraph(new ShardLog(sealed, "n2"))
    await secondGraph.createEntities([
      { name: "Bob", entityType: "person", observations: ["other: data"] },
    ])
    const replica = new ReplicaStore(storeDir, "n1", undefined, sealed)
    expect((await replica.opsAfter("n1", -1)).length).toBeGreaterThan(0)

    // Simulate an interrupted rotation: one shard is already under the new key.
    const rawShard = (await raw.read("n1.jsonl")) as string
    const plaintext = "entity line\n"
    await raw.replace("n1.jsonl", sealShardText(newKey, plaintext, "n1.jsonl"), rawShard)
    const rotated = await sealed.reseal(newKey)
    expect(rotated.shards).toBeGreaterThanOrEqual(1)
    expect(rotated.objects).toBeGreaterThanOrEqual(2)
    const again = await new SealedBackend(raw, newKey).reseal(newKey)
    expect(again).toEqual({ shards: 0, objects: 0 })
    const newSealed = new SealedBackend(raw, newKey)
    expect((await newSealed.getObject("blobs/deadbeef"))?.bytes).toEqual(bytes)
    await expect(new SealedBackend(raw, oldKey).getObject("blobs/deadbeef")).rejects.toThrow(
      /wrong key/,
    )
  })
})
