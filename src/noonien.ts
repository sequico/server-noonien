#!/usr/bin/env node
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { runCli } from "./cli.js"
import { CLI_PREFIX, fatal, setPrefix } from "./diagnostics.js"
import { migrateLegacySettings } from "./settings.js"

setPrefix(CLI_PREFIX)
migrateLegacySettings(process.env, { allowDefaultPath: true })

// The maintenance CLI (`noonien`) exposes the maintenance, inspection and
// configuration commands listed by `noonien help`; with no command it prints the
// help. The MCP memory server is the separate `server-noonien`, and the
// replication daemon is `nooniend`.
void Promise.resolve()
  .then(() => runCli(process.argv.slice(2)))
  .catch((error: unknown) => fatal(error))
