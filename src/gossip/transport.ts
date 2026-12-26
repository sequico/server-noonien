// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createHash } from "node:crypto"
import type { IncomingMessage } from "node:http"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { Readable } from "node:stream"
import { createGunzip } from "node:zlib"
import { describe } from "../errors.js"
import { createOperationStreamDecoder, decodeOperations, encodeOperation } from "../graph/codec.js"
import { maxGeneration, type Operation } from "../graph/operations.js"
import {
  BoundedBodyError,
  type BoundedBodyOptions,
  type BoundedBodyResult,
  readBoundedBody,
} from "../http-util.js"
import type { Metrics } from "../metrics.js"
import { shardName } from "../sync/backend.js"
import {
  type DigestDto,
  DigestSchema,
  MAX_WIRE_BYTES,
  MembershipSchema,
  type PeerInfoDto,
  PeerInfoSchema,
  ReceiveResultSchema,
  type ShardSummaryDto,
  ShardsSchema,
} from "./protocol.js"
import { headerValue, type ShardSnapshotManifest, snapshotManifestFromHeaders } from "./snapshot.js"
import type { PeerEntry } from "./types.js"

/** Counter names the daemon reads back; defined once so a rename cannot drift. */
export const BYTES_SENT_METRIC = "noonien_gossip_bytes_sent_total"
export const BYTES_RECEIVED_METRIC = "noonien_gossip_bytes_received_total"

/** Maximum size of one pushed batch; a larger delta is sent in several requests. */
const MAX_PUSH_BYTES = 8 * 1024 * 1024

/**
 * Maximum size of a single operation. The server caps a request body at
 * {@link MAX_WIRE_BYTES}, so a larger operation can never be pushed — fail with its
 * id instead of retrying it forever.
 */
const MAX_OPERATION_BYTES = MAX_WIRE_BYTES

/** Maximum size of a peer response the client will buffer before giving up. */
const MAX_RESPONSE_BYTES = MAX_WIRE_BYTES

/**
 * Bytes of one `/shards/{node}/ops` page. A shard larger than this is pulled in
 * several bounded requests, so a fresh peer can still catch up on a shard bigger
 * than the response cap. It never exceeds a single operation, so a page always makes
 * progress.
 */
const OPS_PAGE_BYTES = MAX_WIRE_BYTES

/**
 * Raised when a peer could not be reached at all (connection refused, DNS
 * failure, timeout, broken stream). Only these count against a peer's
 * liveness; an HTTP status, a schema mismatch or a rejected push prove the peer
 * is up and must not be mistaken for an unreachable node.
 */
export class UnreachableError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "UnreachableError"
  }
}

/** Client-side TLS material for talking to a peer. */
export interface ClientTls {
  readonly key: Buffer
  readonly cert: Buffer
  readonly ca: Buffer | undefined
  readonly rejectUnauthorized: boolean
  readonly minVersion?: "TLSv1.2" | "TLSv1.3" | undefined
  readonly ciphers?: string | undefined
}

/**
 * The local node's identity a transport announces on every request, so the peer's
 * server can mark a known peer alive when mTLS names it (and read its version), and
 * offer the host the request came from as a discovery candidate when it does not know
 * this node yet. A header never becomes a membership entry: only the candidate's own
 * `/info` answer does.
 */
export interface Announce {
  readonly node: string
  readonly address: string
  readonly version: number
}

/** A verified exact snapshot of a shard fetched from a peer. */
export interface FetchedSnapshot {
  readonly generation: number
  readonly maxSeq: number
  readonly sha256: string
  readonly length: number
  readonly manifest?: ShardSnapshotManifest | undefined
  readonly ops: readonly Operation[]
}

