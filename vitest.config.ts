// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    setupFiles: ["./test/setup-env.ts"],
    // The suite exercises real files, TCP/TLS sockets and multi-process meshes; a busy CI
    // runner can delay one integration test past the 5 s default even when nothing hangs.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    isolate: false,
    clearMocks: true,
    mockReset: true,
    restoreMocks: true,
  },
})
