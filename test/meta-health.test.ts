// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { withAuthoringContext } from "../src/actor.js"
import { auditTrail } from "../src/audit.js"
import { createMemoryGraph } from "../src/config.js"
import { readAllExportMarkers } from "../src/export-store.js"
import { PeerKnowledge, peersPath } from "../src/gossip/knowledge.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { compareOperations } from "../src/graph/operations.js"
import { healthFor } from "../src/health.js"
import { startHttpServer } from "../src/http.js"
import { defaultLocalStateFile, storeId } from "../src/local-state.js"
import { loadSealingKey } from "../src/sealing.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { ownValue } from "./support/properties.js"
import { connect } from "./support/rpc.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-meta-")
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("F16/F21/F22 metadata and health surfaces", () => {
  it("serves HTTP metrics without materializing a checkpoint", async () => {
    const directory = await tempDirectory()
    await new ShardLog(new FileBackend(directory), "m1").append([
      { type: "entity.create", name: "Ada", entityType: "person" },
    ])
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "file",
        NOONIEN_NODE_ID: "m1",
        NOONIEN_DIR: directory,
      },
      host: "127.0.0.1",
      port: 0,
    })
    try {
      const response = await fetch(`${handle.url}/metrics`)
      expect(response.status).toBe(200)
      await response.text()
    } finally {
      await handle.close()
    }
    expect(await new FileBackend(directory).getObject("state/m1/checkpoint.json")).toBeUndefined()
  })

  it("carries actor attribution on meta=1 and sorts audit like history", async () => {
    const graph = new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
    const actor = { kind: "http" as const, subject: "alice", transport: "streamable-http" }
    await withAuthoringContext({ actor }, async () => {
      await graph.createEntities([
        { name: "Ada", entityType: "person", observations: ["role: analyst"] },
      ])
    })
    const client = connect(graph)
    await client.initialize()
    const response = await client.request("resources/read", {
      uri: "memory://knowledge-graph?meta=1",
    })
    const body = JSON.parse(
      (response.result as { contents: { text: string }[] }).contents[0]?.text as string,
    ) as {
      actors: {
        entities: Record<string, unknown>
        observations: Record<string, Record<string, unknown>>
      }
      metadata: Record<string, Record<string, { actor?: unknown; version?: string }>>
    }
    expect(body.actors.entities["Ada"]).toEqual(actor)
    expect(body.actors.observations["Ada"]?.["role: analyst"]).toEqual(actor)
    expect(body.metadata["Ada"]?.["role: analyst"]?.actor).toEqual(actor)
    expect(body.metadata["Ada"]?.["role: analyst"]?.version).toBeDefined()
    await client.close()

    const ops = await graph.readOperations()
    const entries = auditTrail(ops)
    const expected = [...ops].sort((left, right) => compareOperations(right, left))
    expect(entries.map((entry) => entry.id)).toEqual(expected.map((op) => op.id))
  })

  it("keeps meta=1 actors and metadata for prototype-named entities and observations", async () => {
    const graph = new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
    const actor = { kind: "http" as const, subject: "alice", transport: "streamable-http" }
    await withAuthoringContext({ actor }, async () => {
      await graph.createEntities([
        { name: "__proto__", entityType: "person", observations: ["__proto__"] },
      ])
    })
    const client = connect(graph)
    await client.initialize()
    const response = await client.request("resources/read", {
      uri: "memory://knowledge-graph?meta=1",
    })
    const body = JSON.parse(
      (response.result as { contents: { text: string }[] }).contents[0]?.text as string,
    ) as {
      actors: {
        entities: Record<string, unknown>
        observations: Record<string, Record<string, unknown>>
      }
      metadata: Record<string, Record<string, { actor?: unknown; version?: string }>>
    }
    expect(Object.hasOwn(body.actors.entities, "__proto__")).toBe(true)
    expect(ownValue(body.actors.entities, "__proto__")).toEqual(actor)
    expect(Object.hasOwn(body.actors.observations, "__proto__")).toBe(true)
    const observations = ownValue<Record<string, unknown>>(body.actors.observations, "__proto__")
    expect(Object.hasOwn(observations ?? {}, "__proto__")).toBe(true)
    expect(ownValue(observations, "__proto__")).toEqual(actor)
    expect(Object.hasOwn(body.metadata, "__proto__")).toBe(true)
    const metadata = ownValue<Record<string, { actor?: unknown; version?: string }>>(
      body.metadata,
      "__proto__",
    )
    expect(Object.hasOwn(metadata ?? {}, "__proto__")).toBe(true)
    expect(ownValue<{ actor?: unknown; version?: string }>(metadata, "__proto__")?.actor).toEqual(
      actor,
    )
    expect(
      ownValue<{ actor?: unknown; version?: string }>(metadata, "__proto__")?.version,
    ).toBeDefined()
    await client.close()
  })

  it("keeps meta=1 versions and actors at the asOf cut", async () => {
    const graph = new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
    const firstActor = { kind: "http" as const, subject: "alice", transport: "streamable-http" }
    const secondActor = { kind: "http" as const, subject: "bob", transport: "streamable-http" }
    await withAuthoringContext({ actor: firstActor }, async () => {
      await graph.createEntities([
        { name: "Ada", entityType: "person", observations: ["role: analyst"] },
      ])
    })
    const cutVersion = (await graph.graphVersions()).entities.get("Ada")
    await new Promise((resolve) => setTimeout(resolve, 15))
    const cutIso = new Date().toISOString()
    await new Promise((resolve) => setTimeout(resolve, 15))
    await withAuthoringContext({ actor: secondActor }, async () => {
      await graph.addObservations([{ entityName: "Ada", contents: ["city: Rome"] }])
    })
    const client = connect(graph)
    await client.initialize()
    const response = await client.request("resources/read", {
      uri: `memory://knowledge-graph?asOf=${encodeURIComponent(cutIso)}&meta=1`,
    })
    const body = JSON.parse(
      (response.result as { contents: { text: string }[] }).contents[0]?.text as string,
    ) as {
      entities: { name: string; observations: string[] }[]
      actors: { entities: Record<string, unknown> }
      metadata: Record<string, Record<string, { actor?: unknown }>>
      versions: { entities: Record<string, string> }
    }
    expect(body.entities.find((entity) => entity.name === "Ada")?.observations).toEqual([
      "role: analyst",
    ])
    expect(body.versions.entities["Ada"]).toBe(cutVersion)
    expect(body.actors.entities["Ada"]).toEqual(firstActor)
    expect(body.metadata["Ada"]?.["role: analyst"]?.actor).toEqual(firstActor)
    await client.close()
  })

  it("counts hygiene issues in relation types", async () => {
    const graph = new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: [] },
      { name: "Bob", entityType: "person", observations: [] },
    ])
    await graph.createRelations([{ from: "Ada", to: "Bob", relationType: "knows\u202e" }])
    expect((await healthFor(graph)).hygiene).toBe(1)
  })

  it("keeps prototype-named node watermarks in health", async () => {
    const graph = new MemoryGraph(new ShardLog(new MemoryBackend(), "__proto__"))
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    const health = await healthFor(graph)
    const healthWatermarks = health.mesh.store?.watermarks ?? {}
    expect(Object.hasOwn(healthWatermarks, "__proto__")).toBe(true)
    expect(ownValue<number>(healthWatermarks, "__proto__")).toBeGreaterThanOrEqual(0)
  })

  it("resolves store-local state paths identically and reports fallback store facts", async () => {
    const directory = await tempDirectory()
    const base = {
      NOONIEN_BACKEND: "file",
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
    }
    const config = { backend: "file" as const, directory, bucket: "", prefix: "", scope: "default" }
    const id = storeId(config as never)
    const env = {
      ...base,
      XDG_RUNTIME_DIR: "/run/user/1000",
      NOONIEND_LOCAL_STATE_DIR: "/var/lib/noonien-state",
    }
    expect(defaultLocalStateFile(env)).toBe(join("/var/lib/noonien-state", id, "daemon.json"))
    expect(defaultLocalStateFile(base)).toMatch(
      /[/\\]\.local[/\\]state[/\\]noonien[/\\][0-9a-f]{16}[/\\]daemon\.json$/,
    )
    expect(defaultLocalStateFile({ ...base, HOME: "/home/tester" })).toBe(
      join("/home/tester", ".local", "state", "noonien", id, "daemon.json"),
    )
    expect(defaultLocalStateFile({ ...base, XDG_RUNTIME_DIR: "/run/user/1000" })).toBe(
      join("/run/user/1000", "noonien", id, "daemon.json"),
    )
    expect(defaultLocalStateFile({ ...base, NOONIEND_LOCAL_STATE_FILE: "/tmp/custom.json" })).toBe(
      "/tmp/custom.json",
    )
    expect(
      defaultLocalStateFile({
        ...base,
        HOME: "/home/tester",
        NOONIEND_LOCAL_STATE_FILE: "~/custom.json",
      }),
    ).toBe("/home/tester/custom.json")
    expect(
      defaultLocalStateFile({
        ...base,
        HOME: "/home/tester",
        NOONIEND_LOCAL_STATE_DIR: "~/state",
      }),
    ).toBe(join("/home/tester/state", id, "daemon.json"))

    const graph = createMemoryGraph({ ...base, NOONIEN_BACKEND: "memory" })
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    const health = await healthFor(graph)
    expect(health.mesh.available).toBe(false)
    expect(health.mesh.store?.watermarks["n1"]).toBeGreaterThanOrEqual(0)
    expect(health.mesh.store?.lastMutation).toBeDefined()
    expect(health.cost).toMatchObject({ shardsHeld: 1, operationCount: 2 })
    expect(health.cost.shardCeiling).toBeGreaterThan(0)
    expect(health.cost.foldTimeMs).toBeGreaterThanOrEqual(0)
  })

  it("ignores malformed export markers without failing health", async () => {
    const directory = await tempDirectory()
    const backend = new FileBackend(directory)
    await backend.putObject(
      "state/n1/export.json",
      JSON.stringify({
        lastExport: { time: 1 },
        retained: "oops",
        lastVerified: { result: "weird" },
      }),
      undefined,
    )
    await backend.putObject(
      "state/n2/export.json",
      JSON.stringify({
        retained: [],
        lastExport: { time: "yesterday", file: "graph.json", format: "json" },
        lastVerified: {
          time: "not-a-time",
          file: "graph.json",
          digest: "abc",
          result: "failed",
        },
      }),
      undefined,
    )
    expect(await readAllExportMarkers(backend)).toEqual(new Map())
    const graph = createMemoryGraph({
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_CONFIG_FILE: "",
    })
    const health = await healthFor(graph)
    expect(health.lastVerified).toBeUndefined()
  })

  it("chooses the latest verification marker by instant across offsets", async () => {
    const directory = await tempDirectory()
    const backend = new FileBackend(directory)
    const stored = (time: string, file: string) =>
      JSON.stringify({
        lastExport: { time, file, format: "json" },
        retained: [],
        lastVerified: { time, file, digest: "abc", result: "ok" },
      })
    await backend.putObject(
      "state/n1/export.json",
      stored("2026-01-01T10:00:00+02:00", "earlier.json"),
      undefined,
    )
    await backend.putObject(
      "state/n2/export.json",
      stored("2026-01-01T09:00:00Z", "later.json"),
      undefined,
    )
    const graph = createMemoryGraph({
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_CONFIG_FILE: "",
    })
    const health = await healthFor(graph)
    expect(health.lastVerified).toMatchObject({ node: "n2", file: "later.json" })
  })

  it("reports an empty NOONIEN_BACKEND as the file backend", async () => {
    const directory = await tempDirectory()
    const graph = createMemoryGraph({
      NOONIEN_BACKEND: "",
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_CONFIG_FILE: "",
    })
    expect(graph.storeBackend?.kind).toBe("file")
  })

  it("expands a tilde store directory when locating daemon peer knowledge", async () => {
    const home = await tempDirectory()
    const store = join(home, "store")
    await mkdir(store, { recursive: true })
    const keyFile = join(home, "key")
    await writeFile(keyFile, Buffer.alloc(32, 7).toString("base64"))
    const knowledge = await PeerKnowledge.load(peersPath(store), loadSealingKey(keyFile))
    knowledge.record("peer1", new Map(), 1, { capabilities: ["v1"] })
    await knowledge.save()
    const env = {
      HOME: home,
      NOONIEN_CONFIG_FILE: "",
      NOONIEN_DIR: "~/store",
      NOONIEN_NODE_ID: "n1",
      NOONIEN_KEY_FILE: keyFile,
    }
    const graph = createMemoryGraph(env)
    const health = await healthFor(graph)
    expect(health.warnings.some((warning) => warning.includes("v1 peer peer1"))).toBe(true)
  })

  it("reads the operation log once for a health pass", async () => {
    const log = new ShardLog(new MemoryBackend(), "n1")
    const graph = new MemoryGraph(log)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    const read = vi.spyOn(log, "read")
    await healthFor(graph)
    expect(read).toHaveBeenCalledTimes(1)
    read.mockRestore()
  })

  it("warns about incomplete transactions in health", async () => {
    const directory = await tempDirectory()
    const graph = createMemoryGraph({ NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" })
    await graph.createEntities([{ name: "Pair", entityType: "t", observations: ["fact"] }])
    const shard = join(directory, "n1.jsonl")
    const lines = (await readFile(shard, "utf8")).split("\n").filter((line) => line !== "")
    await writeFile(shard, `${lines[0]}\n`, "utf8")
    const health = await healthFor(graph)
    expect(health.warnings.some((warning) => warning.includes("incomplete transaction"))).toBe(true)
  })

  it("reports checkpoint cost signals in health", async () => {
    const directory = await tempDirectory()
    const graph = createMemoryGraph({ NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" })
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    expect(graph.checkpointDirty).toBe(true)
    await graph.flushCheckpoint()
    const health = await healthFor(graph)
    expect(health.cost.shardsHeld).toBe(1)
    expect(health.cost.operationCount).toBe(2)
    expect(health.cost.checkpointMatches).toBe(true)
    expect(health.cost.checkpointBytes).toBeGreaterThan(0)
    expect(health.cost.checkpointAgeMs).toBeGreaterThanOrEqual(0)
  })
})
