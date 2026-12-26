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
- **Configuration file**: `$NOONIEN_CONFIG_FILE` or `$XDG_CONFIG_HOME/noonien/config.json`
  (`~/.config/noonien/config.json`); v1 config/env settings migrate automatically on first start
  with mode `0600` (an existing v1 config file is backed up as `.v1.bak`; an environment-only
  migration has no config backup). See [Configuration](configuration.md) and
  [Legacy environment reference](configuration-env.md).
- **Transactions and idempotency**: v2 writes with two or more operations commit as one closed
  transaction (`tx` metadata; v2 all-or-nothing, v1 degrades to untagged operations); a single
  operation stays plain. `--idempotency-key <key>` is accepted by `restore`, `revert` and
  `alias add/remove` (retries return the stored result and refuse a different payload); other
  commands refuse the flag. `--dry-run` is accepted where documented.
  HTTP extension write calls (`noonien_edit`/`noonien_decide` and their deprecated aliases) accept
  `Idempotency-Key`/`X-Idempotency-Key` and `X-Dry-Run`; official tools ignore those headers.
- **Write safety**: commands that touch the store take the store lock on `file`;
  `forget` and `revert` default to a no-write plan or dry run and require
  `--apply` to write. `--dry-run` never writes store or client-config data and is
  mutually exclusive with `--apply`. The automatic first-start v1 settings
  migration runs before every non-help/version command and may write
  `config.json` once.
- **Sessions and actors**: CLI-authored operations use actor
  `{ kind: "cli", subject: <os user>, transport: <hostname> }` and a fresh
  `--session <id>` per invocation unless given. On `audit` the flag filters the
  trail, and on `revert` it selects the target session (the inverse operations
  get a fresh CLI session).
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

Examples:

```sh
npx -y server-noonien
npx -y server-noonien --transport streamable-http
server-noonien --profile read-only

# First-start migration inputs; in config.json use dir and nodeId instead:
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 server-noonien
```

The server exposes 12 listed tools (nine official + three grouped extension
tools with required `action`), resources including `memory://guide`, both
protocol eras and in-band instructions.
See [MCP tools and resources](mcp-tools.md), [Authentication](authentication.md)
and [Configuration](configuration.md).

## `noonien` — maintenance CLI

### `noonien serve`

Run the MCP memory server over stdio, the same as `server-noonien`. No options.
Configuration: the shared/server fields of the v2 JSON settings file.

```sh
noonien serve
```

### `noonien setup`

Add the `"noonien"` entry to a detected MCP client configuration, keeping a
`.bak` of an existing file and printing the diff. Runs for `claude-desktop`,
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
a first-start migration input for the `dir` setting.

### `noonien import <file>`

Import an official `@modelcontextprotocol/server-memory` JSONL file or a
versioned `noonien-snapshot` JSON file into this node's `<node>-import` shard
(online while the server is live; idempotent). Malformed JSONL lines are
skipped and reported once per kind on stderr; relations missing an endpoint and
relations already present or repeated are skipped and counted separately. The
import shard is pruned on the way out. A versioned snapshot has its purge view
applied and any bundled blobs verified by hash.

```sh
noonien import ./memory.jsonl
noonien import ./graph-2026-01-01T00-00-00-000Z.json
```

(`NOONIEN_DIR=~/.noonien` remains a first-start migration input for the `dir` setting.)

Output: `Imported N of M entities and R of S relations ...` or `Imported
snapshot from <file>: ...`.

### `noonien restore <snapshot.json> [--dry-run] [--idempotency-key <key>]`

Restore a versioned JSON snapshot into this scope's `<node>-restore` shard as a
per-element merge. Blobs bundled in the snapshot are verified and stored before
attachment links; purge markers are applied and purged content is skipped.
Markdown files are refused (`restore accepts JSON snapshots only`).

