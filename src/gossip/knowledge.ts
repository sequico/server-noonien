// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { access, readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { writeFileAtomic } from "../atomic-file.js"
import { isRecord } from "../canonical.js"
import { isNotFound } from "../errors.js"
import { scopeDirectory } from "../paths.js"
import {
  loadSealingKey,
  openText,
  resealObjectText,
  type SealingKey,
  sealText,
} from "../sealing.js"
import { isSafeNodeId } from "../sync/backend.js"
import { MAX_CAPABILITIES, MAX_LABEL_LENGTH, MAX_SCOPES } from "./protocol.js"

/** The durable knowledge file the daemon writes inside the shard directory. */
const PEERS_FILE = ".nooniend-peers.json"

/** The key-and-location context of one peer knowledge file, stable across path spellings. */
export function peersSealingContext(path: string): string {
  const segments = path.split(/[\\/]+/).filter((segment) => segment !== "")
  const file = segments.pop()
  const scope = segments.pop()
  const parent = segments.pop()
  if (file === PEERS_FILE && parent === "scopes" && scope !== undefined && isSafeNodeId(scope)) {
    return `scopes/${scope}/${PEERS_FILE}`
  }
  return PEERS_FILE
}

/**
 * Reserved keys of the knowledge file, holding the durable protection that outlives
 * the peers that produced it. They can never collide with a peer record: a node id
 * may not contain `@` (`isSafeNodeId`), and the loader already drops any key that is
 * not a safe node id — so the peer loop reads them as "not a peer" and never throws.
 *
 * - `RETIRED_KEY` — the **retired frontier**: `author → greatest sequence`, the
 *   elementwise maximum over the peers whose retention window expired. See
 *   `docs/plan.md` (*Bounded retention*) for why the *comparison* is kept rather
 *   than the elements it once covered.
 * - `BLANKETS_KEY` — the node ids whose protection is "it could hold anything": a
 *   retired peer that was not accounted for, so its frontier could not be verified.
 */
const RETIRED_KEY = "@retired"
const BLANKETS_KEY = "@blankets"

/** The path of the durable knowledge file inside a shard directory. */
export function peersPath(directory: string): string {
  return join(directory, PEERS_FILE)
}

/**
 * Re-seal the daemon knowledge files of the root directory and every scope under
 * `scopes/` with the next key. Used by `noonien reseal`: these files live outside
 * the backend object layer and would otherwise stay unreadable under the old key.
 */
export async function resealPeerKnowledgeFiles(
  directory: string,
  oldKey: SealingKey,
  nextKey: SealingKey,
): Promise<number> {
  const directories = [directory]
  try {
    for (const entry of await readdir(join(directory, "scopes"), { withFileTypes: true })) {
      if (entry.isDirectory()) {
        directories.push(scopeDirectory(directory, entry.name))
      }
    }
  } catch (error) {
    if (!isNotFound(error)) {
      throw error
    }
  }
  let changed = 0
  for (const scopeDirectory of directories) {
    const path = peersPath(scopeDirectory)
    let raw: string
    try {
      raw = await readFile(path, "utf8")
    } catch (error) {
      if (isNotFound(error)) {
        continue
      }
      throw error
    }
    const result = resealObjectText(oldKey, nextKey, raw, peersSealingContext(path))
    if (!result.changed) {
      continue
    }
    await writeFileAtomic(path, result.text)
    changed += 1
  }
  return changed
}

/** Load one scope's durable peer knowledge under a ready sealing key. */
export function loadPeerKnowledge(
  directory: string,
  sealingKey: SealingKey | undefined,
): Promise<PeerKnowledge> {
  return PeerKnowledge.load(peersPath(directory), sealingKey)
}

/** Load one scope's durable peer knowledge from a configured key file reference. */
export function loadPeerKnowledgeForScope(
  directory: string,
  keyFile: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<PeerKnowledge> {
  const sealingKey =
    keyFile === undefined || keyFile === "" ? undefined : loadSealingKey(keyFile, env)
  return loadPeerKnowledge(directory, sealingKey)
}

/** True when a daemon has written its knowledge file in this directory. */
export async function hasPeerKnowledge(directory: string): Promise<boolean> {
  try {
    await access(peersPath(directory))
    return true
  } catch (error) {
    if (isNotFound(error)) {
      return false
    }
    throw error
  }
}

/** Fold one frontier into another, keeping the greatest sequence per author. */
function mergeMax(target: Map<string, number>, incoming: ReadonlyMap<string, number>): void {
  for (const [author, seq] of incoming) {
    if (seq > (target.get(author) ?? -1)) {
      target.set(author, seq)
    }
  }
}

/** One peer's durable record: when it was last reached and what it held then. */
interface PeerState {
  lastSeen: number
  shards: Map<string, number>
  capabilities?: readonly string[] | undefined
  scopes?: readonly string[] | undefined
}

/** The serialized shape of one peer in {@link PeerKnowledge}. */
interface StoredPeer {
  readonly lastSeen: number
  readonly shards: Record<string, number>
  readonly capabilities?: unknown
  readonly scopes?: unknown
}

/** Sanitize optional advertised capabilities from a peer record. */
function sanitizeCapabilities(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  return value
    .filter(
      (entry): entry is string =>
        typeof entry === "string" && entry.length > 0 && entry.length <= MAX_LABEL_LENGTH,
    )
    .slice(0, MAX_CAPABILITIES)
}

/** Sanitize optional advertised scopes from a peer record. */
function sanitizeScopes(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined
  }
  return value
    .filter((entry): entry is string => typeof entry === "string" && isSafeNodeId(entry))
    .slice(0, MAX_SCOPES)
}