/** The operations the sync algorithm needs from one peer. */
export interface PeerTransport {
  readonly address: string
  info(): Promise<PeerInfoDto>
  membership(): Promise<readonly PeerEntry[]>
  shards(scope?: string): Promise<ShardSummaryDto[]>
  /** The peer's compact shard digest; only called when it advertises the capability. */
  digest(scope?: string): Promise<DigestDto>
  /** The shard summaries of the given digest buckets, in one call. */
  digestBuckets(indexes: readonly number[], scope?: string): Promise<ShardSummaryDto[]>
  opsAfter(node: string, afterSeq: number, scope?: string): Promise<Operation[]>
  pushOps(node: string, ops: readonly Operation[], scope?: string): Promise<void>
  /** F32: fetch one content-addressed blob; bytes are verified by the caller. */
  blob?(hash: string, scope?: string): Promise<Uint8Array>
  /** F36: a verified exact snapshot of a shard, when the peer serves one. */
  snapshot?(node: string, scope?: string): Promise<FetchedSnapshot>
}

/** Append the optional F5 `?scope=` query parameter to a route path. */
function scopedPath(path: string, scope: string | undefined): string {
  if (scope === undefined || scope === "default") {
    return path
  }
  return `${path}${path.includes("?") ? "&" : "?"}scope=${encodeURIComponent(scope)}`
}

/** HTTP/JSON transport over TCP; TLS when client material is given. */
interface SnapshotPartial {
  bytes: Buffer
  total?: number | undefined
  generation?: string | undefined
  maxSeq?: string | undefined
  sha256?: string | undefined
  compressedSha?: string | undefined
  length?: string | undefined
  encoding?: string | undefined
}

const snapshotPartials = new Map<string, SnapshotPartial>()

interface SnapshotHeaderValues {
  readonly generation: string | undefined
  readonly maxSeq: string | undefined
  readonly expectedSha: string | undefined
  readonly compressedSha: string | undefined
  readonly expectedLength: string | undefined
  readonly encoding: string | undefined
  readonly rangeStart: number | undefined
  readonly rangeTotal: number | undefined
  readonly contentLength: number
}

interface SnapshotDecodeAccumulator {
  length: number
  exceeded: boolean
  readonly hash: ReturnType<typeof createHash>
  readonly decoder: ReturnType<typeof createOperationStreamDecoder>
}

interface SnapshotRetry {
  readonly kind: "retry"
}

interface SnapshotSuccess {
  readonly kind: "snapshot"
  readonly snapshot: FetchedSnapshot
}

type SnapshotAttemptResult = SnapshotRetry | SnapshotSuccess

function snapshotContentRange(header: string | undefined): {
  readonly start: number | undefined
  readonly total: number | undefined
} {
  if (header === undefined) {
    return { start: undefined, total: undefined }
  }
  const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(header)
  if (match?.[1] === undefined) {
    return { start: undefined, total: undefined }
  }
  const total = match[3] === undefined || match[3] === "*" ? undefined : Number(match[3])
  return { start: Number(match[1]), total }
}

function parseSnapshotHeaders(response: IncomingMessage): SnapshotHeaderValues {
  const header = (name: string): string | undefined => headerValue(response.headers, name)
  const range = snapshotContentRange(header("content-range"))
  return {
    generation: header("x-noonien-generation"),
    maxSeq: header("x-noonien-max-seq"),
    expectedSha: header("x-noonien-sha256"),
    compressedSha: header("x-noonien-compressed-sha256"),
    expectedLength: header("x-noonien-length"),
    encoding: header("x-noonien-encoding") ?? header("content-encoding"),
    rangeStart: range.start,
    rangeTotal: range.total,
    contentLength: Number(header("content-length") ?? "NaN"),
  }
}

function snapshotPartialMatches(
  resume: SnapshotPartial | undefined,
  headers: SnapshotHeaderValues,
): resume is SnapshotPartial {
  return (
    resume !== undefined &&
    resume.bytes.length > 0 &&
    resume.generation === headers.generation &&
    resume.maxSeq === headers.maxSeq &&
    resume.sha256 === headers.expectedSha &&
    resume.compressedSha === headers.compressedSha &&
    headers.rangeStart === resume.bytes.length &&
    (headers.rangeTotal === undefined ||
      resume.total === undefined ||
      headers.rangeTotal === resume.total)
  )
}

function snapshotTotal(headers: SnapshotHeaderValues): number | undefined {
  if (
    headers.rangeTotal !== undefined &&
    Number.isFinite(headers.rangeTotal) &&
    headers.rangeTotal > 0
  ) {
    return headers.rangeTotal
  }
  if (Number.isFinite(headers.contentLength) && headers.contentLength > 0) {
    return headers.contentLength
  }
  return undefined
}

