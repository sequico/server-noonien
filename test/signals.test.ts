// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { EventEmitter } from "node:events"
import { describe, expect, it, vi } from "vitest"
import { runHttpServer } from "../src/http.js"
import { installShutdownSignals, type ShutdownSignalTarget } from "../src/signals.js"

function signalTarget(): { emitter: EventEmitter; target: ShutdownSignalTarget } {
  const emitter = new EventEmitter()
  return {
    emitter,
    target: {
      once: (signal, listener) => emitter.once(signal, listener),
      off: (signal, listener) => emitter.off(signal, listener),
    },
  }
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

describe("shutdown signals", () => {
  it("closes once for SIGINT or SIGTERM, removes listeners and exits 0", async () => {
    const { emitter, target } = signalTarget()
    let release: (() => void) | undefined
    const close = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          release = resolve
        }),
    )
    const exit = vi.fn()
    const onError = vi.fn()
    installShutdownSignals({ close, onError, target, exit })
    expect(emitter.listenerCount("SIGINT")).toBe(1)
    expect(emitter.listenerCount("SIGTERM")).toBe(1)
    emitter.emit("SIGTERM")
    emitter.emit("SIGINT")
    expect(close).toHaveBeenCalledTimes(1)
    expect(emitter.listenerCount("SIGINT")).toBe(0)
    expect(emitter.listenerCount("SIGTERM")).toBe(0)
    release?.()
    await flush()
    expect(exit).toHaveBeenCalledWith(0)
    expect(onError).not.toHaveBeenCalled()
  })

  it("reports a close failure and exits 1", async () => {
    const { emitter, target } = signalTarget()
    const failure = new Error("close failed")
    const onError = vi.fn()
    const exit = vi.fn()
    installShutdownSignals({
      close: () => Promise.reject(failure),
      onError,
      target,
      exit,
    })
    emitter.emit("SIGINT")
    await flush()
    expect(onError).toHaveBeenCalledWith(failure)
    expect(exit).toHaveBeenCalledWith(1)
  })

  it("removes pending handlers when cleanup is called", () => {
    const { emitter, target } = signalTarget()
    const close = vi.fn(() => Promise.resolve())
    const remove = installShutdownSignals({ close, target, exit: vi.fn() })
    remove()
    expect(emitter.listenerCount("SIGINT")).toBe(0)
    expect(emitter.listenerCount("SIGTERM")).toBe(0)
    emitter.emit("SIGTERM")
    expect(close).not.toHaveBeenCalled()
  })

  it("runHttpServer installs shutdown handlers and removes them on close", async () => {
    const beforeInt = process.listenerCount("SIGINT")
    const beforeTerm = process.listenerCount("SIGTERM")
    const handle = await runHttpServer({
      NOONIEN_CONFIG_FILE: "",
      NOONIEN_BACKEND: "memory",
      NOONIEN_NODE_ID: "signal-test-node",
      NOONIEN_HTTP_PORT: "0",
    })
    try {
      expect(process.listenerCount("SIGINT")).toBe(beforeInt + 1)
      expect(process.listenerCount("SIGTERM")).toBe(beforeTerm + 1)
    } finally {
      await handle.close()
    }
    expect(process.listenerCount("SIGINT")).toBe(beforeInt)
    expect(process.listenerCount("SIGTERM")).toBe(beforeTerm)
  })
})
