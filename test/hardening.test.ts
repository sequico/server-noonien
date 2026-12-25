// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { createMemoryGraph } from "../src/config.js"
import { PeerKnowledge, peersPath } from "../src/gossip/knowledge.js"
import { ReplicaStore } from "../src/gossip/replica.js"
import { type GossipServer, startGossipServer } from "../src/gossip/server.js"
import { encodeOperation } from "../src/graph/codec.js"
import { healthFor } from "../src/health.js"
import { loadSealingKey } from "../src/sealing.js"
import { tlsPolicyFromEnv } from "../src/tls-policy.js"
import { testMembership } from "./support/gossip.js"
import { op } from "./support/operations.js"

const directories: string[] = []
const servers: GossipServer[] = []

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "noonien-hardening-"))
  directories.push(directory)
  return directory
}

async function startServer(
  options: Partial<Parameters<typeof startGossipServer>[0]> = {},
): Promise<GossipServer> {
  const directory = tempDirectory()
  const server = await startGossipServer({
    host: "127.0.0.1",
    port: 0,
    tls: undefined,
    replica: new ReplicaStore(directory, "obs"),
    membership: testMembership("obs", "obs:0"),
    ...options,
  })
  servers.push(server)
  return server
}

function rawGet(
  url: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number
  headers: Record<string, string | string[] | undefined>
  body: string
}> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers }, (response) => {
      const chunks: Buffer[] = []
      response.on("data", (chunk: Buffer) => chunks.push(chunk))
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      )
    })
    request.on("error", reject)
    request.end()
  })
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()))
  await Promise.all(
    directories.splice(0).map((directory) => rmSync(directory, { recursive: true, force: true })),
  )
})

describe("F13 TLS policy and service limits", () => {
  it("validates the minimum TLS version and cipher list at load", () => {
    expect(tlsPolicyFromEnv({})).toEqual({ minVersion: "TLSv1.2", ciphers: undefined })
    expect(tlsPolicyFromEnv({ TEST_TLS_MIN_VERSION: "TLSv1.3" }, "TEST_TLS")).toEqual({
      minVersion: "TLSv1.3",
      ciphers: undefined,
    })
    expect(() => tlsPolicyFromEnv({ TEST_TLS_MIN_VERSION: "TLSv1.1" }, "TEST_TLS")).toThrow(
      /TEST_TLS_MIN_VERSION must be TLSv1.2 or TLSv1.3/,
    )
    expect(() => tlsPolicyFromEnv({ TEST_TLS_CIPHERS: "NOT_A_CIPHER" }, "TEST_TLS")).toThrow(
      /unsupported cipher/,
    )
  })

  it("refuses a certificate whose CN is not a safe node id", async () => {
    const directory = tempDirectory()
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=bad node",
        "-keyout",
        join(directory, "bad.key"),
        "-out",
        join(directory, "bad.crt"),
      ],
      { stdio: "ignore" },
    )
    const key = join(directory, "bad.key")
    const cert = join(directory, "bad.crt")
    const { startGossip } = await import("../src/gossip/daemon.js")
    await expect(
      startGossip({
        NOONIEN_DIR: directory,
        NOONIEN_NODE_ID: "n1",
        NOONIEN_CONFIG_FILE: "",
        NOONIEND_LISTEN: `127.0.0.1:${40000 + Math.floor(Math.random() * 10000)}`,
        NOONIEND_INTERVAL: "3600",
        NOONIEND_TLS_CERT: cert,
        NOONIEND_TLS_KEY: key,
        NOONIEND_TLS_REQUIRE_CLIENT: "false",
      }),
    ).rejects.toThrow(/not a safe node id/)
  })

  it("keys the rate limit by remote IP over plain HTTP, answers 429 with the limit and recovers", async () => {
    const server = await startServer({ maxRequestsPerSecond: 1 })
    const first = await rawGet(`${server.url}/info`)
    expect(first.status).toBe(200)
    const refused = await rawGet(`${server.url}/info`)
    expect(refused.status).toBe(429)
    expect(refused.headers["retry-after"]).toBe("1")
    expect(refused.body).toMatch(/request rate limit 1\/s exceeded for ip:/)
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const recovered = await rawGet(`${server.url}/info`)
    expect(recovered.status).toBe(200)
  })

  it("enforces the bytes-per-round budget with 429 and the named limit", async () => {
    const server = await startServer({ maxBytesPerRound: 32, byteBudgetWindowMs: 60_000 })
    const body = `${encodeOperation(op({ type: "entity.create", name: "Ada", entityType: "person" }, { node: "obs", seq: 0 }))}\n`
    const refused = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = httpRequest(
        `${server.url}/shards/obs/ops`,
        { method: "POST", headers: { "content-length": String(Buffer.byteLength(body)) } },
        (response) => {
          let text = ""
          response.on("data", (chunk: Buffer) => (text += chunk))
          response.on("end", () => resolve({ status: response.statusCode ?? 0, body: text }))
        },
      )
      request.on("error", reject)
      request.end(body)
    })
    expect(refused.status).toBe(429)
    expect(refused.body).toMatch(/bytes-per-round limit 32 exceeded/)
  })

  it("charges a streamed push body against the bytes-per-round budget", async () => {
    const server = await startServer({ maxBytesPerRound: 32, byteBudgetWindowMs: 60_000 })
    const body = `${encodeOperation(op({ type: "entity.create", name: "Ada", entityType: "person" }, { node: "peer", seq: 0 }))}\n`
    const refused = await fetch(`http://${server.address}/shards/peer/ops`, {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body))
          controller.close()
        },
      }),
      duplex: "half",
    })
    expect(refused.status).toBe(429)
    expect(await refused.text()).toMatch(/bytes-per-round limit 32 exceeded/)
  })

  it("drains an in-flight push to completion before closing", async () => {
    const server = await startServer({ drainTimeoutMs: 5_000 })
    const body = `${encodeOperation(op({ type: "entity.create", name: "Ada", entityType: "person" }, { node: "peer-a", seq: 0 }))}\n`
    const half = Math.floor(body.length / 2)
    const responsePromise = new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        `${server.url}/shards/peer-a/ops`,
        { method: "POST", headers: { "content-length": String(Buffer.byteLength(body)) } },
        (response) => {
          response.resume()
          response.on("end", () => resolve(response.statusCode ?? 0))
        },
      )
      request.on("error", reject)
      request.write(body.slice(0, half))
      setTimeout(() => {
        void server.close()
        request.end(body.slice(half))
      }, 30)
    })
    expect(await responsePromise).toBe(200)
  })
})

