// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * Self-documentation for the three shipped commands. Agents and operators read
 * these strings from the binary itself (--help, help <command>) without opening
 * a repository document.
 */

const CLI_COMMAND_HELP: Readonly<Record<string, string>> = {
  serve: `noonien serve

Run the MCP memory server over stdio, exactly like server-noonien.
The MCP client spawns it and speaks JSON-RPC over stdin/stdout; the process
lives for the session.

Options: none (use server-noonien --transport streamable-http for HTTP).
Configuration: one versioned JSON settings file ($NOONIEN_CONFIG_FILE,
$XDG_CONFIG_HOME/noonien/config.json, fallback ~/.config/noonien/config.json)
is the single runtime source.
Precedence: CLI operation flags > JSON settings > defaults. Recognised v1
setting environment variables (NOONIEN_*, NOONIEND_* and MEMORY_FILE_PATH) are
migration inputs only: on the first v2 start they migrate into the JSON file
and are ignored afterwards.

Example:
  noonien serve
`,
  import: `Usage: noonien import <file>

Import an official @modelcontextprotocol/server-memory JSONL file or a
versioned noonien JSON snapshot.
- Official JSONL: one object per line tagged "entity" or "relation". Malformed
  or invalid lines are skipped and reported once per kind on stderr. Relations
  whose endpoint is missing, and relations already present or repeated, are
  skipped and counted separately.
- Versioned snapshot: detected by its "format"/"graph" keys; restored per
  element with purge scrubbing and bundled blobs verified by hash.
Writes to the <node>-import shard, so it runs online while the server is live.
Re-importing is idempotent. The import shard is pruned on the way out.

Options: none.
Output: one summary line with imported entity/relation (or snapshot) counts and
any skipped relations or pruned shadowed operations.
Exit status: 0 on success; 1 on an unreadable or invalid input.

Example:
  noonien import ./memory.jsonl
`,
  setup: `Usage: noonien setup [--client <id>] [--dry-run] [--force] [--print]
                           [--transport stdio]

Detect an installed MCP client configuration, add the "noonien" entry, back the
file up as <path>.bak, and print the diff. With --client <id> select a client:
claude-desktop, claude-code, cursor, vscode, zed, windsurf, opencode.
Options:
  --client <id>   select a client instead of detecting the first installed one
  --dry-run       print the file that would be written and the diff; write nothing
                  (the automatic first-start settings migration may still write
                  config.json once)
  --force         overwrite an existing "noonien" entry
  --print         print the JSON snippet and exit (works with no detected client)
  --transport     only stdio is supported today; anything else is refused
The snippet starts npx -y server-noonien with NOONIEN_DIR=~/.noonien, a
first-start migration input for the dir setting.
Exit status: 0 on success; 1 when no client is detected, JSON cannot be parsed
or the configuration would be lost.

Examples:
  noonien setup --dry-run
  noonien setup --client opencode --force
  noonien setup --print > snippet.json
`,
  restore: `Usage: noonien restore <snapshot.json> [--dry-run] [--idempotency-key <key>]

Restore a versioned JSON snapshot into this scope's <node>-restore shard as a
per-element merge. Blobs bundled in the snapshot are verified and stored before
attachment links are replayed; purge markers are applied and purged content is
skipped. Markdown files are refused: they are a human view, not restorable.
Options:
  --dry-run       report the planned merge without writing to the store (the
                  automatic first-start settings migration may still write
                  config.json once)
  --idempotency-key <key>  return the stored result on a same-payload retry;
                           refuse a different payload with the same key
Output: a summary line (entities, observations, relations, metadata records,
purged items skipped), or the planned report as JSON on --dry-run.
Exit status: 0 on success; 1 on a malformed or unsupported snapshot.

Example:
  noonien restore /var/backups/noonien/graph-2026-01-01T00-00-00-000Z.json --dry-run
`,
  forget: `Usage: noonien forget <target...> [--apply] [--dry-run] [--status] [--json]
       noonien forget --status [--json]

Plan or apply verified deletion of chosen elements across the scope. Targets:
  entity:<name>
  observation:<entity>:<content>
  content:<exact content>
  key:<entity>:<key>
  relation:<from>|<to>|<type>
A bare argument containing ": " is a content target, a bare <from>|<to>|<type>
is a relation target, and any other bare argument is an entity name.
Without --apply the command prints what it would purge and writes nothing to
the store; --dry-run is the explicit form of that no-write plan (the automatic
first-start settings migration may still write config.json once).
--apply writes a contentless purge.marker, scrubs the author's shards, records
redaction proofs and a purge.ack, and removes unreferenced blobs only where
local collection is allowed: memory and s3, or a daemon-less file store with
gc: true and no other node's shard. A daemon-owned directory is collected by
the daemon after blobs.graceMs; applying a pending peer marker or enforced
retention erases any attachment blobs it still holds for the purged operations
immediately.
--status lists markers and per-peer acknowledgement status; deferred local blob
collection is not a peer ack.
Options: --apply, --dry-run, --status, --json.
Exit status: 0 on success; 1 on a malformed target or failed purge.

Examples:
  noonien forget entity:Ada observation:Ada:old
  noonien forget key:Ada:role --dry-run
  noonien forget key:Ada:role --apply
  noonien forget --status --json
`,
  "verify-backup": `Usage: noonien verify-backup <file> [--json]

Verify a JSON snapshot by restoring it into a temporary in-memory store,
recomputing the fold digest and comparing it with the snapshot's foldDigest.
Bundled blobs are verified by SHA-256. Markdown is refused as not restorable.
For non-Markdown inputs it also records the verification result in state/<node>/export.json.
Options: --json.
Exit status: 0 when ok (an unverified legacy snapshot is ok:true,
verified:false; a bad digest is ok:false); 1 on failure.

Example:
  noonien verify-backup ./graph-2026-01-01T00-00-00-000Z.json --json
`,
  export: `Usage: noonien export [--out <dir>] [--keep <n>] [--format json|md]
                      [--verify] [--with-blobs] [--dry-run]

Without --out print the snapshot to stdout. With --out write a dated file
graph-<ISO>.<ext> (exclusive create: an existing filename is never clobbered)
and delete the oldest matching snapshots beyond --keep.
Options:
  --out <dir>       write a dated snapshot into <dir>
  --keep <n>        keep at most n snapshots (default 7; 0 keeps every one)
  --format json|md  canonical JSON snapshot (default) or human Markdown view
  --verify          verify the JSON snapshot's fold digest and record the result
  --with-blobs      bundle referenced blobs (base64) in the snapshot
  --dry-run         report what would be written/deleted and write nothing to the
                    store (the automatic first-start settings migration may still
                    write config.json once)
--verify with --format md is refused. A snapshot without bundled blobs warns
when attachments reference blobs. Each node records its export marker under
state/<node>/export.json (last export, retained paths, last verification).

Examples:
  noonien export --out /var/backups/noonien --keep 14 --verify
  noonien export --format md --out ./reports
  noonien export --dry-run --out /var/backups/noonien
`,
  compact: `Usage: noonien compact

Maintain this node's shard now and every *-import shard in the directory.
It prunes operations a later operation shadows and, only where sound, drops
surviving tombstones:
- on the memory backend, tombstones are collected immediately;
- with gc: true in the settings file and no other node's shard in the
  directory, tombstones may be physically collected;
- where a daemon owns the directory (.nooniend-peers.json present), the shard
  is left whole because the daemon's collection gate reads that evidence;
- otherwise the shard is pruned only and tombstones are kept.
Every *-import shard (this node's and a peer's) is pruned: it only ever adds,
so shadowed adds can be dropped without peer knowledge.
Also applies pending purge markers and enforced retention before compacting.

Output: "Compacted <shard>: before -> after operations (<frozen> frozen)." then
a reason when tombstones were kept, and one "Pruned <import-shard>: ..." line
per import shard.
Exit status: 0 on success; 1 on failure.

Example:
  noonien compact
`,
  stats: `Usage: noonien stats [--health] [--json]

Count the graph: entities, relations, observations, operations, deletions, the
largest entities (up to 10), the type spread, the last mutation time and what
has not been touched in 90 days.
Options:
  --health  print the health summary instead of the counts (stale, conflicts,
            expired, unconfirmed, pending purges);
            with --json return { ...stats, health }
  --json    emit one machine-readable JSON object

Example:
  noonien stats --health --json
`,
  review: `Usage: noonien review [--days <n>] [--json]

List facts that need attention: expired facts, entities unconfirmed for the
review window and contested elements.
Options:
  --days <n>  unconfirmed window in days (positive whole number, default 30)
  --json      emit one JSON object with items and days

Example:
  noonien review --days 14
`,
  doctor: `Usage: noonien doctor [--json]

Verify the store read-only. Reports shards, operations, parse errors, torn
lines, corrupt line locations, orphan relations, unmoved shards (untouched for
a week, informational), incomplete transactions, idempotency conflicts, hygiene
findings, warnings (including the v1 settings migration hint), fold time,
checkpoint status and per-shard compaction visibility.
Options:
  --json  emit one JSON object with every report and warnings
Exit status: 1 on parse errors, torn lines, orphan relations, incomplete
transactions or idempotency conflicts; 0 otherwise. Does not modify authored shards,
the derived checkpoint or configuration during the check; on the first v2
invocation with legacy settings, automatic v1 settings migration still writes the
config file once.

Example:
  noonien doctor --json
`,
  upgrade: `Usage: noonien upgrade [--check] [--json]

Validate the scope layout (shards, state/, config/, blobs/ and quarantine/
objects, safe names) and create the scope container when a non-default scope is
configured (on s3, writing its .keep marker, sealed when a key is configured).
On startup an unversioned v1 config file and recognised v1 setting environment
variables are migrated automatically into the versioned v2 JSON settings file
(version: 2, $XDG_CONFIG_HOME/noonien/config.json, fallback
~/.config/noonien/config.json; mode 0600); an existing v1 config file is backed
up as .v1.bak, while an environment-only migration has no config backup.
Afterwards v1 environment variables are ignored and reported by status/doctor. Without
--check it creates the starter config file when missing; an explicit
NOONIEN_CONFIG_FILE path must already exist. Stop the MCP server and nooniend
before running without --check: it refuses while another process holds the
store lock.
Options:
  --check  report without writing store data, scope containers or a starter
           config and without taking the exclusive lock (the automatic
           first-start v1 settings migration still writes the config file once)
  --json   emit the UpgradeReport JSON

Example:
  noonien upgrade --check
  noonien upgrade
`,
  reseal: `Usage: noonien reseal --new-key-file <path>

Seal a plaintext store or re-encrypt every shard and object, including daemon
peer-knowledge files, under the new key. Requires keyFile in the settings file;
for a plaintext store set keyFile to the key and pass the same path to
--new-key-file. For rotation, put the new key at the configured keyFile path or
edit keyFile before restarting the services. Holds an exclusive store lock on
the file backend, so it is resumable and refuses a concurrent writer. Distribute
the new key to every node before writers resume.
Options:
  --new-key-file <path>  key file (base64, hex or raw 32 bytes) with the new key

Examples:
  noonien reseal --new-key-file /etc/noonien/key
  noonien reseal --new-key-file /etc/noonien/key.new
`,
  repair: `Usage: noonien repair [--pull-replicas] [--json]

Hold the shared store lock, quarantine corrupt lines from authored shards
verbatim (sealed stores seal the quarantine file too) and rewrite those shards
cleanly with a new compaction generation. Foreign replicas are never rewritten
locally.
Options:
  --pull-replicas  re-pull corrupt foreign replicas from their owner using
                   daemon.peers and the daemon.tls settings
  --json           emit the report and replica outcome as JSON

Example:
  noonien repair --pull-replicas --json
`,
  alias: `Usage: noonien alias add <retired-name> <target-name>
       noonien alias remove <alias>
       noonien alias [list] [--json]

Manage canonical aliases for retired names. Renames and merges create aliases
automatically; use this command to add one for a historically retired name
whose target exists, remove one, or list them (dangling aliases are marked).
The alias being added must not be a present entity; the target must exist.
Options: --json for list; --dry-run and --idempotency-key <key> on add/remove.

Examples:
  noonien alias add OldName NewName
  noonien alias list --json
  noonien alias remove OldName
`,
  audit: `Usage: noonien audit [--since <ISO>] [--session <id>] [--json]

Export the audit trail from the operation log: id, timestamp, node, operation
type, target label, actor and session, newest first. Purged operations are
omitted. Filter by time or by operation session.
Options:
  --since <ISO>     only operations at or after this ISO-8601 instant
  --session <id>    only operations authored in this session
  --json            emit { entries }

Example:
  noonien audit --session <id> --json
`,
  revert: `Usage: noonien revert --entity <name> --to <version|ISO> [--apply] [--idempotency-key <key>] [--json]
       noonien revert --session <id> [--node <id>] [--apply] [--idempotency-key <key>] [--json]

Plan (default) or apply the inverse of an entity's change or of an operation
session. Dry-run by default; --apply writes the inverse operations under an
atomic precondition and refuses a stale target. Entity revert restores
observations, type, relations, metadata and aliases; session revert inverts
graph and metadata operations, rewrites aliases and reports purges as
non-invertible and never resurrects purged content. A session revert stamps its
inverse operations with a fresh CLI session, never the selected target session;
it cannot be combined with --entity/--to, and --node requires --session.
Options:
  --entity <name>   entity to revert
  --to <value>      target version id (contains "|") or ISO-8601 cut instant
  --session <id>    target session to revert (a transaction id also selects its
                    closed transaction session)
  --node <id>       restrict a session revert to operations from this node
  --apply           write the inverse (dry-run otherwise)
  --idempotency-key <key>  actor/scope retry key for --apply (a retry with the
                           same key returns the stored result; a different
                           payload with the same key is refused)
  --json            emit the RevertReport
Dry-run with a non-empty plan exits 1 so scripts can detect pending changes.

Examples:
  noonien revert --entity Ada --to 2026-01-01T00:00:00.000Z
  noonien revert --session <id> --apply
`,
  status: `Usage: noonien status [--entity <name>] [--json]

Show the node, scope, cost signals, warnings (including v1 settings migration
hints, incomplete transactions and idempotency conflicts) and mesh /sync health;
with --entity <name> add the entity's reachability: its newest visible operation
and the peers whose acknowledged sequence covers it. Falls back to store-local
mesh facts when the local daemon listener is unavailable. Output is JSON.

Example:
  noonien status --entity Ada
`,
  quota: `Usage: noonien quota [--json]

Show per-scope quota usage from config/quotas.json: entities, relations,
observations, bytes, operations in the window, limits, remaining capacity,
over-quota entries and soft warnings.
Options: --json.

Example:
  noonien quota --json
`,
  blob: `Usage: noonien blob get <hash> [--out <file>]
       noonien blob list [--json]
       noonien blob gc [--dry-run]
Alias: noonien blobs ...

Manage content-addressed binary blobs (SHA-256); attachments are created by
the edit_memory action attach_blob and removed with edit_memory action
delete_blob. get writes bytes to --out or prints base64; list prints metadata;
gc collects unreferenced blobs older than the grace window (blobs.graceMs). On a
file store, gc refuses unless gc: true in the settings file declares this node
the sole writer of a daemon-less directory with no other node's shard.

Examples:
  noonien blob get <hash> --out restored.png
  noonien blob gc --dry-run
`,
  help: `Usage: noonien help [command]

Show the top-level help or the detailed help for one command. The same detailed
text is shown by "noonien <command> --help". Examples:
  noonien help export
  noonien export --help
`,
}

