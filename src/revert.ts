// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { compareStrings } from "./canonical.js"
import {
  type AliasRecord,
  type ConflictSettleRecord,
  type FoldState,
  foldState,
  type ObservationMetadataView,
  observationAttachmentKey,
  observationClearKey,
  survivingObservationSlots,
} from "./graph/fold.js"
import { type MemoryGraph, PreconditionFailedError, type PreconditionSpec } from "./graph/graph.js"
import {
  annotationDraft,
  attachmentDraft,
  compareOperations,
  confirmationDraft,
  isGraphOperation,
  metadataClearDraft,
  namesIn,
  type Operation,
  type OperationDraft,
  observationContentKey,
  relationKey,
  settleTargetKey,
} from "./graph/operations.js"
import { collectPurgeState, isOperationPurged, visibleOperations } from "./graph/purge.js"
import { transactionGroupKey } from "./graph/transactions.js"
import type { Entity, KnowledgeGraph, Relation } from "./graph/types.js"
import { parseIsoTimestamp } from "./iso.js"

export interface RevertReport {
  readonly target: {
    readonly entity?: string | undefined
    readonly session?: string | undefined
    readonly to?: string | undefined
  }
  readonly changed: boolean
  readonly applied: boolean
  readonly elements: readonly string[]
  readonly nonInvertible: readonly string[]
  readonly skipped: readonly string[]
}

function entityStateAt(graph: KnowledgeGraph, name: string): Entity | undefined {
  return graph.entities.find((entity) => entity.name === name)
}

function relationTouches(relation: Relation, name: string): boolean {
  return relation.from === name || relation.to === name
}

function operationTouchesEntity(op: Operation, name: string): boolean {
  return isGraphOperation(op) && namesIn(op).includes(name)
}

/** Operations up to and including one version, keeping every touched transaction whole. */
function operationsThrough(ops: readonly Operation[], matching: Operation): Operation[] {
  const selected = ops.filter((op) => op.id === matching.id || compareOperations(op, matching) <= 0)
  const transactionKeys = new Set<string>()
  for (const op of selected) {
    const key = transactionGroupKey(op)
    if (key !== undefined) {
      transactionKeys.add(key)
    }
  }
  if (transactionKeys.size === 0) {
    return selected
  }
  const selectedIds = new Set(selected.map((op) => op.id))
  return ops.filter((op) => {
    if (selectedIds.has(op.id)) {
      return true
    }
    const key = transactionGroupKey(op)
    return key !== undefined && transactionKeys.has(key)
  })
}

function settleTargetPresent(
  graph: KnowledgeGraph,
  target: {
    readonly entityName?: string | undefined
    readonly content?: string | undefined
    readonly from?: string | undefined
    readonly to?: string | undefined
    readonly relationType?: string | undefined
  },
): boolean {
  if (target.entityName !== undefined && target.content !== undefined) {
    const entity = graph.entities.find((candidate) => candidate.name === target.entityName)
    return entity?.observations.includes(target.content) === true
  }
  if (target.from !== undefined && target.to !== undefined && target.relationType !== undefined) {
    const key = relationKey({
      from: target.from,
      to: target.to,
      relationType: target.relationType,
    })
    return graph.relations.some((relation) => relationKey(relation) === key)
  }
  if (target.entityName !== undefined) {
    return graph.entities.some((entity) => entity.name === target.entityName)
  }
  return false
}

function annotationOf(entry: ObservationMetadataView | undefined): string {
  return JSON.stringify([entry?.source, entry?.expiresAt])
}

function confirmationOf(entry: ObservationMetadataView | undefined): string {
  return JSON.stringify([entry?.confirmedAt, entry?.confirmedBy])
}

function attachmentsOf(entry: ObservationMetadataView | undefined): string {
  return JSON.stringify(
    [...(entry?.attachments ?? [])]
      .map((attachment) => ({
        hash: attachment.hash,
        mime: attachment.mime,
        ...(attachment.name === undefined ? {} : { name: attachment.name }),
      }))
      .sort((left, right) => compareStrings(JSON.stringify(left), JSON.stringify(right))),
  )
}

function hasAnnotation(entry: ObservationMetadataView | undefined): boolean {
  return entry?.source !== undefined || entry?.expiresAt !== undefined
}

function emitAnnotation(
  drafts: OperationDraft[],
  entityName: string,
  content: string,
  entry: ObservationMetadataView | undefined,
  stamp: { readonly at: string; readonly by: string } | undefined,
): void {
  if (hasAnnotation(entry)) {
    drafts.push(
      annotationDraft(entityName, content, {
        source: entry?.source,
        expiresAt: entry?.expiresAt,
        ...(stamp === undefined ? {} : { at: stamp.at, by: stamp.by }),
      }),
    )
  }
}

