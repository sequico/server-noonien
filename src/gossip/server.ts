// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { IncomingMessage, ServerResponse } from "node:http"
import { createServer as createHttpServer, type Server } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { type AddressInfo, isIP } from "node:net"
import type { TLSSocket } from "node:tls"
import { BlobStore, blobLimitsFromEnv } from "../blobs.js"
import { describe, warn } from "../diagnostics.js"
import { decodeShard, encodeOperation } from "../graph/codec.js"
import { foldOperations } from "../graph/fold.js"
import type { Operation } from "../graph/operations.js"
import {
  collectPurgeState,
  isOperationPurged,
  purgeSignature,
  visibleOperations,
} from "../graph/purge.js"
import { incompleteTransactionGroups, reconcileTransactionTags } from "../graph/transactions.js"
import { BoundedBodyError, readBoundedBody, sendJsonResponse } from "../http-util.js"
import { isOwnShardNode } from "../layout.js"
import type { Metrics } from "../metrics.js"
import { waitForDrainOrClose } from "../response-stream.js"
import { nullProtoRecord } from "../string-map.js"
import { isSafeNodeId, type SyncBackend, shardName } from "../sync/backend.js"
import { addressHost, formatHostPort, isPeerAddress } from "./address.js"
import { retainedPeers } from "./collection.js"
import { computeCoverage } from "./coverage.js"
import { bucketEntries, computeDigest, DIGEST_BUCKETS } from "./digest.js"
import type { PeerKnowledge } from "./knowledge.js"
import { type Membership, peerServesScope } from "./membership.js"
import { MAX_WIRE_BYTES, PROTOCOL_VERSION, V2_CAPABILITIES } from "./protocol.js"
import type { ReplicaStore } from "./replica.js"
import { buildShardSnapshot, type ShardSnapshotArtifact, snapshotHeaders } from "./snapshot.js"

/** One scope's server-side state. */
export interface GossipScopeData {
  readonly replica: ReplicaStore
  readonly watermark?: (() => Record<string, number>) | undefined
  readonly knowledge?: PeerKnowledge | undefined
  /** F32: the scope's object backend for blob serving. */
  readonly backend?: SyncBackend | undefined
}

/** A request refused with a specific HTTP status and named message. */
class HttpError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = "HttpError"
    this.status = status
  }
}

/** What a peer announced in the request headers, if anything. */
interface Announced {
  readonly node: string
  readonly address: string | undefined
  readonly version: number
}

/** Maximum accepted size of a pushed operations body. */
const MAX_BODY_BYTES = MAX_WIRE_BYTES
/**
 * Operations the `/graph` diagnostic route will fold in one request. Past this it
 * refuses instead of truncating: measured on a synthetic log, a read after a write
 * over 50 000 operations costs about 0.4 s and a few hundred megabytes of heap, so one
 * request must not be able to ask for it — the per-shard route serves the same data a
 * page at a time.
 */
const MAX_GRAPH_OPS = 50_000
/** Bytes of NDJSON buffered before one write, so a large delta is not one write per op. */
const WRITE_CHUNK_BYTES = 256 * 1024

/** Raised when a pushed body exceeds {@link MAX_BODY_BYTES}. */
class PayloadTooLargeError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "PayloadTooLargeError"
  }
}

/** Charges streamed request bytes against the caller's budget; returns a refusal once over. */
type RequestBodyCharge = (bytes: number) => string | undefined

/** Server-side TLS material. A client certificate is required when `requireClient`. */
export interface ServerTls {
  readonly key: Buffer
  readonly cert: Buffer
  readonly ca: Buffer | undefined
  readonly requireClient: boolean
  readonly minVersion?: "TLSv1.2" | "TLSv1.3" | undefined
  readonly ciphers?: string | undefined
}

export interface GossipServerOptions {
  readonly host: string
  readonly port: number
  readonly tls: ServerTls | undefined
  /** The default scope's replica (backwards-compatible single-scope option). */
  readonly replica?: ReplicaStore
  readonly membership: Membership
  /** Scopes this daemon serves (default `["default"]`). */
  readonly scopes?: readonly string[]
  /** Advertised capabilities (default `v2` + `scopes` + `digest`). */
  readonly capabilities?: readonly string[]
  /** Per-scope runtime state for a multi-scope daemon. */
  readonly scopeData?: (scope: string) => GossipScopeData | undefined
  /** Called after inbound pushed operations were appended to a scope's replica. */
  readonly onOpsReceived?:
    | ((scope: string, name: string, ops: readonly Operation[]) => void)
    | undefined
  /** Prometheus metrics, served at `/metrics` when present. */
  readonly metrics?: Metrics
  /** F11: refresh time-dependent gauges immediately before a scrape. */
  readonly refreshMetrics?: (() => Promise<void>) | undefined
  /** Per-shard stable high-water marks, served at `/watermark` when present. */
  readonly watermark?: () => Record<string, number>
  /**
   * The durable peer knowledge, written by an inbound **push**: a peer that pushes
   * operations to this node holds them by construction, so what it pushed is recorded as
   * the part of a frontier an exchange would otherwise have to learn. Without it a peer
   * that pushes and then dies looks like one never exchanged with — an element it
   * delivered would read as uncontested, and a pusher outside the membership would gate
   * nothing at all.
   */
  readonly knowledge?: PeerKnowledge
  /** Node ids refused outright — a revoked peer is rejected on every route. */
  readonly revoked?: ReadonlySet<string>
  /** F13: per-peer request-rate budget per second (default 200). */
  readonly maxRequestsPerSecond?: number
  /** F13: concurrent connection cap (default 512). */
  readonly maxConcurrentConnections?: number
  /** F13: per-peer bytes exchanged budget per window (default 64 MiB). */
  readonly maxBytesPerRound?: number
  /** F13: window for the byte budget (default 60 s). */
  readonly byteBudgetWindowMs?: number
  /** F13: graceful drain bound for closing (default 10 s). */
  readonly drainTimeoutMs?: number
  /**
   * Maximum accepted size of a pushed body; defaults to the wire cap. Present as a
   * seam so a test can exercise the refusal without sending eight megabytes.
   */
  readonly maxBodyBytes?: number
  /**
   * Operations the `/graph` route folds in one request; defaults to the ceiling.
   * Present as a seam so a test can exercise the refusal with two operations.
   */
  readonly maxGraphOps?: number
  /**
   * Offered the `host:port` of a caller that is not a peer yet, built from the host the
   * request came from and the port it announces (a hostname announcement is resolved
   * this way), so the daemon can probe it on `/info` and adopt it if it answers. This
   * is how a statically-seeded joiner is discovered by the seeds it reached:
   * membership itself never grows from the headers of a request.
   */
  readonly inboundCandidate?: (address: string) => void
}

