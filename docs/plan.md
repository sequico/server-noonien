# server-noonien — Plan

## At a glance

- **Goal**: a local-first, serverless, multi-machine knowledge-graph memory for agents, drop-in
  compatible with `@modelcontextprotocol/server-memory` and convergent without conflicts.
- **Model**: append-only per-node shards folded as an LWW-Element-Set ordered by
  `(HLC, node, seq)`; metadata side maps stay additive and ignorable by v1 peers.
- **Transports**: `file`, `s3` and `memory` shared areas, plus the peer-to-peer `nooniend` daemon
  with mTLS, discovery, verified snapshots, blob replication and knowledge-gated collection.
- **Surface**: the nine official tools unchanged, three grouped extension tools, MCP resources,
  HTTP auth/profiles, encryption at rest and the `noonien` maintenance CLI.
- **Quality**: property-tested CRDT laws, conformance and mesh tests, the documentation accuracy
  gate, and current-state docs under `docs/` indexed by [`docs/README.md`](README.md).

## Goal

A **local-first, serverless, multi-machine** knowledge-graph memory for AI agents, drop-in
compatible with the official `@modelcontextprotocol/server-memory`, that converges without conflicts
across hosts through selectable sync backends.

## Problem statement

- The official memory MCP persists to one JSONL file and rewrites the whole file on every mutation.
- Its mutation lock is in-process only, so sharing the file over a synced folder or network mount
  loses writes across processes and hosts — the last write silently discards the others' — and the
  sync tool forks the file into conflict copies instead of merging it.
- The mainstream "shared memory" options require a hosted server/database or a cloud service.

## Non-goals

- Not a separate vector database or RAG platform: the explicit knowledge graph is authoritative,
  searched in-process with BM25, fuzzy fallback and filters.
- Not a real-time chat backend. Convergence is eventual, not synchronous.
- Not a hosted service or database. It runs as a local MCP server on each machine.

## Architecture

### Data model

Same as the official server:

- **Entity**: `{ name, entityType, observations[] }`
- **Relation**: `{ from, to, relationType }`
- Observations are strings; relations are `from`/`to`/`relationType` triples. Relations are
  deduplicated; observations behave exactly like the official server (see below).

### Convergence model (CRDT)

Represent every mutation as an operation in an append-only log. The merged state is an
**LWW-Element-Set**:

- `create_entities` / `add_observations` / `create_relations` → additive operations (union).
- `delete_entities` / `delete_observations` / `delete_relations` → tombstones.
- An element (an entity, a relation, one observation occurrence) is present exactly when its
  operation with the greatest `(HLC, node, sequence)` is an add; that total order is the
  last-writer-wins tie-break. An observation delete is content-level, so it removes every occurrence
  whose add is older than it.
- `delete_entities` also tombstones the deleted entity's observations and its incident relations.
- Observations match the official server 2.2.4: `create_entities` deduplicates repeated contents
  within one created entity, `add_observations` adds each content that is not already present and
  collapses a content repeated within one request, and deleting an observation removes every
  occurrence of that content.
- Metadata operations (`observation.annotate`, `observation.confirm`,
  `observation.attachment`, `observation.metadata.clear`, `conflict.settle`, `entity.alias` and
  `entity.alias.remove`, `purge.marker`/`purge.redacted`/`purge.ack`) are not graph elements: the
  fold keeps them in side maps (element-scoped, scope-scoped or durable purge markers), and the
  envelope's
  optional `actor` and `session` fields are additive. v1 peers ignore the new operation types and
  strip the envelope fields; v2 peers replicate metadata among themselves and snapshots preserve
  it, while default-scope graph content keeps converging on both.

Properties required and tested:

- **Idempotent**: applying the same op twice changes nothing.
- **Commutative**: order of ops across shards does not matter.
- **Associative**: folding shards in any grouping yields the same graph.
- **Convergent**: two nodes with the same op set are byte-identical after fold.

### Storage layout

