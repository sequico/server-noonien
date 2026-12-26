// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/** Minimal signal target so shutdown can be exercised without process signals. */
export interface ShutdownSignalTarget {
  once(signal: NodeJS.Signals, listener: () => void): unknown
  off(signal: NodeJS.Signals, listener: () => void): unknown
}

export interface ShutdownSignalOptions {
  /** Close the served runtime once; must release locks and stop timers. */
  readonly close: () => Promise<void>
  readonly onError?: (error: unknown) => void
  readonly signals?: readonly NodeJS.Signals[]
  readonly target?: ShutdownSignalTarget
  readonly exit?: (code: number) => void
}

const SHUTDOWN_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM"]

/**
 * Install one-shot SIGINT/SIGTERM handlers that close the runtime before exiting.
 * Repeated signals while the close is in flight are ignored; the returned function
 * removes any listener that has not fired yet (for tests and explicit close).
 */
export function installShutdownSignals(options: ShutdownSignalOptions): () => void {
  const target = options.target ?? process
  const exit = options.exit ?? ((code: number) => process.exit(code))
  const signals = options.signals ?? SHUTDOWN_SIGNALS
  let closing = false
  const listeners = new Map<NodeJS.Signals, () => void>()
  const remove = (): void => {
    for (const [signal, listener] of listeners) {
      target.off(signal, listener)
    }
    listeners.clear()
  }
  const shutdown = (): void => {
    if (closing) {
      return
    }
    closing = true
    remove()
    void options.close().then(
      () => exit(0),
      (error: unknown) => {
        options.onError?.(error)
        exit(1)
      },
    )
  }
  for (const signal of signals) {
    const listener = (): void => shutdown()
    listeners.set(signal, listener)
    target.once(signal, listener)
  }
  return remove
}
