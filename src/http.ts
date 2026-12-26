// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { randomUUID } from "node:crypto"
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http"
import { createServer as createHttpsServer } from "node:https"
import type { AddressInfo } from "node:net"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { promisify } from "node:util"
import {
  brotliCompress as brotliCallback,
  createBrotliCompress,
  createGzip,
  gzip as gzipCallback,
} from "node:zlib"
import { type NodeIncomingMessageLike, toWebRequest } from "@modelcontextprotocol/node"
import {
  type AuthInfo,
  bearerAuthChallengeResponse,
  createMcpHandler,
  InMemoryServerEventBus,
  isLegacyRequest,
  type McpHttpHandler,
  type McpRequestContext,
  type McpServer,
  OAuthError,
  verifyBearerToken,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server"
import { httpActor } from "./actor.js"
import {
  type AuthConfig,
  anonymousAuthInfo,
  HTTP_DEFAULT_HOST,
  HTTP_DEFAULT_PORT,
  loadAuthConfig,
  subjectOf,
} from "./auth.js"
import { isRecord } from "./canonical.js"
import { describe, logStructured, warn } from "./diagnostics.js"
import { diagnosticsFor } from "./diagnostics-view.js"
import { nonEmptyTrimmed, parseCommaList, parseFlag } from "./env.js"
import type { GraphView, MemoryGraph } from "./graph/graph.js"
import { HEALTH_METRICS_TTL_MS, type MemoryHealth, publishOperationalMetrics } from "./health.js"
import {
  isHostAllowed,
  isLoopbackHost,
  isOriginAllowed,
  loadTlsCredentials,
  sendJsonResponse,
} from "./http-util.js"
import { CallRateLimiter, type ServerLimits, serverLimitsFromEnv } from "./limits.js"
import { Metrics } from "./metrics.js"
import { PACKAGE } from "./package.js"
import { ALL_TOOLS, effectiveTools, profileFromEnv } from "./profile.js"
import type { QuotaUsage } from "./quota.js"
import { createResourceDispatcher } from "./resources.js"
import { waitForDrainOrClose } from "./response-stream.js"
import { bootstrapRuntime } from "./runtime.js"
import {
  applyToolProfile,
  createMemoryServer,
  updateMemoryServerLimits,
  updateMemoryServerReadAllowed,
} from "./server.js"
import { effectiveEnv, migrateLegacySettings } from "./settings.js"
import { installShutdownSignals } from "./signals.js"
import { SubscriptionRegistry } from "./subscriptions.js"
import { tlsPolicyFromEnv } from "./tls-policy.js"
import { isExtensionWriteTool } from "./tool-surface.js"

/** The HTTP listener configuration (F7). */
export interface HttpServerOptions {
  readonly env?: NodeJS.ProcessEnv
  readonly graph?: MemoryGraph
  readonly host?: string
  readonly port?: number
  readonly auth?: AuthConfig
  readonly metrics?: Metrics
  readonly behindProxy?: boolean
  readonly tls?: {
    readonly cert: Buffer
    readonly key: Buffer
    readonly ca?: Buffer
    readonly minVersion?: "TLSv1.2" | "TLSv1.3" | undefined
    readonly ciphers?: string | undefined
  }
  readonly onClose?: () => Promise<void> | void
}

/** What a configuration reload applied to a running HTTP server. */
export interface ReloadReport {
  readonly profile: string
  readonly tools: readonly string[] | null
  readonly limits: ServerLimits
  readonly auth: AuthConfig["mode"]
  readonly allowedOrigins: readonly string[]
}

/** A running Streamable HTTP memory server. */
export interface HttpServerHandle {
  readonly url: string
  readonly host: string
  readonly port: number
  readonly metrics: Metrics
  readonly graph: MemoryGraph
  reload(): ReloadReport
  close(): Promise<void>
}

function parseAllowedOrigins(env: NodeJS.ProcessEnv): Set<string> {
  return new Set(
    parseCommaList(env["NOONIEN_HTTP_ALLOWED_ORIGINS"]).map((entry) => {
      let url: URL
      try {
        url = new URL(entry)
      } catch {
        throw new Error(`http.allowedOrigins has an invalid origin ${JSON.stringify(entry)}`)
      }
      if (
        (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username !== "" ||
        url.password !== "" ||
        url.pathname !== "/" ||
        url.search !== "" ||
        url.hash !== "" ||
        url.hostname.includes("*")
      ) {
        throw new Error(`http.allowedOrigins has an invalid origin ${JSON.stringify(entry)}`)
      }
      return url.origin
    }),
  )
}

interface LegacySession {
  readonly id: string
  readonly server: McpServer
  readonly transport: WebStandardStreamableHTTPServerTransport
  authInfo: AuthInfo
  policyKey: string
}

function assertHttpExposure(
  host: string,
  authMode: AuthConfig["mode"],
  tls: HttpServerOptions["tls"],
  behindProxy: boolean,
  env: NodeJS.ProcessEnv,
  reload = false,
): void {
  const allowInsecure = parseFlag(env["NOONIEN_HTTP_ALLOW_INSECURE"], false, "http.allowInsecure")
  if (isLoopbackHost(host)) {
    return
  }
  if (authMode === "off") {
    if (allowInsecure) {
      return
    }
    throw new Error(
      reload
        ? "refusing to reload auth.mode off on a non-loopback host without http.allowInsecure: true"
        : `refusing to bind HTTP to non-loopback host ${host} without authentication; ` +
            "set auth.mode or http.allowInsecure: true",
    )
  }
  if (tls === undefined && !behindProxy) {
    throw new Error(
      `refusing to serve authenticated HTTP (auth=${authMode}) to non-loopback host ${host} ` +
        "over plain HTTP; configure http.tls or set http.behindProxy: true behind a trusted TLS-terminating proxy",
    )
  }
}

function normalizeHostname(value: string): string | undefined {
  const candidate = value.includes(":") && !value.startsWith("[") ? `[${value}]` : value
  try {
    return new URL(`http://${candidate}`).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

function hostnameAllowlist(host: string, extraOrigins: ReadonlySet<string>): Set<string> {
  const allowed = new Set<string>()
  const trimmed = host.trim().toLowerCase()
  if (trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]") {
    allowed.add("*")
  } else {
    const normalized = normalizeHostname(trimmed)
    if (normalized !== undefined) {
      allowed.add(normalized)
    }
  }
  if (isLoopbackHost(trimmed)) {
    for (const name of ["localhost", "127.0.0.1", "::1", "[::1]"]) {
      const normalized = normalizeHostname(name)
      if (normalized !== undefined) {
        allowed.add(normalized)
      }
    }
  }
  for (const origin of extraOrigins) {
    try {
      allowed.add(new URL(origin).hostname.toLowerCase())
    } catch {
      // Origins were validated when parsed.
    }
  }
  return allowed
}

function isRequestBodyTooLarge(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false
  }
  const record = error as { name?: unknown; status?: unknown }
  return record.name === "RequestBodyTooLargeError" || record.status === 413
}

async function loadHttpTls(env: NodeJS.ProcessEnv): Promise<HttpServerOptions["tls"]> {
  const policy = tlsPolicyFromEnv(env, "NOONIEN_HTTP_TLS", "http.tls")
  const certPath = nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_CERT"])
  const keyPath = nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_KEY"])
  if (certPath === undefined && keyPath === undefined) {
    return undefined
  }
  if (certPath === undefined || keyPath === undefined) {
    throw new Error("http.tls.cert and http.tls.key must both be set")
  }
  const caPath = nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_CA"])
  const credentials = await loadTlsCredentials(
    {
      cert: certPath,
      key: keyPath,
      ...(caPath === undefined ? {} : { ca: caPath }),
    },
    env,
  )
  return {
    ...credentials,
    minVersion: policy.minVersion,
    ...(policy.ciphers === undefined ? {} : { ciphers: policy.ciphers }),
  }
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function sendJsonError(
  response: ServerResponse,
  status: number,
  error: string,
  headers: Record<string, string> = {},
): void {
  sendJsonResponse(response, status, { error }, headers)
}

function asNodeRequest(request: IncomingMessage): NodeIncomingMessageLike {
  return request as unknown as NodeIncomingMessageLike
}

async function authenticate(
  request: IncomingMessage,
  authConfig: AuthConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly authInfo: AuthInfo } | { readonly response: Response }> {
  if (authConfig.mode === "off") {
    return { authInfo: anonymousAuthInfo() }
  }
  try {
    const authInfo = await verifyBearerToken(request.headers.authorization, {
      verifier: authConfig.verifier as NonNullable<AuthConfig["verifier"]>,
    })
    return { authInfo }
  } catch (error) {
    logStructured("auth_failure", { error: describe(error) }, "warn", env)
    if (error instanceof OAuthError) {
      return { response: bearerAuthChallengeResponse(error, {}) }
    }
    return { response: jsonResponse(401, { error: "unauthorized" }) }
  }
}

const gzipAsync = promisify(gzipCallback)
const brotliAsync = promisify(brotliCallback)
const COMPRESS_MIN_BYTES = 1024

/**
 * The Node adapter enforces the configured reloadable payload cap before the
 * SDK sees the body, so the SDK's own fixed default must not reject a larger
 * configured cap.
 */
const SDK_BODY_LIMIT = Number.MAX_SAFE_INTEGER

/** Explicit ceiling for legacy HTTP sessions; the oldest session is evicted first. */
export const MAX_LEGACY_SESSIONS = 256

const MAX_OPERATION_SESSION_LENGTH = 256

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0
    if (codePoint <= 0x1f || codePoint === 0x7f) {
      return true
    }
  }
  return false
}

/** Validate an optional client session hint before stamping it on operations. */
function operationSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined
  }
  const trimmed = nonEmptyTrimmed(value)
  if (
    trimmed === undefined ||
    trimmed.length > MAX_OPERATION_SESSION_LENGTH ||
    containsControlCharacter(trimmed)
  ) {
    return undefined
  }
  return trimmed
}