- Each node authors `<node>.jsonl` plus its one-off `<node>-import`, `<node>-restore` and
  `<node>-daemon` shards. The default scope keeps the legacy store root; a non-default scope lives
  under `scopes/<name>/`, with node-local state (`state/<node>/`), configuration (`config/`), blobs
  (`blobs/`), quarantine (`quarantine/`) and daemon peer knowledge beside the shards (the layout is
  in [`scopes.md`](scopes.md)). The node id defaults to the hostname and is normalized to a safe
  file stem **injectively** — a label that had to be replaced gains a digest of the original — so
  two different labels can never collapse onto one shard. Normal writes only append to a shard;
  compaction is the one rewrite, and it is atomic (a temporary file renamed over the shard on the
  `file` backend, a conditional write on `s3`), so a crash midway cannot truncate it.
- A shard is **single-writer**: exactly one author per node id. The `file` backend serializes
  `append` and `replace` through a per-shard lock and `s3` through conditional writes, so the
  writers — the server, the compaction timer, the `nooniend` daemon recovering the own shard —
  never race or drop a write; a compaction that loses the compare-and-swap re-reads and retries.
  An append carries the state its sequence numbers were derived from, so a second writer on one
  node id is refused and re-derives instead of spending a sequence already spent: the two writers
  land on their own sequences rather than stranding each other's operations from every peer.
  `noonien import` authors its own `<node>-import` shard, so it runs online too; it only ever adds, so
  pruning it needs no knowledge and can lose nothing (see _CLI_).
- Reads fold all shards; normal writes append only to the local shard. Reading is **incremental**:
  each shard is decoded once and cached against a cheap fingerprint (mtime + inode, a version
  counter, or an object ETag), so a read re-parses only the shards that changed and the folded graph
  is memoized — an unchanged read costs one fingerprint poll per shard. A malformed shard line is
  skipped and reported once per source and set of lines, with how many lines it covered and which
  lines they are, so a concurrent append never fails a whole read and corruption is visible without
  flooding stderr: the
  same corruption in the same shard is said once, not once a round for a peer that keeps pushing the
  same body, and a rewrite that would erase an unreadable line refuses and names it. A last line a
  crash cut short is closed before the next append — a fragment that is not JSON is dropped, a
  complete line is kept — so a torn line never swallows the operation that follows it. The
  per-shard fold state and its metadata side maps are checkpointed at
  `state/<node>/checkpoint.json` as a derived acceleration cache: writes update the in-memory
  fold through the authored-shard write-through path and mark the checkpoint dirty, which
  maintenance, compaction or graceful shutdown flushes so a crash replays the shard tail; as-of
  and historical reads bypass the current-state checkpoint and fold the retained log at the
  requested cut. When `keyFile` is set, shards, checkpoints, state, configuration, blobs,
  quarantine and daemon peer knowledge are sealed with AES-256-GCM.
- **Compaction** — online and via `noonien compact`: rewrite a node's shard keeping, per element,
  only the operations no later one shadows, as a compare-and-swap that re-reads and retries on a
  conflict. Each compaction stamps a `shard.compact` metadata operation (never a graph element)
  whose `generation` is bumped every time and whose `seq` is the durable high-water mark, so the
  sequence never regresses and a compaction is never mistaken for a lost shard. Peers read the
  generation from `/shards` and replace a stale replica with the compacted shard. Only this node's
  own shard and any `*-import` shard are rewritten; a peer's own shard is never touched.

### Sync backends

`backend` selects one of three built-in backends — `file`, `s3` or `memory`. The `file` and `s3`
backends converge through a **shared area** — a replicated directory or a shared bucket; noonien
merges the shards, it does not move them. The `gossip` transport is **not** a backend: it is the
companion daemon **`nooniend`**, which removes the shared-area requirement by replicating the
shards peer to peer, needing only IP reachability.

- `file` — any directory; pairs with Syncthing / Dropbox / git / a shared mount. No server.
- `s3` — S3-compatible object storage (AWS S3, R2, Contabo, MinIO): one object per shard, written
  with versioned conditional writes that are retried on contention.