/** True when a parsed entry has the shape of a stored peer record. */
function isStoredPeer(value: unknown): value is StoredPeer {
  if (!isRecord(value)) {
    return false
  }
  const { lastSeen, shards } = value
  if (typeof lastSeen !== "number" || !Number.isFinite(lastSeen)) {
    return false
  }
  if (!isRecord(shards)) {
    return false
  }
  // The author keys are validated here, though they are only labels in a frontier, because
  // a frontier is later merged into the retired one and written under `@retired`, whose
  // parser requires safe node ids: accepting one here would make the next start refuse the
  // file the daemon itself wrote.
  return Object.entries(shards).every(
    ([author, seq]) => isSafeNodeId(author) && typeof seq === "number" && Number.isFinite(seq),
  )
}

function storedPeerState(state: StoredPeer): PeerState {
  const capabilities = sanitizeCapabilities(state.capabilities)
  const scopes = sanitizeScopes(state.scopes)
  return {
    lastSeen: state.lastSeen,
    shards: new Map(Object.entries(state.shards)),
    ...(capabilities === undefined ? {} : { capabilities: [...capabilities] }),
    ...(scopes === undefined ? {} : { scopes: [...scopes] }),
  }
}

async function readKnowledgeText(
  path: string,
  sealingKey: SealingKey | undefined,
): Promise<string | undefined> {
  try {
    const raw = await readFile(path, "utf8")
    return sealingKey === undefined ? raw : openText(sealingKey, raw, peersSealingContext(path))
  } catch (error) {
    if (isNotFound(error)) {
      return undefined
    }
    throw error
  }
}