export interface GossipServer {
  /** `host:port` the server is reachable at. */
  readonly address: string
  /** Full URL, for logs and diagnostics. */
  readonly url: string
  close(): Promise<void>
}

/** F13: per-peer rate and concurrency limits (keyed by certificate CN or remote IP). */
interface PeerLimitState {
  tokens: number
  updatedAt: number
}
interface PeerByteState {
  bytes: number
  windowStart: number
}
const peerLimitState = new WeakMap<GossipServerOptions, Map<string, PeerLimitState>>()
const peerByteState = new WeakMap<GossipServerOptions, Map<string, PeerByteState>>()
const activeConnections = new WeakMap<GossipServerOptions, number>()
/** Bound on per-peer bookkeeping maps, so many distinct callers cannot grow them without limit. */
const MAX_PEER_STATES = 4096

function boundPeerStateMap<T>(states: Map<string, T>, key: string): void {
  if (!states.has(key) && states.size >= MAX_PEER_STATES) {
    const oldest = states.keys().next().value
    if (oldest !== undefined) {
      states.delete(oldest)
    }
  }
}

function peerLimitKey(request: IncomingMessage): string {
  const cn = peerNode(request)
  if (cn !== undefined && isSafeNodeId(cn)) {
    return `cn:${cn}`
  }
  const remote = request.socket.remoteAddress ?? "unknown"
  return `ip:${remote}`
}

function checkPeerLimits(
  options: GossipServerOptions,
  request: IncomingMessage,
): string | undefined {
  const maxRps = options.maxRequestsPerSecond ?? 200
  const maxConcurrent = options.maxConcurrentConnections ?? 512
  const active = activeConnections.get(options) ?? 0
  if (active > maxConcurrent) {
    return `concurrent connection limit ${maxConcurrent} exceeded`
  }
  let states = peerLimitState.get(options)
  if (states === undefined) {
    states = new Map()
    peerLimitState.set(options, states)
  }
  const key = peerLimitKey(request)
  const now = Date.now()
  boundPeerStateMap(states, key)
  const current = states.get(key) ?? { tokens: maxRps, updatedAt: now }
  const refilled = Math.min(maxRps, current.tokens + ((now - current.updatedAt) / 1000) * maxRps)
  if (refilled < 1) {
    states.set(key, { tokens: refilled, updatedAt: now })
    return `request rate limit ${maxRps}/s exceeded for ${key}`
  }
  states.set(key, { tokens: refilled - 1, updatedAt: now })
  return undefined
}

interface CachedSnapshot {
  readonly generation: number
  readonly maxSeq: number
  readonly opsCount: number
  readonly purgeSignature: string
  readonly artifact: ShardSnapshotArtifact
}

const SNAPSHOT_CACHE_ENTRIES = 8
const SNAPSHOT_CACHE_MAX_BYTES = 64 * 1024 * 1024

interface SnapshotCache {
  readonly map: Map<string, CachedSnapshot>
  bytes: number
}

const snapshotCaches = new WeakMap<GossipServerOptions, SnapshotCache>()

function snapshotCacheFor(options: GossipServerOptions): SnapshotCache {
  let cache = snapshotCaches.get(options)
  if (cache === undefined) {
    cache = { map: new Map(), bytes: 0 }
    snapshotCaches.set(options, cache)
  }
  return cache
}

function rememberSnapshot(cache: SnapshotCache, key: string, entry: CachedSnapshot): void {
  const previous = cache.map.get(key)
  if (previous !== undefined) {
    cache.bytes -= previous.artifact.compressed.byteLength
    cache.map.delete(key)
  }
  if (entry.artifact.compressed.byteLength > SNAPSHOT_CACHE_MAX_BYTES) {
    return
  }
  while (
    cache.map.size >= SNAPSHOT_CACHE_ENTRIES ||
    cache.bytes + entry.artifact.compressed.byteLength > SNAPSHOT_CACHE_MAX_BYTES
  ) {
    const oldest = cache.map.entries().next().value
    if (oldest === undefined) {
      break
    }
    cache.map.delete(oldest[0])
    cache.bytes -= oldest[1].artifact.compressed.byteLength
  }
  cache.map.set(key, entry)
  cache.bytes += entry.artifact.compressed.byteLength
}

interface ByteBudgetSetup {
  readonly charge: (chunk: string | Buffer | Uint8Array) => void
  readonly chargeRequest: RequestBodyCharge | undefined
}

type ByteBudgetResult = ByteBudgetSetup | { readonly refusal: string }

/** Charge this request against its peer's bytes-per-window budget. */
function prepareByteBudget(
  options: GossipServerOptions,
  request: IncomingMessage,
  byteLimit: number,
  byteWindowMs: number,
): ByteBudgetResult {
  let byteStates = peerByteState.get(options)
  if (byteStates === undefined) {
    byteStates = new Map()
    peerByteState.set(options, byteStates)
  }
  const limitKey = peerLimitKey(request)
  const now = Date.now()
  boundPeerStateMap(byteStates, limitKey)
  const current = byteStates.get(limitKey) ?? { bytes: 0, windowStart: now }
  if (now - current.windowStart >= byteWindowMs) {
    current.bytes = 0
    current.windowStart = now
  }
  const declared = Number(request.headers["content-length"] ?? "0")
  const declaredBytes = Number.isFinite(declared) && declared > 0 ? declared : 0
  if (current.bytes + declaredBytes > byteLimit) {
    return { refusal: `bytes-per-round limit ${byteLimit} exceeded for ${limitKey}` }
  }
  current.bytes += declaredBytes
  byteStates.set(limitKey, current)
  const charge = (chunk: string | Buffer | Uint8Array): void => {
    const size = typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk.byteLength
    current.bytes += size
    byteStates?.set(limitKey, current)
  }
  const hasDeclaredLength = typeof request.headers["content-length"] === "string"
  const chargeRequest: RequestBodyCharge | undefined = hasDeclaredLength
    ? undefined
    : (bytes) => {
        if (current.bytes + bytes > byteLimit) {
          return `bytes-per-round limit ${byteLimit} exceeded for ${limitKey}`
        }
        current.bytes += bytes
        byteStates?.set(limitKey, current)
        return undefined
      }
  return { charge, chargeRequest }
}

function instrumentResponse(
  response: ServerResponse,
  charge: (chunk: string | Buffer | Uint8Array) => void,
): void {
  const originalWrite = response.write.bind(response)
  response.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
    charge(chunk)
    return (originalWrite as (...parameters: unknown[]) => boolean)(chunk, ...args)
  }) as typeof response.write
  const originalEnd = response.end.bind(response)
  response.end = ((chunk?: string | Uint8Array, ...args: unknown[]) => {
    if (chunk !== undefined && typeof chunk !== "function") {
      charge(chunk)
    }
    return (originalEnd as (...parameters: unknown[]) => ServerResponse)(chunk, ...args)
  }) as typeof response.end
}

