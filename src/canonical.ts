// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createHash } from "node:crypto"

/** Bytewise UTF-16 code-unit ordering, independent of the process locale. */
export function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

/** True when a value is a non-null, non-array object usable as a keyed record. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * The one canonical JSON serializer: object keys are sorted, `undefined` object
 * properties are omitted, and arrays keep their order with `undefined` rendered
 * as `null` (matching `JSON.stringify`). Used for snapshot digests, idempotency
 * request digests and new content-addressing fields; existing v1 content
 * addresses stay opaque values.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => (entry === undefined ? "null" : canonicalJson(entry))).join(",")}]`
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => compareStrings(left, right))
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`
  }
  return JSON.stringify(value)
}

/** SHA-256 hex digest of UTF-8 text or bytes. */
export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex")
}

/** SHA-256 hex digest of the canonical JSON form. */
export function canonicalDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}
