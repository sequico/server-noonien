# CLI reference

The npm package ships three commands: **`server-noonien`** (the MCP server),
**`noonien`** (the maintenance CLI) and **`nooniend`** (the peer-to-peer
replication daemon). Every command documents itself from the binary:
`--help`/`-h` and `--version`/`-v` work on all three without reading the
configuration file or running migration, and `noonien help <command>` or
`noonien <command> --help` prints command-specific options, behavior and examples.

## At a glance

| Command          | Role                                            | Usage                                     |
| ---------------- | ----------------------------------------------- | ----------------------------------------- |
| `server-noonien` | MCP memory server over stdio or Streamable HTTP | spawned by an MCP client, or run for HTTP |
| `noonien`        | one-shot maintenance and administration CLI     | `noonien <command> [options]`             |
| `nooniend`       | long-lived peer-to-peer replication daemon      | `nooniend` (no arguments)                 |

- **Precedence**: CLI operation flags > versioned JSON settings file > defaults. The JSON file
  (`version: 2`) is the single runtime source; v1 setting environment variables are migration
  inputs only and are ignored once it exists (with a `status`/`doctor` hint).
- **Configuration file**: `$NOONIEN_CONFIG_FILE` when set (an explicit empty value disables the
  file; a leading `~` expands); otherwise `$XDG_CONFIG_HOME/noonien/config.json`, falling back to
  `~/.config/noonien/config.json` when `XDG_CONFIG_HOME` is unset. v1 config/env settings migrate
  automatically on first start with mode `0600` (an existing v1 config file is backed up as
  `<config>.v1.bak`; an environment-only migration has no config backup). See
  [Configuration](configuration.md) and [Legacy environment reference](configuration-env.md).
- **Transactions and idempotency**: v2 writes with two or more operations commit as one closed
  transaction (`tx` metadata; v2 all-or-nothing, v1 degrades to untagged operations); a single
  operation stays plain. `--idempotency-key <key>` is accepted by `restore`, `revert` and
  `alias add/remove` (retries return the stored result and refuse a different payload); other
  commands refuse the flag. `--dry-run` is accepted where documented.
  HTTP extension write calls (`edit_memory`/`decide_memory`/`import_graph` and their deprecated
  aliases) accept `Idempotency-Key`/`X-Idempotency-Key` and `Dry-Run`/`X-Dry-Run`; official tools
  ignore those headers.
- **Write safety and locking**:
  - Read-only `stats`, `review`, `audit`, `status`, `quota` and `doctor` take no store lock.
  - On the `file` backend, store-touching commands (`export`, `import`, `restore`,
    `forget --apply`, `compact`, `repair`, `revert`, `alias`, `blob` subcommands) take the
    shared store lock; `verify-backup` takes it only while recording its marker, after
    verification.
  - `upgrade` (without `--check`) and `reseal` take the exclusive lock on `file` only; on `s3`
    and `memory` there is no lock, so stop writers manually.
  - `forget` and `revert` default to a no-write plan or dry run and require `--apply` to write.
    `--dry-run` never writes store or client-config data and is mutually exclusive with `--apply`.
  - The automatic first-start v1 settings migration runs before every non-help/version command
    and may write `config.json` once.
- **Sessions and actors**: CLI-authored operations use actor
  `{ kind: "cli", subject: <os user>, transport: <hostname> }`. `--session <id>` stamps authored
  operations with that session id on general commands; without it each invocation gets a fresh
  session id. On `audit` the flag filters the trail; on `revert` it selects the target session (a
  transaction id also selects its closed transaction session) and the inverse operations get a
  fresh CLI session. `--entity`/`--to` and `--session` are mutually exclusive on `revert`, and
  `--node` requires `--session`.
- **Exit status**: `0` on success, `1` on a fatal error; specific commands add
  exit-1 failures noted below. Errors are printed to stderr with the command
  prefix.

## `server-noonien` — MCP server

```text
server-noonien [serve] [--transport stdio|streamable-http]
               [--profile full|read-only|custom] [--tools a,b]
               [--config <path>]
server-noonien help | --help | -h
server-noonien version | --version | -v
```

