// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * Environment helpers shared by the base and gossip configuration, so a value is
 * parsed the same way wherever it is read.
 */

/** Prefix of environment overrides for OS keyring secrets (`NOONIEN_KEYRING_<name>`). */
export const KEYRING_ENV_PREFIX = "NOONIEN_KEYRING_"

/** Trim one optional string, treating absent or blank values as undefined. */
export function nonEmptyTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim()
  return trimmed === undefined || trimmed === "" ? undefined : trimmed
}

/** Split a comma-separated environment list, trimming entries and dropping empty ones. */
export function parseCommaList(value: string | undefined): string[] {
  const trimmed = value?.trim()
  if (trimmed === undefined || trimmed === "") {
    return []
  }
  return trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
}

/** Parse a boolean spelling, or undefined when the value is absent, empty or invalid. */
export function parseBooleanToken(value: string | undefined): boolean | undefined {
  const trimmed = value?.trim().toLowerCase()
  if (trimmed === "true" || trimmed === "1" || trimmed === "yes" || trimmed === "on") {
    return true
  }
  if (trimmed === "false" || trimmed === "0" || trimmed === "no" || trimmed === "off") {
    return false
  }
  return undefined
}

/** Parse a boolean flag (`true`/`1`/`yes`/`on`, `false`/`0`/`no`/`off`); `name` labels errors. */
export function parseFlag(value: string | undefined, fallback: boolean, name: string): boolean {
  const trimmed = value?.trim()
  if (trimmed === undefined || trimmed === "") {
    return fallback
  }
  const parsed = parseBooleanToken(trimmed)
  if (parsed === undefined) {
    throw new Error(`Invalid boolean for ${name}: ${value}`)
  }
  return parsed
}

/**
 * Parse an integer at least `min` (`1` by default); `name` labels errors. An
 * absent or empty value yields `fallback`.
 */
export function parseInteger(
  value: string | undefined,
  fallback: number,
  name: string,
  min = 1,
): number {
  const trimmed = value?.trim()
  if (trimmed === undefined || trimmed === "") {
    return fallback
  }
  const parsed = Number(trimmed)
  if (!Number.isInteger(parsed) || parsed < min) {
    throw new Error(
      `Invalid ${min === 0 ? "non-negative" : "positive"} integer for ${name}: ${value}`,
    )
  }
  return parsed
}