async function modernSessionFromBody(request: Request): Promise<string | undefined> {
  try {
    const body = (await request.clone().json()) as {
      params?: { _meta?: Record<string, unknown> }
    }
    return operationSessionId(body.params?._meta?.["io.noonien/session"])
  } catch {
    // The body is already consumed by classification or is not JSON.
    return undefined
  }
}

async function jsonRpcRequestIds(web: Request): Promise<(string | number)[]> {
  if (web.method !== "POST") {
    return []
  }
  try {
    const body = (await web.clone().json()) as unknown
    const entries = Array.isArray(body) ? body : [body]
    return entries.flatMap((entry) => {
      if (
        isRecord(entry) &&
        typeof entry["method"] === "string" &&
        (typeof entry["id"] === "string" || typeof entry["id"] === "number")
      ) {
        return [entry["id"]]
      }
      return []
    })
  } catch {
    return []
  }
}

function encodingQuality(params: readonly string[]): number {
  let quality = 1
  for (const param of params) {
    const [key, value] = param.split("=")
    if (key?.trim() === "q") {
      const parsed = Number((value ?? "").trim())
      quality = Number.isFinite(parsed) ? parsed : 0
    }
  }
  return quality
}

function classifyEncoding(
  part: string,
  encoding: string,
): { readonly kind: "explicit" | "wildcard"; readonly quality: number } | undefined {
  const [rawName, ...params] = part.trim().toLowerCase().split(";")
  const name = rawName?.trim()
  if (name !== encoding && name !== "*") {
    return undefined
  }
  return { kind: name === encoding ? "explicit" : "wildcard", quality: encodingQuality(params) }
}

function acceptsEncoding(header: string | undefined, encoding: string): boolean {
  if (header === undefined) {
    return false
  }
  let explicit: number | undefined
  let wildcard: number | undefined
  for (const part of header.split(",")) {
    const classified = classifyEncoding(part, encoding)
    if (classified === undefined) {
      continue
    }
    if (classified.kind === "explicit") {
      explicit = Math.max(explicit ?? -1, classified.quality)
    } else {
      wildcard = Math.max(wildcard ?? -1, classified.quality)
    }
  }
  return (explicit ?? wildcard ?? 0) > 0
}

function acceptEncodingOf(request: IncomingMessage): string | undefined {
  const header = request.headers["accept-encoding"]
  return Array.isArray(header) ? header.join(",") : header
}

