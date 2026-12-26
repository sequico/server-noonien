// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { z } from "zod"

/** A fresh prototype-free record, safe for arbitrary keys like `__proto__`. */
export function nullProtoRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

/** A string-keyed string map, safe for prototype names like `__proto__`. */
export function stringMap(
  entries: Iterable<readonly [string, string]> = [],
): Record<string, string> {
  const result = nullProtoRecord<string>()
  for (const [key, value] of entries) {
    result[key] = value
  }
  return result
}

/** Copy a string map into a fresh prototype-free map. */
export function copyStringMap(source: Readonly<Record<string, string>>): Record<string, string> {
  return stringMap(Object.entries(source))
}

/** Zod schema for a JSON object of string values, preserving prototype-named keys. */
export const StringMapSchema = z.unknown().transform((value, ctx) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    ctx.addIssue({ code: "custom", message: "must be an object of string values" })
    return stringMap()
  }
  const entries: [string, string][] = []
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry !== "string") {
      ctx.addIssue({
        code: "custom",
        message: `value for ${JSON.stringify(key)} must be a string`,
      })
      return stringMap()
    }
    entries.push([key, entry])
  }
  return stringMap(entries)
})