| Option                              | Meaning                                                                                                   |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `serve`                             | accepted for compatibility; equivalent to omitting it (transport comes from `--transport`, default stdio) |
| `--transport stdio`                 | default: MCP over stdin/stdout                                                                            |
| `--transport streamable-http`       | MCP over HTTP at `/mcp` plus operational routes                                                           |
| `--profile full\|read-only\|custom` | tool profile override (overrides JSON settings `profile`)                                                 |
| `--tools a,b`                       | comma-separated tool list for the `custom` profile (overrides JSON settings `tools`)                      |
| `--config <path>`                   | settings JSON file to read (equivalent to `NOONIEN_CONFIG_FILE`)                                          |
| `--help`, `-h`, `help`              | print the full server surface summary and exit 0                                                          |
| `--version`, `-v`, `version`        | print `server-noonien <version>` and exit 0                                                               |

`nooniend` accepts `--help`/`-h`/`help` and `--version`/`-v`/`version`; any
other argument is refused instead of starting the daemon. `noonien` accepts
`help [command]`, `--help`/`-h` and `--version`/`-v`; an unknown command is
refused with a named error.

`server-noonien` handles signals: `SIGINT` and `SIGTERM` drain in-flight HTTP
requests (bounded), stop maintenance, close the transport and release the store
lock before exiting; `SIGHUP` reloads the reloadable settings like
`POST /admin/reload`.

Examples:

```sh
npx -y server-noonien
npx -y server-noonien --transport streamable-http
server-noonien --profile read-only

# First-start migration inputs; in config.json use dir and nodeId instead:
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 server-noonien
```

The server exposes 15 listed tools (nine official, grouped `find_memory` and
`edit_memory` with required `action`, standalone `decide_memory`, and
`import_graph`, `export_graph`, `validate_memory`), resources including
`memory://guide`, both protocol eras and in-band instructions.
See [MCP tools and resources](mcp-tools.md), [Authentication](authentication.md)
and [Configuration](configuration.md).

## `noonien` — maintenance CLI

### `noonien serve`

Run the MCP memory server over stdio, the same as `server-noonien`. No options.
Configuration: the shared/server fields of the v2 JSON settings file.
Exit status: `0` on success; `1` on a fatal error.

```sh
noonien serve
```

### `noonien setup`

Add the `"noonien"` entry to a detected MCP client configuration, backing the
existing file up as `<path>.bak` and printing the diff. Runs for `claude-desktop`,
`claude-code`, `cursor`, `vscode`, `zed`, `windsurf` and `opencode`.

| Option              | Meaning                                                         |
| ------------------- | --------------------------------------------------------------- |
| `--client <id>`     | choose a client instead of detecting the first existing config  |
| `--dry-run`         | print the path, diff and "would write" without editing the file |
| `--force`           | replace an existing `"noonien"` entry                           |
| `--print`           | print the JSON snippet and exit (works with no detected client) |
| `--transport stdio` | only `stdio` is supported; anything else is refused             |

```sh
noonien setup --dry-run
noonien setup --client opencode --force
noonien setup --print
```

The generated snippet starts `npx -y server-noonien` with `NOONIEN_DIR=~/.noonien`,
a first-start migration input for the `dir` setting. `--dry-run` writes no
client configuration, though the automatic first-start settings migration may
still write `config.json` once. Exit status: `0` on success; `1` when no client
is detected, JSON cannot be parsed or the configuration would be lost.

### `noonien import <file>`

Import an official `@modelcontextprotocol/server-memory` JSONL file or a
versioned `noonien-snapshot` JSON file into this node's `<node>-import` shard
(online while the server is live; idempotent). Malformed or invalid JSONL lines
are skipped and reported once per kind on stderr; relations missing an endpoint
and relations already present or repeated are skipped and counted separately.
The import shard is pruned on the way out. A versioned snapshot has its purge
view applied, bundled blobs are verified by hash and stored before attachment
links, and it is merged per element into `<node>-import`; the import is additive
and does not verify `foldDigest` (run `verify-backup` first).

```sh
noonien import ./memory.jsonl
noonien import ./graph-2026-01-01T00-00-00-000Z.json
```