- `memory` — volatile, in-process; for tests and throwaway sessions.

### Gossip sync — `nooniend`

A companion daemon that replicates the shard directory **peer to peer**, so `server-noonien` keeps the
`file` backend on a local directory with a full replica and needs no shared area. It is the
project's headline feature: [`README.md`](../README.md) documents how to run and configure it; this
section records the design decisions and the reasons for them.

The transport is **underlay-agnostic**: it only needs IP reachability between peers, so it runs over
any VPN (WireGuard, Tailscale, OpenVPN, Netbird, ZeroTier, ...) or a plain LAN, with no dependency
on a specific provider.

#### Design decisions

- **Wire: HTTP/JSON with a JSON Lines operations stream** — a standard, observable transport
  (curl/log/proxy/TLS, status codes) with no dependency; NDJSON streams a shard's operations without
  buffering. A framed TCP protocol would only pay off at far higher volumes and would mean owning
  framing, timeouts and reconnection for no gain here; if it is ever needed, only the payload
  changes, not the protocol. The wire carries a protocol revision (currently `1`) in `/info`, so an
  incompatible peer is caught on the first exchange; list responses are capped at 10 000 entries and
  the digest at 16 buckets.
- **Authentication: mTLS with per-peer certificates** — the transport is underlay-agnostic, so
  authorization cannot be borrowed from a mesh identity; mTLS authenticates each peer and maps the
  certificate's common name to a node id, so a peer may only push the shards it owns while reads
  stay open to any authenticated peer — which is what lets a node relay. A VPN's own encryption is
  welcome but not relied on. Without TLS the daemon trusts the underlay.
- **Bind `0.0.0.0:PORT` (configurable), limited by the host firewall / the VPN** — portable across
  any underlay; the exposure is contained by the firewall, as on the hosts today.
- **No consensus; eventual delivery only** — operations are idempotent and the fold is commutative,
  so anti-entropy needs no ordering and no coordinator, only that the deltas eventually arrive.
- **Repair and relay** — a node whose own shards are lost or truncated recovers them from any
  peer's replica, re-appending operations that already belong to it; a node serves every replica it
  holds, so an offline peer keeps converging through any online one.
- **Compaction generation and snapshot replacement** — the owner bumps a per-shard generation on
  every compaction, announced in `/shards`; a peer that sees a newer generation replaces its replica
  with the compacted shard (a snapshot, then deltas), so replicas converge to the compacted content
  and the high-water mark stays unambiguous for recovery.
- **Efficiency: delta transfer by `seq`, indexed per shard** — each shard is decoded once into an id
  index and high-water mark, refreshed only when the file changes and advanced in place when the
  daemon appends, so a merge never re-reads what it just wrote; a push larger than a batch is split
  into bounded requests and a served delta is written in few buffered chunks; the MCP server always
  reads locally, so no tool call touches the network.
- **Adaptive topology, gated by size** — a small mesh keeps the full mesh: the daemon contacts every
  peer by default. Above `daemon.fanout` it samples a random subset each round (the RNG is seeded
  from the node id, so it is deterministic when the mesh is within the fanout), which holds links
  and metadata at O(N·k) while convergence stays epidemic; a node in `daemon.relay` is always
  sampled, so an operator can pin a super-peer. Liveness and the stable watermark stay correct under
  a cap: liveness comes from the exchanges actually made, and a per-shard watermark keeps each
  peer's last observed high-water mark across rounds, so it is a conservative lower bound rather
  than a single-round one.
- **Digest at or above a threshold, with the full list below it** — at or above
  `daemon.digestMinShards` the daemon exchanges a fixed-size digest (a Merkle root over 16
  buckets of `node → (count, maxSeq, generation)`) and fetches only the differing buckets, so
  per-round metadata is O(buckets) rather than one summary per shard; below it the plain list is
  cheaper and is used. The `digest` capability in `/info` is additive, so a peer without it keeps
  the plain list and a mixed mesh never breaks. `daemon.channels` can move membership onto its own
  channel, so the full peer list is not piggybacked on every data exchange.