function prepareSnapshotPartial(
  key: string,
  status: number,
  existing: SnapshotPartial | undefined,
  headers: SnapshotHeaderValues,
): SnapshotPartial | undefined {
  if (status === 206) {
    if (!snapshotPartialMatches(existing, headers)) {
      return undefined
    }
    return existing
  }
  const total = snapshotTotal(headers)
  const partial: SnapshotPartial = {
    bytes: Buffer.alloc(0),
    generation: headers.generation,
    maxSeq: headers.maxSeq,
    sha256: headers.expectedSha,
    compressedSha: headers.compressedSha,
    length: headers.expectedLength,
    encoding: headers.encoding,
    ...(total === undefined ? {} : { total }),
  }
  snapshotPartials.set(key, partial)
  return partial
}

async function collectSnapshotResponseChunks(
  response: IncomingMessage,
  chunks: Buffer[],
  startSize: number,
  maxResponseBytes: number,
  node: string,
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    let size = startSize
    response.on("data", (chunk: Buffer) => {
      size += chunk.byteLength
      if (size > maxResponseBytes) {
        response.destroy()
        reject(new Error(`snapshot of shard "${node}" exceeds the response limit`))
        return
      }
      chunks.push(chunk)
    })
    response.on("end", () => resolve())
    response.on("error", (error) => reject(error))
    response.on("aborted", () => reject(new Error("snapshot transfer interrupted")))
  })
}

function compressedChunksDigest(chunks: readonly Buffer[]): {
  readonly digest: string
  readonly bytes: number
} {
  const hash = createHash("sha256")
  let bytes = 0
  for (const chunk of chunks) {
    hash.update(chunk)
    bytes += chunk.byteLength
  }
  return { digest: hash.digest("hex"), bytes }
}

function checkSnapshotComplete(
  node: string,
  partial: SnapshotPartial,
  chunks: Buffer[],
  compressedBytes: number,
  key: string,
  attempt: number,
): "complete" | "retry" {
  const total = partial.total ?? compressedBytes
  if (compressedBytes >= total) {
    snapshotPartials.delete(key)
    return "complete"
  }
  partial.bytes = Buffer.concat(chunks)
  partial.total = total
  snapshotPartials.set(key, partial)
  if (attempt < 2) {
    return "retry"
  }
  snapshotPartials.delete(key)
  throw new Error(`snapshot of shard "${node}" ended early`)
}

function consumeSnapshotChunk(
  chunk: Uint8Array,
  state: SnapshotDecodeAccumulator,
  maxResponseBytes: number,
  node: string,
): void {
  state.length += chunk.byteLength
  if (state.length > maxResponseBytes) {
    state.exceeded = true
    throw new Error(`snapshot of shard "${node}" exceeds the decompressed limit`)
  }
  state.hash.update(chunk)
  state.decoder.write(chunk)
}

async function consumeGzipSnapshot(
  chunks: readonly Buffer[],
  state: SnapshotDecodeAccumulator,
  maxResponseBytes: number,
  node: string,
): Promise<void> {
  const source = Readable.from(chunks)
  const gunzip = createGunzip()
  source.on("error", (error) => gunzip.destroy(error))
  source.pipe(gunzip)
  try {
    for await (const chunk of gunzip) {
      consumeSnapshotChunk(
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array),
        state,
        maxResponseBytes,
        node,
      )
    }
  } catch {
    source.destroy()
    if (state.exceeded) {
      throw new Error(`snapshot of shard "${node}" exceeds the decompressed limit`)
    }
    throw new Error(`snapshot of shard "${node}" could not be decompressed`)
  } finally {
    source.destroy()
  }
}

