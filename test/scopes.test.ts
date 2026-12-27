// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { existsSync } from "node:fs"
import { rm } from "node:fs/promises"
import type { IncomingMessage } from "node:http"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createMemoryGraph } from "../src/config.js"
import { ReplicaStore } from "../src/gossip/replica.js"
import { grantedCertificateScopes, startGossipServer } from "../src/gossip/server.js"
import { ownShardNodes, parseScopeName, stateKey } from "../src/layout.js"
import { testMembership } from "./support/gossip.js"
import { op } from "./support/operations.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []
const servers: Array<{ close(): Promise<void> }> = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-scopes-")
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("F5 scopes", () => {
  it("keeps two scopes in one directory isolated and leaves the default at the root", async () => {
    const directory = await tempDirectory()
    const base = { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1" }
    const alpha = createMemoryGraph({ ...base, NOONIEN_SCOPE: "alpha" })
    const beta = createMemoryGraph({ ...base, NOONIEN_SCOPE: "beta" })
    const root = createMemoryGraph({ ...base, NOONIEN_SCOPE: "default" })
    await alpha.createEntities([{ name: "Alpha fact", entityType: "t", observations: [] }])
    await beta.createEntities([{ name: "Beta fact", entityType: "t", observations: [] }])
    await root.createEntities([{ name: "Root fact", entityType: "t", observations: [] }])

    expect((await alpha.readGraph()).entities.map((entity) => entity.name)).toEqual(["Alpha fact"])
    expect((await beta.readGraph()).entities.map((entity) => entity.name)).toEqual(["Beta fact"])
    expect((await root.readGraph()).entities.map((entity) => entity.name)).toEqual(["Root fact"])
    await alpha.flushCheckpoint()
    await beta.flushCheckpoint()
    await root.flushCheckpoint()
    expect(existsSync(join(directory, "n1.jsonl"))).toBe(true)
    expect(existsSync(join(directory, "state", "n1", "checkpoint.json"))).toBe(true)
    expect(existsSync(join(directory, "scopes", "alpha", "n1.jsonl"))).toBe(true)
    expect(existsSync(join(directory, "scopes", "alpha", "state", "n1", "checkpoint.json"))).toBe(
      true,
    )
    expect(existsSync(join(directory, "scopes", "beta", "state", "n1", "checkpoint.json"))).toBe(
      true,
    )
  })

  it("validates scope names and owns every one-off suffix", () => {
    expect(parseScopeName(undefined)).toBe("default")
    expect(parseScopeName(" project-a ")).toBe("project-a")
    expect(() => parseScopeName("../escape")).toThrow(/scope must be a safe scope name/)
    expect(parseScopeName("default")).toBe("default")
    expect(stateKey("n1", "checkpoint.json")).toBe("state/n1/checkpoint.json")
    expect(ownShardNodes("n1")).toEqual(["n1", "n1-import", "n1-restore", "n1-daemon"])
  })

  it("reads scope grants from certificate URI SANs as an exact allowlist defaulting to default", () => {
    const withCert = (subjectaltname: string | undefined): IncomingMessage =>
      ({
        socket: {
          getPeerCertificate: () => ({ subjectaltname }),
        },
      }) as unknown as IncomingMessage
    expect(grantedCertificateScopes(withCert(undefined))).toEqual(new Set(["default"]))
    expect(grantedCertificateScopes(withCert("DNS:node.example"))).toEqual(new Set(["default"]))
    expect(grantedCertificateScopes(withCert("URI:urn:noonien:scope:alpha"))).toEqual(
      new Set(["alpha"]),
    )
    expect(
      grantedCertificateScopes(withCert("URI:urn:noonien:scope:alpha, URI:noonien://scope/beta")),
    ).toEqual(new Set(["alpha", "beta"]))
    expect(
      grantedCertificateScopes(
        withCert("URI:urn:noonien:scope:alpha, URI:urn:noonien:scope:default"),
      ),
    ).toEqual(new Set(["alpha", "default"]))
    expect(grantedCertificateScopes(withCert("URI:urn:noonien:scope:bad name"))).toEqual(
      new Set(["default"]),
    )
    expect(grantedCertificateScopes(withCert("URI:https://example.test/scope/alpha"))).toEqual(
      new Set(["default"]),
    )
    expect(grantedCertificateScopes({ socket: {} } as unknown as IncomingMessage)).toEqual(
      new Set(["default"]),
    )
  })

  it("counts shards across every served scope in /status", async () => {
    const defaultReplica = new ReplicaStore(await tempDirectory(), "ai")
    const alphaReplica = new ReplicaStore(await tempDirectory(), "ai")
    const draft = op(
      { type: "entity.create", name: "Ada", entityType: "person" },
      { node: "ai", seq: 0 },
    )
    await defaultReplica.recover([draft])
    await alphaReplica.recover([draft])
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica: defaultReplica,
      scopeData: (scope) =>
        scope === "default"
          ? { replica: defaultReplica }
          : scope === "alpha"
            ? { replica: alphaReplica }
            : undefined,
      membership: testMembership("ai", "ai:0"),
      scopes: ["default", "alpha"],
    })
    servers.push(server)
    const status = (await (await fetch(`${server.url}/status`)).json()) as { shards: number }
    expect(status.shards).toBe(2)
  })

  it("advertises its scopes and refuses an ungranted or malformed scope with the named reason", async () => {
    const directory = await tempDirectory()
    const replica = new ReplicaStore(directory, "ai")
    const server = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica,
      membership: testMembership("ai", "ai:0"),
      scopes: ["default", "alpha"],
    })
    servers.push(server)
    const info = (await (await fetch(`${server.url}/info`)).json()) as {
      scopes: string[]
      capabilities: string[]
    }
    expect(info.scopes).toEqual(["default", "alpha"])
    expect(info.capabilities).toContain("scopes")

    const refused = await fetch(`${server.url}/shards?scope=alpha`)
    expect(refused.status).toBe(403)
    expect(await refused.text()).toContain("not granted")

    const malformed = await fetch(`${server.url}/shards?scope=${encodeURIComponent("bad/name")}`)
    expect(malformed.status).toBe(400)
    expect(await malformed.text()).toContain("invalid scope")

    const defaultShards = await fetch(`${server.url}/shards`)
    expect(defaultShards.status).toBe(200)

    const alphaOnly = await startGossipServer({
      host: "127.0.0.1",
      port: 0,
      tls: undefined,
      replica,
      membership: testMembership("ai", "ai:0"),
      scopes: ["alpha"],
    })
    servers.push(alphaOnly)
    const unservedDefault = await fetch(`${alphaOnly.url}/shards`)
    expect(unservedDefault.status).toBe(403)
    expect(await unservedDefault.text()).toContain("scope default is not served")
    for (const path of ["/health", "/status", "/peers", "/membership"]) {
      const response = await fetch(`${alphaOnly.url}${path}`)
      expect(response.status).toBe(403)
      expect(await response.text()).toContain("scope default is not served")
    }
  })
})
