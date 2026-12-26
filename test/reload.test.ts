// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { MemoryGraph } from "../src/graph/graph.js"
import { type HttpServerHandle, startHttpServer } from "../src/http.js"
import { bootstrapRuntime } from "../src/runtime.js"
import { effectiveEnv } from "../src/settings.js"
import { acquireStoreLock } from "../src/store/lock.js"
import { ShardLog } from "../src/store/log.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []
const handles: HttpServerHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()))
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("explicit configuration reload", () => {
  it("reapplies profile, limits and HTTP policy from a changed config file", async () => {
    const directory = await createTempDirectory("noonien-reload-")
    directories.push(directory)
    const file = join(directory, "config.json")
    await writeFile(
      file,
      JSON.stringify({
        profile: "full",
        limits: { batch: 100 },
        http: { allowedOrigins: ["https://one.example"] },
      }),
      "utf8",
    )
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: file,
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "reload-node",
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)

    await writeFile(
      file,
      JSON.stringify({
        profile: "custom",
        tools: ["read_graph"],
        hygiene: "strict",
        limits: { batch: 7 },
        http: { allowedOrigins: ["https://two.example"] },
      }),
      "utf8",
    )
    const report = handle.reload()
    expect(report.profile).toBe("custom")
    expect(report.tools).toEqual(["read_graph"])
    expect(report.limits.maxBatchEntries).toBe(7)
    expect(report.limits.hygiene).toBe("strict")
    expect(report.allowedOrigins).toEqual(["https://two.example"])

    await writeFile(
      file,
      JSON.stringify({
        profile: "read-only",
        limits: { batch: 8 },
      }),
      "utf8",
    )
    const response = await fetch(`${handle.url}/admin/reload`, { method: "POST" })
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      profile: string
      limits: { maxBatchEntries: number }
      allowedOrigins: string[]
    }
    expect(body.profile).toBe("read-only")
    expect(body.limits.maxBatchEntries).toBe(8)
    expect(body.allowedOrigins).toEqual([])

    await writeFile(
      file,
      JSON.stringify({ profile: "not-a-profile", limits: { batch: 99 }, hygiene: "strict" }),
      "utf8",
    )
    const refused = await fetch(`${handle.url}/admin/reload`, { method: "POST" })
    expect(refused.status).toBe(400)
    expect(((await refused.json()) as { error: string }).error).toContain(
      'unknown profile "not-a-profile"',
    )
    expect(effectiveEnv(handle.graph.env)["NOONIEN_HYGIENE"]).toBeUndefined()
    expect(() => handle.reload()).toThrow(/unknown profile/)
  })

  it("refuses an idempotent replay of a tool disabled by a profile reload", async () => {
    const directory = await createTempDirectory("noonien-reload-replay-")
    directories.push(directory)
    const file = join(directory, "config.json")
    const writeConfig = (profile: string, tools?: string[]): Promise<void> =>
      writeFile(
        file,
        JSON.stringify({
          version: 2,
          backend: "memory",
          dir: directory,
          nodeId: "reload-replay-node",
          profile,
          ...(tools === undefined ? {} : { tools }),
        }),
        "utf8",
      )
    await writeConfig("custom", ["create_entities", "noonien_edit"])
    const handle = await startHttpServer({
      env: { NOONIEN_CONFIG_FILE: file },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const post = (body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
      fetch(`${handle.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify(body),
      })
    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "reload-replay", version: "0" },
      },
    })
    expect(init.status).toBe(200)
    await init.text()
    const session = String(init.headers.get("mcp-session-id"))
    const sessionHeaders = { "mcp-session-id": session }
    await post({ jsonrpc: "2.0", method: "notifications/initialized" }, sessionHeaders)
    const seeded = await post(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_entities",
          arguments: { entities: [{ name: "Ada", entityType: "person", observations: [] }] },
        },
      },
      sessionHeaders,
    )
    expect(seeded.status).toBe(200)
    await seeded.text()
    const call = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "noonien_edit",
        arguments: {
          action: "update_entities",
          entities: [{ name: "Ada", newName: "Grace" }],
          idempotencyKey: "replay-key",
        },
      },
    }
    const first = await post(call, sessionHeaders)
    expect(first.status).toBe(200)
    expect(await first.text()).toContain("Grace")
    const replay = await post(call, sessionHeaders)
    expect(replay.status).toBe(200)
    expect(await replay.text()).toContain("Grace")

    await writeConfig("read-only")
    expect(handle.reload().profile).toBe("read-only")
    const disabled = await post(call, sessionHeaders)
    expect(disabled.status).toBe(200)
    const disabledText = await disabled.text()
    expect(disabledText).toContain("disabled")
    expect(disabledText).not.toContain("Grace")
  })

  it("refuses reload changes to bind host, port and TLS settings", async () => {
    const directory = await createTempDirectory("noonien-reload-bind-")
    directories.push(directory)
    const file = join(directory, "config.json")
    const base = {
      version: 2,
      backend: "memory",
      dir: directory,
      nodeId: "reload-bind",
    }
    await writeFile(file, JSON.stringify({ ...base, http: { host: "127.0.0.1", port: 0 } }), "utf8")
    const handle = await startHttpServer({
      env: { NOONIEN_CONFIG_FILE: file },
    })
    handles.push(handle)
    await writeFile(
      file,
      JSON.stringify({
        ...base,
        http: { host: "127.0.0.1", port: 1, tls: { minVersion: "TLSv1.3" } },
      }),
      "utf8",
    )
    expect(() => handle.reload()).toThrow(/http\.port, http\.tls/)
    await writeFile(file, JSON.stringify({ ...base, http: { host: "0.0.0.0", port: 0 } }), "utf8")
    expect(() => handle.reload()).toThrow(/http\.host/)
    await writeFile(
      file,
      JSON.stringify({ ...base, compactAfter: 1, compactBytes: 2, gc: true }),
      "utf8",
    )
    expect(() => handle.reload()).toThrow(/compactAfter, compactBytes, gc/)
  })

  it("refuses HTTP bind and TLS changes on a runtime reload without an HTTP listener", async () => {
    const directory = await createTempDirectory("noonien-reload-runtime-")
    directories.push(directory)
    const file = join(directory, "config.json")
    const base = {
      version: 2,
      backend: "memory",
      dir: directory,
      nodeId: "runtime-bind",
    }
    await writeFile(
      file,
      JSON.stringify({ ...base, http: { host: "127.0.0.1", port: 3001 } }),
      "utf8",
    )
    const handle = await bootstrapRuntime({
      env: { NOONIEN_CONFIG_FILE: file },
      startMaintenance: false,
      lock: false,
    })
    try {
      await writeFile(
        file,
        JSON.stringify({
          ...base,
          http: { host: "0.0.0.0", port: 3002, tls: { minVersion: "TLSv1.3" } },
        }),
        "utf8",
      )
      expect(() => handle.reload()).toThrow(/http\.host, http\.port, http\.tls/)
    } finally {
      await handle.close()
    }
  })

  it("releases the store lock when graph construction fails", async () => {
    const directory = await createTempDirectory("noonien-http-lock-")
    directories.push(directory)
    await expect(
      startHttpServer({
        env: {
          NOONIEN_CONFIG_FILE: "",
          NOONIEN_DIR: directory,
          NOONIEN_NODE_ID: "http-key",
          NOONIEN_KEY_FILE: join(directory, "missing.key"),
        },
        host: "127.0.0.1",
        port: 0,
      }),
    ).rejects.toThrow()
    const lock = await acquireStoreLock(directory, "exclusive", { waitMs: 0 })
    await lock.release()
  })

  it("runs online maintenance for the HTTP server", async () => {
    const env = {
      NOONIEN_CONFIG_FILE: "",
      NOONIEN_BACKEND: "memory",
      NOONIEN_NODE_ID: "http-maintenance",
    }
    const graph = new MemoryGraph(
      new ShardLog(new MemoryBackend(), "http-maintenance"),
      undefined,
      {
        env,
        compactBytes: 1,
      },
    )
    await graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    await graph.deleteEntities(["Ada"])
    const handle = await startHttpServer({
      env,
      graph,
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const deadline = Date.now() + 2_000
    let compacted = false
    while (Date.now() < deadline) {
      if ((await graph.readOperations()).some((entry) => entry.type === "shard.compact")) {
        compacted = true
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(compacted).toBe(true)
  })

  it("releases the store lock when startup limits are invalid", async () => {
    const directory = await createTempDirectory("noonien-http-lock-")
    directories.push(directory)
    await expect(
      startHttpServer({
        env: {
          NOONIEN_CONFIG_FILE: "",
          NOONIEN_DIR: directory,
          NOONIEN_NODE_ID: "http-limits",
          NOONIEN_LIMIT_BATCH: "0",
        },
        host: "127.0.0.1",
        port: 0,
      }),
    ).rejects.toThrow(/limits\.batch/)
    const lock = await acquireStoreLock(directory, "exclusive", { waitMs: 0 })
    await lock.release()
  })
})
