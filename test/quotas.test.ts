// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdir, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createMemoryGraph } from "../src/config.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { healthFor } from "../src/health.js"
import { quotaUsage } from "../src/quota.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { connect } from "./support/rpc.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-quota-")
  directories.push(directory)
  return directory
}

async function setQuota(directory: string, quota: unknown): Promise<void> {
  await mkdir(join(directory, "config"), { recursive: true })
  await writeFile(join(directory, "config", "quotas.json"), JSON.stringify(quota))
}

function graphIn(directory: string, node = "n1"): MemoryGraph {
  return new MemoryGraph(new ShardLog(new FileBackend(directory), node))
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("F30 per-scope quotas and usage", () => {
  it("refuses a local write over the entity or observation quota and leaves the store untouched", async () => {
    const directory = await tempDirectory()
    await setQuota(directory, { maxEntities: 1, maxObservations: 1 })
    const graph = graphIn(directory)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    const before = await graph.readGraph()
    await graph.updateEntities([{ name: "Ada", entityType: "company" }])
    expect((await graph.readGraph()).entities[0]?.entityType).toBe("company")
    await graph.updateEntities([{ name: "Ada", entityType: "person" }])
    expect(await graph.readGraph()).toEqual(before)
    await expect(
      graph.createEntities([{ name: "Bob", entityType: "person", observations: [] }]),
    ).rejects.toThrow(/quota exceeded.*entities/)
    expect(await graph.readGraph()).toEqual(before)

    await graph.addObservations([{ entityName: "Ada", contents: ["role: analyst"] }])
    const withObservation = await graph.readGraph()
    await expect(
      graph.addObservations([{ entityName: "Ada", contents: ["city: Rome"] }]),
    ).rejects.toThrow(/quota exceeded.*observations/)
    expect(await graph.readGraph()).toEqual(withObservation)

    const usage = await quotaUsage(graph)
    expect(usage).toMatchObject({
      scope: "default",
      entities: 1,
      observations: 1,
      limits: { maxEntities: 1, maxObservations: 1 },
    })
    expect(usage.remaining.entities).toBe(0)
    expect(usage.remaining.observations).toBe(0)
  })

  it("accepts replicated peer shards past quota, flags health and still allows cleanup", async () => {
    const directory = await tempDirectory()
    await setQuota(directory, { maxEntities: 1 })
    const graph = graphIn(directory, "n1")
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    await new ShardLog(new FileBackend(directory), "peer").append([
      { type: "entity.create", name: "Peer", entityType: "person" },
    ])
    const current = await graph.readGraph()
    expect(current.entities.map((entity) => entity.name)).toEqual(["Ada", "Peer"])
    const usage = await quotaUsage(graph)
    expect(usage.entities).toBe(2)
    expect(usage.overQuota.join("; ")).toContain("entities 2 exceeds limit 1")

    const health = await healthFor(graph)
    expect(health.warnings.some((warning) => warning.includes("over quota"))).toBe(true)

    await graph.deleteEntities(["Ada"])
    expect((await graph.readGraph()).entities.map((entity) => entity.name)).toEqual(["Peer"])
  })

  it("allows renaming an entity with duplicate observations at the observation quota", async () => {
    const directory = await tempDirectory()
    await setQuota(directory, { maxObservations: 2 })
    const graph = graphIn(directory)
    await graph.appendDrafts([
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "role: analyst", slot: 0 },
      { type: "observation.add", entityName: "Ada", content: "role: analyst", slot: 1 },
    ])
    await graph.updateEntities([{ name: "Ada", newName: "Ada Lovelace" }])
    const renamed = (await graph.readGraph()).entities[0]
    expect(renamed?.name).toBe("Ada Lovelace")
    expect(renamed?.observations).toEqual(["role: analyst", "role: analyst"])
  })

  it("ages the authored-operation rate window and frees capacity", async () => {
    const directory = await tempDirectory()
    await setQuota(directory, { maxOpsPerWindow: 1, windowMs: 60_000 })
    const graph = graphIn(directory)
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    expect((await quotaUsage(graph)).opsWindow).toBe(1)
    await expect(
      graph.createEntities([{ name: "Bob", entityType: "person", observations: [] }]),
    ).rejects.toThrow(/quota exceeded.*opsWindow/)

    const later = new Date(Date.now() + 120_000)
    const aged = await quotaUsage(graph, { now: later })
    expect(aged.opsWindow).toBe(0)
  })

  it("exposes usage through memory://quota and allows cleanup over a bytes limit", async () => {
    const directory = await tempDirectory()
    const graph = graphIn(directory)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    await setQuota(directory, { maxBytes: 1 })
    const over = await quotaUsage(graph)
    expect(over.overQuota[0]).toContain("bytes")
    await expect(
      graph.setObservations([{ entityName: "Ada", key: "role", value: "longer" }]),
    ).rejects.toThrow(/quota exceeded.*bytes/)
    await graph.deleteEntities(["Ada"])
    expect((await graph.readGraph()).entities).toEqual([])
    await expect(
      graph.createEntities([{ name: "Bob", entityType: "person", observations: [] }]),
    ).rejects.toThrow(/quota exceeded.*bytes/)

    const client = connect(graph)
    await client.initialize()
    const response = await client.request("resources/read", { uri: "memory://quota" })
    const body = JSON.parse(
      (response.result as { contents: { text: string }[] }).contents[0]?.text as string,
    ) as { scope: string; limits: { maxBytes: number }; overQuota: string[] }
    expect(body.scope).toBe("default")
    expect(body.limits.maxBytes).toBe(1)
    expect(body.overQuota[0]).toContain("bytes")
    await client.close()
  })

  it("rejects unknown quota fields and malformed soft warnings", async () => {
    const directory = await tempDirectory()
    const graph = graphIn(directory)
    await setQuota(directory, { maxEntities: 5, unknown: 1 })
    await expect(quotaUsage(graph)).rejects.toThrow(/unknown field/)
    await setQuota(directory, { maxEntities: 5, softWarnings: { entities: -1 } })
    await expect(quotaUsage(graph)).rejects.toThrow(/softWarnings\.entities/)
    await setQuota(directory, { maxEntities: 5, softWarnings: { entites: 1 } })
    await expect(quotaUsage(graph)).rejects.toThrow(/softWarnings\."entites"/)
  })

  it("enforces quotas through createMemoryGraph from environment configuration", async () => {
    const directory = await tempDirectory()
    await setQuota(directory, { maxEntities: 0 })
    const env = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const graph = createMemoryGraph(env)
    await expect(
      graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }]),
    ).rejects.toThrow(/quota exceeded/)
  })
})