function emitConfirmation(
  drafts: OperationDraft[],
  entityName: string,
  content: string,
  entry: ObservationMetadataView | undefined,
  stamp: { readonly at: string; readonly by: string } | undefined,
): void {
  if (entry?.confirmedAt !== undefined) {
    drafts.push(
      confirmationDraft(entityName, content, {
        at: stamp?.at ?? entry.confirmedAt,
        by: stamp?.by ?? entry.confirmedBy ?? "unknown",
      }),
    )
  }
}

function emitAttachments(
  drafts: OperationDraft[],
  entityName: string,
  content: string,
  entry: ObservationMetadataView | undefined,
  targetState: FoldState,
): void {
  const obsKey = observationContentKey(entityName, content)
  for (const attachment of entry?.attachments ?? []) {
    const record = targetState.attachments.get(observationAttachmentKey(obsKey, attachment.hash))
    drafts.push(
      attachmentDraft(entityName, content, {
        ...attachment,
        ...(record === undefined ? {} : { at: record.at, by: record.by }),
      }),
    )
  }
}

function compareLogical(
  left: { readonly at: string; readonly by: string },
  right: { readonly at: string; readonly by: string },
): number {
  return compareStrings(left.at, right.at) || compareStrings(left.by, right.by)
}

function earliestStamp(
  stamps: readonly { readonly at: string; readonly by: string }[],
): { readonly at: string; readonly by: string } | undefined {
  return stamps.reduce<{ readonly at: string; readonly by: string } | undefined>(
    (best, stamp) => (best === undefined || compareLogical(stamp, best) < 0 ? stamp : best),
    undefined,
  )
}

function latestStamp(
  stamps: readonly { readonly at: string; readonly by: string }[],
): { readonly at: string; readonly by: string } | undefined {
  return stamps.reduce<{ readonly at: string; readonly by: string } | undefined>(
    (best, stamp) => (best === undefined || compareLogical(stamp, best) > 0 ? stamp : best),
    undefined,
  )
}

function afterLogicalStamp(stamp: { readonly at: string; readonly by: string }): {
  readonly at: string
  readonly by: string
} {
  const parsed = Date.parse(stamp.at)
  return {
    at: Number.isNaN(parsed) ? stamp.at : new Date(parsed + 1).toISOString(),
    by: stamp.by,
  }
}

function currentFieldStamps(
  state: FoldState,
  obsKey: string,
  entityName: string,
  content: string,
  field: "annotation" | "confirmation" | "attachment",
): { readonly at: string; readonly by: string }[] {
  if (field === "annotation") {
    const record = state.annotations.get(obsKey)
    return record === undefined ? [] : [record]
  }
  if (field === "confirmation") {
    const record = state.confirmations.get(obsKey)
    return record === undefined ? [] : [record]
  }
  return [...state.attachments.values()].filter(
    (record) => record.entityName === entityName && record.content === content,
  )
}

function targetFieldStamps(
  state: FoldState,
  obsKey: string,
  entry: ObservationMetadataView | undefined,
  field: "annotation" | "confirmation" | "attachment",
): { readonly at: string; readonly by: string }[] {
  if (field === "annotation") {
    const record = state.annotations.get(obsKey)
    return record === undefined ? [] : [record]
  }
  if (field === "confirmation") {
    const record = state.confirmations.get(obsKey)
    return record === undefined ? [] : [record]
  }
  const stamps: { readonly at: string; readonly by: string }[] = []
  for (const attachment of entry?.attachments ?? []) {
    const record = state.attachments.get(observationAttachmentKey(obsKey, attachment.hash))
    if (record !== undefined) {
      stamps.push(record)
    }
  }
  return stamps
}

function clearStampFor(
  currentState: FoldState,
  targetState: FoldState,
  obsKey: string,
  entityName: string,
  content: string,
  field: "annotation" | "confirmation" | "attachment",
  targetEntry: ObservationMetadataView | undefined,
): { readonly at?: string; readonly by?: string } {
  const targetClear = targetState.clears.get(observationClearKey(obsKey, field))
  const targetStamps = targetFieldStamps(targetState, obsKey, targetEntry, field)
  if (targetClear !== undefined || targetStamps.length > 0) {
    const earliest = earliestStamp([
      ...(targetClear === undefined ? [] : [targetClear]),
      ...targetStamps,
    ])
    return earliest === undefined ? {} : { at: earliest.at, by: earliest.by }
  }
  const current = latestStamp(currentFieldStamps(currentState, obsKey, entityName, content, field))
  return current === undefined ? {} : afterLogicalStamp(current)
}

