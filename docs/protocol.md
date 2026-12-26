# The `nooniend` wire protocol

Normative description of the protocol the `nooniend` daemon speaks over the network, as implemented
in `src/gossip/`. It is the technical reference for interoperability, for reviewing the replication
design, and for the port and discovery model of the service (see [Port](#port)). The daemon
configuration is listed in
[`configuration.md`](configuration.md#daemon) and is not repeated here.

## At a glance

| Concern                 | Protocol choice                                                                                                                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Transport               | HTTP/1.1 over TCP, optional TLS with client certificates (mTLS, on by default when TLS is configured)                                                                                                                              |
| Default port            | `49778` (`daemon.listen`, default `0.0.0.0:49778`); every peer must use the same port                                                                                                                                              |
| Identity                | Node id (unique per machine), advertised `host:port`, integer version; header `x-noonien-node` + TLS certificate CN                                                                                                                |
| Discovery               | Static seeds (`daemon.peers`), DNS SRV (`_nooniend._tcp`), Tailscale (`daemon.tailscale`); a `node@host:port` static seed joins directly, a bare candidate must answer `GET /info` first                                           |
| Data model              | Append-only operation log as NDJSON; idempotent, commutative, convergent fold                                                                                                                                                      |
| Replication             | Push the node's own shards (base plus `-import`, `-restore`, `-daemon` variants), pull peer replicas; push on change + periodic anti-entropy (`daemon.interval`)                                                                   |
| Efficiency              | `seq`-based deltas, 8 MiB push batches, fixed 16-bucket digest at/above `daemon.digestMinShards`, snapshots with byte-range resume, blob routes                                                                                    |
| Capabilities (additive) | `digest`, `coverage`, `v2`, `scopes`, `sync-view`, `snapshots`, `blobs`; protocol revision `1`                                                                                                                                     |
| Errors                  | `{"error":"<message>"}`; `400` malformed, `403` unauthorized/revoked, `404` unknown path or other unsupported method, `405` method on the operations route, `413` too large, `429` rate limit, `500` internal, `507` shard ceiling |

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
  verifies it against `daemon.tls.ca`, or the system trust store when no CA is set (mTLS). Plain
  HTTP is intended only on a trusted underlay — a VPN (WireGuard, Tailscale, …) or a LAN.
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
  the first discovery.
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

All routes are read-only except the operations push. Responses are `application/json` unless noted;
the operations routes use `application/x-ndjson`.

| Method | Path                         | Response                                                                                                                                                                                                                     |
| ------ | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/health`                    | Liveness: `{"status":"ok"}`.                                                                                                                                                                                                 |
| `GET`  | `/info`                      | This node's entry (`node`, `address`, `version`), the protocol revision (`protocol`), the advertised `capabilities`, served `scopes` and responder clock `now` milliseconds.                                                 |
| `GET`  | `/sync`                      | Replication view for one scope: per-peer health, last exchange, clock skew, per-shard acknowledged/local/lag sequences, stable watermark and blockers. Also served on the local loopback listener.                           |
| `GET`  | `/peers`                     | The peer set with live health, the local node included: `{"peers":[{"node","address","version","health"}]}`, `health` one of `alive`, `suspect`, `dead`.                                                                     |
| `GET`  | `/membership`                | The peer set without health, the local node included — the payload nodes gossip: `{"peers":[{"node","address","version"}]}`.                                                                                                 |
| `GET`  | `/status`                    | Summary: `{"node","version","protocol","uptimeSec","shards","peers":{"total","alive","suspect","dead"}}` (peer counts exclude the local node).                                                                               |
| `GET`  | `/graph`                     | The whole knowledge graph folded from the replicas on disk through the purge view: `{"entities","relations"}`. Above 50 000 operations it answers `413` and asks for the shards, which serve the same data a page at a time. |
| `GET`  | `/shards`                    | Per-shard summaries: `{"shards":[{"node","count","maxSeq","generation"}]}`.                                                                                                                                                  |
| `GET`  | `/shards/digest`             | The shard digest: `{"root","buckets":[{"index","hash","count"}]}`. With `?buckets=1,3,5`, just those buckets' summaries as `{"shards":[…]}`.                                                                                 |
| `GET`  | `/shards/coverage`           | Per-shard coverage: `{"shards":[{"node","generation","maxSeq","sequenceCount","coverageDigest","contentDigest","ranges"}]}`.                                                                                                 |
| `GET`  | `/shards/{node}/snapshot`    | Gzip-compressed exact shard sequence at `(generation, maxSeq)` with checksum/length headers and `Range` byte-offset resume; filtered by scope grant and purge view.                                                          |
| `GET`  | `/shards/{node}/ops?after=N` | The operations of `{node}` after sequence `N`, as NDJSON (see below).                                                                                                                                                        |
| `POST` | `/shards/{node}/ops`         | Append operations to `{node}`'s replica (NDJSON body); returns `{"appended","maxSeq"}`. Accepts only operations authored by `{node}`.                                                                                        |
| `HEAD` | `/blobs/{hash}`              | Blob metadata: `content-type`, `content-length` and `x-noonien-sha256`; `404` when absent.                                                                                                                                   |
| `GET`  | `/blobs/{hash}`              | Blob bytes with `x-noonien-sha256`; supports `Range` (partial `206`, unsatisfiable `416`).                                                                                                                                   |
| `GET`  | `/metrics`                   | Prometheus metrics (`text/plain; version=0.0.4`).                                                                                                                                                                            |
| `GET`  | `/watermark`                 | Per-shard stable high-water mark across the contactable peers: `{"<node>": <seq>, …}`.                                                                                                                                       |

Snapshot responses carry a versioned content-addressed manifest in the
`x-noonien-snapshot-format` (`noonien-shard-snapshot`), `x-noonien-snapshot-version` (`1`) and
`x-noonien-snapshot-address` (the compressed body's SHA-256 content address) headers beside the
node, generation, max sequence, length and digest headers.

An unknown path answers `404`; an unsupported method on the operations route answers `405`, while
other routes answer `404` to a wrong method. A revoked caller or an unauthorized push (including a
push for the local node's own shard) answers `403`, a malformed node id or bucket list `400`, an
oversized body or a graph past the fold ceiling `413`, a store already holding as many shards as a
peer may advertise `507`, and an internal failure `500`. Every error body is `{"error":"<message>"}`
and never echoes server-side state.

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

| `type`                                | Payload                                                                         | Effect                                                             |
| ------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `entity.create`                       | `name`, `entityType`                                                            | Adds an entity.                                                    |
| `entity.delete`                       | `name`                                                                          | Tombstones an entity.                                              |
| `observation.add`                     | `entityName`, `content`, `slot?`                                                | Adds an observation occurrence.                                    |
| `observation.delete`                  | `entityName`, `content`                                                         | Tombstones all occurrences of a content.                           |
| `relation.add`                        | `from`, `to`, `relationType`                                                    | Adds a relation.                                                   |
| `relation.delete`                     | `from`, `to`, `relationType`                                                    | Tombstones a relation.                                             |
| `shard.compact`                       | `generation`                                                                    | Per-shard metadata written on compaction; **ignored by the fold**. |
| `observation.annotate`                | `entityName`, `content`, `source?`, `expiresAt?`, `at?`, `by?`                  | Element-scoped annotation metadata side map.                       |
| `observation.confirm`                 | `entityName`, `content`, `at?`, `by?`                                           | Element-scoped confirmation side map.                              |
| `observation.metadata.clear`          | `entityName`, `content`, `fields[]`, `at?`, `by?`                               | Per-field LWW clear for annotation, confirmation or attachment.    |
| `observation.attachment`              | `entityName`, `content`, `hash`, `mime`, `name?`, `at?`, `by?`                  | Element-scoped attachment link side map.                           |
| `conflict.settle`                     | `target`, `present`, `value`, `at?`, `by?`                                      | Element-scoped conflict settlement.                                |
| `entity.alias`, `entity.alias.remove` | `alias`, `target` (or clear), `at?`, `by?`                                      | Scope-scoped canonical alias map and tombstone.                    |
| `purge.marker`                        | `markerId`, `targets{opIds,digests}`, `createdAt`, `at?`, `by?`                 | Durable contentless purge marker.                                  |
| `purge.redacted`                      | `markerId`, `targetOpId`, `kind`, `opaqueRef`, `preserve?`, `on?`, `at?`, `by?` | Redaction proof of an erased operation.                            |
| `purge.ack`                           | `markerId`, `ackingNode`, `shards`, `blobs?`, `at?`, `by?`                      | Per-peer purge acknowledgement.                                    |

The total order used to fold (last-writer-wins) is `(hlc, node, seq)`, with `ts` substituted for a
missing `hlc`. Only the six graph operations and their tombstones change graph elements; the
metadata operation types are folded into side maps (element-scoped, scope-scoped or durable purge
markers) and never count as elements. They are additive and ignorable: a v1 peer skips an unknown
type and strips the optional `actor`/`session` envelope fields, while v2 peers replicate the
metadata among themselves and preserve it in snapshots. Reconciliation compares `maxSeq` and
`generation` only; the coverage endpoint reports per-shard `contentDigest`/`coverageDigest` for
inspection and does not trigger an automatic re-pull when a v1 relay drops metadata or strips
envelope fields.

A `GET /shards/{node}/ops?after=N` response streams the operations **in sequence order**; the cursor
`after` is exclusive and defaults to `-1`. A client that reaches the response cap continues from the
last sequence received, so a shard larger than one response is pulled page by page.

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
  scopes `403`, each naming the scope. `GET /sync` is served on the peer listener like the other
  routes, and the daemon additionally opens a loopback-only `/sync` listener whose per-start token
  lives in its runtime file; that local listener never binds beyond loopback. Snapshot responses
  carry the manifest headers `x-noonien-snapshot-format` (`noonien-shard-snapshot`),
  `x-noonien-snapshot-version` (`1`) and `x-noonien-snapshot-address`
  (the compressed body's SHA-256 content address), beside `x-noonien-node`, `x-noonien-generation`,
  `x-noonien-max-seq`, `x-noonien-length`, `x-noonien-sha256` and
  `x-noonien-compressed-sha256`; a peer without the manifest headers is still accepted after the
  body checks. Blob GET supports `Range` (including suffix ranges and a clipped
  end past the body) and returns `x-noonien-sha256`. Pushed bodies must be clean
  NDJSON for the named shard: malformed/invalid lines or torn tails are refused
  with `400` and write nothing, and resumed `206` snapshot responses are checked
  against the partial range and headers before they are used.

## Limits

| Limit                                          | Value                             |
| ---------------------------------------------- | --------------------------------- |
| Pushed request body                            | 64 MiB (`64 × 1024 × 1024` bytes) |
| Single operation                               | 64 MiB                            |
| Push batch (client)                            | 8 MiB (one larger operation)      |
| Response the client buffers                    | 64 MiB                            |
| Entries in one list (`/membership`, `/shards`) | 10 000                            |
| Capabilities in `/info`                        | 64                                |
| Digest buckets (fixed)                         | 16                                |
| Server request timeout                         | 60 s                              |
| Server headers timeout                         | 20 s                              |
| Client request timeout                         | 10 s                              |

The list, capability and bucket caps are fixed constants of the wire contract: a digest with a
different bucket count is rejected rather than silently reconciled against the wrong buckets, and a
single response cannot force unbounded state out of a peer.

## Security

- **Optional mTLS.** With a certificate and key the service speaks HTTPS; with a CA and
  `daemon.tls.requireClient` (default on) every route requires a client certificate whose
  **common name is the peer's node id**. A peer may therefore only push the shards it owns (the
  base shard and its one-off variants), while reads stay open to any authenticated peer — which is
  what lets a node relay the shards it holds.
- **Membership controls.** `daemon.revoked` refuses specific node ids on every route;
  `daemon.departed` additionally discards a departed node's replica and unblocks collection.
- **Deployment.** The service is designed to run behind a VPN or firewall; without TLS its routes are
  unauthenticated and must not be exposed to an untrusted network.
- **Peer limits and TLS policy.** Requests are rate limited per peer (certificate CN under mTLS,
  otherwise remote IP), answering `429` with `Retry-After` and a named limit; connections above the
  cap are refused; TLS minimum version is 1.2 and a client certificate whose CN is not a safe node
  id is refused. A node holding a sealed store decrypts for transfer over mTLS.

## Port

The service listens on **49778**, a number selected by us from the dynamic range (49152-65535).
Nothing assigns it and nothing has to: the expected deployment is a private network — Tailscale,
or another VPN, with the port reachable only over it — where every peer is configured with the
port instead of looking it up, so a number reserved by an authority buys nothing. The number is
part of the mesh configuration, not of the service: a seed that names no port takes the
**dialer's** own (a DNS SRV record names one), so the same number must be set on every node.