async function decodeSnapshotPayload(
  node: string,
  chunks: readonly Buffer[],
  encoding: string | undefined,
  maxResponseBytes: number,
): Promise<{ readonly ops: Operation[]; readonly rawLength: number; readonly digest: string }> {
  const state: SnapshotDecodeAccumulator = {
    length: 0,
    exceeded: false,
    hash: createHash("sha256"),
    decoder: createOperationStreamDecoder(shardName(node)),
  }
  if (encoding === "gzip" || encoding === "x-gzip") {
    await consumeGzipSnapshot(chunks, state, maxResponseBytes, node)
  } else {
    for (const chunk of chunks) {
      consumeSnapshotChunk(chunk, state, maxResponseBytes, node)
    }
  }
  const ops = state.decoder.end()
  return { ops, rawLength: state.length, digest: state.hash.digest("hex") }
}

function verifySnapshotPayload(
  node: string,
  actual: string,
  rawLength: number,
  expectedSha: string | undefined,
  expectedLength: string | undefined,
): void {
  if (expectedSha !== undefined && expectedSha !== actual) {
    throw new Error(`snapshot of shard "${node}" failed its checksum`)
  }
  const uncompressedLength = Number(expectedLength ?? String(rawLength))
  if (Number.isFinite(uncompressedLength) && rawLength !== uncompressedLength) {
    throw new Error(`snapshot of shard "${node}" had an unexpected length`)
  }
}

function verifySnapshotOps(
  node: string,
  ops: readonly Operation[],
  maxSeq: string | undefined,
  generation: string | undefined,
): { readonly maxSeq: number; readonly generation: number } {
  const headerMaxSeq = Number(maxSeq ?? "-1")
  const headerGeneration = Number(generation ?? "0")
  const maxOpSeq = ops.reduce((max, op) => Math.max(max, op.seq), -1)
  if (maxOpSeq > headerMaxSeq) {
    throw new Error(
      `snapshot of shard "${node}" contains operations beyond its maxSeq ${headerMaxSeq}`,
    )
  }
  const actualGeneration = maxGeneration(ops)
  if (actualGeneration !== headerGeneration) {
    throw new Error(
      `snapshot of shard "${node}" generation ${headerGeneration} does not match its body (${actualGeneration})`,
    )
  }
  return { maxSeq: headerMaxSeq, generation: headerGeneration }
}

async function decodeSnapshotBody(
  response: IncomingMessage,
  node: string,
  scope: string | undefined,
  chunks: readonly Buffer[],
  headers: SnapshotHeaderValues,
  actualCompressed: string,
  compressedBytes: number,
  maxResponseBytes: number,
): Promise<FetchedSnapshot> {
  const {
    ops,
    rawLength,
    digest: actual,
  } = await decodeSnapshotPayload(node, chunks, headers.encoding, maxResponseBytes)
  verifySnapshotPayload(node, actual, rawLength, headers.expectedSha, headers.expectedLength)
  const { maxSeq: headerMaxSeq, generation: headerGeneration } = verifySnapshotOps(
    node,
    ops,
    headers.maxSeq,
    headers.generation,
  )
  const manifest = snapshotManifestFromHeaders(response.headers, {
    node,
    scope: scope ?? "default",
    generation: headerGeneration,
    maxSeq: headerMaxSeq,
    opsCount: ops.length,
    bytes: rawLength,
    sha256: actual,
    compressedBytes,
    compressedSha256: actualCompressed,
  })
  return {
    generation: headerGeneration,
    maxSeq: headerMaxSeq,
    sha256: actual,
    length: rawLength,
    ...(manifest === undefined ? {} : { manifest }),
    ops,
  }
}

export class HttpTransport implements PeerTransport {
  readonly address: string
  private readonly tls: ClientTls | undefined
  private readonly timeoutMs: number
  private readonly metrics: Metrics | undefined
  private readonly maxResponseBytes: number
  private readonly self: Announce | undefined

  constructor(
    address: string,
    tls: ClientTls | undefined,
    timeoutMs = 10_000,
    metrics?: Metrics,
    maxResponseBytes = MAX_RESPONSE_BYTES,
    self?: Announce,
  ) {
    this.address = address
    this.tls = tls
    this.timeoutMs = timeoutMs
    this.metrics = metrics
    this.maxResponseBytes = maxResponseBytes
    this.self = self
  }

  async info(): Promise<PeerInfoDto> {
    return PeerInfoSchema.parse(await this.getJson("/info"))
  }

