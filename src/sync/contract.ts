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

async function thrownError(
  action: () => Promise<unknown>,
): Promise<{ readonly error: unknown } | undefined> {
  try {
    await action()
    return undefined
  } catch (error) {
    return { error }
  }
}

async function raisesShardChanged(action: () => Promise<unknown>): Promise<boolean> {
  const thrown = await thrownError(action)
  return (
    thrown !== undefined &&
    (thrown.error instanceof ShardChangedError ||
      (thrown.error instanceof Error && thrown.error.name === "ShardChangedError"))
  )
}

async function raisesObjectChanged(action: () => Promise<unknown>): Promise<boolean> {
  const thrown = await thrownError(action)
  return (
    thrown !== undefined &&
    (thrown.error instanceof ObjectChangedError ||
      (thrown.error instanceof Error && thrown.error.name === "ObjectChangedError"))
  )
}

async function checkMissingShard(backend: SyncBackend): Promise<void> {
  const missing = await backend.read("contract-node.jsonl")
  assert(missing === undefined, "a missing shard must read as undefined")
  assert((await backend.stat("contract-node.jsonl")) === undefined, "missing shard has no stat")
}

async function checkShardAppend(backend: SyncBackend): Promise<void> {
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
  const staleAppend = await raisesShardChanged(() =>
    backend.append("contract-node.jsonl", "stale\n", firstStat.token),
  )
  assert(staleAppend, "append with a stale token raises ShardChangedError")
}

async function checkShardReplace(backend: SyncBackend): Promise<void> {
  await backend.replace("contract-node.jsonl", "replaced\n", "one\ntwo\n")
  assert(
    (await backend.read("contract-node.jsonl")) === "replaced\n",
    "replace with the current content replaces the shard",
  )
  const staleReplace = await raisesShardChanged(() =>
    backend.replace("contract-node.jsonl", "lost\n", "one\ntwo\n"),
  )
  assert(staleReplace, "replace with stale content raises ShardChangedError")
}

async function checkUnsafeShardNames(backend: SyncBackend): Promise<void> {
  await backend.putObject("unsafe..name.jsonl", "x\n", undefined)
  assert(
    !(await backend.list()).includes("unsafe..name.jsonl"),
    "list ignores shard-like objects with unsafe node ids",
  )
  for (const name of ["../escape.jsonl", "a/b.jsonl", "a..b.jsonl"]) {
    const thrown = await thrownError(() => backend.read(name))
    const refused =
      thrown !== undefined &&
      thrown.error instanceof Error &&
      /unsafe shard name/.test(thrown.error.message)
    assert(refused, `shard name ${name} must be refused`)
  }
}

async function checkScopedView(backend: SyncBackend): Promise<void> {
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
}

async function checkObjectRoundTrip(backend: SyncBackend, binary: Uint8Array): Promise<string> {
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
  return read.token
}

async function checkObjectConflicts(backend: SyncBackend, token: string): Promise<void> {
  const duplicateCreate = await raisesObjectChanged(() =>
    backend.putObject("state/contract/blob.bin", "x", undefined),
  )
  assert(duplicateCreate, "putObject(undefined) refuses an existing object")
  await backend.putObject("state/contract/blob.bin", "replaced", token)
  const replaced = await backend.getObject("state/contract/blob.bin")
  assert(
    replaced !== undefined && Buffer.from(replaced.bytes).toString("utf8") === "replaced",
    "putObject with the current token replaces the object",
  )
  const wrongToken = await raisesObjectChanged(() =>
    backend.putObject("state/contract/blob.bin", "lost", token),
  )
  assert(wrongToken, "putObject with a stale token raises ObjectChangedError")
}

async function checkObjectListing(backend: SyncBackend): Promise<void> {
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
}

async function checkObjectDelete(backend: SyncBackend): Promise<void> {
  const staleDelete = await raisesObjectChanged(() =>
    backend.deleteObject("state/contract/a.json", "wrong-token"),
  )
  assert(staleDelete, "deleteObject with a stale token raises ObjectChangedError")
  const aObject = await backend.statObject("state/contract/a.json")
  assert(aObject !== undefined, "object exists before deletion")
  await backend.deleteObject("state/contract/a.json", aObject.token)
  assert(
    (await backend.getObject("state/contract/a.json")) === undefined,
    "deleteObject removes the object",
  )
}

async function checkUnsafeObjectKeys(backend: SyncBackend): Promise<void> {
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
    const thrown = await thrownError(() => backend.getObject(key))
    const refused =
      thrown !== undefined &&
      thrown.error instanceof Error &&
      /unsafe object key/.test(thrown.error.message)
    assert(refused, `object key ${JSON.stringify(key)} must be refused`)
  }
}

/**
 * F23 backend contract test kit: exercises both layers (shard operations and the
 * binary-safe object layer) with their conditional-token semantics and key
 * validation. It throws {@link BackendContractError} on the first broken promise, so
 * a test or a CI job can assert that every built-in and third-party backend keeps
 * the contract the rest of the store relies on.
 */
export async function checkBackendContract(backend: SyncBackend): Promise<void> {
  await checkMissingShard(backend)
  await checkShardAppend(backend)
  await checkShardReplace(backend)
  assert((await backend.list()).includes("contract-node.jsonl"), "list returns present shards")
  await checkUnsafeShardNames(backend)
  await checkScopedView(backend)
  const binary = new Uint8Array([0, 1, 2, 127, 128, 254, 255])
  const token = await checkObjectRoundTrip(backend, binary)
  await checkObjectConflicts(backend, token)
  await checkObjectListing(backend)
  await checkObjectDelete(backend)
  await checkUnsafeObjectKeys(backend)
}