function answerRequestError(
  error: unknown,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  if (error instanceof PayloadTooLargeError) {
    // Send the status and let the connection close after the body is flushed.
    sendJsonResponse(response, 413, { error: error.message }, { connection: "close" })
    request.resume()
    return
  }
  if (error instanceof HttpError) {
    if (error.status === 429) {
      sendJsonResponse(
        response,
        429,
        { error: error.message },
        { "retry-after": "1", connection: "close" },
      )
      request.resume()
    } else {
      sendJsonResponse(response, error.status, { error: error.message })
    }
    return
  }
  // Do not echo an internal error to the peer — it can leak paths and state.
  // Log it here and answer generically.
  warn(`request failed: ${describe(error)}`)
  sendJsonResponse(response, 500, { error: "internal error" })
}

/** Start the HTTP/JSON service that serves this node's shards and membership. */
export function startGossipServer(options: GossipServerOptions): Promise<GossipServer> {
  const startedAt = Date.now()
  let closing = false
  let activeRequests = 0
  const idleWaiters: (() => void)[] = []
  const byteLimit = options.maxBytesPerRound ?? 64 * 1024 * 1024
  const byteWindowMs = options.byteBudgetWindowMs ?? 60_000
  const finishRequest = (): void => {
    activeRequests -= 1
    if (activeRequests === 0) {
      for (const resolve of idleWaiters.splice(0)) {
        resolve()
      }
    }
  }
  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    if (closing) {
      sendJsonResponse(response, 503, { error: "server is draining" }, { connection: "close" })
      return
    }
    const refused = checkPeerLimits(options, request)
    if (refused !== undefined) {
      sendJsonResponse(response, 429, { error: refused }, { "retry-after": "1" })
      return
    }
    const budget = prepareByteBudget(options, request, byteLimit, byteWindowMs)
    if ("refusal" in budget) {
      sendJsonResponse(response, 429, { error: budget.refusal }, { "retry-after": "1" })
      return
    }
    instrumentResponse(response, budget.charge)
    activeRequests += 1
    // A peer that hangs up mid-response is routine: a page it truncated at its own cap, a
    // restart, a network drop. The write error belongs to that connection, not to the
    // process, so it is swallowed here — an unhandled `error` on a response would end the
    // daemon and stop the whole mesh.
    response.on("error", () => undefined)
    request.on("error", () => undefined)
    void handle(options, request, response, startedAt, budget.chargeRequest)
      .catch((error: unknown) => answerRequestError(error, request, response))
      .finally(finishRequest)
  }
  const server: Server =
    options.tls === undefined
      ? createHttpServer(handler)
      : createHttpsServer(
          {
            key: options.tls.key,
            cert: options.tls.cert,
            ca: options.tls.ca,
            requestCert: options.tls.requireClient,
            rejectUnauthorized: options.tls.requireClient,
            minVersion: options.tls.minVersion ?? "TLSv1.2",
            ...(options.tls.ciphers === undefined ? {} : { ciphers: options.tls.ciphers }),
          },
          handler,
        )
  // A stalled request must not hold a connection (and its buffer) open.
  server.requestTimeout = 60_000
  server.headersTimeout = 20_000
  server.on("connection", (socket) => {
    const active = (activeConnections.get(options) ?? 0) + 1
    activeConnections.set(options, active)
    socket.once("close", () => {
      activeConnections.set(options, Math.max(0, (activeConnections.get(options) ?? 1) - 1))
    })
  })
  return listen(server, options.host, options.port, options.tls === undefined ? "http" : "https", {
    begin: () => {
      closing = true
    },
    wait: async (timeoutMs) => {
      if (activeRequests === 0) {
        return
      }
      await Promise.race([
        new Promise<void>((resolve) => idleWaiters.push(resolve)),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs)
          timer.unref()
        }),
      ])
    },
    timeoutMs: options.drainTimeoutMs ?? 10_000,
  })
}

async function handle(
  options: GossipServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  startedAt: number,
  chargeRequest?: RequestBodyCharge,
): Promise<void> {
  const method = request.method ?? "GET"
  const url = new URL(request.url ?? "/", "http://localhost")
  const client = peerNode(request)
  if (options.tls?.requireClient === true && (client === undefined || !isSafeNodeId(client))) {
    sendJsonResponse(response, 403, { error: "client certificate CN is not a safe node id" })
    return
  }
  if (client !== undefined && options.revoked?.has(client) === true) {
    sendJsonResponse(response, 403, { error: "client certificate is revoked" })
    return
  }
  reviveCaller(options, request, client)
  if (
    (method === "GET" || method === "HEAD") &&
    (await handleGet(options, request, url, response, startedAt))
  ) {
    return
  }
  if (!(await handleOps(options, request, response, method, url, chargeRequest))) {
    sendJsonResponse(response, 404, { error: "not found" })
  }
}

/** The scopes this daemon serves. */
function servedScopes(options: GossipServerOptions): readonly string[] {
  return options.scopes ?? ["default"]
}

/** Runtime state for one scope, falling back to the legacy single-scope options. */
export function scopeDataFor(
  options: GossipServerOptions,
  scope: string,
): GossipScopeData | undefined {
  const fromMap = options.scopeData?.(scope)
  if (fromMap !== undefined) {
    return fromMap
  }
  if (scope === "default" && options.replica !== undefined) {
    return {
      replica: options.replica,
      watermark: options.watermark,
      knowledge: options.knowledge,
    }
  }
  return undefined
}

/** Parse the scope names granted by the client certificate's URI SAN entries. */
export function grantedCertificateScopes(request: IncomingMessage): Set<string> {
  const socket = request.socket as Partial<TLSSocket>
  if (typeof socket.getPeerCertificate !== "function") {
    return new Set(["default"])
  }
  let cert: ReturnType<typeof socket.getPeerCertificate>
  try {
    cert = socket.getPeerCertificate()
  } catch {
    return new Set(["default"])
  }
  const altNames = typeof cert?.subjectaltname === "string" ? cert.subjectaltname : ""
  const granted = new Set<string>()
  for (const match of altNames.matchAll(/URI:([^,]+)/g)) {
    const value = (match[1] ?? "").trim()
    const urn = /^urn:noonien:scope:([A-Za-z0-9_][A-Za-z0-9._-]{0,127})$/.exec(value)
    const url = /^noonien:\/\/scope\/([A-Za-z0-9_][A-Za-z0-9._-]{0,127})$/.exec(value)
    const name = urn?.[1] ?? url?.[1]
    if (name !== undefined && isSafeNodeId(name)) {
      granted.add(name)
    }
  }
  if (granted.size > 0) {
    return granted
  }
  return new Set(["default"])
}

