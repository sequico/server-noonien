// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import type { Operation } from "../graph/operations.js"
import type { CollectionGuard } from "../store/log.js"

/** A peer's per-author high-water mark: the greatest frontier it has been seen to hold. */
export type Frontier = ReadonlyMap<string, number>

/**
 * The retained peers a round did not exchange with, and how to read each one.
 *
 * `retired` and `blanket` are the two durable forms a peer's protection takes once
 * its retention window expires and its live record is dropped. They exist so that
 * bounding the retained metadata never weakens the gate: the *comparison* a peer
 * provided is materialised, not its outcome (see `docs/plan.md`, and
 * `retireSilentPeers` in `daemon.ts`, which produces them).
 */
export interface OffMesh {
  /** Retained peers (known or forgotten) this node has not exchanged with this round. */
  readonly pending: readonly string[]
  /** True for a pending peer the node can still reach (its health is not dead). */
  readonly reachable: (node: string) => boolean
  /**
   * The greatest frontier a peer has been seen to hold, or `undefined` when never reached.
   * A never-reached peer gates nothing — {@link meshState} says why.
   */
  readonly frontier: (node: string) => Frontier | undefined
  /**
   * The **retired frontier**: the elementwise maximum per author of the frontiers of
   * the peers whose retention window expired. It is one more frontier — the same
   * coverage and subset rules, over thresholds that outlive the peers that produced
   * them — so it gates the elements those peers could contest **for ever**, including
   * deletions that happen *after* the expiry (a per-element pin taken at expiry would
   * miss exactly those, which is why the comparison is kept instead; see
   * `docs/plan.md`).
   *
   * It cannot over-reach: only *accounted* peers (whose frontier is a subset of the
   * local high-water marks) are merged into it, so `retired ⊆ local` always holds and
   * the map is bounded by the shards this node holds, not by the nodes ever seen.
   */
  readonly retired: Frontier
  /**
   * True when a durable **blanket** is in force: a retired peer that was *not*
   * accounted for left "it could hold anything" behind, because its frontier could
   * not be verified and merging it would mean trusting a claim we cannot read.
   */
  readonly blanket: boolean
  /** The local node's own per-author high-water marks: everything this node holds. */
  readonly local: Frontier
  /** Optional placement seam; absent uses full-mesh placement over the resolved peers. */
  readonly placement?: PlacementFactory | undefined
}

/**
 * The knowledge state a collection must respect, distilled from the mesh: a
 * **suspended** collection drops no tombstone at all (a reachable peer was not
 * exchanged with, so unseen writes may still be in flight), while `peers` are the
 * gating frontiers — the peers off the mesh, the retired frontier, and `undefined`
 * for the durable **blanket**, the one statement left that "could hold anything"
 * nobody can identify. `local` is what this node itself holds, so a peer that holds
 * anything the node lacks is never treated as harmless.
 */
export interface Collection {
  /** True when a reachable peer is behind, so nothing may be collected. */
  readonly suspended: boolean
  /** The gating frontiers; `undefined` is a durable blanket, which covers every element. */
  readonly peers: readonly (Frontier | undefined)[]
  /** The local node's own per-author high-water marks. */
  readonly local: Frontier
  /**
   * The placement-source seam: the gate asks this contract which replicas could
   * contest an element. Full replication supplies every membership frontier through
   * {@link fullMeshPlacement}; a future placement model (partial replication) can
   * supply a subset without changing `purge.marker`/`purge.ack` or this gate's rule.
   * Absent means the default full-mesh placement over {@link peers}.
   */
  readonly placement?: Placement | undefined
}

/**
 * The replicas whose knowledge can contest an element. The full mesh returns every
 * retained frontier; a placement model will narrow the set per element.
 */
export interface Placement {
  /** The frontiers that could hold an operation on this element. */
  contesters(ops: readonly Operation[]): readonly (Frontier | undefined)[]
}

/** The default placement for full replication: every retained frontier contests every element. */
export function fullMeshPlacement(peers: readonly (Frontier | undefined)[]): Placement {
  return { contesters: () => peers }
}

/** Build the placement from the resolved peer list for a round. */
export type PlacementFactory = (peers: readonly (Frontier | undefined)[]) => Placement

/**
 * The peers that must keep gating collection: the membership's known and forgotten
 * peers, plus **every peer this node has ever exchanged with**. The second set
 * matters because membership can drop an entry (an address that serves a different
 * node) without forgetting it, and a peer that once held an operation may still
 * author a competing one — so it keeps blocking until it is revoked or departed.
 */
export function retainedPeers(
  knownOrForgotten: readonly string[],
  everReached: readonly string[],
): string[] {
  const peers = new Set(knownOrForgotten)
  for (const node of everReached) {
    peers.add(node)
  }
  return [...peers]
}

