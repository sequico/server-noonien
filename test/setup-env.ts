// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { isSettingEnvName } from "../src/settings.js"

// Keep every test's default home, config and runtime paths inside an empty
// temporary directory so no test can read or write the developer's store.
const home = mkdtempSync(join(tmpdir(), "noonien-test-home-"))
mkdirSync(join(home, ".config"), { recursive: true })
mkdirSync(join(home, "run"), { recursive: true })
for (const key of Object.keys(process.env)) {
  if (key === "NOONIEN_CONFIG_FILE" || isSettingEnvName(key)) {
    delete process.env[key]
  }
}
process.env["HOME"] = home
process.env["USERPROFILE"] = home
process.env["XDG_CONFIG_HOME"] = join(home, ".config")
process.env["XDG_RUNTIME_DIR"] = join(home, "run")
interface TestSetupState {
  readonly homes: string[]
  hookInstalled: boolean
}

const SETUP_STATE = Symbol.for("server-noonien.test-setup-state")
const processWithState = process as unknown as Record<symbol, TestSetupState | undefined>
const setupState = processWithState[SETUP_STATE] ?? { homes: [], hookInstalled: false }
processWithState[SETUP_STATE] = setupState
setupState.homes.push(home)
if (!setupState.hookInstalled) {
  setupState.hookInstalled = true
  process.once("exit", () => {
    for (const directory of setupState.homes) {
      rmSync(directory, { recursive: true, force: true })
    }
  })
}
