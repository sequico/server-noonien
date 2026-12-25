// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { Transport } from "@modelcontextprotocol/server"
import { isJSONRPCNotification, isJSONRPCRequest } from "@modelcontextprotocol/server"
import { describe } from "./errors.js"

/** A JSON-RPC response or notification shape moved by the stdio wire. */
type WireMessage = Record<string, unknown>

/**
 * The serving-layer subscription registry. It owns the concrete URIs of every
 * legacy `resources/subscribe` and every modern `subscriptions/listen` stream,
 * validates each URI before it is acknowledged, and exposes the active URIs to
 * the notifier. The SDK's modern listen router remains the delivery mechanism;
 * this registry decides which concrete URIs may be notified.
 */
export class SubscriptionRegistry {
  private readonly legacyByOwner = new Map<string, Set<string>>()
  private readonly modernStreams = new Map<string, readonly string[]>()
  private validator: ((uri: string) => void) | undefined

  /** Install the dispatcher-backed validation (throws a named error). */
  setValidator(validator: (uri: string) => void): void {
    this.validator = validator
  }

  /** Validate one URI with the dispatcher-backed validator. */
  validate(uri: string): void {
    if (typeof uri !== "string" || uri.trim() === "") {
      throw new Error("subscription URI must be a non-empty string")
    }
    if (this.validator !== undefined) {
      this.validator(uri)
      return
    }
    try {
      const parsed = new URL(uri)
      if (parsed.protocol !== "memory:") {
        throw new Error(`unsupported resource URI ${JSON.stringify(uri)}`)
      }
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error))
    }
  }

  /** Add one legacy subscription for the owning connection after validating its URI. */
  subscribeLegacy(uri: string, owner = ""): void {
    this.validate(uri)
    let uris = this.legacyByOwner.get(owner)
    if (uris === undefined) {
      uris = new Set()
      this.legacyByOwner.set(owner, uris)
    }
    uris.add(uri)
  }

  /** Remove one legacy subscription from the owning connection. */
  unsubscribeLegacy(uri: string, owner = ""): void {
    const uris = this.legacyByOwner.get(owner)
    if (uris === undefined) {
      return
    }
    uris.delete(uri)
    if (uris.size === 0) {
      this.legacyByOwner.delete(owner)
    }
  }

  /** True when this legacy connection subscribed to the URI. */
  hasLegacySubscription(owner: string, uri: string): boolean {
    return this.legacyByOwner.get(owner)?.has(uri) === true
  }

  /** Drop every legacy subscription of a closed connection. */
  clearLegacy(owner: string): void {
    this.legacyByOwner.delete(owner)
  }

  /**
   * Register one modern listen stream after validating every URI; if any URI
   * is malformed nothing is added, so a refused stream never becomes active.
   */
  addModernStream(id: string, uris: readonly string[]): void {
    for (const uri of uris) {
      this.validate(uri)
    }
    this.modernStreams.set(id, [...uris])
  }

  /** Remove one modern listen stream (cancelled, completed or connection closed). */
  removeModernStream(id: string): void {
    this.modernStreams.delete(id)
  }

  /** Remove every modern stream, e.g. when a stdio connection closes. */
  clearModern(): void {
    this.modernStreams.clear()
  }

  /** Every active concrete subscription URI, legacy and modern, deduplicated. */
  activeUris(): string[] {
    const uris = new Set(this.legacyUrisList())
    for (const list of this.modernStreams.values()) {
      for (const uri of list) {
        uris.add(uri)
      }
    }
    return [...uris]
  }

  /** Active legacy `resources/subscribe` URIs, optionally only one connection's. */
  legacyUrisList(owner?: string): string[] {
    if (owner !== undefined) {
      return [...(this.legacyByOwner.get(owner) ?? [])]
    }
    const uris = new Set<string>()
    for (const list of this.legacyByOwner.values()) {
      for (const uri of list) {
        uris.add(uri)
      }
    }
    return [...uris]
  }

  /** Concrete URIs of active modern listen streams, deduplicated. */
  modernUris(): string[] {
    const uris = new Set<string>()
    for (const list of this.modernStreams.values()) {
      for (const uri of list) {
        uris.add(uri)
      }
    }
    return [...uris]
  }

  /** Number of active modern streams (tests/diagnostics). */
  get modernStreamCount(): number {
    return this.modernStreams.size
  }
}

