# server-noonien — Plan

## At a glance

- **Goal**: a local-first, serverless, multi-machine knowledge-graph memory for agents, drop-in
  compatible with `@modelcontextprotocol/server-memory` and convergent without conflicts.
- **Model**: append-only per-node shards folded as an LWW-Element-Set ordered by
  `(HLC, node, seq)`; metadata side maps stay additive and ignorable by v1 peers.
- **Transports**: `file`, `s3` and `memory` shared areas, plus the peer-to-peer `nooniend` daemon
  with mTLS, discovery, verified snapshots, blob replication and knowledge-gated collection.
- **Surface**: the nine official tools unchanged, extension tools (grouped and standalone), MCP resources,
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
- Reads fold all shards; normal writes append only to the local shard. Each shard is decoded once
  and cached against a cheap fingerprint (see
  [Concepts](concepts.md#storage-reads-and-checkpoints)), so a read re-parses only changed shards
  and the folded graph is memoized. A malformed shard line is skipped and reported once per source
  and set of lines, with its count and line numbers; a rewrite that would erase an unreadable line
  refuses and names it. A last line cut short by a crash is closed before the next append: a
  non-JSON fragment is dropped and a complete line is kept. The per-shard fold state and metadata
  side maps are checkpointed at `state/<node>/checkpoint.json` as a derived acceleration cache:
  writes update it in memory and mark it dirty, maintenance, compaction or graceful shutdown
  flushes it, and a crash replays the shard tail; as-of and historical reads bypass the
  current-state checkpoint and fold the retained log at the requested cut. When `keyFile` is set,
  shards, checkpoints, state, configuration, blobs, quarantine and daemon peer knowledge are sealed
  with AES-256-GCM.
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
`file` backend on a local directory with a full replica and needs no shared area.
[`README.md`](../README.md) documents how to run and configure it; this section records the design
decisions and their rationale.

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
- **Bind `0.0.0.0:PORT` (configurable), limited by the host firewall or VPN** — portable across
  any underlay; the exposure is contained by the network boundary.
- **No consensus; eventual delivery only** — operations are idempotent and the fold is commutative,
  so anti-entropy needs no ordering and no coordinator, only that the deltas eventually arrive.
- **Repair and relay** — a node whose own shards are lost or truncated recovers them from any
  peer's replica, re-appending operations that already belong to it; a node serves every replica it
  holds, so an offline peer keeps converging through any online one.
- **Compaction generation and snapshot replacement** — the compacting node bumps a per-shard
  generation on every compaction, announced in `/shards`; a peer that sees a newer generation replaces its replica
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
- **Physical deletion as knowledge-gated collection** — a delete is a tombstone; removing it while
  a concurrent add exists would revive the element. `nooniend` prunes shadowed operations on the
  shard it owns, then drops a surviving tombstone once no off-mesh peer could causally contest its
  element. The gate reads each peer's durable knowledge frontier (persisted in
  `.nooniend-peers.json`): the frontier must be a subset of what this node holds and must cover no
  operation of the element. A reachable peer that has not been exchanged with suspends collection
  for the round, and a suspended round drops neither tombstones nor the operations that prove a peer
  knew the element. Collection requires a stable round over the live set; `daemon.departed` drops a
  node's authorship from the gate, while membership TTL expiry does not. A single-node mesh needs no
  gate and collects immediately. The full rules are in
  [Concepts](concepts.md#deletion-and-collection).

  The server cannot borrow the daemon's guard: per-author frontiers are needed to know which author
  could still hold an unseen operation on an element, whereas `/watermark` reports one stable
  high-water mark per shard. Without the daemon, server maintenance and `noonien compact` prune
  shadowed operations and keep tombstones until the operator declares `gc` (this directory is
  written by this node alone) and no other node's shard contradicts it. Where a daemon owns the
  directory, it is the only writer that maintains the shard; the server and `noonien compact` keep
  their whole view there because shadowed operations are the evidence the gate reads. The daemon
  replicates a directory, so it refuses non-`file` backends. Away time and frozen elements are
  exposed as metrics.
- **Bootstrap adapters: static seed, DNS SRV and Tailscale** — a static list always works; DNS SRV
  is the most provider-neutral discovery where a zone exists; Tailscale needs no configuration on
  that mesh. Adapters are re-read on a timer; a bare candidate joins the mesh only once it answers
  `/info`, so a device that does not run the daemon is never adopted, while a static
  `node@host:port` seed names its node id explicitly and enters membership directly on the first
  discovery. Adding Netbird, ZeroTier or Kubernetes later is local.
- **Bounded retention: retire a silent peer without weakening the gate** — durable collection
  metadata grows with vanished peers. After `daemon.forgetAfter` silence (default 180 days) a peer
  is **retired**, moving its protection into durable form without changing which elements are
  guarded. An **accounted** peer (its frontier is a subset of local state) merges into one durable
  **retired frontier**, an elementwise maximum per author bounded by this node's shards. An
  **unaccounted** peer leaves a durable **blanket** ("could hold anything"); an unparseable peer
  record also leaves a blanket and is synced before rename. Retiring forfeits nothing, so the window
  is on by default; `daemon.revoked`/`daemon.departed` remain the only forfeiture, and a node must
  be departed before its window expires because a maximum cannot be un-merged. Protection is stored
  as frontiers rather than per-element pins, so a tombstone created after expiry is still covered,
  and a frontier claiming an author this node cannot serve is never recorded. Collection still
  needs a stable round over the live set, which is why `daemon.fanout` excludes `daemon.gc`. A peer
  that is unreachable and unverifiable blocks collection until the operator departs it: the window
  bounds metadata without removing that decision. See
  [Concepts](concepts.md#deletion-and-collection).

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
| `find_memory`         | read (actions)  |
| `edit_memory`         | write (actions) |
| `decide_memory`       | write           |
| `import_graph`        | write           |
| `export_graph`        | read            |
| `validate_memory`     | read            |

The nine official tools are drop-in. Two grouped extension tools carry read and structural-write
actions by a required `action`: `find_memory` (`find_nodes`, `expand_nodes`, `read_conflicts`,
`read_history`, `read_changes`) and `edit_memory` (`update_entities`, `update_relations`,
`set_observations`, `merge_entities`, `attach_blob`, `delete_blob`). `decide_memory` settles
conflicts standalone; `import_graph` and `export_graph` transfer plain graphs or versioned
snapshots and `validate_memory` checks structure and optional type allowlists. An edit, merge,
settle or `key: value` write is a tombstone of what it replaces plus an add of what it becomes, so
they introduce no operation type and leave the nine unchanged. Deprecated grouped names
(`noonien_find`, `noonien_edit`, `noonien_decide`) and flat 1.x/2.0 aliases stay callable (never
listed in `tools/list`), including legacy-only `update_observations`. `read_graph` and
`search_nodes` also accept optional additive inputs: `limit`/`offset` on `read_graph` and
`offset`/`entityType` on `search_nodes`, beside the official inputs (`entityTypes` and
`observationLimit` on `read_graph`, `limit` and `observationLimit` on `search_nodes`, and
`observationLimit` on `open_nodes`), all defaulting to the official behaviour.

Two decisions shape this surface:

- **A better search is an action beside the nine, never a change to them.** `find_memory` action
  `find_nodes` ranks BM25 matches over analyzed words and word prefixes (Unicode tokenization,
  accent stripping and CJK segmentation) with a bounded language-neutral trigram fallback when BM25
  finds no eligible entity; `search_nodes` stays the literal substring, and neither contains the
  other.
- **A conflict is settled by a fresh stamp, not by re-creating.** A create of what already exists is
  skipped and a delete already in the log changes nothing, so `decide_memory` writes the operation
  drafts directly and reports `changed: false` where the fold already agreed.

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
- S3 support is the only optional dependency (`@aws-sdk/client-s3`), loaded lazily.
- License: MPL 2.0.

## Testing

- Property tests cover the CRDT laws (idempotence, commutativity, associativity, convergence) and
  that compaction preserves the merged graph.
- Unit and integration tests cover the fold, shard log, metadata operations, incremental and
  checkpointed reads, HLC ordering, scopes, retrieval, blobs, sealing, export/restore, maintenance,
  the real serving entry on both protocol eras and transports, the nine-tool drop-in contract,
  extension tools, aliases and resources.
- Conformance, mesh and gossip tests cover the pinned official server, migration round-trips, mixed
  v1/v2 compatibility, reconciliation convergence, membership, bootstrap, digest fallback,
  compaction generations, snapshots, blob replication, TLS routes, fault injection, fuzzing and
  benchmark thresholds.
- `npm run docs:check` keeps registered tools, resources, CLI commands, capabilities, routes,
  environment variables and client ids aligned with the code and checks links and anchors.
  [`CONTRIBUTING.md`](../CONTRIBUTING.md) describes the full gate and workflow.

## Documentation

`README.md` and the guides under `docs/` are snapshot documentation: they describe the current state
without history or before/after diffs and are revised alongside the code. `CHANGELOG.md` is the one
historical log, kept by hand with concise grouped bullets of user-visible changes per release.
Release highlights ([`whatsnew_v2.md`](whatsnew_v2.md)), upgrade guides ([`migration.md`](migration.md),
[`configuration-env.md`](configuration-env.md)), frozen reports ([`paper.md`](paper.md),
[`benchmark_v2.md`](benchmark_v2.md)) and forward-looking plans ([`wayforward/`](wayforward/)) are
the deliberate exceptions. [`docs/README.md`](README.md) is the single index of every document;
[`CONTRIBUTING.md`](../CONTRIBUTING.md) describes the contribution and documentation rules. This
document covers architecture, design decisions, the tool surface, CLI, distribution, testing and
the current state; the [wire protocol](protocol.md) completes it. The binaries are self-documenting
(`--help`, `noonien help <command>`, `nooniend --help`) and the server serves `memory://guide`.

## Current state

- **Core CRDT and storage** — an append-only operation log, the fold and its metadata side maps,
  checkpoints, the nine drop-in tools over both protocol eras and stdio/Streamable HTTP, grouped
  `find_memory`/`edit_memory`, standalone `decide_memory`, `import_graph`, `export_graph` and
  `validate_memory`, plus deprecated grouped and flat aliases (including legacy-only
  `update_observations`) accepted but unlisted; optional paging on the reads.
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
- **MCP-native surface** — progress notifications, logging notifications and the extension tools
  beside the official nine.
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
  [`wayforward/v3.md`](wayforward/v3.md#scaling-beyond-one-island-100010000-nodes).
- **Packaging** — npm metadata and three commands (`server-noonien`, `noonien`, `nooniend`) on the
  public npm registry. CI runs the gate on Node 26 and Node 24 (`engines >= 24`), runs the
  guarantees job (fuzz, benchmarks, mesh smoke) on the Node 26 baseline, and verifies the packed
  tarball; releases are automated with **release-please** and **Trusted Publishing** — a single
  manual trigger opens and merges the Release PR, tags the version, publishes `server-noonien` to
  npm and the server to the MCP Registry, and builds and attaches the MCPB bundle for Claude
  Desktop to the GitHub Release; ordinary pushes run CI only.
