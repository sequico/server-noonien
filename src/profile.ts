// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { parseCommaList } from "./env.js"
import { effectiveEnv } from "./settings.js"
import { canonicalToolName } from "./tool-surface.js"

/** The fixed read/write classification of every registered tool (F17). */
export const TOOL_CLASSIFICATION = {
  ["create_entities"]: "write",
  ["create_relations"]: "write",
  ["add_observations"]: "write",
  ["delete_entities"]: "write",
  ["delete_observations"]: "write",
  ["delete_relations"]: "write",
  ["noonien_find"]: "read",
  ["noonien_edit"]: "write",
  ["noonien_decide"]: "write",
  ["read_graph"]: "read",
  ["search_nodes"]: "read",
  ["open_nodes"]: "read",
} as const

export type ToolName = keyof typeof TOOL_CLASSIFICATION
export type ToolClassification = (typeof TOOL_CLASSIFICATION)[ToolName]
export type ProfileName = "full" | "read-only" | "custom"

/** Every tool name known to this build, in registration order. */
export const ALL_TOOLS: readonly ToolName[] = Object.keys(TOOL_CLASSIFICATION) as ToolName[]

/**
 * The effective tool set: profile intersection scope vocabulary. A profile
 * narrows only; scopes authorize: read tools need `memory:read`, write tools
 * `memory:write`. Default profile is full when either read or write scope is
 * present in any combination, and empty when neither is present.
 */
export function effectiveTools(input: {
  readonly registered: readonly string[]
  readonly profile?: string | undefined
  readonly customTools?: readonly string[] | undefined
  readonly scopes?: readonly string[] | undefined
}): readonly string[] {
  const profile = resolveProfileName(input.profile, input.scopes)
  if (profile === "empty") {
    return []
  }
  let allowed: readonly string[]
  if (profile === "full") {
    allowed = input.registered
  } else if (profile === "read-only") {
    allowed = input.registered.filter((name) => classificationOf(name) === "read")
  } else {
    const custom = (input.customTools ?? []).map((name) => canonicalToolName(name))
    for (const name of custom) {
      if (!Object.hasOwn(TOOL_CLASSIFICATION, name)) {
        throw new Error(
          `unknown tool ${JSON.stringify(name)} in the tool profile; known tools: ${ALL_TOOLS.join(", ")}`,
        )
      }
    }
    allowed = input.registered.filter((name) => custom.includes(name))
  }
  if (input.scopes === undefined) {
    return allowed
  }
  const scopes = new Set(input.scopes)
  return allowed.filter((name) => {
    const kind = classificationOf(name)
    return kind === "read" ? scopes.has("memory:read") : scopes.has("memory:write")
  })
}

function resolveProfileName(
  profile: string | undefined,
  scopes: readonly string[] | undefined,
): ProfileName | "empty" {
  if (profile !== undefined && profile !== "") {
    if (profile !== "full" && profile !== "read-only" && profile !== "custom") {
      throw new Error(
        `unknown profile ${JSON.stringify(profile)}; expected full, read-only or custom`,
      )
    }
    return profile
  }
  if (scopes === undefined) {
    return "full"
  }
  const hasToolScope = scopes.includes("memory:read") || scopes.includes("memory:write")
  return hasToolScope ? "full" : "empty"
}

/** The classification of a registered tool; unknown names are refused loudly. */
export function classificationOf(name: string): ToolClassification {
  const kind = Object.hasOwn(TOOL_CLASSIFICATION, name)
    ? (TOOL_CLASSIFICATION as Record<string, ToolClassification | undefined>)[name]
    : undefined
  if (kind === undefined) {
    throw new Error(`unknown tool ${JSON.stringify(name)} in the tool classification table`)
  }
  return kind
}

/** Parse `NOONIEN_PROFILE` and `NOONIEN_TOOLS` from the environment at startup. */
export function profileFromEnv(source: NodeJS.ProcessEnv): {
  readonly profile: ProfileName | undefined
  readonly customTools: readonly string[] | undefined
} {
  const env = effectiveEnv(source)
  const rawProfile = env["NOONIEN_PROFILE"]?.trim()
  if (rawProfile === undefined || rawProfile === "") {
    return { profile: undefined, customTools: undefined }
  }
  if (rawProfile !== "full" && rawProfile !== "read-only" && rawProfile !== "custom") {
    throw new Error(
      `unknown NOONIEN_PROFILE ${JSON.stringify(rawProfile)}; expected full, read-only or custom`,
    )
  }
  if (rawProfile === "custom") {
    const rawTools = env["NOONIEN_TOOLS"]?.trim()
    if (rawTools === undefined || rawTools === "") {
      throw new Error("NOONIEN_PROFILE=custom requires NOONIEN_TOOLS as a comma-separated list")
    }
    const tools = parseCommaList(rawTools).map((name) => canonicalToolName(name))
    if (tools.length === 0) {
      throw new Error("NOONIEN_PROFILE=custom requires NOONIEN_TOOLS to name at least one tool")
    }
    for (const tool of tools) {
      if (!Object.hasOwn(TOOL_CLASSIFICATION, tool)) {
        throw new Error(`unknown tool ${JSON.stringify(tool)} in NOONIEN_TOOLS`)
      }
    }
    return { profile: rawProfile, customTools: tools }
  }
  return { profile: rawProfile, customTools: undefined }
}

/** Validate `--profile`/`--tools` CLI options against the same table. */
export function validateProfileOptions(
  profile: string | undefined,
  tools: string | undefined,
): {
  readonly profile: ProfileName | undefined
  readonly customTools: readonly string[] | undefined
} {
  return profileFromEnv({
    ["NOONIEN_CONFIG_FILE"]: "",
    ...(profile === undefined ? {} : { ["NOONIEN_PROFILE"]: profile }),
    ...(tools === undefined ? {} : { ["NOONIEN_TOOLS"]: tools }),
  })
}
