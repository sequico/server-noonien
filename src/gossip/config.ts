// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { hostname } from "node:os"
import { loadConfig } from "../config.js"
import { warn } from "../diagnostics.js"
import { nonEmptyTrimmed, parseCommaList, parseFlag, parseInteger } from "../env.js"
import { parseScopeName } from "../layout.js"
import { effectiveEnv } from "../settings.js"
import { type TlsPolicy, tlsPolicyFromEnv } from "../tls-policy.js"
import { formatHostPort, isPeerAddress, parseHostPort } from "./address.js"
import { MAX_SCOPES } from "./protocol.js"

/**
 * Default TCP port for the gossip service, selected from the dynamic range
 * (49152-65535). The service is deployed on a private network — Tailscale or
 * another VPN — where every peer is configured with the port instead of looking
 * it up, so no number reserved by an authority is needed.
 */
export const DEFAULT_GOSSIP_PORT = 49778

/**
 * Default retention window: 180 days. Long enough that only a node genuinely gone is
 * retired, short enough that the durable metadata a collection depends on stays
 * bounded by what is actually reachable (see `README.md` *Deletion and collection*).
 */
const DEFAULT_FORGET_AFTER = 180 * 24 * 60 * 60

/**
 * Default discovery refresh: five minutes. Long enough that re-reading the discovery
 * sources (an exec for Tailscale) stays rare, short enough that a node joining the
 * network is found without a restart.
 */
const DEFAULT_DISCOVER_INTERVAL = 300

export interface GossipTlsConfig {
  readonly cert: string
  readonly key: string
  readonly ca: string | undefined
  readonly requireClient: boolean
}

export interface GossipConfig {
  readonly directory: string
  readonly nodeId: string
  /** F5 scopes this daemon serves and replicates; default is the `scope` setting only. */
  readonly scopes: readonly string[]
  readonly listenHost: string
  readonly listenPort: number
  readonly advertise: string
  readonly staticPeers: string | undefined
  readonly dnsSrvDomain: string | undefined
  readonly tailscale: boolean
  /**
   * How often the discovery sources are re-read, in milliseconds. `0` reads them once
   * at startup only. A refresh never drops a member: it adds new candidates, which are
   * adopted on the identity handshake (see `Candidates`).
   */
  readonly discoverIntervalMs: number
  readonly intervalMs: number
  readonly suspectAfter: number
  readonly deadAfter: number
  readonly deadRetryMs: number
  readonly membershipTtlMs: number
  readonly push: boolean
  readonly revoked: ReadonlySet<string>
  /** Peers contacted per anti-entropy round (0 = every contactable peer, the full mesh). */
  readonly fanout: number
  /** Shard count at or above which the compact digest replaces the full shard list. */
  readonly digestMinShards: number
  /** Gossip membership on its own channel instead of piggybacking it on every exchange. */
  readonly channels: boolean
  /** Node ids always included in the sample, so they act as relays / super-peers. */
  readonly relay: ReadonlySet<string>
  /**
   * Collect the local shard: prune the operations a later one shadows and, once
   * every peer's shard is fully up to date, drop the surviving tombstones so a
   * deletion becomes physical. Only the shard this node authors is rewritten.
   */
  readonly gc: boolean
  /**
   * Silences after which a peer is **retired**: its protection is materialised (a
   * retired threshold, or a blanket when it holds operations this node lacks) and its
   * live record is dropped, so the durable metadata stays bounded — without ever
   * weakening the gate (see `README.md` *Deletion and collection*). `0` never retires.
   */
  readonly forgetAfterMs: number
  /**
   * Node ids explicitly departed: their writes are forfeited. The daemon discards
   * their replica, refuses them on every route and stops blocking collection on
   * them — the one explicit way to let a node that will not come back stop holding a
   * deletion hostage.
   */
  readonly departed: ReadonlySet<string>
  /**
   * URL POSTed when the stable watermark advances, so a listener learns a peer wrote
   * something. Best effort: a hook that is down never disturbs replication.
   */
  readonly hookUrl: string | undefined
  readonly tls: GossipTlsConfig | undefined
  readonly tlsPolicy: TlsPolicy
}