/**
 * Resolve the requested scope for a route: malformed `400`, ungranted or
 * unserved `403`, each naming the scope in the error body. An absent parameter
 * means `default`, which is validated like an explicit scope on every route
 * except `/info`.
 */
function resolveScope(options: GossipServerOptions, request: IncomingMessage, url: URL): string {
  const raw = url.searchParams.get("scope")
  if (raw === null) {
    if (!servedScopes(options).includes("default")) {
      throw new HttpError(403, `scope default is not served by this node`)
    }
    const granted = grantedCertificateScopes(request)
    if (!granted.has("default")) {
      throw new HttpError(403, `scope default is not granted by the client certificate`)
    }
    return "default"
  }
  if (!isSafeNodeId(raw)) {
    throw new HttpError(400, `invalid scope ${JSON.stringify(raw)}: ${raw}`)
  }
  if (!servedScopes(options).includes(raw)) {
    throw new HttpError(403, `scope ${raw} is not served by this node`)
  }
  if (!grantedCertificateScopes(request).has(raw)) {
    throw new HttpError(403, `scope ${raw} is not granted by the client certificate`)
  }
  return raw
}

function requireScopeData(options: GossipServerOptions, scope: string): GossipScopeData {
  const data = scopeDataFor(options, scope)
  if (data === undefined) {
    throw new HttpError(403, `scope ${scope} is not available on this node`)
  }
  return data
}

/**
 * A peer that reaches us **with a certificate** is alive: mark it so, reviving it from the
 * dead backoff without waiting out its retry.
 *
 * Only a **certificate** revives anyone. A header is a claim, and reviving on a
 * claim would let any host that can open a socket keep a member alive forever: its
 * failure count never reaches the dead threshold, so a peer that no longer exists
 * stays *reachable* while no round can ever cover it — and that holds tombstone
 * collection open mesh-wide. A peer that really is back is revived by the round that
 * reaches it, which is the only evidence that counts.
 *
 * A caller that is **not** a peer yet is never adopted from its headers: nothing it
 * sends becomes membership, and its id is never taken on trust. It is offered as a
 * discovery candidate instead, on the same terms as any other — the daemon probes it and
 * takes the id from its own `/info`, so a statically-seeded joiner is still discovered by
 * the seeds it reached, and a host that does not answer never becomes a member and never
 * blocks collection. The candidate is built from the **host the request came from** and
 * only the port it announces (or its announced host when that equals the source host),
 * so nothing a stranger sends can point the dialer at another host: an address
 * announced for a different IP is not even probed.
 *
 * With mTLS the certificate names the peer and wins; a mismatch between the
 * certificate and the announced node is ignored, and the announced version is
 * only read when the certificate agrees.
 */
function reviveCaller(
  options: GossipServerOptions,
  request: IncomingMessage,
  client: string | undefined,
): void {
  const announced = announceOf(request)
  const node = client ?? announced?.node
  if (node === undefined) {
    return
  }
  if (client !== undefined) {
    options.membership.touch(client, announced?.node === client ? announced.version : Number.NaN)
  }
  if (
    options.inboundCandidate !== undefined &&
    !options.membership.has(node) &&
    announced?.address !== undefined &&
    isPeerAddress(announced.address)
  ) {
    const host = addressHost(announced.address)
    const port = Number(/(\d{1,5})$/.exec(announced.address)?.[1] ?? "")
    const source = sourceHost(request)
    // Keep the host the request came from and only the announced port: a hostname
    // advertise (the default) dials peers by DNS name, so it cannot equal the source
    // IP, while an announced different IP literal is refused rather than probed via
    // the request host.
    if (
      host !== undefined &&
      source !== undefined &&
      Number.isInteger(port) &&
      (host === source || isIP(host) === 0)
    ) {
      options.inboundCandidate(formatHostPort(source, port))
    }
  }
}

type ByteRange = { readonly start: number; readonly end: number } | "unsupported" | "unsatisfiable"

/** Parse one single byte range header against a body length. */
function parseByteRange(header: string, total: number): ByteRange {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (match === null || (match[1] === "" && match[2] === "")) {
    return "unsupported"
  }
  if (total <= 0) {
    return "unsatisfiable"
  }
  if (match[1] === "") {
    const suffix = Number(match[2])
    if (!Number.isInteger(suffix) || suffix <= 0) {
      return "unsatisfiable"
    }
    const start = Math.max(0, total - suffix)
    return { start, end: total - 1 }
  }
  const start = Number(match[1])
  if (!Number.isInteger(start) || start >= total) {
    return "unsatisfiable"
  }
  const requestedEnd = match[2] === "" ? total - 1 : Number(match[2])
  if (!Number.isInteger(requestedEnd) || requestedEnd < start) {
    return "unsatisfiable"
  }
  return { start, end: Math.min(requestedEnd, total - 1) }
}

/** The host a request came from, its IPv4-mapped IPv6 prefix stripped. */
function sourceHost(request: IncomingMessage): string | undefined {
  const remote = request.socket.remoteAddress
  if (remote === undefined) {
    return undefined
  }
  return remote.startsWith("::ffff:") ? remote.slice("::ffff:".length) : remote
}

/**
 * The `x-noonien-node` / `-address` / `-version` a peer announced, if any. A node id that
 * is not path-safe is ignored outright: it would grow membership and the `{node}` metric
 * label without bound.
 */
function announceOf(request: IncomingMessage): Announced | undefined {
  const node = request.headers["x-noonien-node"]
  if (typeof node !== "string" || !isSafeNodeId(node)) {
    return undefined
  }
  const address = request.headers["x-noonien-address"]
  const raw = request.headers["x-noonien-version"]
  return {
    node,
    address: typeof address === "string" && address !== "" ? address : undefined,
    version: typeof raw === "string" ? Number(raw) : Number.NaN,
  }
}

interface GetContext {
  readonly options: GossipServerOptions
  readonly request: IncomingMessage
  readonly url: URL
  readonly response: ServerResponse
  readonly startedAt: number
}

type GetRoute = (context: GetContext) => boolean | Promise<boolean>

