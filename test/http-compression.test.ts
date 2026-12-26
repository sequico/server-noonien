// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { request as httpRequest } from "node:http"
import { brotliDecompressSync, gunzipSync } from "node:zlib"
import { afterEach, describe, expect, it } from "vitest"
import { MemoryGraph } from "../src/graph/graph.js"
import { type HttpServerHandle, startHttpServer } from "../src/http.js"
import { ShardLog } from "../src/store/log.js"
import { MemoryBackend } from "../src/sync/memory.js"

const handles: HttpServerHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()))
})

interface RawAnswer {
  readonly status: number
  readonly headers: Record<string, string | string[] | undefined>
  readonly body: Buffer
}

function post(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<RawAnswer> {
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

describe("Streamable HTTP response compression", () => {
  it("compresses large JSON-RPC responses with brotli or gzip above the threshold", async () => {
    const graph = new MemoryGraph(new ShardLog(new MemoryBackend(), "http-node"))
    await graph.createEntities(
      Array.from({ length: 60 }, (_, index) => ({
        name: `entity-${String(index).padStart(3, "0")}`,
        entityType: "note",
        observations: [`content: ${"x".repeat(60)} ${index}`],
      })),
    )
    const handle = await startHttpServer({
      env: { NOONIEN_CONFIG_FILE: "", NOONIEN_BACKEND: "memory", NOONIEN_NODE_ID: "http-node" },
      host: "127.0.0.1",
      port: 0,
      graph,
    })
    handles.push(handle)
    const init = await post(`${handle.url}/mcp`, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "compression-test", version: "0" },
      },
    })
    const session = init.headers["mcp-session-id"]
    expect(typeof session === "string" ? session : "").not.toBe("")
    const headers = { "mcp-session-id": String(session) }
    await post(
      `${handle.url}/mcp`,
      { jsonrpc: "2.0", method: "notifications/initialized" },
      headers,
    )
    const callBody = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "read_graph", arguments: {} },
    }
    const gzip = await post(`${handle.url}/mcp`, callBody, {
      ...headers,
      "accept-encoding": "gzip",
    })
    expect(gzip.status).toBe(200)
    expect(gzip.headers["content-type"]).toContain("application/json")
    expect(gzip.headers["content-encoding"]).toBe("gzip")
    expect(gzip.headers["vary"] ?? "").toContain("accept-encoding")
    const gzipText = gunzipSync(gzip.body).toString("utf8")
    expect(parseRpc(Buffer.from(gzipText))["result"]).toBeDefined()
    expect(gzipText).toContain("entity-000")

    const br = await post(`${handle.url}/mcp`, callBody, {
      ...headers,
      "accept-encoding": "gzip, br",
    })
    expect(br.status).toBe(200)
    expect(br.headers["content-encoding"]).toBe("br")
    const brText = brotliDecompressSync(br.body).toString("utf8")
    expect(brText).toContain("entity-000")

    const identity = await post(`${handle.url}/mcp`, callBody, {
      ...headers,
      "accept-encoding": "identity",
    })
    expect(identity.headers["content-encoding"]).toBeUndefined()
    expect(identity.body.toString("utf8")).toContain("entity-000")

    const refused = await post(`${handle.url}/mcp`, callBody, {
      ...headers,
      "accept-encoding": "gzip;q=0.000",
    })
    expect(refused.headers["content-encoding"]).toBeUndefined()
    expect(refused.body.toString("utf8")).toContain("entity-000")

    const wildcard = await post(`${handle.url}/mcp`, callBody, {
      ...headers,
      "accept-encoding": "br;q=0, *",
    })
    expect(wildcard.headers["content-encoding"]).toBe("gzip")
    expect(gunzipSync(wildcard.body).toString("utf8")).toContain("entity-000")
  })

  it("releases a streaming HTTP response when the client disconnects during backpressure", async () => {
    const graph = new MemoryGraph(new ShardLog(new MemoryBackend(), "http-stream-node"))
    await graph.createEntities([
      {
        name: "Ada",
        entityType: "person",
        observations: ["huge: ".concat("x".repeat(8_000_000))],
      },
    ])
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "http-stream-node",
      },
      host: "127.0.0.1",
      port: 0,
      graph,
    })
    handles.push(handle)
    const init = await post(`${handle.url}/mcp`, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "stream-abort-test", version: "0" },
      },
    })
    const session = init.headers["mcp-session-id"]
    expect(typeof session === "string" ? session : "").not.toBe("")
    const callBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "read_graph", arguments: {} },
    })
    await new Promise<void>((resolve) => {
      const request = httpRequest(
        `${handle.url}/mcp`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "content-length": String(Buffer.byteLength(callBody)),
            "mcp-session-id": String(session),
          },
        },
        (response) => {
          response.pause()
          setTimeout(() => {
            response.destroy()
            resolve()
          }, 150)
        },
      )
      request.on("error", () => resolve())
      request.end(callBody)
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    await expect(
      Promise.race([
        handle.close().then(() => "closed"),
        new Promise<string>((resolve) => setTimeout(() => resolve("timed out"), 1_000)),
      ]),
    ).resolves.toBe("closed")
    handles.splice(handles.indexOf(handle), 1)
  })
})
