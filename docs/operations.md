# Operations guide

## At a glance

| Task                           | Where to look                                                           | Quick command or resource                          |
| ------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------- |
| Health snapshot                | [Health and metrics](#health-and-metrics)                               | `memory://health`, `noonien stats --health --json` |
| Mesh replication status        | [Mesh health](#mesh-health)                                             | `noonien status --json`                            |
| Backup and verify              | [Backup, export, restore and verify](#backup-export-restore-and-verify) | `noonien export --out <dir> --keep 14 --verify`    |
| Erase facts or expire old ones | [Retention and verified deletion](#retention-and-verified-deletion)     | `noonien forget <target...> --apply`               |
| Caps on growth                 | [Quotas](#quotas)                                                       | `config/quotas.json`, `noonien quota --json`       |
| Repair the store               | [Maintenance](#maintenance)                                             | `noonien doctor`, `noonien repair`                 |
| Undo changes                   | [Revert, sessions and audit](#revert-sessions-and-audit)                | `noonien audit`, `noonien revert`                  |
| Limits and hygiene             | [Limits, cancellation and hygiene](#limits-cancellation-and-hygiene)    | `limits.*`, `hygiene: "strict"`                    |

```sh
# Routine check and backup
noonien doctor --json
noonien stats --health --json
noonien export --out /var/backups/noonien --keep 14 --verify --with-blobs
```

## Health and metrics

- `memory://health` returns a JSON object with `staleEntities` (untouched for 90 days), `openConflicts`,
  `expiredFacts`, `unconfirmed`, `observationsPerEntity`, `pendingPurges`, `pendingPurgeBlobs`,
  `oldestPendingPurgeBlobAgeMs`, `purgedFacts`,
  `missingBlobs`, `hygiene`, `mesh` (availability plus peers/watermark/blockers or the store-local
  fallback), `days`, `cost`, `lastVerified` (the newest verification marker with its node) and
  `warnings`. Add `?days=<n>` to set the review/unconfirmed window (default 30 days; for example
  `memory://health?days=60`); `staleEntities` always uses the 90-day untouched window.
  `noonien stats --health --json` returns the same full health object beside the stats, while its
  plain-text form prints the headline health counts.
- `/metrics` on the Streamable HTTP server requires the `memory:read` scope when bearer
  authentication is enabled. It serves the tool and per-request server series
  (`noonien_mcp_tool_calls_total`, `noonien_mcp_tool_seconds`, `noonien_mcp_server_create_total`,
  `noonien_mcp_server_create_seconds`), fold and graph/log series
  (`noonien_mcp_folds_total`, `noonien_mcp_fold_seconds`, `noonien_mcp_ops_appended_total`,
  `noonien_mcp_ops_decoded_total`, `noonien_mcp_shards_merged`, `noonien_mcp_shard_stat_total`),
  compaction series (`noonien_mcp_compacted_total`, `noonien_mcp_compaction_failed_total`,
  `noonien_mcp_compaction_skipped_total`), and the per-scope `noonien_memory_*` health/cost gauges
  and `noonien_scope_*` quota gauges. `nooniend` `/metrics` serves the `noonien_gossip_*` mesh
  series plus the same per-scope `noonien_memory_*` and `noonien_scope_*` gauges; on the peer
  listener it also requires a served and certificate-granted scope (and the client certificate
  when mTLS is configured). Per-scope series carry a `scope` label.
- The `noonien_memory_*` gauges include stale entities, open conflicts, expired facts,
  unconfirmed, pending purges, pending purge blobs, oldest pending purge blob age, and the
  cost-model series `noonien_memory_shards`,
  `noonien_memory_shard_ceiling`, `noonien_memory_operations`,
  `noonien_memory_fold_seconds`, `noonien_memory_checkpoint_age_seconds`,
  `noonien_memory_checkpoint_dirty_seconds` and
  `noonien_memory_checkpoint_bytes`. The `noonien_scope_*` gauges are entities, relations,
  observations, bytes and ops in window.
- `memory://health` and `noonien status --json` expose the `cost` block (`shardsHeld`,
  `shardCeiling`, `nearShardCeiling`, `operationCount`, `foldTimeMs`, and when a checkpoint exists
  `checkpointAgeMs`, `checkpointBytes`, `checkpointMatches`, `checkpointBehind`, plus
  `checkpointDirtyMs` for a live dirty checkpoint and `compactions` per node). `noonien doctor
  --json` reports shards, operations, `foldMilliseconds`, the `checkpoint` status including
  `behind`, per-shard `shardsDetail` (generation and last compaction time), `hygiene` and
  `warnings` beside the health findings. A shard count near the daemon ceiling raises a health
  warning suggesting scopes.

### Mesh health

The daemon serves `/sync` on its peer listener, where the request must name a scope the daemon
serves and the client certificate grants (an absent `scope` means `default`); when TLS/mTLS is
configured it requires the daemon TLS material and, under mTLS, a client certificate whose CN is
the peer node id and whose URI SAN grants the scope. It also keeps a loopback-only `/sync` listener
(`daemon.local.status: false` disables it; default `127.0.0.1:0`) with a per-start random token in a
runtime file outside the store (`daemon.local.stateFile`, base directory `daemon.local.stateDir`).
The runtime file is a mode `0600` file inside a mode `0700` directory and holds `url` and `token`;
call `${url}/sync?scope=<scope>` with the header `x-noonien-local-token: <token>`:

```sh
STATE_FILE=<daemon.local.stateFile>
curl -s -H "x-noonien-local-token: $(jq -r .token "$STATE_FILE")" \
  "$(jq -r .url "$STATE_FILE")/sync?scope=default"
```

`/sync` returns per-peer health, last exchange, RTT-adjusted clock skew, per-shard
acknowledged/local/lag sequence numbers, stable watermarks and blockers.
`noonien status [--entity <name>] [--json]` always prints JSON (`--json` is accepted for
compatibility), reads the loopback listener through the runtime file and falls back to
store-local facts (`mesh.available: false`) when the daemon is unavailable; the live mesh view is
available only on the `file` backend. `--entity <name>` adds `reachability` for the entity's newest
visible operation and the peers whose acknowledged sequence covers it.

## Backup, export, restore and verify

Every JSON export declares `format: "noonien-snapshot"`, `formatVersion: 1` and a `foldDigest`
over the normalized logical graph plus metadata. See [`export-format.md`](export-format.md).

- `noonien export --out <dir> [--format json|md] [--keep <n>] [--verify] [--with-blobs]`
- `noonien verify-backup <file> [--json]` verifies a snapshot without restoring it into the scope.
- `noonien restore <file> [--dry-run]` merges a snapshot into `<node>-restore` per element.
- `noonien import <file>` imports an official server-memory JSONL file or a versioned snapshot into
  `<node>-import`.

```sh
noonien export --out /var/backups/noonien --keep 14 --verify --with-blobs
noonien verify-backup /var/backups/noonien/graph-2026-01-01T00-00-00-000Z.json --json
noonien restore /var/backups/noonien/graph-2026-01-01T00-00-00-000Z.json --dry-run
```

**Exports are plaintext.** `keyFile` seals the store backend only; exported JSON/Markdown files and
bundled blobs are written with ordinary file permissions. Protect snapshots with `chmod 600` or
encrypted storage. A snapshot may contain facts erased later from the store; copies exported
outside the store cannot be certified. Markdown is a human view only, not restorable or
verifiable, and `--verify` refuses `--format md`. `--with-blobs` embeds base64 copies of the
referenced blob bytes, duplicating their size inside the snapshot and potentially growing it
strongly.

- `verify-backup` accepts JSON snapshots. A snapshot with `foldDigest` is checked for a matching
  digest, its bundled blobs are verified by SHA-256 (when `blobs` is present, every `blobHashes`
  entry must be bundled), and it is restored into a temporary in-memory store to confirm the
  restored fold digest matches. A legacy snapshot or any snapshot without `foldDigest` reports
  `ok: true, verified: false` and skips blob verification. Markdown is refused. The result is
  recorded in `state/<node>/export.json`.
- `restore` and `import` are additive per-element merges into the one-off `<node>-restore` and
  `<node>-import` shards, not rollbacks: current entities, relations and metadata stay, and later
  writes are not reverted. They apply the purge view, verify and store bundled blobs by hash
  before replaying attachment links, and they do **not** verify `foldDigest`; run `verify-backup`
  before restoring or importing. A snapshot exported without `--with-blobs` lists `blobHashes` but
  carries no payloads; referenced blobs missing from the store show in `memory://health` as
  `missingBlobs`. Markdown is refused.
- A prior snapshot does not roll back writes made after it. To undo changes use
  `noonien revert` with `--apply` (entity or session), or restore/import into a fresh store or
  fresh scope and switch to it.
- **Locking:** `export`, `import`, `restore`, `forget --apply`, `compact`, `repair`, `revert`,
  `alias` and `blob` subcommands take the shared store lock on `file`. `verify-backup` takes the
  shared lock only while recording its marker, after verification. `upgrade` (without `--check`)
  and `reseal` take the exclusive lock on `file` only; `s3` and `memory` have no store lock, so
  stop writers manually. Read-only `stats`, `review`, `audit`, `status`, `quota` and `doctor` take
  no lock (the automatic first-start v1 settings migration may still write `config.json` once).

## Retention and verified deletion

TTL expiry flags facts by default. `retention: "enforce"` in the settings file purges expired
facts during maintenance: the server's online maintenance pass, the daemon's per-round maintenance
and `noonien compact` (which also applies pending purge markers before compacting). Peer
acknowledgements are needed before a purge marker is complete.

`noonien forget <target…>` plans erasure. Targets are exact prefixes `entity:<name>`,
`observation:<entity>:<content>`, `content:<content>`, `key:<entity>:<key>` and
`relation:<from>|<to>|<type>`. A bare argument containing `": "` is a content target, a bare
`<from>|<to>|<type>` is a relation target, and any other bare argument is an entity name.
Without `--apply` (including `--dry-run`) the command prints the plain-text plan and writes nothing
to the store; `--json` is honored only with `--status` and `--apply`. `--apply` writes a
contentless `purge.marker` in the node's `-daemon` shard, scrubs the author's shards, records
redaction proofs and a `purge.ack` (with `--json`, the apply report omits the target labels). It
also removes unreferenced blobs where local collection is
allowed: on `memory` and `s3`, or on a daemon-less `file` store with `gc: true` and no other node's
shard. In a daemon-owned directory the daemon's gated collection does so after `blobs.graceMs`; on
a daemon-less `file` store with `gc: false` the blobs stay until collection is allowed. Applying a
pending purge marker or enforced retention erases any attachment blobs the node still holds for
the purged operations immediately when no remaining operation references them, regardless of that
gate and grace window. Peers scrub and acknowledge a marker only when their daemon processes it
during maintenance, so daemons must be running; `noonien forget --status [--json]` shows marker
status, marker acknowledgement (`markerAckStatus`, pending nodes) separately from deferred blob
collection (`pendingBlobs`, `blobCollectionDeferred`, age and grace), in text and JSON. Deferred
local blob collection is not a pending peer ack; `memory://health` reports `pendingPurgeBlobs` and
`oldestPendingPurgeBlobAgeMs` and keeps the marker-ack warning separate. The purge view hides covered operations immediately in
folds, history, changes, search, conflicts, exports and doctor, even before compaction replaces
replicas. Copies exported outside the store cannot be certified; the export markers under
`state/<node>/export.json` list retained snapshots, `memory://health` reports last verification and
warns when purge markers coexist with retained snapshots.

## Quotas

`config/quotas.json` under the scope is a strict schema with `maxEntities`, `maxRelations`,
`maxObservations`, `maxBytes`, `maxOpsPerWindow`, `windowMs` (default `60000` ms) and optional
`softWarnings` (`entities`, `relations`, `observations`, `bytes`). Unknown fields, wrong types or
malformed JSON fail on load. `maxBytes` counts stored shard/object bytes plus blob bytes;
`maxOpsPerWindow` counts this node's authored operations in the trailing `windowMs`. Local authored
writes that would raise an over-limit measure are refused; replicated peer operations are never
refused and cleanup operations are allowed. `softWarnings` only adds warnings, never refusals.
`memory://quota` and `noonien quota [--json]` show usage for the current scope only (text summary
lines, or the full JSON object with limits, remaining capacity, over-quota entries and warnings).

## Maintenance

- `noonien repair [--pull-replicas] [--json]` holds the shared store lock, quarantines corrupt
  authored-shard lines verbatim into `quarantine/<shard>.<timestamp>.corrupt` (sealed when `keyFile`
  is configured; a failed quarantine write aborts the rewrite) and rewrites authored shards with a
  new compaction generation. Back up and inspect quarantine files before deleting them: they hold
  raw corrupt lines. Foreign replicas are never rewritten locally. `--pull-replicas` replaces
  corrupt foreign replicas whole from their owner, never repairing from partial local data; it
  requires `backend: "file"`, the owner in static `daemon.peers` as `node@host:port` (discovered
  peers are skipped with a reason), and the daemon TLS material (`cert`/`key` together or neither,
  optional `ca`, policy) when configured. `--json` emits the repair report plus
  `replicas: { pulled, skipped }`.
- `noonien doctor [--json]` verifies the store without taking the shared lock. It does not modify
  authored shards, the derived checkpoint `state/<node>/checkpoint.json` or configuration; on the
  first v2 invocation with legacy settings automatic v1 settings migration still writes the config
  file once. It reports corrupt locations, orphan relations, incomplete transactions, idempotency
  conflicts, unmoved shards, checkpoint status (including a same-generation older checkpoint as
  behind), per-shard compaction generation and last compaction time, hygiene findings and warnings;
  JSON includes `hygiene` and `warnings`. It exits `1` on parse
  errors, torn lines, orphan relations, incomplete transactions or idempotency conflicts (unmoved
  shards, hygiene findings and warnings do not change the exit status).
- `noonien upgrade [--check] [--json]` validates the scope layout and creates the configured
  non-default scope container (`scopes/<scope>/` on `file`, the sealed-when-keyed `.keep` marker on
  `s3`; the default scope keeps the legacy root layout). Without `--check` it takes the exclusive
  store lock on `file` only and writes a starter config file (mode `0600`) at the effective config
  path when none exists (an explicit `NOONIEN_CONFIG_FILE` must already exist; empty disables the
  file); on `s3` and `memory` there is no lock, so stop writers manually. `--check` writes no store
  data, scope container or starter config and takes no exclusive lock (the automatic first-start
  migration may still write the config file once).

### Sealing and reseal

`keyFile` seals the store backend (shards, state/config objects, blobs, quarantine and daemon
peer-knowledge files) with AES-256-GCM; exports are not sealed. A key file holds a 32-byte key as
base64, hex or raw bytes (the `keyFile` setting also accepts `keyring:<name>`).

1. Take a verified backup first (`noonien export ... --verify`) and protect it; then stop writers.
2. Run `noonien reseal --new-key-file <new-key>` while `keyFile` still points at the old key (for a
   plaintext store, set `keyFile` to the key and pass the same path as `--new-key-file`). It
   re-encrypts every scope's shards and objects and the daemon peer-knowledge files.
3. On `file` it takes the exclusive store lock and refuses concurrent writers; on `s3` and `memory`
   there is no lock, so stop writers manually and switch everything together. Re-running is safe:
   shards and objects already under the new key are skipped. While the store is mixed old/new,
   readers with either key fail on the other set until the rerun completes and the configuration is
   switched.
4. After reseal succeeds, put the new key at the configured `keyFile` path or repoint `keyFile` to
   the new key file before restarting the services. Distribute the new key to every node before
   writers resume.
5. Verify with `noonien doctor` after restart.

## Revert, sessions and audit

Every operation may carry an `actor` and a `session` envelope. Stdio/stateful HTTP/CLI use their
transport or invocation session (CLI invocations get a fresh session unless `--session <id>` is
given, which stamps general CLI authored operations); stateless 2026 HTTP takes
`x-noonien-session` or `_meta["io.noonien/session"]`, defaulting to a fresh id per request (a hint
longer than 256 characters or containing control characters is ignored). On the CLI,
`--session <id>` filters `audit`, selects the target of a session `revert`, and stamps authored
operations on other commands. `--idempotency-key <key>` is accepted by `restore`, `revert` and
`alias add/remove`; a same-payload retry returns the stored result and a different payload with the
same key is refused, while other commands refuse the flag.

`noonien revert --entity <name> --to <version|ISO>` or `noonien revert --session <id> [--node <id>]`
plans the inverse batch (dry-run by default; `--apply` writes it; `--json` emits the report;
`--idempotency-key <key>` applies to writes). A `--to` value containing `"|"` is a version id;
otherwise it is an ISO-8601 cut instant. `--session` accepts an operation session id or a
transaction id (selecting its closed transaction session), and `--node` requires `--session`.
Entity revert restores observations, entity type, relations, metadata and aliases under an atomic
precondition and refuses a stale target. A session revert inverts graph and metadata operations,
rewrites aliases, reports purges as non-invertible and never resurrects purged content; it cannot
be combined with `--entity`/`--to`, and its inverse operations get a fresh CLI session, never the
selected target session. A dry-run with a non-empty plan exits `1` so scripts detect pending
changes. A revert is itself visible in history with its own actor and session.

`noonien audit [--since <ISO>] [--session <id>] [--json]` exports the audit trail newest first with
purged operations omitted. Each entry has `id`, `ts`, `node`, `type`, `kind` (the target label),
and optional `actor` and `session`; `--since` is inclusive (operations at or after the instant),
`--session` matches the operation session, and `--json` emits `{ entries }`. `noonien_find` action
`read_history` accepts `session` as well.

## Snapshot bootstrap

A v2 daemon advertises the `snapshots` capability and serves `GET /shards/{node}/snapshot` as a
gzip-compressed exact NDJSON sequence of the shard at its generation and max sequence, filtered by
the scope grant and the purge view, with byte-range resume and a versioned, content-addressed
manifest (`noonien-shard-snapshot`, version `1`, address = compressed SHA-256) carried in response
headers and verified against the body (node, generation, maxSeq, length, checksums, address,
format/version); peers predating the manifest still must pass the body checks. A daemon replaces a
replica from a snapshot when it is corrupt, empty/stale (joining) or lags a newer compaction
generation, then catches up the tail through the normal paged route; a generation moved mid-transfer
restarts the snapshot once, then falls back to paged pulls. Corrupt foreign replicas are replaced
only from a peer that holds that shard with operations, never repaired locally. Snapshot transfer
carries no blobs: referenced blobs are pulled by hash through the `blobs` capability afterwards.
Snapshots are built on demand and cached per `(scope, node)`, invalidated when the generation,
maxSeq, operation count or purge signature changes (bounded entries and bytes).

## Performance choices

- **Daemon `/metrics`** keeps one read-only health graph per served scope backed by the replica's
  decoded operations (no second full-text decode), releases the fold/materialized-graph view after
  each refresh, and reuses health/quota for a short window. Attachment metadata triggers eager,
  bounded-concurrency blob fetches with in-flight deduplication and periodic reconciliation.
- **Peer snapshots** are built as a versioned content-addressed artifact (manifest + compressed
  body) and cached per `(scope, node)`; the cache entry is reused only while generation, maxSeq,
  operation count and purge signature match (bounded entries and bytes), and byte-range resume
  reuses the compressed body and digest.
- **S3 listings** use the metadata already returned by ListObjects (size/ETag/LastModified) instead
  of a HEAD per object; shard listing uses one listing pass when the backend provides it.
- **Streamable HTTP** answers requests as JSON (`enableJsonResponse`) so large JSON-RPC responses
  are compressed with Brotli or gzip above 1 KiB when the client accepts it; SSE streams (when
  requested) are compressed through a streaming transform without a size threshold.
- **Search** caches the tokenised BM25 index per graph version and operation array, so repeated
  queries only score the index.
- **Fold materialisation** is memoised on the fold state and shared across `readState`,
  `graphWithMetadata` and metadata views; graph versions are cached per unchanged operation array.
- **Per-request HTTP servers** are counted and timed on `/metrics` as
  `noonien_mcp_server_create_total` and `noonien_mcp_server_create_seconds` so the cost of creating
  one per stateless request is observable.

## Limits, cancellation and hygiene

Per-call limits (`limits.*`), per-subject token-bucket rate and concurrency limits, request
timeout and cancellation apply to MCP calls; a cancelled write batch stays atomic and writes
nothing before commit. `hygiene: "strict"` refuses control/NUL, bidi and invisible format
characters with a named error; the default permissive mode stores them byte-for-byte and flags them
in `memory://health` (`hygiene`) and `doctor`. JSON export escapes invisible characters visibly while
preserving the parsed values; Markdown export escapes them as `\uXXXX`.
