// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { readFile } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import { nonEmptyTrimmed } from "./env.js"
import { resolvePath } from "./paths.js"

/** True when a bind host is one of the local loopback names or addresses. */
export function isLoopbackHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase()
  return (
    trimmed === "127.0.0.1" || trimmed === "localhost" || trimmed === "::1" || trimmed === "[::1]"
  )
}

/** Resolve and read TLS certificate, key and optional CA files for HTTP and daemon listeners. */
export async function loadTlsCredentials(
  paths: { readonly cert: string; readonly key: string; readonly ca?: string | undefined },
  env: NodeJS.ProcessEnv,
): Promise<{ readonly cert: Buffer; readonly key: Buffer; readonly ca?: Buffer }> {
  const cert = await readFile(resolvePath(paths.cert, env))
  const key = await readFile(resolvePath(paths.key, env))
  const caPath = nonEmptyTrimmed(paths.ca)
  const ca = caPath === undefined ? undefined : await readFile(resolvePath(caPath, env))
  return { cert, key, ...(ca === undefined ? {} : { ca }) }
}

/** One body-read failure classified for the caller to map to its HTTP error type. */
export class BoundedBodyError extends Error {
  readonly kind: "too-large" | "refused" | "aborted"
  constructor(kind: "too-large" | "refused" | "aborted", message: string) {
    super(message)
    this.name = "BoundedBodyError"
    this.kind = kind
  }
}

export interface BoundedBodyOptions {
  readonly maxBytes: number
  /** Message for an over-limit body; defaults to `request body exceeds <n> bytes`. */
  readonly tooLargeMessage?: string
  /** Refuse one chunk before buffering it (for example rate limits); the error is `kind: "refused"`. */
  readonly charge?: (bytes: number) => string | undefined
  /** Keep the first chunk even over the limit and stop after it, returning `truncated: true`. */
  readonly keepFirstChunk?: boolean
  /** Treat a client abort as a body-read error instead of an ordinary stream close. */
  readonly rejectOnAborted?: boolean
}

export interface BoundedBodyResult {
  readonly bytes: Buffer
  readonly truncated: boolean
}

function chunkLimit(
  keepFirstChunk: boolean,
  bufferedChunks: number,
  nextBytes: number,
  maxBytes: number,
): "keep-first-truncated" | "truncate" | "too-large" | undefined {
  if (keepFirstChunk) {
    if (nextBytes > maxBytes) {
      return bufferedChunks === 0 ? "keep-first-truncated" : "truncate"
    }
    return undefined
  }
  return nextBytes > maxBytes ? "too-large" : undefined
}

type ChunkDecision =
  | { readonly kind: "append"; readonly next: number }
  | { readonly kind: "finish"; readonly buffer?: Buffer }
  | { readonly kind: "too-large" }
  | { readonly kind: "refused"; readonly message: string }

function decideChunk(
  buffer: Buffer,
  chunks: readonly Buffer[],
  total: number,
  options: BoundedBodyOptions,
): ChunkDecision {
  const next = total + buffer.length
  const limit = chunkLimit(options.keepFirstChunk === true, chunks.length, next, options.maxBytes)
  if (limit === "keep-first-truncated") {
    return { kind: "finish", buffer }
  }
  if (limit === "truncate") {
    return { kind: "finish" }
  }
  if (limit === "too-large") {
    return { kind: "too-large" }
  }
  const refusal = options.charge?.(buffer.length)
  if (refusal !== undefined) {
    return { kind: "refused", message: refusal }
  }
  return { kind: "append", next }
}

type TerminalChunkDecision = Extract<
  ChunkDecision,
  { readonly kind: "finish" | "too-large" | "refused" }
>

interface BodyConsumeContext {
  readonly request: IncomingMessage
  readonly options: BoundedBodyOptions
  readonly tooLarge: string
  readonly chunks: Buffer[]
  total: number
  isSettled(): boolean
  finish(result: BoundedBodyResult): void
  fail(error: Error): void
}

function finishTruncatedBody(buffer: Buffer | undefined, context: BodyConsumeContext): void {
  if (buffer !== undefined) {
    context.chunks.push(buffer)
  }
  context.request.destroy()
  context.finish({ bytes: Buffer.concat(context.chunks), truncated: true })
}