  async membership(): Promise<readonly PeerEntry[]> {
    return MembershipSchema.parse(await this.getJson("/membership")).peers
  }

  async shards(scope?: string): Promise<ShardSummaryDto[]> {
    return ShardsSchema.parse(await this.getJson(scopedPath("/shards", scope))).shards
  }

  async digest(scope?: string): Promise<DigestDto> {
    return DigestSchema.parse(await this.getJson(scopedPath("/shards/digest", scope)))
  }

  async digestBuckets(indexes: readonly number[], scope?: string): Promise<ShardSummaryDto[]> {
    const query = indexes.join(",")
    return ShardsSchema.parse(
      await this.getJson(scopedPath(`/shards/digest?buckets=${query}`, scope)),
    ).shards
  }

  opsAfter(node: string, afterSeq: number, scope?: string): Promise<Operation[]> {
    return this.pullOps(node, afterSeq, scope)
  }

  /**
   * Pull a shard's operations after `afterSeq`, page by page. A shard larger than
   * {@link OPS_PAGE_BYTES} is fetched in bounded requests, each continuing from the
   * last sequence received, so a fresh peer can catch up on a shard of any size
   * instead of failing against the single-response cap.
   */
  private async pullOps(node: string, afterSeq: number, scope?: string): Promise<Operation[]> {
    const collected: Operation[] = []
    let after = afterSeq
    for (;;) {
      const { text, truncated } = await this.getPage(
        scopedPath(`/shards/${encodeURIComponent(node)}/ops?after=${after}`, scope),
      )
      // A truncated page can end mid-line: cut it back to the last whole line so the
      // codec never reports a torn line, and the next page re-fetches the rest.
      const whole = truncated ? text.slice(0, text.lastIndexOf("\n") + 1) : text
      const ops = decodeOperations(whole, shardName(node))
      collected.push(...ops)
      const last = ops[ops.length - 1]
      if (!truncated) {
        return collected
      }
      // A truncated page that carried no complete operation can never make progress: the
      // shard holds an operation bigger than the page budget. Say it, instead of returning a
      // partial pull that looks like a shard with nothing left to send.
      if (last === undefined) {
        throw new Error(
          `peer ${this.address} serves shard "${node}" with an operation larger than the page budget`,
        )
      }
      // Never loop when the peer ignores the cursor.
      if (last.seq <= after) {
        return collected
      }
      after = last.seq
    }
  }

  async blob(hash: string, scope?: string): Promise<Uint8Array> {
    const path = scopedPath(`/blobs/${encodeURIComponent(hash)}`, scope)
    const response = await this.request("GET", path)
    const bytes = await readBuffer(response, this.metrics, this.maxResponseBytes)
    if (response.statusCode === undefined || response.statusCode >= 300) {
      throw new Error(`peer ${this.address} answered ${response.statusCode} for ${path}`)
    }
    return new Uint8Array(bytes)
  }

  private async requestSnapshotResponse(
    path: string,
    key: string,
    attempt: number,
  ): Promise<IncomingMessage | undefined> {
    const existing = snapshotPartials.get(key)
    const extraHeaders =
      existing !== undefined && existing.bytes.length > 0
        ? { range: `bytes=${existing.bytes.length}-` }
        : undefined
    try {
      return await this.request("GET", path, undefined, extraHeaders)
    } catch (error) {
      if (existing !== undefined && attempt < 2) {
        return undefined
      }
      throw error
    }
  }

  private async acceptSnapshotStatus(
    response: IncomingMessage,
    path: string,
    key: string,
  ): Promise<{ readonly retry: boolean; readonly status: number }> {
    const status = response.statusCode ?? 0
    if (status === 416) {
      snapshotPartials.delete(key)
      await discardResponse(response)
      return { retry: true, status }
    }
    if (status < 200 || status >= 300) {
      snapshotPartials.delete(key)
      await discardResponse(response)
      throw new Error(`peer ${this.address} answered ${status} for ${path}`)
    }
    return { retry: false, status }
  }