- **Membership as a gossiped CRDT; no SWIM, Consul, etcd or mDNS** — the live peer set is an LWW-set
  propagated over the same channel with suspect/timeout liveness and an inbound rule — a caller whose
  **client certificate** names a peer marks it alive at once (a recovered peer is re-engaged without
  waiting out its retry backoff), while a request header alone never does, since any host that can
  open a socket can send one — and an unknown joiner is offered as a discovery candidate built from the host it reached
  us from, so a single seed suffices for the membership to converge in both directions (the joiner
  joins only on its own `/info` answer): no external dependency, it fits the CRDT model and works on
  any underlay. SWIM's canonical implementation is Go (a sidecar) and the Node options are
  immature, so it would put an unmaintained component on the critical path for a benefit that only
  shows on large, dynamic clusters; Consul/etcd reintroduce a central server, which the project
  rejects; mDNS is LAN-only and does not cross the mesh.
- **Verified entries** — an entry learned from a node's own `/info` (or an operator seed) is
  authoritative and cannot be overridden by gossip; an address that serves a different node than the
  entry claims is dropped.
- **Physical deletion as a per-element, knowledge-gated collection** — a delete is a tombstone, so
  the log keeps it unless something removes it, and removing it while a concurrent add that folded
  the element still exists would revive it. `nooniend` prunes the shadowed operations of the shard
  it owns, then drops a surviving tombstone once no peer off the mesh could causally contest its
  element. Two conditions gate it per peer: the peer's durable knowledge frontier (persisted per
  peer in `.nooniend-peers.json`) must be a subset of what this node already holds — a peer holding
  any operation this node lacks could hold a relayed operation on the element — and it must cover no
  operation of the element, so only a peer that folded it is a possible competitor; a peer that
  never folded it can still mint a coincident element, which the fold decides as a concurrent
  genesis. An element that appeared while a peer was away is collectable at once; one the peer knew
  stays frozen until it returns or is departed. The evidence the gate reads is the operation the
  peer knew, which may be on another node's shard (a delete by one node of an element another
  created), so the node that authored it keeps it too: no node prunes a shadowed operation on an
  element a retained off-mesh peer's frontier covers. A peer still reachable but not exchanged with
  suspends collection, and a suspended round drops nothing at all — neither a tombstone nor the
  operation that proves a peer knew the element; forgetting a peer (the membership TTL) does not
  unblock it, but `daemon.revoked` and `daemon.departed` do. Single-node needs no gate, so it
  collects immediately — the official server's physical deletion, without giving up convergence in a
  mesh. Without the daemon collection needs the operator's promise (`gc`: this directory is
  written by this node alone) and a directory that proves it — a peer that is absent or not yet
  synced leaves no trace — so the server's maintenance and `noonien compact` prune only
  until it is declared, and refuse when the declaration is contradicted by another node's shard.
  **Why the server cannot borrow the daemon's guard:** the decision needs the per-author frontiers of
  every peer (`Collection.peers`) and this node's own high-water marks, while the daemon's
  `/watermark` reports one stable high-water mark per shard — enough to say how far a peer has got,
  not which author could still hold an unseen operation on an element. A guard built from it would
  answer "safe" where it cannot know, so the guard stays the daemon's and the server keeps its
  promise.
  Where a daemon owns the directory it holds the peer knowledge and collects, so it is the only
  writer that maintains the shard: the server and `noonien compact` keep their whole view there,
  because a shadowed operation is the evidence the daemon's gate reads. The daemon replicates a
  **directory**, so a non-`file` `backend` is refused. How long each peer has been away and
  how many elements stay frozen are exposed as metrics.
- **Bootstrap adapters: static seed, DNS SRV and Tailscale** — a static list always works; DNS SRV
  is the most provider-neutral discovery where a zone exists; Tailscale needs no configuration on
  that mesh. Adapters are re-read on a timer; a bare candidate joins the mesh only once it answers
  `/info`, so a device that does not run the daemon is never adopted, while a static
  `node@host:port` seed names its node id explicitly and enters membership directly on the first
  discovery. Adding Netbird, ZeroTier or Kubernetes later is local.