/** Detailed help for one CLI command, including aliases, or undefined when unknown. */
export function cliCommandHelp(topic: string): string | undefined {
  const normalized = topic === "blobs" ? "blob" : topic
  return CLI_COMMAND_HELP[normalized]
}

export const SERVER_HELP = `server-noonien — MCP memory server (shared, conflict-free knowledge graph)

Usage:
  server-noonien [serve] [--transport stdio|streamable-http]
                 [--profile full|read-only|custom] [--tools a,b]
                 [--config <path>]
  server-noonien help | --help | -h
  server-noonien version | --version | -v

--config <path> selects the settings file, like NOONIEN_CONFIG_FILE.

The MCP client spawns the server over stdio (default). With
--transport streamable-http it serves MCP over HTTP at /mcp (default
127.0.0.1:3001) with optional bearer authentication, tool
profiles, /metrics and /admin/reload.
Protocol eras: legacy initialize handshake and modern 2026-07-28 server/discover.

Available MCP tools (15 listed):
  Official drop-in nine: create_entities, create_relations, add_observations,
  delete_entities, delete_observations, delete_relations, read_graph,
  search_nodes, open_nodes.
  Grouped extensions (required action; result echoes action):
    find_memory: find_nodes, expand_nodes, read_conflicts, read_history,
                 read_changes
    edit_memory: update_entities, update_relations, set_observations,
                 merge_entities, attach_blob, delete_blob
  Standalone extensions: decide_memory, import_graph, export_graph,
  validate_memory.
  Deprecated unlisted aliases: noonien_find, noonien_edit, noonien_decide and
  flat names find_nodes, expand_nodes, read_conflicts, read_history, read_changes,
  update_entities, update_observations, update_relations, set_observations,
  merge_entities, attach_blob, resolve_conflict.
Resources include memory://guide (self-contained in-band field guide with
workflows and examples), memory://knowledge-graph (asOf, meta=1, attachments=1),
memory://changes, memory://changes{?since,until,entity,entityType,relation,node,limit,offset},
memory://health (days), memory://diff{?from,to},
memory://entity/{name}/versions (limit, offset), memory://alias/{name},
memory://quota and memory://blobs/{hash}.
Inspect the live surface and read memory://guide from any MCP client; tool
descriptions and input/output schemas carry the full contract.

Configuration is read from one versioned JSON settings file
(NOONIEN_CONFIG_FILE or $XDG_CONFIG_HOME/noonien/config.json, fallback
~/.config/noonien/config.json; a leading ~ expands; version: 2). The JSON file
is the single runtime source and CLI operation flags win. On first v2 start an
unversioned v1 config file and recognised v1 setting environment variables
(NOONIEN_*, NOONIEND_* and MEMORY_FILE_PATH) are migrated automatically into
the v2 JSON with mode 0600; an existing v1 config file is backed up as .v1.bak, while an
environment-only migration has no config backup. Afterwards those variables are
ignored and status/doctor report a migration hint. Common keys: dir (default ~/.noonien),
nodeId (default hostname; unique writer per shard), backend (file, memory or
s3), scope (default default), memoryFilePath, profile, tools, keyFile, gc,
retention, hygiene, compactAfter, compactBytes, keyring, log and the
S3/blobs/limits/auth/HTTP/daemon sections.
Every v2 write that produces more than one operation is one transaction (tx
metadata; all-or-nothing on v2 peers); a single operation stays plain. Extension
writes accept dryRun and idempotencyKey; edit_memory actions and legacy grouped
writes also accept batch. HTTP extension write calls also accept Idempotency-Key
(or X-Idempotency-Key) and X-Dry-Run; official tools ignore those headers. The
nine official tools are unchanged.
Peer-to-peer replication is the separate daemon nooniend (run nooniend --help);
the maintenance CLI is noonien (run noonien help).
Signals: SIGINT and SIGTERM drain in-flight requests, stop maintenance and release
the store lock before exiting; SIGHUP reloads the reloadable settings.

Examples:
  npx -y server-noonien
  npx -y server-noonien --transport streamable-http
  # First-start migration inputs; in config.json use dir and nodeId instead:
  NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 server-noonien
`

