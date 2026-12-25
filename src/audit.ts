// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { Operation } from "./graph/operations.js"
import { compareOperations } from "./graph/operations.js"
import { visibleOperations } from "./graph/purge.js"

export interface AuditEntry {
  readonly id: string
  readonly ts: string
  readonly node: string
  readonly type: string
  readonly kind: string
  readonly actor?: unknown
  readonly session?: string
}

function targetLabel(op: Operation): string {
  switch (op.type) {
    case "entity.create":
    case "entity.delete":
      return op.name
    case "observation.add":
    case "observation.delete":
    case "observation.annotate":
    case "observation.confirm":
    case "observation.metadata.clear":
    case "observation.attachment":
      return `${op.entityName}: ${op.content}`
    case "relation.add":
    case "relation.delete":
      return `${op.from} -> ${op.to} : ${op.relationType}`
    case "shard.compact":
      return `generation ${op.generation}`
    default:
      return op.type
  }
}

/** Build the F16 audit trail from the operation log, hiding purged operations. */
export function auditTrail(
  ops: readonly Operation[],
  options: { readonly since?: Date | undefined; readonly session?: string | undefined } = {},
): AuditEntry[] {
  return visibleOperations(ops)
    .visible.filter((op) => {
      if (options.session !== undefined && op.session !== options.session) {
        return false
      }
      if (options.since !== undefined && Date.parse(op.ts) < options.since.getTime()) {
        return false
      }
      return true
    })
    .sort((left, right) => compareOperations(right, left))
    .map((op) => ({
      id: op.id,
      ts: op.ts,
      node: op.node,
      type: op.type,
      kind: targetLabel(op),
      ...(op.actor === undefined ? {} : { actor: op.actor }),
      ...(op.session === undefined ? {} : { session: op.session }),
    }))
}