/** Serve the read-only metadata routes; `false` when the path is none of them. */
async function handleGet(
  options: GossipServerOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  startedAt: number,
): Promise<boolean> {
  const route = GET_ROUTES.get(url.pathname)
  if (route !== undefined) {
    return route({ options, request, url, response, startedAt })
  }
  const snapshotMatch = /^\/shards\/([^/]+)\/snapshot$/.exec(url.pathname)
  if (snapshotMatch?.[1] !== undefined) {
    return handleSnapshotGet(options, request, url, response, snapshotMatch[1])
  }
  const blobMatch = /^\/blobs\/([0-9a-f]{64})$/.exec(url.pathname)
  if (blobMatch?.[1] !== undefined) {
    return handleBlobGet(options, request, url, response, blobMatch[1])
  }
  return false
}

function getHealth(context: GetContext): boolean {
  const { options, request, url, response } = context
  resolveScope(options, request, url)
  sendJsonResponse(response, 200, { status: "ok" })
  return true
}

function getInfo(context: GetContext): boolean {
  const { options, response } = context
  sendJsonResponse(response, 200, {
    ...options.membership.self(),
    protocol: PROTOCOL_VERSION,
    capabilities: options.capabilities ?? V2_CAPABILITIES,
    scopes: servedScopes(options),
    now: Date.now(),
  })
  return true
}

async function getSync(context: GetContext): Promise<boolean> {
  const { options, request, url, response } = context
  const scope = resolveScope(options, request, url)
  const data = requireScopeData(options, scope)
  sendJsonResponse(response, 200, {
    ...(await buildSyncView(options, scope, data)),
    now: Date.now(),
  })
  return true
}

function getPeers(context: GetContext): boolean {
  const { options, request, url, response } = context
  resolveScope(options, request, url)
  sendJsonResponse(response, 200, {
    peers: options.membership.known().map((entry) => ({
      ...entry,
      health: options.membership.healthOf(entry.node),
    })),
  })
  return true
}

async function getStatus(context: GetContext): Promise<boolean> {
  const { options, request, url, response, startedAt } = context
  resolveScope(options, request, url)
  sendJsonResponse(response, 200, await nodeStatus(options, startedAt))
  return true
}

function getMembership(context: GetContext): boolean {
  const { options, request, url, response } = context
  resolveScope(options, request, url)
  sendJsonResponse(response, 200, { peers: options.membership.known() })
  return true
}

async function getGraph(context: GetContext): Promise<boolean> {
  const { options, request, url, response } = context
  const scope = resolveScope(options, request, url)
  const data = requireScopeData(options, scope)
  const ceiling = options.maxGraphOps ?? MAX_GRAPH_OPS
  const total = (await data.replica.list()).reduce((sum, shard) => sum + shard.count, 0)
  if (total > ceiling) {
    sendJsonResponse(response, 413, {
      error:
        `the local replica holds ${total} operations, above the ${ceiling} this ` +
        "route serves in one request; read the shards instead",
    })
    return true
  }
  const allOps = await data.replica.allOps()
  sendJsonResponse(response, 200, foldOperations(visibleOperations(allOps).visible))
  return true
}

async function getShards(context: GetContext): Promise<boolean> {
  const { options, request, url, response } = context
  const scope = resolveScope(options, request, url)
  const data = requireScopeData(options, scope)
  sendJsonResponse(response, 200, { shards: await data.replica.list() })
  return true
}

async function getShardsDigest(context: GetContext): Promise<boolean> {
  const { options, request, url, response } = context
  const scope = resolveScope(options, request, url)
  const data = requireScopeData(options, scope)
  await serveDigest(data, url, response)
  return true
}

async function getShardsCoverage(context: GetContext): Promise<boolean> {
  const { options, request, url, response } = context
  const scope = resolveScope(options, request, url)
  const data = requireScopeData(options, scope)
  sendJsonResponse(response, 200, { shards: await computeCoverage(data.replica) })
  return true
}

async function getMetrics(context: GetContext): Promise<boolean> {
  const { options, request, url, response } = context
  const { metrics } = options
  if (metrics === undefined) {
    return false
  }
  resolveScope(options, request, url)
  await options.refreshMetrics?.().catch(() => undefined)
  response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" })
  response.end(metrics.render())
  return true
}

function getWatermark(context: GetContext): boolean {
  const { options, request, url, response } = context
  const scope = resolveScope(options, request, url)
  const data = requireScopeData(options, scope)
  if (data.watermark === undefined) {
    return false
  }
  sendJsonResponse(response, 200, data.watermark())
  return true
}

function decodePathNode(raw: string, response: ServerResponse): string | undefined {
  let node: string
  try {
    node = decodeURIComponent(raw)
  } catch {
    sendJsonResponse(response, 400, { error: "malformed node id" })
    return undefined
  }
  if (!isSafeNodeId(node)) {
    sendJsonResponse(response, 400, { error: "unsafe node id" })
    return undefined
  }
  return node
}

function snapshotMatches(
  cached: CachedSnapshot | undefined,
  snapshot: Awaited<ReturnType<ReplicaStore["snapshotOf"]>>,
  signature: string,
): cached is CachedSnapshot {
  return (
    cached !== undefined &&
    cached.generation === snapshot.generation &&
    cached.maxSeq === snapshot.maxSeq &&
    cached.opsCount === snapshot.ops.length &&
    cached.purgeSignature === signature
  )
}

async function buildSnapshotEntry(
  options: GossipServerOptions,
  scope: string,
  node: string,
  snapshot: Awaited<ReturnType<ReplicaStore["snapshotOf"]>>,
  allOps: readonly Operation[],
  signature: string,
): Promise<CachedSnapshot> {
  const cache = snapshotCacheFor(options)
  const cacheKey = `${scope}|${node}`
  const cached = cache.map.get(cacheKey)
  if (snapshotMatches(cached, snapshot, signature)) {
    return cached
  }
  const purge = collectPurgeState(allOps)
  const incompleteKeys = new Set(incompleteTransactionGroups(allOps).map((group) => group.key))
  const ops = reconcileTransactionTags(
    snapshot.ops.filter((op) => !isOperationPurged(op, purge.markers, purge.acks)),
    { preserveIncomplete: incompleteKeys },
  )
  const entry: CachedSnapshot = {
    generation: snapshot.generation,
    maxSeq: snapshot.maxSeq,
    opsCount: snapshot.ops.length,
    purgeSignature: signature,
    artifact: await buildShardSnapshot({
      scope,
      node,
      generation: snapshot.generation,
      maxSeq: snapshot.maxSeq,
      ops,
    }),
  }
  rememberSnapshot(cache, cacheKey, entry)
  return entry
}