function copyWebHeaders(
  response: ServerResponse,
  web: Response,
  skip: ReadonlySet<string> = new Set(),
): void {
  for (const [name, value] of web.headers) {
    const lower = name.toLowerCase()
    if (skip.has(lower)) {
      continue
    }
    if (lower === "set-cookie") {
      response.appendHeader?.("set-cookie", value)
    } else {
      response.setHeader(name, value)
    }
  }
}

function negotiatedEncoding(acceptEncoding: string | undefined): "br" | "gzip" | undefined {
  const br = acceptsEncoding(acceptEncoding, "br")
  const gzip = acceptsEncoding(acceptEncoding, "gzip")
  if (br) {
    return "br"
  }
  return gzip ? "gzip" : undefined
}

function setAcceptEncodingVary(response: ServerResponse, web: Response): void {
  const vary = web.headers.get("vary")
  response.setHeader("vary", vary === null ? "accept-encoding" : `${vary}, accept-encoding`)
}

async function sendCompressedEventStream(
  response: ServerResponse,
  web: Response,
  acceptEncoding: string | undefined,
): Promise<boolean> {
  const body = web.body
  if (body === null) {
    return false
  }
  const encoding = negotiatedEncoding(acceptEncoding)
  if (encoding === undefined) {
    return false
  }
  response.statusCode = web.status
  copyWebHeaders(response, web, new Set(["content-length", "content-encoding"]))
  response.setHeader("content-encoding", encoding)
  setAcceptEncodingVary(response, web)
  response.flushHeaders()
  const abort = new AbortController()
  const onClose = (): void => abort.abort()
  response.once("close", onClose)
  try {
    await pipeline(
      Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]),
      encoding === "br" ? createBrotliCompress() : createGzip(),
      response,
      { signal: abort.signal },
    )
  } catch {
    // Client hung up mid-stream.
  } finally {
    response.off("close", onClose)
  }
  return true
}

async function readBodyChunks(body: NonNullable<Response["body"]>): Promise<{
  readonly combined: Buffer
  readonly total: number
}> {
  const reader = body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      chunks.push(Buffer.from(value))
      total += value.byteLength
    }
  } catch {
    // Client hung up while the response was buffered.
  } finally {
    reader.releaseLock()
  }
  return { combined: Buffer.concat(chunks), total }
}

async function bufferedBodyFor(
  web: Response,
  acceptEncoding: string | undefined,
): Promise<{ readonly bodyBuffer: Buffer; readonly encoding: string | undefined } | undefined> {
  if (web.body === null) {
    return undefined
  }
  const { combined, total } = await readBodyChunks(web.body)
  if (total >= COMPRESS_MIN_BYTES) {
    const encoding = negotiatedEncoding(acceptEncoding)
    if (encoding !== undefined) {
      const bodyBuffer = encoding === "br" ? await brotliAsync(combined) : await gzipAsync(combined)
      return { bodyBuffer, encoding }
    }
  }
  return { bodyBuffer: combined, encoding: undefined }
}

async function sendUnbufferedBody(
  response: ServerResponse,
  body: NonNullable<Response["body"]>,
): Promise<void> {
  response.flushHeaders()
  const reader = body.getReader()
  let writable = true
  const onClose = (): void => {
    void reader.cancel().catch(() => undefined)
  }
  response.once("close", onClose)
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) {
        break
      }
      if (!response.write(value)) {
        writable = await waitForDrainOrClose(response)
        if (!writable) {
          await reader.cancel().catch(() => undefined)
          break
        }
      }
    }
  } catch {
    // Client hung up mid-stream.
  } finally {
    response.off("close", onClose)
    reader.releaseLock()
    if (writable && !response.destroyed && !response.writableEnded) {
      response.end()
    }
  }
}

async function sendWebResponse(
  response: ServerResponse,
  web: Response,
  acceptEncoding?: string,
): Promise<void> {
  if (response.headersSent) {
    response.end()
    return
  }
  const contentType = web.headers.get("content-type") ?? ""
  const compressibleBase =
    web.body !== null &&
    web.status === 200 &&
    !web.headers.has("content-encoding") &&
    !(web.headers.get("cache-control") ?? "").toLowerCase().includes("no-transform") &&
    acceptEncoding !== undefined &&
    acceptEncoding.trim() !== ""
  const canCompress = compressibleBase && /^application\/json\b/i.test(contentType)
  const canStreamCompress = compressibleBase && /^text\/event-stream\b/i.test(contentType)
  if (canStreamCompress && (await sendCompressedEventStream(response, web, acceptEncoding))) {
    return
  }
  const buffered = canCompress ? await bufferedBodyFor(web, acceptEncoding) : undefined
  response.statusCode = web.status
  copyWebHeaders(response, web)
  if (buffered !== undefined) {
    if (buffered.encoding !== undefined) {
      response.setHeader("content-encoding", buffered.encoding)
      response.setHeader("content-length", String(buffered.bodyBuffer.byteLength))
      setAcceptEncodingVary(response, web)
    }
    response.end(buffered.bodyBuffer)
    return
  }
  if (web.body === null) {
    response.end()
    return
  }
  await sendUnbufferedBody(response, web.body)
}

interface HttpInitialConfig {
  readonly host: string
  readonly port: number
  readonly tls: HttpServerOptions["tls"]
  readonly behindProxy: boolean
  readonly authConfig: AuthConfig
  readonly profileState: ReturnType<typeof profileFromEnv>
  readonly extraOrigins: Set<string>
  readonly allowedHostnames: Set<string>
  readonly currentLimits: ServerLimits
}

interface MetricsCacheEntry {
  readonly view: GraphView
  readonly at: number
  readonly health: MemoryHealth
  readonly quota: QuotaUsage
}

interface HttpServerContext {
  readonly options: HttpServerOptions
  readonly runtime: Awaited<ReturnType<typeof bootstrapRuntime>>
  readonly host: string
  readonly tls: HttpServerOptions["tls"]
  readonly metrics: Metrics
  readonly scopedMetrics: Metrics
  readonly graph: MemoryGraph
  readonly scope: string
  readonly subscriptions: SubscriptionRegistry
  readonly limiter: CallRateLimiter
  readonly legacySessions: Map<string, LegacySession>
  readonly modernSessionIds: WeakMap<Request, string>
  readonly sdkLogger: { warn: (...args: unknown[]) => void; debug: () => undefined }
  env: NodeJS.ProcessEnv
  behindProxy: boolean
  authConfig: AuthConfig
  profileState: ReturnType<typeof profileFromEnv>
  extraOrigins: Set<string>
  allowedHostnames: Set<string>
  currentLimits: ServerLimits
  modernHandler: McpHttpHandler | undefined
  metricsCache: MetricsCacheEntry | undefined
}

