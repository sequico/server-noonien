// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { readdir, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { inProcessClient, NoonienHttpClient } from "../packages/client/src/index.js"
import { type HttpServerHandle, startHttpServer } from "../src/http.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []
const handles: HttpServerHandle[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-sdk-")
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()))
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("F38 typed client SDK", () => {
  it("calls the remote HTTP surface with typed tools and resources", async () => {
    const handle = await startHttpServer({
      env: { NOONIEN_CONFIG_FILE: "", NOONIEN_BACKEND: "memory", NOONIEN_NODE_ID: "sdk" },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const client = new NoonienHttpClient({ url: handle.url })
    await client.initialize()
    const created = await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: ["role: analyst"] }],
    })
    expect(created.isError).toBeUndefined()
    const found = await client.findNodes("Ada")
    expect(found.structuredContent?.entities.map((entity) => entity.name)).toEqual(["Ada"])
    expect(found.structuredContent?.scores?.["Ada"]?.bm25).toBeGreaterThan(0)
    const filtered = await client.filterNodes({ entityType: "person" })
    expect(filtered.structuredContent?.entities).toHaveLength(1)
    const history = await client.readHistory(["Ada"])
    expect(history.structuredContent?.entries.length).toBeGreaterThan(0)
    const byKey = await client.readHistory(undefined, { key: "role" })
    expect(byKey.structuredContent?.entries.length).toBeGreaterThan(0)
    const versions = await client.entityVersions("Ada")
    expect(versions).toBeDefined()
    expect((await client.health())["staleEntities"]).toBeDefined()
    expect((await client.quota())["scope"]).toBe("default")
    const asOf = await client.graphAsOf(new Date().toISOString())
    expect(asOf.entities.map((entity) => entity.name)).toEqual(["Ada"])
    const diff = await client.diff(new Date(0).toISOString())
    expect(diff.entities.added.map((entity) => entity.name)).toContain("Ada")
  })

  it("announces the client package version by default", async () => {
    const manifest = JSON.parse(
      await readFile(new URL("../packages/client/package.json", import.meta.url), "utf8"),
    ) as { version: string }
    let captured: { params?: { clientInfo?: { name: string; version: string } } } | undefined
    const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      captured = JSON.parse(String(init?.body)) as typeof captured
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    }) as typeof fetch
    const client = new NoonienHttpClient({ url: "http://127.0.0.1:1", fetch: fakeFetch })
    await client.initialize()
    expect(captured?.params?.clientInfo).toEqual({
      name: "@sequico/noonien-htclient",
      version: manifest.version,
    })
  })

  it("pages entity versions through the typed client", async () => {
    const handle = await startHttpServer({
      env: { NOONIEN_CONFIG_FILE: "", NOONIEN_BACKEND: "memory", NOONIEN_NODE_ID: "sdk-versions" },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const client = new NoonienHttpClient({ url: handle.url })
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    await client.callTool("add_observations", {
      observations: [{ entityName: "Ada", contents: ["role: analyst"] }],
    })
    const full = await client.entityVersions("Ada")
    expect((full["versions"] as unknown[]).length).toBeGreaterThan(1)
    const page = await client.entityVersions("Ada", { limit: 1, offset: 1 })
    expect((page["versions"] as unknown[]).length).toBe(1)
  })

  it("normalizes a trailing slash on an explicit /mcp client URL", async () => {
    const handle = await startHttpServer({
      env: { NOONIEN_CONFIG_FILE: "", NOONIEN_BACKEND: "memory", NOONIEN_NODE_ID: "sdk-slash" },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const client = new NoonienHttpClient({ url: `${handle.url}/mcp/` })
    await expect(client.initialize()).resolves.toBeDefined()
    expect((await client.quota())["scope"]).toBe("default")
  })

  it("drops a stale session id after a restarted server answers 404", async () => {
    const env = {
      NOONIEN_CONFIG_FILE: "",
      NOONIEN_BACKEND: "memory",
      NOONIEN_NODE_ID: "sdk-restart",
    }
    const first = await startHttpServer({ env, host: "127.0.0.1", port: 0 })
    const port = first.port
    const client = new NoonienHttpClient({ url: first.url, headers: { connection: "close" } })
    await client.initialize()
    await first.close()
    const second = await startHttpServer({ env, host: "127.0.0.1", port })
    handles.push(second)
    await expect(client.quota()).rejects.toThrow(/404/)
    await expect(client.initialize()).resolves.toBeDefined()
    expect((await client.quota())["scope"]).toBe("default")
  })

  it("runs export, verify, status and admin operations in-process", async () => {
    const out = await tempDirectory()
    const client = await inProcessClient({
      NOONIEN_CONFIG_FILE: "",
      NOONIEN_BACKEND: "memory",
      NOONIEN_NODE_ID: "inproc",
    })
    const graph = client.graph as {
      createEntities(entities: readonly unknown[]): Promise<unknown>
    }
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    const exported = (await client.export({ out, verify: true })) as {
      readonly file?: string
    }
    expect(exported.file).toBeDefined()
    const files = await readdir(out)
    expect(files).toHaveLength(1)
    const verified = await client.verifyBackup(join(out, files[0] as string))
    expect(verified).toMatchObject({ ok: true, verified: true })
    const markdown = join(out, "graph.md")
    await writeFile(markdown, "# view\n")
    expect(await client.verifyBackup(markdown)).toEqual({
      ok: false,
      verified: false,
      reason: "Markdown is not a restorable snapshot",
    })
    expect(await client.verifyBackup(join(out, "missing.json"))).toMatchObject({
      ok: false,
      verified: false,
    })
    const status = (await client.status()) as { health: { staleEntities: number } }
    expect(status.health.staleEntities).toBe(0)
    expect(await client.review()).toMatchObject({ items: expect.any(Array) })
    expect(await client.audit()).toBeInstanceOf(Array)
    expect(await client.quota()).toBeDefined()
    expect(await client.repair()).toMatchObject({ scope: "default" })
  })
})