function sendByteRange(
  response: ServerResponse,
  range: string,
  bytes: Uint8Array,
  headers: Record<string, string>,
): boolean {
  const parsed = parseByteRange(range, bytes.byteLength)
  if (parsed === "unsupported") {
    sendJsonResponse(response, 416, { error: "unsupported range" })
    return true
  }
  if (parsed === "unsatisfiable") {
    sendJsonResponse(
      response,
      416,
      { error: "range not satisfiable" },
      { "content-range": `bytes */${bytes.byteLength}` },
    )
    return true
  }
  const slice = bytes.subarray(parsed.start, parsed.end + 1)
  response.writeHead(206, {
    ...headers,
    "content-length": String(slice.byteLength),
    "content-range": `bytes ${parsed.start}-${parsed.end}/${bytes.byteLength}`,
  })
  response.end(slice)
  return true
}

function sendSnapshotResponse(
  request: IncomingMessage,
  response: ServerResponse,
  entry: CachedSnapshot,
): boolean {
  const compressed = entry.artifact.compressed
  const headers: Record<string, string> = {
    "content-type": "application/x-ndjson",
    "content-encoding": "gzip",
    "x-noonien-encoding": "gzip",
    ...snapshotHeaders(entry.artifact.manifest),
  }
  const range = request.headers.range
  if (typeof range === "string") {
    return sendByteRange(response, range, compressed, headers)
  }
  response.writeHead(200, {
    ...headers,
    "content-length": String(compressed.byteLength),
  })
  response.end(compressed)
  return true
}

async function handleSnapshotGet(
  options: GossipServerOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  rawNode: string,
): Promise<boolean> {
  const scope = resolveScope(options, request, url)
  const data = requireScopeData(options, scope)
  const node = decodePathNode(rawNode, response)
  if (node === undefined) {
    return true
  }
  const snapshot = await data.replica.snapshotOf(node)
  const allOps = await data.replica.allOps()
  const signature = purgeSignature(allOps)
  const entry = await buildSnapshotEntry(options, scope, node, snapshot, allOps, signature)
  return sendSnapshotResponse(request, response, entry)
}

async function sendBlobHead(
  store: BlobStore,
  hash: string,
  response: ServerResponse,
): Promise<boolean> {
  const meta = await store.stat(hash)
  if (meta === undefined) {
    sendJsonResponse(response, 404, { error: `blob ${hash} not found` })
    return true
  }
  response.writeHead(200, {
    "content-type": meta.mime,
    "content-length": String(meta.size),
    "x-noonien-sha256": meta.hash,
  })
  response.end()
  return true
}

function sendBlobBody(
  request: IncomingMessage,
  response: ServerResponse,
  blob: NonNullable<Awaited<ReturnType<BlobStore["get"]>>>,
): boolean {
  const headers: Record<string, string> = {
    "content-type": blob.mime,
    "x-noonien-sha256": blob.hash,
  }
  const range = request.headers.range
  if (typeof range === "string") {
    return sendByteRange(response, range, blob.bytes, headers)
  }
  response.writeHead(200, {
    ...headers,
    "content-length": String(blob.bytes.byteLength),
  })
  response.end(blob.bytes)
  return true
}

async function handleBlobGet(
  options: GossipServerOptions,
  request: IncomingMessage,
  url: URL,
  response: ServerResponse,
  hash: string,
): Promise<boolean> {
  const scope = resolveScope(options, request, url)
  const data = requireScopeData(options, scope)
  if (data.backend === undefined) {
    sendJsonResponse(response, 404, { error: "blob store unavailable" })
    return true
  }
  const store = new BlobStore(data.backend, blobLimitsFromEnv())
  if (request.method === "HEAD") {
    return sendBlobHead(store, hash, response)
  }
  const blob = await store.get(hash).catch(() => undefined)
  if (blob === undefined) {
    sendJsonResponse(response, 404, { error: `blob ${hash} not found` })
    return true
  }
  return sendBlobBody(request, response, blob)
}

const GET_ROUTES: ReadonlyMap<string, GetRoute> = new Map<string, GetRoute>([
  ["/health", getHealth],
  ["/info", getInfo],
  ["/sync", getSync],
  ["/peers", getPeers],
  ["/status", getStatus],
  ["/membership", getMembership],
  ["/graph", getGraph],
  ["/shards", getShards],
  ["/shards/digest", getShardsDigest],
  ["/shards/coverage", getShardsCoverage],
  ["/metrics", getMetrics],
  ["/watermark", getWatermark],
])

/** F21: the replication view for one scope (also served on the local loopback listener). */
export async function buildSyncView(
  options: GossipServerOptions,
  scope: string,
  data?: GossipScopeData,
): Promise<{
  scope: string
  peers: {
    node: string
    health: string
    lastExchangeAt: string | undefined
    clockSkewMs: number
    shards: Record<string, { ackedSeq: number; localMaxSeq: number; lag: number }>
  }[]
  watermark: Record<string, number>
  blockers: string[]
}> {
  const scopeData = data ?? requireScopeData(options, scope)
  const local = await scopeData.replica.list()
  const localMax = new Map(local.map((summary) => [summary.node, summary.maxSeq]))
  const self = options.membership.self().node
  const peers = options.membership
    .known()
    .filter(
      (entry) => entry.node !== self && peerServesScope(options.membership, entry.node, scope),
    )
    .map((entry) => {
      const frontier = scopeData.knowledge?.frontier(entry.node)
      const shards = nullProtoRecord<{ ackedSeq: number; localMaxSeq: number; lag: number }>()
      for (const [author, localMaxSeq] of localMax) {
        const ackedSeq = frontier?.get(author) ?? -1
        shards[author] = { ackedSeq, localMaxSeq, lag: Math.max(0, localMaxSeq - ackedSeq) }
      }
      for (const [author, ackedSeq] of frontier === undefined ? [] : [...frontier.entries()]) {
        if (!localMax.has(author)) {
          shards[author] = { ackedSeq, localMaxSeq: -1, lag: 0 }
        }
      }
      const last = options.membership.lastSuccessOf(entry.node)
      return {
        node: entry.node,
        health: options.membership.healthOf(entry.node),
        lastExchangeAt: last === undefined ? undefined : new Date(last).toISOString(),
        clockSkewMs: options.membership.clockSkewOf(entry.node),
        shards,
      }
    })
  const blockers = retainedPeers(
    options.membership.retainedNodes(),
    scopeData.knowledge?.nodes() ?? [],
  )
    .filter(
      (node) =>
        node !== self &&
        options.revoked?.has(node) !== true &&
        peerServesScope(options.membership, node, scope),
    )
    .sort()
  return {
    scope,
    peers,
    watermark: scopeData.watermark?.() ?? Object.fromEntries(localMax),
    blockers,
  }
}

/**
 * A one-glance summary for probes and operators: the local identity, how long the
 * process has been up, how many shards are on disk and how the peers stand
 * (remote peers only — the local node is not a peer of itself).
 */
