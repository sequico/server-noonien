// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import { parseDaemonArgs, parseServerArgs } from "../src/args.js"
import { runCli } from "../src/cli.js"
import { GUIDE_MARKDOWN } from "../src/guide.js"
import { cliCommandHelp, DAEMON_HELP, SERVER_HELP } from "../src/help.js"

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
    for (const command of [
      "serve",
      "import",
      "setup",
      "restore",
      "forget",
      "verify-backup",
      "export",
      "compact",
      "stats",
      "review",
      "doctor",
      "upgrade",
      "reseal",
      "repair",
      "alias",
      "audit",
      "revert",
      "status",
      "quota",
      "blob",
      "help",
    ]) {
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
    for (const name of [
      "dir",
      "nodeId",
      "scope",
      "backend",
      "keyFile",
      "daemon.listen",
      "daemon.advertise",
      "daemon.peers",
      "daemon.dnsSrv",
      "daemon.tailscale",
      "daemon.discoverInterval",
      "daemon.interval",
      "daemon.push",
      "daemon.fanout",
      "daemon.digestMinShards",
      "daemon.channels",
      "daemon.relay",
      "daemon.suspectAfter",
      "daemon.deadAfter",
      "daemon.deadRetry",
      "daemon.membershipTtl",
      "daemon.gc",
      "daemon.forgetAfter",
      "daemon.revoked",
      "daemon.departed",
      "daemon.hookUrl",
      "daemon.local.listen",
      "daemon.local.status",
      "daemon.local.stateFile",
      "daemon.local.stateDir",
      "daemon.tls.cert",
      "daemon.tls.key",
      "daemon.tls.ca",
      "daemon.tls.requireClient",
      "daemon.tls.minVersion",
      "daemon.tls.ciphers",
      "daemon.scopes",
    ]) {
      expect(DAEMON_HELP, name).toContain(name)
    }
  })

  it("describes the MCP surface in the server help and field guide", () => {
    expect(SERVER_HELP).toContain("--transport streamable-http")
    expect(SERVER_HELP).toContain("memory://guide")
    for (const tool of [
      "create_entities",
      "create_relations",
      "add_observations",
      "delete_entities",
      "delete_observations",
      "delete_relations",
      "read_graph",
      "search_nodes",
      "open_nodes",
      "noonien_find",
      "noonien_edit",
      "noonien_decide",
    ]) {
      expect(SERVER_HELP, tool).toContain(tool)
      expect(GUIDE_MARKDOWN, tool).toContain(tool)
    }
    for (const action of [
      "find_nodes",
      "expand_nodes",
      "read_conflicts",
      "read_history",
      "read_changes",
      "update_entities",
      "update_observations",
      "update_relations",
      "set_observations",
      "merge_entities",
      "attach_blob",
      "resolve_conflict",
    ]) {
      expect(GUIDE_MARKDOWN, action).toContain(action)
    }
    expect(GUIDE_MARKDOWN).toContain("memory://guide")
    expect(GUIDE_MARKDOWN).toContain("~~~json")
  })
})
