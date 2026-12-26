// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { isRecord } from "./canonical.js"
import { nonEmptyTrimmed, parseInteger } from "./env.js"
import { effectiveEnv } from "./settings.js"

/** F19 per-call limits and content hygiene configuration. */
export interface ServerLimits {
  readonly maxPayloadBytes: number
  readonly maxBatchEntries: number
  readonly maxObservationLength: number
  readonly maxEntities: number
  readonly maxObservations: number
  readonly maxResponseBytes: number
  readonly maxToolInputElements: number
  readonly maxCallsPerSecond: number
  readonly maxConcurrentCalls: number
  readonly requestTimeoutMs: number
  readonly hygiene: "permissive" | "strict"
}

/** Forbidden control, bidi and invisible-format code points, defined once for validation and export. */
export function isForbiddenHygieneCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x00 && codePoint <= 0x08) ||
    codePoint === 0x0b ||
    codePoint === 0x0c ||
    (codePoint >= 0x0e && codePoint <= 0x1f) ||
    codePoint === 0x7f ||
    codePoint === 0x061c ||
    (codePoint >= 0x200b && codePoint <= 0x200f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069) ||
    codePoint === 0xfeff
  )
}

/** Escape unsafe code points as `\uXXXX`; `allControls` also escapes tab, newline and carriage return. */
export function escapeUnsafeCharacters(text: string, allControls = false): string {
  let result = ""
  for (const character of text) {
    const code = character.codePointAt(0) ?? 0
    if ((allControls && code < 0x20) || isForbiddenHygieneCodePoint(code)) {
      result += `\\u${code.toString(16).padStart(4, "0")}`
    } else {
      result += character
    }
  }
  return result
}

export function serverLimitsFromEnv(source: NodeJS.ProcessEnv = process.env): ServerLimits {
  const env = effectiveEnv(source)
  const hygieneRaw = nonEmptyTrimmed(env["NOONIEN_HYGIENE"])
  if (hygieneRaw !== undefined && hygieneRaw !== "strict" && hygieneRaw !== "permissive") {
    throw new Error(
      `NOONIEN_HYGIENE must be strict or permissive, got ${JSON.stringify(hygieneRaw)}`,
    )
  }
  return {
    maxPayloadBytes: parseInteger(
      env["NOONIEN_LIMIT_PAYLOAD_BYTES"],
      4 * 1024 * 1024,
      "NOONIEN_LIMIT_PAYLOAD_BYTES",
    ),
    maxBatchEntries: parseInteger(env["NOONIEN_LIMIT_BATCH"], 10_000, "NOONIEN_LIMIT_BATCH"),
    maxObservationLength: parseInteger(
      env["NOONIEN_LIMIT_OBSERVATION"],
      1_000_000,
      "NOONIEN_LIMIT_OBSERVATION",
    ),
    maxEntities: parseInteger(
      env["NOONIEN_LIMIT_ENTITIES"],
      1_000_000,
      "NOONIEN_LIMIT_ENTITIES",
      0,
    ),
    maxObservations: parseInteger(
      env["NOONIEN_LIMIT_OBSERVATIONS"],
      10_000_000,
      "NOONIEN_LIMIT_OBSERVATIONS",
      0,
    ),
    maxResponseBytes: parseInteger(
      env["NOONIEN_LIMIT_RESPONSE_BYTES"],
      16 * 1024 * 1024,
      "NOONIEN_LIMIT_RESPONSE_BYTES",
    ),
    maxToolInputElements: parseInteger(
      env["NOONIEN_LIMIT_TOOL_INPUT_ELEMENTS"],
      100_000,
      "NOONIEN_LIMIT_TOOL_INPUT_ELEMENTS",
    ),
    maxCallsPerSecond: parseInteger(
      env["NOONIEN_LIMIT_CALLS_PER_SECOND"],
      1000,
      "NOONIEN_LIMIT_CALLS_PER_SECOND",
    ),
    maxConcurrentCalls: parseInteger(
      env["NOONIEN_LIMIT_CONCURRENT"],
      64,
      "NOONIEN_LIMIT_CONCURRENT",
    ),
    requestTimeoutMs: parseInteger(
      env["NOONIEN_REQUEST_TIMEOUT_MS"],
      120_000,
      "NOONIEN_REQUEST_TIMEOUT_MS",
    ),
    hygiene: hygieneRaw === "strict" ? "strict" : "permissive",
  }
}

