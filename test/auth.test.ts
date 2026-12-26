// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createHash } from "node:crypto"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { request as httpRequest } from "node:http"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { loadAuthConfig } from "../src/auth.js"
import { type HttpServerHandle, startHttpServer } from "../src/http.js"
import { expandPath } from "../src/paths.js"

const directories: string[] = []
const handles: HttpServerHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()))
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: Buffer
}> {
  return new Promise((resolve, reject) => {
    const text = JSON.stringify(body)
    const request = httpRequest(
      url,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": String(Buffer.byteLength(text)),
          ...headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on("data", (chunk: Buffer) => chunks.push(chunk))
        response.on("end", () =>
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          }),
        )
      },
    )
    request.on("error", reject)
    request.end(text)
  })
}

function parseRpc(body: Buffer): Record<string, unknown> {
  const text = body.toString("utf8")
  if (text.trim().startsWith("{")) {
    return JSON.parse(text) as Record<string, unknown>
  }
  for (const line of text.split("\n")) {
    if (line.startsWith("data:")) {
      return JSON.parse(line.slice(5).trim()) as Record<string, unknown>
    }
  }
  throw new Error("no JSON-RPC payload in response")
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

describe("HTTP authentication modes", () => {
  it("treats an empty NOONIEN_AUTH as the default off mode", () => {
    expect(loadAuthConfig({ NOONIEN_AUTH: "" }).mode).toBe("off")
    expect(loadAuthConfig({ NOONIEN_AUTH: "   " }).mode).toBe("off")
  })

  it("accepts a static bearer token with every scope and refuses unsupported modes", async () => {
    const config = loadAuthConfig({
      NOONIEN_AUTH: "bearer",
      NOONIEN_AUTH_TOKEN: "static-token",
    })
    const info = await config.verifier?.verifyAccessToken("static-token")
    expect(info?.scopes).toEqual(["memory:read", "memory:write", "memory:admin"])
    expect(info?.extra?.["subject"]).toBe("operator")
    await expect(config.verifier?.verifyAccessToken("wrong-token")).rejects.toThrow(
      /Invalid bearer token/,
    )
    expect(() => loadAuthConfig({ NOONIEN_AUTH: "bearer" })).toThrow(
      /requires auth\.token or auth\.tokensFile/,
    )
    expect(() => loadAuthConfig({ NOONIEN_AUTH: "oauth" })).toThrow(/expected off or bearer/)
  })

  it("reloads a bearer tokens file on change and refuses loose permissions", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-auth-"))
    directories.push(directory)
    const file = join(directory, "tokens.json")
    await writeFile(
      file,
      JSON.stringify([
        { id: "a", tokenHash: sha256Hex("token-one"), subject: "alice", scopes: ["memory:read"] },
      ]),
      { mode: 0o600 },
    )
    const config = loadAuthConfig({ NOONIEN_AUTH: "bearer", NOONIEN_AUTH_TOKENS_FILE: file })
    expect((await config.verifier?.verifyAccessToken("token-one"))?.clientId).toBe("a")
    await writeFile(
      file,
      JSON.stringify([
        {
          id: "b",
          tokenHash: sha256Hex("token-two-longer"),
          subject: "bob",
          scopes: ["memory:read"],
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      ]),
      { mode: 0o600 },
    )
    await expect(config.verifier?.verifyAccessToken("token-one")).rejects.toThrow(
      /Invalid bearer token/,
    )
    expect((await config.verifier?.verifyAccessToken("token-two-longer"))?.clientId).toBe("b")
    await writeFile(
      file,
      JSON.stringify([
        {
          id: "c",
          tokenHash: sha256Hex("token-three"),
          subject: "bob",
          scopes: ["memory:read"],
          expiresAt: "2020-01-01T00:00:00.000Z",
        },
      ]),
      { mode: 0o600 },
    )
    await expect(config.verifier?.verifyAccessToken("token-three")).rejects.toThrow(/expired/)
    await writeFile(
      file,
      JSON.stringify([
        {
          id: "d",
          tokenHash: sha256Hex("token-four"),
          subject: "bob",
          scopes: ["memory:read"],
        },
      ]),
      { mode: 0o600 },
    )
    await chmod(file, 0o644)
    await expect(config.verifier?.verifyAccessToken("token-four")).rejects.toThrow(
      /must be mode 0600/,
    )
  })

  it("refreshes an open legacy session's read permission and scopes after token rotation", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-auth-legacy-"))
    directories.push(directory)
    const file = join(directory, "tokens.json")
    await writeFile(
      file,
      JSON.stringify([
        {
          id: "a",
          tokenHash: sha256Hex("token-a"),
          subject: "alice",
          scopes: ["memory:read", "memory:write"],
        },
      ]),
      { mode: 0o600 },
    )
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "legacy-auth-node",
        NOONIEN_AUTH: "bearer",
        NOONIEN_AUTH_TOKENS_FILE: file,
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const authA = { authorization: "Bearer token-a" }
    const init = await post(
      `${handle.url}/mcp`,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "auth-test", version: "0" },
        },
      },
      authA,
    )
    expect(init.status).toBe(200)
    const session = init.headers["mcp-session-id"]
    expect(typeof session).toBe("string")
    const sessionId = String(session)
    await post(
      `${handle.url}/mcp`,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { "mcp-session-id": sessionId, ...authA },
    )
    const listA = parseRpc(
      (
        await post(
          `${handle.url}/mcp`,
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
          { "mcp-session-id": sessionId, ...authA },
        )
      ).body,
    ) as { result?: { tools?: { name: string }[] } }
    expect(listA.result?.tools?.map((tool) => tool.name)).toContain("read_graph")

    await writeFile(
      file,
      JSON.stringify([
        {
          id: "b",
          tokenHash: sha256Hex("token-b-longer"),
          subject: "alice",
          scopes: ["memory:write"],
        },
      ]),
      { mode: 0o600 },
    )
    expect(handle.reload().auth).toBe("bearer")
    const headersB = { "mcp-session-id": sessionId, authorization: "Bearer token-b-longer" }
    const listB = parseRpc(
      (await post(`${handle.url}/mcp`, { jsonrpc: "2.0", id: 3, method: "tools/list" }, headersB))
        .body,
    ) as { result?: { tools?: { name: string }[] } }
    const namesB = listB.result?.tools?.map((tool) => tool.name) ?? []
    expect(namesB).toContain("create_entities")
    expect(namesB).not.toContain("read_graph")
    const read = await post(
      `${handle.url}/mcp`,
      {
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "memory://knowledge-graph" },
      },
      headersB,
    )
    expect(JSON.stringify(parseRpc(read.body))).toMatch(/memory:read/)
    const subscribe = await post(
      `${handle.url}/mcp`,
      {
        jsonrpc: "2.0",
        id: 41,
        method: "resources/subscribe",
        params: { uri: "memory://knowledge-graph" },
      },
      headersB,
    )
    expect(JSON.stringify(parseRpc(subscribe.body))).toMatch(/memory:read/)
    const listResources = await post(
      `${handle.url}/mcp`,
      { jsonrpc: "2.0", id: 42, method: "resources/list" },
      headersB,
    )
    expect(JSON.stringify(parseRpc(listResources.body))).toMatch(/memory:read/)
    const listenModern = await post(
      `${handle.url}/mcp`,
      {
        jsonrpc: "2.0",
        id: 43,
        method: "subscriptions/listen",
        params: {
          notifications: { resourceSubscriptions: ["memory://knowledge-graph"] },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "auth-test", version: "0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      },
      {
        authorization: "Bearer token-b-longer",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "subscriptions/listen",
      },
    )
    expect(JSON.stringify(parseRpc(listenModern.body))).toMatch(/memory:read/)

    await writeFile(
      file,
      JSON.stringify([
        {
          id: "c",
          tokenHash: sha256Hex("token-c-mallory"),
          subject: "mallory",
          scopes: ["memory:write"],
        },
      ]),
      { mode: 0o600 },
    )
    expect(handle.reload().auth).toBe("bearer")
    const forbidden = await post(
      `${handle.url}/mcp`,
      { jsonrpc: "2.0", id: 5, method: "tools/list" },
      { "mcp-session-id": sessionId, authorization: "Bearer token-c-mallory" },
    )
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.toString("utf8")).toMatch(/another authenticated subject/)

    await writeFile(
      file,
      JSON.stringify([
        {
          id: "d",
          tokenHash: sha256Hex("token-d-readonly"),
          subject: "alice",
          scopes: ["memory:read"],
        },
      ]),
      { mode: 0o600 },
    )
    expect(handle.reload().auth).toBe("bearer")
    const headersD = { "mcp-session-id": sessionId, authorization: "Bearer token-d-readonly" }
    const listD = parseRpc(
      (await post(`${handle.url}/mcp`, { jsonrpc: "2.0", id: 7, method: "tools/list" }, headersD))
        .body,
    ) as { result?: { tools?: { name: string }[] } }
    expect(listD.result?.tools?.map((tool) => tool.name)).toContain("read_graph")
    expect(listD.result?.tools?.map((tool) => tool.name)).not.toContain("create_entities")
  })

  it("drops a legacy session's subscriptions when a narrowed token removes memory:read", async () => {
    const directory = await mkdtemp(join(tmpdir(), "noonien-auth-subs-"))
    directories.push(directory)
    const file = join(directory, "tokens.json")
    await writeFile(
      file,
      JSON.stringify([
        {
          id: "read-write",
          tokenHash: sha256Hex("token-a"),
          subject: "alice",
          scopes: ["memory:read", "memory:write"],
        },
      ]),
      { mode: 0o600 },
    )
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "legacy-subscription-node",
        NOONIEN_AUTH: "bearer",
        NOONIEN_AUTH_TOKENS_FILE: file,
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const authA = { authorization: "Bearer token-a" }
    const init = await post(
      `${handle.url}/mcp`,
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "auth-test", version: "0" },
        },
      },
      authA,
    )
    const sessionId = String(init.headers["mcp-session-id"])
    const sessionA = { "mcp-session-id": sessionId, ...authA }
    await post(
      `${handle.url}/mcp`,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      sessionA,
    )
    const initSecond = await post(
      `${handle.url}/mcp`,
      {
        jsonrpc: "2.0",
        id: 20,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "auth-test-second", version: "0" },
        },
      },
      authA,
    )
    const secondSessionId = String(initSecond.headers["mcp-session-id"])
    const secondSession = { "mcp-session-id": secondSessionId, ...authA }
    await post(
      `${handle.url}/mcp`,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      secondSession,
    )
    const subscribed = await post(
      `${handle.url}/mcp`,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "resources/subscribe",
        params: { uri: "memory://knowledge-graph" },
      },
      sessionA,
    )
    expect(JSON.stringify(parseRpc(subscribed.body))).not.toMatch(/"error"/)
    const controller = new AbortController()
    const stream = await fetch(`${handle.url}/mcp`, {
      method: "GET",
      headers: { ...sessionA, accept: "text/event-stream" },
      signal: controller.signal,
    })
    expect(stream.status).toBe(200)
    const body = stream.body
    if (body === null) {
      throw new Error("expected a stream body")
    }
    const reader = body.getReader()
    const decoder = new TextDecoder()
    let received = ""
    const readNext = async (needle: string, remaining: number) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`timed out waiting for ${needle}`)),
              remaining,
            )
          }),
        ])
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer)
        }
      }
    }
    const readUntil = async (needle: string): Promise<void> => {
      const deadline = Date.now() + 5_000
      while (!received.includes(needle)) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          throw new Error(`timed out waiting for ${needle}`)
        }
        const next = await readNext(needle, remaining)
        if (next === undefined || next.done === true) {
          throw new Error(`stream ended waiting for ${needle}`)
        }
        received += decoder.decode(next.value, { stream: true })
      }
    }
    const create = (id: number, name: string, headers: Record<string, string>) =>
      post(
        `${handle.url}/mcp`,
        {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: {
            name: "create_entities",
            arguments: { entities: [{ name, entityType: "person", observations: [] }] },
          },
        },
        headers,
      )
    try {
      await create(3, "Ada", sessionA)
      await readUntil("notifications/resources/updated")
      await writeFile(
        file,
        JSON.stringify([
          {
            id: "write-only",
            tokenHash: sha256Hex("token-a"),
            subject: "alice",
            scopes: ["memory:write"],
          },
        ]),
        { mode: 0o600 },
      )
      expect(handle.reload().auth).toBe("bearer")
      const second = await create(4, "Grace", secondSession)
      expect(second.status).toBe(200)
      let quietTimer: ReturnType<typeof setTimeout> | undefined
      const next = await Promise.race([
        reader.read(),
        new Promise<undefined>((resolve) => {
          quietTimer = setTimeout(() => resolve(undefined), 200)
        }),
      ])
      if (quietTimer !== undefined) {
        clearTimeout(quietTimer)
      }
      if (next !== undefined) {
        received += decoder.decode(next.value, { stream: true })
      }
      expect((received.match(/notifications\/resources\/updated/g) ?? []).length).toBe(1)
    } finally {
      controller.abort()
      await reader.cancel().catch(() => undefined)
    }
  })

  it("refuses authenticated plain HTTP on a non-loopback host without TLS or a trusted proxy", async () => {
    await expect(
      startHttpServer({
        env: {
          NOONIEN_CONFIG_FILE: "",
          NOONIEN_BACKEND: "memory",
          NOONIEN_NODE_ID: "http-auth-node",
          NOONIEN_AUTH: "bearer",
          NOONIEN_AUTH_TOKEN: "static-token",
          NOONIEN_HTTP_HOST: "0.0.0.0",
          NOONIEN_HTTP_PORT: "0",
        },
      }),
    ).rejects.toThrow(/over plain HTTP/)
  })

  it("expands a tilde path against homedir when HOME is empty", () => {
    expect(expandPath("~/token.txt", { HOME: "" })).toBe(join(homedir(), "token.txt"))
    expect(expandPath("~", { HOME: "" })).toBe(homedir())
  })
})
