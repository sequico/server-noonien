# Operations guide

## At a glance

| Task                           | Where to look                                                           | Quick command or resource                                      |
| ------------------------------ | ----------------------------------------------------------------------- | -------------------------------------------------------------- |
| Health snapshot                | [Health and metrics](#health-and-metrics)                               | `memory://health`, `noonien stats --health --json`             |
| Mesh replication status        | [Mesh health](#mesh-health)                                             | `curl -s http://127.0.0.1:49778/sync`, `noonien status --json` |
| Backup and verify              | [Backup, export, restore and verify](#backup-export-restore-and-verify) | `noonien export --out <dir> --keep 14 --verify`                |
| Erase facts or expire old ones | [Retention and verified deletion](#retention-and-verified-deletion)     | `noonien forget <target...> --apply`                           |
| Caps on growth                 | [Quotas](#quotas)                                                       | `config/quotas.json`, `noonien quota --json`                   |
| Repair the store               | [Maintenance](#maintenance)                                             | `noonien doctor`, `noonien repair`                             |
| Undo changes                   | [Revert, sessions and audit](#revert-sessions-and-audit)                | `noonien audit`, `noonien revert`                              |
| Limits and hygiene             | [Limits, cancellation and hygiene](#limits-cancellation-and-hygiene)    | `limits.*`, `hygiene: "strict"`                                |

```sh
# Routine check and backup
noonien doctor --json
noonien stats --health --json
noonien export --out /var/backups/noonien --keep 14 --verify --with-blobs
```

## Health and metrics

- `memory://health` — stale entities (untouched for 90 days), open conflicts, expired facts,
  unconfirmed entities, pending purges, purged facts, missing blobs, hygiene count and mesh
  replication health. Add `?days=<n>` to set the
  review/unconfirmed window (default 30 days; for example `memory://health?days=60`);
  `staleEntities` always uses the 90-day untouched window. `noonien stats --health --json` returns
  the same full health object beside the stats, while its plain-text form prints the headline
  health counts.
- `/metrics` on the Streamable HTTP server carries the `noonien_memory_*` and
  `noonien_scope_*` series (plus tool, per-request server and graph/log series); `nooniend`
  `/metrics` carries the `noonien_gossip_*` mesh series plus the same per-scope health and quota
  gauges. Per-scope series always carry a `scope` label. The cost-model
  series are `noonien_memory_shards`, `noonien_memory_shard_ceiling`,
  `noonien_memory_operations`, `noonien_memory_fold_seconds`,
  `noonien_memory_checkpoint_age_seconds` and `noonien_memory_checkpoint_bytes`.
- `memory://health` and `noonien status --json` expose the full `cost` block (`shardsHeld`,
  `shardCeiling`, `nearShardCeiling`, `operationCount`, `foldTimeMs`, `checkpointAgeMs`,
  `checkpointBytes`, `checkpointMatches`); `noonien doctor --json` reports shards, operations, fold
  milliseconds and checkpoint age/size/matches beside the health warnings. A shard
  count near the daemon ceiling raises a health warning suggesting scopes.

### Mesh health

The daemon serves `/sync` on its peer listener and also keeps a loopback-only `/sync` listener
(disabled by `daemon.local.status: false`) with a per-start token in a runtime file outside the
store (`daemon.local.stateFile`, base directory `daemon.local.stateDir`). It returns per-peer
health, last exchange, RTT-adjusted clock skew, per-shard acknowledged/local/lag sequence numbers,
the stable watermark and blockers.
`noonien status [--entity <name>] [--json]` reads it and falls back to store-local facts when the
daemon is unavailable.

## Backup, export, restore and verify

Every JSON export declares `format: "noonien-snapshot"`, `formatVersion: 1` and a `foldDigest`
over the normalized logical graph plus metadata. See [`export-format.md`](export-format.md).

- `noonien export --out <dir> [--format json|md] [--keep <n>] [--verify] [--with-blobs]`
- `noonien verify-backup <file> [--json]` restores into a temporary store and compares digests.
- `noonien restore <file> [--dry-run]` restores into `<node>-restore` as a per-element merge.
- `noonien import <file>` imports an official server-memory JSONL file or a versioned snapshot into
  `<node>-import`.

```sh
noonien export --out /var/backups/noonien --keep 14 --verify --with-blobs
noonien verify-backup /var/backups/noonien/graph-2026-01-01T00-00-00-000Z.json --json
noonien restore /var/backups/noonien/graph-2026-01-01T00-00-00-000Z.json --dry-run
```

## Retention and verified deletion

TTL expiry flags facts by default. `retention: "enforce"` in the settings file purges expired
facts during the server maintenance, daemon and `compact` runs.

`noonien forget <target…>` plans erasure of entity names, observations, contents, keys or
relations (`entity:`, `observation:`, `content:`, `key:`, `relation:<from>|<to>|<type>`);
`--apply` writes a contentless `purge.marker`, scrubs the author's shards, records redaction proofs
and a `purge.ack`. It also removes unreferenced blobs where local collection is allowed: on
`memory` and `s3`, or on a daemon-less `file` store with `gc: true` and no other node's shard. In
a daemon-owned directory the daemon's gated collection does so after `blobs.graceMs`; on a
daemon-less `file` store with `gc: false` the blobs stay until collection is allowed. Applying a
pending purge marker or enforced retention erases any attachment blobs the node still holds for
the purged operations immediately when no remaining operation references them, regardless of that
gate and grace window.
`noonien forget --status` shows peer acknowledgements; deferred local blob collection is not a
pending peer ack. The purge view hides covered operations immediately in folds, history, changes,
search, conflicts, exports and doctor, even before compaction replaces replicas. Copies exported
outside the store cannot be certified; the export markers under `state/<node>/export.json` list
retained snapshots, `memory://health` reports last verification and warns when purge markers coexist
with retained snapshots.

## Quotas

`config/quotas.json` under the scope holds `maxEntities`, `maxRelations`, `maxObservations`,
`maxBytes`, `maxOpsPerWindow`, `windowMs` and optional `softWarnings`. Local authored writes that
would raise an over-limit measure are refused; replicated peer operations are never refused and
cleanup operations are allowed. `memory://quota` and `noonien quota [--json]` show usage.

## Maintenance

- `noonien repair [--pull-replicas] [--json]` holds the shared store lock, quarantines corrupt lines
  verbatim (sealed stores seal the quarantine file too; a failed quarantine write aborts the
  rewrite) and rewrites authored shards with a new compaction generation; `--pull-replicas`
  re-pulls corrupt foreign replicas explicitly with the daemon TLS configuration without ever
  rewriting them locally.
- `noonien doctor [--json]` is read-only on store data and reports corrupt locations, orphan
  relations, incomplete transactions, idempotency conflicts, unmoved shards, checkpoint status,
  hygiene findings and warnings; it exits `1` on parse errors, torn lines, orphan relations,
  incomplete transactions or idempotency conflicts (unmoved shards, hygiene findings and warnings
  do not change the exit status). On the first v2 invocation with legacy settings, automatic v1
  settings migration still writes the config file once.

## Revert, sessions and audit

Every operation may carry an `actor` and a `session` envelope. Stdio/stateful HTTP/CLI use
their transport or invocation session (CLI invocations get a fresh session); stateless 2026 HTTP
takes `x-noonien-session` or `_meta["io.noonien/session"]`, defaulting to a fresh id per request
(a hint longer than 256 characters or containing control characters is ignored). On the CLI,
`--session <id>` filters `audit` and selects the target of a session `revert`; the inverse
operations of a session revert get a fresh CLI session.
`noonien_find` action `read_history` accepts `session`, and `noonien audit --session <id>`
filters the audit trail the same way; `noonien revert --entity <name> --to <version|ISO>` or
`--session <id> [--node <id>]` plans the inverse batch (dry-run by default; `--apply` writes it).
Entity revert restores observations,
entity type, relations, metadata and aliases under an atomic precondition and refuses a stale
target; a session revert inverts graph and metadata operations, rewrites aliases, reports purges as
non-invertible, and never resurrects purged content. A revert is itself
visible in history with its own actor and session.

## Snapshot bootstrap

A v2 daemon advertises the `snapshots` capability and serves `GET /shards/{node}/snapshot` as a
gzip-compressed exact NDJSON sequence of the shard at its generation and max sequence, filtered by
the scope grant and the purge view, with checksum and length headers, byte-range resume and a
versioned, content-addressed manifest (`noonien-shard-snapshot`, version `1`, address = compressed
SHA-256) that the client verifies. A joining daemon fetches the snapshot only when the peer
advertises it, verifies generation,
length and checksum, replaces its replica, then catches up the tail through the normal paged route;
a generation mismatch restarts once and falls back to paged pulls. Snapshot transfer carries no
blobs: referenced blobs are pulled by hash through the `blobs` capability afterwards. Peer
snapshots are built on demand and cached per `(scope, node, generation, maxSeq)`.

## Performance choices

- **Daemon `/metrics`** keeps one graph per served scope (its shard-log and checkpoint caches stay
  warm) instead of recreating a graph per scrape.
- **Peer snapshots** are built as a versioned content-addressed artifact (manifest + compressed
  body) once per `(scope, node, generation, maxSeq)` and cached (bounded entries and bytes);
  byte-range resume reuses the compressed body and digest.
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