/**
 * Resolve the daemon configuration from the resolved v2 settings fields.
 *
 * The daemon replicates a **directory**, so `backend` must be `file` (its
 * default): `memory` and `s3` are refused rather than silently replicating a local
 * folder the server never uses.
 *
 * - `daemon.listen` — `host:port` to bind, default `0.0.0.0:49778`.
 * - `daemon.advertise` — `host:port` this node advertises, default from
 *   the listen host (or the hostname when the bind is a wildcard).
 * - `daemon.peers` — static seed list, `node@host:port` or `host:port`.
 * - `daemon.dnsSrv` — domain whose `_nooniend._tcp` SRV records
 *   are the seeds.
 * - `daemon.tailscale` — discover seeds from `tailscale status`.
 * - `daemon.discoverInterval` — seconds between discovery refreshes (default 300;
 *   `0` reads the discovery sources once at startup). A refresh only adds candidates;
 *   a candidate is adopted once it answers `/info`.
 * - `daemon.interval` — anti-entropy period in seconds (default 30).
 * - `daemon.suspectAfter` / `daemon.deadAfter` — failed exchanges that mark
 *   a peer suspect (3) and dead (6).
 * - `daemon.deadRetry` — seconds a dead peer is left alone before it is
 *   probed again (default 300).
 * - `daemon.membershipTtl` — seconds a dead peer is kept before it is
 *   forgotten entirely (default 604800, one week).
 * - `daemon.revoked` — node ids refused on every route
 *   (a revoked peer's certificate is rejected; the daemon does not sync with it).
 * - `daemon.fanout` — peers contacted per round; `0` (default) is every
 *   contactable peer, above it a random subset of that size (the adaptive
 *   topology).
 * - `daemon.digestMinShards` — shard count at or above which the
 *   compact digest replaces the full shard list (default 32; `0` always uses the
 *   digest when the peer supports it).
 * - `daemon.channels` — gossip membership on its own channel instead of
 *   piggybacking the peer list on every data exchange (default off).
 * - `daemon.relay` — node ids of a relay / super-peer
 *   that every node always samples.
 * - `daemon.gc` — collect the local shard: prune the operations a later one
 *   shadows and drop a tombstone once no peer off the mesh could hold an unseen
 *   operation on its element, so a deletion becomes physical (default on; with no
 *   peers it is immediate). Only the authored shard is rewritten; peers adopt it
 *   through the compaction generation.
 * - `daemon.departed` — node ids explicitly departed: their
 *   replica is discarded, they are refused on every route and they stop blocking
 *   collection. A node that is merely absent keeps blocking it, because it may be
 *   alive off-mesh with valid unsent writes.
 * - `daemon.forgetAfter` — seconds of silence after which a retained peer is
 *   **retired** (default 180 days; `0` never). Retirement is semantically invisible:
 *   an accounted peer's frontier is merged into the durable *retired frontier* (the
 *   same per-element decisions, one map bounded by the shards this node holds) and an
 *   unaccounted peer leaves a durable *blanket*. Nothing is forfeited — that stays
 *   `daemon.departed` — so this only bounds the metadata the gate depends on.
 * - `daemon.hookUrl` — `http(s)` URL POSTed with `{ node, watermark, scope? }` when the
 *   stable watermark advances, so a listener learns a peer wrote something (best effort;
 *   `scope` is included for non-default scopes).
 * - `daemon.tls.cert` / `key` / `ca` / `requireClient` — enable TLS;
 *   a client certificate is required by default (mTLS).
 *
 * V1 environment names are migration inputs only (see docs/configuration-env.md).
 */