function emitMetadataDiff(
  drafts: OperationDraft[],
  entityName: string,
  content: string,
  currentEntry: ObservationMetadataView | undefined,
  targetEntry: ObservationMetadataView | undefined,
  currentState: FoldState,
  targetState: FoldState,
): void {
  const obsKey = observationContentKey(entityName, content)
  if (annotationOf(currentEntry) !== annotationOf(targetEntry)) {
    if (hasAnnotation(currentEntry)) {
      drafts.push(
        metadataClearDraft(
          entityName,
          content,
          "annotation",
          clearStampFor(
            currentState,
            targetState,
            obsKey,
            entityName,
            content,
            "annotation",
            targetEntry,
          ),
        ),
      )
    }
    const annotation = targetState.annotations.get(obsKey)
    emitAnnotation(
      drafts,
      entityName,
      content,
      targetEntry,
      annotation === undefined ? undefined : { at: annotation.at, by: annotation.by },
    )
  }
  if (confirmationOf(currentEntry) !== confirmationOf(targetEntry)) {
    if (currentEntry?.confirmedAt !== undefined) {
      drafts.push(
        metadataClearDraft(
          entityName,
          content,
          "confirmation",
          clearStampFor(
            currentState,
            targetState,
            obsKey,
            entityName,
            content,
            "confirmation",
            targetEntry,
          ),
        ),
      )
    }
    const confirmation = targetState.confirmations.get(obsKey)
    emitConfirmation(drafts, entityName, content, targetEntry, confirmation)
  }
  if (attachmentsOf(currentEntry) !== attachmentsOf(targetEntry)) {
    if ((currentEntry?.attachments ?? []).length > 0) {
      drafts.push(
        metadataClearDraft(
          entityName,
          content,
          "attachment",
          clearStampFor(
            currentState,
            targetState,
            obsKey,
            entityName,
            content,
            "attachment",
            targetEntry,
          ),
        ),
      )
    }
    emitAttachments(drafts, entityName, content, targetEntry, targetState)
  }
}

function metadataEntriesEqual(
  left: ObservationMetadataView | undefined,
  right: ObservationMetadataView | undefined,
): boolean {
  return (
    annotationOf(left) === annotationOf(right) &&
    confirmationOf(left) === confirmationOf(right) &&
    attachmentsOf(left) === attachmentsOf(right)
  )
}

function countContentOccurrences(contents: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>()
  for (const content of contents) {
    counts.set(content, (counts.get(content) ?? 0) + 1)
  }
  return counts
}

function inverseDeletedEntity(
  drafts: OperationDraft[],
  elements: string[],
  name: string,
  now: Entity,
): void {
  drafts.push({ type: "entity.delete", name })
  elements.push(`entity ${name}`)
  for (const content of new Set(now.observations)) {
    drafts.push({ type: "observation.delete", entityName: name, content })
  }
}

function inverseCreatedEntity(
  drafts: OperationDraft[],
  elements: string[],
  name: string,
  wanted: Entity,
  currentState: FoldState,
): void {
  drafts.push({ type: "entity.create", name: wanted.name, entityType: wanted.entityType })
  for (const group of currentState.observations.values()) {
    if (
      group.entityName === name &&
      survivingObservationSlots(currentState, group.entityName, group.content).length > 0
    ) {
      drafts.push({ type: "observation.delete", entityName: name, content: group.content })
    }
  }
  for (const [content, count] of countContentOccurrences(wanted.observations)) {
    for (let slot = 0; slot < count; slot += 1) {
      drafts.push({ type: "observation.add", entityName: name, content, slot })
      elements.push(`observation ${name}: ${content}`)
    }
  }
  elements.push(`entity ${name}`)
}

function addMissingObservationSlots(
  drafts: OperationDraft[],
  elements: string[],
  name: string,
  content: string,
  missing: number,
  currentSlots: ReadonlySet<number>,
  targetSlots: readonly number[],
): void {
  let remaining = missing
  for (const slot of targetSlots) {
    if (remaining <= 0) {
      break
    }
    if (currentSlots.has(slot)) {
      continue
    }
    drafts.push({ type: "observation.add", entityName: name, content, slot })
    elements.push(`observation ${name}: ${content}`)
    remaining -= 1
  }
  let nextSlot = Math.max(-1, ...currentSlots, ...targetSlots) + 1
  while (remaining > 0) {
    drafts.push({ type: "observation.add", entityName: name, content, slot: nextSlot })
    elements.push(`observation ${name}: ${content}`)
    nextSlot += 1
    remaining -= 1
  }
}