- **Bounded retention: retire a silent peer without weakening the gate** — the durable metadata a
  collection depends on grows with the peers that vanish, and the peers gone the longest are exactly
  the ones that must be remembered. After `daemon.forgetAfter` (default 180 days) a peer is
  **retired**, which moves _where_ the protection lives and never _which_ elements are guarded: an
  **accounted** peer (its frontier is a subset of what this node holds) is merged into a durable
  **retired frontier**, one elementwise maximum per author, which is exactly the union of the
  per-element decisions it and its fellow retirees would have made — over one map bounded by the
  shards this node holds, not one map per peer; an **unaccounted** peer leaves a durable
  **blanket**, the same "it could hold anything" that gated it while it was live. A peer record the
  daemon cannot parse leaves a blanket too: the protection is unknown, and reading it as "this peer
  holds nothing" would unblock instead of conservatively blocking — the durable record is also
  synced before it is renamed and an unreadable one stops the daemon, empty included. Nothing is
  forfeited by retiring, so the window can be on by default and `daemon.revoked`/`daemon.departed` stay
  the only forfeiture (a maximum cannot be un-merged, so a node must be departed before its window
  expires). Two details make it sound: the _comparison_ is kept rather than the elements it once
  covered — a per-element pin computed at expiry would miss a tombstone created **after** the expiry
  — and a frontier that claims an author this node cannot serve is never recorded, so a peer cannot
  freeze the mesh with a claim it cannot back. A claimed node that was never reached has nothing to
  materialise and gates nothing while it stays silent: it holds nothing this node pushed, and every
  operation it can answer causally is authored by a node that gates for itself. What remains of
  liveness is stated too: collection needs a **stable
  round over the live set** — every still-reachable retained peer exchanged with, none holding
  anything this node lacks — while over the peer history it needs no barrier, which is exactly what
  the durable frontier buys. A `daemon.fanout` cap excludes `daemon.gc` for that reason. And
  the one place a human decision remains is stated too: a peer that is both unreachable and
  unverifiable — one holding operations this node cannot read — blocks collection until the operator
  departs it, so the window bounds metadata
  without removing the decision.

## Tool surface

| Tool                  | Kind            |
| --------------------- | --------------- |
| `create_entities`     | additive        |
| `add_observations`    | additive        |
| `create_relations`    | additive        |
| `delete_entities`     | tombstone       |
| `delete_observations` | tombstone       |
| `delete_relations`    | tombstone       |
| `read_graph`          | read            |
| `search_nodes`        | read            |
| `open_nodes`          | read            |
| `noonien_find`        | read (actions)  |
| `noonien_edit`        | write (actions) |
| `noonien_decide`      | write (actions) |

The nine official tools are drop-in. Three extension tools carry the rest by a required `action`:
`noonien_find` (`find_nodes`, `expand_nodes`, `read_conflicts`, `read_history`, `read_changes`),
`noonien_edit` (`update_entities`, `update_observations`, `update_relations`, `set_observations`,
`merge_entities`, `attach_blob`) and `noonien_decide` (`resolve_conflict`). An
edit, a merge, a settle or a `key: value` write is a tombstone of what it replaces
plus an add of what it becomes, so they introduce no operation type and leave the nine unchanged.
The surviving 1.x flat extension names and the pre-grouping `attach_blob` alias stay callable as
deprecated aliases (never listed in `tools/list`) and resolve to the grouped action with the
legacy result shape. `read_graph` and
`search_nodes` take optional paging (and a single-type filter) beside the official server's own
`entityTypes` and `observationLimit`, all of which default to the official behaviour.

Two decisions shape this surface:

- **A better search is an action beside the nine, never a change to them.** `noonien_find` action
  `find_nodes` ranks BM25 matches over analyzed words and word prefixes (Unicode tokenization,
  accent stripping and CJK segmentation) with a bounded language-neutral trigram fallback when BM25
  finds no eligible entity; `search_nodes` stays the literal substring, and neither contains the
  other.