interface HttpLifecycle {
  closing: boolean
  activeRequests: number
  readonly idleWaiters: (() => void)[]
}

interface WriteHeaderOptions {
  readonly idempotencyKey: string | undefined
  readonly dryRun: boolean
}

interface ModernMessageBody {
  readonly id?: string | number
  readonly method?: unknown
  readonly params?: {
    readonly notifications?: { readonly resourceSubscriptions?: unknown }
    readonly _meta?: Record<string, unknown>
  }
}

interface ModernTrackingResult {
  readonly rejected: boolean
  readonly cleanupUriId?: string
}

async function resolveInitialHttpConfig(
  options: HttpServerOptions,
  sourceEnv: NodeJS.ProcessEnv,
): Promise<HttpInitialConfig> {
  migrateLegacySettings(sourceEnv, { allowDefaultPath: sourceEnv["XDG_CONFIG_HOME"] !== undefined })
  const env = effectiveEnv(sourceEnv)
  const host = options.host ?? nonEmptyTrimmed(env["NOONIEN_HTTP_HOST"]) ?? HTTP_DEFAULT_HOST
  const rawPort = nonEmptyTrimmed(env["NOONIEN_HTTP_PORT"])
  const port = options.port ?? (rawPort === undefined ? HTTP_DEFAULT_PORT : Number(rawPort))
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`http.port must be a port number, got ${env["NOONIEN_HTTP_PORT"]}`)
  }
  const tls = options.tls ?? (await loadHttpTls(env))
  const envBehindProxy = parseFlag(env["NOONIEN_HTTP_BEHIND_PROXY"], false, "http.behindProxy")
  const behindProxy = options.behindProxy === true || envBehindProxy
  const authConfig = options.auth ?? loadAuthConfig(env)
  const profileState = profileFromEnv(env)
  assertHttpExposure(host, authConfig.mode, tls, behindProxy, env)
  const extraOrigins = parseAllowedOrigins(env)
  const allowedHostnames = hostnameAllowlist(host, extraOrigins)
  const currentLimits = serverLimitsFromEnv(env)
  return {
    host,
    port,
    tls,
    behindProxy,
    authConfig,
    profileState,
    extraOrigins,
    allowedHostnames,
    currentLimits,
  }
}

function bootstrapHttpRuntime(
  options: HttpServerOptions,
  sourceEnv: NodeJS.ProcessEnv,
  metrics: Metrics,
): ReturnType<typeof bootstrapRuntime> {
  return bootstrapRuntime({
    env: sourceEnv,
    ...(options.graph === undefined ? {} : { graph: options.graph }),
    metrics,
    lock: true,
    autoImport: true,
    startMaintenance: false,
    httpBindOverrides: {
      host: options.host !== undefined,
      port: options.port !== undefined,
      tls: options.tls !== undefined,
    },
  })
}

function createHttpContext(
  options: HttpServerOptions,
  initial: HttpInitialConfig,
  runtime: Awaited<ReturnType<typeof bootstrapRuntime>>,
  metrics: Metrics,
): HttpServerContext {
  const subscriptions = new SubscriptionRegistry()
  const dispatcher = createResourceDispatcher(runtime.graph)
  subscriptions.setValidator((uri) => {
    if (dispatcher.resolve(uri) === undefined) {
      throw new Error(`unknown resource URI ${JSON.stringify(uri)}`)
    }
  })
  const sdkLogger = {
    warn: (...args: unknown[]) => warn(args.map((arg) => String(arg)).join(" ")),
    debug: () => undefined,
  }
  return {
    options,
    runtime,
    host: initial.host,
    tls: initial.tls,
    metrics,
    scopedMetrics: metrics.withDefaults({ scope: runtime.config.scope }),
    graph: runtime.graph,
    scope: runtime.config.scope,
    subscriptions,
    limiter: new CallRateLimiter(initial.currentLimits),
    legacySessions: new Map<string, LegacySession>(),
    modernSessionIds: new WeakMap<Request, string>(),
    sdkLogger,
    env: runtime.env,
    behindProxy: initial.behindProxy,
    authConfig: initial.authConfig,
    profileState: initial.profileState,
    extraOrigins: initial.extraOrigins,
    allowedHostnames: initial.allowedHostnames,
    currentLimits: initial.currentLimits,
    modernHandler: undefined,
    metricsCache: undefined,
  }
}

function readAllowedFor(state: HttpServerContext, authInfo: AuthInfo): boolean {
  return authInfo.scopes.includes("memory:read") || state.authConfig.mode === "off"
}

function effectiveToolsFor(state: HttpServerContext, authInfo: AuthInfo): readonly string[] {
  return effectiveTools({
    registered: ALL_TOOLS,
    profile: state.profileState.profile,
    customTools: state.profileState.customTools,
    scopes: authInfo.scopes,
  })
}

function policyKeyFor(state: HttpServerContext, authInfo: AuthInfo): string {
  return [
    state.authConfig.mode,
    state.profileState.profile ?? "",
    (state.profileState.customTools ?? []).join(","),
    [...authInfo.scopes].sort().join(","),
  ].join("|")
}

function legacyNotify(state: HttpServerContext, uri: string): void {
  state.modernHandler?.notify.resourceUpdated(uri)
  for (const [sessionId, session] of state.legacySessions) {
    if (
      !readAllowedFor(state, session.authInfo) ||
      !state.subscriptions.hasLegacySubscription(sessionId, uri)
    ) {
      continue
    }
    void session.server.server.sendResourceUpdated({ uri }).catch(() => undefined)
  }
}

function registerLegacySession(state: HttpServerContext, id: string, session: LegacySession): void {
  state.legacySessions.set(id, session)
  while (state.legacySessions.size > MAX_LEGACY_SESSIONS) {
    const oldest = state.legacySessions.keys().next().value
    if (oldest === undefined) {
      break
    }
    const evicted = state.legacySessions.get(oldest)
    state.legacySessions.delete(oldest)
    state.subscriptions.clearLegacy(oldest)
    if (evicted !== undefined) {
      void evicted.transport.close().catch(() => undefined)
    }
  }
}

