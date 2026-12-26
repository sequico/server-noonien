// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { execFileSync } from "node:child_process"
import { KEYRING_ENV_PREFIX } from "./env.js"
import { effectiveEnv } from "./settings.js"

/**
 * Read a named secret from the OS keyring, with `keyring.<name>` (or the v1
 * `NOONIEN_KEYRING_<name>` migration input) as the environment override (CI,
 * containers and tests without a keyring daemon). On Linux the keyring is read
 * through `secret-tool` (libsecret) with service `noonien` and account `<name>`.
 */
export function readKeyringSecret(name: string, source: NodeJS.ProcessEnv = process.env): string {
  const env = effectiveEnv(source)
  const fromEnv = env[`${KEYRING_ENV_PREFIX}${name}`]
  if (fromEnv !== undefined && fromEnv !== "") {
    return fromEnv
  }
  try {
    const found = execFileSync("secret-tool", ["lookup", "service", "noonien", "account", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim()
    if (found !== "") {
      return found
    }
  } catch {
    // `secret-tool` absent or the entry missing: fall through to the named error.
  }
  throw new Error(
    `keyring entry ${JSON.stringify(name)} is unavailable: set keyring.${name} in the settings file or store it in the OS keyring (secret-tool store --label=noonien service noonien account ${name})`,
  )
}