function parseKnowledgeRecord(text: string, path: string): Record<string, unknown> {
  if (text.trim() === "") {
    // An existing but empty file is not a record we wrote: the only way one appears
    // is a crash that lost the bytes behind the rename. Reading it as "no record"
    // would forget every frontier — and forget them *conservatively* nowhere — so it
    // stops the daemon, like any other corrupt record.
    throw new Error(
      `corrupt peer knowledge file ${path}: empty, as after a crash that lost the write`,
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    // A corrupt record is not silently read as empty: forgetting the frontier
    // could let collection drop a tombstone a peer still needs. Fail loudly.
    throw new Error(`corrupt peer knowledge file ${path}: not valid JSON`)
  }
  if (!isRecord(parsed)) {
    throw new Error(`corrupt peer knowledge file ${path}: not a JSON object`)
  }
  return parsed
}

/**
 * Read the retired frontier, failing loudly on a malformed one. A dropped threshold
 * would *unblock* an element a retired peer could still contest — exactly what a
 * malformed peer record is kept from doing by a blanket — so a corrupt reserved key
 * stops the daemon instead of being ignored.
 */
function parseRetired(value: unknown, path: string): Map<string, number> {
  const retired = new Map<string, number>()
  if (value === undefined) {
    return retired
  }
  if (!isRecord(value)) {
    throw new Error(`corrupt peer knowledge file ${path}: ${RETIRED_KEY} is not an object`)
  }
  for (const [author, seq] of Object.entries(value)) {
    if (!isSafeNodeId(author) || typeof seq !== "number" || !Number.isFinite(seq)) {
      throw new Error(`corrupt peer knowledge file ${path}: ${RETIRED_KEY} has an invalid entry`)
    }
    retired.set(author, seq)
  }
  return retired
}

/** Read the durable blanket markers, failing loudly on a malformed value (see above). */
function parseBlankets(value: unknown, path: string): Set<string> {
  const blankets = new Set<string>()
  if (value === undefined) {
    return blankets
  }
  if (!Array.isArray(value)) {
    throw new Error(`corrupt peer knowledge file ${path}: ${BLANKETS_KEY} is not an array`)
  }
  for (const node of value) {
    if (typeof node !== "string" || !isSafeNodeId(node)) {
      throw new Error(`corrupt peer knowledge file ${path}: ${BLANKETS_KEY} has an invalid entry`)
    }
    blankets.add(node)
  }
  return blankets
}

/**
 * The durable per-peer knowledge frontier: for every peer this node has exchanged
 * with, the time it happened and the greatest sequence it has been seen to hold of
 * each author's shard.
 *
 * A shard has a single writer, so a per-author high-water mark is a version
 * vector: `frontier(author) >= seq` means the peer holds every operation of
 * `author` up to `seq`. Collection consults it to decide whether an absent peer
 * could still hold an unseen operation on an element — a peer contests an element
 * only after folding it, so a peer whose frontier covers no operation of the
 * element can only mint a coincident one, a concurrent genesis the fold decides,
 * not a causally aware competitor. The
 * record is persisted because the peers that block collection are exactly the ones
 * gone the longest, across daemon restarts.
 */
export class PeerKnowledge {
  private readonly path: string
  private readonly sealingKey: SealingKey | undefined
  private readonly peers = new Map<string, PeerState>()
  /**
   * The retired frontier: the elementwise maximum per author of the frontiers of the
   * peers whose retention window expired. Durable, because a restart must not lose the
   * protection it carries. Replaced wholesale by the loader.
   */
  private retired = new Map<string, number>()
  /** Node ids whose protection is a durable blanket: a retired, unaccounted peer. */
  private blankets = new Set<string>()
  /** Set by every mutation, so a round that learned nothing does not rewrite the file. */
  private dirty = false
  /** Monotonic mutation counter, so a save cannot clear a mutation that raced its write. */
  private revision = 0
  /** True once the file has been written, which is how the daemon announces itself. */
  private written = false

  private markDirty(): void {
    this.revision += 1
    this.dirty = true
  }

  private constructor(path: string, sealingKey?: SealingKey) {
    this.path = path
    this.sealingKey = sealingKey
  }

  /** Read the record from disk; an absent file is an empty record. */
  static async load(path: string, sealingKey?: SealingKey): Promise<PeerKnowledge> {
    const knowledge = new PeerKnowledge(path, sealingKey)
    const text = await readKnowledgeText(path, sealingKey)
    if (text === undefined) {
      return knowledge
    }
    const record = parseKnowledgeRecord(text, path)
    // The reserved keys first: a malformed peer record below adds a blanket, and
    // replacing the set afterwards would drop it.
    knowledge.retired = parseRetired(record[RETIRED_KEY], path)
    knowledge.blankets = parseBlankets(record[BLANKETS_KEY], path)
    for (const [node, state] of Object.entries(record)) {
      // A node id that is not a safe shard stem cannot be a peer, and its key can
      // never be read as a shard: nothing to protect, nothing to report.
      if (!isSafeNodeId(node)) {
        continue
      }
      if (!isStoredPeer(state)) {
        // A record we cannot read is a peer whose protection we do not know. Dropping
        // it would read as "this node holds nothing" — an unblock, not a conservative
        // skip — so it keeps a blanket instead: every element stays pinned until an
        // operator resolves it, and the counter says which peer is the reason.
        knowledge.blankets.add(node)
        continue
      }
      knowledge.peers.set(node, storedPeerState(state))
    }
    return knowledge
  }

  /**
   * Record the frontier a peer reported and the time it was reached. The stored
   * frontier is the **greatest** ever seen per author: once a peer is known to have
   * held an operation it keeps counting as a possible author of a competing one —
   * even after it compacts it away — so a later, smaller report cannot erase the
   * knowledge (a peer that once knew an element may still have written on it).
   */
  record(
    node: string,
    shards: ReadonlyMap<string, number>,
    now: number,
    meta: {
      readonly capabilities?: readonly string[] | undefined
      readonly scopes?: readonly string[] | undefined
    } = {},
  ): void {
    const previous = this.peers.get(node)
    const merged = new Map(previous?.shards ?? [])
    mergeMax(merged, shards)
    const capabilities = sanitizeCapabilities(meta.capabilities ?? previous?.capabilities)
    const scopes = sanitizeScopes(meta.scopes ?? previous?.scopes)
    if (this.blankets.delete(node)) {
      this.markDirty()
    }
    this.peers.set(node, {
      lastSeen: now,
      shards: merged,
      ...(capabilities === undefined ? {} : { capabilities: [...capabilities] }),
      ...(scopes === undefined ? {} : { scopes: [...scopes] }),
    })
    this.markDirty()
  }

  /** Capabilities a peer advertised when last reached. */
  capabilities(node: string): readonly string[] | undefined {
    return this.peers.get(node)?.capabilities
  }

  /** Scopes a peer advertised serving when last reached. */
  scopes(node: string): readonly string[] | undefined {
    return this.peers.get(node)?.scopes
  }

  /**
   * Fold a retired peer's frontier into the **retired frontier**, the elementwise
   * maximum per author. The maximum is exactly the union of the per-element decisions
   * the peers would have made — `collectable` asks "does *any* frontier cover an
   * operation of the element?" — so retiring a peer changes where the thresholds live,
   * never which elements are guarded. Two consequences worth stating:
   *
   * - it covers **future** deletions too, because the comparison is kept rather than a
   *   snapshot of its outcome at expiry time (`docs/plan.md`);
   * - it is permanent: a maximum cannot be un-merged, so a node must be departed
   *   *before* its window expires if its contribution must be lifted.
   */
  retire(frontier: ReadonlyMap<string, number>): void {
    mergeMax(this.retired, frontier)
    this.markDirty()
  }

  /**
   * Record that a retired peer's holdings could be anything: it was not accounted for,
   * so its frontier could not be verified and must not be merged. The statement the
   * gate applies — "it could hold a relayed operation on any element" — is preserved
   * durably, while the unverifiable frontier itself is dropped.
   */
  blanket(node: string): void {
    this.blankets.add(node)
    this.markDirty()
  }

  /** The retired frontier, elementwise-maximum per author. */
  retiredFrontier(): ReadonlyMap<string, number> {
    return this.retired
  }

  /**
   * How many durable blankets are in force; more than zero blocks every element.
   * Blankets of nodes whose writes the operator forfeited do not gate collection.
   */
  blanketCount(forfeited?: ReadonlySet<string>): number {
    if (forfeited === undefined || forfeited.size === 0) {
      return this.blankets.size
    }
    let count = 0
    for (const node of this.blankets) {
      if (!forfeited.has(node)) {
        count += 1
      }
    }
    return count
  }

  /**
   * Drop a peer's live record. Used when a peer is **retired**: its protection has
   * been materialised (into the retired frontier or a blanket), so the record — which
   * is what cost a per-round lookup and a metric series — is no longer needed.
   */
  forget(node: string): void {
    if (this.peers.delete(node)) {
      this.markDirty()
    }
  }

  /**
   * Drop everything a node left behind: its live record **and** its blanket. This is
   * the explicit departure (`daemon.revoked` / `daemon.departed`), the one place
   * an operator accepts that the node's writes are expendable. The retired frontier is
   * deliberately not touched — see {@link retire}.
   */
  depart(node: string): void {
    if (this.peers.delete(node) || this.blankets.delete(node)) {
      this.markDirty()
    }
  }

  /** What a peer held at the last exchange, or `undefined` when never reached. */
  frontier(node: string): ReadonlyMap<string, number> | undefined {
    return this.peers.get(node)?.shards
  }

  /** When a peer was last reached, or `undefined` when never reached. */
  lastSeen(node: string): number | undefined {
    return this.peers.get(node)?.lastSeen
  }

  /** Every peer this node has ever exchanged with. */
  nodes(): string[] {
    return [...this.peers.keys()]
  }

  /**
   * Persist atomically, so a crash cannot leave a half-written record. Returns
   * whether anything was written: the first call always is — that file is how the
   * daemon announces it owns the directory — and after that only when a record
   * changed, so a round that learned nothing costs no write.
   */
  async save(): Promise<boolean> {
    if (!this.dirty && this.written) {
      return false
    }
    // Object.fromEntries creates own properties, so a peer literally named
    // "__proto__" is written instead of mutating the record's prototype and
    // vanishing from the file (dropping its frontier and unblocking a deletion).
    const stored: Record<string, unknown> = Object.fromEntries(
      [...this.peers].map(([node, state]) => [
        node,
        {
          lastSeen: state.lastSeen,
          shards: Object.fromEntries(state.shards),
          ...(state.capabilities === undefined ? {} : { capabilities: state.capabilities }),
          ...(state.scopes === undefined ? {} : { scopes: state.scopes }),
        },
      ]),
    )
    // The reserved keys are written only when they carry something, so a single-node
    // directory keeps the file it always had.
    if (this.retired.size > 0) {
      stored[RETIRED_KEY] = Object.fromEntries(this.retired)
    }
    if (this.blankets.size > 0) {
      stored[BLANKETS_KEY] = [...this.blankets].sort()
    }
    // Synced before the rename: a rename is atomic, but without the sync the rename
    // can be durable while the bytes behind it are not, and a power cut can leave an
    // empty file — which the loader refuses rather than reads as "no record", so the
    // record is never silently forgotten.
    const body = `${JSON.stringify(stored)}\n`
    const revision = this.revision
    await writeFileAtomic(
      this.path,
      this.sealingKey === undefined
        ? body
        : sealText(this.sealingKey, body, peersSealingContext(this.path)),
    )
    this.written = true
    this.dirty = this.revision !== revision
    return true
  }
}