function raiseObservationCount(
  drafts: OperationDraft[],
  elements: string[],
  name: string,
  content: string,
  currentCount: number,
  targetCount: number,
  currentState: FoldState,
  stateAtTarget: FoldState,
): void {
  const currentSlots = new Set(survivingObservationSlots(currentState, name, content))
  const targetSlots = survivingObservationSlots(stateAtTarget, name, content)
  addMissingObservationSlots(
    drafts,
    elements,
    name,
    content,
    targetCount - currentCount,
    currentSlots,
    targetSlots,
  )
}

function lowerObservationCount(
  drafts: OperationDraft[],
  elements: string[],
  name: string,
  content: string,
  targetCount: number,
  replacedContents: Set<string>,
  stateAtTarget: FoldState,
): void {
  drafts.push({ type: "observation.delete", entityName: name, content })
  replacedContents.add(content)
  elements.push(`observation ${name}: ${content}`)
  for (const slot of survivingObservationSlots(stateAtTarget, name, content).slice(
    0,
    targetCount,
  )) {
    drafts.push({ type: "observation.add", entityName: name, content, slot })
    elements.push(`observation ${name}: ${content}`)
  }
}

function inverseObservationDiffs(
  drafts: OperationDraft[],
  elements: string[],
  name: string,
  now: Entity,
  wanted: Entity,
  currentState: FoldState,
  stateAtTarget: FoldState,
): Set<string> {
  const replacedContents = new Set<string>()
  const currentCounts = countContentOccurrences(now.observations)
  const targetCounts = countContentOccurrences(wanted.observations)
  for (const [content, targetCount] of targetCounts) {
    const currentCount = currentCounts.get(content) ?? 0
    if (targetCount > currentCount) {
      raiseObservationCount(
        drafts,
        elements,
        name,
        content,
        currentCount,
        targetCount,
        currentState,
        stateAtTarget,
      )
    } else if (targetCount < currentCount) {
      lowerObservationCount(
        drafts,
        elements,
        name,
        content,
        targetCount,
        replacedContents,
        stateAtTarget,
      )
    }
  }
  for (const [content, currentCount] of currentCounts) {
    if (currentCount > 0 && (targetCounts.get(content) ?? 0) === 0) {
      drafts.push({ type: "observation.delete", entityName: name, content })
      replacedContents.add(content)
      elements.push(`observation ${name}: ${content}`)
    }
  }
  return replacedContents
}

function inverseMetadataDiffs(
  drafts: OperationDraft[],
  elements: string[],
  name: string,
  now: Entity | undefined,
  wanted: Entity | undefined,
  currentState: FoldState,
  stateAtTarget: FoldState,
  replacedContents: ReadonlySet<string>,
  handledMetadata?: Set<string>,
): void {
  const metadataCurrent = currentState.metadataView()
  const metadataTarget = stateAtTarget.metadataView()
  const contents = new Set([...(now?.observations ?? []), ...(wanted?.observations ?? [])])
  for (const content of contents) {
    handledMetadata?.add(observationContentKey(name, content))
    const currentEntry = replacedContents.has(content)
      ? undefined
      : metadataCurrent.observations.get(name)?.get(content)
    const targetEntry = metadataTarget.observations.get(name)?.get(content)
    if (metadataEntriesEqual(currentEntry, targetEntry)) {
      continue
    }
    emitMetadataDiff(drafts, name, content, currentEntry, targetEntry, currentState, stateAtTarget)
    elements.push(`metadata ${name}: ${content}`)
  }
}

function entityExistsIn(graph: KnowledgeGraph, name: string): boolean {
  return graph.entities.some((entity) => entity.name === name)
}

function addInverseRelations(
  drafts: OperationDraft[],
  elements: string[],
  currentKeys: ReadonlySet<string>,
  targetKeys: ReadonlyMap<string, Relation>,
  target: KnowledgeGraph,
  seenRelations: Set<string>,
): void {
  for (const [key, relation] of targetKeys) {
    if (currentKeys.has(key) || seenRelations.has(key)) {
      continue
    }
    if (!entityExistsIn(target, relation.from) || !entityExistsIn(target, relation.to)) {
      continue
    }
    seenRelations.add(key)
    drafts.push({ type: "relation.add", ...relation })
    elements.push(`relation ${key}`)
  }
}

function deleteInverseRelations(
  drafts: OperationDraft[],
  elements: string[],
  currentRelations: readonly Relation[],
  targetKeys: ReadonlyMap<string, Relation>,
  seenRelations: Set<string>,
): void {
  for (const relation of currentRelations) {
    const key = relationKey(relation)
    if (targetKeys.has(key) || seenRelations.has(key)) {
      continue
    }
    seenRelations.add(key)
    drafts.push({ type: "relation.delete", ...relation })
    elements.push(`relation ${key}`)
  }
}

