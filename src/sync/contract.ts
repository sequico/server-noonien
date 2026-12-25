// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { NO_SHARD, ObjectChangedError, ShardChangedError, type SyncBackend } from "./backend.js"

/** A failure line from {@link checkBackendContract}; an empty array is a passing backend. */
export class BackendContractError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "BackendContractError"
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new BackendContractError(message)
  }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength && left.every((value, index) => value === right[index])
  )
}

/**
 * F23 backend contract test kit: exercises both layers (shard operations and the
 * binary-safe object layer) with their conditional-token semantics and key
 * validation. It throws {@link BackendContractError} on the first broken promise, so
 * a test or a CI job can assert that every built-in and third-party backend keeps
 * the contract the rest of the store relies on.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: the contract kit asserts every shard and object promise in order
export async function checkBackendContract(backend: SyncBackend): Promise<void> {
  const missing = await backend.read("contract-node.jsonl")
  assert(missing === undefined, "a missing shard must read as undefined")
  assert((await backend.stat("contract-node.jsonl")) === undefined, "missing shard has no stat")
  await backend.append("contract-node.jsonl", "one\n", NO_SHARD)
  assert(
    (await backend.read("contract-node.jsonl")) === "one\n",
    "append creates the shard from NO_SHARD",
  )
  const firstStat = await backend.stat("contract-node.jsonl")
  assert(firstStat !== undefined && firstStat.size > 0, "stat returns token and size")
  await backend.append("contract-node.jsonl", "two\n", firstStat.token)
  const secondStat = await backend.stat("contract-node.jsonl")
  assert(secondStat !== undefined && secondStat.token !== firstStat.token, "stat token moves")
  let staleAppend = false
  try {
    await backend.append("contract-node.jsonl", "stale\n", firstStat.token)
  } catch (error) {
    staleAppend =
      error instanceof ShardChangedError ||
      (error instanceof Error && error.name === "ShardChangedError")
  }
  assert(staleAppend, "append with a stale token raises ShardChangedError")
  await backend.replace("contract-node.jsonl", "replaced\n", "one\ntwo\n")
  assert(
    (await backend.read("contract-node.jsonl")) === "replaced\n",
    "replace with the current content replaces the shard",
  )
  let staleReplace = false
  try {
    await backend.replace("contract-node.jsonl", "lost\n", "one\ntwo\n")
  } catch (error) {
    staleReplace =
      error instanceof ShardChangedError ||
      (error instanceof Error && error.name === "ShardChangedError")
  }
  assert(staleReplace, "replace with stale content raises ShardChangedError")
  assert((await backend.list()).includes("contract-node.jsonl"), "list returns present shards")
  await backend.putObject("unsafe..name.jsonl", "x\n", undefined)
  assert(
    !(await backend.list()).includes("unsafe..name.jsonl"),
    "list ignores shard-like objects with unsafe node ids",
  )
  for (const name of ["../escape.jsonl", "a/b.jsonl", "a..b.jsonl"]) {
    let refused = false
    try {
      await backend.read(name)
    } catch (error) {
      refused = error instanceof Error && /unsafe shard name/.test(error.message)
    }
    assert(refused, `shard name ${name} must be refused`)
  }

  const other = backend.scoped("contract-scope")
  assert(
    (await other.read("contract-node.jsonl")) === undefined,
    "a scoped view isolates shards from the root scope",
  )
  await other.append("contract-scope.jsonl", "scoped\n")
  assert(
    (await other.read("contract-scope.jsonl")) === "scoped\n",
    "a scoped view reads its own shard",
  )

  const binary = new Uint8Array([0, 1, 2, 127, 128, 254, 255])
  assert(
    (await backend.getObject("state/contract/blob.bin")) === undefined,
    "a missing object reads as undefined",
  )
  await backend.putObject("state/contract/blob.bin", binary, undefined)
  const read = await backend.getObject("state/contract/blob.bin")
  assert(read !== undefined && bytesEqual(read.bytes, binary), "object bytes round-trip exactly")
  assert(typeof read.modifiedAt === "number" && read.modifiedAt >= 0, "modifiedAt is a number")
  const objectStat = await backend.statObject("state/contract/blob.bin")
  assert(
    objectStat !== undefined &&
      objectStat.token === read.token &&
      objectStat.size === binary.length,
    "statObject matches the read token and size",
  )
  let duplicateCreate = false
  try {
    await backend.putObject("state/contract/blob.bin", "x", undefined)
  } catch (error) {
    duplicateCreate =
      error instanceof ObjectChangedError ||
      (error instanceof Error && error.name === "ObjectChangedError")
  }
  assert(duplicateCreate, "putObject(undefined) refuses an existing object")
  await backend.putObject("state/contract/blob.bin", "replaced", read.token)
  const replaced = await backend.getObject("state/contract/blob.bin")
  assert(
    replaced !== undefined && Buffer.from(replaced.bytes).toString("utf8") === "replaced",
    "putObject with the current token replaces the object",
  )
  let wrongToken = false
  try {
    await backend.putObject("state/contract/blob.bin", "lost", read.token)
  } catch (error) {
    wrongToken =
      error instanceof ObjectChangedError ||
      (error instanceof Error && error.name === "ObjectChangedError")
  }
  assert(wrongToken, "putObject with a stale token raises ObjectChangedError")
  await backend.putObject("state/contract/a.json", "a", undefined)
  const listed = await backend.listObjects("state/contract/")
  assert(
    listed.map((entry) => entry.key).join(",") ===
      ["state/contract/a.json", "state/contract/blob.bin"].join(","),
    "listObjects returns matching keys in sorted order",
  )
  await backend.putObject("config/other.json", "{}", undefined)
  assert(
    (await backend.listObjects("state/contract/")).every((entry) =>
      entry.key.startsWith("state/contract/"),
    ),
    "listObjects filters by prefix",
  )
  let staleDelete = false
  try {
    await backend.deleteObject("state/contract/a.json", "wrong-token")
  } catch (error) {
    staleDelete =
      error instanceof ObjectChangedError ||
      (error instanceof Error && error.name === "ObjectChangedError")
  }
  assert(staleDelete, "deleteObject with a stale token raises ObjectChangedError")
  const aObject = await backend.statObject("state/contract/a.json")
  assert(aObject !== undefined, "object exists before deletion")
  await backend.deleteObject("state/contract/a.json", aObject.token)
  assert(
    (await backend.getObject("state/contract/a.json")) === undefined,
    "deleteObject removes the object",
  )
  for (const key of [
    "",
    "/abs",
    "trailing/",
    "a/../b",
    "a/./b",
    "a//b",
    "back\\slash",
    "nul\u0000",
  ]) {
    let refused = false
    try {
      await backend.getObject(key)
    } catch (error) {
      refused = error instanceof Error && /unsafe object key/.test(error.message)
    }
    assert(refused, `object key ${JSON.stringify(key)} must be refused`)
  }
}
