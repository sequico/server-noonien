// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { type FoldState, foldState, type ObservationMetadataView } from "./graph/fold.js"
import { type MemoryGraph, PreconditionFailedError, type PreconditionSpec } from "./graph/graph.js"
import {
  compareOperations,
  type Operation,
  type OperationDraft,
  observationContentKey,
  relationKey,
} from "./graph/operations.js"
import { collectPurgeState, isOperationPurged, visibleOperations } from "./graph/purge.js"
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
  switch (op.type) {
    case "entity.create":
    case "entity.delete":
      return op.name === name
    case "observation.add":
    case "observation.delete":
      return op.entityName === name
    case "relation.add":
    case "relation.delete":
      return op.from === name || op.to === name
    default:
      return false
  }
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
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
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
): void {
  if (hasAnnotation(entry)) {
    drafts.push({
      type: "observation.annotate",
      entityName,
      content,
      ...(entry?.source === undefined ? {} : { source: entry.source }),
      ...(entry?.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
    })
  }
}

function emitConfirmation(
  drafts: OperationDraft[],
  entityName: string,
  content: string,
  entry: ObservationMetadataView | undefined,
): void {
  if (entry?.confirmedAt !== undefined) {
    drafts.push({ type: "observation.confirm", entityName, content })
  }
}

function emitAttachments(
  drafts: OperationDraft[],
  entityName: string,
  content: string,
  entry: ObservationMetadataView | undefined,
): void {
  for (const attachment of entry?.attachments ?? []) {
    drafts.push({
      type: "observation.attachment",
      entityName,
      content,
      hash: attachment.hash,
      mime: attachment.mime,
      ...(attachment.name === undefined ? {} : { name: attachment.name }),
    })
  }
}

function emitMetadataDiff(
  drafts: OperationDraft[],
  entityName: string,
  content: string,
  currentEntry: ObservationMetadataView | undefined,
  targetEntry: ObservationMetadataView | undefined,
): void {
  if (annotationOf(currentEntry) !== annotationOf(targetEntry)) {
    if (hasAnnotation(currentEntry)) {
      drafts.push({
        type: "observation.metadata.clear",
        entityName,
        content,
        fields: ["annotation"],
      })
    }
    emitAnnotation(drafts, entityName, content, targetEntry)
  }
  if (confirmationOf(currentEntry) !== confirmationOf(targetEntry)) {
    if (currentEntry?.confirmedAt !== undefined) {
      drafts.push({
        type: "observation.metadata.clear",
        entityName,
        content,
        fields: ["confirmation"],
      })
    }
    emitConfirmation(drafts, entityName, content, targetEntry)
  }
  if (attachmentsOf(currentEntry) !== attachmentsOf(targetEntry)) {
    if ((currentEntry?.attachments ?? []).length > 0) {
      drafts.push({
        type: "observation.metadata.clear",
        entityName,
        content,
        fields: ["attachment"],
      })
    }
    emitAttachments(drafts, entityName, content, targetEntry)
  }
}

function survivingSlots(state: FoldState, entityName: string, content: string): number[] {
  const group = state.observations.get(observationContentKey(entityName, content))
  if (group === undefined) {
    return []
  }
  return [...group.adds.entries()]
    .filter(
      ([, add]) => group.lastDelete === undefined || compareOperations(add, group.lastDelete) > 0,
    )
    .map(([slot]) => slot)
    .sort((left, right) => left - right)
}

/** The draft batch changing `current` to `target` for one entity and its relations. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: inverse batch restores entities, observations, relations and metadata
function graphInverseDrafts(
  current: KnowledgeGraph,
  target: KnowledgeGraph,
  name: string,
  currentState: FoldState,
  stateAtTarget: FoldState,
  drafts: OperationDraft[],
  seenRelations: Set<string> = new Set(),
): string[] {
  const elements: string[] = []
  const replacedContents = new Set<string>()
  const now = entityStateAt(current, name)
  const wanted = entityStateAt(target, name)
  if (wanted === undefined && now !== undefined) {
    drafts.push({ type: "entity.delete", name })
    elements.push(`entity ${name}`)
    for (const content of new Set(now.observations)) {
      drafts.push({ type: "observation.delete", entityName: name, content })
    }
  } else if (wanted !== undefined && now === undefined) {
    drafts.push({ type: "entity.create", name: wanted.name, entityType: wanted.entityType })
    for (const [slot, content] of wanted.observations.entries()) {
      drafts.push({ type: "observation.add", entityName: name, content, slot })
      elements.push(`observation ${name}: ${content}`)
    }
    elements.push(`entity ${name}`)
  } else if (wanted !== undefined && now !== undefined) {
    if (wanted.entityType !== now.entityType) {
      drafts.push({ type: "entity.create", name, entityType: wanted.entityType })
      elements.push(`entity type ${name}`)
    }
    const currentCounts = new Map<string, number>()
    for (const content of now.observations) {
      currentCounts.set(content, (currentCounts.get(content) ?? 0) + 1)
    }
    const targetCounts = new Map<string, number>()
    for (const content of wanted.observations) {
      targetCounts.set(content, (targetCounts.get(content) ?? 0) + 1)
    }
    for (const [content, targetCount] of targetCounts) {
      const currentCount = currentCounts.get(content) ?? 0
      if (targetCount > currentCount) {
        const currentSlots = new Set(survivingSlots(currentState, name, content))
        const targetSlots = survivingSlots(stateAtTarget, name, content)
        let remaining = targetCount - currentCount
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
      } else if (targetCount < currentCount) {
        drafts.push({ type: "observation.delete", entityName: name, content })
        replacedContents.add(content)
        elements.push(`observation ${name}: ${content}`)
        for (const slot of survivingSlots(stateAtTarget, name, content).slice(0, targetCount)) {
          drafts.push({ type: "observation.add", entityName: name, content, slot })
          elements.push(`observation ${name}: ${content}`)
        }
      }
    }
    for (const [content, currentCount] of currentCounts) {
      if (currentCount > 0 && (targetCounts.get(content) ?? 0) === 0) {
        drafts.push({ type: "observation.delete", entityName: name, content })
        replacedContents.add(content)
        elements.push(`observation ${name}: ${content}`)
      }
    }
  }
  const metadataCurrent = currentState.metadataView()
  const metadataTarget = stateAtTarget.metadataView()
  const contents = new Set([...(now?.observations ?? []), ...(wanted?.observations ?? [])])
  for (const content of contents) {
    const currentEntry = replacedContents.has(content)
      ? undefined
      : metadataCurrent.observations.get(name)?.get(content)
    const targetEntry = metadataTarget.observations.get(name)?.get(content)
    if (
      annotationOf(currentEntry) === annotationOf(targetEntry) &&
      confirmationOf(currentEntry) === confirmationOf(targetEntry) &&
      attachmentsOf(currentEntry) === attachmentsOf(targetEntry)
    ) {
      continue
    }
    emitMetadataDiff(drafts, name, content, currentEntry, targetEntry)
    elements.push(`metadata ${name}: ${content}`)
  }
  // Relations touching the entity.
  const currentRelations = current.relations.filter((relation) => relationTouches(relation, name))
  const targetRelations = target.relations.filter((relation) => relationTouches(relation, name))
  const currentKeys = new Set(currentRelations.map(relationKey))
  const targetKeys = new Map(targetRelations.map((relation) => [relationKey(relation), relation]))
  for (const [key, relation] of targetKeys) {
    if (!currentKeys.has(key) && !seenRelations.has(key)) {
      const endpointsPresent =
        target.entities.some((entity) => entity.name === relation.from) &&
        target.entities.some((entity) => entity.name === relation.to)
      if (endpointsPresent) {
        seenRelations.add(key)
        drafts.push({ type: "relation.add", ...relation })
        elements.push(`relation ${key}`)
      }
    }
  }
  for (const relation of currentRelations) {
    const key = relationKey(relation)
    if (!targetKeys.has(key) && !seenRelations.has(key)) {
      seenRelations.add(key)
      drafts.push({ type: "relation.delete", ...relation })
      elements.push(`relation ${key}`)
    }
  }
  return elements
}

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: alias reversal compares current and target chains with cycle checks
function aliasInverseDrafts(
  currentState: FoldState,
  targetState: FoldState,
  name: string,
  drafts: OperationDraft[],
): string[] {
  const elements: string[] = []
  const aliases = new Set<string>()
  for (const [alias, record] of currentState.aliases) {
    if (alias === name || record.target === name) {
      aliases.add(alias)
    }
  }
  for (const [alias, record] of targetState.aliases) {
    if (alias === name || record.target === name) {
      aliases.add(alias)
    }
  }
  for (const alias of [...aliases].sort()) {
    const current = currentState.aliases.get(alias)
    const target = targetState.aliases.get(alias)
    const desired =
      target !== undefined && !target.removed && target.target !== undefined
        ? target.target
        : undefined
    if (desired !== undefined) {
      if (current !== undefined && !current.removed && current.target === desired) {
        continue
      }
      drafts.push({ type: "entity.alias", alias, target: desired })
      elements.push(`alias ${alias}`)
    } else {
      if (current === undefined || current.removed) {
        continue
      }
      drafts.push({ type: "entity.alias.remove", alias })
      elements.push(`alias ${alias}`)
    }
  }
  return elements
}

/** F34: revert one entity to a captured version id or an ISO as-of cut. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: entity revert rebuilds observations, relations, metadata and aliases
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
  let targetOps: Operation[]
  let targetCut: number
  if (to.iso !== undefined) {
    const parsedCut = parseIsoTimestamp(to.iso)
    if (parsedCut === undefined) {
      throw new Error(`invalid ISO timestamp ${JSON.stringify(to.iso)}`)
    }
    targetCut = parsedCut
    targetOps = ops.filter((op) => {
      const hlc = op.hlc ?? op.ts
      const physical = Number(hlc.split(":")[0])
      return !Number.isNaN(physical) ? physical <= targetCut : Date.parse(op.ts) <= targetCut
    })
  } else {
    const matching = ops.find((op) => op.id === to.version)
    if (matching === undefined) {
      throw new Error(`unknown version ${JSON.stringify(to.version)}`)
    }
    if (!operationTouchesEntity(matching, name)) {
      throw new Error(
        `version ${JSON.stringify(to.version)} is not a graph version of entity ${JSON.stringify(name)}`,
      )
    }
    targetCut = Date.parse(matching.ts)
    targetOps = ops.filter((op) => {
      if (op.id === matching.id) {
        return true
      }
      return compareOperations(op, matching) <= 0
    })
  }
  void targetCut
  const targetState = foldState(targetOps)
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
    if (error instanceof PreconditionFailedError) {
      throw new Error(`revert refused: entity ${JSON.stringify(name)} moved since the plan`)
    }
    throw error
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

/** F34: revert the operations authored in one session (optionally by one node). */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: session revert inverts every operation kind and reports non-invertible ones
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
  const sessionOps = complete.filter(
    (op) =>
      (op.session === session || op.tx?.id === session || op.idempotency?.txId === session) &&
      (options.node === undefined || op.node === options.node),
  )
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
  const revertableIds = new Set(revertable.map((op) => op.id))
  const targetOps = ops.filter((op) => !revertableIds.has(op.id))
  const targetState = foldState(targetOps)
  const targetGraph = targetState.graph()
  const currentState = foldState(ops)
  const currentGraph = currentState.graph()
  const drafts: OperationDraft[] = []
  const elements: string[] = []
  const touchedEntities = new Set<string>()
  const seenRelations = new Set<string>()
  for (const op of revertable) {
    switch (op.type) {
      case "entity.create":
      case "entity.delete":
        touchedEntities.add(op.name)
        break
      case "observation.add":
      case "observation.delete":
        touchedEntities.add(op.entityName)
        break
      case "relation.add":
      case "relation.delete":
        touchedEntities.add(op.from)
        touchedEntities.add(op.to)
        break
      case "conflict.settle":
        if (op.target.entityName !== undefined) {
          touchedEntities.add(op.target.entityName)
        }
        if (op.target.from !== undefined) {
          touchedEntities.add(op.target.from)
        }
        if (op.target.to !== undefined) {
          touchedEntities.add(op.target.to)
        }
        break
      default:
        break
    }
  }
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
      ),
    )
  }
  const metadataCurrent = currentState.metadataView()
  const metadataTarget = targetState.metadataView()
  const metadataContents = new Map<string, { entityName: string; content: string }>()
  for (const op of revertable) {
    if (
      op.type === "observation.annotate" ||
      op.type === "observation.confirm" ||
      op.type === "observation.attachment" ||
      op.type === "observation.metadata.clear"
    ) {
      metadataContents.set(`${op.entityName}\u0000${op.content}`, {
        entityName: op.entityName,
        content: op.content,
      })
    }
  }
  for (const { entityName, content } of metadataContents.values()) {
    const currentEntry = metadataCurrent.observations.get(entityName)?.get(content)
    const targetEntry = metadataTarget.observations.get(entityName)?.get(content)
    if (
      annotationOf(currentEntry) === annotationOf(targetEntry) &&
      confirmationOf(currentEntry) === confirmationOf(targetEntry) &&
      attachmentsOf(currentEntry) === attachmentsOf(targetEntry)
    ) {
      continue
    }
    emitMetadataDiff(drafts, entityName, content, currentEntry, targetEntry)
    elements.push(`metadata ${entityName}: ${content}`)
  }
  const seenSettleTargets = new Set<string>()
  const seenAliases = new Set<string>()
  for (const op of revertable) {
    if (op.type === "conflict.settle") {
      const targetKey = JSON.stringify(op.target)
      if (seenSettleTargets.has(targetKey)) {
        continue
      }
      seenSettleTargets.add(targetKey)
      const prior = [...targetState.conflictSettles.values()].find(
        (record) => JSON.stringify(record.target) === targetKey,
      )
      const currentSettle = currentState.conflictSettles.get(
        [...currentState.conflictSettles.entries()].find(
          ([, record]) => JSON.stringify(record.target) === targetKey,
        )?.[0] ?? "",
      )
      if (
        prior !== undefined &&
        currentSettle !== undefined &&
        prior.present === currentSettle.present &&
        prior.value === currentSettle.value
      ) {
        continue
      }
      drafts.push({
        type: "conflict.settle",
        target: op.target,
        present: prior?.present ?? !op.present,
        value: prior?.value ?? "",
      })
      elements.push(`conflict.settle ${targetKey}`)
    }
    if (op.type === "entity.alias" || op.type === "entity.alias.remove") {
      if (seenAliases.has(op.alias)) {
        continue
      }
      seenAliases.add(op.alias)
      const prior = targetState.aliases.get(op.alias)
      const currentAlias = currentState.aliases.get(op.alias)
      const desiredRemoved = prior === undefined || prior.removed || prior.target === undefined
      const same = desiredRemoved
        ? currentAlias === undefined || currentAlias.removed
        : currentAlias !== undefined &&
          !currentAlias.removed &&
          currentAlias.target === prior.target
      if (same) {
        continue
      }
      if (desiredRemoved) {
        drafts.push({ type: "entity.alias.remove", alias: op.alias })
      } else {
        drafts.push({ type: "entity.alias", alias: op.alias, target: prior.target })
      }
      elements.push(`alias ${op.alias}`)
    }
  }
  if (purge.markers.size > 0) {
    if (skipped.length === 0) {
      skipped.push("purge markers present: erased content is not resurrected")
    }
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
  return {
    target,
    changed: true,
    applied: true,
    elements,
    nonInvertible,
    skipped,
  }
}