/** Extract the validated resourceSubscriptions array from a listen request. */
function listenSubscriptions(message: WireMessage): string[] | undefined {
  const params = message["params"]
  if (typeof params !== "object" || params === null) {
    return undefined
  }
  const notifications = (params as { notifications?: unknown }).notifications
  if (typeof notifications !== "object" || notifications === null) {
    return undefined
  }
  const list = (notifications as { resourceSubscriptions?: unknown }).resourceSubscriptions
  if (!Array.isArray(list) || list.some((entry) => typeof entry !== "string")) {
    return undefined
  }
  return list as string[]
}

function messageId(message: WireMessage): string | undefined {
  const id = message["id"]
  if (typeof id === "string" || typeof id === "number") {
    return String(id)
  }
  return undefined
}

/**
 * Wrap a transport so the serving layer validates `subscriptions/listen`
 * filters before the SDK acknowledges them and tracks each active stream's
 * concrete URIs until it ends.
 */
export function wrapTransportForSubscriptions(
  inner: Transport,
  registry: SubscriptionRegistry,
): Transport {
  let messageHandler: Transport["onmessage"] | undefined
  let closeHandler: Transport["onclose"] | undefined
  let errorHandler: Transport["onerror"] | undefined
  let started = false

  const removeStream = (id: string | undefined): void => {
    if (id !== undefined) {
      registry.removeModernStream(id)
    }
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: inbound bridge routes listen subscriptions, unlisten and errors
  const inbound = (message: unknown): void => {
    if (isJSONRPCRequest(message)) {
      const request = message as unknown as WireMessage
      if (request["method"] === "subscriptions/listen") {
        const id = messageId(request)
        const rawId = request["id"]
        const responseId = typeof rawId === "string" || typeof rawId === "number" ? rawId : id
        const subscriptions = listenSubscriptions(request)
        if (id !== undefined && subscriptions !== undefined) {
          try {
            registry.addModernStream(id, subscriptions)
          } catch (error) {
            void inner
              .send({
                jsonrpc: "2.0",
                id: responseId,
                error: {
                  code: -32602,
                  message: describe(error),
                },
              })
              .catch(() => undefined)
            return
          }
        }
      }
    }
    if (isJSONRPCNotification(message)) {
      const notification = message as unknown as WireMessage
      if (notification["method"] === "notifications/cancelled") {
        const params = notification["params"] as { requestId?: unknown } | undefined
        if (params?.requestId !== undefined) {
          removeStream(String(params.requestId))
        }
      }
    }
    messageHandler?.(message as Parameters<NonNullable<Transport["onmessage"]>>[0])
  }

  const transport: Transport = {
    get onclose() {
      return closeHandler
    },
    set onclose(handler) {
      closeHandler = handler
    },
    get onerror() {
      return errorHandler
    },
    set onerror(handler) {
      errorHandler = handler
    },
    get onmessage() {
      return messageHandler
    },
    set onmessage(handler) {
      messageHandler = handler
    },
    get sessionId() {
      return inner.sessionId
    },
    async start() {
      if (!started) {
        started = true
        inner.onmessage = (message) => inbound(message)
        inner.onclose = () => {
          registry.clearModern()
          closeHandler?.()
        }
        inner.onerror = (error) => {
          errorHandler?.(error)
        }
      }
      await inner.start()
    },
    async send(message, options) {
      const wire = message as unknown as WireMessage
      if ("result" in wire || "error" in wire) {
        removeStream(messageId(wire))
      }
      return inner.send(message, options)
    },
    async close() {
      registry.clearModern()
      return inner.close()
    },
    setProtocolVersion(version: string) {
      inner.setProtocolVersion?.(version)
    },
  }
  return transport
}
