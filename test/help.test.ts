// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { parseDaemonArgs, parseServerArgs } from "../src/args.js"
import { CLI_COMMAND_NAMES, runCli } from "../src/cli.js"
import { GUIDE_MARKDOWN } from "../src/guide.js"
import { cliCommandHelp, DAEMON_HELP, SERVER_HELP } from "../src/help.js"
import { ALL_TOOLS } from "../src/profile.js"
import { createResourceDispatcher } from "../src/resources.js"
import { INSTRUCTIONS } from "../src/server.js"
import { CONFIG_FIELDS } from "../src/settings.js"
import { TOOL_SCHEMAS } from "../src/tool-schemas.js"
import { EXTENSION_GROUP_ACTIONS } from "../src/tool-surface.js"
import { newGraph } from "./support/rpc.js"

async function capture(args: string[]): Promise<string> {
  const chunks: string[] = []
  const original = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
    return true
  }) as typeof process.stdout.write
  try {
    await runCli(args)
  } finally {
    process.stdout.write = original
  }
  return chunks.join("")
}

describe("self-documenting commands", () => {
  it("serves detailed help with examples for every CLI command", async () => {
    const top = await capture(["help"])
    expect(top).toContain("noonien help <command>")
    expect(top).toContain("server-noonien --transport streamable-http")
    for (const command of [...new Set([...CLI_COMMAND_NAMES, "help"])]) {
      expect(cliCommandHelp(command), command).toBeDefined()
      expect(cliCommandHelp(command), command).toContain("Example")
    }
    expect(cliCommandHelp("blobs")).toBe(cliCommandHelp("blob"))
    expect(cliCommandHelp("nope")).toBeUndefined()
    expect(await capture(["help", "import"])).toContain("Usage: noonien import <file>")
    expect(await capture(["import", "--help"])).toContain("Usage: noonien import <file>")
    expect(await capture(["export", "-h"])).toContain("Usage: noonien export")
    expect(await capture(["--version"])).toMatch(/^server-noonien \d+\.\d+\.\d+/)
    await expect(runCli(["help", "nope"])).rejects.toThrow("Unknown command: nope")
  })

  it("parses server arguments without starting the server for help or version", () => {
    expect(parseServerArgs(["--help"], {})).toEqual({ kind: "help" })
    expect(parseServerArgs(["-h"], {})).toEqual({ kind: "help" })
    expect(parseServerArgs(["serve", "help"], {})).toEqual({ kind: "help" })
    expect(parseServerArgs(["--version"], {})).toEqual({ kind: "version" })
    expect(parseServerArgs([], { NOONIEN_DIR: "/tmp" })).toEqual({
      kind: "serve",
      transport: "stdio",
      env: { NOONIEN_DIR: "/tmp" },
    })
    expect(parseServerArgs(["--transport=streamable-http"], {})).toEqual({
      kind: "serve",
      transport: "streamable-http",
      env: {},
    })
    expect(
      parseServerArgs(["--profile", "read-only", "--tools=read_graph"], { HOME: "/home/x" }),
    ).toEqual({
      kind: "serve",
      transport: "stdio",
      env: { HOME: "/home/x", NOONIEN_PROFILE: "read-only", NOONIEN_TOOLS: "read_graph" },
    })
    expect(parseServerArgs(["--config", "/tmp/noonien.json"], {})).toEqual({
      kind: "serve",
      transport: "stdio",
      env: { NOONIEN_CONFIG_FILE: "/tmp/noonien.json" },
    })
    expect(() => parseServerArgs(["--transport", "carrier-pigeon"], {})).toThrow(
      /unknown transport/,
    )
    expect(() => parseServerArgs(["--bogus"], {})).toThrow(/unknown argument/)
  })

  it("parses daemon arguments and exposes every daemon setting in its help", () => {
    expect(parseDaemonArgs([])).toBe("start")
    expect(parseDaemonArgs(["help"])).toBe("help")
    expect(parseDaemonArgs(["--help"])).toBe("help")
    expect(parseDaemonArgs(["-h"])).toBe("help")
    expect(parseDaemonArgs(["version"])).toBe("version")
    expect(parseDaemonArgs(["--version"])).toBe("version")
    expect(parseDaemonArgs(["-v"])).toBe("version")
    expect(() => parseDaemonArgs(["--bogus"])).toThrow(/unknown argument/)
    expect(() => parseDaemonArgs(["--help", "--bogus"])).toThrow(/unexpected extra argument/)
    expect(() => parseDaemonArgs(["version", "extra"])).toThrow(/unexpected extra argument/)
    const daemonSettings = CONFIG_FIELDS.filter((field) => field.config.startsWith("daemon.")).map(
      (field) => field.config,
    )
    for (const name of ["dir", "nodeId", "scope", "backend", "keyFile", ...daemonSettings]) {
      expect(DAEMON_HELP, name).toContain(name)
    }
  })

  it("describes the MCP surface and resources consistently in the embedded help", () => {
    expect(SERVER_HELP).toContain("--transport streamable-http")
    expect(GUIDE_MARKDOWN).toContain("~~~json")
    expect(GUIDE_MARKDOWN).toContain("## 9. Refusals and troubleshooting")
    expect(GUIDE_MARKDOWN).toContain("refused: 'precondition'")
    const surfaces = {
      SERVER_HELP,
      GUIDE_MARKDOWN,
      INSTRUCTIONS,
    }
    const tools = new Set([
      ...ALL_TOOLS,
      ...Object.keys(TOOL_SCHEMAS),
      ...Object.keys(EXTENSION_GROUP_ACTIONS),
    ])
    for (const tool of tools) {
      for (const [source, text] of Object.entries(surfaces)) {
        expect(text, `${source} is missing tool/action ${tool}`).toContain(tool)
      }
    }
    const resourceTemplates = createResourceDispatcher(newGraph())
      .list()
      .map((route) => route.uriTemplate)
    for (const template of resourceTemplates) {
      for (const [source, text] of Object.entries(surfaces)) {
        expect(text, `${source} is missing resource ${template}`).toContain(template)
      }
    }
  })
})
