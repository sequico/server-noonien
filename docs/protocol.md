# The `nooniend` wire protocol

Normative description of the protocol the `nooniend` daemon speaks over the network, as implemented
in `src/gossip/`. It is the technical reference for interoperability, for reviewing the replication
design, and for the port and discovery model of the service (see [Port](#port)). The CRDT fold is
described in [Concepts](concepts.md), scope deployment and certificate grants in
[Scopes](scopes.md), and daemon configuration in
[`configuration.md`](configuration.md#daemon); configuration is not repeated here.

## At a glance

| Concern                 | Protocol choice                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transport               | HTTP/1.1 over TCP, optional TLS with client certificates (mTLS, on by default when TLS is configured)                                                                                                                                                                                                                                                                                                                                                                              |
| Default port            | `49778` (`daemon.listen`, default `0.0.0.0:49778`); every peer must use the same port                                                                                                                                                                                                                                                                                                                                                                                              |
| Identity                | Node id (unique per machine), advertised `host:port`, integer version; header `x-noonien-node` + TLS certificate CN                                                                                                                                                                                                                                                                                                                                                                |
| Discovery               | Static seeds (`daemon.peers`), DNS SRV (`_nooniend._tcp`), Tailscale (`daemon.tailscale`); a `node@host:port` static seed joins directly on the first discovery only, while DNS SRV, Tailscale and bare candidates must answer `GET /info` first                                                                                                                                                                                                                                   |
| Data model              | Append-only operation log as NDJSON; idempotent, commutative, convergent fold                                                                                                                                                                                                                                                                                                                                                                                                      |
| Replication             | Push the node's own shards (base plus `-import`, `-restore`, `-daemon` variants), pull peer replicas; push on change + periodic anti-entropy (`daemon.interval`)                                                                                                                                                                                                                                                                                                                   |
| Efficiency              | `seq`-based deltas, 8 MiB push batches, fixed 16-bucket digest at/above `daemon.digestMinShards`, snapshots with byte-range resume, blob routes                                                                                                                                                                                                                                                                                                                                    |
| Capabilities (additive) | `digest`, `coverage`, `v2`, `scopes`, `sync-view`, `snapshots`, `blobs`; protocol revision `1`                                                                                                                                                                                                                                                                                                                                                                                     |
| Errors                  | `{"error":"<message>"}`; `400` malformed (including invalid scope/after cursor/digest buckets, invalid UTF-8, malformed or unsafe node id), `403` unauthorized/revoked/scope, `404` unknown path or wrong method, `405` method on the operations route or local sync listener, `413` too large or `/graph` ceiling, `416` unsupported/unsatisfiable range, `429` rate/concurrency/bytes limit with `Retry-After: 1`, `500` internal, `503` server is draining, `507` shard ceiling |

Quick probes:

```sh
curl -s http://127.0.0.1:49778/health
curl -s http://127.0.0.1:49778/info | jq
curl -s http://127.0.0.1:49778/status | jq
curl -s 'http://127.0.0.1:49778/shards' | jq
```

The rest of this document is the normative reference for every route, operation
type, synchronization rule, limit and security boundary.

## Role

`nooniend` replicates each node's shard directory **peer to peer** so that several machines share one
knowledge graph with no shared folder and no central server. Each node owns its base shard
(`<node>.jsonl`) plus one-off `<node>-import`, `<node>-restore` and `<node>-daemon` shards; the daemon
only ever pushes its own shards and pulls the shards it replicates, so the single-writer rule holds.
Replication is **idempotent and best-effort**: the operations form an append-only log and the merged
state is the fold of all shards, so delivery needs no ordering and no consensus, only eventual
completeness.

## Transport

- **TCP.** The daemon binds a single, configurable TCP port (`daemon.listen`; see
  [`configuration.md`](configuration.md#daemon)).
- **HTTP/1.1.** Requests and responses use the Node.js `http`/`https` stack; a client uses one request
  per message (no persistent application session, no WebSocket, no multiplexing).
- **Optional TLS.** When a certificate and key are configured the service speaks **HTTPS**; with
  `daemon.tls.requireClient` (on by default) it also requires a **client certificate** and
  verifies it against `daemon.tls.ca`, or the system trust store when no CA is set (mTLS). The CA
  is optional; client connections always verify the peer certificate. Plain HTTP is intended only
  on a trusted underlay — a VPN (WireGuard, Tailscale, …) or a LAN.
- **No broadcast or multicast.** Peers are reached by unicast at a known `host:port`; discovery
  produces candidate addresses that are then contacted directly.

## Identity, announcement and discovery

- Every node has a **node id** (unique per machine), a **`host:port` address**, and an integer
  **version** (a logical stamp set when the node starts, so a restart is a fresh identity; used only
  to detect staleness in gossip, never as the protocol revision).
- A discovery source (Tailscale, `_nooniend._tcp` DNS SRV records, or a bare static address)
  returns **candidates**. A candidate is adopted into the membership only after it answers
  `GET /info`; the node id always comes from that answer, never from the discovery source, so a
  device on the network that does not run `nooniend` is never adopted. A static `node@host:port`
  seed names its node id explicitly: it is operator intent and enters the membership directly on
  the first discovery only. Later discovery refreshes never re-seed it directly; they add
  candidates (DNS SRV and Tailscale always produce candidates) that must answer `GET /info`. A
  static seed without a port takes the daemon's configured `daemon.listen` port (an SRV record
  supplies its own port, with the configured port as fallback).
- Every request carries the caller's identity in three request headers:

  | Header              | Meaning                                |
  | ------------------- | -------------------------------------- |
  | `x-noonien-node`    | The caller's node id (a path-safe id). |
  | `x-noonien-address` | The caller's advertised `host:port`.   |
  | `x-noonien-version` | The caller's integer version.          |

  A header never revives a peer's liveness on its own — only a client certificate does that, since any
  host that can open a socket can send a header — and it never decides where the node dials next. A
  caller that is **not** a member yet is never adopted from these headers. It is offered as a
  discovery candidate instead: the **host the request came from** with the port it announced — never
  its advertised host, so an announced address cannot point the dialer elsewhere — and the candidate
  joins the membership only after answering `GET /info`, which is also where its node id comes from.
  This is how a statically-seeded joiner is discovered by the seeds it reached.

## Messages

All routes are read-only except the operations push. Responses are `application/json`, except the
`GET /shards/{node}/ops` response and the gzip-compressed `/shards/{node}/snapshot` body, which are
`application/x-ndjson` (one operation per line). A `POST /shards/{node}/ops` request body is NDJSON
and its response is JSON `{"appended","maxSeq"}`.

| Method | Path                         | Response                                                                                                                                                                                                                     |
| ------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/health`                    | Liveness: `{"status":"ok"}`.                                                                                                                                                                                                 |
| `GET`  | `/info`                      | This node's entry (`node`, `address`, `version`, optional `capabilities`/`scopes`), the protocol revision (`protocol`), the advertised `capabilities`, served `scopes` and responder clock `now` milliseconds.               |
| `GET`  | `/sync`                      | Replication view for one scope: per-peer health, last exchange, clock skew, per-shard acknowledged/local/lag sequences, stable watermark and blockers. Also served on the local loopback listener (see below).               |
| `GET`  | `/peers`                     | The peer set with live health, the local node included: `{"peers":[{"node","address","version","capabilities?","scopes?","health"}]}`, `health` one of `alive`, `suspect`, `dead`.                                           |
| `GET`  | `/membership`                | The peer set without health, the local node included — the payload nodes gossip: `{"peers":[{"node","address","version","capabilities?","scopes?"}]}`.                                                                       |
| `GET`  | `/status`                    | Summary: `{"node","version","protocol","uptimeSec","shards","peers":{"total","alive","suspect","dead"}}` (peer counts exclude the local node).                                                                               |
| `GET`  | `/graph`                     | The whole knowledge graph folded from the replicas on disk through the purge view: `{"entities","relations"}`. Above 50 000 operations it answers `413` and asks for the shards, which serve the same data a page at a time. |
| `GET`  | `/shards`                    | Per-shard summaries: `{"shards":[{"node","count","maxSeq","generation"}]}`.                                                                                                                                                  |
| `GET`  | `/shards/digest`             | The shard digest: `{"root","buckets":[{"index","hash","count"}]}`. With `?buckets=1,3,5`, just those buckets' summaries as `{"shards":[…]}`.                                                                                 |
| `GET`  | `/shards/coverage`           | Per-shard coverage: `{"shards":[{"node","generation","maxSeq","sequenceCount","coverageDigest","contentDigest","ranges"}]}`.                                                                                                 |
| `GET`  | `/shards/{node}/snapshot`    | Gzip-compressed `application/x-ndjson` exact shard sequence at `(generation, maxSeq)` with checksum/length headers and `Range` byte-offset resume; filtered by scope grant and purge view.                                   |
| `GET`  | `/shards/{node}/ops?after=N` | The operations of `{node}` after sequence `N`, as `application/x-ndjson` (see below).                                                                                                                                        |
| `POST` | `/shards/{node}/ops`         | Append operations to `{node}`'s replica (NDJSON request body); answers JSON `{"appended","maxSeq"}`. Accepts only operations authored by `{node}`.                                                                           |
| `HEAD` | `/blobs/{hash}`              | Blob metadata: `content-type`, `content-length` and `x-noonien-sha256`; `404` when absent.                                                                                                                                   |
| `GET`  | `/blobs/{hash}`              | Blob bytes with `x-noonien-sha256`; supports single-range `Range` (partial `206`, unsatisfiable `416`).                                                                                                                      |
| `GET`  | `/metrics`                   | Prometheus metrics (`text/plain; version=0.0.4`).                                                                                                                                                                            |
| `GET`  | `/watermark`                 | Per-shard stable high-water mark across the contactable peers: `{"<node>": <seq>, …}`.                                                                                                                                       |

Snapshot responses carry a versioned content-addressed manifest in the
`x-noonien-snapshot-format` (`noonien-shard-snapshot`), `x-noonien-snapshot-version` (`1`) and
`x-noonien-snapshot-address` (the compressed body's SHA-256 content address) headers beside the
node, generation, max sequence, length and digest headers. The same single-range parser serves blob
and snapshot `Range` headers: one explicit or suffix range, with an end past the body clipped; a
multi-range or unsupported syntax answers `416` `unsupported range`, and an unsatisfiable range
answers `416` `range not satisfiable` with `content-range: bytes */<length>`.

Error statuses are part of the wire contract:

- `400`: malformed input — invalid scope syntax, invalid `after` cursor, invalid digest bucket list,
  request body not valid UTF-8, malformed or unsafe node id in a path, malformed or invalid pushed
  NDJSON lines or a torn tail, or an operation belonging to another node.
- `403`: unauthorized or revoked caller, a scope not granted or not served, a push refused
  (including a push for the local node's own shard, or a shard whose owner does not match the client
  certificate), or an invalid local sync token.
- `404`: unknown path, a wrong method on a non-operations route, or an absent blob.
- `405`: an unsupported method on the `/shards/{node}/ops` route, or a non-`GET` method on the local
  `/sync` listener with a valid token.
- `413`: oversized request body or a `/graph` fold past its operation ceiling.
- `416`: unsupported or unsatisfiable byte range.
- `429`: per-peer request rate, concurrent connection cap or per-peer byte budget exceeded; the
  response carries `Retry-After: 1` and a named limit in `error`.
- `500`: internal failure; `503`: `server is draining` (with `connection: close`); `507`: the store
  already holds as many shards as a peer may advertise.

Every error body is `{"error":"<message>"}` and never echoes server-side state.

## Operations

The operations routes carry an **append-only operation log** as NDJSON: one JSON object per line, no
trailing comma, no wrapper array. Each operation is an envelope plus a type-specific payload:

| Field         | Type             | Meaning                                                                                                                                                               |
| ------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `v`           | integer          | Envelope revision (currently `1`).                                                                                                                                    |
| `id`          | string           | Operation identity, exactly `"<ts>\|<node>\|<seq>"`; deduplicates a shard read twice.                                                                                 |
| `ts`          | string           | Canonical UTC ISO-8601 timestamp with milliseconds (as `Date.toISOString()`).                                                                                         |
| `hlc`         | string, optional | Hybrid-logical-clock stamp; omitted by operations written before it existed. Orders operations ahead of legacy timestamps.                                            |
| `node`        | string           | The authoring node id.                                                                                                                                                |
| `seq`         | integer          | The authoring node's sequence number (per-shard, monotonic).                                                                                                          |
| `actor`       | object, optional | Authoring actor `{kind, subject?, client?, transport?, advisory?}`; stripped by v1 codecs, preserved by v2.                                                           |
| `session`     | string, optional | Operation session id; stripped by v1 codecs, preserved by v2.                                                                                                         |
| `tx`          | object, optional | Transaction membership `{id, index, count}` (`count >= 2`); additive, ignored by v1 codecs; v2 peers apply a tagged batch all-or-nothing once every index is present. |
| `idempotency` | object, optional | Replicated idempotency record `{key, actor, scope, requestHash, result?, txId, createdAt?}`; additive, ignored by v1 codecs.                                          |
| `type`        | string           | One of the operation types below.                                                                                                                                     |
| …             |                  | The payload fields of that type.                                                                                                                                      |

Operation types:

| `type`                       | Payload                                                                         | Effect                                                                                                                                                                               |
| ---------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `entity.create`              | `name`, `entityType`                                                            | Adds an entity.                                                                                                                                                                      |
| `entity.delete`              | `name`                                                                          | Tombstones an entity.                                                                                                                                                                |
| `observation.add`            | `entityName`, `content`, `slot?`                                                | Adds an observation occurrence.                                                                                                                                                      |
| `observation.delete`         | `entityName`, `content`                                                         | Tombstones all occurrences of a content.                                                                                                                                             |
| `relation.add`               | `from`, `to`, `relationType`                                                    | Adds a relation.                                                                                                                                                                     |
| `relation.delete`            | `from`, `to`, `relationType`                                                    | Tombstones a relation.                                                                                                                                                               |
| `shard.compact`              | `generation`                                                                    | Per-shard metadata written on compaction; **ignored by the fold**.                                                                                                                   |
| `observation.annotate`       | `entityName`, `content`, `source?`, `expiresAt?`, `at?`, `by?`                  | Element-scoped annotation metadata side map.                                                                                                                                         |
| `observation.confirm`        | `entityName`, `content`, `at?`, `by?`                                           | Element-scoped confirmation side map.                                                                                                                                                |
| `observation.metadata.clear` | `entityName`, `content`, `fields[]`, `at?`, `by?`                               | Per-field LWW clear; `fields` is a non-empty list of `annotation`, `confirmation`, `attachment`.                                                                                     |
| `observation.attachment`     | `entityName`, `content`, `hash`, `mime`, `name?`, `at?`, `by?`                  | Element-scoped attachment link side map.                                                                                                                                             |
| `conflict.settle`            | `target`, `present`, `value`, `at?`, `by?`                                      | Element-scoped conflict settlement; `target` is `{entityName?, content?, from?, to?, relationType?}` naming an observation or relation, `present` is a boolean and `value` a string. |
| `entity.alias`               | `alias`, `target`, `at?`, `by?`                                                 | Scope-scoped canonical alias map.                                                                                                                                                    |
| `entity.alias.remove`        | `alias`, `at?`, `by?`                                                           | Scope-scoped alias tombstone.                                                                                                                                                        |
| `purge.marker`               | `markerId`, `targets{opIds,digests}`, `createdAt`, `at?`, `by?`                 | Durable contentless purge marker; each digest is `{kind,salt,sha256}` with `kind` one of `entityName`, `observation`, `content`, `key`, `relationKey`.                               |
| `purge.redacted`             | `markerId`, `targetOpId`, `kind`, `opaqueRef`, `preserve?`, `on?`, `at?`, `by?` | Redaction proof of an erased operation.                                                                                                                                              |
| `purge.ack`                  | `markerId`, `ackingNode`, `shards`, `blobs?`, `at?`, `by?`                      | Per-peer purge acknowledgement; `shards` maps node to acknowledged sequence (`node -> seq`) and `blobs?` is a list of blob hashes.                                                   |

The total order used to fold (last-writer-wins) is `(hlc, node, seq)`. A missing `hlc` uses
`legacyHlc(ts)`: the physical milliseconds of `ts` (from `Date.parse`, or `0` if unparseable or
negative) padded to 15 digits, followed by `:000000` (the same legacy stamp described in
[Concepts](concepts.md#hybrid-logical-clock-hlc)). Only the six graph operations and their
tombstones change graph elements; the metadata operation types are folded into side maps
(element-scoped, scope-scoped or durable purge markers) and never count as elements. They are
additive and ignorable: a v1 peer skips an unknown metadata type and strips the optional additive
envelope fields (`actor`, `session`, `tx`, `idempotency`), while v2 peers replicate the metadata
among themselves and preserve it in snapshots. Reconciliation compares `maxSeq` and `generation`
only; the coverage endpoint reports per-shard `contentDigest`/`coverageDigest` for inspection and
does not trigger an automatic re-pull when a v1 relay drops metadata or strips envelope fields.

A `GET /shards/{node}/ops?after=N` response streams **all** matching operations **in sequence order**;
the cursor `after` is exclusive and defaults to `-1`. The server has no page-limit parameter: it
streams the whole matching set, and the client enforces its 64 MiB response cap (`OPS_PAGE_BYTES`),
cuts the page back to the last complete line and resumes with `after=<last complete op seq>` until
the shard ends. A truncated page that carried no complete operation is an error (`operation larger
than the page budget`) rather than a silent partial pull.

## Synchronisation

- **Cursor.** Reconciliation compares the per-shard high-water `seq`. A node pushes the delta of the
  shards it owns and pulls the delta of the shards it replicates, in whichever direction is behind.
- **Push on change + anti-entropy.** A local change triggers a reconciliation, and a periodic round
  (`daemon.interval`) reconciles every reachable peer. Operations are idempotent, so a lost or
  duplicated delivery is harmless — completeness, not exactly-once, is the contract.
- **Batching.** A push is split into bounded requests of about 8 MiB so a large delta transfers as
  several requests rather than one that exceeds the server's body cap; a single operation larger than
  8 MiB travels alone, up to the 64 MiB body cap.
- **Digest reconciliation.** At or above a shard-count threshold, a node that advertises the `digest`
  capability reconciles through the fixed-size digest instead of the full shard list: it compares the
  digest, fetches only the buckets whose hash differs (`?buckets=…`), and falls back to the plain
  list for a peer that does not advertise `digest`, so a mixed mesh never breaks.
- **Relay.** A node serves every replica it holds, so an offline node keeps converging through any
  peer that has its shard.

## Revision and versioning

- The wire carries a **protocol revision** (`protocol: 1`, in `/info` and `/status`). The first
  exchange validates it, and a peer that answers a different revision fails the exchange rather than
  being misread.
- **Capabilities** (`capabilities: […]` in `/info`) are additive: an older peer ignores one it does
  not know, and a newer peer falls back cleanly. The daemon advertises:
  `digest` (`/shards/digest`), `coverage` (`/shards/coverage`), `v2`, `scopes` (the optional
  `?scope=` parameter and `/info.scopes`), `sync-view` (`/sync`), `snapshots`
  (`/shards/{node}/snapshot`) and `blobs` (`HEAD`/`GET /blobs/{hash}`). `/info` also carries
  `now` (responder wall-clock milliseconds) for clock offset sampling. Every route except `/info`
  accepts the optional `scope` query parameter; malformed values are `400`, ungranted or unserved
  scopes `403`, each naming the scope (see [Scopes](scopes.md)). `GET /sync` is served on the peer
  listener like the other routes, and the daemon additionally opens a loopback-only `/sync`
  listener that never binds beyond loopback:
  - **Local `/sync` listener.** Enabled by default (`daemon.local.status`, default `true`), bound to
    `daemon.local.listen` (default `127.0.0.1:0`). Only `GET /sync` exists: an unknown path answers
    `404`, any other method on `/sync` answers `405`, and the caller must send the per-start token
    in the `x-noonien-local-token` header (a query-string token is not accepted); a missing or wrong
    token answers `403`. An optional `?scope=` must be served by the daemon, otherwise `403`. The
    per-start `url`, `token`, `pid`, `startedAt` and `scopes` live in a runtime file outside the
    store (`0700` directory, `0600` file, removed on close): `daemon.local.stateFile` if set, else
    `<daemon.local.stateDir | $XDG_RUNTIME_DIR/noonien | ~/.local/state/noonien>/<store-id>/daemon.json`,
    where `<store-id>` is the first 16 hex characters of the SHA-256 of the canonical store identity
    (`file:<absolute dir>`, `s3:<endpoint>:<bucket>:<prefix>` or `memory`). See
    [`configuration.md`](configuration.md#daemon) and
    [Operations](operations.md#mesh-health).

  Snapshot responses carry the manifest headers `x-noonien-snapshot-format`
  (`noonien-shard-snapshot`), `x-noonien-snapshot-version` (`1`) and
  `x-noonien-snapshot-address` (the compressed body's SHA-256 content address), beside
  `x-noonien-node`, `x-noonien-generation`, `x-noonien-max-seq`, `x-noonien-length`,
  `x-noonien-sha256` and `x-noonien-compressed-sha256`; a peer without the manifest headers is still
  accepted after the body checks. Snapshot and blob `GET` support a single `Range` (including suffix
  ranges and a clipped end past the body, with `416` on unsupported/multi-range or unsatisfiable
  ranges) and return `x-noonien-sha256`. Pushed bodies must be clean NDJSON for the named shard:
  malformed/invalid lines or torn tails are refused with `400` and write nothing, and resumed `206`
  snapshot responses are checked against the partial range and headers before they are used.

## Limits

| Limit                                          | Value                             |
| ---------------------------------------------- | --------------------------------- |
| Pushed request body                            | 64 MiB (`64 × 1024 × 1024` bytes) |
| Single operation                               | 64 MiB                            |
| Push batch (client)                            | 8 MiB (one larger operation)      |
| Response the client buffers                    | 64 MiB                            |
| `/shards/{node}/ops` client page cap           | 64 MiB                            |
| Entries in one list (`/membership`, `/shards`) | 10 000                            |
| Capabilities in `/info`                        | 64                                |
| Scopes per daemon / advertised per peer        | 64                                |
| Label length (capability, scope, node id)      | 128 characters                    |
| Digest buckets (fixed)                         | 16                                |
| `/graph` operations ceiling                    | 50 000 operations                 |
| Per-peer request rate                          | 200 req/s                         |
| Concurrent connections                         | 512                               |
| Per-peer byte budget                           | 64 MiB per 60 s window            |
| Graceful drain bound                           | 10 s                              |
| Server request timeout                         | 60 s                              |
| Server headers timeout                         | 20 s                              |
| Client request timeout                         | 10 s                              |

The list, capability, scope, label and bucket caps are fixed constants of the wire contract: a
digest with a different bucket count is rejected rather than silently reconciled against the wrong
buckets, and a single response cannot force unbounded state out of a peer. A request over the
per-peer rate, the concurrent connection cap or the byte budget answers `429` with `Retry-After: 1`
and a named error, including connections above the concurrency cap.

## Security

- **Optional mTLS.** With a certificate and key the service speaks HTTPS; with
  `daemon.tls.requireClient` (default on) every route requires a client certificate whose
  **common name is the peer's node id** and a safe node id. The CA (`daemon.tls.ca`) is optional:
  when unset, the system trust store applies; client certification is always verified. Under mTLS
  the certificate CN is the authoritative identity: a peer may only push the shards it owns (the
  base shard and its one-off variants), while reads stay open to any authenticated peer — which is
  what lets a node relay the shards it holds. Without mTLS (`requireClient` false) `daemon.revoked`
  and `daemon.departed` have no identity to enforce and the daemon warns at startup.
- **Membership controls.** `daemon.revoked` refuses specific node ids on every route, enforced
  against the client certificate CN; `daemon.departed` additionally discards a departed node's
  replica and unblocks collection. Both need mTLS client identities to take effect.
- **Deployment.** The service is designed to run behind a VPN or firewall; without TLS its routes are
  unauthenticated and must not be exposed to an untrusted network.
- **Peer limits and TLS policy.** Requests are rate limited per peer (certificate CN under mTLS,
  otherwise remote IP) at 200 req/s, the server allows 512 concurrent connections, and each peer has
  a 64 MiB/60 s byte budget; exceeding any of these answers `429` with `Retry-After: 1` and a named
  limit, including connections above the concurrency cap. TLS minimum version is 1.2 and a client
  certificate whose CN is not a safe node id is refused. A node holding a sealed store decrypts
  ordinary operations for transfer over TLS/mTLS.

## Port

The service listens on **49778**, a number selected by us from the dynamic range (49152-65535).
Nothing assigns it and nothing has to: the expected deployment is a private network — Tailscale,
or another VPN, with the port reachable only over it — where every peer is configured with the
port instead of looking it up, so a number reserved by an authority buys nothing. The number is
part of the mesh configuration, not of the service: a seed that names no port takes the
**dialer's** configured `daemon.listen` port (a DNS SRV record names one, with the configured port
as fallback), so the same number must be set on every node.