/** True when text contains control, bidi or invisible format characters. */
export function hasHygieneIssue(text: string): boolean {
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0
    if (isForbiddenHygieneCodePoint(codePoint)) {
      return true
    }
  }
  return false
}

function walkStrings(value: unknown, visit: (text: string) => void): void {
  if (typeof value === "string") {
    visit(value)
    return
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      walkStrings(entry, visit)
    }
    return
  }
  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      visit(key)
      walkStrings(entry, visit)
    }
  }
}

/** Named refusal of one F19 limit; the caller turns it into a tool error result. */
export class LimitError extends Error {
  readonly limit: string
  constructor(limit: string, message: string) {
    super(`${limit}: ${message}`)
    this.name = "LimitError"
    this.limit = limit
  }
}

function countInputElements(value: unknown): number {
  if (Array.isArray(value)) {
    let count = 0
    for (const entry of value) {
      count += 1 + countInputElements(entry)
    }
    return count
  }
  if (isRecord(value)) {
    let count = 0
    for (const entry of Object.values(value)) {
      count += 1 + countInputElements(entry)
    }
    return count
  }
  return 0
}

/** The current graph counts a write call is measured against. */
interface LimitUsage {
  readonly entities: number
  readonly observations: number
  readonly entityNames?: ReadonlySet<string>
  readonly observationsByEntity?: ReadonlyMap<string, ReadonlySet<string>>
}

/** Counts accumulated across one call and its nested batch entries. */
interface LimitCounts {
  createdEntities: number
  createdObservations: number
  /** Mutable copy of the entity observations projected by earlier batch entries. */
  readonly projected: Map<string, Set<string>> | undefined
  readonly seenObservations: Map<string, Set<string>>
}