async function nodeStatus(options: GossipServerOptions, startedAt: number): Promise<NodeStatus> {
  const self = options.membership.self()
  const peers = { total: 0, alive: 0, suspect: 0, dead: 0 }
  for (const entry of options.membership.known()) {
    if (entry.node === self.node) {
      continue
    }
    peers.total += 1
    peers[options.membership.healthOf(entry.node)] += 1
  }
  let shards = 0
  for (const scope of new Set(servedScopes(options))) {
    const data = scopeDataFor(options, scope)
    if (data !== undefined) {
      shards += (await data.replica.list()).length
    }
  }
  return {
    node: self.node,
    version: self.version,
    protocol: PROTOCOL_VERSION,
    uptimeSec: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
    shards,
    peers,
  }
}

interface NodeStatus {
  readonly node: string
  readonly version: number
  readonly protocol: number
  readonly uptimeSec: number
  readonly shards: number
  readonly peers: {
    readonly total: number
    readonly alive: number
    readonly suspect: number
    readonly dead: number
  }
}

/**
 * Serve the shard digest: the whole digest when no bucket is asked for, or the
 * summaries of several buckets (`?buckets=1,3,5`) in one call, which is what a
 * peer fetches for the buckets whose hash differed. Fetching them together scans
 * the shard set once instead of once per bucket. The bucket count is fixed, so an
 * out-of-range index is a client error, not an empty answer.
 */
async function serveDigest(
  data: GossipScopeData,
  url: URL,
  response: ServerResponse,
): Promise<void> {
  const buckets = url.searchParams.get("buckets")
  const summaries = await data.replica.list()
  if (buckets === null) {
    sendJsonResponse(response, 200, computeDigest(summaries))
    return
  }
  const indexes = parseBuckets(buckets)
  if (indexes === undefined) {
    sendJsonResponse(response, 400, { error: `invalid digest buckets "${buckets}"` })
    return
  }
  sendJsonResponse(response, 200, { shards: bucketEntries(summaries, indexes) })
}

/** Parse `1,3,5` into in-range bucket indexes, or `undefined` when malformed. */
function parseBuckets(value: string): number[] | undefined {
  const indexes: number[] = []
  for (const part of value.split(",")) {
    const trimmed = part.trim()
    const index = Number(trimmed)
    if (trimmed === "" || !Number.isInteger(index) || index < 0 || index >= DIGEST_BUCKETS) {
      return undefined
    }
    indexes.push(index)
  }
  return indexes
}

function parseAfterCursor(rawAfter: string | null): number | undefined {
  if (rawAfter === null) {
    return -1
  }
  const parsed = Number(rawAfter)
  if (rawAfter.trim() === "" || !Number.isInteger(parsed) || parsed < -1) {
    return undefined
  }
  return parsed
}

async function handleOpsGet(
  scopeData: GossipScopeData,
  name: string,
  url: URL,
  response: ServerResponse,
): Promise<boolean> {
  const rawAfter = url.searchParams.get("after")
  const after = parseAfterCursor(rawAfter)
  if (after === undefined) {
    sendJsonResponse(response, 400, { error: `invalid after cursor "${rawAfter}"` })
    return true
  }
  const allOps = await scopeData.replica.allOps()
  const purge = collectPurgeState(allOps)
  const incompleteKeys = new Set(incompleteTransactionGroups(allOps).map((group) => group.key))
  const shardOps = await scopeData.replica.opsAfter(name, -1)
  const visible = reconcileTransactionTags(
    shardOps.filter((op) => !isOperationPurged(op, purge.markers, purge.acks)),
    { preserveIncomplete: incompleteKeys },
  )
  const ops = visible.filter((op) => op.seq > after)
  await writeOperations(response, ops)
  return true
}

async function readPushedOperations(
  request: IncomingMessage,
  options: GossipServerOptions,
  name: string,
  response: ServerResponse,
  chargeRequest?: RequestBodyCharge,
): Promise<Operation[] | undefined> {
  const body = await readBody(request, options.maxBodyBytes ?? MAX_BODY_BYTES, chargeRequest)
  const decodedShard = decodeShard(body, shardName(name))
  if (decodedShard.corruptedLines.length > 0 || decodedShard.torn) {
    sendJsonResponse(response, 400, {
      error: `pushed operations contain malformed or invalid lines (${decodedShard.corruptedLines.join(", ") || "torn tail"})`,
    })
    return undefined
  }
  const decoded = decodedShard.ops
  const foreign = decoded.find((op) => op.node !== name)
  if (foreign !== undefined) {
    sendJsonResponse(response, 400, {
      error: `operation ${foreign.id} belongs to node "${foreign.node}", not "${name}"`,
    })
    return undefined
  }
  return decoded
}

async function filterPushedOperations(
  replica: ReplicaStore,
  decoded: readonly Operation[],
): Promise<Operation[]> {
  const existingOps = await replica.allOps()
  const allDecoded = [...existingOps, ...decoded]
  const purge = collectPurgeState(allDecoded)
  const kept = decoded.filter((op) => !isOperationPurged(op, purge.markers, purge.acks))
  return kept.length === decoded.length
    ? kept
    : reconcileTransactionTags(kept, {
        preserveIncomplete: new Set(
          incompleteTransactionGroups(allDecoded).map((group) => group.key),
        ),
      })
}

function recordPushKnowledge(
  scopeData: GossipScopeData,
  request: IncomingMessage,
  name: string,
  appended: number,
  maxSeq: number,
): void {
  // The pusher authored what it pushed, so it holds those operations: recording that is
  // what keeps the elements it delivered frozen even if it never exchanges again (see
  // `GossipServerOptions.knowledge`). A one-off shard credits the node that owns it
  // (from the certificate or its announcement), not a peer named after the variant. An
  // empty push to a shard this store does not hold must not create a knowledge record
  // for an invented node.
  if (appended <= 0) {
    return
  }
  scopeData.knowledge?.record(
    pushKnowledgeNode(request, name),
    new Map([[name, maxSeq]]),
    Date.now(),
  )
}

async function handleOpsPost(
  options: GossipServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  scope: string,
  name: string,
  scopeData: GossipScopeData,
  chargeRequest?: RequestBodyCharge,
): Promise<boolean> {
  const refusal = pushRefusal(options, request, name, scopeData.replica.ownNode)
  if (refusal !== undefined) {
    sendJsonResponse(response, 403, { error: refusal })
    return true
  }
  // Refused before the body is buffered: the caller named this node id, so at the
  // ceiling it is the store that has no room, whatever the body turns out to be.
  if (!(await scopeData.replica.accepts(name))) {
    sendJsonResponse(response, 507, {
      error: `this node already holds the maximum number of shards, so "${name}" is refused`,
    })
    return true
  }
  const decoded = await readPushedOperations(request, options, name, response, chargeRequest)
  if (decoded === undefined) {
    return true
  }
  const ops = await filterPushedOperations(scopeData.replica, decoded)
  const appended = await scopeData.replica.receive(name, ops)
  const maxSeq = await scopeData.replica.maxSeq(name)
  recordPushKnowledge(scopeData, request, name, appended, maxSeq)
  sendJsonResponse(response, 200, { appended, maxSeq })
  if (appended > 0) {
    options.onOpsReceived?.(scope, name, ops)
  }
  return true
}

