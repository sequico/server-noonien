// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { autoImportFromMemoryFile } from "../src/adoption.js"
import { CLIENTS, clientSnippet, SERVER_ENTRY_NAME } from "../src/clients.js"
import { createMemoryGraph } from "../src/config.js"
import { startHttpServer } from "../src/http.js"
import { runSetup } from "../src/setup.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-adoption-")
  directories.push(directory)
  return directory
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

const OFFICIAL = [
  JSON.stringify({ type: "entity", name: "Ada", entityType: "person", observations: ["math"] }),
  "",
  JSON.stringify({ type: "relation", from: "Ada", to: "Ada", relationType: "self" }),
].join("\n")

describe("MEMORY_FILE_PATH auto-import", () => {
  it("imports an empty scope in one batch, writes the marker, and is a no-op on restart", async () => {
    const directory = await tempDirectory()
    const source = join(directory, "memory.jsonl")
    await writeFile(source, OFFICIAL)
    const env = {
      NOONIEN_DIR: join(directory, "store"),
      NOONIEN_NODE_ID: "n1",
      MEMORY_FILE_PATH: source,
    }
    const first = await autoImportFromMemoryFile(env)
    expect(first.imported).toBe(true)
    expect(first.entities).toBe(1)
    expect(first.relations).toBe(1)
    const marker = JSON.parse(
      await readFile(join(directory, "store", "state", "n1", "import.json"), "utf8"),
    )
    expect(marker.file).toBe(source)
    expect(typeof marker.sha256).toBe("string")
    expect((await createMemoryGraph(env).readGraph()).entities).toEqual([
      { name: "Ada", entityType: "person", observations: ["math"] },
    ])

    const second = await autoImportFromMemoryFile(env)
    expect(second.imported).toBe(false)
    expect(second.reason).toBe("already imported")
  })

  it("replaces an unreadable or malformed import marker instead of failing", async () => {
    for (const content of ["null\n", "{not json"]) {
      const directory = await tempDirectory()
      const source = join(directory, "memory.jsonl")
      await writeFile(source, OFFICIAL)
      const store = join(directory, "store")
      await mkdir(join(store, "state", "n1"), { recursive: true })
      await writeFile(join(store, "state", "n1", "import.json"), content)
      const env = { NOONIEN_DIR: store, NOONIEN_NODE_ID: "n1", MEMORY_FILE_PATH: source }
      const result = await autoImportFromMemoryFile(env)
      expect(result.imported).toBe(true)
      const marker = JSON.parse(
        await readFile(join(store, "state", "n1", "import.json"), "utf8"),
      ) as { sha256?: string }
      expect(typeof marker.sha256).toBe("string")
    }
  })

  it("auto-imports memoryFilePath on first HTTP server start", async () => {
    const directory = await tempDirectory()
    const source = join(directory, "memory.jsonl")
    await writeFile(source, OFFICIAL)
    const store = join(directory, "store")
    const handle = await startHttpServer({
      env: {
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_DIR: store,
        NOONIEN_NODE_ID: "http-import-node",
        MEMORY_FILE_PATH: source,
      },
      host: "127.0.0.1",
      port: 0,
    })
    try {
      const marker = JSON.parse(
        await readFile(join(store, "state", "http-import-node", "import.json"), "utf8"),
      ) as { sha256?: string }
      expect(typeof marker.sha256).toBe("string")
    } finally {
      await handle.close()
    }
  })

  it("does not auto-import into a scope holding another author's shard", async () => {
    const directory = await tempDirectory()
    const source = join(directory, "memory.jsonl")
    await writeFile(source, OFFICIAL)
    const store = join(directory, "store")
    await mkdir(store, { recursive: true })
    await writeFile(join(store, "other.jsonl"), "")
    const env = { NOONIEN_DIR: store, NOONIEN_NODE_ID: "n1", MEMORY_FILE_PATH: source }
    const result = await autoImportFromMemoryFile(env)
    expect(result.imported).toBe(false)
    expect(result.reason).toMatch(/user-authored/)
  })
})

