// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { compareStrings } from "../canonical.js"
import {
  hlcPhysicalMs,
  type IdempotencyRecord,
  type Operation,
  OperationSchema,
} from "./operations.js"

/** One transaction group as found in an operation stream. */
export interface TransactionGroup {
  readonly key: string
  readonly node: string
  readonly id: string
  readonly count: number
  readonly indexes: ReadonlySet<number>
  readonly ops: readonly Operation[]
  readonly complete: boolean
  readonly missing: readonly number[]
}

/** The composite key of a transaction id authored on one node. */
export function transactionKey(node: string, txId: string): string {
  return JSON.stringify([node, txId])
}

/** The transaction group key: a transaction id is scoped to its author shard. */
export function transactionGroupKey(op: Operation): string | undefined {
  return op.tx === undefined ? undefined : transactionKey(op.node, op.tx.id)
}

/** Keep the first occurrence of each operation id, preserving stream order. */
function uniqueOperations(ops: Iterable<Operation>): Operation[] {
  const byId = new Map<string, Operation>()
  for (const op of ops) {
    if (!byId.has(op.id)) {
      byId.set(op.id, op)
    }
  }
  return [...byId.values()]
}

/** Group every tagged operation into its transaction and report completeness. */
export function transactionGroups(ops: Iterable<Operation>): TransactionGroup[] {
  const groups = new Map<
    string,
    {
      node: string
      id: string
      count: number
      indexes: Set<number>
      ops: Operation[]
    }
  >()
  for (const op of uniqueOperations(ops)) {
    const key = transactionGroupKey(op)
    if (key === undefined || op.tx === undefined) {
      continue
    }
    const existing = groups.get(key)
    if (existing === undefined) {
      groups.set(key, {
        node: op.node,
        id: op.tx.id,
        count: op.tx.count,
        indexes: new Set([op.tx.index]),
        ops: [op],
      })
    } else {
      existing.indexes.add(op.tx.index)
      existing.ops.push(op)
      if (op.tx.count !== existing.count) {
        // A conflicted tag count can never be a complete transaction.
        existing.count = Math.max(existing.count, op.tx.count)
        existing.indexes.add(-1)
      }
    }
  }
  return [...groups.entries()]
    .map(([key, group]) => {
      const missing: number[] = []
      for (let index = 0; index < group.count; index += 1) {
        if (!group.indexes.has(index)) {
          missing.push(index)
        }
      }
      return {
        key,
        node: group.node,
        id: group.id,
        count: group.count,
        indexes: group.indexes,
        ops: group.ops,
        complete:
          missing.length === 0 &&
          !group.indexes.has(-1) &&
          group.ops.length === group.count &&
          group.indexes.size === group.count,
        missing,
      }
    })
    .sort((left, right) => compareStrings(left.key, right.key))
}

/** The transaction groups that are still missing operations. */
export function incompleteTransactionGroups(ops: Iterable<Operation>): TransactionGroup[] {
  return transactionGroups(ops).filter((group) => !group.complete)
}

/**
 * The operations visible to the fold: untagged operations and complete transaction
 * groups, in their original stream order. A v1 operation is untagged and always
 * visible; a partially replicated or torn v2 transaction stays unapplied.
 */
export function completeTransactionOperations(ops: Iterable<Operation>): Operation[] {
  const list = uniqueOperations(ops)
  const incomplete = new Set(
    incompleteTransactionGroups(list).flatMap((group) => group.ops.map((op) => op.id)),
  )
  return list.filter((op) => !incomplete.has(op.id))
}

/** Complete transactions and untagged operations at or below an HLC-physical cut. */
export function operationsAtCut(ops: Iterable<Operation>, cutMs: number): Operation[] {
  const filtered = [...ops].filter((op) => hlcPhysicalMs(op) <= cutMs)
  return completeTransactionOperations(filtered)
}

interface TransactionTagGroup {
  readonly key: string
  readonly id: string
  readonly count: number
  readonly countConflict: boolean
  readonly entries: { readonly index: number; readonly op: Operation }[]
}

function recordTaggedGroup(groups: Map<string, TransactionTagGroup>, op: Operation): void {
  if (op.tx === undefined) {
    return
  }
  const key = transactionKey(op.node, op.tx.id)
  const existing = groups.get(key)
  const group: TransactionTagGroup =
    existing === undefined
      ? { key, id: op.tx.id, count: op.tx.count, countConflict: false, entries: [] }
      : { ...existing, countConflict: existing.countConflict || existing.count !== op.tx.count }
  group.entries.push({ index: op.tx.index, op })
  groups.set(key, group)
}

function isCompleteTagGroup(
  group: TransactionTagGroup,
  sorted: readonly { readonly index: number }[],
): boolean {
  if (group.countConflict || sorted.length <= 1 || sorted.length !== group.count) {
    return false
  }
  const indexes = new Set(sorted.map((entry) => entry.index))
  return (
    sorted.length === indexes.size && sorted.every((entry, position) => entry.index === position)
  )
}

/**
 * Re-close transaction tags after a rewrite kept a subset of a shard's operations.
 * A complete group keeps its tags; a surviving single operation becomes plain
 * (single-operation writes stay untagged); a surviving multi-operation group is
 * closed again with indices `0..n-1` and count `n`.
 */
export function reconcileTransactionTags(
  ops: readonly Operation[],
  options: { readonly preserveIncomplete?: ReadonlySet<string> } = {},
): Operation[] {
  const groups = new Map<string, TransactionTagGroup>()
  for (const op of ops) {
    recordTaggedGroup(groups, op)
  }
  const replacements = new Map<string, Operation>()
  for (const group of groups.values()) {
    if (options.preserveIncomplete?.has(group.key) === true) {
      continue
    }
    const sorted = [...group.entries].sort((left, right) => left.index - right.index)
    if (isCompleteTagGroup(group, sorted)) {
      continue
    }
    if (sorted.length === 1) {
      const only = sorted[0]
      if (only !== undefined) {
        replacements.set(only.op.id, OperationSchema.parse({ ...only.op, tx: undefined }))
      }
      continue
    }
    sorted.forEach((entry, position) => {
      replacements.set(
        entry.op.id,
        OperationSchema.parse({
          ...entry.op,
          tx: { id: group.id, index: position, count: sorted.length },
        }),
      )
    })
  }
  if (replacements.size === 0) {
    return [...ops]
  }
  return ops.map((op) => replacements.get(op.id) ?? op)
}

/** The canonical key of one replicated idempotency record. */
export function idempotencyRecordKey(record: Pick<IdempotencyRecord, "actor" | "scope" | "key">) {
  return JSON.stringify([record.actor, record.scope, record.key])
}

/** One operation carrying an idempotency record, with its stream position. */
export interface IdempotencyCarrier {
  readonly op: Operation
  readonly record: IdempotencyRecord
}

/** All operations that carry an idempotency record. */
export function idempotencyCarriers(ops: Iterable<Operation>): IdempotencyCarrier[] {
  const carriers: IdempotencyCarrier[] = []
  for (const op of ops) {
    if (op.idempotency === undefined) {
      continue
    }
    if (op.tx === undefined || op.idempotency.txId === op.tx.id) {
      carriers.push({ op, record: op.idempotency })
    }
  }
  return carriers
}