/** Inspect a tool call's raw arguments against the configured limits. */
export function checkToolCallLimits(
  tool: string,
  args: Record<string, unknown> | undefined,
  limits: ServerLimits,
  usage?: LimitUsage,
): void {
  let projected: Map<string, Set<string>> | undefined
  if (usage?.entityNames !== undefined && usage.observationsByEntity !== undefined) {
    const names = new Set([...usage.entityNames, ...usage.observationsByEntity.keys()])
    projected = new Map(
      [...names].map((name) => [name, new Set(usage.observationsByEntity?.get(name) ?? [])]),
    )
  }
  checkToolLimits(tool, args, limits, usage, {
    createdEntities: 0,
    createdObservations: 0,
    projected,
    seenObservations: new Map(),
  })
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: limit checks inspect payload, hygiene, batch, size and usage bounds
function checkToolLimits(
  tool: string,
  args: Record<string, unknown> | undefined,
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  if (args === undefined) {
    return
  }
  const elements = countInputElements(args)
  if (elements > limits.maxToolInputElements) {
    throw new LimitError(
      "elements",
      `call has ${elements} input elements, over the ${limits.maxToolInputElements}-element limit`,
    )
  }
  const payloadBytes = Buffer.byteLength(JSON.stringify(args), "utf8")
  if (payloadBytes > limits.maxPayloadBytes) {
    throw new LimitError(
      "payload",
      `call payload ${payloadBytes} bytes exceeds the ${limits.maxPayloadBytes}-byte limit`,
    )
  }
  if (limits.hygiene === "strict") {
    let offending: string | undefined
    walkStrings(args, (text) => {
      if (offending === undefined && hasHygieneIssue(text)) {
        offending = text
      }
    })
    if (offending !== undefined) {
      throw new LimitError(
        "hygiene",
        `strict content hygiene refused forbidden characters in ${JSON.stringify(offending.slice(0, 40))}`,
      )
    }
  }
  const checkArray = (key: string): void => {
    const value = args[key]
    if (Array.isArray(value) && value.length > limits.maxBatchEntries) {
      throw new LimitError(
        "batch",
        `${tool}.${key} has ${value.length} entries, over the ${limits.maxBatchEntries}-entry batch limit`,
      )
    }
  }
  for (const key of [
    "entities",
    "relations",
    "observations",
    "updates",
    "deletions",
    "merges",
    "elements",
    "entries",
    "entityNames",
    "names",
    "entityTypes",
    "relationTypes",
    "batch",
  ]) {
    checkArray(key)
  }
  if (Array.isArray(args["batch"])) {
    for (const entry of args["batch"] as unknown[]) {
      if (!isRecord(entry)) {
        continue
      }
      const { batch: _nestedBatch, ...entryArguments } = entry
      const entryAction = entryArguments["action"]
      const entryTool = typeof entryAction === "string" ? entryAction : tool
      checkToolLimits(entryTool, entryArguments, limits, usage, counts)
    }
  }
  const checkObservation = (value: unknown, path: string): void => {
    if (typeof value === "string" && value.length > limits.maxObservationLength) {
      throw new LimitError(
        "observation",
        `${path} length ${value.length} exceeds the ${limits.maxObservationLength}-character observation limit`,
      )
    }
  }
  const projectedObservationSet = (entityName: string): Set<string> | undefined => {
    if (counts.projected !== undefined) {
      return counts.projected.get(entityName)
    }
    if (usage?.observationsByEntity === undefined) {
      return undefined
    }
    const existing = usage.observationsByEntity.get(entityName)
    return existing === undefined ? undefined : new Set(existing)
  }
  const countObservation = (entityName: unknown, content: unknown): void => {
    if (typeof content !== "string") {
      return
    }
    if (counts.projected !== undefined && typeof entityName === "string") {
      const existing = counts.projected.get(entityName)
      if (existing?.has(content) === true) {
        return
      }
      const seen = counts.seenObservations.get(entityName) ?? new Set<string>()
      if (seen.has(content)) {
        return
      }
      seen.add(content)
      counts.seenObservations.set(entityName, seen)
      existing?.add(content)
      counts.createdObservations += 1
      return
    }
    if (usage?.observationsByEntity !== undefined && typeof entityName === "string") {
      const existing = usage.observationsByEntity.get(entityName)
      if (existing?.has(content) === true) {
        return
      }
      const seen = counts.seenObservations.get(entityName) ?? new Set<string>()
      if (seen.has(content)) {
        return
      }
      seen.add(content)
      counts.seenObservations.set(entityName, seen)
      counts.createdObservations += 1
      return
    }
    counts.createdObservations += 1
  }
  if (tool === "create_entities" && Array.isArray(args["entities"])) {
    const seenEntities = new Set<string>()
    for (const [index, entity] of (args["entities"] as unknown[]).entries()) {
      if (isRecord(entity)) {
        const record = entity as { name?: unknown; entityType?: unknown; observations?: unknown }
        const name = record.name
        const knownEntity =
          counts.projected !== undefined
            ? counts.projected.has(name as string)
            : usage?.entityNames?.has(name as string) === true
        const createsEntity = typeof name === "string" && !seenEntities.has(name) && !knownEntity
        if (createsEntity) {
          seenEntities.add(name)
          counts.createdEntities += 1
          counts.projected?.set(name, new Set())
        }
        if (Array.isArray(record.observations)) {
          if (record.observations.length > limits.maxBatchEntries) {
            throw new LimitError(
              "batch",
              `entities[${index}].observations has ${record.observations.length} entries, over the ${limits.maxBatchEntries}-entry batch limit`,
            )
          }
          for (const [obsIndex, content] of record.observations.entries()) {
            checkObservation(content, `entities[${index}].observations[${obsIndex}]`)
            if (createsEntity) {
              countObservation(name, content)
            }
          }
        }
      }
    }
  }
  const updatesEntities =
    tool === "update_entities" || (tool === "noonien_edit" && args["action"] === "update_entities")
  if (updatesEntities && Array.isArray(args["entities"])) {
    for (const entity of args["entities"] as unknown[]) {
      if (!isRecord(entity) || counts.projected === undefined) {
        continue
      }
      const record = entity as { name?: unknown; newName?: unknown }
      if (
        typeof record.name !== "string" ||
        typeof record.newName !== "string" ||
        record.name === record.newName
      ) {
        continue
      }
      const observations = counts.projected.get(record.name)
      if (observations === undefined || counts.projected.has(record.newName)) {
        continue
      }
      counts.projected.delete(record.name)
      counts.projected.set(record.newName, observations)
    }
  }
  if (Array.isArray(args["observations"])) {
    for (const [index, observation] of (args["observations"] as unknown[]).entries()) {
      if (isRecord(observation)) {
        const record = observation as { entityName?: unknown; contents?: unknown }
        if (Array.isArray(record.contents)) {
          if (record.contents.length > limits.maxBatchEntries) {
            throw new LimitError(
              "batch",
              `observations[${index}].contents has ${record.contents.length} entries, over the ${limits.maxBatchEntries}-entry batch limit`,
            )
          }
          for (const [obsIndex, content] of record.contents.entries()) {
            checkObservation(content, `observations[${index}].contents[${obsIndex}]`)
            countObservation(record.entityName, content)
          }
        }
      }
    }
  }
  if (Array.isArray(args["deletions"])) {
    for (const [index, deletion] of (args["deletions"] as unknown[]).entries()) {
      if (isRecord(deletion)) {
        const record = deletion as { observations?: unknown }
        if (Array.isArray(record.observations)) {
          if (record.observations.length > limits.maxBatchEntries) {
            throw new LimitError(
              "batch",
              `deletions[${index}].observations has ${record.observations.length} entries, over the ${limits.maxBatchEntries}-entry batch limit`,
            )
          }
          for (const [obsIndex, content] of record.observations.entries()) {
            checkObservation(content, `deletions[${index}].observations[${obsIndex}]`)
          }
        }
      }
    }
  }
  if (Array.isArray(args["updates"])) {
    for (const [index, update] of (args["updates"] as unknown[]).entries()) {
      if (isRecord(update)) {
        const record = update as { oldContent?: unknown; newContent?: unknown }
        checkObservation(record.oldContent, `updates[${index}].oldContent`)
        checkObservation(record.newContent, `updates[${index}].newContent`)
      }
    }
  }
  const resolvesConflicts =
    tool === "resolve_conflict" ||
    (tool === "noonien_decide" && args["action"] === "resolve_conflict")
  if (resolvesConflicts && Array.isArray(args["elements"])) {
    for (const [index, element] of (args["elements"] as unknown[]).entries()) {
      if (!isRecord(element)) {
        continue
      }
      const record = element as { entityName?: unknown; content?: unknown; keep?: unknown }
      if (typeof record.entityName !== "string" || typeof record.content !== "string") {
        continue
      }
      checkObservation(record.content, `elements[${index}].content`)
      if (record.keep === true) {
        countObservation(record.entityName, record.content)
      }
    }
  }
  if (Array.isArray(args["entries"])) {
    const setsObservations =
      tool === "set_observations" ||
      (tool === "noonien_edit" && args["action"] === "set_observations")
    for (const [index, entry] of (args["entries"] as unknown[]).entries()) {
      if (isRecord(entry)) {
        const record = entry as { entityName?: unknown; value?: unknown; key?: unknown }
        checkObservation(record.key, `entries[${index}].key`)
        checkObservation(record.value, `entries[${index}].value`)
        if (
          setsObservations &&
          typeof record.entityName === "string" &&
          typeof record.key === "string" &&
          typeof record.value === "string"
        ) {
          checkObservation(`${record.key}: ${record.value}`, `entries[${index}].observation`)
          const project = projectedObservationSet(record.entityName)
          if (project !== undefined) {
            const before = project.size
            const prefix = `${record.key}: `
            const content = `${prefix}${record.value}`
            for (const existing of [...project]) {
              if (
                (existing === record.key || existing.startsWith(prefix)) &&
                existing !== content
              ) {
                project.delete(existing)
              }
            }
            project.add(content)
            if (project.size > before) {
              counts.createdObservations += project.size - before
            }
          }
        }
      }
    }
  }
  // Soft entity/observation count caps: only a write that would raise the count is refused.
  if (usage !== undefined) {
    if (
      counts.createdEntities > 0 &&
      usage.entities + counts.createdEntities > limits.maxEntities
    ) {
      throw new LimitError(
        "entities",
        `creating ${counts.createdEntities} entities would exceed the ${limits.maxEntities}-entity limit`,
      )
    }
    if (
      counts.createdObservations > 0 &&
      usage.observations + counts.createdObservations > limits.maxObservations
    ) {
      throw new LimitError(
        "observations",
        `adding ${counts.createdObservations} observations would exceed the ${limits.maxObservations}-observation limit`,
      )
    }
  }
}

/** A per-subject token bucket and concurrent-call guard (F19). */
export class CallRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; updated: number }>()
  private readonly inFlight = new Map<string, number>()
  private limits: ServerLimits

  constructor(limits: ServerLimits) {
    this.limits = limits
  }

  /** Adopt reloaded rate/concurrency limits without dropping in-flight accounting. */
  updateLimits(limits: ServerLimits): void {
    this.limits = limits
  }

  acquire(subject: string): () => void {
    const now = Date.now()
    const current = this.buckets.get(subject) ?? {
      tokens: this.limits.maxCallsPerSecond,
      updated: now,
    }
    const elapsed = (now - current.updated) / 1000
    const refilled = Math.min(
      this.limits.maxCallsPerSecond,
      current.tokens + elapsed * this.limits.maxCallsPerSecond,
    )
    if (refilled < 1) {
      this.buckets.set(subject, { tokens: refilled, updated: now })
      throw new LimitError(
        "rate",
        `rate limit of ${this.limits.maxCallsPerSecond} calls per second exceeded for ${subject}`,
      )
    }
    const active = this.inFlight.get(subject) ?? 0
    if (active >= this.limits.maxConcurrentCalls) {
      throw new LimitError(
        "concurrent",
        `concurrent call limit of ${this.limits.maxConcurrentCalls} exceeded for ${subject}`,
      )
    }
    this.buckets.set(subject, { tokens: refilled - 1, updated: now })
    this.inFlight.set(subject, active + 1)
    let released = false
    return () => {
      if (released) {
        return
      }
      released = true
      this.inFlight.set(subject, Math.max(0, (this.inFlight.get(subject) ?? 1) - 1))
    }
  }
}

/** Run one operation with a timeout and cooperative cancellation signal. */
export async function withTimeoutAndSignal<T>(
  timeoutMs: number,
  signal: AbortSignal | undefined,
  task: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (signal?.aborted === true) {
    throw new Error("request cancelled")
  }
  const controller = new AbortController()
  let timer: NodeJS.Timeout | undefined
  let onAbort: (() => void) | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`request timeout after ${timeoutMs} ms`)
      controller.abort(error)
      reject(error)
    }, timeoutMs)
  })
  const aborted = new Promise<never>((_, reject) => {
    if (signal !== undefined) {
      onAbort = () => {
        const error = new Error("request cancelled")
        controller.abort(error)
        reject(error)
      }
      signal.addEventListener("abort", onAbort, { once: true })
    }
  })
  try {
    return await Promise.race([task(controller.signal), timeout, aborted])
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer)
    }
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort)
    }
  }
}
