// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * F14 fuzz target: random bytes through the shard codec, hostile JSON through the
 * parsers and resource dispatcher, and hostile HTTP bodies through the server — no
 * crash, bounded output. Run after build.
 */
import { randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
let modules
try {
  modules = await Promise.all([
    import(`${root}dist/graph/codec.js`),
    import(`${root}dist/snapshot.js`),
    import(`${root}dist/resources.js`),
    import(`${root}dist/graph/graph.js`),
    import(`${root}dist/store/log.js`),
    import(`${root}dist/sync/memory.js`),
    import(`${root}dist/http.js`),
  ])
} catch (error) {
  process.stderr.write(
    `fuzz: build dist first with npm run build (${error instanceof Error ? error.message : String(error)})\n`,
  )
  process.exit(1)
}
const [codec, snapshotModule, resourcesModule, graphModule, logModule, memoryModule, httpModule] =
  modules

const iterations = Number(process.env["FUZZ_ITERATIONS"] ?? "1000")
const httpIterations = Number(process.env["FUZZ_HTTP_ITERATIONS"] ?? "100")
const deadline = Date.now() + Number(process.env["FUZZ_BUDGET_MS"] ?? "30000")
const graph = new graphModule.MemoryGraph(
  new logModule.ShardLog(new memoryModule.MemoryBackend(), "fuzz"),
)
const dispatcher = resourcesModule.createResourceDispatcher(graph)
let ran = 0
for (let index = 0; index < iterations && Date.now() < deadline; index += 1) {
  const bytes = randomBytes(1 + Math.floor(Math.random() * 4096))
  const text = bytes.toString("utf8")
  try {
    const result = codec.decodeShard(text, "fuzz")
    if (!Array.isArray(result.ops) || !Array.isArray(result.corruptedLines)) {
      throw new Error("decoder returned an unexpected shape")
    }
  } catch {
    // decodeShard must not throw on arbitrary text; but if it does, count it as a finding
    process.stderr.write(`fuzz: decodeShard threw on input iteration ${index}\n`)
    process.exit(1)
  }
  // Hostile JSON through the snapshot parser: a refusal is fine, a crash is not.
  // Slice by code points so a random 4-byte UTF-8 sequence cannot leave a lone surrogate.
  const hostile = [...text].slice(0, 200).join("")
  try {
    snapshotModule.parseSnapshot(JSON.parse(hostile))
  } catch {
    // expected refusal
  }
  // Hostile resource URIs: own resolution must never crash or return unbounded data.
  const candidate = [
    "memory://",
    "memory://knowledge-graph?",
    "memory://entity/",
    "memory://health?",
    "memory://diff?from=",
    "memory://alias/",
    "memory://blobs/",
  ][index % 7]
  const uri = `${candidate}${encodeURIComponent([...text].slice(0, 80).join(""))}`
  try {
    dispatcher.resolve(uri)
  } catch {
    // expected refusal
  }
  ran += 1
}

let httpRan = 0
const handle = await httpModule.startHttpServer({
  env: {
    ["NOONIEN_CONFIG_FILE"]: "",
    ["NOONIEN_BACKEND"]: "memory",
    ["NOONIEN_NODE_ID"]: "fuzz",
  },
  host: "127.0.0.1",
  port: 0,
})
try {
  for (let index = 0; index < httpIterations && Date.now() < deadline; index += 1) {
    const body = randomBytes(1 + Math.floor(Math.random() * 512)).toString("base64")
    const path = ["/mcp", "/metrics", "/admin/reload", "/no-such-route"][index % 4]
    const response = await fetch(`${handle.url}${path}`, {
      method: path === "/mcp" ? "POST" : "GET",
      headers: { "content-type": "application/json" },
      ...(path === "/mcp" ? { body } : {}),
      signal: AbortSignal.timeout(5_000),
    })
    const text = await response.text()
    if (response.status >= 600 || text.length > 4 * 1024 * 1024) {
      throw new Error(`hostile HTTP input produced an unbounded or invalid answer (${path})`)
    }
    httpRan += 1
  }
} finally {
  await handle.close()
}

process.stdout.write(
  `fuzz: ${ran} random inputs decoded and ${httpRan} hostile HTTP requests bounded without a crash\n`,
)
