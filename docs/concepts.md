# Concepts: how the memory works

The model behind the tools: an explicit knowledge graph stored as a
conflict-free, append-only operation log. This page explains the behavior an
agent or operator observes; design rationale lives in [Plan](plan.md) and the
wire contract in [Protocol](protocol.md).

## At a glance

- **Data**: entities (unique `name`, `entityType`, observations), relations
  (`from`, `to`, `relationType`), observations (strings; `key: value` facts).
- **Storage**: each node writes only its own `<node>.jsonl` shard plus one-off
  shards (`-import`, `-restore`, `-daemon`); a read folds every shard. The
  default scope lives at the store root and a non-default scope under
  `scopes/<name>/` (see [Scopes](scopes.md)).
- **CRDT**: elements are LWW registers ordered by `(HLC, node, seq)`; adds and
  tombstones are operations; merge is idempotent, commutative, associative and
  convergent.
- **Metadata** (annotations, confirmations, attachments, aliases, conflict
  settles, purge markers) is folded into side maps and is never a graph element;
  v1 peers ignore metadata operations and strip additive envelope fields (`actor`,
  `session`, `tx`, `idempotency`), v2 peers replicate metadata among themselves,
  and snapshots preserve it (a v1 relay's loss is not automatically re-pulled).
- **Reads** are incremental: changed shards are decoded once, the fold is
  memoized, and current-state reads are checkpointed at
  `state/<node>/checkpoint.json`; historical/as-of reads fold the retained log.
- **Deletion** writes tombstones; physical collection is gated per element on
  durable peer knowledge (or the `gc` single-writer promise without a daemon; see
  [Configuration](configuration.md#core-fields) and
  [Operations](operations.md#retention-and-verified-deletion)).
- **Isolation and protection**: scopes partition the mesh (`scopes/<name>/`),
  optional AES-256-GCM sealing (`keyFile`) protects data at rest, quotas bound
  authored growth, and `forget` writes contentless purge markers (see
  [Operations](operations.md#retention-and-verified-deletion) and
  [CLI reference](cli.md)).

## Data model

An entity is `{ name, entityType, observations: string[] }`. Names are the
identity: `create_entities` skips existing names, `open_nodes` looks up exact
names, and renames record an alias rather than silently merging. `entityType` is
free-form. Observations are strings; the convention `key: value` is used by
`set_observations`, key/value filters and purge targets.

A relation is `{ from, to, relationType }`, keyed by the exact triple and shown
only while both endpoints are present. `create_relations` requires both
endpoints to exist and skips duplicates. Deleting an entity tombstones its
observations and incident relations.

The graph representation of the official server is unchanged: entities carry
observations, relations are triples. The nine drop-in tools accept every input
the official server accepts and preserve its outputs and messages. Official
read inputs are `entityTypes` and `observationLimit` on `read_graph`, `limit`
and `observationLimit` on `search_nodes`, and `observationLimit` on
`open_nodes`. Additive optional inputs (`limit`/`offset` on `read_graph` and
`offset`/`entityType` on `search_nodes`) do not break drop-in compatibility.
Extension tools add everything else.

## Operations and the CRDT fold

Every mutation is an append-only operation in a shard. The six graph operations:

| Operation                                | Effect                                                                                   |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| `entity.create` / `entity.delete`        | add / tombstone an entity (name + type)                                                  |
| `observation.add` / `observation.delete` | add one occurrence (with an occurrence `slot`) / tombstone every occurrence of a content |
| `relation.add` / `relation.delete`       | add / tombstone a relation triple                                                        |

An entity is present when the greatest `(hlc, node, seq)` operation for it is an
`entity.create`; relations and entities follow last-writer-wins. Observations
are grouped per `(entityName, content)`: each occurrence slot keeps its latest
add; a content-level delete hides every add older than it while later adds
survive, and surviving adds are ordered by the operation total order.
Observations appear only while their entity is present; relations only while
both endpoints are present.

**Observed invariants** (property-tested):

- Idempotent — applying the same operations twice changes nothing.
- Commutative — shard/line order does not matter.
- Associative — folding in any grouping gives the identical graph.
- Convergent — two nodes with the same operation set produce byte-identical
  graphs; entities sort by name, relations by `(from, to, relationType)`.

**Official-server compatibility** (upstream `@modelcontextprotocol/server-memory@2.2.4`):
`create_entities` deduplicates repeated contents inside one created entity;
`add_observations` collapses duplicates within one request and skips content
already present; deleting an observation is content-level and removes every
occurrence; skipped entities/relations are reported with notices. The nine tool
names, outputs and messages stay drop-in exact. `read_graph` keeps the official
`entityTypes`/`observationLimit` inputs and adds only optional `limit`/`offset`;
`search_nodes` keeps the official `limit`/`observationLimit` inputs and adds
only optional `offset`/`entityType`; `open_nodes` keeps its official
`observationLimit`. Those additive inputs do not change the compatibility
contract.

**Editing** uses only those six graph operations plus metadata operations:
rename/retype tombstones the old entity and observations, creates the new entity
and repoints relations; `update_relations` deletes the old relation key and adds
the new triple; the legacy `update_observations` alias deletes the old content
and adds the new; `merge_entities` unions observations, repoints relations, copies
metadata, tombstones the source and records an alias; `set_observations` deletes
every observation owned by the key and adds the new `key: value`; `delete_blob`
clears attachment metadata and deletes stored bytes once no reference remains.
`decide_memory` is conditional: when the folded state must change it writes a
fresh add or delete; a contested element also writes a `conflict.settle` marker
even when the state already agrees; an uncontested element already standing as
requested writes nothing and reports `changed: false`. Entries in one batch apply
in order.

## Hybrid Logical Clock (HLC)

Operations carry a lexicographically sortable stamp
`PPPPPPPPPPPPPPP:CCCCCC` (15-digit physical milliseconds : 6-digit counter) and
the fold orders by `(hlc, node, seq)`, falling back for a missing `hlc` to
`legacyHlc(ts)`: the physical millisecond of `ts` padded to 15 digits plus the
counter `000000` (the same order as `ts` for legacy operations). The clock is monotonic within a node: a wall
clock step backward repeats the previous physical time with an increased
counter, and observing a remote stamp advances past it so a correction reliably
wins. A remote stamp further than 60 seconds in the future is clamped for the
local clock (it still orders in the fold, so an extreme clock can still win a
conflict; that is a correctness hazard, not a privilege boundary). Canonical
UTC timestamps (`YYYY-MM-DDTHH:mm:ss.sssZ`) are stored on every operation for
display and filtering.

## Metadata side maps

Metadata operation types are additive and are not graph elements:

- **Element-scoped**: `observation.annotate` (`source`, `expiresAt`),
  `observation.confirm`, `observation.metadata.clear` (per-field
  LWW clear for annotation, confirmation or attachment),
  `observation.attachment` (blob hash/mime/name) and `conflict.settle`.
- **Scope-scoped**: `entity.alias` / `entity.alias.remove`.
- **Durable purge markers**: `purge.marker`, `purge.redacted`, `purge.ack`.

The fold exposes metadata views used by `review`, `find_nodes` expiry filtering,
`memory://knowledge-graph?meta=1&attachments=1`, `memory://health` and exports.
Logical `at`/`by` fields preserve original write time and author across replay
and restore.

TTL is **flagged, not hidden**: an observation past `expiresAt` still appears
unless a caller asks `includeExpired: false` or the operator sets
`retention: "enforce"` (which purges expired facts during maintenance).
`review` reports expired, unconfirmed and contested facts.

## Storage, reads and checkpoints

Each scope has a directory (or S3 prefix):

```text
<scope dir>/
  <node>.jsonl                 own append-only shard
  <node>-import.jsonl          import/adoption shard
  <node>-restore.jsonl         snapshot restore shard
  <node>-daemon.jsonl          live purge/acknowledgement metadata shard (server, CLI and daemon)
  state/<node>/                checkpoint, export marker, memoryFilePath adoption marker
  config/                      quotas.json
  blobs/<sha256>               content-addressed attachments
  blobs/meta/<sha256>.json     MIME/name sidecar
  quarantine/                  repaired corrupt lines
  .nooniend-peers.json         daemon peer knowledge
```

The default scope keeps the v1 layout at the store root; other scopes live under
`scopes/<name>/` (see [Scopes](scopes.md)). `state/<node>/import.json` is the
`memoryFilePath` auto-import adoption marker recording the source file hash; it
is not written by `noonien import` (which imports into the `<node>-import` shard
only). A shard has one writer: appends
carry the fingerprint they were derived from and are synced before
acknowledgement; a second writer on the same node id loses the guard and
re-derives (or fails on a conflicting operation id), so give every writer a
unique `nodeId`. On `file`, per-shard locks serialize appends and
rewrites; on `s3`, conditional writes guarded by a version token retry under
contention; an object store rewrites the whole shard object per append.

Reads are incremental: each shard is decoded once and cached by a cheap
fingerprint (file mtime/ctime/inode/size, an in-memory counter, or the S3
version token/ETag plus byte length) and the fold is memoized, so an unchanged
read costs one stat per shard. A local append
updates the authored-shard cache in place and carries its operation delta to the
fold, so a write does not re-read the shard; any mismatch or external change
falls back to the full decode. Malformed lines
are skipped and reported once per source and set of lines; a torn trailing line
is closed before the next append (a non-JSON fragment is dropped, a complete
line gets its newline back); a rewrite refuses to erase a corrupt finished line
and names it. A current-state checkpoint is persisted at
`state/<node>/checkpoint.json` (gzip) as a derived acceleration artifact: writes
mark it dirty and maintenance, compaction or graceful shutdown flushes it, so a
crash replays the shard tail from the last checkpoint; historical and as-of
reads bypass it and fold the retained log at the requested cut.

## Compaction and generations

Compaction (`noonien compact`; see [CLI reference](cli.md) and
[Operations](operations.md#maintenance)) rewrites a shard keeping, per element, only operations not shadowed
by a later operation (including operations from other nodes), so the winner of
every element survives. It is a compare-and-swap rewrite (atomic temp+rename on
`file`, conditional write on `s3`) that re-reads and retries on a lost race; it
runs outside the write path from a server timer (startup attempt, then every
minute, triggered by `compactBytes` growth or `compactAfter` appends, with
exponential backoff on failure) and by hand as `noonien compact`.
Only the node's own shard and `*-import` shards are rewritten.

Each compaction appends a `shard.compact` metadata operation carrying a bumped
`generation` and a durable `seq` high-water mark. Peers compare generations,
replace a stale replica with the compacted snapshot, then catch up deltas by
`seq`, so a compaction is never mistaken for a lost shard. The same generation
is used by peer snapshots (`GET /shards/{node}/snapshot`) with content-addressed
manifest headers and byte-range resume.

## Deletion and collection

A delete is an operation, not a removal. Dropping a tombstone while a concurrent
add it beats still exists would revive the element, so physical deletion is
**per element** and gated on knowledge:

1. **Shadowed pruning** removes operations a later operation already replaces.
2. **Tombstone collection** drops a surviving tombstone only when no peer off
   the mesh could hold an unseen operation on that element that is _causally
   aware_ of it. Each peer has a durable **knowledge frontier** (greatest
   sequence seen per author) in `.nooniend-peers.json`; a peer's frontier must
   be a subset of what this node holds and must cover no operation of the
   element. A peer that never folded an element can only mint a coincident one
   (a concurrent genesis, decided by the fold); it cannot causally resurrect the
   deleted data.
3. **Stable live round**: collection requires every still-reachable retained
   peer to have been exchanged with and none to hold anything this node lacks.
   An unreachable peer with an unknown/unverified frontier blocks the elements
   it knew until it returns or is departed. A peer that has never exchanged with
   this node gates nothing (it holds none of this node's pushes; its authors
   gate themselves).
4. **Retention window**: after `daemon.forgetAfter` silence (default 180 days) a
   peer is **retired**. An accounted peer's frontier is merged into one durable
   **retired frontier** (elementwise maximum per author, bounded by the shards
   held); an unaccounted peer leaves a durable **blanket** ("could hold
   anything"). Expiry changes where protection lives, never which elements are
   guarded, and forfeits nothing. The retired frontier is **permanent** — a
   maximum cannot be un-merged — so a node must be departed **before** its window
   expires to lift its contribution; departing it afterwards does not remove the
   retired frontier it contributed to.
5. **Forfeiture**: `departed` discards the replica, refuses the node and drops
   its authorship from the gate; `revoked` refuses it on every route but keeps
   existing operations until it is also departed. `daemon.revoked` /
   `daemon.departed` are enforced by the client certificate CN and have no
   effect without mTLS client identities (the daemon warns at startup).

Without a daemon there is no knowledge to gate on, so maintenance prunes only
and a physical collection requires the operator's promise that this node writes
the directory alone (`gc: true`), refused if another node's shard is
present. On `memory` there is nothing shared, so collection is immediate. Where
a daemon owns the directory (`.nooniend-peers.json` present), it is the only
writer that maintains the shard; server maintenance and `noonien compact` keep
the whole view because shadowed operations are the evidence the gate reads.

**Verified deletion (`forget`)** is distinct from tombstone collection. It
writes a contentless `purge.marker` with salted digests, scrubs matching
operations, leaves `purge.redacted` proofs, and records `purge.ack`
acknowledgements: the local node writes its own ack, and each peer writes its
own when it applies the pending marker. Covered operations are hidden
immediately in every view (folds, history, changes, search, conflicts, exports,
doctor), even before replicas are compacted.

Unreferenced blobs are removed where local collection is allowed: `memory`,
`s3`, or a daemon-less `file` store with `gc: true` and no other node's shard.
A daemon-owned directory is collected by the daemon after `blobs.graceMs`; a
daemon-less `file` store with `gc: false` keeps them until collection is
allowed. Applying a pending purge marker or enforced retention erases any
attachment blobs the node still holds for the purged operations immediately
when no remaining operation references them, regardless of that collection gate
and grace window.

`noonien forget --status` reports marker acknowledgement (`markerAckStatus`,
`pendingNodes`) and deferred blob collection (`pendingBlobs`,
`blobCollectionDeferred`, `pendingBlobAgeMs`, `blobGraceMs`) separately; the
combined `status` remains `pending` while either is incomplete.

Copies exported outside the store cannot be certified. The export markers under
`state/<node>/export.json` list retained snapshots; `memory://health` reports
the last verification and warns when purge markers coexist with retained
snapshots (see [CLI reference](cli.md) and
[Operations](operations.md#retention-and-verified-deletion)).

## Search, provenance and time

- **`search_nodes`** is literal case-insensitive substring search over entity
  names, types and observations; it stays exact for compatibility.
- **`find_nodes`** builds a BM25 index over weighted fields (name weight 10,
  type 4, observations 1.5) with a language-neutral analyzer (Unicode
  tokenization, accent stripping and CJK unigram+bigram segmentation; no stemming
  or stop words). Every query token must match a token or word prefix; when BM25
  finds no eligible entity, a bounded language-neutral trigram fallback scores
  similar tokens. With query text only observations that matched are returned;
  `observationLimit` caps them and `snippets: true` adds excerpts around the
  first match. Structured filters AND together; `depth` adds graph-proximity
  neighbours with decaying boosts; `includeExpired: false` hides expired TTL
  observations (default `true`); `resolveAliases` substitutes canonical names in
  query and filters; `sort: "recent"` orders by newest touching operation.
  Results carry `count`, `scores`, `scoring`, `truncated`, entity `version`,
  `updatedAt` and `changedBy`.
- **Historical views**: `asOf` folds the retained log at a physical cut;
  `includeDeleted` includes deleted/replaced facts (`state` is `current`,
  `historical` for deleted observations or `deleted` for deleted entities, with
  `version`, `node`, `ts`, `actor`); `memory://diff{?from,to}` compares two
  cuts; `read_history` adds `content`, `key`, `since` and `until` filters.
- **Aliases**: rename/merge record `entity.alias` chains; rename/merge targets
  keep aliases resolvable through `memory://alias/{name}`,
  `memory://entity/{name}/versions`, `expand_nodes resolveAliases` and
  `find_nodes resolveAliases`. Aliases are dangling if their target is gone or
  the chain is cyclic (reported by `memory://health`).

## Quotas

`config/quotas.json` bounds entities, relations, observations, bytes, authored
operations per window (`windowMs`) and optional soft warnings. Local authored
writes over a limit are refused; peer operations are never refused and cleanup
is allowed. `memory://quota` and `noonien quota` show usage (see
[Operations](operations.md#quotas)).

## Scopes and encryption

`scope` selects a partition by deployment, never by a tool parameter.
`default` keeps shards at the store root; other scopes live under
`scopes/<name>/` with their own shards, state, config, blobs, quarantine and
daemon knowledge. Non-default scopes require mTLS and certificate URI SAN grants
(`urn:noonien:scope:<name>` or `noonien://scope/<name>`). URI grants are an exact
allowlist: with no URI grant the certificate serves `default` only, while any
grant serves only the listed scopes, so include `default` alongside a non-default
scope when both are needed.

`keyFile` (a key file: base64, hex or raw 32 bytes, or `keyring:<name>`; see
[Configuration](configuration.md#core-fields)) enables AES-256-GCM sealing of
shards, objects, checkpoints, state, config, blobs, quarantine and daemon peer
knowledge. v2 authenticated context binds ciphertext to the key id, its location
and its scope, so a wrong key or ciphertext moved to another key, location or
scope fails loudly; plaintext is refused while legacy v1 sealed records (which
use the old key-id-only associated data, AAD) still decrypt. A sealed shared area requires every
writer to be v2; a node-local sealed store behind `nooniend` stays compatible
with v1 peers because the daemon decrypts ordinary operations for transfer over
TLS/mTLS. `noonien reseal` seals a plaintext store or re-encrypts under a new key under an
exclusive lock on `file`; set `keyFile` to the key and pass the same path to seal plaintext, or
pass a new key file to rotate and then put that key at the configured `keyFile` path (or edit
`keyFile`) before restarting. See [Scopes and deployment](scopes.md) and
[CLI reference](cli.md) for `reseal`.

## Snapshots and backups

`noonien export` builds a canonical folded graph plus every replicated metadata
side map and a `foldDigest` SHA-256 over the normalized logical state (graph,
sorted metadata with logical stamps and clear tombstones, blob hashes),
excluding replay envelope identity, node, scope and time. Restore is a
per-element merge into `<node>-restore` with purge scrubbing and optional
bundled blobs verified by hash; `verify-backup` restores into a temporary store
and compares digests. `--format md` renders a human view (not restorable). See
[Export format](export-format.md), [Operations](operations.md#backup-export-restore-and-verify)
and [CLI reference](cli.md) for the commands.
