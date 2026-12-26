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
import { SubscriptionRegistry } from "./subscriptions.js"
import { tlsPolicyFromEnv } from "./tls-policy.js"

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
        throw new Error(
          `NOONIEN_HTTP_ALLOWED_ORIGINS has an invalid origin ${JSON.stringify(entry)}`,
        )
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
        throw new Error(
          `NOONIEN_HTTP_ALLOWED_ORIGINS has an invalid origin ${JSON.stringify(entry)}`,
        )
      }
      return url.origin
    }),
  )
}

interface LegacySession {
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
  const allowInsecure = parseFlag(
    env["NOONIEN_HTTP_ALLOW_INSECURE"],
    false,
    "NOONIEN_HTTP_ALLOW_INSECURE",
  )
  if (isLoopbackHost(host)) {
    return
  }
  if (authMode === "off") {
    if (allowInsecure) {
      return
    }
    throw new Error(
      reload
        ? "refusing to reload auth mode off on a non-loopback host without NOONIEN_HTTP_ALLOW_INSECURE=true"
        : `refusing to bind HTTP to non-loopback host ${host} without authentication; ` +
            "set NOONIEN_AUTH or NOONIEN_HTTP_ALLOW_INSECURE=true",
    )
  }
  if (tls === undefined && !behindProxy) {
    throw new Error(
      `refusing to serve authenticated HTTP (auth=${authMode}) to non-loopback host ${host} ` +
        "over plain HTTP; configure HTTP TLS or set NOONIEN_HTTP_BEHIND_PROXY=true behind a trusted TLS-terminating proxy",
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
  const certPath = nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_CERT"])
  const keyPath = nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_KEY"])
  if (certPath === undefined && keyPath === undefined) {
    return undefined
  }
  if (certPath === undefined || keyPath === undefined) {
    throw new Error("NOONIEN_HTTP_TLS_CERT and NOONIEN_HTTP_TLS_KEY must both be set")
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
  const policy = tlsPolicyFromEnv(env, "NOONIEN_HTTP_TLS")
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

function tlsBindSignature(env: NodeJS.ProcessEnv): string {
  return JSON.stringify([
    nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_CERT"]) ?? "",
    nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_KEY"]) ?? "",
    nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_CA"]) ?? "",
    nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_MIN_VERSION"]) ?? "TLSv1.2",
    nonEmptyTrimmed(env["NOONIEN_HTTP_TLS_CIPHERS"]) ?? "",
  ])
}

function assertHttpBindUnchanged(
  options: HttpServerOptions,
  initial: { readonly host: string; readonly port: number; readonly tls: string | undefined },
  nextEnv: NodeJS.ProcessEnv,
): void {
  const changed: string[] = []
  if (options.host === undefined) {
    const nextHost = nonEmptyTrimmed(nextEnv["NOONIEN_HTTP_HOST"]) ?? HTTP_DEFAULT_HOST
    if (nextHost !== initial.host) {
      changed.push("http.host")
    }
  }
  if (options.port === undefined) {
    const rawNextPort = nonEmptyTrimmed(nextEnv["NOONIEN_HTTP_PORT"])
    const nextPort = rawNextPort === undefined ? HTTP_DEFAULT_PORT : Number(rawNextPort)
    if (!Number.isInteger(nextPort) || nextPort < 0 || nextPort > 65535) {
      throw new Error(
        `NOONIEN_HTTP_PORT must be a port number, got ${nextEnv["NOONIEN_HTTP_PORT"]}`,
      )
    }
    if (nextPort !== initial.port) {
      changed.push("http.port")
    }
  }
  if (options.tls === undefined && tlsBindSignature(nextEnv) !== initial.tls) {
    changed.push("http.tls")
  }
  if (changed.length > 0) {
    throw new Error(
      `configuration reload cannot change ${changed.join(", ")}; restart the process to apply`,
    )
  }
}

const MAX_OPERATION_SESSION_LENGTH = 256

/** Validate an optional client session hint before stamping it on operations. */
function operationSessionId(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined
  }
  const trimmed = nonEmptyTrimmed(value)
  if (
    trimmed === undefined ||
    trimmed.length > MAX_OPERATION_SESSION_LENGTH ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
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

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: encoding negotiation parses quality values and wildcards
function acceptsEncoding(header: string | undefined, encoding: string): boolean {
  if (header === undefined) {
    return false
  }
  let explicit: number | undefined
  let wildcard: number | undefined
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";")
    const name = rawName?.trim()
    if (name !== encoding && name !== "*") {
      continue
    }
    let quality = 1
    for (const param of params) {
      const [key, value] = param.split("=")
      if (key?.trim() === "q") {
        const parsed = Number((value ?? "").trim())
        quality = Number.isFinite(parsed) ? parsed : 0
      }
    }
    if (name === encoding) {
      explicit = Math.max(explicit ?? -1, quality)
    } else {
      wildcard = Math.max(wildcard ?? -1, quality)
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

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: response send negotiates JSON compression, streaming and plain bodies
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
  if (canStreamCompress && web.body !== null) {
    const br = acceptsEncoding(acceptEncoding, "br")
    const gzip = acceptsEncoding(acceptEncoding, "gzip")
    if (br || gzip) {
      response.statusCode = web.status
      copyWebHeaders(response, web, new Set(["content-length", "content-encoding"]))
      const encoding = br ? "br" : "gzip"
      response.setHeader("content-encoding", encoding)
      const vary = web.headers.get("vary")
      response.setHeader("vary", vary === null ? "accept-encoding" : `${vary}, accept-encoding`)
      const abort = new AbortController()
      const onClose = (): void => abort.abort()
      response.once("close", onClose)
      try {
        await pipeline(
          Readable.fromWeb(web.body as Parameters<typeof Readable.fromWeb>[0]),
          br ? createBrotliCompress() : createGzip(),
          response,
          { signal: abort.signal },
        )
      } catch {
        // Client hung up mid-stream.
      } finally {
        response.off("close", onClose)
      }
      return
    }
  }
  let bodyBuffer: Buffer | undefined
  let encoding: string | undefined
  if (canCompress && web.body !== null) {
    const reader = web.body.getReader()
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
    const combined = Buffer.concat(chunks)
    if (total >= COMPRESS_MIN_BYTES) {
      const br = acceptsEncoding(acceptEncoding, "br")
      const gzip = acceptsEncoding(acceptEncoding, "gzip")
      if (br || gzip) {
        encoding = br ? "br" : "gzip"
        bodyBuffer = br ? await brotliAsync(combined) : await gzipAsync(combined)
      }
    }
    if (bodyBuffer === undefined) {
      bodyBuffer = combined
    }
  }
  response.statusCode = web.status
  copyWebHeaders(response, web)
  if (bodyBuffer !== undefined) {
    if (encoding !== undefined) {
      response.setHeader("content-encoding", encoding)
      response.setHeader("content-length", String(bodyBuffer.byteLength))
      const vary = web.headers.get("vary")
      response.setHeader("vary", vary === null ? "accept-encoding" : `${vary}, accept-encoding`)
    }
    response.end(bodyBuffer)
    return
  }
  if (web.body === null) {
    response.end()
    return
  }
  const reader = web.body.getReader()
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

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: HTTP server setup wires auth, routes, metrics and lifecycle
export async function startHttpServer(options: HttpServerOptions = {}): Promise<HttpServerHandle> {
  const sourceEnv = options.env ?? process.env
  migrateLegacySettings(sourceEnv, { allowDefaultPath: sourceEnv["XDG_CONFIG_HOME"] !== undefined })
  let env = effectiveEnv(sourceEnv)
  const host = options.host ?? nonEmptyTrimmed(env["NOONIEN_HTTP_HOST"]) ?? HTTP_DEFAULT_HOST
  const rawPort = nonEmptyTrimmed(env["NOONIEN_HTTP_PORT"])
  const port = options.port ?? (rawPort === undefined ? HTTP_DEFAULT_PORT : Number(rawPort))
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`NOONIEN_HTTP_PORT must be a port number, got ${env["NOONIEN_HTTP_PORT"]}`)
  }
  const initialBind = {
    host,
    port,
    tls: options.tls === undefined ? tlsBindSignature(env) : undefined,
  }
  const tls = options.tls ?? (await loadHttpTls(env))
  const envBehindProxy = parseFlag(
    env["NOONIEN_HTTP_BEHIND_PROXY"],
    false,
    "NOONIEN_HTTP_BEHIND_PROXY",
  )
  let behindProxy = options.behindProxy === true || envBehindProxy
  let authConfig = options.auth ?? loadAuthConfig(env)
  let profileState = profileFromEnv(env)
  assertHttpExposure(host, authConfig.mode, tls, behindProxy, env)
  let extraOrigins = parseAllowedOrigins(env)
  let allowedHostnames = hostnameAllowlist(host, extraOrigins)
  let currentLimits = serverLimitsFromEnv(env)
  const metrics = options.metrics ?? new Metrics()
  const runtime = await bootstrapRuntime({
    env: sourceEnv,
    ...(options.graph === undefined ? {} : { graph: options.graph }),
    metrics,
    lock: true,
    startMaintenance: false,
  })
  const activeGraph = runtime.graph
  const config = runtime.config
  env = runtime.env
  const scopedMetrics = metrics.withDefaults({ scope: config.scope })
  const sharedSubscriptions = new SubscriptionRegistry()
  const subscriptionDispatcher = createResourceDispatcher(activeGraph)
  sharedSubscriptions.setValidator((uri) => {
    if (subscriptionDispatcher.resolve(uri) === undefined) {
      throw new Error(`unknown resource URI ${JSON.stringify(uri)}`)
    }
  })
  const sharedLimiter = new CallRateLimiter(currentLimits)
  const bus = new InMemoryServerEventBus((error) => warn(describe(error)))
  const legacySessions = new Map<string, LegacySession>()
  const modernSessionIds = new WeakMap<Request, string>()
  let modernHandler: McpHttpHandler | undefined
  let metricsCache:
    | {
        readonly view: GraphView
        readonly at: number
        readonly health: MemoryHealth
        readonly quota: QuotaUsage
      }
    | undefined

  const sdkLogger = {
    warn: (...args: unknown[]) => warn(args.map((arg) => String(arg)).join(" ")),
    debug: () => undefined,
  }
  const asNodeRequest = (request: IncomingMessage): NodeIncomingMessageLike =>
    request as unknown as NodeIncomingMessageLike
  const legacyNotify = (uri: string): void => {
    modernHandler?.notify.resourceUpdated(uri)
    for (const [sessionId, session] of legacySessions) {
      if (!sharedSubscriptions.hasLegacySubscription(sessionId, uri)) {
        continue
      }
      void session.server.server.sendResourceUpdated({ uri }).catch(() => undefined)
    }
  }

  const registerLegacySession = (id: string, session: LegacySession): void => {
    legacySessions.set(id, session)
    while (legacySessions.size > MAX_LEGACY_SESSIONS) {
      const oldest = legacySessions.keys().next().value
      if (oldest === undefined) {
        break
      }
      const evicted = legacySessions.get(oldest)
      legacySessions.delete(oldest)
      sharedSubscriptions.clearLegacy(oldest)
      if (evicted !== undefined) {
        void evicted.transport.close().catch(() => undefined)
      }
    }
  }

  const effectiveFor = (authInfo: AuthInfo): readonly string[] =>
    effectiveTools({
      registered: ALL_TOOLS,
      profile: profileState.profile,
      customTools: profileState.customTools,
      scopes: authInfo.scopes,
    })

  const readAllowedFor = (authInfo: AuthInfo): boolean =>
    authInfo.scopes.includes("memory:read") || authConfig.mode === "off"

  const policyKeyFor = (authInfo: AuthInfo): string =>
    [
      authConfig.mode,
      profileState.profile ?? "",
      (profileState.customTools ?? []).join(","),
      [...authInfo.scopes].sort().join(","),
    ].join("|")

  /** Refresh a legacy session's exposed tools and read permission from its current token. */
  const refreshSessionPolicy = (
    session: LegacySession,
    authInfo: AuthInfo,
    optionsToApply: { readonly force?: boolean; readonly notify?: boolean } = {},
  ): void => {
    const key = policyKeyFor(authInfo)
    const changed = optionsToApply.force === true || session.policyKey !== key
    session.authInfo = authInfo
    session.policyKey = key
    if (changed) {
      applyToolProfile(session.server, effectiveFor(authInfo))
      if (optionsToApply.notify !== false) {
        session.server.sendToolListChanged()
      }
    }
    updateMemoryServerReadAllowed(session.server, readAllowedFor(authInfo))
  }

  const resolveModernSession = async (request: Request | undefined): Promise<string> => {
    const header = operationSessionId(request?.headers.get("x-noonien-session"))
    if (header !== undefined) {
      return header
    }
    if (request === undefined) {
      return randomUUID()
    }
    const mapped = modernSessionIds.get(request)
    if (mapped !== undefined) {
      return mapped
    }
    return (await modernSessionFromBody(request)) ?? randomUUID()
  }

  const makeServer = async (
    ctx: McpRequestContext,
    sessionOverride?: string,
  ): Promise<McpServer> => {
    const authInfo = ctx.authInfo ?? anonymousAuthInfo()
    const tools = effectiveFor(authInfo)
    const sessionId =
      sessionOverride ??
      (ctx.era === "legacy" ? randomUUID() : await resolveModernSession(ctx.requestInfo))
    const createStarted = performance.now()
    const server = createMemoryServer(activeGraph, PACKAGE, {
      subscriptions: sharedSubscriptions,
      actor: httpActor(subjectOf(authInfo)),
      session: sessionId,
      tools,
      toolsListChanged: true,
      legacy: ctx.era === "legacy",
      readAllowed: readAllowedFor(authInfo),
      metrics: scopedMetrics,
      scope: config.scope,
      limits: currentLimits,
      rateLimiter: sharedLimiter,
      notifyResourceUpdated: legacyNotify,
      ...(ctx.era === "legacy" && sessionOverride !== undefined
        ? { subscriptionOwner: sessionOverride }
        : {}),
      logger: sdkLogger,
    })
    scopedMetrics.counter(
      "noonien_mcp_server_create_total",
      "MCP server instances created for HTTP requests",
    )
    scopedMetrics.gauge(
      "noonien_mcp_server_create_seconds",
      "Duration of the last per-request MCP server creation",
      (performance.now() - createStarted) / 1000,
    )
    return server
  }

  modernHandler = createMcpHandler(makeServer, {
    legacy: "reject",
    bus,
    maxRequestBodySize: SDK_BODY_LIMIT,
    onerror: (error) => warn(describe(error)),
    logger: sdkLogger,
  })

  /** Re-read the configuration file and apply the reloadable, non-bind policy. */
  const reload = (): ReloadReport => {
    return runtime.reload((nextEnv) => {
      assertHttpBindUnchanged(options, initialBind, nextEnv)
      const nextAuth = options.auth ?? loadAuthConfig(nextEnv)
      const nextEnvBehindProxy = parseFlag(
        nextEnv["NOONIEN_HTTP_BEHIND_PROXY"],
        false,
        "NOONIEN_HTTP_BEHIND_PROXY",
      )
      const nextBehindProxy = options.behindProxy === true || nextEnvBehindProxy
      assertHttpExposure(host, nextAuth.mode, tls, nextBehindProxy, nextEnv, true)
      const nextProfile = profileFromEnv(nextEnv)
      const nextLimits = serverLimitsFromEnv(nextEnv)
      const nextOrigins = parseAllowedOrigins(nextEnv)
      env = nextEnv
      behindProxy = nextBehindProxy
      authConfig = nextAuth
      profileState = nextProfile
      currentLimits = nextLimits
      extraOrigins = nextOrigins
      allowedHostnames = hostnameAllowlist(host, nextOrigins)
      sharedLimiter.updateLimits(nextLimits)
      for (const session of legacySessions.values()) {
        refreshSessionPolicy(session, session.authInfo, { force: true })
        updateMemoryServerLimits(session.server, nextLimits)
      }
      modernHandler?.notify.toolsChanged()
      return {
        profile: profileState.profile ?? "full",
        tools: profileState.customTools ?? null,
        limits: nextLimits,
        auth: nextAuth.mode,
        allowedOrigins: [...nextOrigins],
      }
    })
  }

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: maps HTTP write headers onto one or many JSON-RPC tool calls
  const applyWriteHeaders = async (
    web: Request,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<Request | undefined> => {
    if (web.method !== "POST") {
      return web
    }
    const idempotencyHeader =
      request.headers["idempotency-key"] ?? request.headers["x-idempotency-key"]
    const idempotencyKey = nonEmptyTrimmed(
      Array.isArray(idempotencyHeader) ? idempotencyHeader[0] : idempotencyHeader,
    )
    const dryHeader = request.headers["x-dry-run"] ?? request.headers["dry-run"]
    const dryValue = Array.isArray(dryHeader) ? dryHeader[0] : dryHeader
    let dryRun = false
    if (dryValue !== undefined) {
      try {
        dryRun = parseFlag(dryValue, false, "dry-run")
      } catch (error) {
        sendJsonError(response, 400, describe(error))
        return undefined
      }
    }
    if (idempotencyKey === undefined && !dryRun) {
      return web
    }
    try {
      const message = (await web.clone().json()) as unknown
      // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: decorates each JSON-RPC call with the write headers
      const decorate = (entry: unknown): unknown => {
        if (!isRecord(entry)) {
          return entry
        }
        const record = entry as {
          method?: unknown
          params?: { name?: unknown; arguments?: Record<string, unknown> } | undefined
        }
        if (record.method !== "tools/call" || record.params?.name === undefined) {
          return entry
        }
        const args =
          typeof record.params.arguments === "object" &&
          record.params.arguments !== null &&
          !Array.isArray(record.params.arguments)
            ? { ...record.params.arguments }
            : {}
        if (
          idempotencyKey !== undefined &&
          idempotencyKey !== "" &&
          args["idempotencyKey"] === undefined &&
          args["idempotency_key"] === undefined
        ) {
          args["idempotencyKey"] = idempotencyKey
        }
        if (dryRun && args["dryRun"] === undefined) {
          args["dryRun"] = true
        }
        return { ...record, params: { ...record.params, arguments: args } }
      }
      const body = Array.isArray(message) ? message.map(decorate) : decorate(message)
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

  const routeRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: request router serves admin, metrics and MCP transports
  ): Promise<void> => {
    response.on("error", () => undefined)
    request.on("error", () => undefined)
    const method = request.method ?? "GET"
    const url = new URL(request.url ?? "/", "http://localhost")
    const secure = tls !== undefined
    if (
      url.pathname !== "/mcp" &&
      url.pathname !== "/metrics" &&
      url.pathname !== "/admin/reload"
    ) {
      sendJsonError(response, 404, "not found")
      return
    }
    if (!isHostAllowed(request, allowedHostnames)) {
      sendJsonError(response, 403, "forbidden host")
      return
    }
    if (!isOriginAllowed(request, secure, extraOrigins, behindProxy, allowedHostnames)) {
      sendJsonError(response, 403, "forbidden origin")
      return
    }
    const auth = await authenticate(request, authConfig, env)
    if ("response" in auth) {
      await sendWebResponse(response, auth.response, acceptEncodingOf(request))
      return
    }
    const authInfo = auth.authInfo
    if (url.pathname === "/metrics") {
      if (method !== "GET" && method !== "HEAD") {
        sendJsonError(response, 405, "method not allowed")
        return
      }
      if (!authInfo.scopes.includes("memory:read")) {
        sendJsonError(response, 403, "memory:read scope required")
        return
      }
      try {
        const view = await activeGraph.readView()
        const now = Date.now()
        let cached = metricsCache
        if (
          cached === undefined ||
          cached.view.ops !== view.ops ||
          now - cached.at >= HEALTH_METRICS_TTL_MS
        ) {
          const { health, quota } = await diagnosticsFor(activeGraph, { view })
          cached = { view, at: now, health, quota }
          metricsCache = cached
        }
        const { health, quota } = cached
        publishOperationalMetrics(metrics, health, quota, config.scope)
      } catch {
        // Metrics stay available even when a health read fails transiently.
      }
      response.writeHead(200, { "content-type": "text/plain; version=0.0.4; charset=utf-8" })
      response.end(metrics.render())
      return
    }
    if (url.pathname === "/admin/reload") {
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
      return
    }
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
        maxRequestBodySize: currentLimits.maxPayloadBytes,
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
    if (!legacy) {
      // Track modern subscriptions/listen filters and the session hint before
      // createMcpHandler consumes the request body.
      let cleanupUriId: string | undefined
      if (method === "POST") {
        try {
          const clone = web.clone()
          const message = (await clone.json()) as {
            id?: string | number
            method?: unknown
            params?: {
              notifications?: { resourceSubscriptions?: unknown }
              _meta?: Record<string, unknown>
            }
          }
          const headerSession = operationSessionId(web.headers.get("x-noonien-session"))
          const metaSession = operationSessionId(message.params?._meta?.["io.noonien/session"])
          if (headerSession === undefined && metaSession !== undefined) {
            modernSessionIds.set(web, metaSession)
          }
          if (message.method === "subscriptions/listen") {
            if (!readAllowedFor(authInfo)) {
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
              return
            }
            const requested = message.params?.notifications?.resourceSubscriptions
            if (Array.isArray(requested) && requested.every((entry) => typeof entry === "string")) {
              // Request ids are only unique per connection; HTTP listeners from
              // different clients may reuse one, so use a fresh registry key.
              const id = randomUUID()
              try {
                sharedSubscriptions.addModernStream(id, requested as string[])
                cleanupUriId = id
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
                return
              }
            }
          }
        } catch {
          // Not JSON: let the SDK answer its own parse error.
        }
      }
      if (modernHandler === undefined) {
        sendJsonError(response, 503, "server unavailable")
        return
      }
      try {
        const result = await modernHandler.fetch(web, { authInfo })
        await sendWebResponse(response, result, acceptEncodingOf(request))
      } finally {
        if (cleanupUriId !== undefined) {
          sharedSubscriptions.removeModernStream(cleanupUriId)
        }
      }
      return
    }
    const requestIds = await jsonRpcRequestIds(web)
    const bindLegacyAbort = (transport: WebStandardStreamableHTTPServerTransport): (() => void) => {
      if (requestIds.length === 0) {
        return () => undefined
      }
      const onAbort = (): void => {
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
      if (web.signal.aborted) {
        onAbort()
        return () => undefined
      }
      web.signal.addEventListener("abort", onAbort, { once: true })
      return () => web.signal.removeEventListener("abort", onAbort)
    }
    const sessionHeader = request.headers["mcp-session-id"]
    const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader
    if (typeof sessionId === "string" && sessionId !== "") {
      const existing = legacySessions.get(sessionId)
      if (existing === undefined) {
        sendJsonError(response, 404, "unknown session")
        return
      }
      if (subjectOf(existing.authInfo) !== subjectOf(authInfo)) {
        sendJsonError(response, 403, "session belongs to another authenticated subject")
        return
      }
      refreshSessionPolicy(existing, authInfo)
      const cleanupAbort = bindLegacyAbort(existing.transport)
      try {
        const result = await existing.transport.handleRequest(web, { authInfo })
        if (!web.signal.aborted) {
          await sendWebResponse(response, result, acceptEncodingOf(request))
        }
      } finally {
        cleanupAbort()
      }
      return
    }
    if (method !== "POST") {
      sendJsonError(response, 400, "missing mcp-session-id header")
      return
    }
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
          registerLegacySession(id, session)
        }
      },
      onsessionclosed: (id) => {
        sharedSubscriptions.clearLegacy(id)
        legacySessions.delete(id)
      },
    })
    const server = await makeServer({ era: "legacy", authInfo }, pendingSessionId)
    session = { server, transport, authInfo, policyKey: policyKeyFor(authInfo) }
    await server.connect(transport)
    const cleanupAbort = bindLegacyAbort(transport)
    try {
      const result = await transport.handleRequest(web, { authInfo })
      if (!web.signal.aborted) {
        await sendWebResponse(response, result, acceptEncodingOf(request))
      }
    } finally {
      cleanupAbort()
    }
  }

  let closing = false
  let activeRequests = 0
  const idleWaiters: (() => void)[] = []
  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    if (closing) {
      sendJsonError(response, 503, "server is draining", { connection: "close" })
      return
    }
    activeRequests += 1
    void routeRequest(request, response)
      .catch((error: unknown) => {
        warn(`HTTP request failed: ${describe(error)}`)
        if (!response.headersSent) {
          sendJsonError(response, 500, "internal error")
        } else {
          response.end()
        }
      })
      .finally(() => {
        activeRequests -= 1
        if (activeRequests === 0) {
          for (const resolve of idleWaiters.splice(0)) {
            resolve()
          }
        }
      })
  }
  let server: Server
  try {
    server =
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
      server.listen(port, host, () => resolve())
    })
  } catch (error) {
    await modernHandler?.close().catch(() => undefined)
    await runtime.close().catch(() => undefined)
    throw error
  }
  const address = server.address() as AddressInfo
  const boundHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host
  const scheme = tls === undefined ? "http" : "https"
  const url = `${scheme}://${boundHost}:${address.port}`
  void runtime.maintenance.runNow()
  runtime.maintenance.start()
  return {
    url,
    host,
    port: address.port,
    metrics,
    graph: activeGraph,
    reload,
    close: async (): Promise<void> => {
      closing = true
      // F13 graceful drain: let in-flight requests finish within a bound before closing sockets.
      if (activeRequests > 0) {
        await Promise.race([
          new Promise<void>((resolve) => idleWaiters.push(resolve)),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 10_000)
            timer.unref()
          }),
        ])
      }
      for (const [sessionId, session] of legacySessions) {
        sharedSubscriptions.clearLegacy(sessionId)
        await session.transport.close().catch(() => undefined)
      }
      legacySessions.clear()
      await modernHandler?.close()
      await new Promise<void>((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
      await options.onClose?.()
      await runtime.close()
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
  warn(`memory MCP server listening on ${handle.url}/mcp`)
  return {
    ...handle,
    close: async (): Promise<void> => {
      process.off("SIGHUP", onReload)
      await handle.close()
    },
  }
}