Output: `Imported N of M entities and R of S relations ...` or `Imported
snapshot from <file>: ...`. Exit status: `0` on success; `1` on an unreadable
or invalid input.

### `noonien restore <snapshot.json> [--dry-run] [--idempotency-key <key>]`

Restore a versioned JSON snapshot into this scope's `<node>-restore` shard as an
additive per-element merge, never a rollback of later writes. Blobs bundled in
the snapshot are verified by hash and stored before attachment links; purge
markers are applied and purged content is skipped. `foldDigest` is not verified
(run `verify-backup` first); referenced blobs absent from a snapshot exported
without `--with-blobs` show as `missingBlobs` in `memory://health`. Markdown
files are refused (`restore accepts JSON snapshots only`).

| Option                    | Meaning                                                                          |
| ------------------------- | -------------------------------------------------------------------------------- |
| `--dry-run`               | print the planned merge report as JSON and write nothing to the store            |
| `--idempotency-key <key>` | on a same-payload retry return the stored result; a different payload is refused |

Output: a summary line, or the planned JSON report on `--dry-run`. Exit status:
`0` on success; `1` on a malformed or unsupported snapshot.

```sh
noonien restore ./graph-2026-01-01T00-00-00-000Z.json --dry-run
noonien restore ./graph-2026-01-01T00-00-00-000Z.json
```

### `noonien forget <target...> [--apply] [--dry-run] [--status] [--json]`

Plan or apply verified deletion (purge) of chosen elements across the scope.
Targets are exactly prefixed:

| Target                           | Meaning                                      |
| -------------------------------- | -------------------------------------------- |
| `entity:<name>`                  | an entity and its observations/relations     |
| `observation:<entity>:<content>` | one observation content on one entity        |
| `content:<content>`              | that observation content on every entity     |
| `key:<entity>:<key>`             | every observation of key `key` on one entity |
| `relation:<from>\|<to>\|<type>`  | one relation                                 |