function decodeOpsNode(node: string, response: ServerResponse): string | undefined {
  let name: string
  try {
    name = decodeURIComponent(node)
  } catch {
    sendJsonResponse(response, 400, { error: `malformed node id "${node}"` })
    return undefined
  }
  if (!isSafeNodeId(name)) {
    sendJsonResponse(response, 400, { error: `unsafe node id "${node}"` })
    return undefined
  }
  return name
}

/** Serve or receive the operations of one shard; `false` when the route differs. */
async function handleOps(
  options: GossipServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  url: URL,
  chargeRequest?: RequestBodyCharge,
): Promise<boolean> {
  const rawNode = /^\/shards\/([^/]+)\/ops$/.exec(url.pathname)?.[1]
  if (rawNode === undefined) {
    return false
  }
  const name = decodeOpsNode(rawNode, response)
  if (name === undefined) {
    return true
  }
  const scope = resolveScope(options, request, url)
  const scopeData = requireScopeData(options, scope)
  if (method === "GET") {
    return handleOpsGet(scopeData, name, url, response)
  }
  if (method === "POST") {
    return handleOpsPost(options, request, response, scope, name, scopeData, chargeRequest)
  }
  sendJsonResponse(response, 405, { error: "method not allowed" })
  return true
}

/** The peer whose knowledge a push credits: its owning node, not the shard variant. */
function pushKnowledgeNode(request: IncomingMessage, name: string): string {
  const certificateNode = peerNode(request)
  if (certificateNode !== undefined && isOwnShardNode(certificateNode, name)) {
    return certificateNode
  }
  const announced = announceOf(request)?.node
  if (announced !== undefined && isOwnShardNode(announced, name)) {
    return announced
  }
  return name
}

/**
 * The node id carried by the client certificate's common name, when mTLS is on.
 * The CN of a peer's certificate is its node id, so a peer may only push the
 * shard it authors; reads stay open to any authenticated peer, which is what
 * lets a node relay the shards it holds.
 */
function peerNode(request: IncomingMessage): string | undefined {
  const socket = request.socket as Partial<TLSSocket>
  if (typeof socket.getPeerCertificate !== "function") {
    return undefined
  }
  const commonName = socket.getPeerCertificate().subject?.CN
  return typeof commonName === "string" && commonName !== "" ? commonName : undefined
}

/** Stream a shard's operations as NDJSON, buffering into sizeable writes and awaiting drain. */
async function writeOperations(response: ServerResponse, ops: readonly Operation[]): Promise<void> {
  response.writeHead(200, { "content-type": "application/x-ndjson" })
  let chunk: string[] = []
  let bytes = 0
  const flush = async (): Promise<boolean> => {
    if (chunk.length === 0) {
      return !response.destroyed && !response.writableEnded
    }
    const text = chunk.join("")
    chunk = []
    bytes = 0
    if (!response.write(text) && !(await waitForDrainOrClose(response))) {
      return false
    }
    return !response.destroyed && !response.writableEnded
  }
  for (const op of ops) {
    if (response.destroyed) {
      return
    }
    const line = `${encodeOperation(op)}\n`
    chunk.push(line)
    bytes += Buffer.byteLength(line)
    if (bytes >= WRITE_CHUNK_BYTES && !(await flush())) {
      return
    }
  }
  if (await flush()) {
    response.end()
  }
}

/**
 * Why a push for `{name}` is refused with `403`, or `undefined` when it is allowed: the
 * node is revoked, it is the local node's own shard (only the owner writes that one — it
 * recovers what it lost from a peer's replica itself), or the request's certificate does
 * not authorize it.
 */
function pushRefusal(
  options: GossipServerOptions,
  request: IncomingMessage,
  name: string,
  ownNode: string,
): string | undefined {
  if (options.revoked?.has(name) === true) {
    return `node "${name}" is revoked`
  }
  if (isOwnShardNode(ownNode, name)) {
    return `node "${name}" may not push its own shard`
  }
  const certificateNode = peerNode(request)
  if (
    options.tls?.requireClient === true &&
    (certificateNode === undefined || !isOwnShardNode(certificateNode, name))
  ) {
    return "client certificate does not authorize this shard"
  }
  return undefined
}

/**
 * Read the (bounded) request body. A declared `content-length` over the cap is
 * rejected before buffering, so a lying or stalled client cannot hold a large
 * buffer; the streaming check still guards a body with no `content-length`.
 */
async function readBody(
  request: IncomingMessage,
  maxBytes = MAX_BODY_BYTES,
  chargeRequest?: RequestBodyCharge,
): Promise<string> {
  try {
    const { bytes } = await readBoundedBody(request, {
      maxBytes,
      tooLargeMessage: `request body exceeds ${maxBytes} bytes`,
      ...(chargeRequest === undefined ? {} : { charge: chargeRequest }),
    })
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
      throw new HttpError(400, "request body is not valid UTF-8")
    }
  } catch (error) {
    if (error instanceof BoundedBodyError) {
      if (error.kind === "too-large") {
        throw new PayloadTooLargeError(error.message)
      }
      if (error.kind === "refused") {
        throw new HttpError(429, error.message)
      }
    }
    throw error
  }
}

function listen(
  server: Server,
  host: string,
  port: number,
  scheme: string,
  drain?: {
    readonly begin: () => void
    readonly wait: (timeoutMs: number) => Promise<void>
    readonly timeoutMs: number
  },
): Promise<GossipServer> {
  return new Promise((resolve, reject) => {
    server.on("error", reject)
    server.listen(port, host, () => {
      const address = server.address() as AddressInfo
      const authority = formatHostPort(host, address.port)
      let closingPromise: Promise<void> | undefined
      resolve({
        address: authority,
        url: `${scheme}://${authority}`,
        close: () => {
          if (closingPromise !== undefined) {
            return closingPromise
          }
          drain?.begin()
          closingPromise = (async () => {
            const closed = new Promise<void>((done, fail) => {
              if (!server.listening) {
                done()
                return
              }
              server.close((error) => (error === undefined ? done() : fail(error)))
            })
            server.closeIdleConnections?.()
            await drain?.wait(drain.timeoutMs)
            server.closeAllConnections?.()
            await closed
          })()
          return closingPromise
        },
      })
    })
  })
}