- **A conflict is settled by a fresh stamp, not by re-creating.** A create of what already exists is
  skipped and a delete already in the log changes nothing, so `noonien_decide` action
  `resolve_conflict` writes the operation drafts directly and reports `changed: false` where the
  fold already agreed.

The full graph is served at the `memory://knowledge-graph` resource and the changes window at
`memory://changes` — with `since`, `until` and attribute filters — through a query-aware
`resources/read` dispatcher; the complete resource table (versions, aliases, diff, health, quota
and blobs) is in README's Resources section. On the
legacy protocol era a client subscribes with `resources/subscribe` and receives
`notifications/resources/updated` for mutations that change the graph and match its subscription
(metadata-only changes notify only the changes resources; a mutation that writes nothing is silent);
on the modern protocol era (revision `2026-07-28`) it opens a `subscriptions/listen` stream
instead. The server speaks both protocol eras and both transports (stdio and Streamable HTTP).

## CLI

The package ships three commands. `server-noonien` is the MCP server — stdio by default, or
Streamable HTTP with `--transport streamable-http`. `noonien` is the maintenance CLI: it covers
serving, official-server import, setup, export/restore/verify-backup, compact, stats/review,
doctor/repair, forget/audit/revert, alias, quota/blob, status/upgrade/reseal and help;
[the CLI reference](cli.md) is the complete
list of commands, arguments and behaviour, and README carries the summary table. `nooniend` is the
peer-to-peer replication daemon; it takes no operational arguments (only the help and version forms
`--help`/`-h`/`help` and `--version`/`-v`/`version`) and is configured through the shared `dir` and
`nodeId` settings plus the `daemon.*` settings in the v2 JSON settings file (v1 `NOONIEN_*`,
`NOONIEND_*` and `MEMORY_FILE_PATH` variables are migration inputs only).

## Distribution

- Language: **TypeScript** (the `@modelcontextprotocol/server` SDK); the npm package `server-noonien`
  runs via `npx server-noonien` (published on the public npm registry) and ships three commands:
  `server-noonien` (the MCP server), `noonien` (the CLI) and `nooniend` (the replication daemon).
  Node.js 24 or later is supported (`engines.node >= 24`); development, the type toolchain and the
  CI baseline use Node 26 (`.nvmrc`) and CI also checks Node 24.
- The standalone `@sequico/noonien-htclient` (`packages/client`, typed HTTP/in-process SDK) is a
  separate package directory built by an explicit `tsc` invocation in the root `build` script.
- S3 support is the only optional dependency (`@aws-sdk/client-s3`), loaded lazily.
- License: MPL 2.0.

## Testing

- Property-based tests for the CRDT laws (idempotence, commutativity, associativity, convergence)
  and that compaction preserves the merged graph.
- Unit tests for the fold, the shard log, the graph and metadata operations, incremental and
  checkpointed reads, HLC ordering, scopes and layout, search/BM25, blobs, sealing, export/restore
  and the maintenance commands.
- Integration tests over the real serving entry (stdio and Streamable HTTP, both protocol eras)
  asserting the nine-tool drop-in contract, the grouped extension tools and surviving deprecated
  aliases (1.x names and the pre-grouping 2.0 `attach_blob` alias), resources, progress and logging.
- Conformance against pinned `@modelcontextprotocol/server-memory`; migration round-trips from an
  official `memory.jsonl`; the mixed v1/v2 mesh matrix, snapshot bootstrap, blob replication and
  fault injection; parser/route fuzzing, benchmark thresholds and the multi-process mesh smoke/soak.
- Gossip: unit tests for the replica store, membership, bootstrap, configuration (including the
  membership TTL forget and the revocation list), the seeded sampler and the shard digest; a
  property test that reconciliation converges from any generated set of shards — including when only
  a subset of pairs reconciles each round; the digest path converges and falls back to the list for
  a peer without the capability; a newer compaction generation replaces a stale replica, and
  propagates through a fanout-capped mesh within a round budget; integration tests over the real
  HTTP service — health, info, digest, coverage, ops, snapshots, blobs, sync, peers, status, graph,
  metrics and watermark routes — and over TLS with per-peer certificates.