A bare argument containing `": "` is a content target, a bare
`<from>|<to>|<type>` is a relation target, and any other bare argument is an
entity name. Without `--apply` (including `--dry-run`) the command only prints
the plain-text plan (`Would purge <n> target(s): ... Pass --apply to write the
purge marker.`) and writes nothing to the store; `--json` is ignored for the
plan. `--apply` writes a contentless `purge.marker`, scrubs the author's
shards, records `purge.redacted` proofs and a `purge.ack`. It removes
unreferenced blobs where local collection is allowed: on `memory` and `s3`, or
on a daemon-less `file` store with `"gc": true` and no other node's shard. Where
a daemon owns the directory, the daemon's gated collection removes them after
`blobs.graceMs`; on a daemon-less `file` store with `gc: false` they stay until
collection is allowed. Applying a pending purge marker on a node (for example a
peer's marker) or enforced retention erases any attachment blobs the node still
holds for the purged operations immediately when no remaining operation
references them, regardless of that gate and grace window. Peers scrub and
acknowledge a marker only when their daemon processes it during maintenance, so
daemons must be running. `--status` lists marker statuses with marker-ack and
blob-collection detail (`No purge markers.` when none); `--status --json` emits
`{ status, markerAckStatus, pendingNodes, pendingBlobs, oldestPendingBlobAgeMs?,
blobGraceMs, markers, purgedFacts }`, where each marker carries `pendingNodes`,
`markerAckStatus`, `pendingBlobs`, `blobCollectionDeferred`, `pendingBlobAgeMs?`
and `blobGraceMs`; deferred local blob collection is not a pending peer ack.
`--json` with `--apply` emits the apply report without the target labels.

```sh
noonien forget entity:Ada observation:Ada:old --apply
noonien forget entity:Ada
noonien forget key:Ada:role --dry-run
noonien forget --status --json
```

Exit status: `0` on success; `1` on a malformed target or failed purge.

### `noonien verify-backup <file> [--json]`

Verify a JSON snapshot without restoring it into the scope. A snapshot with
`foldDigest` is checked for a matching digest, its bundled blobs are verified by
SHA-256 (when `blobs` is present, every `blobHashes` entry must be bundled), and
it is restored into a temporary in-memory store to confirm the restored fold
digest matches. A legacy snapshot or one without `foldDigest` reports
`ok: true, verified: false` and does not check blobs. Markdown is refused.
Non-Markdown results are recorded in `state/<node>/export.json`; that marker
write takes the shared store lock, while verification does not. With `--json`
prints `{ file, ok, verified, digest?, reason? }`. Exit status `0` when `ok` is
true (legacy snapshots report `verified: false`), `1` otherwise. Run it before
`restore` or `import`, which do not verify `foldDigest`.

```sh
noonien verify-backup ./graph-2026-01-01T00-00-00-000Z.json --json
```

### `noonien export [--out <dir>] [--keep <n>] [--format json|md] [--verify] [--with-blobs] [--dry-run]`

Without `--out`, print the snapshot to stdout. With `--out`, write
`graph-<ISO>.<json|md>` under the directory (creating the directory if absent)
using exclusive create (never clobbers), then delete the oldest matching files
of the selected format beyond `--keep`. Exported JSON, Markdown and bundled
blobs are plaintext written with ordinary file permissions (`keyFile` seals the
store only): protect them with `chmod 600` or encrypted storage. Snapshots may
contain facts erased later from the store.

| Option              | Default | Meaning                                                                       |
| ------------------- | ------- | ----------------------------------------------------------------------------- |
| `--out <dir>`       | stdout  | write a dated snapshot into the directory (created when missing)              |
| `--keep <n>`        | `7`     | only with `--out`; keep at most n snapshots per format; `0` keeps every one   |
| `--format json\|md` | `json`  | canonical JSON snapshot or human Markdown view                                |
| `--verify`          | off     | verify the JSON snapshot (fold digest, bundled blobs); refused with Markdown  |
| `--with-blobs`      | off     | bundle referenced blobs as base64 (duplicates their bytes; can grow strongly) |
| `--dry-run`         | off     | print "would delete"/"would write" lines without writing snapshots            |

Referenced blob hashes are always listed in `blobHashes`; `--with-blobs` adds
their base64 payloads in `blobs`. Without `--with-blobs`, one warning on stderr
lists the referenced blobs that are not bundled; with it, each missing hash
warns separately. `--keep` must be a non-negative whole number, applies only
with `--out`, and prunes only files of the selected format. `--dry-run` skips
verification even with `--verify`; without `--out` it prints `would write
snapshot to stdout`, and with `--out` it prints the planned deletions and
`would write <file>` without creating files or updating the marker. Each real
export (not `--dry-run`) updates this node's marker in `state/<node>/export.json`
with `lastExport`, retained paths and `lastVerified`; a stdout export records
`file: "stdout"`. With `--out`, verification runs after the file is written, so
a failed verification leaves the new file in place and records a failed
`lastVerified` before exiting `1`; a failed stdout verification likewise
records the failure and exits `1`.

```sh
noonien export --out /var/backups/noonien --keep 14 --verify
noonien export --format md --out ./reports
noonien export --dry-run --out /var/backups/noonien
```

Exit status: `0` on success; `1` on an invalid option (`--format`, `--keep`,
`--verify` with Markdown), a write failure or a verification failure.

### `noonien compact`

Maintain this node's shard and every `*-import` shard in the directory now.
It prunes operations shadowed by a later operation and physically drops
tombstones only where sound: with `"gc": true` in the settings file and no other
node's shard in the directory, or on the `memory` backend. When a daemon owns the directory
(`.nooniend-peers.json`), its shard is left whole because the daemon's
collection gate reads that evidence; otherwise tombstones are kept with the
reason printed. Every `*-import` shard (this node's or a peer's) is pruned;
pending purge markers and enforced retention run first.

Output: `Compacted <shard>: <before> -> <after> operations (<frozen> frozen).`,
an optional `Tombstones kept — <reason>.`, and one line per import shard:
`Pruned <shard>: dropped N shadowed operation(s).` or
`Pruned <shard>: nothing to drop.`

```sh
noonien compact
```

Exit status: `0` on success; `1` on failure.

### `noonien stats [--health] [--json]`

Print counts (entities, relations, observations, operations, deletions), the
largest entities up to 10, type spread, last mutation and entities untouched
for 90 days. With `--health`, print the health summary instead (stale,
conflicts, expired, unconfirmed, pending purges); `--json` emits the stats
object, or `{ ...stats, health }` with `--health`. Exit status: `0` on success;
`1` on a fatal error.

```sh
noonien stats --health --json
```

### `noonien review [--days <n>] [--json]`

List facts needing attention: expired facts, entities unconfirmed for the
window (default 30 days) and contested elements. `--days` must be a positive
integer; `--json` emits the review report. Exit status: `0` on success; `1` on a
fatal error or invalid `--days`.

```sh
noonien review --days 14
noonien review --json
```

### `noonien doctor [--json]`

Verify the store without taking the shared lock and without rewriting authored
shards, the derived checkpoint `state/<node>/checkpoint.json` or configuration;
on the first v2 invocation with legacy settings automatic v1 settings migration
still writes the config file once.
Reports shards, operations, parse errors, torn lines, corrupt line locations,
orphan relations, unmoved shards (a week untouched, informational), incomplete
transactions, idempotency conflicts, hygiene findings, warnings, fold
milliseconds, checkpoint status (a same-generation older checkpoint is reported
as behind, replaying its tail on load) and per-shard compaction generation and
last compaction time. `--json` emits those report fields plus `hygiene` (count)
and `warnings`. Exits `1` on parse errors, torn lines, orphan relations,
incomplete transactions or idempotency conflicts; `0` otherwise (unmoved shards,
hygiene findings and warnings do not change it).

```sh
noonien doctor
noonien doctor --json
```

### `noonien upgrade [--check] [--json]`

Validate the scope layout (safe shards including one-off shards, `state/`,
`config/`, `blobs/` and `quarantine/` objects, scope container) and create the
configured non-default scope container. The default scope keeps the legacy root
layout without moving shards; a non-default scope uses `scopes/<scope>/` (on
`file` the directory is created when needed, on `s3` the `.keep` container
marker is written, sealed when a key is configured, and `memory` has no
persistent container). Without `--check`, takes the exclusive store lock on
`file` only, creates any missing container, and writes a starter default config
file (mode `0600`) at the effective config path (`$NOONIEN_CONFIG_FILE` when
set, otherwise `$XDG_CONFIG_HOME/noonien/config.json` falling back to
`~/.config/noonien/config.json`) when none exists (an explicit
`NOONIEN_CONFIG_FILE` path must already exist; an explicit empty value disables
the file). On `s3` and `memory` there is no lock: stop the MCP server and
`nooniend` manually before running without `--check`. On `file` it refuses
while a live writer holds a lock. `--check` reports without writing store data,
scope containers or a starter config and without taking the exclusive lock (the
automatic first-start v1 settings migration still writes the config file once).
`--json` emits the `UpgradeReport`: `{ scope, checked: { shards, stateObjects,
configObjects }, created, changed, configFile: { path, exists, created } }`.

```sh
noonien upgrade --check
noonien upgrade
```

Exit status: `0` on success; `1` on an invalid layout, lock contention, a
missing explicit config path or a write failure.

### `noonien reseal --new-key-file <path>`

Seal a plaintext store or re-encrypt every shard and object, including daemon
peer-knowledge files on `file`, under a new key across all scopes. Requires
`keyFile` in the settings file. Key files hold a 32-byte key as base64, hex or
raw bytes (`keyFile` also accepts `keyring:<name>`); `--new-key-file` is a key
file path. For a plaintext store set `keyFile` to the key and pass the same path
to `--new-key-file`. Rotation order: while `keyFile` still points at the old
key, run reseal with `--new-key-file <new>`. After reseal succeeds, put the new
key at the configured `keyFile` path or repoint `keyFile` to the new key file
before restarting the services. Back up first, distribute the new key to every
node before writers resume, and verify with `noonien doctor` after restart.
Holds the exclusive store lock on `file` (refuses concurrent writers) so it is
resumable; on `s3` and `memory` there is no lock, so stop writers manually and
switch everything together. Re-running is safe because shards and objects
already under the new key are skipped; while the store is mixed old/new,
readers with either key fail on the other set until the rerun completes and the
configuration is switched.

```sh
noonien reseal --new-key-file /etc/noonien/key      # seal plaintext; keyFile names this key
noonien reseal --new-key-file /etc/noonien/key.new  # rotate; after success, point keyFile at the new key before restart
```

Exit status: `0` on success; `1` on a missing `keyFile`, an invalid key, a
wrong key or a lock failure.

### `noonien repair [--pull-replicas] [--json]`

Hold the shared store lock, quarantine corrupt authored-shard lines verbatim
into `quarantine/<shard>.<timestamp>.corrupt` (sealed when `keyFile` is
configured; a failed quarantine write aborts the rewrite) and rewrite the shard
cleanly with a new compaction generation. Back up and inspect quarantine files
before deleting them: they hold raw corrupt lines. Foreign replicas are never
rewritten locally. `--pull-replicas` replaces corrupt foreign replicas whole
from their owner, never repairing from partial local data; it requires
`backend: "file"`, the owner's address in static `daemon.peers` as
`node@host:port` (discovered peers are skipped with a reason), and the daemon
TLS material (`daemon.tls.cert`/`key` together or neither, optional `ca`,
policy) when configured. `--json` emits the repair report plus
`replicas: { pulled, skipped }`.

```sh
noonien repair --pull-replicas --json
```

Exit status: `0` on success; `1` on a fatal failure (including an unsupported
backend or invalid TLS pair).

### `noonien alias add|remove|list`

Manage canonical retired-name aliases. `add <retired-name> <target-name>`
requires the target to exist and the alias not to be a present entity; remove
takes `<alias>`; `list` (default) shows aliases and marks dangling ones; `--json`
on `list` emits `{ aliases }`. `add` and `remove` accept `--dry-run` and
`--idempotency-key <key>`. Exit status: `0` on success; `1` on a fatal error
(such as a present-entity alias, missing target or bad usage).

```sh
noonien alias add OldName NewName
noonien alias list --json
noonien alias remove OldName
```

### `noonien audit [--since <ISO>] [--session <id>] [--json]`

Export the audit trail from the operation log: id, timestamp, node, type, target
label (JSON field `kind`), actor and session, newest first; purged operations
omitted. `--since` filters inclusively (operations at or after the ISO-8601
instant), `--session` filters by operation session, and `--json` emits
`{ entries }`. Plain text prints `ts node type kind` plus `actor=` and
`session=` when present. Exit status: `0` on success; `1` on an invalid
`--since` or fatal error.

```sh
noonien audit --session <id> --json
```

### `noonien revert`

```text
noonien revert --entity <name> --to <version|ISO> [--apply] [--idempotency-key <key>] [--json]
       noonien revert --session <id> [--node <id>] [--apply] [--idempotency-key <key>] [--json]
```

Plan (default) or apply the inverse of an entity's change or an operation
session. `--apply` writes the inverse under an atomic precondition and refuses
a stale target; `--idempotency-key <key>` is the actor/scope retry key for
`--apply` (a same-key retry returns the stored result, a different payload is
refused); `--json` emits the `RevertReport`. A `--to` value containing `"|"` is
a version id; otherwise it is an ISO-8601 cut instant. Entity revert restores
observations, type, relations, metadata and aliases. Session revert inverts
graph and metadata operations, rewrites aliases, reports purges as
non-invertible and never resurrects purged content; `--session` also accepts a
transaction id (selecting its closed transaction session), and `--node`
requires `--session`. A session revert stamps its inverse operations with a
fresh CLI session, never the selected target session, and cannot be combined
with `--entity`/`--to`. A dry-run with a non-empty plan exits `1` so scripts
detect pending changes.

```sh
noonien revert --entity Ada --to 2026-01-01T00:00:00.000Z
noonien revert --session <id> --apply
```

Exit status: `0` on success; `1` on a dry-run with a non-empty plan or a fatal
error.

### `noonien status [--entity <name>] [--json]`

Show node, scope, cost signals, warnings (including v1 settings migration
hints, incomplete transactions and idempotency conflicts) and mesh `/sync`
health as JSON; output is always JSON and `--json` is accepted for compatibility
without changing it. With `--entity <name>` add the entity's `reachability`:
its newest visible operation and the peers whose acknowledged sequence covers
it. Reads the local daemon loopback `/sync` listener through the runtime file
and falls back to store-local mesh facts (`mesh.available: false`) when the
daemon is unavailable; the live mesh view is available only on the `file`
backend. Exit status: `0` on success; `1` on a fatal error.

```sh
noonien status --entity Ada
```

### `noonien quota [--json]`

Show quota usage for the current scope only from `config/quotas.json`: `scope`,
entities, relations, observations, bytes, operations in window, `windowMs`,
limits, remaining capacity, over-quota entries and warnings. Plain text prints
a summary line (`scope ... entities ... relations ... observations ... bytes ...
ops/window ...`) plus `over quota:`/`warnings:` lines when present; `--json`
emits the full quota usage object. Malformed or unknown fields fail. Exit
status: `0` on success; `1` on malformed quota configuration or a fatal error.

### `noonien blob get|list|gc` (alias `blobs`)

| Usage                            | Does                                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `blob get <hash> [--out <file>]` | write bytes to `--out` and print the path, or print base64; a missing hash fails                                     |
| `blob list [--json]`             | list blob metadata, or `{ blobs }` with `--json`                                                                     |
| `blob gc [--dry-run]`            | collect unreferenced blobs older than the grace window; on `file` needs `"gc": true`, no daemon and no foreign shard |

Attachments are created by the MCP tool `edit_memory` action `attach_blob` and
detached with action `delete_blob` (which deletes stored bytes when no reference
remains); the deprecated flat `attach_blob` alias remains callable. `--dry-run`
is accepted only by `gc`, and `blob gc --dry-run` still enforces the `file` store
collection gate. All blob subcommands take the shared store lock on `file`.

```sh
noonien blob get <hash> --out restored.png
noonien blob gc --dry-run
```

Exit status: `0` on success; `1` on a missing hash, a refused collection or a
fatal error.

### `noonien help [command]`

Show the top-level help or detailed help for one command; `noonien <command>
--help` shows the same detail. `noonien --version` prints
`server-noonien <version>`. Help and version forms do not read configuration or
run migration; an unknown command exits `1`.

```sh
noonien help export
noonien export --help
```

## `nooniend` — replication daemon

```text
nooniend            start the long-lived daemon
nooniend help | --help | -h
nooniend version | --version | -v
```

No arguments start the daemon; only the help and version forms shown above are
accepted. It is configured by the shared `dir`, `nodeId`, `scope` and
`backend: "file"` fields plus the `daemon` section of the versioned JSON settings
file (`version: 2`). The v1 setting environment variables (`NOONIEN_*`,
`NOONIEND_*` and `MEMORY_FILE_PATH`) are migration inputs on the first v2 start;
afterwards they are ignored and reported by `status`/`doctor`. `nooniend --help`
prints every setting with defaults, discovery rules, route groups and TLS
options. Unknown arguments are refused instead of starting the daemon.
Examples (written in `config.json`; v1 setting variables are first-start
migration inputs only):

```json
{ "version": 2, "dir": "~/.noonien", "nodeId": "node1", "daemon": { "tailscale": true } }
```

```json
{
  "version": 2,
  "dir": "/srv/noonien",
  "nodeId": "node1",
  "daemon": { "peers": ["10.0.0.2:49778"] }
}
```

```json
{
  "version": 2,
  "daemon": {
    "listen": "0.0.0.0:49778",
    "advertise": "node1:49778",
    "tls": {
      "cert": "/etc/noonien/daemon.crt",
      "key": "/etc/noonien/daemon.key",
      "ca": "/etc/noonien/ca.crt"
    }
  }
}
```

The daemon serves the HTTP/JSON routes in [Wire protocol](protocol.md) and
signals `SIGINT`/`SIGTERM` stop it after the in-flight round. Configuration
details and defaults are in [Configuration](configuration.md#daemon).