describe("F13 escaping and encryption edges", () => {
  it("seals the daemon knowledge file and fails loudly on the wrong key", async () => {
    const directory = tempDirectory()
    const keyA = loadSealingKey(writeKey(directory, "a", "a"))
    const keyB = loadSealingKey(writeKey(directory, "b", "b"))
    const path = peersPath(directory)
    const knowledge = await PeerKnowledge.load(path, keyA)
    knowledge.record("peer-a", new Map([["peer-a", 3]]), 1_700_000_000_000, {
      capabilities: ["v2", "snapshots"],
    })
    await knowledge.save()
    const raw = readFileSync(path, "utf8")
    expect(raw.startsWith("NOONIEN-SEALED-OBJECT-1\n")).toBe(true)
    expect(raw).not.toContain("peer-a")
    const reloaded = await PeerKnowledge.load(path, keyA)
    expect(reloaded.frontier("peer-a")).toEqual(new Map([["peer-a", 3]]))
    expect(reloaded.capabilities("peer-a")).toEqual(["v2", "snapshots"])
    await expect(PeerKnowledge.load(path, keyB)).rejects.toThrow(/wrong key/)
  })

  it("loads a sealing key from the keyring and reports an unavailable entry", () => {
    const directory = tempDirectory()
    const name = "noonien_test_key"
    const material = Buffer.alloc(32, "x").toString("hex")
    const fromKeyring = loadSealingKey(`keyring:${name}`, {
      [`NOONIEN_KEYRING_${name}`]: material,
    })
    const fromFile = loadSealingKey(writeKey(directory, "same", "x"), {})
    expect(fromKeyring.kid).toBe(fromFile.kid)
    expect(() => loadSealingKey("keyring:definitely_missing_entry", {})).toThrow(
      /keyring entry .* is unavailable/,
    )
  })

  it("resolves a keyring override from the graph environment", async () => {
    const name = "noonien_graph_key"
    const material = Buffer.alloc(32, "z").toString("hex")
    const graph = createMemoryGraph({
      NOONIEN_CONFIG_FILE: "",
      NOONIEN_BACKEND: "memory",
      NOONIEN_NODE_ID: "n1",
      NOONIEN_KEY_FILE: `keyring:${name}`,
      [`NOONIEN_KEYRING_${name}`]: material,
    })
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    expect((await graph.readGraph()).entities[0]?.name).toBe("Ada")
  })

  it("warns when a sealed store observed a v1 peer", async () => {
    const directory = tempDirectory()
    const keyPath = writeKey(directory, "key", "c")
    const key = loadSealingKey(keyPath)
    const knowledge = await PeerKnowledge.load(peersPath(directory), key)
    knowledge.record("old-peer", new Map([["old-peer", 1]]), Date.now())
    await knowledge.save()
    const env = {
      NOONIEN_BACKEND: "file",
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_KEY_FILE: keyPath,
    }
    const graph = createMemoryGraph(env)
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: value"] },
    ])
    const health = await healthFor(graph)
    expect(
      health.warnings.some((warning) => warning.includes("sealed store observed v1 peer old-peer")),
    ).toBe(true)
    const rawShard = readFileSync(join(directory, "n1.jsonl"), "utf8")
    expect(rawShard.startsWith('{"noonienSealed":1')).toBe(true)
  })

  it("serves a TLS 1.3-only server and refuses a TLS 1.2-only client", async () => {
    const directory = tempDirectory()
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=obs",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        join(directory, "s.key"),
        "-out",
        join(directory, "s.crt"),
      ],
      { stdio: "ignore" },
    )
    const key = readFileSync(join(directory, "s.key"))
    const cert = readFileSync(join(directory, "s.crt"))
    const server = await startServer({
      tls: { key, cert, ca: undefined, requireClient: false, minVersion: "TLSv1.3" },
    })
    const refused = await new Promise<string>((resolve) => {
      const request = httpsRequest(
        `https://${server.address}/info`,
        { ca: cert, rejectUnauthorized: true, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" },
        (response) => {
          response.resume()
          resolve(`status ${response.statusCode}`)
        },
      )
      request.on("error", (error) => resolve(error.message))
      request.end()
    })
    expect(refused).not.toBe("status 200")
    expect(refused).toMatch(/TLS|protocol|handshake/i)
  })
})

function writeKey(directory: string, name: string, byte: string): string {
  const path = join(directory, `${name}.key`)
  writeFileSync(path, `${Buffer.alloc(32, byte).toString("hex")}\n`)
  return path
}
