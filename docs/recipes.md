# Recipes

Task-oriented examples for the work users and agents do most often. Each recipe
starts with its goal and the commands or tool calls it needs; the reference for
every option is in [MCP tools and resources](mcp-tools.md) and
[CLI reference](cli.md).

JSON examples use the MCP request shape `{ "name": "<tool>", "arguments": { ... } }`.
Shorter calls in the text use `tool { field: value }`, where the object is the
call's `arguments` object; for example,
`find_memory { action: "find_nodes", query: "redis port" }`.

Runtime setup is the versioned JSON settings file (`$NOONIEN_CONFIG_FILE`,
otherwise `$XDG_CONFIG_HOME/noonien/config.json`, falling back to
`~/.config/noonien/config.json`); see [Configuration](configuration.md).
Environment-variable examples below use v1 setting names as first-start
migration inputs only: the first v2 start migrates them into `config.json` and
later starts ignore them. On an existing v2 install edit the JSON fields
directly; the only runtime CLI overrides are `server-noonien --profile`,
`--tools`, `--config` and `--transport`. See
[Configuration](configuration.md#environment-variables-and-v1-migration) for
migration behavior and
[Legacy environment reference](configuration-env.md) for the full v1 variable
list.

## At a glance

| Goal                                | Start at                                                                                                                                                                   |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One machine, one client             | [One machine: a client and a private memory](#one-machine-a-client-and-a-private-memory)                                                                                   |
| Daily agent workflow                | [Agent workflow: remember, find, update, cite](#agent-workflow-remember-find-update-cite)                                                                                  |
| Share across machines               | [Peer to peer on a tailnet](#sharing-across-machines-peer-to-peer-on-a-tailnet) or [shared folder](#shared-folder-with-the-file-backend) / [bucket](#s3-compatible-bucket) |
| Migrate from the official server    | [Migrating from the official memory server](#migrating-from-the-official-memory-server)                                                                                    |
| Merges, conflicts and reviews       | [Merging entities](#merging-entities), [settling conflicts](#settling-a-conflict), [reviewing facts](#reviewing-stale-facts)                                               |
| Backup, restore and deletion        | [Backup and restore](#backup-verify-and-restore), [verified deletion and retention](#verified-deletion-and-retention)                                                      |
| Scopes and HTTP auth                | [Scopes](#scopes-for-projects-and-teams), [HTTP with bearer auth](#http-server-with-bearer-auth-tls-and-a-read-only-token), [monitoring](#monitoring)                      |
| Quotas, blobs, audit and monitoring | [watch changes](#watch-changes), [quotas](#quotas), [attachments](#attachments), [audit and revert](#audit-and-revert)                                                     |

## One machine: a client and a private memory

**Goal**: an agent remembers facts on one host.

```sh
npm install -g server-noonien
noonien setup --dry-run
noonien setup
```

The setup writes a stdio entry spawning `npx -y server-noonien` with
`NOONIEN_DIR=~/.noonien`, the first-start migration input for `dir`; after the
first start edit `dir` in `config.json`. By default the file backend keeps
everything in `~/.noonien` and the node id is the hostname.

```json
{
  "name": "create_entities",
  "arguments": {
    "entities": [{ "name": "Ada", "entityType": "person", "observations": ["role: analyst"] }]
  }
}
```

```json
{
  "name": "create_entities",
  "arguments": {
    "entities": [{ "name": "Redis", "entityType": "service", "observations": ["port: 6379"] }]
  }
}
```

```json
{
  "name": "create_relations",
  "arguments": { "relations": [{ "from": "Ada", "to": "Redis", "relationType": "operates" }] }
}
```

## Agent workflow: remember, find, update, cite

**Goal**: maintain, search, update and cite facts using only the MCP surface.

1. Read the in-band guide once: `memory://guide`.
2. Search with ranked retrieval:
   `find_memory { action: "find_nodes", query: "redis port", includeExpired: false }`.
3. Open exact entities: `open_nodes { names: ["Redis"] }`.
4. Keep a fact current without knowing its old text:
   `edit_memory { action: "set_observations", entries: [{ entityName: "Redis", key: "port", value: "6380", source: "ops runbook" }] }`.
5. Confirm an unchanged fact without rewriting it:
   `edit_memory { action: "set_observations", entries: [{ entityName: "Redis", key: "port", value: "6380", confirm: true }] }`.
6. Cite provenance: `find_memory { action: "read_history", entityNames: ["Redis"] }`
   shows node, time, actor and session; `memory://knowledge-graph?meta=1`
   shows metadata and versions.
7. Watch for changes with a resumable cursor and subscriptions; see
   [Watch changes](#watch-changes).

## Sharing across machines: peer to peer on a tailnet

**Goal**: one memory on several hosts with no shared folder.

On each host write `config.json` with the same store `dir` and a unique
`nodeId`, and run the MCP server and one `nooniend` against it:

```json
{
  "version": 2,
  "dir": "~/.noonien",
  "nodeId": "node1",
  "backend": "file",
  "daemon": { "tailscale": true }
}
```

`nooniend` replicates a shard directory, so `backend` must be `file`; it refuses
`s3` and `memory`. `daemon.tailscale: true` derives candidate addresses from
`tailscale status`; a bare candidate joins only after the daemon queries its
`/info` and reads the node id from the answer (a `node@host:port` static seed in
`daemon.peers` names its id explicitly and enters membership directly). With no
Tailscale, give one seed (`"peers": ["node1.tailnet.example:49778"]`) on one
node; membership propagates. Use the same port on every node (`49778` by
default).

Under systemd, complete the fresh-install migration before enabling the unit:
the unit reads only the default config file and carries no v1 migration
environment. Either write `config.json` first (above), or run one v2 command
with the v1 migration inputs before enabling the unit:

```sh
# Fresh install only: migrates the v1 environment into config.json once.
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 NOONIEND_TAILSCALE=true \
  noonien upgrade --check
```

Derive the installed daemon path with `command -v nooniend`, then install the
user unit:

```sh
NOONIEND_BIN="$(command -v nooniend)"
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/nooniend.service <<EOF
[Unit]
Description=nooniend — peer-to-peer shard replication
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=$NOONIEND_BIN
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
```

The unit reads the default v2 settings file (`$XDG_CONFIG_HOME/noonien/config.json`, falling back
to `~/.config/noonien/config.json`); set `Environment=NOONIEN_CONFIG_FILE=/path/to/config.json`
under `[Service]` to point it at another file. Enable it after migration has written
`config.json`, and enable lingering so the user unit survives logout:

```sh
systemctl --user daemon-reload
systemctl --user enable --now nooniend
loginctl enable-linger "$USER"
journalctl --user -u nooniend -f
```

Verify on any node:

```sh
curl -s http://127.0.0.1:49778/health
curl -s http://127.0.0.1:49778/status
curl -s http://127.0.0.1:49778/peers | jq
noonien status --json
```

With mTLS use HTTPS and client certificates (`--cacert`, `--cert`, `--key`) as
shown under [Monitoring](#monitoring).

### Enabling mTLS on the mesh

**Goal**: secure the daemon peer mesh with client certificates and scope grants.

Each node has a certificate whose **common name is its node id**; the
certificate also needs a SAN for the address peers dial and any scope grants. URI
scope grants are an exact allowlist: with no URI grant the certificate serves
`default` only, while any URI grant serves only the listed scopes, so list
`default` when it is also needed.

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 365 \
  -keyout ca.key -out ca.crt -subj "/CN=noonien-ca" \
  -addext "basicConstraints=critical,CA:TRUE"

openssl req -newkey rsa:2048 -nodes -keyout node1.key -out node1.csr -subj "/CN=node1"
# Add this node's dial address (example Tailscale IPv4); default scope needs no URI grant.
printf 'subjectAltName=DNS:node1,IP:100.64.0.10\n' > node1.ext
openssl x509 -req -in node1.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -days 365 -extfile node1.ext -out node1.crt
```

Put each node's certificate and key on that node (node1 shown; node2 uses its own
`node2.crt`/`node2.key`). Stop `nooniend`, write the TLS fields into `config.json`
(merge into an existing file, keeping `version: 2`; on a fresh install write the
file before the daemon starts), and restart it:

```json
{
  "version": 2,
  "dir": "~/.noonien",
  "nodeId": "node1",
  "backend": "file",
  "daemon": {
    "tailscale": true,
    "tls": {
      "cert": "/etc/noonien/node1.crt",
      "key": "/etc/noonien/node1.key",
      "ca": "/etc/noonien/ca.crt",
      "requireClient": true
    }
  }
}
```

The v1 `NOONIEND_TLS_*` names are first-start migration inputs only and are
ignored once `config.json` exists. With `requireClient: true`, the daemon serves
HTTPS and verifies peer certificates against the CA; the client always verifies
the peer certificate too. `daemon.tls.minVersion` and `daemon.tls.ciphers`
tighten TLS policy. `daemon.revoked` and `daemon.departed` require mTLS
identities to take effect. See
[Scopes and deployment](scopes.md#tls-certificates-mtls-and-scopes) for the full
TLS and scope-grant rules.

## Shared folder with the `file` backend

**Goal**: use an existing synced folder.

On every node point `config.json` at the same directory and give a unique node
id:

```json
{
  "version": 2,
  "backend": "file",
  "dir": "/srv/noonien-shared",
  "nodeId": "node1"
}
```

Use Syncthing, Dropbox, a git working tree or a shared mount. Shards are
append-only `<node>.jsonl` files. The file backend recognizes only safe
`<node>.jsonl` names; syncer conflict copies with spaces or parentheses (for
example `node1 (conflicted copy).jsonl`) are ignored, while a safe-named copy is
treated as a separate shard and folded. Give every device and daemon a unique
node id and inspect conflict copies rather than relying on them. On a shared
area, physical deletion is off by default: `noonien compact` prunes shadowed
operations only. If this node is the directory's only writer, declare it with
`"gc": true` in the settings file; if another node's shard contradicts the
declaration it refuses to collect and reports why.

## S3-compatible bucket

**Goal**: a shared area in object storage, no daemon.

```json
{
  "version": 2,
  "backend": "s3",
  "nodeId": "node1",
  "s3": {
    "bucket": "my-bucket",
    "prefix": "noonien/",
    "region": "eu-south-1",
    "endpoint": "https://s3.example"
  }
}
```

`forcePathStyle` defaults on when `endpoint` is set and off otherwise.
Credentials come from the standard AWS chain (`AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, profiles, instance roles). The store must honour
conditional writes (`If-Match`/`If-None-Match`), as AWS S3, Cloudflare R2 and
MinIO do. Each mutation rewrites the whole shard object (O(shard size)); keep
shards compacted and page reads.

## Migrating from the official memory server

**Goal**: bring an existing `memory.jsonl` into the shared graph.

Automatic adoption: set `memoryFilePath` in `config.json` to
`/path/to/memory.jsonl` (or set the legacy `MEMORY_FILE_PATH` before the first
start, as a migration input) and start the MCP server in a fresh scope. The
server imports the file into `<node>-import` once, records its hash in
`state/<node>/import.json`, never modifies the source and does not re-import an
unchanged file. Auto-import proceeds only when the scope holds no authored shard
other than this node's one-off `<node>-import`, `<node>-restore` and
`<node>-daemon` shards. Any other authored shard blocks it, including this
node's base `<node>.jsonl` and any peer shard; when blocked, run
`noonien import` manually.

Manual:

```sh
noonien import ./memory.jsonl
noonien stats --json
noonien doctor
```

The import writes `<node>-import` (online and idempotent), skips malformed lines
with a stderr report, skips relations with a missing endpoint, and prunes the
import shard. Conflicts left by import are visible in
`find_memory { action: "read_conflicts" }` and clear when the shadowed
operations are pruned by `noonien compact`, which prunes every `*-import` shard
and drops shadowed operations on the local shard where collection is allowed; a
conflict whose losing operation is not dropped remains visible and is settled
explicitly with `decide_memory`.

## Merging entities

**Goal**: combine two names that refer to the same thing.

1. `open_nodes { names: ["nooniend", "noonien daemon"] }` to inspect both.
2. Preview:
   `edit_memory { action: "merge_entities", merges: [{ from: "noonien daemon", into: "nooniend" }], dryRun: true }`.
3. Apply without `dryRun`. Observations union, relations repoint, metadata copies,
   the source is tombstoned and its old name resolves through an alias.
4. `memory://alias/noonien%20daemon` shows the canonical target.

## Settling a conflict

**Goal**: decide what stands when two authors wrote the same element.

1. `find_memory { action: "read_conflicts" }` (the deprecated flat
   `read_conflicts` alias is also callable) lists element, authors, values and
   timestamps.
2. Decide:
   `decide_memory { elements: [{ entityName: "Ada", content: "role: lead", keep: true }] }`.
   The `conflict.settle` marker hides the conflict while it is newer than the
   competing operations and the fold still matches the settled presence; a
   later competing operation reopens it, so resolve it again with a fresh
   `decide_memory` (the legacy `resolve_conflict` alias remains callable).

## Reviewing stale facts

**Goal**: find expired, unconfirmed and contested facts and clean them up.

```sh
noonien review --days 30            # expired/unconfirmed/contested
noonien stats --health --json      # counts + health summary
noonien doctor --json              # does not modify authored shards, checkpoint or config; exits 1 on parse/torn/orphan/tx/idempotency errors
```

With MCP: `memory://health` and
`find_memory { action: "find_nodes", includeExpired: false }` to hide expired
TTL facts. Confirm good unchanged facts with
`edit_memory { action: "set_observations", ..., confirm: true }`; delete wrong
ones with the official delete tools.

## Backup, verify and restore

**Goal**: restorable snapshots with verification.

```ini
# /etc/systemd/system/noonien-backup.service
[Unit]
Description=noonien snapshot backup

[Service]
Type=oneshot
UMask=0077
ExecStart=/usr/local/bin/noonien export --out /var/backups/noonien --keep 14 --verify
```

```ini
# /etc/systemd/system/noonien-backup.timer
[Unit]
Description=Daily noonien snapshot backup

[Timer]
OnCalendar=daily
Persistent=true

[Install]
WantedBy=timers.target
```

```sh
install -d -m 0700 /var/backups/noonien
systemctl daemon-reload
systemctl enable --now noonien-backup.timer
noonien export --out /var/backups/noonien --keep 14 --verify
```

- Snapshots are plaintext JSON even from a store sealed with `keyFile`, and may
  contain facts erased later. Keep backup files mode `0600` in encrypted
  storage, and destroy or rotate snapshots after verified deletion; see
  [Operations](operations.md#backup-export-restore-and-verify) for the full
  export and verification contract.
- Referenced blob hashes are always in `blobHashes`; `--with-blobs` adds the
  base64 payloads and verifies their SHA-256. This duplicates each blob's bytes
  inside the snapshot (base64 expands them by about a third). Without it, one
  warning lists all referenced blobs that are not bundled; with it, each
  missing hash warns separately.
- `noonien verify-backup /var/backups/noonien/graph-....json --json` restores
  into a temporary store and checks the fold digest.
- `noonien restore <file> --dry-run` previews a per-element merge; run without
  `--dry-run` to write into `<node>-restore`. `restore` has no `--format`
  option and accepts JSON snapshots only.
- `noonien import <file>` also accepts a versioned snapshot (writes
  `<node>-import`).
- `--format md` is a human-readable graph and history view for `export` only;
  it is not restorable, and both `restore` and `verify-backup` refuse
  Markdown.

## Verified deletion and retention

**Goal**: erase chosen facts or expire old ones.

```sh
noonien forget entity:Ada observation:Ada:old          # plan only
noonien forget key:Ada:role --apply                    # write purge marker + scrub
noonien forget --status --json                         # peer acknowledgements
```

Purge markers are contentless (salted digests) and scrub authored shards;
`--apply` removes unreferenced blobs where local collection is allowed
(`memory`, `s3`, or a daemon-less `file` store with `gc: true` and no other
node's shard; a daemon-owned directory is collected by the daemon after
`blobs.graceMs`, and a daemon-less `file` store with `gc: false` keeps them
until collection is allowed). Applying
a pending purge marker or enforced retention erases any attachment blobs the
node still holds for the purged operations immediately when no remaining
operation references them, regardless of that gate and grace window. Covered
operations are hidden immediately in every view, and peers acknowledge with
`purge.ack`, retried until complete.

`forget` scrubs the live store and the peers that receive the purge marker. It
cannot erase copies outside the store: synced-folder version history (for
example Dropbox, Syncthing or a git working tree), git history, cloud-provider
trash and backups, or exported snapshots. On a synced folder or git working
tree, older shard bytes can remain in history after the purge; destroy or rotate
old snapshots and backups, and prune provider version history where possible.
Exported snapshots outside the store cannot be certified:
`state/<node>/export.json` markers list retained snapshots, `memory://health`
reports last verification and warns when purge markers coexist with them.
Snapshots are plaintext and can retain facts or blob bytes erased later; protect
and re-verify them as described in
[Backup, verify and restore](#backup-verify-and-restore).

Automatic expiry: set `retention: "enforce"` so maintenance purges facts past
their `expiresAt`; without it expired
facts are flagged only.

## Scopes for projects and teams

**Goal**: isolate a project or team in its own scope with mTLS-granted access.

```sh
# Fresh install on every node that needs the "team" scope (mTLS required;
# node1 is this node, so use each node's own unique id). Run with no services
# active: the first v2 invocation migrates the v1 environment into config.json
# once and validates the layout without creating scope containers.
export NOONIEN_SCOPE=team NOONIEN_DIR=/srv/noonien NOONIEN_NODE_ID=node1
export NOONIEND_SCOPES=default,team
export NOONIEND_TAILSCALE=true   # or NOONIEND_PEERS=... for a static seed
export NOONIEND_TLS_CERT=/etc/noonien/daemon.crt
export NOONIEND_TLS_KEY=/etc/noonien/daemon.key
export NOONIEND_TLS_CA=/etc/noonien/ca.crt
noonien upgrade --check

# Create scopes/team/. On the file backend upgrade takes the exclusive store
# lock; on s3 there is no store lock. Run it with no server, daemon or CLI
# writer active.
noonien upgrade
```

Certificate grant for the scopes this daemon serves (`default` and `team`):

```text
subjectAltName=DNS:node1,IP:100.64.0.10,URI:urn:noonien:scope:default,URI:urn:noonien:scope:team
```

Add each node's own dial address to the SAN; URI grants are the exact set of
scopes the certificate may access, so `default` stays listed alongside `team`.

With `config.json` as the single runtime source (the v1 environment above is
ignored once it exists), start the server and the daemon in separate terminals
or services:

```sh
server-noonien
```

```sh
nooniend
```

The scope lives under `scopes/team/` with its own shards, state, config, blobs
and collection gate; the default scope stays at the root. See [Scopes and
deployment](scopes.md).

## HTTP server with bearer auth, TLS and a read-only token

**Goal**: serve MCP over HTTPS with a full-access admin token and a read-only
client token.

```json
{
  "version": 2,
  "auth": {
    "mode": "bearer",
    "token": "<ADMIN_TOKEN>"
  },
  "http": {
    "host": "0.0.0.0",
    "port": 3001,
    "allowedOrigins": ["https://app.example"],
    "tls": { "cert": "/etc/noonien/http.crt", "key": "/etc/noonien/http.key" }
  }
}
```

```sh
server-noonien --transport streamable-http
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" https://node1.example:3001/metrics
curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  https://node1.example:3001/admin/reload
```

A named-token file (`auth.tokensFile`, mode `0600`) is a JSON array `[...]` or
an object `{"tokens": [...]}` whose entries are
`{ id, tokenHash, subject, scopes, expiresAt? }`. `tokenHash` is the SHA-256
hex (lowercase) of the raw bearer token, for example
`printf '%s' "$TOKEN" | sha256sum`; a read-only client token sets
`"scopes": ["memory:read"]`, while the admin token above keeps full access.

```json
{
  "tokens": [
    {
      "id": "reader",
      "tokenHash": "<sha256 hex of the raw bearer token>",
      "subject": "dashboard",
      "scopes": ["memory:read"],
      "expiresAt": "2026-12-31T00:00:00.000Z"
    }
  ]
}
```

Edit the file and the next request sees the change. These settings live in
`config.json`; the v1 `NOONIEN_AUTH_*` and `NOONIEN_HTTP_*` names are
first-start migration inputs only. See [Authentication](authentication.md) for
token scopes and profiles.

## Watch changes

**Goal**: follow new and changed entities with a resumable cursor and
subscriptions.

First obtain a cursor: call `find_memory { action: "read_changes" }` with no
arguments (or an initial lookback) and save the returned `until`. Subscribe to
`memory://changes?entity=Redis` (legacy `resources/subscribe` or a modern
`subscriptions/listen` stream); on each notification call `read_changes` with
that saved `until` as `since` and a fresh explicit `until`, then save the new
`until` (or read `memory://changes?since=<savedUntil>&until=<now>&entity=Redis`).
Window and cursor semantics are defined under
[`read_changes`](mcp-tools.md#read_changes).

## Quotas

**Goal**: cap scope size, bytes and write rate.

The quotas file lives at `config/quotas.json` under the active scope directory
(`<dir>/config/quotas.json` for `default`, `<dir>/scopes/<name>/config/quotas.json`
for a named scope). The schema is strict: unknown fields and non-numeric values
fail the load. `maxBytes` counts stored shard bytes plus blob bytes, and
`maxOpsPerWindow` counts authored operations from this node's own shards in the
trailing `windowMs` (default `60000` when omitted).

```json
{
  "maxEntities": 10000,
  "maxRelations": 50000,
  "maxObservations": 100000,
  "maxBytes": 52428800,
  "maxOpsPerWindow": 5000,
  "windowMs": 3600000,
  "softWarnings": { "entities": 9000, "bytes": 45000000 }
}
```

Local authored writes that would exceed a limit are refused; peer operations are
always accepted and cleanup is allowed. Check with `noonien quota --json` or
`memory://quota`.

## Attachments

**Goal**: attach, read and remove binary blobs on observations.

```json
{
  "name": "edit_memory",
  "arguments": {
    "action": "attach_blob",
    "entityName": "Ada",
    "content": "role: lead",
    "data": "iVBORw0KGgo=",
    "mime": "image/png",
    "name": "badge.png"
  }
}
```

Detach one observation's link with `edit_memory` action `delete_blob` (give
`hash`, `entityName` and `content`) or every link to a hash by omitting the
observation fields; stored bytes are deleted only when no reference remains.
Read metadata with `memory://knowledge-graph?attachments=1`, bytes with
`memory://blobs/<hash>` or `GET /blobs/<hash>` on the `nooniend` peer listener
(not the MCP Streamable HTTP server), and manage stored blobs with
`noonien blob get|list|gc`. `blob gc` collects unreferenced blobs after
the grace window; on a `file` store it needs `"gc": true` and a daemon-less
directory with no other node's shard.

## Audit and revert

**Goal**: inspect who changed what and undo an entity change or a session.

```sh
noonien audit --session <id> --json
noonien revert --entity Ada --to 2026-01-01T00:00:00.000Z
noonien revert --entity Ada --to 2026-01-01T00:00:00.000Z --apply
noonien revert --session <id> --apply
```

Operations carry actor and session envelopes: CLI invocations get a fresh
session; on `audit`, `--session` filters the trail, and on `revert` it selects
the target session while the inverse operations get a fresh CLI session. Stdio
captures clientInfo as an advisory actor, HTTP records the authenticated
subject, and stateless modern HTTP takes `x-noonien-session` or
`_meta["io.noonien/session"]`. Revert plans an inverse batch under an atomic
precondition; dry-run exits 1 when changes are pending.

## Monitoring

**Goal**: read replication and server metrics, health and status.

Plain HTTP daemon listener (mTLS off):

```sh
curl -s http://127.0.0.1:49778/metrics | grep '^noonien_gossip_'
curl -s 'http://127.0.0.1:49778/sync?scope=default' | jq
```

With mTLS (`daemon.tls.requireClient: true`), use HTTPS and the daemon
certificate flags (`--cacert`, `--cert`, `--key`):

```sh
curl -s --cacert /etc/noonien/ca.crt \
  --cert /etc/noonien/node1.crt --key /etc/noonien/node1.key \
  'https://node1:49778/metrics?scope=default' | grep '^noonien_gossip_'
curl -s --cacert /etc/noonien/ca.crt \
  --cert /etc/noonien/node1.crt --key /etc/noonien/node1.key \
  'https://node1:49778/sync?scope=default' | jq
```

The daemon's peer listener `/sync` returns the detailed replication view; its
`/metrics` includes liveness, membership, stable watermark, collection/frozen
elements and per-peer absence. Both routes resolve a scope (`default` unless
`?scope=<name>`), and that scope must be served by the daemon (`daemon.scopes`)
and granted by the client certificate's URI SANs; plain HTTP serves `default`
only. `nooniend` requires `backend: "file"` and refuses `s3` and `memory`.

`noonien status --json` reads the daemon's separate loopback-only `/sync`
listener (authenticated with the `x-noonien-local-token` from the runtime state
file `daemon.local.stateFile`, under `$XDG_RUNTIME_DIR/noonien/<store-id>/daemon.json`
or `~/.local/state/noonien/<store-id>/daemon.json` by default) and falls back to
store-local facts when the daemon is unavailable; it is not the peer listener.

```sh
noonien status --json
noonien stats --health --json
```

Streamable HTTP `/metrics` on the MCP server carries memory, scope, cost-signal
and tool call series. See [Operations](operations.md) for the metric families
and cost signals.
