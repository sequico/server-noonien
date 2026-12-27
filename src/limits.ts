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
    throw new Error(`hygiene must be strict or permissive, got ${JSON.stringify(hygieneRaw)}`)
  }
  return {
    maxPayloadBytes: parseInteger(
      env["NOONIEN_LIMIT_PAYLOAD_BYTES"],
      4 * 1024 * 1024,
      "limits.payloadBytes",
    ),
    maxBatchEntries: parseInteger(env["NOONIEN_LIMIT_BATCH"], 10_000, "limits.batch"),
    maxObservationLength: parseInteger(
      env["NOONIEN_LIMIT_OBSERVATION"],
      1_000_000,
      "limits.observation",
    ),
    maxEntities: parseInteger(env["NOONIEN_LIMIT_ENTITIES"], 1_000_000, "limits.entities", 0),
    maxObservations: parseInteger(
      env["NOONIEN_LIMIT_OBSERVATIONS"],
      10_000_000,
      "limits.observations",
      0,
    ),
    maxResponseBytes: parseInteger(
      env["NOONIEN_LIMIT_RESPONSE_BYTES"],
      16 * 1024 * 1024,
      "limits.responseBytes",
    ),
    maxToolInputElements: parseInteger(
      env["NOONIEN_LIMIT_TOOL_INPUT_ELEMENTS"],
      100_000,
      "limits.toolInputElements",
    ),
    maxCallsPerSecond: parseInteger(
      env["NOONIEN_LIMIT_CALLS_PER_SECOND"],
      1000,
      "limits.callsPerSecond",
    ),
    maxConcurrentCalls: parseInteger(env["NOONIEN_LIMIT_CONCURRENT"], 64, "limits.concurrent"),
    requestTimeoutMs: parseInteger(
      env["NOONIEN_REQUEST_TIMEOUT_MS"],
      120_000,
      "limits.requestTimeoutMs",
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

function recordNewObservation(
  counts: LimitCounts,
  entityName: string,
  content: string,
  existing: ReadonlySet<string> | undefined,
  track: Set<string> | undefined,
): void {
  if (existing?.has(content) === true) {
    return
  }
  const seen = counts.seenObservations.get(entityName) ?? new Set<string>()
  if (seen.has(content)) {
    return
  }
  seen.add(content)
  counts.seenObservations.set(entityName, seen)
  track?.add(content)
  counts.createdObservations += 1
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

const BATCH_ARRAY_KEYS = [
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
] as const

function checkInputAndPayloadBounds(args: Record<string, unknown>, limits: ServerLimits): void {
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
}

function checkStrictHygiene(args: Record<string, unknown>): void {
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

function checkArrayBatchBounds(
  tool: string,
  args: Record<string, unknown>,
  limits: ServerLimits,
): void {
  for (const key of BATCH_ARRAY_KEYS) {
    const value = args[key]
    if (Array.isArray(value) && value.length > limits.maxBatchEntries) {
      throw new LimitError(
        "batch",
        `${tool}.${key} has ${value.length} entries, over the ${limits.maxBatchEntries}-entry batch limit`,
      )
    }
  }
}

function checkNestedBatchEntries(
  tool: string,
  args: Record<string, unknown>,
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  if (!Array.isArray(args["batch"])) {
    return
  }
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

function checkObservationString(value: unknown, path: string, limits: ServerLimits): void {
  if (typeof value === "string" && value.length > limits.maxObservationLength) {
    throw new LimitError(
      "observation",
      `${path} length ${value.length} exceeds the ${limits.maxObservationLength}-character observation limit`,
    )
  }
}

function projectedObservationSet(
  entityName: string,
  counts: LimitCounts,
  usage: LimitUsage | undefined,
): Set<string> | undefined {
  if (counts.projected !== undefined) {
    return counts.projected.get(entityName)
  }
  if (usage?.observationsByEntity === undefined) {
    return undefined
  }
  const existing = usage.observationsByEntity.get(entityName)
  return existing === undefined ? undefined : new Set(existing)
}

function countToolObservation(
  entityName: unknown,
  content: unknown,
  counts: LimitCounts,
  usage: LimitUsage | undefined,
): void {
  if (typeof content !== "string") {
    return
  }
  if (counts.projected !== undefined && typeof entityName === "string") {
    const existing = counts.projected.get(entityName)
    recordNewObservation(counts, entityName, content, existing, existing)
    return
  }
  if (usage?.observationsByEntity !== undefined && typeof entityName === "string") {
    const existing = usage.observationsByEntity.get(entityName)
    recordNewObservation(counts, entityName, content, existing, undefined)
    return
  }
  counts.createdObservations += 1
}

function isKnownEntity(name: unknown, counts: LimitCounts, usage: LimitUsage | undefined): boolean {
  if (counts.projected !== undefined) {
    return counts.projected.has(name as string)
  }
  return usage?.entityNames?.has(name as string) === true
}

function registerCreatedEntity(
  name: unknown,
  seen: Set<string>,
  counts: LimitCounts,
  usage: LimitUsage | undefined,
): boolean {
  if (typeof name !== "string" || seen.has(name) || isKnownEntity(name, counts, usage)) {
    return false
  }
  seen.add(name)
  counts.createdEntities += 1
  counts.projected?.set(name, new Set())
  return true
}

function checkEntityObservations(
  observations: readonly unknown[],
  index: number,
  name: unknown,
  createsEntity: boolean,
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  if (observations.length > limits.maxBatchEntries) {
    throw new LimitError(
      "batch",
      `entities[${index}].observations has ${observations.length} entries, over the ${limits.maxBatchEntries}-entry batch limit`,
    )
  }
  for (const [obsIndex, content] of observations.entries()) {
    checkObservationString(content, `entities[${index}].observations[${obsIndex}]`, limits)
    if (createsEntity) {
      countToolObservation(name, content, counts, usage)
    }
  }
}

function checkCreatedEntityRecords(
  entities: readonly unknown[],
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  const seenEntities = new Set<string>()
  for (const [index, entity] of entities.entries()) {
    if (!isRecord(entity)) {
      continue
    }
    const record = entity as { name?: unknown; observations?: unknown }
    const name = record.name
    const createsEntity = registerCreatedEntity(name, seenEntities, counts, usage)
    if (Array.isArray(record.observations)) {
      checkEntityObservations(
        record.observations,
        index,
        name,
        createsEntity,
        limits,
        usage,
        counts,
      )
    }
  }
}

function checkCreatedEntities(
  tool: string,
  args: Record<string, unknown>,
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  if (tool !== "create_entities" || !Array.isArray(args["entities"])) {
    return
  }
  checkCreatedEntityRecords(args["entities"], limits, usage, counts)
}

function importedGraphFromSource(
  args: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const source = args["source"]
  if (!isRecord(source)) {
    return undefined
  }
  return isRecord(source["graph"]) ? source["graph"] : source
}

function checkImportGraph(
  tool: string,
  args: Record<string, unknown>,
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  if (tool !== "import_graph") {
    return
  }
  const graph = importedGraphFromSource(args)
  if (graph === undefined) {
    return
  }
  const entities = Array.isArray(graph["entities"]) ? graph["entities"] : []
  const relations = Array.isArray(graph["relations"]) ? graph["relations"] : []
  if (entities.length > limits.maxBatchEntries) {
    throw new LimitError(
      "batch",
      `import source has ${entities.length} entities, over the ${limits.maxBatchEntries}-entry batch limit`,
    )
  }
  if (relations.length > limits.maxBatchEntries) {
    throw new LimitError(
      "batch",
      `import source has ${relations.length} relations, over the ${limits.maxBatchEntries}-entry batch limit`,
    )
  }
  checkCreatedEntityRecords(entities, limits, usage, counts)
}

function updatesEntitiesRequest(tool: string, args: Record<string, unknown>): boolean {
  return (
    tool === "update_entities" ||
    ((tool === "noonien_edit" || tool === "edit_memory") && args["action"] === "update_entities")
  )
}

function applyEntityRenameToProjection(
  record: { readonly name?: unknown; readonly newName?: unknown },
  projected: Map<string, Set<string>>,
): void {
  if (
    typeof record.name !== "string" ||
    typeof record.newName !== "string" ||
    record.name === record.newName
  ) {
    return
  }
  const observations = projected.get(record.name)
  if (observations === undefined || projected.has(record.newName)) {
    return
  }
  projected.delete(record.name)
  projected.set(record.newName, observations)
}

function checkEntityRenames(
  tool: string,
  args: Record<string, unknown>,
  counts: LimitCounts,
): void {
  if (
    !updatesEntitiesRequest(tool, args) ||
    !Array.isArray(args["entities"]) ||
    counts.projected === undefined
  ) {
    return
  }
  for (const entity of args["entities"] as unknown[]) {
    if (!isRecord(entity)) {
      continue
    }
    const record = entity as { name?: unknown; newName?: unknown }
    applyEntityRenameToProjection(record, counts.projected)
  }
}

function checkObservationBatches(
  args: Record<string, unknown>,
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  if (!Array.isArray(args["observations"])) {
    return
  }
  for (const [index, observation] of (args["observations"] as unknown[]).entries()) {
    if (!isRecord(observation)) {
      continue
    }
    const record = observation as { entityName?: unknown; contents?: unknown }
    if (!Array.isArray(record.contents)) {
      continue
    }
    if (record.contents.length > limits.maxBatchEntries) {
      throw new LimitError(
        "batch",
        `observations[${index}].contents has ${record.contents.length} entries, over the ${limits.maxBatchEntries}-entry batch limit`,
      )
    }
    for (const [obsIndex, content] of record.contents.entries()) {
      checkObservationString(content, `observations[${index}].contents[${obsIndex}]`, limits)
      countToolObservation(record.entityName, content, counts, usage)
    }
  }
}

function checkDeletionBatches(args: Record<string, unknown>, limits: ServerLimits): void {
  if (!Array.isArray(args["deletions"])) {
    return
  }
  for (const [index, deletion] of (args["deletions"] as unknown[]).entries()) {
    if (!isRecord(deletion)) {
      continue
    }
    const record = deletion as { observations?: unknown }
    if (!Array.isArray(record.observations)) {
      continue
    }
    if (record.observations.length > limits.maxBatchEntries) {
      throw new LimitError(
        "batch",
        `deletions[${index}].observations has ${record.observations.length} entries, over the ${limits.maxBatchEntries}-entry batch limit`,
      )
    }
    for (const [obsIndex, content] of record.observations.entries()) {
      checkObservationString(content, `deletions[${index}].observations[${obsIndex}]`, limits)
    }
  }
}

function checkUpdateBatches(args: Record<string, unknown>, limits: ServerLimits): void {
  if (!Array.isArray(args["updates"])) {
    return
  }
  for (const [index, update] of (args["updates"] as unknown[]).entries()) {
    if (!isRecord(update)) {
      continue
    }
    const record = update as { oldContent?: unknown; newContent?: unknown }
    checkObservationString(record.oldContent, `updates[${index}].oldContent`, limits)
    checkObservationString(record.newContent, `updates[${index}].newContent`, limits)
  }
}

function resolvesConflictsRequest(tool: string, args: Record<string, unknown>): boolean {
  return (
    tool === "resolve_conflict" ||
    tool === "decide_memory" ||
    (tool === "noonien_decide" && args["action"] === "resolve_conflict")
  )
}

function checkConflictElement(
  element: unknown,
  index: number,
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  if (!isRecord(element)) {
    return
  }
  const record = element as { entityName?: unknown; content?: unknown; keep?: unknown }
  if (typeof record.entityName !== "string" || typeof record.content !== "string") {
    return
  }
  checkObservationString(record.content, `elements[${index}].content`, limits)
  if (record.keep === true) {
    countToolObservation(record.entityName, record.content, counts, usage)
  }
}

function checkConflictResolutions(
  tool: string,
  args: Record<string, unknown>,
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  if (!resolvesConflictsRequest(tool, args) || !Array.isArray(args["elements"])) {
    return
  }
  for (const [index, element] of (args["elements"] as unknown[]).entries()) {
    checkConflictElement(element, index, limits, usage, counts)
  }
}

function setsObservationsRequest(tool: string, args: Record<string, unknown>): boolean {
  return (
    tool === "set_observations" ||
    ((tool === "noonien_edit" || tool === "edit_memory") && args["action"] === "set_observations")
  )
}

function projectSetObservation(
  project: Set<string>,
  key: string,
  value: string,
  counts: LimitCounts,
): void {
  const before = project.size
  const prefix = `${key}: `
  const content = `${prefix}${value}`
  for (const existing of [...project]) {
    if ((existing === key || existing.startsWith(prefix)) && existing !== content) {
      project.delete(existing)
    }
  }
  project.add(content)
  if (project.size > before) {
    counts.createdObservations += project.size - before
  }
}

function checkEntryObservation(
  record: { readonly entityName?: unknown; readonly value?: unknown; readonly key?: unknown },
  index: number,
  setsObservations: boolean,
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  checkObservationString(record.key, `entries[${index}].key`, limits)
  checkObservationString(record.value, `entries[${index}].value`, limits)
  if (
    !setsObservations ||
    typeof record.entityName !== "string" ||
    typeof record.key !== "string" ||
    typeof record.value !== "string"
  ) {
    return
  }
  checkObservationString(`${record.key}: ${record.value}`, `entries[${index}].observation`, limits)
  const project = projectedObservationSet(record.entityName, counts, usage)
  if (project !== undefined) {
    projectSetObservation(project, record.key, record.value, counts)
  }
}

function checkEntryBatches(
  tool: string,
  args: Record<string, unknown>,
  limits: ServerLimits,
  usage: LimitUsage | undefined,
  counts: LimitCounts,
): void {
  if (!Array.isArray(args["entries"])) {
    return
  }
  const setsObservations = setsObservationsRequest(tool, args)
  for (const [index, entry] of (args["entries"] as unknown[]).entries()) {
    if (!isRecord(entry)) {
      continue
    }
    const record = entry as { entityName?: unknown; value?: unknown; key?: unknown }
    checkEntryObservation(record, index, setsObservations, limits, usage, counts)
  }
}

function checkUsageCounts(
  usage: LimitUsage | undefined,
  counts: LimitCounts,
  limits: ServerLimits,
): void {
  if (usage === undefined) {
    return
  }
  if (counts.createdEntities > 0 && usage.entities + counts.createdEntities > limits.maxEntities) {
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
  checkInputAndPayloadBounds(args, limits)
  if (limits.hygiene === "strict") {
    checkStrictHygiene(args)
  }
  checkArrayBatchBounds(tool, args, limits)
  checkNestedBatchEntries(tool, args, limits, usage, counts)
  checkCreatedEntities(tool, args, limits, usage, counts)
  checkImportGraph(tool, args, limits, usage, counts)
  checkEntityRenames(tool, args, counts)
  checkObservationBatches(args, limits, usage, counts)
  checkDeletionBatches(args, limits)
  checkUpdateBatches(args, limits)
  checkConflictResolutions(tool, args, limits, usage, counts)
  checkEntryBatches(tool, args, limits, usage, counts)
  // Soft entity/observation count caps: only a write that would raise the count is refused.
  checkUsageCounts(usage, counts, limits)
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
