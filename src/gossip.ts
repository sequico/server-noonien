#!/usr/bin/env node
// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { parseDaemonArgs } from "./args.js"
import { DAEMON_PREFIX, fatal, setPrefix } from "./diagnostics.js"
import { startGossip } from "./gossip/daemon.js"
import { DAEMON_HELP } from "./help.js"
import { PACKAGE } from "./package.js"
import { migrateLegacySettings } from "./settings.js"

setPrefix(DAEMON_PREFIX)

// The replication daemon (`nooniend`): one long-running process per machine. It
// serves this node's shards and membership over HTTP and reconciles with peers;
// it never authors graph operations, writing only own-shard metadata for
// compaction, retention and purge acknowledgements. All configuration is read
// from the structured v2 JSON settings file (legacy v1 environment variables are
// first-start migration inputs only; see `loadGossipConfig`); with no arguments
// it starts the daemon, so it drops straight into a systemd unit. SIGINT/SIGTERM
// stop the server and the timers before exiting.
try {
  const invocation = parseDaemonArgs(process.argv.slice(2))
  if (invocation === "help") {
    process.stdout.write(DAEMON_HELP)
  } else if (invocation === "version") {
    process.stdout.write(`${PACKAGE.name} ${PACKAGE.version}\n`)
  } else {
    migrateLegacySettings(process.env, { allowDefaultPath: true })
    void startGossip()
      .then((handle) => {
        const shutdown = (): void => {
          void handle.close().then(
            () => process.exit(0),
            (error: unknown) => {
              fatal(error)
              process.exit()
            },
          )
        }
        process.once("SIGINT", shutdown)
        process.once("SIGTERM", shutdown)
      })
      .catch((error: unknown) => fatal(error))
  }
} catch (error) {
  fatal(error)
}
