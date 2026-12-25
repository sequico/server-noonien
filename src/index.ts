#!/usr/bin/env node
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { parseServerArgs } from "./args.js"
import { fatal, MCP_PREFIX, setPrefix } from "./diagnostics.js"
import { SERVER_HELP } from "./help.js"
import { runHttpServer } from "./http.js"
import { PACKAGE } from "./package.js"
import { runStdioServer } from "./serve.js"
import { migrateLegacySettings } from "./settings.js"

setPrefix(MCP_PREFIX)

try {
  const invocation = parseServerArgs(process.argv.slice(2), process.env)
  if (invocation.kind === "help") {
    process.stdout.write(SERVER_HELP)
  } else if (invocation.kind === "version") {
    process.stdout.write(`${PACKAGE.name} ${PACKAGE.version}\n`)
  } else {
    migrateLegacySettings(invocation.env, { allowDefaultPath: true })
    if (invocation.transport === "streamable-http") {
      void runHttpServer(invocation.env).catch((error: unknown) => fatal(error))
    } else {
      void runStdioServer(invocation.env).catch((error: unknown) => fatal(error))
    }
  }
} catch (error) {
  fatal(error)
}
