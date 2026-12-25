// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { FoldState } from "./graph/fold.js"
import {
  compareOperations,
  type OperationDraft,
  observationContentKey,
} from "./graph/operations.js"
import type { KnowledgeGraph } from "./graph/types.js"

/** The graph element a F12 conflict resolution targets. */
export interface ConflictTarget {
  readonly entityName?: string
  readonly content?: string
  readonly from?: string
  readonly to?: string
  readonly relationType?: string
}

export interface SettleResult {
  readonly drafts: readonly OperationDraft[]
  readonly present: boolean
  readonly value: string
  readonly reason?: string
}

function survivingSlot(state: FoldState, entityName: string, content: string): number {
  const group = state.observations.get(observationContentKey(entityName, content))
  if (group === undefined) {
    return 0
  }
  let first: number | undefined
  for (const [slot, add] of group.adds) {
    if (
      (group.lastDelete === undefined || compareOperations(add, group.lastDelete) > 0) &&
      (first === undefined || slot < first)
    ) {
      first = slot
    }
  }
  return first ?? 0
}

/**
 * F12 refresh-settle: write a fresh winning operation at the value the fold
 * shows (or a fresh delete for a drop) plus an element-scoped conflict.settle
 * record newer than every competing operation.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: refresh-settle builds fresh winning or delete drafts for each target kind
export function refreshSettleDrafts(
  graph: KnowledgeGraph,
  state: FoldState,
  target: ConflictTarget,
  keep: boolean,
): SettleResult {
  if (target.from !== undefined && target.to !== undefined && target.relationType !== undefined) {
    const relation = {
      from: target.from,
      to: target.to,
      relationType: target.relationType,
    }
    const presentNow = graph.relations.some(
      (candidate) =>
        candidate.from === relation.from &&
        candidate.to === relation.to &&
        candidate.relationType === relation.relationType,
    )
    const present = keep ? presentNow : false
    const value = `${relation.from}|${relation.to}|${relation.relationType}`
    return {
      present,
      value: present ? value : "",
      drafts: [
        present ? { type: "relation.add", ...relation } : { type: "relation.delete", ...relation },
        {
          type: "conflict.settle",
          target: relation,
          present,
          value: present ? value : "",
        },
      ],
    }
  }
  if (target.entityName !== undefined && target.content !== undefined) {
    const entity = graph.entities.find((candidate) => candidate.name === target.entityName)
    const presentNow = entity?.observations.includes(target.content) === true
    const present = keep ? presentNow : false
    const value = `${target.entityName}: ${target.content}`
    if (present && entity === undefined) {
      return { drafts: [], present: false, value: "", reason: "entity missing" }
    }
    return {
      present,
      value: present ? value : "",
      drafts: [
        present
          ? {
              type: "observation.add",
              entityName: target.entityName,
              content: target.content,
              slot: survivingSlot(state, target.entityName, target.content),
            }
          : {
              type: "observation.delete",
              entityName: target.entityName,
              content: target.content,
            },
        {
          type: "conflict.settle",
          target: { entityName: target.entityName, content: target.content },
          present,
          value: present ? value : "",
        },
      ],
    }
  }
  if (target.entityName !== undefined) {
    const entity = graph.entities.find((candidate) => candidate.name === target.entityName)
    const presentNow = entity !== undefined
    const present = keep ? presentNow : false
    const drafts: OperationDraft[] = []
    if (present && entity !== undefined) {
      drafts.push({ type: "entity.create", name: entity.name, entityType: entity.entityType })
    } else {
      for (const content of new Set(entity?.observations ?? [])) {
        drafts.push({
          type: "observation.delete",
          entityName: target.entityName,
          content,
        })
      }
      drafts.push({ type: "entity.delete", name: target.entityName })
    }
    drafts.push({
      type: "conflict.settle",
      target: { entityName: target.entityName },
      present,
      value: "",
    })
    return { present, value: "", drafts }
  }
  return { drafts: [], present: false, value: "", reason: "empty conflict target" }
}
