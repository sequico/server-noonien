// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { ServerResponse } from "node:http"

/**
 * Wait until a response can accept more data after backpressure, returning false when
 * the connection closes or errors first so a disconnected peer cannot leave a stream
 * awaited on a drain that will never come.
 */
export function waitForDrainOrClose(response: ServerResponse): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false
    function finish(writable: boolean): void {
      if (settled) {
        return
      }
      settled = true
      response.off("drain", onDrain)
      response.off("close", onClose)
      response.off("error", onClose)
      resolve(writable)
    }
    function onDrain(): void {
      finish(true)
    }
    function onClose(): void {
      finish(false)
    }
    if (response.destroyed || response.writableEnded) {
      finish(false)
      return
    }
    response.once("drain", onDrain)
    response.once("close", onClose)
    response.once("error", onClose)
  })
}