/** Refresh a legacy session's exposed tools and read permission from its current token. */
function refreshSessionPolicy(
  state: HttpServerContext,
  session: LegacySession,
  authInfo: AuthInfo,
  optionsToApply: { readonly force?: boolean; readonly notify?: boolean } = {},
): void {
  const key = policyKeyFor(state, authInfo)
  const changed = optionsToApply.force === true || session.policyKey !== key
  const readAllowed = readAllowedFor(state, authInfo)
  session.authInfo = authInfo
  session.policyKey = key
  if (changed) {
    applyToolProfile(session.server, effectiveToolsFor(state, authInfo))
    if (optionsToApply.notify !== false) {
      session.server.sendToolListChanged()
    }
  }
  if (!readAllowed) {
    state.subscriptions.clearLegacy(session.id)
  }
  updateMemoryServerReadAllowed(session.server, readAllowed)
}

async function resolveModernSession(
  state: HttpServerContext,
  request: Request | undefined,
): Promise<string> {
  const header = operationSessionId(request?.headers.get("x-noonien-session"))
  if (header !== undefined) {
    return header
  }
  if (request === undefined) {
    return randomUUID()
  }
  const mapped = state.modernSessionIds.get(request)
  if (mapped !== undefined) {
    return mapped
  }
  return (await modernSessionFromBody(request)) ?? randomUUID()
}

async function makeHttpServer(
  state: HttpServerContext,
  requestContext: McpRequestContext,
  sessionOverride?: string,
): Promise<McpServer> {
  const authInfo = requestContext.authInfo ?? anonymousAuthInfo()
  const tools = effectiveToolsFor(state, authInfo)
  const sessionId =
    sessionOverride ??
    (requestContext.era === "legacy"
      ? randomUUID()
      : await resolveModernSession(state, requestContext.requestInfo))
  const createStarted = performance.now()
  const server = createMemoryServer(state.graph, PACKAGE, {
    subscriptions: state.subscriptions,
    actor: httpActor(subjectOf(authInfo)),
    session: sessionId,
    tools,
    toolsListChanged: true,
    legacy: requestContext.era === "legacy",
    readAllowed: readAllowedFor(state, authInfo),
    metrics: state.scopedMetrics,
    scope: state.scope,
    limits: state.currentLimits,
    rateLimiter: state.limiter,
    notifyResourceUpdated: (uri) => legacyNotify(state, uri),
    ...(requestContext.era === "legacy" && sessionOverride !== undefined
      ? { subscriptionOwner: sessionOverride }
      : {}),
    logger: state.sdkLogger,
  })
  state.scopedMetrics.counter(
    "noonien_mcp_server_create_total",
    "MCP server instances created for HTTP requests",
  )
  state.scopedMetrics.gauge(
    "noonien_mcp_server_create_seconds",
    "Duration of the last per-request MCP server creation",
    (performance.now() - createStarted) / 1000,
  )
  return server
}

function createModernHandler(state: HttpServerContext): McpHttpHandler {
  const bus = new InMemoryServerEventBus((error) => warn(describe(error)))
  return createMcpHandler(
    (requestContext: McpRequestContext, sessionOverride?: string) =>
      makeHttpServer(state, requestContext, sessionOverride),
    {
      legacy: "reject",
      bus,
      maxRequestBodySize: SDK_BODY_LIMIT,
      onerror: (error) => warn(describe(error)),
      logger: state.sdkLogger,
    },
  )
}

function nextLegacySessionAuth(nextAuth: AuthConfig, current: AuthInfo): AuthInfo {
  if (nextAuth.mode === "off") {
    return anonymousAuthInfo()
  }
  if (nextAuth.refreshSessionAuthSync !== undefined) {
    return (
      nextAuth.refreshSessionAuthSync(current) ?? {
        ...current,
        scopes: [],
      }
    )
  }
  return current
}

function reloadLegacySessions(
  state: HttpServerContext,
  nextAuth: AuthConfig,
  nextLimits: ServerLimits,
): void {
  for (const [sessionId, session] of state.legacySessions) {
    const nextSessionAuth = nextLegacySessionAuth(nextAuth, session.authInfo)
    if (subjectOf(nextSessionAuth) !== subjectOf(session.authInfo)) {
      state.subscriptions.clearLegacy(sessionId)
      state.legacySessions.delete(sessionId)
      void session.transport.close().catch(() => undefined)
      continue
    }
    refreshSessionPolicy(state, session, nextSessionAuth, { force: true })
    updateMemoryServerLimits(session.server, nextLimits)
  }
}

/** Re-read the configuration file and apply the reloadable, non-bind policy. */
function reloadHttpServer(state: HttpServerContext): ReloadReport {
  return state.runtime.reload((nextEnv) => {
    const nextAuth = state.options.auth ?? loadAuthConfig(nextEnv)
    const nextEnvBehindProxy = parseFlag(
      nextEnv["NOONIEN_HTTP_BEHIND_PROXY"],
      false,
      "http.behindProxy",
    )
    const nextBehindProxy = state.options.behindProxy === true || nextEnvBehindProxy
    assertHttpExposure(state.host, nextAuth.mode, state.tls, nextBehindProxy, nextEnv, true)
    const nextProfile = profileFromEnv(nextEnv)
    const nextLimits = serverLimitsFromEnv(nextEnv)
    const nextOrigins = parseAllowedOrigins(nextEnv)
    state.env = nextEnv
    state.behindProxy = nextBehindProxy
    state.authConfig = nextAuth
    state.profileState = nextProfile
    state.currentLimits = nextLimits
    state.extraOrigins = nextOrigins
    state.allowedHostnames = hostnameAllowlist(state.host, nextOrigins)
    state.limiter.updateLimits(nextLimits)
    reloadLegacySessions(state, nextAuth, nextLimits)
    state.modernHandler?.notify.toolsChanged()
    return {
      profile: state.profileState.profile ?? "full",
      tools: state.profileState.customTools ?? null,
      limits: nextLimits,
      auth: nextAuth.mode,
      allowedOrigins: [...nextOrigins],
    }
  })
}