function rejectBodyChunk(error: Error, context: BodyConsumeContext): void {
  context.request.pause()
  context.fail(error)
}

function applyTerminalChunkDecision(
  decision: TerminalChunkDecision,
  context: BodyConsumeContext,
): void {
  if (decision.kind === "finish") {
    finishTruncatedBody(decision.buffer, context)
    return
  }
  const error =
    decision.kind === "too-large"
      ? new BoundedBodyError("too-large", context.tooLarge)
      : new BoundedBodyError("refused", decision.message)
  rejectBodyChunk(error, context)
}

function consumeBodyChunk(chunk: Buffer | string, context: BodyConsumeContext): void {
  if (context.isSettled()) {
    return
  }
  const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
  const decision = decideChunk(buffer, context.chunks, context.total, context.options)
  if (decision.kind === "append") {
    context.total = decision.next
    context.chunks.push(buffer)
    return
  }
  applyTerminalChunkDecision(decision, context)
}

/** Collect one bounded HTTP request or response body through one listener lifecycle. */
export function readBoundedBody(
  request: IncomingMessage,
  options: BoundedBodyOptions,
): Promise<BoundedBodyResult> {
  const tooLarge = options.tooLargeMessage ?? `request body exceeds ${options.maxBytes} bytes`
  if (!options.keepFirstChunk) {
    const declared = Number(request.headers["content-length"])
    if (Number.isFinite(declared) && declared > options.maxBytes) {
      return Promise.reject(new BoundedBodyError("too-large", tooLarge))
    }
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let settled = false
    const finish = (result: BoundedBodyResult): void => {
      if (settled) {
        return
      }
      settled = true
      resolve(result)
    }
    const fail = (error: Error): void => {
      if (settled) {
        return
      }
      settled = true
      reject(error)
    }
    const context: BodyConsumeContext = {
      request,
      options,
      tooLarge,
      chunks,
      total: 0,
      isSettled: () => settled,
      finish,
      fail,
    }
    request.on("data", (chunk: Buffer | string) => consumeBodyChunk(chunk, context))
    request.on("end", () => finish({ bytes: Buffer.concat(chunks), truncated: false }))
    request.on("error", (error: Error) => fail(error))
    if (options.rejectOnAborted === true) {
      request.on("aborted", () => fail(new BoundedBodyError("aborted", "request aborted")))
    }
  })
}

/** Write one JSON response with the shared headers used by every HTTP surface. */
export function sendJsonResponse(
  response: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  if (response.headersSent) {
    response.end()
    return
  }
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...headers,
  })
  response.end(JSON.stringify(payload))
}

function hostnameOfHostHeader(host: string): string | undefined {
  try {
    return new URL(`http://${host}`).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

/** True when the request Host names this server rather than an attacker DNS name. */
export function isHostAllowed(
  request: IncomingMessage,
  allowedHostnames: ReadonlySet<string>,
): boolean {
  const host = request.headers.host
  if (typeof host !== "string" || host === "") {
    return false
  }
  const hostname = hostnameOfHostHeader(host)
  if (hostname === undefined) {
    return false
  }
  if (allowedHostnames.has(hostname)) {
    return true
  }
  // A wildcard bind accepts direct IP-literal hosts but never arbitrary DNS names.
  if (
    allowedHostnames.has("*") &&
    (hostname.startsWith("[") || /^\d+\.\d+\.\d+\.\d+$/.test(hostname))
  ) {
    return true
  }
  return false
}

/** One browser-origin check for the Streamable HTTP API. */
export function isOriginAllowed(
  request: IncomingMessage,
  tls: boolean,
  extraOrigins: ReadonlySet<string>,
  behindProxy: boolean,
  allowedHostnames: ReadonlySet<string>,
): boolean {
  const origin = request.headers.origin
  if (typeof origin !== "string" || origin === "") {
    return true
  }
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.origin !== origin) {
    return false
  }
  const host = request.headers.host
  if (typeof host === "string" && host !== "" && isHostAllowed(request, allowedHostnames)) {
    try {
      const scheme = tls || behindProxy ? "https" : "http"
      const own = `${scheme}://${host}`
      if (parsed.origin === new URL(own).origin) {
        return true
      }
    } catch {
      return false
    }
  }
  return extraOrigins.has(parsed.origin)
}
