// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { request as httpRequest } from "node:http"
import { afterEach, describe, expect, it } from "vitest"
import { type HttpServerHandle, startHttpServer } from "../src/http.js"

const handles: HttpServerHandle[] = []

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()))
})

describe("HTTP origin checks", () => {
  it("falls back to loopback when NOONIEN_HTTP_HOST is empty", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "empty-host-node",
        NOONIEN_HTTP_HOST: "  ",
      },
      port: 0,
    })
    handles.push(handle)
    expect(handle.host).toBe("127.0.0.1")
  })

  it("accepts every shared boolean spelling for NOONIEN_HTTP_ALLOW_INSECURE", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "insecure-flag-node",
        NOONIEN_HTTP_HOST: "0.0.0.0",
        NOONIEN_HTTP_PORT: "0",
        NOONIEN_HTTP_ALLOW_INSECURE: "on",
      },
    })
    handles.push(handle)
    expect(handle.host).toBe("0.0.0.0")
  })

  it("rejects invalid boolean values for HTTP flags", async () => {
    for (const [name, field] of [
      ["NOONIEN_HTTP_ALLOW_INSECURE", "http.allowInsecure"],
      ["NOONIEN_HTTP_BEHIND_PROXY", "http.behindProxy"],
    ] as const) {
      await expect(
        startHttpServer({
          env: {
            NOONIEN_CONFIG_FILE: "",
            NOONIEN_BACKEND: "memory",
            NOONIEN_NODE_ID: "boolean-flag-node",
            [name]: "maybe",
          },
          host: "127.0.0.1",
          port: 0,
        }),
      ).rejects.toThrow(`Invalid boolean for ${field}`)
    }
  })

  it("validates the HTTP TLS policy even when certificates are not configured", async () => {
    for (const [name, value, message] of [
      ["NOONIEN_HTTP_TLS_MIN_VERSION", "TLSv1.1", /http\.tls\.minVersion must be TLSv1\.2/],
      ["NOONIEN_HTTP_TLS_CIPHERS", "NOT_A_CIPHER", /http\.tls\.ciphers contains unsupported/],
    ] as const) {
      await expect(
        startHttpServer({
          env: {
            NOONIEN_CONFIG_FILE: "",
            NOONIEN_BACKEND: "memory",
            NOONIEN_NODE_ID: "tls-policy-node",
            [name]: value,
          },
          host: "127.0.0.1",
          port: 0,
        }),
      ).rejects.toThrow(message)
    }
  })

  it("accepts the https same-origin browser origin behind a TLS-terminating proxy", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "proxy-origin-node",
        NOONIEN_HTTP_BEHIND_PROXY: "true",
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const url = new URL(handle.url)
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        {
          host: url.hostname,
          port: Number(url.port),
          path: "/metrics",
          method: "GET",
          headers: { host: url.host, origin: `https://${url.host}` },
        },
        (response) => {
          response.resume()
          response.on("end", () => resolve(response.statusCode ?? 0))
        },
      )
      request.on("error", reject)
      request.end()
    })
    expect(status).toBe(200)
  })

  it("rejects allowed origins that are not exact HTTP(S) origins", async () => {
    for (const origin of [
      "https://app.example/path",
      "https://*.example",
      "file:///tmp/app",
      "https://user:pass@app.example",
      "https://app.example?x=1",
    ]) {
      await expect(
        startHttpServer({
          env: {
            NOONIEN_CONFIG_FILE: "",
            NOONIEN_BACKEND: "memory",
            NOONIEN_NODE_ID: "allowed-origin-node",
            NOONIEN_HTTP_ALLOWED_ORIGINS: origin,
          },
          host: "127.0.0.1",
          port: 0,
        }),
      ).rejects.toThrow(/http\.allowedOrigins has an invalid origin/)
    }
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "allowed-origin-node",
        NOONIEN_HTTP_ALLOWED_ORIGINS: "HTTPS://App.Example:443/",
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const allowed = await fetch(`${handle.url}/metrics`, {
      headers: { origin: "https://app.example" },
    })
    expect(allowed.status).toBe(200)
    const forbidden = await fetch(`${handle.url}/metrics`, {
      headers: { origin: "https://app.example/path" },
    })
    expect(forbidden.status).toBe(403)
  })

  it("rejects a foreign Host header and answers 413 for a body over the payload cap", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "host-node",
        NOONIEN_LIMIT_PAYLOAD_BYTES: "128",
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const url = new URL(handle.url)
    const foreignHost = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        {
          host: url.hostname,
          port: Number(url.port),
          path: "/metrics",
          method: "GET",
          headers: { host: "evil.example" },
        },
        (response) => {
          response.resume()
          response.on("end", () => resolve(response.statusCode ?? 0))
        },
      )
      request.on("error", reject)
      request.end()
    })
    expect(foreignHost).toBe(403)
    const oversized = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "oversized", version: "0" },
          pad: "x".repeat(256),
        },
      }),
    })
    expect(oversized.status).toBe(413)
    await oversized.text()
  })

  it("accepts an HTTP body above the SDK's 4 MiB default when the configured cap allows it", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "large-body-node",
        NOONIEN_LIMIT_PAYLOAD_BYTES: String(6 * 1024 * 1024),
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const response = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "large-body", version: "0" },
          pad: "x".repeat(4 * 1024 * 1024 + 128 * 1024),
        },
      }),
    })
    expect(response.status).toBe(200)
    await response.text()
  })

  it("does not apply write headers to official tools", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "official-headers-node",
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const init = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "headers", version: "0" },
        },
      }),
    })
    const session = init.headers.get("mcp-session-id")
    expect(session).toBeTruthy()
    await init.text()
    const initialized = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": session ?? "",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    })
    expect(initialized.status).toBe(202)
    await initialized.text()
    const call = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": session ?? "",
        "x-dry-run": "true",
        "idempotency-key": "official-key",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "create_entities",
          arguments: { entities: [{ name: "Ada", entityType: "person", observations: [] }] },
        },
      }),
    })
    expect(call.status).toBe(200)
    await call.text()
    expect((await handle.graph.readGraph()).entities.map((entity) => entity.name)).toEqual(["Ada"])
  })

  it("applies write headers to extension write tools and their aliases", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "extension-headers-node",
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const init = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "extension-headers", version: "0" },
        },
      }),
    })
    const session = init.headers.get("mcp-session-id")
    expect(session).toBeTruthy()
    await init.text()
    const initialized = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-session-id": session ?? "",
      },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    })
    expect(initialized.status).toBe(202)
    await initialized.text()
    const call = (body: unknown, extraHeaders: Record<string, string> = {}): Promise<Response> =>
      fetch(`${handle.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": session ?? "",
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      })
    const seeded = await call({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "create_entities",
        arguments: { entities: [{ name: "Ada", entityType: "person", observations: ["math"] }] },
      },
    })
    expect(seeded.status).toBe(200)
    await seeded.text()
    const preview = await call(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "noonien_edit",
          arguments: {
            action: "update_entities",
            entities: [{ name: "Ada", newName: "Grace" }],
          },
        },
      },
      { "x-dry-run": "true" },
    )
    expect(preview.status).toBe(200)
    await preview.text()
    expect((await handle.graph.readGraph()).entities.map((entity) => entity.name)).toEqual(["Ada"])
    const rename = {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "update_entities",
        arguments: { entities: [{ name: "Ada", newName: "Grace" }] },
      },
    }
    const first = await call(rename, { "x-idempotency-key": "alias-key" })
    expect(first.status).toBe(200)
    expect(await first.text()).toContain("Grace")
    expect((await handle.graph.readGraph()).entities.map((entity) => entity.name)).toEqual([
      "Grace",
    ])
    const replay = await call(rename, { "idempotency-key": "alias-key" })
    expect(replay.status).toBe(200)
    expect(await replay.text()).toContain("Grace")
    const conflict = await call(
      {
        jsonrpc: "2.0",
        id: 5,
        method: "tools/call",
        params: {
          name: "update_entities",
          arguments: { entities: [{ name: "Grace", newName: "Other" }] },
        },
      },
      { "idempotency-key": "alias-key" },
    )
    expect(conflict.status).toBe(200)
    expect(await conflict.text()).toContain("idempotency")
    expect((await handle.graph.readGraph()).entities.map((entity) => entity.name)).toEqual([
      "Grace",
    ])
    const decidePreview = await call(
      {
        jsonrpc: "2.0",
        id: 6,
        method: "tools/call",
        params: {
          name: "noonien_decide",
          arguments: {
            action: "resolve_conflict",
            elements: [{ entityName: "Grace", content: "math", keep: false }],
          },
        },
      },
      { "x-dry-run": "true" },
    )
    expect(decidePreview.status).toBe(200)
    await decidePreview.text()
    expect(
      (await handle.graph.readGraph()).entities.find((entity) => entity.name === "Grace")
        ?.observations,
    ).toEqual(["math"])
    const decide = {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: {
        name: "resolve_conflict",
        arguments: { elements: [{ entityName: "Grace", content: "math", keep: false }] },
      },
    }
    const firstDecide = await call(decide, { "x-idempotency-key": "decide-key" })
    expect(firstDecide.status).toBe(200)
    const firstDecideText = await firstDecide.text()
    expect(
      (await handle.graph.readGraph()).entities.find((entity) => entity.name === "Grace")
        ?.observations,
    ).toEqual([])
    const replayDecide = await call(decide, { "idempotency-key": "decide-key" })
    expect(replayDecide.status).toBe(200)
    expect(await replayDecide.text()).toBe(firstDecideText)
    const conflictDecide = await call(
      {
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "resolve_conflict",
          arguments: { elements: [{ entityName: "Grace", content: "math", keep: true }] },
        },
      },
      { "idempotency-key": "decide-key" },
    )
    expect(conflictDecide.status).toBe(200)
    expect(await conflictDecide.text()).toContain("idempotency")
    expect(
      (await handle.graph.readGraph()).entities.find((entity) => entity.name === "Grace")
        ?.observations,
    ).toEqual([])
  })

  it("answers 400 for an invalid dry-run header and 405 for a non-GET /metrics request", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "header-and-method-node",
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const invalidHeader = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-dry-run": "maybe",
      },
      body: "{}",
    })
    expect(invalidHeader.status).toBe(400)
    expect(await invalidHeader.text()).toContain("dry-run")
    const metricsPost = await fetch(`${handle.url}/metrics`, { method: "POST" })
    expect(metricsPost.status).toBe(405)
    await metricsPost.text()
  })

  it("answers 403 for a malformed Host header instead of failing with 500", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "origin-node",
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const url = new URL(handle.url)
    const status = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        {
          host: url.hostname,
          port: Number(url.port),
          path: "/mcp",
          method: "GET",
          headers: { host: "[::1", origin: "https://evil.example" },
        },
        (response) => {
          response.resume()
          response.on("end", () => resolve(response.statusCode ?? 0))
        },
      )
      request.on("error", reject)
      request.end()
    })
    expect(status).toBe(403)
  })
})