function readWriteHeaders(
  request: IncomingMessage,
  response: ServerResponse,
): WriteHeaderOptions | undefined {
  const idempotencyHeader =
    request.headers["idempotency-key"] ?? request.headers["x-idempotency-key"]
  const idempotencyKey = nonEmptyTrimmed(
    Array.isArray(idempotencyHeader) ? idempotencyHeader[0] : idempotencyHeader,
  )
  const dryHeader = request.headers["x-dry-run"] ?? request.headers["dry-run"]
  const dryValue = Array.isArray(dryHeader) ? dryHeader[0] : dryHeader
  if (dryValue === undefined) {
    return { idempotencyKey, dryRun: false }
  }
  try {
    return { idempotencyKey, dryRun: parseFlag(dryValue, false, "dry-run") }
  } catch (error) {
    sendJsonError(response, 400, describe(error))
    return undefined
  }
}

function applyWriteHeaderArguments(
  args: Record<string, unknown>,
  options: WriteHeaderOptions,
): void {
  if (
    options.idempotencyKey !== undefined &&
    options.idempotencyKey !== "" &&
    args["idempotencyKey"] === undefined &&
    args["idempotency_key"] === undefined
  ) {
    args["idempotencyKey"] = options.idempotencyKey
  }
  if (options.dryRun && args["dryRun"] === undefined) {
    args["dryRun"] = true
  }
}

function decorateWriteCall(entry: unknown, options: WriteHeaderOptions): unknown {
  if (!isRecord(entry)) {
    return entry
  }
  const record = entry as {
    method?: unknown
    params?: { name?: unknown; arguments?: unknown } | undefined
  }
  if (
    record.method !== "tools/call" ||
    typeof record.params?.name !== "string" ||
    !isExtensionWriteTool(record.params.name)
  ) {
    return entry
  }
  const args = isRecord(record.params.arguments) ? { ...record.params.arguments } : {}
  applyWriteHeaderArguments(args, options)
  return { ...record, params: { ...record.params, arguments: args } }
}

async function applyWriteHeaders(
  web: Request,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<Request | undefined> {
  if (web.method !== "POST") {
    return web
  }
  const options = readWriteHeaders(request, response)
  if (options === undefined) {
    return undefined
  }
  if (options.idempotencyKey === undefined && !options.dryRun) {
    return web
  }
  try {
    const message = (await web.clone().json()) as unknown
    const body = Array.isArray(message)
      ? message.map((entry) => decorateWriteCall(entry, options))
      : decorateWriteCall(message, options)
    const headers = new Headers(web.headers)
    headers.delete("content-length")
    headers.set("content-type", "application/json")
    return new Request(web.url, {
      method: web.method,
      headers,
      body: JSON.stringify(body),
      signal: web.signal,
    })
  } catch {
    return web
  }
}

async function resolveMetricsSnapshot(state: HttpServerContext): Promise<MetricsCacheEntry> {
  const view = await state.graph.readView()
  const now = Date.now()
  const cached = state.metricsCache
  if (
    cached !== undefined &&
    cached.view.ops === view.ops &&
    now - cached.at < HEALTH_METRICS_TTL_MS
  ) {
    return cached
  }
  const { health, quota } = await diagnosticsFor(state.graph, { view })
  const entry = { view, at: now, health, quota }
  state.metricsCache = entry
  return entry
}

async function handleMetricsRequest(
  state: HttpServerContext,
  response: ServerResponse,
  method: string,
  authInfo: AuthInfo,
): Promise<void> {
  if (method !== "GET" && method !== "HEAD") {
    sendJsonError(response, 405, "method not allowed")
    return
  }
  if (!authInfo.scopes.includes("memory:read")) {
    sendJsonError(response, 403, "memory:read scope required")
    return
  }
  try {
    const { health, quota } = await resolveMetricsSnapshot(state)
    publishOperationalMetrics(state.metrics, health, quota, state.scope)
  } catch {
    // Metrics stay available even when a health read fails transiently.
  }
  response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" })
  response.end(state.metrics.render())
}

function handleAdminReloadRequest(
  response: ServerResponse,
  method: string,
  authInfo: AuthInfo,
  reload: () => ReloadReport,
): void {
  if (method !== "POST") {
    sendJsonError(response, 405, "method not allowed")
    return
  }
  if (!authInfo.scopes.includes("memory:admin")) {
    sendJsonError(response, 403, "memory:admin scope required")
    return
  }
  try {
    sendJsonResponse(response, 200, reload())
  } catch (error) {
    sendJsonError(response, 400, describe(error))
  }
}

async function applyModernMessage(
  state: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  web: Request,
  authInfo: AuthInfo,
  message: ModernMessageBody,
): Promise<ModernTrackingResult> {
  const headerSession = operationSessionId(web.headers.get("x-noonien-session"))
  const metaSession = operationSessionId(message.params?._meta?.["io.noonien/session"])
  if (headerSession === undefined && metaSession !== undefined) {
    state.modernSessionIds.set(web, metaSession)
  }
  if (message.method !== "subscriptions/listen") {
    return { rejected: false }
  }
  if (!readAllowedFor(state, authInfo)) {
    await sendWebResponse(
      response,
      jsonResponse(200, {
        jsonrpc: "2.0",
        id: message.id ?? null,
        error: {
          code: -32602,
          message: "resource subscription requires the memory:read scope",
        },
      }),
      acceptEncodingOf(request),
    )
    return { rejected: true }
  }
  const requested = message.params?.notifications?.resourceSubscriptions
  if (!Array.isArray(requested) || !requested.every((entry) => typeof entry === "string")) {
    return { rejected: false }
  }
  // Request ids are only unique per connection; HTTP listeners from
  // different clients may reuse one, so use a fresh registry key.
  const id = randomUUID()
  try {
    state.subscriptions.addModernStream(id, requested as string[])
    return { rejected: false, cleanupUriId: id }
  } catch (error) {
    await sendWebResponse(
      response,
      jsonResponse(200, {
        jsonrpc: "2.0",
        id: message.id ?? null,
        error: { code: -32602, message: describe(error) },
      }),
      acceptEncodingOf(request),
    )
    return { rejected: true }
  }
}

async function trackModernRequest(
  state: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  web: Request,
  authInfo: AuthInfo,
): Promise<ModernTrackingResult> {
  if (method !== "POST") {
    return { rejected: false }
  }
  try {
    const message = (await web.clone().json()) as ModernMessageBody
    return await applyModernMessage(state, request, response, web, authInfo, message)
  } catch {
    // Not JSON: let the SDK answer its own parse error.
    return { rejected: false }
  }
}

async function handleModernMcpRequest(
  state: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  web: Request,
  method: string,
  authInfo: AuthInfo,
): Promise<void> {
  const tracking = await trackModernRequest(state, request, response, method, web, authInfo)
  if (tracking.rejected) {
    return
  }
  if (state.modernHandler === undefined) {
    sendJsonError(response, 503, "server unavailable")
    return
  }
  try {
    const result = await state.modernHandler.fetch(web, { authInfo })
    await sendWebResponse(response, result, acceptEncodingOf(request))
  } finally {
    if (tracking.cleanupUriId !== undefined) {
      state.subscriptions.removeModernStream(tracking.cleanupUriId)
    }
  }
}

function deliverLegacyCancellation(
  transport: WebStandardStreamableHTTPServerTransport,
  requestIds: readonly (string | number)[],
): void {
  const deliver = transport.onmessage
  for (const requestId of requestIds) {
    try {
      deliver?.call(transport, {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId, reason: "client disconnected" },
      } as never)
      void transport
        .send({
          jsonrpc: "2.0",
          id: requestId,
          error: { code: -32800, message: "Request cancelled" },
        } as never)
        .catch(() => undefined)
    } catch {
      // The transport already closed this request.
    }
  }
}