/** The draft batch changing `current` to `target` for one entity and its relations. */
function graphInverseDrafts(
  current: KnowledgeGraph,
  target: KnowledgeGraph,
  name: string,
  currentState: FoldState,
  stateAtTarget: FoldState,
  drafts: OperationDraft[],
  seenRelations: Set<string> = new Set(),
  handledMetadata?: Set<string>,
): string[] {
  const elements: string[] = []
  const now = entityStateAt(current, name)
  const wanted = entityStateAt(target, name)
  let replacedContents = new Set<string>()
  if (wanted === undefined && now !== undefined) {
    inverseDeletedEntity(drafts, elements, name, now)
  } else if (wanted !== undefined && now === undefined) {
    inverseCreatedEntity(drafts, elements, name, wanted, currentState)
  } else if (wanted !== undefined && now !== undefined) {
    if (wanted.entityType !== now.entityType) {
      drafts.push({ type: "entity.create", name, entityType: wanted.entityType })
      elements.push(`entity type ${name}`)
    }
    replacedContents = inverseObservationDiffs(
      drafts,
      elements,
      name,
      now,
      wanted,
      currentState,
      stateAtTarget,
    )
  }
  inverseMetadataDiffs(
    drafts,
    elements,
    name,
    now,
    wanted,
    currentState,
    stateAtTarget,
    replacedContents,
    handledMetadata,
  )
  // Relations touching the entity.
  const currentRelations = current.relations.filter((relation) => relationTouches(relation, name))
  const targetRelations = target.relations.filter((relation) => relationTouches(relation, name))
  const currentKeys = new Set(currentRelations.map(relationKey))
  const targetKeys = new Map(targetRelations.map((relation) => [relationKey(relation), relation]))
  addInverseRelations(drafts, elements, currentKeys, targetKeys, target, seenRelations)
  deleteInverseRelations(drafts, elements, currentRelations, targetKeys, seenRelations)
  return elements
}

function collectTouchedAliases(state: FoldState, name: string, aliases: Set<string>): void {
  for (const [alias, record] of state.aliases) {
    if (alias === name || record.target === name) {
      aliases.add(alias)
    }
  }
}

function aliasStampMatches(
  current: AliasRecord | undefined,
  target: AliasRecord | undefined,
): boolean {
  if (target === undefined) {
    return true
  }
  return current !== undefined && current.at === target.at && current.by === target.by
}

function aliasAlreadyDesired(
  current: AliasRecord | undefined,
  desired: string,
  targetStampMatches: boolean,
): boolean {
  return (
    current !== undefined && !current.removed && current.target === desired && targetStampMatches
  )
}

function aliasAlreadyRemoved(
  current: AliasRecord | undefined,
  target: AliasRecord | undefined,
  targetStampMatches: boolean,
): boolean {
  return current === undefined || (current.removed && (target === undefined || targetStampMatches))
}

function applyAliasInverseDraft(
  currentState: FoldState,
  targetState: FoldState,
  alias: string,
  drafts: OperationDraft[],
  elements: string[],
): void {
  const current = currentState.aliases.get(alias)
  const target = targetState.aliases.get(alias)
  const desired =
    target !== undefined && !target.removed && target.target !== undefined
      ? target.target
      : undefined
  const stamp = target === undefined ? undefined : { at: target.at, by: target.by }
  const targetStampMatches = aliasStampMatches(current, target)
  if (desired !== undefined) {
    if (aliasAlreadyDesired(current, desired, targetStampMatches)) {
      return
    }
    drafts.push({ type: "entity.alias", alias, target: desired, ...(stamp ?? {}) })
    elements.push(`alias ${alias}`)
    return
  }
  if (aliasAlreadyRemoved(current, target, targetStampMatches)) {
    return
  }
  drafts.push({ type: "entity.alias.remove", alias, ...(stamp ?? {}) })
  elements.push(`alias ${alias}`)
}

function aliasInverseDrafts(
  currentState: FoldState,
  targetState: FoldState,
  name: string,
  drafts: OperationDraft[],
): string[] {
  const elements: string[] = []
  const aliases = new Set<string>()
  collectTouchedAliases(currentState, name, aliases)
  collectTouchedAliases(targetState, name, aliases)
  for (const alias of [...aliases].sort()) {
    applyAliasInverseDraft(currentState, targetState, alias, drafts, elements)
  }
  return elements
}

