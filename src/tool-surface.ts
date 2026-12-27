// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// biome-ignore-all lint/style/useNamingConvention: MCP tool and action names use snake_case

/** Read actions of the listed find_memory tool. */
export const FIND_MEMORY_ACTIONS = [
  "find_nodes",
  "expand_nodes",
  "read_conflicts",
  "read_history",
  "read_changes",
] as const

/** Structural edit actions of the listed edit_memory tool. */
export const EDIT_MEMORY_ACTIONS = [
  "update_entities",
  "update_relations",
  "set_observations",
  "merge_entities",
  "attach_blob",
  "delete_blob",
] as const

/** The original 2.0 edit actions, kept for deprecated grouped aliases only. */
export const LEGACY_EDIT_ACTIONS = [
  "update_entities",
  "update_observations",
  "update_relations",
  "set_observations",
  "merge_entities",
  "attach_blob",
] as const

/** The multi-action listed extension tools and the actions each one accepts (2.1 surface). */
export const EXTENSION_GROUP_ACTIONS = {
  find_memory: FIND_MEMORY_ACTIONS,
  edit_memory: EDIT_MEMORY_ACTIONS,
} as const

/** Deprecated grouped tool names, registered unlisted with their original action sets. */
export const LEGACY_EXTENSION_GROUP_ACTIONS = {
  noonien_find: FIND_MEMORY_ACTIONS,
  noonien_edit: LEGACY_EDIT_ACTIONS,
  noonien_decide: ["resolve_conflict"],
} as const

export type ExtensionGroupName = keyof typeof EXTENSION_GROUP_ACTIONS
export type LegacyExtensionGroupName = keyof typeof LEGACY_EXTENSION_GROUP_ACTIONS

export interface DeprecatedAliasTarget {
  readonly tool: LegacyExtensionGroupName
  readonly action: string
}

/**
 * The flat pre-grouping extension tool names (surviving 1.x names plus the 2.0
 * attach_blob name), kept callable (never listed) as deprecated aliases of the
 * legacy grouped tools. A client calling one of these still works unchanged.
 */
export const DEPRECATED_EXTENSION_ALIASES: Readonly<Record<string, DeprecatedAliasTarget>> =
  Object.fromEntries(
    Object.entries(LEGACY_EXTENSION_GROUP_ACTIONS).flatMap(([tool, actions]) =>
      actions.map((action) => [action, { tool: tool as LegacyExtensionGroupName, action }]),
    ),
  )

const LEGACY_GROUP_CANONICAL: Readonly<Record<LegacyExtensionGroupName, string>> = {
  noonien_find: "find_memory",
  noonien_edit: "edit_memory",
  noonien_decide: "decide_memory",
}

const ACTION_CANONICAL: ReadonlyMap<string, string> = new Map([
  ...FIND_MEMORY_ACTIONS.map((action) => [action, "find_memory"] as const),
  ...LEGACY_EDIT_ACTIONS.map((action) => [action, "edit_memory"] as const),
  ["resolve_conflict", "decide_memory"] as const,
])

/** Resolve a deprecated extension tool name, or undefined when it is not an alias. */
export function deprecatedAliasTarget(name: string): DeprecatedAliasTarget | undefined {
  return Object.hasOwn(DEPRECATED_EXTENSION_ALIASES, name)
    ? DEPRECATED_EXTENSION_ALIASES[name]
    : undefined
}

/** True for a deprecated grouped extension tool registered unlisted (noonien_* names). */
export function isHiddenLegacyTool(name: string): boolean {
  return Object.hasOwn(LEGACY_EXTENSION_GROUP_ACTIONS, name)
}

/** Map any deprecated extension name to its canonical listed tool name. */
export function canonicalToolName(name: string): string {
  if (isHiddenLegacyTool(name)) {
    return LEGACY_GROUP_CANONICAL[name as LegacyExtensionGroupName]
  }
  const target = deprecatedAliasTarget(name)
  if (target !== undefined) {
    return ACTION_CANONICAL.get(target.action) ?? target.tool
  }
  return name
}

/** True for the extension write tools and their deprecated aliases. */
export function isExtensionWriteTool(name: string): boolean {
  const canonical = canonicalToolName(name)
  return (
    canonical === "edit_memory" || canonical === "decide_memory" || canonical === "import_graph"
  )
}