| Option                    | Meaning                                                                          |
| ------------------------- | -------------------------------------------------------------------------------- |
| `--dry-run`               | print the planned merge report as JSON and write nothing to the store            |
| `--idempotency-key <key>` | on a same-payload retry return the stored result; a different payload is refused |

```sh
noonien restore ./graph-2026-01-01T00-00-00-000Z.json --dry-run
noonien restore ./graph-2026-01-01T00-00-00-000Z.json
```

### `noonien forget <target...> [--apply] [--dry-run] [--status] [--json]`

Plan or apply verified deletion (purge) of chosen elements across the scope.
Targets:

| Target                           | Meaning                                      |
| -------------------------------- | -------------------------------------------- |
| `entity:<name>`                  | an entity and its observations/relations     |
| `observation:<entity>:<content>` | one observation content on one entity        |
| `content:<content>`              | that observation content on every entity     |
| `key:<entity>:<key>`             | every observation of key `key` on one entity |
| `relation:<from>\|<to>\|<type>`  | one relation                                 |

A bare argument containing `": "` is a content target, a bare
`<from>|<to>|<type>` is a relation target, and any other bare argument is an
entity name. Without `--apply` the command only prints the plan and writes
nothing to the store; `--dry-run` is the explicit form of that plan. `--apply` writes a
contentless `purge.marker`, scrubs the author's shards, records
`purge.redacted` proofs and a `purge.ack`. It removes unreferenced blobs where
local collection is allowed: on `memory` and `s3`, or on a daemon-less `file`
store with `"gc": true` and no other node's shard. Where a daemon owns the
directory, the daemon's gated collection removes them after `blobs.graceMs`; on
a daemon-less `file` store with `gc: false` they stay until collection is
allowed. Applying a pending purge marker on a node (for example a peer's marker)
or enforced retention erases any attachment blobs the node still holds for the
purged operations immediately when no remaining operation references them,
regardless of that gate and grace window. `--status` lists marker statuses and
pending peers; deferred local blob collection is not a pending peer ack.

```sh
noonien forget entity:Ada observation:Ada:old --apply
noonien forget entity:Ada
noonien forget key:Ada:role --dry-run
noonien forget --status --json
```

### `noonien verify-backup <file> [--json]`

Verify a JSON snapshot by restoring it into a temporary in-memory store and
comparing the fold digest and bundled blob hashes; records the result in
`state/<node>/export.json`. Markdown is refused. With `--json` prints
`{ file, ok, verified, digest?, reason? }`. Exit status `0` when `ok` is true
(legacy snapshots without a digest report `verified: false`), `1` otherwise.

```sh
noonien verify-backup ./graph-2026-01-01T00-00-00-000Z.json --json
```

### `noonien export [--out <dir>] [--keep <n>] [--format json|md] [--verify] [--with-blobs] [--dry-run]`

Without `--out`, print the snapshot to stdout. With `--out`, write
`graph-<ISO>.<json|md>` under the directory using exclusive create (never
clobbers), then delete the oldest matching files beyond `--keep`.

| Option              | Default | Meaning                                                                            |
| ------------------- | ------- | ---------------------------------------------------------------------------------- |
| `--out <dir>`       | stdout  | write a dated snapshot into the directory                                          |
| `--keep <n>`        | `7`     | keep at most n snapshots; `0` keeps every snapshot; must be a non-negative integer |
| `--format json\|md` | `json`  | canonical JSON snapshot or human Markdown view                                     |
| `--verify`          | off     | verify the JSON snapshot (fold digest, bundled blobs); refused with Markdown       |
| `--with-blobs`      | off     | bundle referenced blobs as base64 in the snapshot                                  |
| `--dry-run`         | off     | print "would delete"/"would write" lines without writing snapshots                 |

Referenced blob hashes are always listed in `blobHashes`; `--with-blobs` adds
their base64 payloads in `blobs`. Without `--with-blobs`, one warning on stderr
lists the referenced blobs that are not bundled; with it, each missing hash
warns separately. Each real export (not `--dry-run`) updates this node's marker in
`state/<node>/export.json`.

```sh
noonien export --out /var/backups/noonien --keep 14 --verify
noonien export --format md --out ./reports
noonien export --dry-run --out /var/backups/noonien
```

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
an optional `Tombstones kept — <reason>.`, and one line per import shard.

```sh
noonien compact
```

### `noonien stats [--health] [--json]`

Print counts (entities, relations, observations, operations, deletions), the
largest entities up to 10, type spread, last mutation and entities untouched
for 90 days. With `--health`, print the health summary instead (stale,
conflicts, expired, unconfirmed, pending purges); `--json` emits the stats
object, or `{ ...stats, health }` with `--health`.

```sh
noonien stats --health --json
```

### `noonien review [--days <n>] [--json]`

List facts needing attention: expired facts, entities unconfirmed for the
window (default 30 days) and contested elements. `--days` must be a positive
integer; `--json` emits the review report.

```sh
noonien review --days 14
noonien review --json
```

### `noonien doctor [--json]`

Read-only store verification: shards, operations, parse errors, torn lines,
corrupt line locations, orphan relations, unmoved shards (a week untouched,
informational), incomplete transactions, idempotency conflicts, hygiene
findings, warnings, fold milliseconds and checkpoint status. Exits `1` on parse
errors, torn lines, orphan relations, incomplete transactions or idempotency
conflicts. Never rewrites store data or configuration during the check; on the
first v2 invocation with legacy settings, automatic v1 settings migration still
writes the config file once.

```sh
noonien doctor
noonien doctor --json
```

### `noonien upgrade [--check] [--json]`

Validate the scope layout (safe shards including one-off shards, `state/`,
`config/`, `blobs/` and `quarantine/` objects, scope container) and create the
configured non-default scope container. Without `--check`, takes the exclusive
store lock on `file`, creates `scopes/<scope>/` when needed (on `s3`, writing the
`.keep` container marker, sealed when a key is configured) and writes a starter
default config file (mode `0600`) when none exists; an explicit `NOONIEN_CONFIG_FILE` path must
already exist. Stop the MCP server and `nooniend` before running without `--check`: it refuses
while a live writer holds a lock. `--check` reports without writing store data, scope containers or
a starter config (the automatic first-start v1 settings migration still writes the config file
once).

```sh
noonien upgrade --check
noonien upgrade
```

### `noonien reseal --new-key-file <path>`

Seal a plaintext store or re-encrypt every shard and object, including daemon
peer-knowledge files, under a new key. Requires `keyFile` in the settings file;
for a plaintext store set `keyFile` to the key and pass the same path to
`--new-key-file`. For rotation, put the new key at the configured `keyFile`
path or edit `keyFile` before restarting the services. Holds the exclusive
store lock on `file`; resumable by re-running. Distribute the new key to every
node before writers resume.

```sh
noonien reseal --new-key-file /etc/noonien/key      # seal plaintext; keyFile names this key
noonien reseal --new-key-file /etc/noonien/new.key  # rotate; then update keyFile target before restart
```

### `noonien repair [--pull-replicas] [--json]`

Hold the shared lock, quarantine corrupt authored-shard lines verbatim into
`quarantine/` and rewrite the shard cleanly with a new compaction generation.
Foreign replicas are never rewritten locally; `--pull-replicas` re-pulls corrupt
foreign replicas from their owner using `daemon.peers` and `daemon.tls.*`.
`--json` emits the report and replica outcome.

```sh
noonien repair --pull-replicas --json
```

### `noonien alias add|remove|list`

Manage canonical retired-name aliases. `add <retired-name> <target-name>`
requires the target to exist and the alias not to be a present entity; remove
takes `<alias>`; `list` (default) shows aliases and marks dangling ones; `--json`
emits `{ aliases }`. `add` and `remove` accept `--dry-run` and
`--idempotency-key <key>`.

```sh
noonien alias add OldName NewName
noonien alias list --json
noonien alias remove OldName
```

### `noonien audit [--since <ISO>] [--session <id>] [--json]`

Export the audit trail from the operation log: id, timestamp, node, type, target
label, actor and session, newest first; purged operations omitted.
`--since` filters by ISO instant, `--session` by operation session, `--json`
emits `{ entries }`.

```sh
noonien audit --session <id> --json
```

### `noonien revert --entity <name> --to <version|ISO> [--apply] [--idempotency-key <key>] [--json]` / `--session <id> [--node <id>]`

Plan (default) or apply the inverse of an entity's change or an operation
session. `--apply` writes the inverse under an atomic precondition and refuses
a stale target; `--idempotency-key <key>` makes a retry return the stored result
and refuses a different payload with the same key; `--json` emits the report.
Entity revert restores observations, type, relations, metadata and aliases;
session revert inverts graph and metadata operations, rewrites aliases, reports
purges as non-invertible and never resurrects purged content. A session revert
stamps its inverse operations with a fresh CLI session, never the selected
target session; it cannot be combined with `--entity`/`--to`, and `--node`
requires `--session`. A dry-run with a non-empty plan exits `1` so scripts detect
pending changes.

```sh
noonien revert --entity Ada --to 2026-01-01T00:00:00.000Z
noonien revert --session <id> --apply
```

### `noonien status [--entity <name>] [--json]`

Show node, scope, cost signals, warnings and mesh `/sync` health; with
`--entity <name>` add the entity's newest visible operation and the peers whose
acknowledged sequence covers it. Falls back to store-local mesh facts when no
local `/sync` listener is available. Output is JSON.

```sh
noonien status --entity Ada
```

### `noonien quota [--json]`

Show per-scope quota usage from `config/quotas.json`: counts, bytes, operations
in window, limits, remaining capacity, over-quota entries and warnings.

### `noonien blob get|list|gc` (alias `blobs`)

| Usage                            | Does                                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `blob get <hash> [--out <file>]` | write bytes to `--out`, or print base64                                                                              |
| `blob list [--json]`             | list blob metadata                                                                                                   |
| `blob gc [--dry-run]`            | collect unreferenced blobs older than the grace window; on `file` needs `"gc": true`, no daemon and no foreign shard |

Attachments are created by the MCP tool `noonien_edit` action `attach_blob`.

```sh
noonien blob get <hash> --out restored.png
noonien blob gc --dry-run
```

### `noonien help [command]`

Show the top-level help or detailed help for one command; `noonien <command>
--help` shows the same detail. `noonien --version` prints
`server-noonien <version>`.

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
`backend=file` fields plus the `daemon` section of the versioned JSON settings
file (`version: 2`). The v1 setting environment variables (`NOONIEN_*`,
`NOONIEND_*` and `MEMORY_FILE_PATH`) in the examples below are migration inputs
on the first v2 start; afterwards they are ignored and reported by
`status`/`doctor`. `nooniend --help` prints every setting with
defaults, discovery rules, route groups and TLS options. Unknown arguments are
refused instead of starting the daemon.

```sh
NOONIEN_DIR=~/.noonien NOONIEND_TAILSCALE=true nooniend
NOONIEN_DIR=/srv/noonien NOONIEN_NODE_ID=node1 NOONIEND_PEERS=10.0.0.2:49778 nooniend
NOONIEND_LISTEN=0.0.0.0:49778 NOONIEND_ADVERTISE=node1:49778 \
NOONIEND_TLS_CERT=/etc/noonien/daemon.crt NOONIEND_TLS_KEY=/etc/noonien/daemon.key \
NOONIEND_TLS_CA=/etc/noonien/ca.crt nooniend
```

The daemon serves the HTTP/JSON routes in [Wire protocol](protocol.md) and
signals `SIGINT`/`SIGTERM` stop it after the in-flight round. Configuration
details and defaults are in [Configuration](configuration.md#daemon).
