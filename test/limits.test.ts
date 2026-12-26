// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { afterEach, describe, expect, it, vi } from "vitest"
import { withAuthoringContext } from "../src/actor.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { healthFor } from "../src/health.js"
import {
  CallRateLimiter,
  checkToolCallLimits,
  serverLimitsFromEnv,
  withTimeoutAndSignal,
} from "../src/limits.js"
import { escapeJsonForExport } from "../src/snapshot.js"
import { ShardLog } from "../src/store/log.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { connect } from "./support/rpc.js"

function newGraph(): MemoryGraph {
  return new MemoryGraph(new ShardLog(new MemoryBackend(), "n1"))
}

async function withServer(
  graph: MemoryGraph,
  env: NodeJS.ProcessEnv,
  task: (client: ReturnType<typeof connect>) => Promise<void>,
): Promise<void> {
  const limits = serverLimitsFromEnv({ NOONIEN_BACKEND: "memory", ...env })
  const client = connect(graph, { limits })
  await client.initialize()
  try {
    await task(client)
  } finally {
    await client.close()
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe("F19 server limits, cancellation and content hygiene", () => {
  it("enforces entity and observation caps against projected usage and lets deletes recover", async () => {
    const graph = newGraph()
    await withServer(
      graph,
      { NOONIEN_LIMIT_ENTITIES: "1", NOONIEN_LIMIT_OBSERVATIONS: "2" },
      async (client) => {
        const created = await client.callTool("create_entities", {
          entities: [{ name: "Ada", entityType: "person", observations: ["a: 1", "b: 2"] }],
        })
        expect(created.isError).toBeUndefined()
        const updated = await client.callTool("update_entities", {
          entities: [{ name: "Ada", entityType: "company" }],
        })
        expect(updated.isError).toBeUndefined()
        expect((await graph.readGraph()).entities[0]?.entityType).toBe("company")
        const duplicateEntity = await client.callTool("create_entities", {
          entities: [{ name: "Ada", entityType: "person", observations: ["ignored: duplicate"] }],
        })
        expect(duplicateEntity.isError).toBeUndefined()
        const duplicateObservation = await client.callTool("add_observations", {
          observations: [{ entityName: "Ada", contents: ["a: 1"] }],
        })
        expect(duplicateObservation.isError).toBeUndefined()
        expect((await graph.readGraph()).entities[0]?.observations).toEqual(["a: 1", "b: 2"])
        const extraEntity = await client.callTool("create_entities", {
          entities: [{ name: "Bob", entityType: "person", observations: [] }],
        })
        expect(extraEntity.isError).toBe(true)
        expect(extraEntity.content?.[0]?.text).toContain("entity limit")
        const extraObservation = await client.callTool("add_observations", {
          observations: [{ entityName: "Ada", contents: ["c: 3"] }],
        })
        expect(extraObservation.isError).toBe(true)
        expect(extraObservation.content?.[0]?.text).toContain("observation limit")
        expect((await graph.readGraph()).entities[0]?.observations).toEqual(["a: 1", "b: 2"])
        const extraSet = await client.callTool("noonien_edit", {
          action: "set_observations",
          entries: [{ entityName: "Ada", key: "c", value: "3" }],
        })
        expect(extraSet.isError).toBe(true)
        expect(extraSet.content?.[0]?.text).toContain("observation limit")
        const replacedSet = await client.callTool("noonien_edit", {
          action: "set_observations",
          entries: [{ entityName: "Ada", key: "a", value: "2" }],
        })
        expect(replacedSet.isError).toBeUndefined()
        expect((await graph.readGraph()).entities[0]?.observations).toEqual(["b: 2", "a: 2"])
        await client.callTool("delete_observations", {
          deletions: [{ entityName: "Ada", observations: ["b: 2"] }],
        })
        const added = await client.callTool("add_observations", {
          observations: [{ entityName: "Ada", contents: ["c: 3"] }],
        })
        expect(added.isError).toBeUndefined()
        await client.callTool("delete_entities", { entityNames: ["Ada"] })
        const bob = await client.callTool("create_entities", {
          entities: [{ name: "Bob", entityType: "person", observations: [] }],
        })
        expect(bob.isError).toBeUndefined()
      },
    )
  })

  it("enforces observation caps and lengths when resolve_conflict restores an observation", async () => {
    const graph = newGraph()
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["a: 1", "b: 2"] },
    ])
    await graph.deleteObservations([{ entityName: "Ada", observations: ["b: 2"] }])
    await withServer(graph, { NOONIEN_LIMIT_OBSERVATIONS: "1" }, async (client) => {
      const grouped = await client.callTool("noonien_decide", {
        action: "resolve_conflict",
        elements: [{ entityName: "Ada", content: "b: 2", keep: true }],
      })
      expect(grouped.isError).toBe(true)
      expect(grouped.content?.[0]?.text).toContain("observation limit")
      const alias = await client.callTool("resolve_conflict", {
        elements: [{ entityName: "Ada", content: "b: 2", keep: true }],
      })
      expect(alias.isError).toBe(true)
      expect(alias.content?.[0]?.text).toContain("observation limit")
      expect((await graph.readGraph()).entities[0]?.observations).toEqual(["a: 1"])
    })
    await withServer(graph, { NOONIEN_LIMIT_OBSERVATION: "4" }, async (client) => {
      const tooLong = await client.callTool("noonien_decide", {
        action: "resolve_conflict",
        elements: [{ entityName: "Ada", content: "b: 200", keep: true }],
      })
      expect(tooLong.isError).toBe(true)
      expect(tooLong.content?.[0]?.text).toContain("observation limit")
      expect((await graph.readGraph()).entities[0]?.observations).toEqual(["a: 1"])
    })
  })

  it("checks default and raised entity caps on count-growing writes", async () => {
    for (const env of [{}, { NOONIEN_LIMIT_ENTITIES: "2000000" }]) {
      const graph = newGraph()
      await withServer(graph, env, async (client) => {
        const readGraph = vi.spyOn(graph, "readGraph")
        const created = await client.callTool("create_entities", {
          entities: [{ name: "Ada", entityType: "person", observations: [] }],
        })
        expect(created.isError).toBeUndefined()
        expect(readGraph).toHaveBeenCalled()
      })
    }
  })

  it("checks nested batch entries, observation length and response bytes", async () => {
    const graph = newGraph()
    await withServer(
      graph,
      {
        NOONIEN_LIMIT_BATCH: "2",
        NOONIEN_LIMIT_OBSERVATION: "5",
        NOONIEN_LIMIT_RESPONSE_BYTES: "512",
      },
      async (client) => {
        const nestedBatch = await client.callTool("add_observations", {
          observations: [{ entityName: "Ada", contents: ["a: 1", "b: 2", "c: 3"] }],
        })
        expect(nestedBatch.isError).toBe(true)
        expect(nestedBatch.content?.[0]?.text).toContain("batch limit")
        const entityBatch = await client.callTool("create_entities", {
          entities: [{ name: "Ada", entityType: "person", observations: ["a: 1", "b: 2", "c: 3"] }],
        })
        expect(entityBatch.isError).toBe(true)
        expect(entityBatch.content?.[0]?.text).toContain("batch limit")
        const tooLong = await client.callTool("create_entities", {
          entities: [{ name: "Ada", entityType: "person", observations: ["toolong"] }],
        })
        expect(tooLong.isError).toBe(true)
        expect(tooLong.content?.[0]?.text).toContain("observation limit")
        const ok = await client.callTool("create_entities", {
          entities: [{ name: "Ada", entityType: "person", observations: ["ok: 1"] }],
        })
        expect(ok.isError).toBeUndefined()
        const deletionBatch = await client.callTool("delete_observations", {
          deletions: [{ entityName: "Ada", observations: ["a", "b", "c"] }],
        })
        expect(deletionBatch.isError).toBe(true)
        expect(deletionBatch.content?.[0]?.text).toContain("batch limit")
        const namesBatch = await client.callTool("open_nodes", { names: ["a", "b", "c"] })
        expect(namesBatch.isError).toBe(true)
        expect(namesBatch.content?.[0]?.text).toContain("batch limit")
        const historyBatch = await client.callTool("read_history", {
          entityNames: ["a", "b", "c"],
        })
        expect(historyBatch.isError).toBe(true)
        expect(historyBatch.content?.[0]?.text).toContain("batch limit")
        const typesBatch = await client.callTool("read_graph", {
          entityTypes: ["a", "b", "c"],
        })
        expect(typesBatch.isError).toBe(true)
        expect(typesBatch.content?.[0]?.text).toContain("batch limit")
        const tooLongSet = await client.callTool("noonien_edit", {
          action: "set_observations",
          entries: [{ entityName: "Ada", key: "a", value: "1234" }],
        })
        expect(tooLongSet.isError).toBe(true)
        expect(tooLongSet.content?.[0]?.text).toContain("observation limit")
        await graph.createEntities(
          Array.from({ length: 30 }, (_, index) => ({
            name: `seed-${index}`,
            entityType: "seed",
            observations: [`value: ${index}`],
          })),
        )
        const hugeResponse = await client.callTool("read_graph", {})
        expect(hugeResponse.isError).toBe(true)
        expect(hugeResponse.content?.[0]?.text).toContain("response")
      },
    )
  })

  it("does not refuse a committed write because its response exceeds the read response cap", async () => {
    const graph = newGraph()
    await withServer(graph, { NOONIEN_LIMIT_RESPONSE_BYTES: "64" }, async (client) => {
      const created = await client.callTool("create_entities", {
        entities: [{ name: "Ada", entityType: "person", observations: ["role: analyst"] }],
      })
      expect(created.isError).toBeUndefined()
      expect((await graph.readGraph()).entities[0]?.name).toBe("Ada")
    })
  })

  it("enforces strict hygiene, flags permissive content without altering bytes, and preserves international text", async () => {
    const strictGraph = newGraph()
    await withServer(strictGraph, { NOONIEN_HYGIENE: "strict" }, async (client) => {
      for (const content of ["bad\u0000: x", "bad\u202e: x", "bad\u2066: x", "bad\u061c: x"]) {
        const refused = await client.callTool("create_entities", {
          entities: [{ name: "Ada", entityType: "person", observations: [content] }],
        })
        expect(refused.isError).toBe(true)
        expect(refused.content?.[0]?.text).toContain("hygiene")
      }
      expect((await strictGraph.readGraph()).entities).toEqual([])
      const international = "emoji 😀 e\u0301 שלום العربية"
      const accepted = await client.callTool("create_entities", {
        entities: [{ name: "Ada", entityType: "person", observations: [international] }],
      })
      expect(accepted.isError).toBeUndefined()
      expect((await strictGraph.readGraph()).entities[0]?.observations[0]).toBe(international)
    })

    const permissiveGraph = newGraph()
    await withServer(permissiveGraph, {}, async (client) => {
      const text = "bad\u202e: visible"
      const accepted = await client.callTool("create_entities", {
        entities: [{ name: "Ada", entityType: "person", observations: [text] }],
      })
      expect(accepted.isError).toBeUndefined()
      expect((await permissiveGraph.readGraph()).entities[0]?.observations[0]).toBe(text)
      expect((await healthFor(permissiveGraph)).hygiene).toBeGreaterThan(0)
    })
  })

  it("reloads rate/concurrency limits and enforces the tool-input element cap", () => {
    const original = serverLimitsFromEnv({
      NOONIEN_BACKEND: "memory",
      NOONIEN_LIMIT_CALLS_PER_SECOND: "1",
      NOONIEN_LIMIT_CONCURRENT: "1",
      NOONIEN_LIMIT_TOOL_INPUT_ELEMENTS: "10",
    })
    const limiter = new CallRateLimiter(original)
    limiter.updateLimits(
      serverLimitsFromEnv({
        NOONIEN_BACKEND: "memory",
        NOONIEN_LIMIT_CALLS_PER_SECOND: "5",
        NOONIEN_LIMIT_CONCURRENT: "3",
      }),
    )
    const releases = [limiter.acquire("s"), limiter.acquire("s"), limiter.acquire("s")]
    for (const release of releases) {
      release()
    }
    expect(() =>
      checkToolCallLimits(
        "create_entities",
        {
          entities: Array.from({ length: 6 }, (_, index) => ({
            name: `e${index}`,
            entityType: "t",
            observations: [],
          })),
        },
        original,
      ),
    ).toThrow(/element limit/)
    const batchLimits = serverLimitsFromEnv({
      NOONIEN_BACKEND: "memory",
      NOONIEN_LIMIT_OBSERVATIONS: "1",
    })
    expect(() =>
      checkToolCallLimits(
        "noonien_edit",
        {
          action: "update_entities",
          batch: [
            {
              action: "set_observations",
              entries: [{ entityName: "Ada", key: "role", value: "analyst" }],
            },
            {
              action: "set_observations",
              entries: [{ entityName: "Ada", key: "city", value: "Ancona" }],
            },
          ],
        },
        batchLimits,
        {
          entities: 1,
          observations: 0,
          entityNames: new Set(["Ada"]),
          observationsByEntity: new Map([["Ada", new Set<string>()]]),
        },
      ),
    ).toThrow(/observation.*limit/)
    expect(() =>
      checkToolCallLimits(
        "noonien_edit",
        {
          action: "update_entities",
          batch: [
            {
              action: "update_entities",
              entities: [{ name: "Ada", newName: "Grace" }],
            },
            {
              action: "set_observations",
              entries: [{ entityName: "Grace", key: "city", value: "Ancona" }],
            },
          ],
        },
        batchLimits,
        {
          entities: 1,
          observations: 1,
          entityNames: new Set(["Ada"]),
          observationsByEntity: new Map([["Ada", new Set(["role: analyst"])]]),
        },
      ),
    ).toThrow(/observation.*limit/)
    const smallBatch = serverLimitsFromEnv({
      NOONIEN_BACKEND: "memory",
      NOONIEN_LIMIT_BATCH: "2",
    })
    expect(() =>
      checkToolCallLimits(
        "noonien_find",
        {
          action: "expand_nodes",
          names: ["Ada"],
          relationTypes: ["knows", "likes", "mentions"],
        },
        smallBatch,
      ),
    ).toThrow(/batch limit/)
  })

  it("recovers rate limits, aborts timed-out work and leaves cancelled writes unwritten", async () => {
    const limits = serverLimitsFromEnv({
      NOONIEN_BACKEND: "memory",
      NOONIEN_LIMIT_CALLS_PER_SECOND: "1",
      NOONIEN_LIMIT_CONCURRENT: "1",
    })
    vi.useFakeTimers()
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"))
    const limiter = new CallRateLimiter(limits)
    const release = limiter.acquire("subject")
    expect(() => limiter.acquire("subject")).toThrow(/rate limit/)
    vi.advanceTimersByTime(1000)
    expect(() => limiter.acquire("subject")).toThrow(/concurrent call limit/)
    release()
    const releaseNext = limiter.acquire("subject")
    releaseNext()
    vi.useRealTimers()

    let observedSignal: AbortSignal | undefined
    await expect(
      withTimeoutAndSignal(10, undefined, async (signal) => {
        observedSignal = signal
        await new Promise((resolve) => setTimeout(resolve, 60))
        return "late"
      }),
    ).rejects.toThrow(/timeout/)
    await new Promise((resolve) => setTimeout(resolve, 80))
    expect(observedSignal?.aborted).toBe(true)

    const graph = newGraph()
    const controller = new AbortController()
    controller.abort(new Error("request cancelled"))
    await expect(
      withAuthoringContext({ signal: controller.signal }, () =>
        graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }]),
      ),
    ).rejects.toThrow(/cancelled/)
    expect(await graph.readOperations()).toEqual([])
  })

  it("escapes invisible characters in JSON export while keeping parsed values intact", () => {
    const value = { text: "a\u202eb\u061cc" }
    const escaped = escapeJsonForExport(JSON.stringify(value))
    expect(escaped).toContain("\\u202e")
    expect(escaped).toContain("\\u061c")
    expect(escaped).not.toContain("\u202e")
    expect(JSON.parse(escaped)).toEqual(value)
  })
})
