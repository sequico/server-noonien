// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { join } from "node:path"
import { homeDirectory } from "./paths.js"

/** The server entry name setup writes into a client configuration. */
export const SERVER_ENTRY_NAME = "noonien"

/** The environment block every stdio snippet carries. */
export function stdioEnv(): Record<string, string> {
  return { ["NOONIEN_DIR"]: "~/.noonien" }
}

/** How one client stores MCP server entries. */
export type ClientShape = "mcpServers" | "servers" | "context_servers" | "opencode"

/** One supported MCP client and its single configuration snippet. */
export interface ClientDefinition {
  readonly id: string
  readonly name: string
  readonly shape: ClientShape
  /** The configuration path for this platform and environment. */
  configPath(env: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string
  /** The stdio snippet object written into the client configuration. */
  snippet(entryName: string): Record<string, unknown>
}

function claudeDesktopPath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    return join(
      homeDirectory(env),
      "Library",
      "Application Support",
      "Claude",
      "claude_desktop_config.json",
    )
  }
  if (platform === "win32") {
    return join(
      env["APPDATA"] ?? join(homeDirectory(env), "AppData", "Roaming"),
      "Claude",
      "claude_desktop_config.json",
    )
  }
  return join(homeDirectory(env), ".config", "Claude", "claude_desktop_config.json")
}

function vscodePath(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    return join(homeDirectory(env), "Library", "Application Support", "Code", "User", "mcp.json")
  }
  if (platform === "win32") {
    return join(
      env["APPDATA"] ?? join(homeDirectory(env), "AppData", "Roaming"),
      "Code",
      "User",
      "mcp.json",
    )
  }
  return join(homeDirectory(env), ".config", "Code", "User", "mcp.json")
}

const SERVER_COMMAND = "npx"
const SERVER_ARGS = ["-y", "server-noonien"] as const

const STDIO_ENTRY = {
  command: SERVER_COMMAND,
  args: [...SERVER_ARGS],
  env: stdioEnv(),
}

/**
 * The one table of supported clients: setup reads it, the docs are checked
 * against it, and the snippets cannot disagree with each other.
 */
export const CLIENTS: readonly ClientDefinition[] = [
  {
    id: "claude-desktop",
    name: "Claude Desktop",
    shape: "mcpServers",
    configPath: claudeDesktopPath,
    snippet: (name) => ({ mcpServers: { [name]: STDIO_ENTRY } }),
  },
  {
    id: "claude-code",
    name: "Claude Code",
    shape: "mcpServers",
    configPath: (env) => join(homeDirectory(env), ".claude.json"),
    snippet: (name) => ({ mcpServers: { [name]: STDIO_ENTRY } }),
  },
  {
    id: "cursor",
    name: "Cursor",
    shape: "mcpServers",
    configPath: (env) => join(homeDirectory(env), ".cursor", "mcp.json"),
    snippet: (name) => ({ mcpServers: { [name]: STDIO_ENTRY } }),
  },
  {
    id: "vscode",
    name: "VS Code",
    shape: "servers",
    configPath: vscodePath,
    snippet: (name) => ({
      servers: { [name]: { type: "stdio", ...STDIO_ENTRY } },
    }),
  },
  {
    id: "zed",
    name: "Zed",
    shape: "context_servers",
    configPath: (env) => join(homeDirectory(env), ".config", "zed", "settings.json"),
    snippet: (name) => ({
      ["context_servers"]: {
        [name]: {
          command: {
            path: SERVER_COMMAND,
            args: [...SERVER_ARGS],
            env: stdioEnv(),
          },
        },
      },
    }),
  },
  {
    id: "windsurf",
    name: "Windsurf",
    shape: "mcpServers",
    configPath: (env) => join(homeDirectory(env), ".codeium", "windsurf", "mcp_config.json"),
    snippet: (name) => ({ mcpServers: { [name]: STDIO_ENTRY } }),
  },
  {
    id: "opencode",
    name: "OpenCode",
    shape: "opencode",
    configPath: (env) => join(homeDirectory(env), ".config", "opencode", "opencode.json"),
    snippet: (name) => ({
      $schema: "https://opencode.ai/config.json",
      mcp: {
        servers: {
          [name]: {
            type: "local",
            command: [SERVER_COMMAND, ...SERVER_ARGS],
            environment: stdioEnv(),
          },
        },
      },
    }),
  },
]

/** The client definition for an id, or undefined when unknown. */
export function clientById(id: string): ClientDefinition | undefined {
  return CLIENTS.find((client) => client.id === id)
}

/** The JSON snippet of one client, as written into docs and `--print`. */
export function clientSnippet(client: ClientDefinition, entryName = SERVER_ENTRY_NAME): string {
  return `${JSON.stringify(client.snippet(entryName), null, 2)}\n`
}

/** The generic snippet printed when no client can be detected. */
export function genericSnippet(entryName = SERVER_ENTRY_NAME): string {
  return `${JSON.stringify({ mcpServers: { [entryName]: STDIO_ENTRY } }, null, 2)}\n`
}

/** Return the server entry the client shape nests under `entryName`. */
export function entryContainer(
  config: Record<string, unknown>,
  shape: ClientShape,
): Record<string, unknown> | undefined {
  if (shape === "mcpServers" || shape === "servers" || shape === "context_servers") {
    return config[shape] as Record<string, unknown> | undefined
  }
  const mcp = config["mcp"] as Record<string, unknown> | undefined
  return mcp?.["servers"] as Record<string, unknown> | undefined
}

/** The path inside a parsed config to the entry map, creating nothing yet. */
export function entryPath(shape: ClientShape, entryName = SERVER_ENTRY_NAME): string[] {
  return shape === "opencode" ? ["mcp", "servers", entryName] : [shape, entryName]
}

/** The entry map, creating intermediate objects when `create` is true. */
export function ensureEntryContainer(
  config: Record<string, unknown>,
  shape: ClientShape,
): Record<string, unknown> {
  if (shape === "opencode") {
    const mcp = ensureObject(config, "mcp", "mcp")
    return ensureObject(mcp, "servers", "mcp.servers")
  }
  return ensureObject(config, shape, shape)
}

function ensureObject(
  parent: Record<string, unknown>,
  key: string,
  path: string,
): Record<string, unknown> {
  const current = parent[key]
  if (current === undefined) {
    const created: Record<string, unknown> = {}
    parent[key] = created
    return created
  }
  if (typeof current !== "object" || current === null || Array.isArray(current)) {
    throw new Error(`client configuration field "${path}" must be a JSON object`)
  }
  return current as Record<string, unknown>
}