function bindLegacyAbort(
  web: Request,
  transport: WebStandardStreamableHTTPServerTransport,
  requestIds: readonly (string | number)[],
): () => void {
  if (requestIds.length === 0) {
    return () => undefined
  }
  const onAbort = (): void => deliverLegacyCancellation(transport, requestIds)
  if (web.signal.aborted) {
    onAbort()
    return () => undefined
  }
  web.signal.addEventListener("abort", onAbort, { once: true })
  return () => web.signal.removeEventListener("abort", onAbort)
}

async function handleExistingLegacySession(
  state: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  web: Request,
  authInfo: AuthInfo,
  sessionId: string,
  requestIds: readonly (string | number)[],
): Promise<void> {
  const existing = state.legacySessions.get(sessionId)
  if (existing === undefined) {
    sendJsonError(response, 404, "unknown session")
    return
  }
  if (subjectOf(existing.authInfo) !== subjectOf(authInfo)) {
    sendJsonError(response, 403, "session belongs to another authenticated subject")
    return
  }
  refreshSessionPolicy(state, existing, authInfo)
  const cleanupAbort = bindLegacyAbort(web, existing.transport, requestIds)
  try {
    const result = await existing.transport.handleRequest(web, { authInfo })
    if (!web.signal.aborted) {
      await sendWebResponse(response, result, acceptEncodingOf(request))
    }
  } finally {
    cleanupAbort()
  }
}

async function openLegacySession(
  state: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  web: Request,
  authInfo: AuthInfo,
  requestIds: readonly (string | number)[],
): Promise<void> {
  let session: LegacySession | undefined
  const pendingSessionId = randomUUID()
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: () => pendingSessionId,
    // JSON for request responses (not SSE) so large read_graph/search results can be
    // compressed with brotli/gzip by the server; notifications still stream.
    enableJsonResponse: true,
    maxRequestBodySize: SDK_BODY_LIMIT,
    onsessioninitialized: (id) => {
      if (session !== undefined) {
        registerLegacySession(state, id, session)
      }
    },
    onsessionclosed: (id) => {
      state.subscriptions.clearLegacy(id)
      state.legacySessions.delete(id)
    },
  })
  const server = await makeHttpServer(state, { era: "legacy", authInfo }, pendingSessionId)
  session = {
    id: pendingSessionId,
    server,
    transport,
    authInfo,
    policyKey: policyKeyFor(state, authInfo),
  }
  await server.connect(transport)
  const cleanupAbort = bindLegacyAbort(web, transport, requestIds)
  try {
    const result = await transport.handleRequest(web, { authInfo })
    if (!web.signal.aborted) {
      await sendWebResponse(response, result, acceptEncodingOf(request))
    }
  } finally {
    cleanupAbort()
  }
}

async function handleLegacyMcpRequest(
  state: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  web: Request,
  method: string,
  authInfo: AuthInfo,
): Promise<void> {
  const requestIds = await jsonRpcRequestIds(web)
  const sessionHeader = request.headers["mcp-session-id"]
  const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader
  if (typeof sessionId === "string" && sessionId !== "") {
    await handleExistingLegacySession(
      state,
      request,
      response,
      web,
      authInfo,
      sessionId,
      requestIds,
    )
    return
  }
  if (method !== "POST") {
    sendJsonError(response, 400, "missing mcp-session-id header")
    return
  }
  await openLegacySession(state, request, response, web, authInfo, requestIds)
}

async function handleMcpRequest(
  state: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  method: string,
  authInfo: AuthInfo,
): Promise<void> {
  // /mcp: authenticate done, classify era and route.
  if (method !== "POST" && method !== "GET" && method !== "DELETE") {
    sendJsonError(response, 405, "method not allowed")
    return
  }
  const abortController = new AbortController()
  request.once("aborted", () => abortController.abort())
  response.once("close", () => {
    if (!response.writableEnded) {
      abortController.abort()
    }
  })
  let rawWeb: Request
  try {
    rawWeb = await toWebRequest(asNodeRequest(request), undefined, {
      signal: abortController.signal,
      maxRequestBodySize: state.currentLimits.maxPayloadBytes,
    })
  } catch (error) {
    if (isRequestBodyTooLarge(error)) {
      sendJsonError(response, 413, "request body too large", { connection: "close" })
      return
    }
    throw error
  }
  const web = await applyWriteHeaders(rawWeb, request, response)
  if (web === undefined) {
    return
  }
  const legacy = await isLegacyRequest(web, undefined, {
    maxRequestBodySize: SDK_BODY_LIMIT,
  })
  if (legacy) {
    await handleLegacyMcpRequest(state, request, response, web, method, authInfo)
    return
  }
  // Track modern subscriptions/listen filters and the session hint before
  // createMcpHandler consumes the request body.
  await handleModernMcpRequest(state, request, response, web, method, authInfo)
}