export function loadGossipConfig(source: NodeJS.ProcessEnv = process.env): GossipConfig {
  const env = effectiveEnv(source)
  const base = loadConfig(env)
  // The daemon replicates a **directory**: it has no object-store backend, so with
  // `backend: "s3"` (or `"memory"`) it would replicate a local folder the server
  // never uses — doing nothing, silently, with no watchful eye on it. Refuse instead.
  if (base.backend !== "file") {
    throw new Error(
      `nooniend replicates a shard directory, but backend is "${base.backend}": ` +
        'set backend to "file" (or leave it unset)',
    )
  }
  const { host: listenHost, port: listenPort } = parseHostPort(
    env["NOONIEND_LISTEN"],
    "0.0.0.0",
    DEFAULT_GOSSIP_PORT,
  )
  const advertise = resolveAdvertise(env, listenHost, listenPort)
  const suspectAfter = parseInteger(env["NOONIEND_SUSPECT_AFTER"], 3, "daemon.suspectAfter")
  const deadAfter = parseInteger(env["NOONIEND_DEAD_AFTER"], 6, "daemon.deadAfter")
  if (deadAfter < suspectAfter) {
    throw new Error("daemon.deadAfter must be >= daemon.suspectAfter")
  }
  const hookUrl = nonEmptyTrimmed(env["NOONIEND_HOOK_URL"])
  if (hookUrl !== undefined) {
    let parsed: URL
    try {
      parsed = new URL(hookUrl)
    } catch {
      throw new Error(`daemon.hookUrl is not a URL: ${hookUrl}`)
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`daemon.hookUrl must be http or https, not ${parsed.protocol}`)
    }
  }
  const gc = parseFlag(env["NOONIEND_GC"], true, "daemon.gc")
  const fanout = parseInteger(env["NOONIEND_FANOUT"], 0, "daemon.fanout", 0)
  // A reachable peer the round did not sample *suspends* the collection, so a fanout cap
  // and tombstone collection cannot coexist: with fewer peers sampled than reachable,
  // some peer is unsampled every round and the collection would never run. Refuse the
  // combination instead of shipping it inert. (Collection is gated on a *stable round*
  // over the live set; over the peer history it needs no barrier — which is what the
  // knowledge frontier is for.)
  if (gc && fanout > 0) {
    throw new Error(
      "daemon.fanout > 0 excludes tombstone collection: a reachable peer the round " +
        "did not sample suspends it. Set daemon.fanout to 0, or turn collection off " +
        "with daemon.gc: false.",
    )
  }
  const scopes = parseDaemonScopes(env["NOONIEND_SCOPES"], base.scope)
  const tls = parseTls(env)
  assertScopesUseMtls(scopes, tls)
  const revoked = parseNodeList(env["NOONIEND_REVOKED"])
  const departed = parseNodeList(env["NOONIEND_DEPARTED"])
  if (revoked.has(base.nodeId)) {
    throw new Error(`daemon.revoked cannot list this node itself (${base.nodeId})`)
  }
  if (departed.has(base.nodeId)) {
    throw new Error(`daemon.departed cannot list this node itself (${base.nodeId})`)
  }
  return {
    directory: base.directory,
    nodeId: base.nodeId,
    scopes,
    listenHost,
    listenPort,
    advertise,
    staticPeers: nonEmptyTrimmed(env["NOONIEND_PEERS"]),
    dnsSrvDomain: nonEmptyTrimmed(env["NOONIEND_DNS_SRV"]),
    tailscale: parseFlag(env["NOONIEND_TAILSCALE"], false, "daemon.tailscale"),
    discoverIntervalMs: parseDiscoverInterval(env["NOONIEND_DISCOVER_INTERVAL"]),
    intervalMs: parseSeconds(env["NOONIEND_INTERVAL"], 30, "daemon.interval"),
    suspectAfter,
    deadAfter,
    deadRetryMs: parseSeconds(env["NOONIEND_DEAD_RETRY"], 300, "daemon.deadRetry"),
    membershipTtlMs: parseSeconds(env["NOONIEND_MEMBERSHIP_TTL"], 604_800, "daemon.membershipTtl"),
    push: parseFlag(env["NOONIEND_PUSH"], true, "daemon.push"),
    revoked,
    fanout,
    digestMinShards: parseInteger(
      env["NOONIEND_DIGEST_MIN_SHARDS"],
      32,
      "daemon.digestMinShards",
      0,
    ),
    channels: parseFlag(env["NOONIEND_CHANNELS"], false, "daemon.channels"),
    relay: parseNodeList(env["NOONIEND_RELAY"]),
    gc,
    forgetAfterMs: parseWindow(env["NOONIEND_FORGET_AFTER"]),
    departed,
    hookUrl,
    tls,
    tlsPolicy: tlsPolicyFromEnv(env, "NOONIEND_TLS", "daemon.tls"),
  }
}

/** Refuse a non-default scope unless mTLS is configured at startup. */
function assertScopesUseMtls(scopes: readonly string[], tls: GossipTlsConfig | undefined): void {
  if (scopes.some((scope) => scope !== "default") && tls?.requireClient !== true) {
    throw new Error(
      "a non-default daemon scope requires mTLS " +
        "(daemon.tls.cert, daemon.tls.key and daemon.tls.requireClient true)",
    )
  }
}

