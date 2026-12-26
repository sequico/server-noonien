// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// biome-ignore-all lint/style/useNamingConvention: MCP tool and action names use snake_case

/** The multi-action extension tools and the actions each one accepts (F2 v2 surface). */
export const EXTENSION_GROUP_ACTIONS = {
  noonien_find: ["find_nodes", "expand_nodes", "read_conflicts", "read_history", "read_changes"],
  noonien_edit: [
    "update_entities",
    "update_observations",
    "update_relations",
    "set_observations",
    "merge_entities",
    "attach_blob",
  ],
  noonien_decide: ["resolve_conflict"],
} as const

export type ExtensionGroupName = keyof typeof EXTENSION_GROUP_ACTIONS

export interface DeprecatedAliasTarget {
  readonly tool: ExtensionGroupName
  readonly action: string
}

/**
 * The flat pre-grouping extension tool names (surviving 1.x names plus the 2.0
 * attach_blob name), kept callable (never listed) as deprecated aliases of the
 * multi-action tools. A client calling one of these still works unchanged.
 */
export const DEPRECATED_EXTENSION_ALIASES: Readonly<Record<string, DeprecatedAliasTarget>> =
  Object.fromEntries(
    Object.entries(EXTENSION_GROUP_ACTIONS).flatMap(([tool, actions]) =>
      actions.map((action) => [action, { tool: tool as ExtensionGroupName, action }]),
    ),
  )

/** Resolve a deprecated extension tool name, or undefined when it is not an alias. */
export function deprecatedAliasTarget(name: string): DeprecatedAliasTarget | undefined {
  return Object.hasOwn(DEPRECATED_EXTENSION_ALIASES, name)
    ? DEPRECATED_EXTENSION_ALIASES[name]
    : undefined
}

/** Map a deprecated flat pre-grouping extension name to its canonical multi-action tool name. */
export function canonicalToolName(name: string): string {
  return deprecatedAliasTarget(name)?.tool ?? name
}

/** True for the grouped extension write tools and their deprecated flat pre-grouping aliases. */
export function isExtensionWriteTool(name: string): boolean {
  const canonical = canonicalToolName(name)
  return canonical === "noonien_edit" || canonical === "noonien_decide"
}
