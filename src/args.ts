// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/** Command-line parsing for the entries that must not start a server for help/version. */
import { markCliOverrides } from "./settings.js"

export type ServerInvocation =
  | {
      readonly kind: "serve"
      readonly transport: "stdio" | "streamable-http"
      readonly env: NodeJS.ProcessEnv
    }
  | { readonly kind: "help" }
  | { readonly kind: "version" }

/** Parse `server-noonien` arguments without starting the server. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: binary argument parser validates every server option
export function parseServerArgs(argv: readonly string[], env: NodeJS.ProcessEnv): ServerInvocation {
  let transport: "stdio" | "streamable-http" = "stdio"
  let configPath: string | undefined
  const overrides: NodeJS.ProcessEnv = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ""
    if (arg === "serve") {
      continue
    }
    const readValue = (): string => {
      const value = argv[index + 1]
      if (value === undefined) {
        throw new Error(`${arg} needs a value`)
      }
      index += 1
      return value
    }
    if (arg === "help" || arg === "--help" || arg === "-h") {
      return { kind: "help" }
    }
    if (arg === "version" || arg === "--version" || arg === "-v") {
      return { kind: "version" }
    }
    if (arg === "--transport") {
      const value = readValue()
      if (value !== "stdio" && value !== "streamable-http") {
        throw new Error(
          `unknown transport ${JSON.stringify(value)}; expected stdio or streamable-http`,
        )
      }
      transport = value
    } else if (arg.startsWith("--transport=")) {
      const value = arg.slice("--transport=".length)
      if (value !== "stdio" && value !== "streamable-http") {
        throw new Error(
          `unknown transport ${JSON.stringify(value)}; expected stdio or streamable-http`,
        )
      }
      transport = value
    } else if (arg === "--profile") {
      overrides["NOONIEN_PROFILE"] = readValue()
    } else if (arg.startsWith("--profile=")) {
      overrides["NOONIEN_PROFILE"] = arg.slice("--profile=".length)
    } else if (arg === "--tools") {
      overrides["NOONIEN_TOOLS"] = readValue()
    } else if (arg.startsWith("--tools=")) {
      overrides["NOONIEN_TOOLS"] = arg.slice("--tools=".length)
    } else if (arg === "--config") {
      configPath = readValue()
    } else if (arg.startsWith("--config=")) {
      configPath = arg.slice("--config=".length)
    } else {
      throw new Error(
        `unknown argument ${JSON.stringify(arg)}; the maintenance CLI is \`noonien\` (try \`noonien help\`)`,
      )
    }
  }
  const baseEnv = configPath === undefined ? env : { ...env, ["NOONIEN_CONFIG_FILE"]: configPath }
  return {
    kind: "serve",
    transport,
    env: markCliOverrides({ ...baseEnv, ...overrides }, Object.keys(overrides)),
  }
}

export type DaemonInvocation = "start" | "help" | "version"

/** Parse `nooniend` arguments; the daemon otherwise takes no arguments. */
export function parseDaemonArgs(argv: readonly string[]): DaemonInvocation {
  const arg = argv[0]
  if (arg === undefined) {
    return "start"
  }
  if (arg === "help" || arg === "--help" || arg === "-h") {
    return "help"
  }
  if (arg === "version" || arg === "--version" || arg === "-v") {
    return "version"
  }
  throw new Error(
    `unknown argument ${JSON.stringify(arg)}; nooniend reads configuration from the environment and the config file (try \`nooniend --help\`)`,
  )
}