export const DAEMON_HELP = `nooniend — peer-to-peer shard replication daemon (server-noonien)

Usage:
  nooniend            start the long-lived daemon (systemd, one per machine)
  nooniend help | --help | -h
  nooniend version | --version | -v

Replicates this node's shard directory peer to peer over HTTP/1.1 JSON with an
NDJSON operations stream. It never authors graph operations: the MCP server
writes graph operations to its own base <node>.jsonl (with first-start
auto-import in <node>-import), the server, CLI and daemon write live
purge/acknowledgement metadata (explicit forget, pending-marker application and
enforced retention) to <node>-daemon, and no node writes another node's shard;
the daemon keeps replicas of peers' shards, pushes only its own shards (base
plus -import, -restore and -daemon variants), and restores its own lost shards
from a peer.
Configuration is read from the one versioned JSON settings file (daemon
section; version: 2, see docs/configuration.md); v1 setting environment
variables (NOONIEN_*, NOONIEND_* and MEMORY_FILE_PATH) are migration inputs only
and are ignored once the v2 JSON exists.
Shared keys: dir (default ~/.noonien), nodeId (default hostname; unique per
machine and the certificate CN under mTLS), scope (default default),
backend=file (the daemon replicates a directory, so memory/s3 are refused) and
keyFile (seals shards, state, config, blobs and peer knowledge when set).

At least one discovery source reaches peers: daemon.tailscale, daemon.dnsSrv or
daemon.peers. A bare candidate joins only after answering GET /info with its
own node id; a node@host:port static seed names its id explicitly and enters
membership directly. With mTLS every route requires a client certificate whose
CN is the peer node id.

Transport and discovery:
  daemon.listen            listen host:port or bare port (default 0.0.0.0:49778)
  daemon.advertise         host:port peers dial (default listen host/hostname)
  daemon.peers             static seeds, string or string array of node@host:port and host:port
  daemon.dnsSrv            domain whose _nooniend._tcp SRV records are seeds
  daemon.tailscale         boolean; derive candidates from tailscale status (false)
  daemon.discoverInterval  seconds between discovery refreshes (300; 0 once)
  daemon.interval          anti-entropy period seconds (30)
  daemon.push              reconcile on local shard change (true)
  daemon.fanout            peers sampled per round (0 = every reachable peer;
                           a cap > 0 excludes daemon.gc and is refused with it)
  daemon.digestMinShards   digest threshold (32; 0 = whenever supported)
  daemon.channels          membership on its own channel (false)
  daemon.relay             string array of node ids always sampled (relays)
Liveness and membership:
  daemon.suspectAfter      failed exchanges before suspect (3)
  daemon.deadAfter         failures before dead (6; must be >= suspectAfter)
  daemon.deadRetry         seconds before retrying a dead peer (300)
  daemon.membershipTtl     seconds before forgetting a dead peer (604800)
Collection and retention:
  daemon.gc                collect tombstones under the safety gate (true)
  daemon.forgetAfter       silence seconds before retiring a peer (15552000 = 180d; 0 never)
  daemon.revoked           string array of node ids refused on every route
  daemon.departed          string array of node ids forfeited: replica discarded, collection unblocked
Observability and delivery:
  daemon.hookUrl           http(s) URL POSTed { node, watermark, scope? } when the
                           stable watermark advances (best effort; scope included for
                           non-default scopes)
  daemon.local.listen      loopback /sync listener (127.0.0.1:0)
  daemon.local.status      boolean; false disables the loopback /sync listener (true)
  daemon.local.stateFile   runtime file with the local listener URL and token
                           (a leading ~ expands)
  daemon.local.stateDir    base directory for that runtime file (a leading ~ expands)
TLS and mTLS:
  daemon.tls.cert, daemon.tls.key  certificate and key (both or neither)
  daemon.tls.ca                    CA bundle verifying peer certificates
  daemon.tls.requireClient         require client certificates (true)
  daemon.tls.minVersion            TLSv1.2 (default) or TLSv1.3
  daemon.tls.ciphers               colon-separated cipher list
Scopes and replication routes (HTTP/JSON):
  daemon.scopes            string array of scopes this daemon serves and replicates
                           (default: the configured scope; non-default scopes
                           require mTLS)
  GET /health /info /sync /peers /membership /status /graph /shards
      /shards/digest /shards/coverage /shards/{node}/snapshot
      /shards/{node}/ops?after=N /blobs/{hash} /metrics /watermark
  HEAD /blobs/{hash}
  POST /shards/{node}/ops (NDJSON append)
  Every route except /info accepts ?scope=<name>; certificate URI SAN grants
  (urn:noonien:scope:<name> or noonien://scope/<name>) are an exact allowlist
  (with no URI grant the certificate serves default only; with grants, list
  default too).

Examples (config.json; v1 setting variables are first-start migration inputs
only):
  { "version": 2, "dir": "~/.noonien", "nodeId": "node1",
    "daemon": { "tailscale": true } }
  { "version": 2, "dir": "/srv/noonien", "nodeId": "node1",
    "daemon": { "peers": ["10.0.0.2:49778"] } }
  { "version": 2,
    "daemon": { "listen": "0.0.0.0:49778", "advertise": "node1:49778",
                "tls": { "cert": "/etc/noonien/daemon.crt",
                         "key": "/etc/noonien/daemon.key",
                         "ca": "/etc/noonien/ca.crt" } } }

Signals: SIGINT and SIGTERM stop the daemon after the in-flight round finishes.
`
