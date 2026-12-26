// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { PeerKnowledge, peersPath, resealPeerKnowledgeFiles } from "../../src/gossip/knowledge.js"
import { PeerInfoSchema } from "../../src/gossip/protocol.js"
import { loadSealingKey } from "../../src/sealing.js"

const directories: string[] = []

async function tempPath(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "noonien-knowledge-"))
  directories.push(directory)
  return join(directory, ".nooniend-peers.json")
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true })))
})

describe("PeerKnowledge", () => {
  it("reseals daemon knowledge files across the root and every scope", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-knowledge-"))
    directories.push(directory)
    const scopeDirectory = join(directory, "scopes", "alpha")
    await mkdir(scopeDirectory, { recursive: true })
    const oldPath = join(directory, "old.key")
    const newPath = join(directory, "new.key")
    await writeFile(oldPath, `${"a".repeat(64)}\n`)
    await writeFile(newPath, `${"b".repeat(64)}\n`)
    const oldKey = loadSealingKey(oldPath)
    const nextKey = loadSealingKey(newPath)
    for (const target of [directory, scopeDirectory]) {
      const knowledge = await PeerKnowledge.load(peersPath(target), oldKey)
      knowledge.record("peer-a", new Map([["peer-a", 2]]), 10)
      await knowledge.save()
    }
    expect(await resealPeerKnowledgeFiles(directory, oldKey, nextKey)).toBe(2)
    expect((await PeerKnowledge.load(peersPath(directory), nextKey)).nodes()).toEqual(["peer-a"])
    expect((await PeerKnowledge.load(peersPath(scopeDirectory), nextKey)).nodes()).toEqual([
      "peer-a",
    ])
    expect(await resealPeerKnowledgeFiles(directory, oldKey, nextKey)).toBe(0)
  })

  it("rejects unsafe advertised scopes and never persists invalid metadata", async () => {
    const base = {
      node: "peer-a",
      address: "peer-a:49778",
      version: 1,
      protocol: 1,
    }
    expect(PeerInfoSchema.safeParse({ ...base, scopes: ["bad scope"] }).success).toBe(false)
    expect(PeerInfoSchema.safeParse({ ...base, scopes: ["../escape"] }).success).toBe(false)
    expect(PeerInfoSchema.safeParse({ ...base, capabilities: ["x".repeat(129)] }).success).toBe(
      false,
    )
    const path = await tempPath()
    const knowledge = await PeerKnowledge.load(path)
    knowledge.record("peer-a", new Map(), 10, {
      capabilities: ["v2", "", "x".repeat(129)],
      scopes: ["team", "bad scope", "../escape"],
    })
    await knowledge.save()
    const reloaded = await PeerKnowledge.load(path)
    expect(reloaded.capabilities("peer-a")).toEqual(["v2"])
    expect(reloaded.scopes("peer-a")).toEqual(["team"])
    expect(reloaded.blanketCount()).toBe(0)

    const legacy = await tempPath()
    await writeFile(
      legacy,
      JSON.stringify({
        "peer-b": {
          lastSeen: 1,
          shards: {},
          capabilities: ["v2", "", "x".repeat(129)],
          scopes: ["team", "bad scope", "../escape"],
        },
      }),
    )
    const loadedLegacy = await PeerKnowledge.load(legacy)
    expect(loadedLegacy.nodes()).toEqual(["peer-b"])
    expect(loadedLegacy.capabilities("peer-b")).toEqual(["v2"])
    expect(loadedLegacy.scopes("peer-b")).toEqual(["team"])
    expect(loadedLegacy.blanketCount()).toBe(0)
  })

  it("keeps a sealed knowledge file readable after the store moves", async () => {
    const first = await mkdtemp(join(tmpdir(), "noonien-knowledge-"))
    const second = await mkdtemp(join(tmpdir(), "noonien-knowledge-"))
    directories.push(first, second)
    const keyPath = join(first, "key")
    await writeFile(keyPath, `${"k".repeat(64)}\n`)
    const key = loadSealingKey(keyPath)
    const source = join(first, "scopes", "alpha")
    const target = join(second, "scopes", "alpha")
    await mkdir(source, { recursive: true })
    await mkdir(target, { recursive: true })
    const knowledge = await PeerKnowledge.load(peersPath(source), key)
    knowledge.record("peer-a", new Map([["peer-a", 2]]), 10)
    await knowledge.save()
    await writeFile(peersPath(target), await readFile(peersPath(source), "utf8"))
    expect((await PeerKnowledge.load(peersPath(target), key)).nodes()).toEqual(["peer-a"])
  })

  it("starts empty when the record does not exist", async () => {
    const knowledge = await PeerKnowledge.load(await tempPath())
    expect(knowledge.frontier("a")).toBeUndefined()
    expect(knowledge.lastSeen("a")).toBeUndefined()
  })

  it("records a peer's frontier and last exchange time", async () => {
    const knowledge = await PeerKnowledge.load(await tempPath())
    knowledge.record(
      "a",
      new Map([
        ["a", 4],
        ["b", 7],
      ]),
      1000,
    )
    expect(knowledge.frontier("a")).toEqual(
      new Map([
        ["a", 4],
        ["b", 7],
      ]),
    )
    expect(knowledge.lastSeen("a")).toBe(1000)
  })

  it("keeps the greatest frontier a peer was ever seen to hold", async () => {
    const knowledge = await PeerKnowledge.load(await tempPath())
    knowledge.record("a", new Map([["b", 5]]), 10)
    // A later, smaller report must not erase what the peer once knew: it could have
    // authored a competing operation on any element it held.
    knowledge.record("a", new Map([["b", 2]]), 20)
    expect(knowledge.frontier("a")).toEqual(new Map([["b", 5]]))
    expect(knowledge.lastSeen("a")).toBe(20)
  })

  it("lists the peers it has a record for, without a departed one", async () => {
    const knowledge = await PeerKnowledge.load(await tempPath())
    knowledge.record("a", new Map([["a", 1]]), 1)
    knowledge.record("b", new Map([["b", 1]]), 2)
    knowledge.forget("a")
    expect(knowledge.nodes()).toEqual(["b"])
  })

  it("writes once for the announcement, then only when a record changed", async () => {
    const path = await tempPath()
    const knowledge = await PeerKnowledge.load(path)
    // The first write is how the daemon announces it owns the directory, so it happens
    // even with nothing recorded.
    expect(await knowledge.save()).toBe(true)
    // A round that learned nothing must not rewrite the file.
    expect(await knowledge.save()).toBe(false)
    knowledge.record("a", new Map([["b", 1]]), 10)
    expect(await knowledge.save()).toBe(true)
    expect(await knowledge.save()).toBe(false)
    knowledge.forget("a")
    expect(await knowledge.save()).toBe(true)
    // Forgetting a peer it never knew changes nothing, so nothing is written.
    knowledge.forget("ghost")
    expect(await knowledge.save()).toBe(false)
    expect(await (await PeerKnowledge.load(path)).frontier("a")).toBeUndefined()
  })

  it("round-trips through disk", async () => {
    const path = await tempPath()
    const first = await PeerKnowledge.load(path)
    first.record("a", new Map([["b", 2]]), 42)
    await first.save()
    const second = await PeerKnowledge.load(path)
    expect(second.frontier("a")).toEqual(new Map([["b", 2]]))
    expect(second.lastSeen("a")).toBe(42)
  })

  it("keeps the reserved keys out of the peer set", async () => {
    const path = await tempPath()
    await writeFile(
      path,
      JSON.stringify({
        good: { lastSeen: 2, shards: { a: 3 } },
        "@retired": { a: 3 },
        "@blankets": ["gone"],
      }),
    )
    const knowledge = await PeerKnowledge.load(path)
    // A node id may not contain "@", so the loader reads the reserved keys as "not a
    // peer" and never throws on them, and the durable protection is read explicitly.
    expect(knowledge.nodes()).toEqual(["good"])
    expect(knowledge.retiredFrontier()).toEqual(new Map([["a", 3]]))
    expect(knowledge.blanketCount()).toBe(1)
  })

  it("merges retired frontiers elementwise, never regressing", async () => {
    const knowledge = await PeerKnowledge.load(await tempPath())
    knowledge.retire(
      new Map([
        ["a", 4],
        ["b", 2],
      ]),
    )
    knowledge.retire(
      new Map([
        ["a", 1],
        ["c", 7],
      ]),
    )
    // The maximum, not the latest: a threshold once known may not shrink, or an element
    // that peer could still contest would silently become collectable.
    expect(knowledge.retiredFrontier()).toEqual(
      new Map([
        ["a", 4],
        ["b", 2],
        ["c", 7],
      ]),
    )
  })

  it("keeps a blanket through forget, and clears it on depart", async () => {
    const knowledge = await PeerKnowledge.load(await tempPath())
    knowledge.record("a", new Map([["a", 1]]), 10)
    knowledge.blanket("a")
    knowledge.forget("a")
    expect(knowledge.nodes()).toEqual([])
    // Retirement drops the live record but keeps the protection; departure forfeits it.
    expect(knowledge.blanketCount()).toBe(1)
    knowledge.depart("a")
    expect(knowledge.blanketCount()).toBe(0)
  })

  it("lifts the blanket when a retired node records a fresh exchange", async () => {
    const knowledge = await PeerKnowledge.load(await tempPath())
    knowledge.record("a", new Map([["a", 1]]), 10)
    knowledge.blanket("a")
    knowledge.forget("a")
    expect(knowledge.blanketCount()).toBe(1)
    knowledge.record("a", new Map([["a", 1]]), 20)
    expect(knowledge.blanketCount()).toBe(0)
    expect(knowledge.nodes()).toEqual(["a"])
    expect(knowledge.frontier("a")).toEqual(new Map([["a", 1]]))
  })

  it("round-trips the retained protection through disk", async () => {
    const path = await tempPath()
    const first = await PeerKnowledge.load(path)
    first.retire(new Map([["a", 2]]))
    first.blanket("gone")
    await first.save()
    const second = await PeerKnowledge.load(path)
    expect(second.retiredFrontier()).toEqual(new Map([["a", 2]]))
    expect(second.blanketCount()).toBe(1)
  })

  it("rejects a corrupt retained protection loudly", async () => {
    // A malformed peer record is dropped because with no frontier the node keeps
    // conservatively blocking. A malformed *threshold* would do the opposite — unblock
    // an element the retired peer could still contest — so it is never ignored.
    const badNumber = await tempPath()
    await writeFile(badNumber, JSON.stringify({ "@retired": { a: "x" } }))
    await expect(PeerKnowledge.load(badNumber)).rejects.toThrow(/corrupt/)
    const badShape = await tempPath()
    await writeFile(badShape, JSON.stringify({ "@blankets": "gone" }))
    await expect(PeerKnowledge.load(badShape)).rejects.toThrow(/corrupt/)
  })

  it("forgets a departed peer", async () => {
    const knowledge = await PeerKnowledge.load(await tempPath())
    knowledge.record("a", new Map([["a", 1]]), 10)
    knowledge.forget("a")
    expect(knowledge.frontier("a")).toBeUndefined()
    expect(knowledge.lastSeen("a")).toBeUndefined()
  })

  it("rejects a corrupt record loudly", async () => {
    const path = await tempPath()
    await writeFile(path, "{not json")
    await expect(PeerKnowledge.load(path)).rejects.toThrow()
  })

  it("drops an unsafe node id and blankets a peer record it cannot read", async () => {
    const path = await tempPath()
    await writeFile(
      path,
      JSON.stringify({
        "../evil": { lastSeen: 1, shards: { a: 1 } },
        good: { lastSeen: 2, shards: { a: 3 } },
        badSeen: { lastSeen: "x", shards: {} },
        badShard: { lastSeen: 1, shards: { a: "y" } },
        // An author a frontier names must be a safe node id too: it is merged into the
        // retired frontier and written under `@retired`, whose parser would refuse it.
        badAuthor: { lastSeen: 3, shards: { "../evil": 1 } },
      }),
    )
    const knowledge = await PeerKnowledge.load(path)
    expect(knowledge.nodes()).toEqual(["good"])
    expect(knowledge.frontier("good")).toEqual(new Map([["a", 3]]))
    // A record we cannot read is a peer whose protection we do not know. Dropping it
    // silently would read as "this peer holds nothing" — an unblock — so each one
    // keeps a blanket: every element pinned until an operator resolves it.
    expect(knowledge.blanketCount()).toBe(3)
    // A key that cannot be a shard stem is not a peer: no record, no blanket.
    expect(knowledge.nodes()).not.toContain("../evil")
  })

  it("rejects an empty record, as a crash that lost the write leaves one", async () => {
    // The rename is atomic and the bytes behind it are synced, so the only way an
    // existing file has no content is a crash. Reading it as "no record" would forget
    // every frontier and stop failing loudly about it.
    const path = await tempPath()
    await writeFile(path, "")
    await expect(PeerKnowledge.load(path)).rejects.toThrow(/corrupt/)
    await writeFile(path, "\n")
    await expect(PeerKnowledge.load(path)).rejects.toThrow(/corrupt/)
  })
})
