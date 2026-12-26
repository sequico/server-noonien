// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { z } from "zod"
import { isSafeNodeId } from "../sync/backend.js"

/** Ceiling on the capabilities a peer may advertise in `/info`. */
export const MAX_CAPABILITIES = 64

/** Ceiling on the scopes a daemon may serve and a peer may advertise. */
export const MAX_SCOPES = 64

/** Maximum length of one advertised capability or feature label. */
export const MAX_LABEL_LENGTH = 128

const SafeNodeIdSchema = z
  .string()
  .max(MAX_LABEL_LENGTH)
  .refine(isSafeNodeId, { message: "unsafe node id" })

/** One peer entry in the gossiped membership set. */
const PeerEntrySchema = z.object({
  node: SafeNodeIdSchema,
  address: z.string().min(1).max(256),
  version: z.number().int().min(0),
  /** Advertised `/info` capabilities, persisted with membership (F5/F13/F21). */
  capabilities: z.array(z.string().min(1).max(MAX_LABEL_LENGTH)).max(MAX_CAPABILITIES).optional(),
  /** Scope names the peer serves, advertised by v2 nodes. */
  scopes: z.array(SafeNodeIdSchema).max(MAX_SCOPES).optional(),
})

/**
 * The wire protocol revision. It is part of `/info`, so the first exchange with
 * a peer validates compatibility and a mismatch surfaces as a clear error at the
 * start of the reconciliation instead of a silent misinterpretation.
 */
export const PROTOCOL_VERSION = 1

/**
 * A capability a node advertises in `/info` alongside the protocol revision. It
 * is additive, so an older peer ignores it and a newer peer falls back cleanly:
 * `digest` means the peer serves `/shards/digest` and can reconcile its shard
 * set without exchanging the full list.
 */
export const DIGEST_CAPABILITY = "digest"

/**
 * Ceiling on the entries a peer may advertise in one list (`/membership`,
 * `/shards`). Well above any realistic mesh, it stops a hostile peer from forcing
 * unbounded local state — and per-entry outbound work — out of a single response.
 */
export const MAX_LIST_ENTRIES = 10_000

/**
 * Maximum size of a pushed operations body. The server rejects a larger request, and
 * the client derives its operation and response caps from it, so one constant bounds
 * the wire on both ends.
 */
export const MAX_WIRE_BYTES = 64 * 1024 * 1024

/**
 * Fixed bucket count of the shard digest. The digest is a root over one hash per
 * bucket, so its size is independent of the shard count and reconciliation costs
 * O(buckets) comparisons whatever the mesh size. It is part of the wire contract:
 * a digest with a different bucket count is rejected rather than silently
 * reconciled against the wrong buckets.
 */
export const DIGEST_BUCKETS = 16

/** Body of `GET /info`: this node's entry, the protocol revision and its capabilities. */
export const PeerInfoSchema = PeerEntrySchema.extend({
  protocol: z.literal(PROTOCOL_VERSION),
  capabilities: z.array(z.string().min(1).max(MAX_LABEL_LENGTH)).max(MAX_CAPABILITIES).default([]),
  /** Scope names this node serves; absent on a v1 peer (default scope only). */
  scopes: z.array(SafeNodeIdSchema).max(MAX_SCOPES).optional(),
  /** F21 time sample: responder's wall-clock milliseconds. */
  now: z.number().optional(),
})

/** F4 additive capability: `GET /shards/coverage`. */
export const COVERAGE_CAPABILITY = "coverage"
/** F5 additive capability: this node is a v2 daemon. */
export const V2_CAPABILITY = "v2"
/** F5 additive capability: the optional `?scope=<name>` parameter and `/info.scopes`. */
export const SCOPES_CAPABILITY = "scopes"

/** F21 additive capability: `GET /sync` replication view and time sample. */
export const SYNC_VIEW_CAPABILITY = "sync-view"
/** F36 additive capability: compressed exact shard snapshots. */
export const SNAPSHOTS_CAPABILITY = "snapshots"
/** F32 additive capability: blob replication routes. */
export const BLOBS_CAPABILITY = "blobs"

/** Capability names advertised by the current v2 daemon. */
export const V2_CAPABILITIES = [
  DIGEST_CAPABILITY,
  COVERAGE_CAPABILITY,
  V2_CAPABILITY,
  SCOPES_CAPABILITY,
  SYNC_VIEW_CAPABILITY,
  SNAPSHOTS_CAPABILITY,
  BLOBS_CAPABILITY,
] as const

/** True when a peer advertises a capability. */
export function hasCapability(
  info: { readonly capabilities: readonly string[] } | undefined,
  capability: string,
): boolean {
  return info?.capabilities.includes(capability) === true
}

/** Body of `GET /membership`. */
export const MembershipSchema = z.object({
  peers: z.array(PeerEntrySchema).max(MAX_LIST_ENTRIES),
})

/** One servable shard. */
const ShardSummarySchema = z.object({
  node: z.string().min(1),
  count: z.number().int().min(0),
  maxSeq: z.number().int(),
  generation: z.number().int().min(0).default(0),
})

/** Body of `GET /shards`. */
export const ShardsSchema = z.object({
  shards: z.array(ShardSummarySchema).max(MAX_LIST_ENTRIES),
})

/** One bucket of the shard digest: a hash over the bucket's shard summaries. */
const DigestBucketSchema = z.object({
  index: z.number().int().min(0),
  hash: z.string().min(1),
  count: z.number().int().min(0),
})

/**
 * Body of `GET /shards/digest`: a Merkle root over the bucket hashes plus the
 * buckets themselves. The size is fixed — a root and one hash per bucket — so it
 * does not grow with the shard count, and only the differing buckets are fetched.
 * A digest with the wrong number of buckets, or duplicate/out-of-range indexes, is
 * rejected at parse time.
 */
export const DigestSchema = z
  .object({
    root: z.string().min(1),
    buckets: z.array(DigestBucketSchema),
  })
  .superRefine((digest, ctx) => {
    if (digest.buckets.length !== DIGEST_BUCKETS) {
      ctx.addIssue({
        code: "custom",
        message: `digest must carry exactly ${DIGEST_BUCKETS} buckets`,
      })
    }
    const indexes = new Set(digest.buckets.map((bucket) => bucket.index))
    if (indexes.size !== digest.buckets.length || [...indexes].some((i) => i >= DIGEST_BUCKETS)) {
      ctx.addIssue({ code: "custom", message: "digest bucket indexes must be unique and in range" })
    }
  })

/** Body of `POST /shards/{node}/ops`. */
export const ReceiveResultSchema = z.object({
  appended: z.number().int().min(0),
  maxSeq: z.number().int(),
})

export type PeerInfoDto = z.infer<typeof PeerInfoSchema>
export type ShardSummaryDto = z.infer<typeof ShardSummarySchema>
export type DigestDto = z.infer<typeof DigestSchema>
