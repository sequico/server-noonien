// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { readFileSync, statSync } from "node:fs"
import { nonEmptyTrimmed } from "./env.js"
import { readKeyringSecret } from "./keyring.js"
import { resolvePath } from "./paths.js"
import { effectiveEnv } from "./settings.js"

/** Options of the shared owner-only secret resolver. */
export interface SecretReferenceOptions {
  /** Human label used in error messages (for example `bearer token`). */
  readonly label: string
  /** File-permission policy; `ownerOnly` refuses group/other bits. */
  readonly fileMode?: "ownerOnly" | "any" | undefined
}

/** Read a secret file through the shared resolver, enforcing its permission policy. */
export function readSecretFile(
  pathOrRef: string,
  source: NodeJS.ProcessEnv,
  options: Pick<SecretReferenceOptions, "label" | "fileMode">,
): Buffer {
  const env = effectiveEnv(source)
  const ref = pathOrRef.startsWith("file:") ? pathOrRef.slice("file:".length) : pathOrRef
  const path = resolvePath(ref, env)
  if (options.fileMode !== "any") {
    const mode = statSync(path).mode & 0o777
    if ((mode & 0o077) !== 0) {
      throw new Error(`${options.label} ${path} must be mode 0600 (found ${mode.toString(8)})`)
    }
  }
  return readFileSync(path)
}

/** Resolve one secret reference from the JSON settings, file or keyring. */
export function resolveSecretReference(
  ref: string,
  source: NodeJS.ProcessEnv = process.env,
  options: SecretReferenceOptions = { label: "secret" },
): string {
  const env = effectiveEnv(source)
  if (ref.startsWith("file:")) {
    const bytes = readSecretFile(ref, env, {
      label: options.label,
      ...(options.fileMode === undefined ? {} : { fileMode: options.fileMode }),
    })
    return bytes.toString("utf8").trim()
  }
  if (ref.startsWith("keyring:")) {
    const name = ref.slice("keyring:".length)
    return readKeyringSecret(name, env).trim()
  }
  throw new Error(`${options.label} ${JSON.stringify(ref)} is not a file: or keyring: reference`)
}

/** Resolve an inline settings secret that may be a `file:`/`keyring:` reference. */
export function resolveConfiguredSecret(
  value: string | undefined,
  source: NodeJS.ProcessEnv = process.env,
  label = "secret",
): string | undefined {
  const trimmed = nonEmptyTrimmed(value)
  if (trimmed === undefined) {
    return undefined
  }
  if (!trimmed.startsWith("file:") && !trimmed.startsWith("keyring:")) {
    return trimmed
  }
  return resolveSecretReference(trimmed, source, { label, fileMode: "ownerOnly" })
}
