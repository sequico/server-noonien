// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { afterEach, describe, expect, it } from "vitest"
import { currentAuthoringContext } from "../src/actor.js"
import { type HttpServerHandle, MAX_LEGACY_SESSIONS, startHttpServer } from "../src/http.js"
import { SubscriptionRegistry } from "../src/subscriptions.js"
import type { TestClient } from "./support/rpc.js"
import { connect, newGraph } from "./support/rpc.js"

const clients: TestClient[] = []
const handles: HttpServerHandle[] = []

function start(): TestClient {
  const client = connect(newGraph())
  clients.push(client)
  return client
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
  await Promise.all(handles.splice(0).map((handle) => handle.close()))
})

describe("filtered watch", () => {
  it("notifies only legacy subscriptions whose entity/type/relation/node filter matches", async () => {
    const client = start()
    await client.initialize()
    await client.request("resources/subscribe", { uri: "memory://changes?entity=Ada" })
    await client.request("resources/subscribe", { uri: "memory://changes?entityType=place" })
    await client.request("resources/subscribe", { uri: "memory://changes?relation=knows" })
    await client.request("resources/subscribe", { uri: "memory://changes?node=other" })

    await client.callTool("create_entities", {
      entities: [{ name: "Bob", entityType: "person", observations: [] }],
    })
    await tick()
    expect(client.notificationCount("notifications/resources/updated")).toBe(0)

    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    await tick()
    const notifications = client
      .notificationParams("notifications/resources/updated")
      .map((params) => (params as { uri: string }).uri)
    expect(notifications).toEqual(["memory://changes?entity=Ada"])

    await client.callTool("create_entities", {
      entities: [{ name: "Rome", entityType: "place", observations: [] }],
    })
    await tick()
    expect(
      client
        .notificationParams("notifications/resources/updated")
        .map((params) => (params as { uri: string }).uri),
    ).toContain("memory://changes?entityType=place")

    await client.callTool("create_relations", {
      relations: [{ from: "Ada", to: "Bob", relationType: "knows" }],
    })
    await tick()
    expect(
      client
        .notificationParams("notifications/resources/updated")
        .map((params) => (params as { uri: string }).uri),
    ).toContain("memory://changes?relation=knows")
  })

  it("notifies relation-filtered subscriptions when renames, merges and deletes touch relations", async () => {
    const client = start()
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [
        { name: "Ada", entityType: "person", observations: [] },
        { name: "Bob", entityType: "person", observations: [] },
        { name: "Cara", entityType: "person", observations: [] },
      ],
    })
    await client.callTool("create_relations", {
      relations: [{ from: "Ada", to: "Cara", relationType: "knows" }],
    })
    await client.request("resources/subscribe", { uri: "memory://changes?relation=knows" })
    const updated = "notifications/resources/updated"
    await client.callTool("noonien_edit", {
      action: "update_entities",
      entities: [{ name: "Ada", newName: "Grace" }],
    })
    await tick()
    expect(client.notificationCount(updated)).toBe(1)
    await client.callTool("noonien_edit", {
      action: "merge_entities",
      merges: [{ from: "Grace", into: "Bob" }],
    })
    await tick()
    expect(client.notificationCount(updated)).toBe(2)
    await client.callTool("delete_entities", { entityNames: ["Bob"] })
    await tick()
    expect(client.notificationCount(updated)).toBe(3)
  })

  it("uses each relation update's own input in change notifications", async () => {
    const client = start()
    await client.initialize()
    await client.callTool("create_entities", {
      entities: [
        { name: "Ada", entityType: "person", observations: [] },
        { name: "Bob", entityType: "person", observations: [] },
        { name: "Cara", entityType: "person", observations: [] },
      ],
    })
    await client.callTool("create_relations", {
      relations: [{ from: "Ada", to: "Bob", relationType: "knows" }],
    })
    await client.request("resources/subscribe", { uri: "memory://changes?entity=Cara" })
    await client.request("resources/subscribe", { uri: "memory://changes?relation=loves" })
    const updated = await client.callTool("noonien_edit", {
      action: "update_relations",
      relations: [
        { from: "Ada", to: "Bob", relationType: "knows", newTo: "Cara" },
        {
          from: "Ada",
          to: "Bob",
          relationType: "knows",
          newTo: "Bob",
          newRelationType: "loves",
        },
      ],
    })
    expect(updated.isError).toBeUndefined()
    await tick()
    const notifications = client
      .notificationParams("notifications/resources/updated")
      .map((params) => (params as { uri: string }).uri)
    expect(notifications).toContain("memory://changes?entity=Cara")
    expect(notifications).not.toContain("memory://changes?relation=loves")
  })

  it("refuses an unknown parameter or malformed value at subscribe and at read", async () => {
    const client = start()
    await client.initialize()
    const unknown = await client.request("resources/subscribe", {
      uri: "memory://changes?entity=Ada&bogus=1",
    })
    expect("error" in unknown).toBe(true)
    const malformed = await client.request("resources/subscribe", {
      uri: "memory://changes?since=junk",
    })
    expect("error" in malformed).toBe(true)
    const read = await client.request("resources/read", {
      uri: "memory://changes?entity=Ada&bogus=1",
    })
    expect("error" in read).toBe(true)
  })

  it("refuses a malformed modern listen filter before acknowledging it", async () => {
    const client = start()
    await client.discoverModern()
    const response = await client.listen(["memory://changes?entity=Ada&bogus=1"])
    expect("error" in response).toBe(true)
    expect(JSON.stringify(response)).toContain("unknown parameter")
    const malformed = await client.listen(["memory://changes?since=junk"])
    expect("error" in malformed).toBe(true)
  })

  it("delivers only matching concrete URIs to modern listen streams", async () => {
    const client = start()
    await client.discoverModern()
    void client.listen(["memory://changes?entity=Ada"])
    void client.listen(["memory://changes?entity=Bob"])
    await tick()
    await client.callTool("create_entities", {
      entities: [{ name: "Ada", entityType: "person", observations: [] }],
    })
    await tick()
    expect(
      client
        .notificationParams("notifications/resources/updated")
        .map((params) => (params as { uri: string }).uri),
    ).toEqual(["memory://changes?entity=Ada"])
  })

  it("keeps modern HTTP listen streams distinct when clients reuse a request id", async () => {
    const handle = await startHttpServer({
      env: { NOONIEN_CONFIG_FILE: "", NOONIEN_BACKEND: "memory", NOONIEN_NODE_ID: "watch-http" },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const envelope = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "watch-test", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    }
    const postModern = (
      body: { readonly method: string } & Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<Response> => {
      const params = body["params"] as { readonly name?: unknown } | undefined
      const nameHeader =
        body.method === "tools/call" && typeof params?.name === "string"
          ? { "mcp-name": params.name }
          : {}
      return fetch(`${handle.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": body.method,
          ...nameHeader,
        },
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      })
    }
    const discovered = await postModern({
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: { _meta: envelope },
    })
    await discovered.text()
    const openListener = async (uri: string) => {
      const controller = new AbortController()
      const response = await postModern(
        {
          jsonrpc: "2.0",
          id: "shared-id",
          method: "subscriptions/listen",
          params: { notifications: { resourceSubscriptions: [uri] }, _meta: envelope },
        },
        controller.signal,
      )
      expect(response.status).toBe(200)
      const reader = response.body?.getReader()
      expect(reader).toBeDefined()
      const decoder = new TextDecoder()
      let buffer = ""
      const readUntil = async (needle: string): Promise<void> => {
        const deadline = Date.now() + 5_000
        while (!buffer.includes(needle)) {
          const remaining = deadline - Date.now()
          if (remaining <= 0) {
            throw new Error(`timed out waiting for ${needle}`)
          }
          const next = await Promise.race([
            reader?.read(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error(`timed out waiting for ${needle}`)), remaining),
            ),
          ])
          if (next === undefined || next.done === true) {
            throw new Error(`stream ended waiting for ${needle}`)
          }
          buffer += decoder.decode(next.value, { stream: true })
        }
      }
      await readUntil("notifications/subscriptions/acknowledged")
      return { controller, reader, readUntil, buffer: () => buffer }
    }
    const ada = await openListener("memory://changes?entity=Ada")
    const bob = await openListener("memory://changes?entity=Bob")
    try {
      const call = await postModern({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "create_entities",
          arguments: {
            entities: [{ name: "Ada", entityType: "person", observations: [] }],
          },
          _meta: envelope,
        },
      })
      await call.text()
      await ada.readUntil("notifications/resources/updated")
      expect(ada.buffer()).toContain("memory://changes?entity=Ada")
      expect(ada.buffer()).not.toContain("memory://changes?entity=Bob")
    } finally {
      ada.controller.abort()
      bob.controller.abort()
      await ada.reader?.cancel().catch(() => undefined)
      await bob.reader?.cancel().catch(() => undefined)
    }
  })

  it("tracks legacy subscriptions per owning connection", () => {
    const registry = new SubscriptionRegistry()
    const uri = "memory://knowledge-graph"
    registry.subscribeLegacy(uri, "one")
    registry.subscribeLegacy(uri, "two")
    expect(registry.legacyUrisList("one")).toEqual([uri])
    registry.unsubscribeLegacy(uri, "one")
    expect(registry.hasLegacySubscription("one", uri)).toBe(false)
    expect(registry.hasLegacySubscription("two", uri)).toBe(true)
    expect(registry.legacyUrisList()).toEqual([uri])
    registry.clearLegacy("two")
    expect(registry.legacyUrisList()).toEqual([])
  })

  it("notifies a modern listener on a mutation from a legacy HTTP session", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "watch-cross-era",
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const envelope = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "watch-test", version: "0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    }
    const modern = (method: string, id: string | number, params: Record<string, unknown>) =>
      fetch(`${handle.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      })
    await (
      await modern("server/discover", 1, {
        _meta: envelope,
      })
    ).text()
    const controller = new AbortController()
    const listening = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "subscriptions/listen",
      },
      signal: controller.signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "modern-watch",
        method: "subscriptions/listen",
        params: {
          notifications: { resourceSubscriptions: ["memory://changes?entity=Ada"] },
          _meta: envelope,
        },
      }),
    })
    expect(listening.status).toBe(200)
    const reader = listening.body?.getReader()
    expect(reader).toBeDefined()
    const decoder = new TextDecoder()
    let buffer = ""
    const readUntil = async (needle: string): Promise<void> => {
      const deadline = Date.now() + 5_000
      while (!buffer.includes(needle)) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          throw new Error(`timed out waiting for ${needle}`)
        }
        const next = await Promise.race([
          reader?.read(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`timed out waiting for ${needle}`)), remaining),
          ),
        ])
        if (next === undefined || next.done === true) {
          throw new Error(`stream ended waiting for ${needle}`)
        }
        buffer += decoder.decode(next.value, { stream: true })
      }
    }
    const legacy = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${handle.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify(body),
      })
    try {
      await readUntil("notifications/subscriptions/acknowledged")
      const init = await legacy({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "watch-test", version: "0" },
        },
      })
      const session = init.headers.get("mcp-session-id")
      await init.text()
      expect(session).toBeTruthy()
      const sessionHeaders = { "mcp-session-id": session ?? "" }
      await (
        await legacy({ jsonrpc: "2.0", method: "notifications/initialized" }, sessionHeaders)
      ).text()
      const call = await legacy(
        {
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "create_entities",
            arguments: {
              entities: [{ name: "Ada", entityType: "person", observations: [] }],
            },
          },
        },
        sessionHeaders,
      )
      await call.text()
      await readUntil("notifications/resources/updated")
      expect(buffer).toContain("memory://changes?entity=Ada")
    } finally {
      controller.abort()
      await reader?.cancel().catch(() => undefined)
    }
  })

  it("honors the io.noonien/session meta hint on modern HTTP tool calls", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "watch-modern-session",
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
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "create_entities",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "create_entities",
          arguments: {
            entities: [{ name: "Ada", entityType: "person", observations: [] }],
          },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "watch-test", version: "0" },
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.noonien/session": "modern-session-42",
          },
        },
      }),
    })
    expect(response.status).toBe(200)
    await response.text()
    const operations = await handle.graph.readOperations()
    const created = operations.find((operation) => operation.type === "entity.create")
    expect(created?.session).toBe("modern-session-42")

    const invalidSession = "x".repeat(300)
    const second = await fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "create_entities",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "create_entities",
          arguments: {
            entities: [{ name: "Grace", entityType: "person", observations: [] }],
          },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "watch-test", version: "0" },
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.noonien/session": invalidSession,
          },
        },
      }),
    })
    expect(second.status).toBe(200)
    await second.text()
    const secondOp = (await handle.graph.readOperations()).find(
      (operation) => operation.type === "entity.create" && operation.name === "Grace",
    )
    expect(secondOp?.session).not.toBe(invalidSession)
    expect((secondOp?.session ?? "").length).toBeLessThanOrEqual(256)
  })

  it("evicts the oldest legacy HTTP session past the explicit session ceiling", async () => {
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "watch-session-cap",
      },
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const initialize = async (): Promise<string> => {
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
            clientInfo: { name: "cap-test", version: "0" },
          },
        }),
      })
      await response.text()
      return response.headers.get("mcp-session-id") ?? ""
    }
    const ids: string[] = [await initialize()]
    // The first session is registered alone so it is deterministically the oldest;
    // the rest can open concurrently without changing which one is evicted.
    for (let index = 0; index < MAX_LEGACY_SESSIONS; index += 32) {
      const batch = Math.min(32, MAX_LEGACY_SESSIONS - index)
      ids.push(...(await Promise.all(Array.from({ length: batch }, initialize))))
    }
    expect(new Set(ids).size).toBe(MAX_LEGACY_SESSIONS + 1)
    const send = (session: string) =>
      fetch(`${handle.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-session-id": session,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      })
    const evicted = await send(ids[0] ?? "")
    expect(evicted.status).toBe(404)
    await evicted.text()
    const retained = await send(ids[1] ?? "")
    expect(retained.status).toBe(202)
    await retained.text()
  })

  it("cancels an in-flight legacy HTTP tool call when the client disconnects", async () => {
    const graph = newGraph()
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_BACKEND: "memory",
        NOONIEN_NODE_ID: "watch-legacy-abort",
      },
      graph,
      host: "127.0.0.1",
      port: 0,
    })
    handles.push(handle)
    const legacy = (body: unknown, headers: Record<string, string> = {}) =>
      fetch(`${handle.url}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify(body),
      })
    const init = await legacy({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "abort-test", version: "0" },
      },
    })
    const session = init.headers.get("mcp-session-id")
    await init.text()
    expect(session).toBeTruthy()
    const sessionHeaders = { "mcp-session-id": session ?? "" }
    await (
      await legacy({ jsonrpc: "2.0", method: "notifications/initialized" }, sessionHeaders)
    ).text()
    let started!: () => void
    let aborted!: () => void
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve
    })
    const abortedPromise = new Promise<void>((resolve) => {
      aborted = resolve
    })
    const originalReadGraph = graph.readGraph.bind(graph)
    graph.readGraph = async (options) => {
      started()
      await new Promise<void>((resolve) => {
        const signal = currentAuthoringContext()?.signal
        if (signal?.aborted === true) {
          aborted()
          resolve()
          return
        }
        signal?.addEventListener(
          "abort",
          () => {
            aborted()
            resolve()
          },
          { once: true },
        )
      })
      return originalReadGraph(options)
    }
    const controller = new AbortController()
    const pending = fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...sessionHeaders,
      },
      signal: controller.signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: { name: "read_graph", arguments: {} },
      }),
    }).catch(() => undefined)
    await startedPromise
    controller.abort()
    await abortedPromise
    await pending
  })
})