async function routeRequest(
  state: HttpServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  reload: () => ReloadReport,
): Promise<void> {
  response.on("error", () => undefined)
  request.on("error", () => undefined)
  const method = request.method ?? "GET"
  const url = new URL(request.url ?? "/", "http://localhost")
  const secure = state.tls !== undefined
  if (url.pathname !== "/mcp" && url.pathname !== "/metrics" && url.pathname !== "/admin/reload") {
    sendJsonError(response, 404, "not found")
    return
  }
  if (!isHostAllowed(request, state.allowedHostnames)) {
    sendJsonError(response, 403, "forbidden host")
    return
  }
  if (
    !isOriginAllowed(request, secure, state.extraOrigins, state.behindProxy, state.allowedHostnames)
  ) {
    sendJsonError(response, 403, "forbidden origin")
    return
  }
  const auth = await authenticate(request, state.authConfig, state.env)
  if ("response" in auth) {
    await sendWebResponse(response, auth.response, acceptEncodingOf(request))
    return
  }
  const authInfo = auth.authInfo
  if (url.pathname === "/metrics") {
    await handleMetricsRequest(state, response, method, authInfo)
    return
  }
  if (url.pathname === "/admin/reload") {
    handleAdminReloadRequest(response, method, authInfo, reload)
    return
  }
  await handleMcpRequest(state, request, response, method, authInfo)
}

function createRequestHandler(
  state: HttpServerContext,
  lifecycle: HttpLifecycle,
  reload: () => ReloadReport,
): (request: IncomingMessage, response: ServerResponse) => void {
  return (request: IncomingMessage, response: ServerResponse): void => {
    if (lifecycle.closing) {
      sendJsonError(response, 503, "server is draining", { connection: "close" })
      return
    }
    lifecycle.activeRequests += 1
    void routeRequest(state, request, response, reload)
      .catch((error: unknown) => {
        warn(`HTTP request failed: ${describe(error)}`)
        if (!response.headersSent) {
          sendJsonError(response, 500, "internal error")
        } else {
          response.end()
        }
      })
      .finally(() => {
        lifecycle.activeRequests -= 1
        if (lifecycle.activeRequests === 0) {
          for (const resolve of lifecycle.idleWaiters.splice(0)) {
            resolve()
          }
        }
      })
  }
}

async function listenHttpServer(
  state: HttpServerContext,
  handler: (request: IncomingMessage, response: ServerResponse) => void,
  port: number,
): Promise<Server> {
  const tls = state.tls
  try {
    const server =
      tls === undefined
        ? createHttpServer(handler)
        : createHttpsServer(
            {
              key: tls.key,
              cert: tls.cert,
              ...(tls.ca === undefined ? {} : { ca: tls.ca }),
              minVersion: tls.minVersion ?? "TLSv1.2",
              ...(tls.ciphers === undefined ? {} : { ciphers: tls.ciphers }),
            },
            handler,
          )
    server.requestTimeout = 0
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(port, state.host, () => resolve())
    })
    return server
  } catch (error) {
    await state.modernHandler?.close().catch(() => undefined)
    await state.runtime.close().catch(() => undefined)
    throw error
  }
}

async function drainActiveRequests(lifecycle: HttpLifecycle): Promise<void> {
  if (lifecycle.activeRequests === 0) {
    return
  }
  await Promise.race([
    new Promise<void>((resolve) => lifecycle.idleWaiters.push(resolve)),
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 10_000)
      timer.unref()
    }),
  ])
}

async function closeHttpServer(
  state: HttpServerContext,
  server: Server,
  lifecycle: HttpLifecycle,
): Promise<void> {
  lifecycle.closing = true
  // F13 graceful drain: let in-flight requests finish within a bound before closing sockets.
  await drainActiveRequests(lifecycle)
  for (const [sessionId, session] of state.legacySessions) {
    state.subscriptions.clearLegacy(sessionId)
    await session.transport.close().catch(() => undefined)
  }
  state.legacySessions.clear()
  await state.modernHandler?.close()
  await new Promise<void>((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
  await state.options.onClose?.()
  await state.runtime.close()
}

export async function startHttpServer(options: HttpServerOptions = {}): Promise<HttpServerHandle> {
  const sourceEnv = options.env ?? process.env
  const initial = await resolveInitialHttpConfig(options, sourceEnv)
  const metrics = options.metrics ?? new Metrics()
  const runtime = await bootstrapHttpRuntime(options, sourceEnv, metrics)
  const state = createHttpContext(options, initial, runtime, metrics)
  state.modernHandler = createModernHandler(state)
  const reload = (): ReloadReport => reloadHttpServer(state)
  const lifecycle: HttpLifecycle = { closing: false, activeRequests: 0, idleWaiters: [] }
  const handler = createRequestHandler(state, lifecycle, reload)
  const server = await listenHttpServer(state, handler, initial.port)
  const address = server.address() as AddressInfo
  const boundHost =
    state.host.includes(":") && !state.host.startsWith("[") ? `[${state.host}]` : state.host
  const scheme = state.tls === undefined ? "http" : "https"
  const url = `${scheme}://${boundHost}:${address.port}`
  void runtime.maintenance.runNow()
  runtime.maintenance.start()
  return {
    url,
    host: state.host,
    port: address.port,
    metrics,
    graph: state.graph,
    reload,
    close: async (): Promise<void> => {
      await closeHttpServer(state, server, lifecycle)
    },
  }
}

/** Start the Streamable HTTP server from the environment (`server-noonien --transport streamable-http`). */
export async function runHttpServer(
  env: NodeJS.ProcessEnv = process.env,
): Promise<HttpServerHandle> {
  const handle = await startHttpServer({ env })
  const onReload = (): void => {
    try {
      const report = handle.reload()
      warn(
        `configuration reloaded (profile ${report.profile}, auth ${report.auth}, ` +
          `${report.allowedOrigins.length} allowed origin(s))`,
      )
    } catch (error) {
      warn(`config reload failed: ${describe(error)}`)
    }
  }
  process.on("SIGHUP", onReload)
  let removeShutdownSignals: (() => void) | undefined
  const close = async (): Promise<void> => {
    removeShutdownSignals?.()
    process.off("SIGHUP", onReload)
    await handle.close()
  }
  removeShutdownSignals = installShutdownSignals({
    close,
    onError: (error) => warn(`shutdown failed: ${describe(error)}`),
  })
  warn(`memory MCP server listening on ${handle.url}/mcp`)
  return {
    ...handle,
    close,
  }
}