  private async receiveSnapshotBody(
    response: IncomingMessage,
    partial: SnapshotPartial,
    key: string,
    node: string,
    attempt: number,
  ): Promise<Buffer[] | undefined> {
    const chunks: Buffer[] = partial.bytes.length > 0 ? [partial.bytes] : []
    try {
      await collectSnapshotResponseChunks(
        response,
        chunks,
        partial.bytes.length,
        this.maxResponseBytes,
        node,
      )
      return chunks
    } catch (error) {
      partial.bytes = Buffer.concat(chunks)
      snapshotPartials.set(key, partial)
      if (attempt < 2) {
        return undefined
      }
      snapshotPartials.delete(key)
      throw error
    }
  }

  private async attemptSnapshot(
    node: string,
    scope: string | undefined,
    path: string,
    key: string,
    attempt: number,
  ): Promise<SnapshotAttemptResult> {
    const response = await this.requestSnapshotResponse(path, key, attempt)
    if (response === undefined) {
      return { kind: "retry" }
    }
    const { retry, status } = await this.acceptSnapshotStatus(response, path, key)
    if (retry) {
      return { kind: "retry" }
    }
    const headers = parseSnapshotHeaders(response)
    const partial = prepareSnapshotPartial(key, status, snapshotPartials.get(key), headers)
    if (partial === undefined) {
      snapshotPartials.delete(key)
      await discardResponse(response)
      return { kind: "retry" }
    }
    const chunks = await this.receiveSnapshotBody(response, partial, key, node, attempt)
    if (chunks === undefined) {
      return { kind: "retry" }
    }
    const { digest: actualCompressed, bytes: compressedBytes } = compressedChunksDigest(chunks)
    if (checkSnapshotComplete(node, partial, chunks, compressedBytes, key, attempt) === "retry") {
      return { kind: "retry" }
    }
    if (headers.compressedSha !== undefined && actualCompressed !== headers.compressedSha) {
      throw new Error(`snapshot of shard "${node}" failed its compressed checksum`)
    }
    return {
      kind: "snapshot",
      snapshot: await decodeSnapshotBody(
        response,
        node,
        scope,
        chunks,
        headers,
        actualCompressed,
        compressedBytes,
        this.maxResponseBytes,
      ),
    }
  }

  async snapshot(node: string, scope?: string): Promise<FetchedSnapshot> {
    const path = scopedPath(`/shards/${encodeURIComponent(node)}/snapshot`, scope)
    const key = `${this.address}|${scope ?? "default"}|${node}`
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const outcome = await this.attemptSnapshot(node, scope, path, key, attempt)
      if (outcome.kind === "snapshot") {
        return outcome.snapshot
      }
    }
    throw new Error(`snapshot of shard "${node}" could not be transferred`)
  }

  async pushOps(node: string, ops: readonly Operation[], scope?: string): Promise<void> {
    // A big delta is split into bounded batches: the server caps a request body,
    // so one giant POST would be rejected and the delta would never transfer.
    let lines: string[] = []
    let bytes = 0
    for (const op of ops) {
      const line = `${encodeOperation(op)}\n`
      const size = Buffer.byteLength(line)
      if (size > MAX_OPERATION_BYTES) {
        throw new Error(
          `operation ${op.id} is ${size} bytes, above the ${MAX_OPERATION_BYTES}-byte push limit`,
        )
      }
      if (bytes + size > MAX_PUSH_BYTES && lines.length > 0) {
        await this.pushBatch(node, lines, scope)
        lines = []
        bytes = 0
      }
      lines.push(line)
      bytes += size
    }
    if (lines.length > 0) {
      await this.pushBatch(node, lines, scope)
    }
  }

  private async pushBatch(node: string, lines: readonly string[], scope?: string): Promise<void> {
    const response = await this.request(
      "POST",
      scopedPath(`/shards/${encodeURIComponent(node)}/ops`, scope),
      lines.join(""),
    )
    const text = await readAll(response, this.metrics, this.maxResponseBytes)
    if (response.statusCode === undefined || response.statusCode >= 300) {
      throw new Error(`peer ${this.address} rejected ops (${response.statusCode}): ${text}`)
    }
    ReceiveResultSchema.parse(JSON.parse(text))
  }

  private async getJson(path: string): Promise<unknown> {
    const response = await this.request("GET", path)
    const text = await readAll(response, this.metrics, this.maxResponseBytes)
    if (response.statusCode === undefined || response.statusCode >= 300) {
      throw new Error(`peer ${this.address} answered ${response.statusCode} for ${path}`)
    }
    return JSON.parse(text)
  }

  private async getPage(path: string): Promise<{ text: string; truncated: boolean }> {
    const response = await this.request("GET", path)
    const page = await readPage(
      response,
      this.metrics,
      Math.min(OPS_PAGE_BYTES, this.maxResponseBytes),
    )
    if (response.statusCode === undefined || response.statusCode >= 300) {
      throw new Error(`peer ${this.address} answered ${response.statusCode} for ${path}`)
    }
    return page
  }

  private request(
    method: string,
    path: string,
    body?: string,
    extraHeaders?: Record<string, string>,
  ): Promise<IncomingMessage> {
    const scheme = this.tls === undefined ? "http" : "https"
    const url = `${scheme}://${this.address}${path}`
    const headers: Record<string, string> = {
      ...(body === undefined ? {} : { "content-type": "application/x-ndjson" }),
      ...(extraHeaders ?? {}),
    }
    if (this.self !== undefined) {
      headers["x-noonien-node"] = this.self.node
      headers["x-noonien-address"] = this.self.address
      headers["x-noonien-version"] = String(this.self.version)
    }
    const options = { method, headers, ...(this.tls ?? {}) }
    this.metrics?.counter(
      BYTES_SENT_METRIC,
      "Bytes sent to peers",
      body === undefined ? 0 : Buffer.byteLength(body),
    )
    return new Promise((resolve, reject) => {
      const request = (this.tls === undefined ? httpRequest : httpsRequest)(url, options, resolve)
      request.setTimeout(this.timeoutMs, () =>
        request.destroy(new Error(`peer ${this.address} timed out`)),
      )
      request.on("error", (error: Error) =>
        reject(new UnreachableError(`peer ${this.address}: ${error.message}`)),
      )
      request.end(body)
    })
  }
}