function resolveEntityTargetState(
  ops: readonly Operation[],
  name: string,
  to: { readonly version?: string | undefined; readonly iso?: string | undefined },
): FoldState {
  if (to.iso !== undefined) {
    const parsedCut = parseIsoTimestamp(to.iso)
    if (parsedCut === undefined) {
      throw new Error(`invalid ISO timestamp ${JSON.stringify(to.iso)}`)
    }
    return foldState(ops, { cutMs: parsedCut })
  }
  const matching = ops.find((op) => op.id === to.version)
  if (matching === undefined) {
    throw new Error(`unknown version ${JSON.stringify(to.version)}`)
  }
  if (!operationTouchesEntity(matching, name)) {
    throw new Error(
      `version ${JSON.stringify(to.version)} is not a graph version of entity ${JSON.stringify(name)}`,
    )
  }
  return foldState(operationsThrough(ops, matching))
}

function rethrowPreconditionFailure(error: unknown, message: string): never {
  if (error instanceof PreconditionFailedError) {
    throw new Error(message)
  }
  throw error
}

/** F34: revert one entity to a captured version id or an ISO as-of cut. */
export async function revertEntity(
  graph: MemoryGraph,
  name: string,
  to: { readonly version?: string | undefined; readonly iso?: string | undefined },
  options: { readonly apply: boolean },
): Promise<RevertReport> {
  if ((to.version === undefined) === (to.iso === undefined)) {
    throw new Error("revert --entity requires exactly one of --version or --to <ISO>")
  }
  const ops = visibleOperations(await graph.readOperations()).visible
  const targetState = resolveEntityTargetState(ops, name, to)
  const targetGraph = targetState.graph()
  const currentState = foldState(ops)
  const currentGraph = currentState.graph()
  const drafts: OperationDraft[] = []
  const elements = graphInverseDrafts(
    currentGraph,
    targetGraph,
    name,
    currentState,
    targetState,
    drafts,
  )
  elements.push(...aliasInverseDrafts(currentState, targetState, name, drafts))
  if (!options.apply || drafts.length === 0) {
    return {
      target: { entity: name, to: to.version ?? to.iso },
      changed: drafts.length > 0,
      applied: false,
      elements,
      nonInvertible: [],
      skipped: [],
    }
  }
  const versions = await graph.graphVersions()
  const expected = versions.entities.get(name) ?? null
  try {
    await graph.appendDraftsWithPreconditions([{ kind: "entity", name, expected }], drafts)
  } catch (error) {
    rethrowPreconditionFailure(
      error,
      `revert refused: entity ${JSON.stringify(name)} moved since the plan`,
    )
  }
  return {
    target: { entity: name, to: to.version ?? to.iso },
    changed: true,
    applied: true,
    elements,
    nonInvertible: [],
    skipped: [],
  }
}

const NON_INVERTIBLE_TYPES = new Set([
  "purge.marker",
  "purge.redacted",
  "purge.ack",
  "shard.compact",
])

interface MetadataContentRef {
  readonly entityName: string
  readonly content: string
}

function selectSessionOperations(
  complete: readonly Operation[],
  session: string,
  node: string | undefined,
): Operation[] {
  return complete.filter(
    (op) =>
      (op.session === session || op.tx?.id === session || op.idempotency?.txId === session) &&
      (node === undefined || op.node === node),
  )
}

function partitionSessionOperations(
  sessionOps: readonly Operation[],
  purge: ReturnType<typeof collectPurgeState>,
): {
  readonly nonInvertible: string[]
  readonly skipped: string[]
  readonly revertable: Operation[]
} {
  const nonInvertible: string[] = []
  const skipped: string[] = []
  const revertable: Operation[] = []
  for (const op of sessionOps) {
    if (NON_INVERTIBLE_TYPES.has(op.type)) {
      nonInvertible.push(`${op.type} ${op.id}`)
      continue
    }
    if (isOperationPurged(op, purge.markers, purge.acks)) {
      skipped.push(`${op.type} ${op.id} (purged; not resurrected)`)
      continue
    }
    revertable.push(op)
  }
  return { nonInvertible, skipped, revertable }
}

function addSettleTargetEntities(
  target: Extract<Operation, { type: "conflict.settle" }>["target"],
  touched: Set<string>,
): void {
  if (target.entityName !== undefined) {
    touched.add(target.entityName)
  }
  if (target.from !== undefined) {
    touched.add(target.from)
  }
  if (target.to !== undefined) {
    touched.add(target.to)
  }
}

function addOperationEntities(op: Operation, touched: Set<string>): void {
  switch (op.type) {
    case "entity.create":
    case "entity.delete":
      touched.add(op.name)
      return
    case "observation.add":
    case "observation.delete":
      touched.add(op.entityName)
      return
    case "relation.add":
    case "relation.delete":
      touched.add(op.from)
      touched.add(op.to)
      return
    case "conflict.settle":
      addSettleTargetEntities(op.target, touched)
      return
    default:
      return
  }
}