- `npm run docs:check` keeps every registered tool, resource template, CLI command, capability,
  route, setting environment variable and client id aligned with the code and checks relative links
  and anchors; `npm run test` verifies that the client snippets equal the shipped setup snippets.

## Documentation

`README.md` and the guides under `docs/` are the project's snapshot documentation: they describe
how things are, without history or before/after diffs, and are revised alongside the code.
`CHANGELOG.md` is the one historical log, kept concise by hand with grouped bullets of user-visible
changes per release; release
highlights ([`whats-new-2.0.md`](whats-new-2.0.md)), upgrade guides
([`migration.md`](migration.md), [`configuration-env.md`](configuration-env.md)), frozen reports
([`paper.md`](paper.md), [`benchmark_v2.md`](benchmark_v2.md)) and forward-looking plans
([`wayforward/`](wayforward/)) are the deliberate exceptions.
`README.md` is the user-facing overview: what server-noonien is, the three commands, sharing across
machines, the configuration summary, how the CRDT and compaction work, drop-in compatibility and
security. Each guide under `docs/` opens with a quick summary and continues with a detailed reference
and examples: [Getting started](getting-started.md), [MCP tools and resources](mcp-tools.md),
[CLI reference](cli.md), [Recipes](recipes.md), [Concepts](concepts.md),
[Configuration](configuration.md), [Authentication](authentication.md),
[Scopes and deployment](scopes.md), [Operations](operations.md), [Client setup](clients.md),
[Export format](export-format.md), [Migration](migration.md),
[Extensions and SDK](extensions.md) and the [legacy environment reference](configuration-env.md).
This document is the architecture and the design decisions behind it, the tool surface, the CLI,
distribution, testing and the current state; the [wire protocol](protocol.md) and the frozen
[technical report](paper.md) complete it, and work that is explicitly forward-looking lives under
[`docs/wayforward/`](wayforward/) and is not duplicated here. The one index of every document is
[`docs/README.md`](README.md); the package is also self-documenting from the binaries
(`--help`, `noonien help <command>`, `nooniend --help`) and in-band at `memory://guide`.

## Current state

- **Core CRDT and storage** — an append-only operation log, the fold and its metadata side maps,
  checkpoints, the nine drop-in tools over both protocol eras and stdio/Streamable HTTP, and three
  grouped extension tools (`noonien_find`, `noonien_edit`, `noonien_decide`, with `attach_blob` as a
  `noonien_edit` action) plus surviving deprecated 1.x extension aliases and the pre-grouping 2.0
  `attach_blob` alias accepted but unlisted; optional paging on the reads.
- **Retrieval and provenance** — as-of views, entity versions, graph diffs, filtered watch, BM25
  ranking with language-neutral Unicode analysis and CJK segmentation, matched-observation results
  with `observationLimit`/`snippets`, a bounded language-neutral trigram fallback, structured
  filters, recent sort and graph proximity, historical search with `includeDeleted`, provenance/TTL
  annotations, confirmations, `review`, `read_history` with content/key and since/until filters,
  canonical aliases and canonical conflict listing/settling.
- **Maintenance and safety** — `repair` with sealed quarantine, `doctor --json`,
  conditional writes with structured refusals, verified deletion (`forget`) with purge markers/acks
  across shards, replicas and blobs, active retention (`retention: "enforce"`), content
  hygiene (`hygiene: "strict"`), limits and cancellation, `audit`, `revert` and operation
  sessions.
- **Scopes and quota** — the `scope` setting with the `scopes/<name>/` layout and certificate scope
  grants and per-scope quotas.