function discardResponse(response: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    if (response.complete || response.destroyed) {
      resolve()
      return
    }
    const finish = (): void => {
      response.off("end", finish)
      response.off("error", finish)
      response.off("aborted", finish)
      resolve()
    }
    response.once("end", finish)
    response.once("error", finish)
    response.once("aborted", finish)
    response.resume()
  })
}

async function readBoundedResponse(
  response: IncomingMessage,
  metrics: Metrics | undefined,
  options: BoundedBodyOptions,
): Promise<BoundedBodyResult> {
  try {
    const result = await readBoundedBody(response, options)
    metrics?.counter(BYTES_RECEIVED_METRIC, "Bytes received from peers", result.bytes.byteLength)
    return result
  } catch (error) {
    if (error instanceof BoundedBodyError) {
      throw new Error(error.message)
    }
    throw new UnreachableError(describe(error))
  }
}

async function readBuffer(
  response: IncomingMessage,
  metrics: Metrics | undefined,
  limit: number,
): Promise<Buffer> {
  const { bytes } = await readBoundedResponse(response, metrics, {
    maxBytes: limit,
    tooLargeMessage: `peer response exceeds ${limit} bytes`,
  })
  return bytes
}

async function readAll(
  response: IncomingMessage,
  metrics: Metrics | undefined,
  limit: number,
): Promise<string> {
  return (await readBuffer(response, metrics, limit)).toString("utf8")
}

/**
 * Read one bounded page of an NDJSON response. When the cap is reached the response
 * is abandoned mid-stream and only the operations already received are returned: the
 * server streams a shard in order, so the caller continues from the last operation
 * instead of failing on a response larger than the cap.
 */
async function readPage(
  response: IncomingMessage,
  metrics: Metrics | undefined,
  limit: number,
): Promise<{ text: string; truncated: boolean }> {
  const { bytes, truncated } = await readBoundedResponse(response, metrics, {
    maxBytes: limit,
    tooLargeMessage: `peer response exceeds ${limit} bytes`,
    keepFirstChunk: true,
  })
  return { text: bytes.toString("utf8"), truncated }
}