function collectTouchedEntities(revertable: readonly Operation[]): Set<string> {
  const touched = new Set<string>()
  for (const op of revertable) {
    addOperationEntities(op, touched)
  }
  return touched
}

function collectSessionMetadataContents(
  revertable: readonly Operation[],
): Map<string, MetadataContentRef> {
  const metadataContents = new Map<string, MetadataContentRef>()
  for (const op of revertable) {
    if (
      op.type === "observation.annotate" ||
      op.type === "observation.confirm" ||
      op.type === "observation.attachment" ||
      op.type === "observation.metadata.clear"
    ) {
      metadataContents.set(observationContentKey(op.entityName, op.content), {
        entityName: op.entityName,
        content: op.content,
      })
    }
  }
  return metadataContents
}

function applySessionMetadataDiffs(
  drafts: OperationDraft[],
  elements: string[],
  metadataContents: ReadonlyMap<string, MetadataContentRef>,
  handledMetadata: ReadonlySet<string>,
  currentState: FoldState,
  targetState: FoldState,
): void {
  const metadataCurrent = currentState.metadataView()
  const metadataTarget = targetState.metadataView()
  for (const { entityName, content } of metadataContents.values()) {
    if (handledMetadata.has(observationContentKey(entityName, content))) {
      continue
    }
    const currentEntry = metadataCurrent.observations.get(entityName)?.get(content)
    const targetEntry = metadataTarget.observations.get(entityName)?.get(content)
    if (metadataEntriesEqual(currentEntry, targetEntry)) {
      continue
    }
    emitMetadataDiff(
      drafts,
      entityName,
      content,
      currentEntry,
      targetEntry,
      currentState,
      targetState,
    )
    elements.push(`metadata ${entityName}: ${content}`)
  }
}

function settleInverseState(
  prior: ConflictSettleRecord | undefined,
  presence: boolean,
): { readonly present: boolean; readonly value: string } {
  if (prior === undefined) {
    return { present: !presence, value: "" }
  }
  return { present: prior.present, value: prior.value }
}

function settleStampMatches(
  prior: ConflictSettleRecord | undefined,
  currentSettle: ConflictSettleRecord | undefined,
): boolean {
  if (prior === undefined) {
    return true
  }
  return (
    currentSettle !== undefined && currentSettle.at === prior.at && currentSettle.by === prior.by
  )
}

function settleAlreadyCurrent(
  currentSettle: ConflictSettleRecord | undefined,
  present: boolean,
  value: string,
  sameStamp: boolean,
): boolean {
  return (
    currentSettle !== undefined &&
    currentSettle.present === present &&
    currentSettle.value === value &&
    sameStamp
  )
}

function emitSettleInverseDraft(
  op: Extract<Operation, { type: "conflict.settle" }>,
  targetState: FoldState,
  currentState: FoldState,
  targetGraph: KnowledgeGraph,
  seenSettleTargets: Set<string>,
  drafts: OperationDraft[],
  elements: string[],
): void {
  const targetKey = settleTargetKey(op.target)
  if (seenSettleTargets.has(targetKey)) {
    return
  }
  seenSettleTargets.add(targetKey)
  const prior = targetState.conflictSettles.get(targetKey)
  const currentSettle = currentState.conflictSettles.get(targetKey)
  const presence = settleTargetPresent(targetGraph, op.target)
  const { present, value } = settleInverseState(prior, presence)
  const sameStamp = settleStampMatches(prior, currentSettle)
  if (settleAlreadyCurrent(currentSettle, present, value, sameStamp)) {
    return
  }
  drafts.push({
    type: "conflict.settle",
    target: op.target,
    present,
    value,
    ...(prior === undefined ? {} : { at: prior.at, by: prior.by }),
  })
  elements.push(`conflict.settle ${JSON.stringify(op.target)}`)
}

function sessionAliasUnchanged(
  currentAlias: AliasRecord | undefined,
  prior: AliasRecord | undefined,
  sameStamp: boolean,
): boolean {
  if (prior === undefined || prior.removed || prior.target === undefined) {
    return (
      currentAlias === undefined || (currentAlias.removed && (prior === undefined || sameStamp))
    )
  }
  return (
    currentAlias !== undefined &&
    !currentAlias.removed &&
    currentAlias.target === prior.target &&
    sameStamp
  )
}