- **HTTP and operations** — Streamable HTTP on both protocol eras (`/mcp`, `/metrics`,
  `/admin/reload`), bearer auth with `memory:read`/`write`/`admin` scopes, least-privilege tool
  profiles with admin reload, Brotli/gzip compression for large JSON and SSE responses, graceful
  drain, per-peer limits and byte budgets, structured audit trail, actor/session envelopes,
  `memory://diff`, `memory://health`, `memory://quota`, mesh `/sync` health and `noonien status`.
- **MCP-native surface and SDK** — progress notifications, logging notifications and the standalone
  `@sequico/noonien-htclient` typed SDK.
- **Distributed operation** — verified compressed peer snapshots with byte-range resume and tail
  catch-up, blob replication by hash, optional AES-256-GCM sealing bound to key, location and
  scope (`keyFile`, file or `keyring:<name>`) with resumable `noonien reseal`, TLS minimum/cipher
  policy and certificate-CN validation, corruption detection with automatic replica re-pull, and the
  `noonien upgrade` layout validation.
- **S3 backend** — shards as objects written with versioned conditional writes that are retried on
  contention, with metadata listings instead of per-object HEADs, verified against an S3-compatible
  store.
- **Compaction** — outside the write path in the server (a timer, plus a startup attempt for a shard
  already larger than the byte threshold, then by bytes or by operation count, backing off after a
  failure) and by hand via `noonien compact`, preserving the merged graph.
- **Collection without a daemon** — the server's maintenance and `noonien compact` share one
  decision: keep the tombstones and prune the shadowed operations, unless the operator declares the
  directory written by this node alone (`gc`, default off) and no other node's shard
  contradicts it; where a daemon owns the directory it is the only writer that maintains the shard,
  and they keep their whole view instead, because a shadowed operation is the evidence the daemon's
  gate reads. The daemon's `daemon.gc` (default on) is the gated collection, and `nooniend`
  refuses a non-`file` `backend`.
- **Peer-to-peer sync** (`nooniend`) — the daemon replicates the shards directly between nodes over
  any IP-reachable underlay, with no shared area, over HTTP/JSON with optional mTLS, static/DNS-SRV/
  Tailscale bootstrap and a gossiped peer set; mixed v1/v2 meshes keep converging default-scope graph
  content while v2 metadata degrades on v1 relays and is replicated among v2 peers (not
  automatically re-pulled after a relay drop).
- **Scaling foundations and cost model** — HLC ordering, incremental reads with a memoized fold,
  checkpointed state and cost-model benchmarks (fold, read after write, checkpoint write/load/size,
  heap on the `file` backend at 20k and 50k operations), cross-shard compaction, cost signals in
  health/status/doctor and `noonien_memory_*` gauges, a placement seam in the collection gate
  (full-mesh placement today), and the versioned content-addressed shard snapshot artifact. The
  daemon serves `/health`, `/info`, `/peers`, `/status`, `/graph`, `/membership`, `/shards`,
  `/shards/digest`, `/shards/coverage`, `/metrics`, `/sync`, `/watermark`, snapshot and blob routes;
  adaptive topology uses fanout-capped sampling with a seeded RNG and opt-in relays, a fixed-size
  digest above a threshold, a membership channel split and a conservative stable watermark. The
  forward plan beyond one island (partial replication, snapshot publication, federation) is in
  [`wayforward/v3.md`](wayforward/v3.md#g8--scaling-beyond-one-island-100010000-nodes).
- **Packaging** — npm metadata and three commands (`server-noonien`, `noonien`, `nooniend`) on the
  public npm registry, plus the standalone `@sequico/noonien-htclient` package built by an explicit
  `tsc` invocation in the root `build` script. CI runs the gate on Node 26 and Node 24
  (`engines >= 24`), runs the guarantees job (fuzz, benchmarks, mesh smoke) on the Node 26
  baseline, and verifies the packed tarball; releases are automated with **release-please** and
  **Trusted Publishing** — a single manual trigger opens and merges the Release PR, tags the
  version, publishes `server-noonien` and `@sequico/noonien-htclient` to npm and the server to the
  MCP Registry, and builds and attaches the MCPB bundle for Claude Desktop to the GitHub Release;
  ordinary pushes run CI only.