/** Parse `daemon.scopes`: comma-separated scope names; absent means the `scope` setting only. */
function parseDaemonScopes(value: string | undefined, fallback: string): readonly string[] {
  const trimmed = nonEmptyTrimmed(value)
  if (trimmed === undefined) {
    return [fallback]
  }
  const scopes: string[] = []
  for (const name of parseCommaList(trimmed).map(parseScopeName)) {
    if (!scopes.includes(name)) {
      scopes.push(name)
    }
  }
  if (scopes.length === 0) {
    throw new Error("daemon.scopes must list at least one scope")
  }
  if (scopes.length > MAX_SCOPES) {
    throw new Error(
      `daemon.scopes lists ${scopes.length} scopes; at most ${MAX_SCOPES} are supported`,
    )
  }
  return scopes
}

/**
 * The address this node tells peers to dial: `daemon.advertise`, or the bound host
 * and port. Peers dial the advertised address, not the bound one, so a deliberate
 * mismatch (a proxy or a NAT forward) is legal but a typo partitions the mesh — say it
 * loudly instead of discovering it as a silent absence. A value no peer could accept is
 * refused outright: every peer validates the entry with the same grammar, so this node
 * would be a member nowhere with nothing said about it.
 */
function resolveAdvertise(env: NodeJS.ProcessEnv, listenHost: string, listenPort: number): string {
  const wildcard = listenHost === "0.0.0.0" || listenHost === "::" || listenHost === ""
  const advertise =
    nonEmptyTrimmed(env["NOONIEND_ADVERTISE"]) ??
    formatHostPort(wildcard ? hostname() : listenHost, listenPort)
  if (!isPeerAddress(advertise)) {
    throw new Error(
      `daemon.advertise must be a host:port address peers can dial, got ${JSON.stringify(advertise)}`,
    )
  }
  const advertisePort = parseHostPort(advertise, listenHost, listenPort).port
  if (advertisePort !== listenPort) {
    warn(
      `daemon.advertise port ${advertisePort} differs from the daemon.listen port ` +
        `${listenPort}: peers dial the advertised one, so keep it only behind a forward`,
    )
  }
  return advertise
}

function parseTls(env: NodeJS.ProcessEnv): GossipTlsConfig | undefined {
  const cert = nonEmptyTrimmed(env["NOONIEND_TLS_CERT"])
  const key = nonEmptyTrimmed(env["NOONIEND_TLS_KEY"])
  if (cert === undefined && key === undefined) {
    return undefined
  }
  if (cert === undefined || key === undefined) {
    throw new Error("TLS needs both daemon.tls.cert and daemon.tls.key")
  }
  return {
    cert,
    key,
    ca: nonEmptyTrimmed(env["NOONIEND_TLS_CA"]),
    requireClient: parseFlag(env["NOONIEND_TLS_REQUIRE_CLIENT"], true, "daemon.tls.requireClient"),
  }
}

/** The largest gap a Node timer can hold, in seconds (2^31-1 ms). */
const MAX_TIMER_SECONDS = Math.floor(2_147_483_647 / 1000)

/**
 * Parse a duration given in seconds into milliseconds, rejecting a value so large
 * that its millisecond form overflows a Node timer (which would clamp the interval
 * to 1 ms and spin the loop).
 */
function parseSeconds(value: string | undefined, fallback: number, name: string): number {
  const seconds = parseInteger(value, fallback, name)
  if (seconds > MAX_TIMER_SECONDS) {
    throw new Error(`${name} is too large: at most ${MAX_TIMER_SECONDS} seconds`)
  }
  return seconds * 1000
}

/**
 * Parse the retention window, in seconds (`0` disables retirement). It is never handed
 * to a timer — it is compared against a stored timestamp — so the timer-overflow guard
 * above does not apply and 180 days is an ordinary value.
 */
function parseWindow(value: string | undefined): number {
  return parseInteger(value, DEFAULT_FORGET_AFTER, "daemon.forgetAfter", 0) * 1000
}

/**
 * Parse the discovery refresh interval, in seconds (`0` = read the sources once at
 * startup). It is compared against elapsed milliseconds, not handed to a timer, so the
 * timer-overflow guard above does not apply.
 */
function parseDiscoverInterval(value: string | undefined): number {
  return parseInteger(value, DEFAULT_DISCOVER_INTERVAL, "daemon.discoverInterval", 0) * 1000
}

/** A comma-separated list of node ids. */
function parseNodeList(value: string | undefined): ReadonlySet<string> {
  return new Set(parseCommaList(value))
}
