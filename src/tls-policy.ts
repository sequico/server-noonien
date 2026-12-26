// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { X509Certificate } from "node:crypto"
import { getCiphers } from "node:tls"
import { nonEmptyTrimmed } from "./env.js"
import { effectiveEnv } from "./settings.js"
import { isSafeNodeId } from "./sync/backend.js"

export type TlsVersion = "TLSv1.2" | "TLSv1.3"

export interface TlsPolicy {
  readonly minVersion: TlsVersion
  readonly ciphers?: string | undefined
}

/** Parse and validate TLS minimum version and cipher list from `<prefix>_MIN_VERSION`/`_CIPHERS`. */
export function tlsPolicyFromEnv(
  source: NodeJS.ProcessEnv = process.env,
  prefix = "NOONIEND_TLS",
  fieldPrefix?: string,
): TlsPolicy {
  const env = effectiveEnv(source)
  const versionField =
    fieldPrefix === undefined ? `${prefix}_MIN_VERSION` : `${fieldPrefix}.minVersion`
  const cipherField = fieldPrefix === undefined ? `${prefix}_CIPHERS` : `${fieldPrefix}.ciphers`
  const rawVersion = nonEmptyTrimmed(env[`${prefix}_MIN_VERSION`])
  const minVersion: TlsVersion = rawVersion === undefined ? "TLSv1.2" : (rawVersion as TlsVersion)
  if (minVersion !== "TLSv1.2" && minVersion !== "TLSv1.3") {
    throw new Error(`${versionField} must be TLSv1.2 or TLSv1.3, got ${JSON.stringify(rawVersion)}`)
  }
  const rawCiphers = nonEmptyTrimmed(env[`${prefix}_CIPHERS`])
  if (rawCiphers === undefined) {
    return { minVersion }
  }
  const available = new Set(getCiphers().map((name) => name.toUpperCase()))
  const ciphers = rawCiphers
    .split(":")
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
  if (ciphers.length === 0) {
    throw new Error(`${cipherField} must name at least one supported cipher`)
  }
  for (const cipher of ciphers) {
    if (!available.has(cipher.toUpperCase())) {
      throw new Error(`${cipherField} contains unsupported cipher ${JSON.stringify(cipher)}`)
    }
  }
  return { minVersion, ciphers: ciphers.join(":") }
}

/** Refuse a certificate whose CN is not a safe node id (it keys mTLS identity/limits). */
export function assertCertificateNodeId(cert: Buffer | string): void {
  const parsed = new X509Certificate(cert)
  const cn = parsed.subject
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.startsWith("CN="))
    ?.slice(3)
  if (cn === undefined || !isSafeNodeId(cn)) {
    throw new Error(`TLS certificate CN ${JSON.stringify(cn ?? null)} is not a safe node id`)
  }
}