function emitAliasInverseDraft(
  op: Extract<Operation, { type: "entity.alias" | "entity.alias.remove" }>,
  targetState: FoldState,
  currentState: FoldState,
  seenAliases: Set<string>,
  drafts: OperationDraft[],
  elements: string[],
): void {
  if (seenAliases.has(op.alias)) {
    return
  }
  seenAliases.add(op.alias)
  const prior = targetState.aliases.get(op.alias)
  const currentAlias = currentState.aliases.get(op.alias)
  const desiredRemoved = prior === undefined || prior.removed || prior.target === undefined
  const sameStamp = aliasStampMatches(currentAlias, prior)
  if (sessionAliasUnchanged(currentAlias, prior, sameStamp)) {
    return
  }
  const stamp = prior === undefined ? {} : { at: prior.at, by: prior.by }
  if (desiredRemoved) {
    drafts.push({ type: "entity.alias.remove", alias: op.alias, ...stamp })
  } else {
    drafts.push({ type: "entity.alias", alias: op.alias, target: prior.target, ...stamp })
  }
  elements.push(`alias ${op.alias}`)
}

async function appendSessionRevertDrafts(
  graph: MemoryGraph,
  touchedEntities: ReadonlySet<string>,
  metadataContents: ReadonlyMap<string, MetadataContentRef>,
  drafts: OperationDraft[],
): Promise<void> {
  const versions = await graph.graphVersions()
  const preconditionNames = new Set([
    ...touchedEntities,
    ...[...metadataContents.values()].map((entry) => entry.entityName),
  ])
  const specs: PreconditionSpec[] = [...preconditionNames].sort().map((name) => ({
    kind: "entity" as const,
    name,
    expected: versions.entities.get(name) ?? null,
  }))
  try {
    await graph.appendDraftsWithPreconditions(specs, drafts)
  } catch (error) {
    if (error instanceof PreconditionFailedError) {
      throw new Error(`revert refused: a target moved since the plan (${error.message})`)
    }
    throw error
  }
}

/** F34: revert the operations authored in one session (optionally by one node). */
export async function revertSession(
  graph: MemoryGraph,
  session: string,
  options: { readonly node?: string | undefined; readonly apply: boolean },
): Promise<RevertReport> {
  const target = {
    session,
    ...(options.node === undefined ? {} : { node: options.node }),
  }
  const rawOps = await graph.readOperations()
  const { complete, visible: ops } = visibleOperations(rawOps)
  const purge = collectPurgeState(rawOps)
  const sessionOps = selectSessionOperations(complete, session, options.node)
  if (sessionOps.length === 0) {
    return {
      target,
      changed: false,
      applied: false,
      elements: [],
      nonInvertible: [],
      skipped: [],
    }
  }
  const { nonInvertible, skipped, revertable } = partitionSessionOperations(sessionOps, purge)
  const revertableIds = new Set(revertable.map((op) => op.id))
  const targetOps = ops.filter((op) => !revertableIds.has(op.id))
  const targetState = foldState(targetOps)
  const targetGraph = targetState.graph()
  const currentState = foldState(ops)
  const currentGraph = currentState.graph()
  const drafts: OperationDraft[] = []
  const elements: string[] = []
  const touchedEntities = collectTouchedEntities(revertable)
  const seenRelations = new Set<string>()
  const handledMetadata = new Set<string>()
  for (const name of touchedEntities) {
    elements.push(
      ...graphInverseDrafts(
        currentGraph,
        targetGraph,
        name,
        currentState,
        targetState,
        drafts,
        seenRelations,
        handledMetadata,
      ),
    )
  }
  const metadataContents = collectSessionMetadataContents(revertable)
  applySessionMetadataDiffs(
    drafts,
    elements,
    metadataContents,
    handledMetadata,
    currentState,
    targetState,
  )
  const seenSettleTargets = new Set<string>()
  const seenAliases = new Set<string>()
  for (const op of revertable) {
    if (op.type === "conflict.settle") {
      emitSettleInverseDraft(
        op,
        targetState,
        currentState,
        targetGraph,
        seenSettleTargets,
        drafts,
        elements,
      )
    }
    if (op.type === "entity.alias" || op.type === "entity.alias.remove") {
      emitAliasInverseDraft(op, targetState, currentState, seenAliases, drafts, elements)
    }
  }
  if (purge.markers.size > 0 && skipped.length === 0) {
    skipped.push("purge markers present: erased content is not resurrected")
  }
  if (!options.apply || drafts.length === 0) {
    return {
      target,
      changed: drafts.length > 0,
      applied: false,
      elements,
      nonInvertible,
      skipped,
    }
  }
  await appendSessionRevertDrafts(graph, touchedEntities, metadataContents, drafts)
  return {
    target,
    changed: true,
    applied: true,
    elements,
    nonInvertible,
    skipped,
  }
}
