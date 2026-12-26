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

type ServerSetting = "transport" | "profile" | "tools" | "config"

interface ServerArgState {
  transport: "stdio" | "streamable-http"
  configPath: string | undefined
  readonly overrides: NodeJS.ProcessEnv
}

interface ParsedOption {
  readonly kind: ServerSetting
  readonly inline: string | undefined
}

const SERVER_OPTIONS: readonly (readonly [flag: string, kind: ServerSetting])[] = [
  ["--transport", "transport"],
  ["--profile", "profile"],
  ["--tools", "tools"],
  ["--config", "config"],
]

function parseTransport(value: string): "stdio" | "streamable-http" {
  if (value !== "stdio" && value !== "streamable-http") {
    throw new Error(`unknown transport ${JSON.stringify(value)}; expected stdio or streamable-http`)
  }
  return value
}

function isHelpArg(arg: string): boolean {
  return arg === "help" || arg === "--help" || arg === "-h"
}

function isVersionArg(arg: string): boolean {
  return arg === "version" || arg === "--version" || arg === "-v"
}

function parseServerOption(arg: string): ParsedOption | undefined {
  for (const [flag, kind] of SERVER_OPTIONS) {
    if (arg === flag) {
      return { kind, inline: undefined }
    }
    const prefix = `${flag}=`
    if (arg.startsWith(prefix)) {
      return { kind, inline: arg.slice(prefix.length) }
    }
  }
  return undefined
}

function readOptionValue(
  arg: string,
  inline: string | undefined,
  argv: readonly string[],
  nextIndex: number,
): { readonly value: string; readonly nextIndex: number } {
  if (inline !== undefined) {
    return { value: inline, nextIndex }
  }
  const value = argv[nextIndex]
  if (value === undefined) {
    throw new Error(`${arg} needs a value`)
  }
  return { value, nextIndex: nextIndex + 1 }
}

function applyServerOption(state: ServerArgState, kind: ServerSetting, value: string): void {
  switch (kind) {
    case "transport":
      state.transport = parseTransport(value)
      break
    case "config":
      state.configPath = value
      break
    case "profile":
      state.overrides["NOONIEN_PROFILE"] = value
      break
    case "tools":
      state.overrides["NOONIEN_TOOLS"] = value
      break
  }
}

/** Parse `server-noonien` arguments without starting the server. */
export function parseServerArgs(argv: readonly string[], env: NodeJS.ProcessEnv): ServerInvocation {
  const state: ServerArgState = { transport: "stdio", configPath: undefined, overrides: {} }
  let index = 0
  while (index < argv.length) {
    const arg = argv[index] ?? ""
    if (arg === "serve") {
      index += 1
      continue
    }
    if (isHelpArg(arg)) {
      return { kind: "help" }
    }
    if (isVersionArg(arg)) {
      return { kind: "version" }
    }
    const option = parseServerOption(arg)
    if (option === undefined) {
      throw new Error(
        `unknown argument ${JSON.stringify(arg)}; the maintenance CLI is \`noonien\` (try \`noonien help\`)`,
      )
    }
    const resolved = readOptionValue(arg, option.inline, argv, index + 1)
    applyServerOption(state, option.kind, resolved.value)
    index = resolved.nextIndex
  }
  const baseEnv =
    state.configPath === undefined ? env : { ...env, ["NOONIEN_CONFIG_FILE"]: state.configPath }
  return {
    kind: "serve",
    transport: state.transport,
    env: markCliOverrides({ ...baseEnv, ...state.overrides }, Object.keys(state.overrides)),
  }
}

export type DaemonInvocation = "start" | "help" | "version"

/** Parse `nooniend` arguments; the daemon otherwise takes no arguments. */
export function parseDaemonArgs(argv: readonly string[]): DaemonInvocation {
  const arg = argv[0]
  if (arg === undefined) {
    return "start"
  }
  let invocation: DaemonInvocation | undefined
  if (arg === "help" || arg === "--help" || arg === "-h") {
    invocation = "help"
  } else if (arg === "version" || arg === "--version" || arg === "-v") {
    invocation = "version"
  }
  if (invocation !== undefined) {
    const extra = argv[1]
    if (extra !== undefined) {
      throw new Error(
        `unexpected extra argument ${JSON.stringify(extra)}; nooniend takes no arguments or a single help or version argument`,
      )
    }
    return invocation
  }
  throw new Error(
    `unknown argument ${JSON.stringify(arg)}; nooniend reads configuration from the v2 JSON settings file (try \`nooniend --help\`)`,
  )
}