/**
 * Distill the peers a round did not cover into a collection gate. A pending peer
 * that is still reachable suspends collection entirely: it may hold writes this
 * node has not pulled, and its live frontier says nothing about them. A peer off
 * the mesh only contributes its knowledge frontier — the *causally aware* writes it
 * could have authored while away are those on the elements it already folded; a
 * peer that folded nothing on an element can only mint a coincident one, which the
 * fold decides as a concurrent genesis rather than a revival.
 *
 * A pending peer this node has **never exchanged with** contributes nothing, and the
 * reason is not leniency: a *causally aware* competitor — the only thing a retained
 * tombstone has to beat — means having folded the element, hence holding the
 * tombstone. An operation of this node leaves here only through a push, and a push is
 * an exchange recorded with the receiver's **post-push** high-water mark
 * (`peerKnowledge` in `exchange.ts`), so a tombstone that is collectable is held by
 * nobody at all. What such a peer may still hold is other authors' work, and those
 * authors gate for themselves: the peer that relayed an operation reports its author's
 * mark, and a mark this node lacks blocks on its own ({@link exceedsLocal}). A peer
 * that *reaches* this node with a push stays reachable meanwhile, which suspends the
 * round until an exchange records its frontier.
 */
export function meshState(input: OffMesh): Collection {
  const peers: (Frontier | undefined)[] = []
  for (const node of input.pending) {
    if (input.reachable(node)) {
      return { suspended: true, peers: [], local: input.local }
    }
    const frontier = input.frontier(node)
    if (frontier === undefined) {
      continue
    }
    peers.push(frontier)
  }
  // The retired frontier gates exactly like a peer off the mesh; a durable blanket is
  // the statement that something could hold anything, which the gate already reads as
  // `undefined`. Both outlive the peers they came from, so a restart cannot lose them.
  peers.push(input.retired)
  if (input.blanket) {
    peers.push(undefined)
  }
  const placement = input.placement?.(peers)
  return {
    suspended: false,
    peers,
    local: input.local,
    ...(placement === undefined ? {} : { placement }),
  }
}

/**
 * True when a frontier claims operations the local node does not hold — the peer is
 * **not accounted for**. Such a peer could hold a *relayed* operation on an element,
 * authored by a third node, that its per-author frontier cannot identify; its holdings
 * are therefore not readable as a subset of the local view, and it blocks instead.
 * One definition, shared by the gate and by the retirement decision that merges a
 * peer's frontier into the retired one: only an accounted peer may be merged.
 */
export function exceedsLocal(frontier: Frontier, local: Frontier): boolean {
  for (const [author, seq] of frontier) {
    if (seq > (local.get(author) ?? -1)) {
      return true
    }
  }
  return false
}

/**
 * Drop the authors whose writes are forfeited — `NOONIEND_REVOKED` / `NOONIEND_DEPARTED`.
 *
 * A forfeited node is refused on every route and its shard is never pulled again, so no
 * operation it authored can reach this node after the forfeit. Its author entry, however,
 * stays in the frontiers of the peers that hold its replica (and in the retired frontier),
 * and once its own shard is gone that entry reads as "holds something this node lacks" —
 * a **blanket** over every element, which is precisely the block the operator meant to
 * lift. Removing the author is therefore both sound and what makes the escape hatch work.
 *
 * A *revoked* node keeps its replica here, so its operations that we already hold still keep
 * their elements frozen through the fold (the plan will not drop a tombstone whose
 * competitor survives) — that one is `NOONIEND_DEPARTED`'s job, which discards it.
 */
export function withoutForfeited(frontier: Frontier, forfeited: ReadonlySet<string>): Frontier {
  if (![...frontier.keys()].some((author) => forfeited.has(author))) {
    return frontier
  }
  const kept = new Map<string, number>()
  for (const [author, seq] of frontier) {
    if (!forfeited.has(author)) {
      kept.set(author, seq)
    }
  }
  return kept
}

/** True when a frontier covers one of the element's operations: the peer knew it. */
function coversElement(frontier: Frontier, ops: readonly Operation[]): boolean {
  return ops.some((op) => (frontier.get(op.node) ?? -1) >= op.seq)
}

/**
 * True when no peer off the mesh could hold an operation on this element that the
 * local node has not seen.
 *
 * A peer that holds anything the local node lacks is treated as a blocker: it could
 * hold a relayed operation on this element, authored by a third node, that the local
 * node has never received — and its per-author frontier would not reveal *which*
 * element. Only when the peer's frontier is within the local node's own high-water
 * marks can its holdings be read as a subset of the local view, and then a frontier
 * that covers no operation of the element means the peer never *folded* it — so it
 * cannot have authored a competing tombstone on it, and an add it authors is a
 * concurrent genesis the fold decides, not a causally aware competitor (Invariant
 * 4.1). A **retired** frontier takes part in exactly this rule, which is what makes
 * expiry invisible to the outcome: what changes is only where the thresholds live.
 * `undefined` is the durable **blanket**: a peer retired without a frontier that could
 * be verified, so it could hold anything and covers every element.
 */
export function collectable(collection: Collection, ops: readonly Operation[]): boolean {
  if (collection.suspended) {
    return false
  }
  const placement = collection.placement ?? fullMeshPlacement(collection.peers)
  return !placement
    .contesters(ops)
    .some(
      (frontier) =>
        frontier === undefined ||
        exceedsLocal(frontier, collection.local) ||
        coversElement(frontier, ops),
    )
}

/** Wrap a collection's knowledge state as the guard a `ShardLog.gc` consults. */
export function collectionGuard(state: Collection): CollectionGuard {
  return { suspended: state.suspended, allows: (ops) => collectable(state, ops) }
}
