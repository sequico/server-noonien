// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { JSONRPCResultResponse } from "@modelcontextprotocol/server"
import { afterEach, describe, expect, it } from "vitest"
import type { TestClient } from "./support/rpc.js"
import { connect, newGraph } from "./support/rpc.js"

const clients: TestClient[] = []

function start(graph = newGraph(), options = {}): TestClient {
  const client = connect(graph, options)
  clients.push(client)
  return client
}

function result<T>(response: JSONRPCResultResponse): T {
  return (response.result ?? {}) as T
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()))
})

describe("F10 MCP-native surface", () => {
  it("advertises logging and the twelve tools without prompts", async () => {
    const client = start()
    const init = result<{ capabilities: Record<string, unknown> }>(await client.initialize())
    expect(init.capabilities["prompts"]).toBeUndefined()
    expect(init.capabilities["logging"]).toBeDefined()
    const tools = result<{ tools: { name: string }[] }>(await client.request("tools/list"))
    expect(tools.tools).toHaveLength(12)
    expect(tools.tools.map((tool) => tool.name)).toContain("noonien_find")
  })

  it("emits ordered progress only when the call carries a progress token", async () => {
    const client = start()
    await client.initialize()
    const quiet = await client.callTool("noonien_find", { action: "find_nodes", query: "Ada" })
    expect(quiet.isError).toBeUndefined()
    expect(client.notificationCount("notifications/progress")).toBe(0)
    const response = await client.request("tools/call", {
      name: "noonien_find",
      arguments: { action: "find_nodes", query: "Ada" },
      _meta: { progressToken: "token-1" },
    })
    expect(response.result).toBeDefined()
    await new Promise((resolve) => setTimeout(resolve, 20))
    const events = client.notificationParams("notifications/progress") as {
      progressToken: string
      progress: number
      total?: number
      message?: string
    }[]
    expect(events.length).toBeGreaterThanOrEqual(2)
    expect(events.every((event) => event.progressToken === "token-1")).toBe(true)
    expect(events.map((event) => event.progress)).toEqual(
      [...events.map((event) => event.progress)].sort((a, b) => a - b),
    )
    expect(events[0]?.progress).toBe(0)
    expect(events.at(-1)?.progress).toBe(events.at(-1)?.total)
  })
})