describe("noonien setup", () => {
  it("falls back to homedir for client config paths when HOME and USERPROFILE are empty", () => {
    const cursor = CLIENTS.find((client) => client.id === "cursor")
    expect(cursor?.configPath({ HOME: "", USERPROFILE: "" })).toBe(
      join(homedir(), ".cursor", "mcp.json"),
    )
  })

  it("--dry-run touches no file and --print emits a snippet", async () => {
    const home = await tempDirectory()
    const env = { HOME: home }
    const path = join(home, ".cursor", "mcp.json")
    await captureStdout(() =>
      runSetup(
        { client: "cursor", dryRun: true, force: false, print: false, transport: "stdio" },
        env,
      ),
    )
    await expect(stat(path)).rejects.toThrow()
    // --print writes the client snippet to stdout and exits.
    const spy = await captureStdout(() =>
      runSetup(
        { client: "cursor", dryRun: false, force: false, print: true, transport: undefined },
        env,
      ),
    )
    expect(JSON.parse(spy)).toEqual(
      CLIENTS.find((client) => client.id === "cursor")?.snippet("noonien"),
    )
  })

  it("writes a valid entry into the detected client, backs the file up and refuses overwrite", async () => {
    const home = await tempDirectory()
    const path = join(home, ".config", "Code", "User", "mcp.json")
    await mkdir(join(home, ".config", "Code", "User"), { recursive: true })
    await writeFile(path, JSON.stringify({ servers: { other: { command: "x" } } }, null, 2))
    const env = { HOME: home }
    await captureStdout(() =>
      runSetup({ dryRun: false, force: false, print: false, transport: "stdio" }, env),
    )
    const written = JSON.parse(await readFile(path, "utf8")) as {
      servers: Record<string, unknown>
    }
    expect(written.servers["other"]).toEqual({ command: "x" })
    const vscode = CLIENTS.find((client) => client.id === "vscode")
    const snippet = vscode?.snippet("noonien") as { servers: Record<string, unknown> }
    expect(written.servers["noonien"]).toEqual(snippet.servers["noonien"])
    expect(JSON.parse(await readFile(`${path}.bak`, "utf8"))).toEqual({
      servers: { other: { command: "x" } },
    })
    await expect(
      runSetup({ dryRun: false, force: false, print: false, transport: "stdio" }, env),
    ).rejects.toThrow(/--force/)
  })

  it("refuses a non-object client configuration instead of silently writing it unchanged", async () => {
    const home = await tempDirectory()
    const path = join(home, ".cursor", "mcp.json")
    await mkdir(join(home, ".cursor"), { recursive: true })
    await writeFile(path, "[]\n")
    const env = { HOME: home }
    await expect(
      runSetup(
        { client: "cursor", dryRun: false, force: false, print: false, transport: "stdio" },
        env,
      ),
    ).rejects.toThrow(/expected a JSON object/)
    expect(await readFile(path, "utf8")).toBe("[]\n")
  })

  it("refuses malformed entry containers instead of replacing them", async () => {
    const home = await tempDirectory()
    const env = { HOME: home }
    for (const [client, relativePath, content, field] of [
      ["cursor", ".cursor/mcp.json", { mcpServers: [] }, "mcpServers"],
      ["opencode", ".config/opencode/opencode.json", { mcp: { servers: "oops" } }, "mcp.servers"],
    ] as const) {
      const path = join(home, relativePath)
      await mkdir(dirname(path), { recursive: true })
      const original = JSON.stringify(content, null, 2)
      await writeFile(path, original)
      await expect(
        runSetup({ client, dryRun: false, force: false, print: false, transport: "stdio" }, env),
      ).rejects.toThrow(new RegExp(`field "${field.replace(".", "\\.")}" must be a JSON object`))
      expect(await readFile(path, "utf8")).toBe(original)
    }
  })
})

async function captureStdout(task: () => Promise<void>): Promise<string> {
  const chunks: string[] = []
  const original = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
    return true
  }) as typeof process.stdout.write
  try {
    await task()
  } finally {
    process.stdout.write = original
  }
  return chunks.join("")
}

describe("docs/clients.md", () => {
  it("carries exactly the snippets of the setup table, one per supported client", async () => {
    const text = await readFile(new URL("../docs/clients.md", import.meta.url), "utf8")
    const snippetsText = text.slice(0, text.indexOf("## After connecting"))
    const blocks = [...snippetsText.matchAll(/```json\n([\s\S]*?)\n```/g)].map(
      (match) => match[1] ?? "",
    )
    expect(blocks).toHaveLength(CLIENTS.length)
    for (const [index, client] of CLIENTS.entries()) {
      expect(JSON.parse(blocks[index] ?? "")).toEqual(JSON.parse(clientSnippet(client)))
    }
    const cursor = CLIENTS.find((client) => client.id === "cursor")
    if (cursor === undefined) {
      throw new Error("expected a Cursor client definition")
    }
    const deeplink = /cursor:\/\/[^)]*?name=([^&]+)&config=([^)\s]+)/.exec(text)
    expect(deeplink).not.toBeNull()
    expect(decodeURIComponent(deeplink?.[1] ?? "")).toBe(SERVER_ENTRY_NAME)
    const deeplinkConfig = JSON.parse(
      Buffer.from(decodeURIComponent(deeplink?.[2] ?? ""), "base64").toString("utf8"),
    ) as unknown
    const cursorEntry = JSON.parse(clientSnippet(cursor)).mcpServers[SERVER_ENTRY_NAME] as unknown
    expect(deeplinkConfig).toEqual(cursorEntry)

    const vscodeCli = /code --add-mcp '([^']+)'/.exec(text)
    expect(vscodeCli).not.toBeNull()
    const vscodeEntry = JSON.parse(vscodeCli?.[1] ?? "{}") as {
      readonly name?: unknown
      readonly [key: string]: unknown
    }
    expect(vscodeEntry.name).toBe(SERVER_ENTRY_NAME)
    const vscode = CLIENTS.find((client) => client.id === "vscode")
    if (vscode === undefined) {
      throw new Error("expected a VS Code client definition")
    }
    const { type: _type, ...vscodeSnippetEntry } = JSON.parse(clientSnippet(vscode)).servers[
      SERVER_ENTRY_NAME
    ] as Record<string, unknown>
    const { name: _name, ...vscodeCommandEntry } = vscodeEntry
    expect(vscodeCommandEntry).toEqual(vscodeSnippetEntry)
  })
})
