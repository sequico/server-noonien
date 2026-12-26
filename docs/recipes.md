# Recipes

Copy-paste examples for the tasks users and agents perform most often. Each
recipe starts with the goal and the commands or tool calls; the reference for
every option is in [MCP tools and resources](mcp-tools.md) and
[CLI reference](cli.md).

Environment-variable examples below use v1 setting names as migration inputs:
on the first v2 start they are written to `config.json` and ignored afterwards,
so on an existing v2 install set the matching JSON fields (`dir`, `nodeId`,
`scope`, `auth.*`, `http.*`, `daemon.*`; see
[Configuration](configuration.md)) or pass CLI flags where supported.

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
`NOONIEN_DIR=~/.noonien`. By default the file backend keeps everything in
`~/.noonien` and the node id is the hostname.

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

**Goal**: an agent maintains facts without reading external docs.

1. Read the in-band guide once: `memory://guide`.
2. Search with ranked retrieval:
   `noonien_find { action: "find_nodes", query: "redis port", includeExpired: false }`.
3. Open exact entities: `open_nodes { names: ["Redis"] }`.
4. Keep a fact current without knowing its old text:
   `noonien_edit { action: "set_observations", entries: [{ entityName: "Redis", key: "port", value: "6380", source: "ops runbook" }] }`.
5. Confirm an unchanged fact without rewriting it:
   `noonien_edit { action: "set_observations", entries: [{ entityName: "Redis", key: "port", value: "6380", confirm: true }] }`.
6. Cite provenance: `noonien_find { action: "read_history", entityNames: ["Redis"] }`
   shows node, time, actor and session; `memory://knowledge-graph?meta=1`
   shows metadata and versions.
7. Watch for changes: subscribe to `memory://changes?entity=Redis` and on a
   notification call `read_changes` with the previous `until` as `since` and an
   explicit fresh `until` (or read `memory://changes?since=<previousUntil>&until=<now>`).

## Sharing across machines: peer to peer on a tailnet

**Goal**: one memory on several hosts with no shared folder.

On each host, choose a unique node id and run one daemon with the same store
directory as its MCP server:

```sh
# node1 (one machine)
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 \
NOONIEND_TAILSCALE=true nooniend
```

`NOONIEND_TAILSCALE=true` derives candidate addresses from `tailscale status`;
a bare candidate joins only after answering `/info` with its own node id (a
`node@host:port` static seed names its id explicitly and enters membership
directly). With no Tailscale, give one seed
(`NOONIEND_PEERS=node1.tailnet.example:49778`) on one node; membership
propagates. Verify on any node:

```sh
curl -s http://127.0.0.1:49778/status
curl -s http://127.0.0.1:49778/peers | jq
noonien status --json
```

Under systemd as a user unit:

```ini
# ~/.config/systemd/user/nooniend.service
[Unit]
Description=nooniend — peer-to-peer shard replication
After=network-online.target

[Service]
ExecStart=%h/.local/bin/nooniend
Restart=always
RestartSec=5

[Install]
WantedBy=default.target
```

The unit reads the default v2 settings file (`$XDG_CONFIG_HOME/noonien/config.json`, falling back
to `~/.config/noonien/config.json`); set `Environment=NOONIEN_CONFIG_FILE=/path/to/config.json`
under `[Service]` to point it at another file.

```sh
systemctl --user daemon-reload
systemctl --user enable --now nooniend
journalctl --user -u nooniend -f
```

### Enabling mTLS on the mesh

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
`node2.crt`/`node2.key`). On a fresh install, before any first v2 start, supply the
first-start migration inputs before starting the daemon:

```sh
export NOONIEN_NODE_ID=node1
export NOONIEND_TAILSCALE=true   # or NOONIEND_PEERS=... for a static seed
export NOONIEND_TLS_CERT=/etc/noonien/node1.crt
export NOONIEND_TLS_KEY=/etc/noonien/node1.key
export NOONIEND_TLS_CA=/etc/noonien/ca.crt
# export NOONIEND_TLS_REQUIRE_CLIENT=true   # default
nooniend
```

On an existing v2 install stop `nooniend`, set the matching `daemon.tls` fields in `config.json`
(merge this section into the existing file, keeping `version: 2`), and restart it:

```json
{
  "daemon": {
    "tls": {
      "cert": "/etc/noonien/node1.crt",
      "key": "/etc/noonien/node1.key",
      "ca": "/etc/noonien/ca.crt",
      "requireClient": true
    }
  }
}
```

The daemon serves HTTPS and verifies peer certificates against the CA; the
client always verifies the peer certificate too. `daemon.tls.minVersion` and
`daemon.tls.ciphers` tighten TLS policy. `daemon.revoked` and
`daemon.departed` require mTLS identities to take effect.

## Shared folder with the `file` backend

**Goal**: use an existing synced folder.

On every node point at the same directory and give a unique node id:

```sh
NOONIEN_BACKEND=file NOONIEN_DIR=/srv/noonien-shared NOONIEN_NODE_ID=node1 server-noonien
```

Use Syncthing, Dropbox, a git working tree or a shared mount. Shards are
append-only `<node>.jsonl` files; a syncer conflict copy is just another shard
to fold. On a shared area, physical deletion is off by default: `noonien
compact` prunes shadowed operations only. If this node is the directory's only
writer, declare it with `"gc": true` in the settings file; if another node's shard contradicts
the declaration it refuses to collect and reports why.

## S3-compatible bucket

**Goal**: a shared area in object storage, no daemon.

```sh
NOONIEN_BACKEND=s3 \
NOONIEN_S3_BUCKET=my-bucket \
NOONIEN_S3_PREFIX=noonien/ \
NOONIEN_S3_REGION=eu-south-1 \
NOONIEN_S3_ENDPOINT=https://s3.example \
NOONIEN_NODE_ID=node1 server-noonien
```

Credentials come from the standard AWS chain (`AWS_ACCESS_KEY_ID`,
`AWS_SECRET_ACCESS_KEY`, profiles, instance roles). The store must honour
conditional writes (`If-Match`/`If-None-Match`), as AWS S3, Cloudflare R2 and
MinIO do. Each mutation rewrites the whole shard object (O(shard size)); keep
shards compacted and page reads.

## Migrating from the official memory server

**Goal**: bring an existing `memory.jsonl` into the shared graph.

Automatic adoption: set `memoryFilePath` in the v2 settings file to
`/path/to/memory.jsonl` (or set the legacy `MEMORY_FILE_PATH` before the first
start, as a migration input) and start the MCP server in an empty scope. The
server imports the file into `<node>-import` once, records its hash in
`state/<node>/import.json`, never modifies the source and does not re-import an
unchanged file. A scope with another node's shard is never auto-imported.

Manual:

```sh
noonien import ./memory.jsonl
noonien stats --json
noonien doctor
```

The import writes `<node>-import` (online and idempotent), skips malformed lines
with a stderr report, skips relations with a missing endpoint, and prunes the
import shard. Conflicts left by import are visible in `read_conflicts` and are
cleared by a later `noonien compact` which prunes every `*-import` shard.

## Merging entities

**Goal**: combine two names that refer to the same thing.

1. `open_nodes { names: ["nooniend", "noonien daemon"] }` — inspect both.
2. Preview:
   `noonien_edit { action: "merge_entities", merges: [{ from: "noonien daemon", into: "nooniend" }], dryRun: true }`.
3. Apply without `dryRun`. Observations union, relations repoint, metadata copies,
   the source is tombstoned and its old name resolves through an alias.
4. `memory://alias/noonien%20daemon` shows the canonical target.

## Settling a conflict

**Goal**: decide what stands when two authors wrote the same element.

1. `noonien_find { action: "read_conflicts" }` — lists element, authors, values
   and timestamps.
2. Decide:
   `noonien_decide { action: "resolve_conflict", elements: [{ entityName: "Ada", content: "role: lead", keep: true }] }`
   (a newer `conflict.settle` marker removes it from `read_conflicts`; a later
   competing operation reopens it).

## Reviewing stale facts

```sh
noonien review --days 30            # expired/unconfirmed/contested
noonien stats --health --json      # counts + health summary
noonien doctor --json              # read-only; exits 1 on parse/torn/orphan/tx/idempotency errors
```

With MCP: `memory://health` and
`noonien_find { action: "find_nodes", includeExpired: false }` to hide expired
TTL facts. Confirm good unchanged facts with
`noonien_edit { action: "set_observations", ..., confirm: true }`; delete wrong
ones with the official delete tools.

## Backup, verify and restore

**Goal**: restorable snapshots with verification.

```sh
# snapshot timer example: /etc/systemd/system/noonien-backup.service
# ExecStart=/usr/local/bin/noonien export --out /var/backups/noonien --keep 14 --verify
noonien export --out /var/backups/noonien --keep 14 --verify
```

- Referenced blob hashes are always in `blobHashes`; `--with-blobs` adds the
  base64 payloads and verifies their SHA-256. Without it, one warning lists all
  referenced blobs that are not bundled; with it, each missing hash warns
  separately.
- `noonien verify-backup /var/backups/noonien/graph-....json --json` restores
  into a temporary store and checks the fold digest.
- `noonien restore <file> --dry-run` previews a per-element merge; run without
  `--dry-run` to write into `<node>-restore`.
- `noonien import <file>` also accepts a versioned snapshot (writes
  `<node>-import`).
- `--format md` is a human-readable graph/history view and is refused by
  `restore` and `verify-backup`.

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
`purge.ack`, retried until complete. Exported snapshots outside the store cannot
be certified: `state/<node>/export.json` markers list retained snapshots,
`memory://health` reports last verification and warns when purge markers coexist
with them.

Automatic expiry: set `retention: "enforce"` so maintenance purges facts past
their `expiresAt`; without it expired
facts are flagged only.

## Scopes for projects and teams

```sh
# On every node that needs the "team" scope (mTLS required; node1 is this
# node — use each node's own unique id). On a fresh install, before any first v2
# start, the first v2 invocation migrates these settings into config.json:
export NOONIEN_SCOPE=team NOONIEN_DIR=/srv/noonien NOONIEN_NODE_ID=node1
export NOONIEND_SCOPES=default,team
export NOONIEND_TAILSCALE=true   # or NOONIEND_PEERS=... for a static seed
export NOONIEND_TLS_CERT=/etc/noonien/daemon.crt
export NOONIEND_TLS_KEY=/etc/noonien/daemon.key
export NOONIEND_TLS_CA=/etc/noonien/ca.crt
noonien upgrade --check
noonien upgrade           # exclusive lock: stop running services before this step
```

Certificate grant for the scopes this daemon serves (`default` and `team`):

```text
subjectAltName=DNS:node1,IP:100.64.0.10,URI:urn:noonien:scope:default,URI:urn:noonien:scope:team
```

Add each node's own dial address to the SAN; URI grants are the exact set of
scopes the certificate may access, so `default` stays listed alongside `team`.

```sh
# config.json is the single runtime source; start both services.
server-noonien
nooniend
```

The scope lives under `scopes/team/` with its own shards, state, config, blobs
and collection gate; the default scope stays at the root. See [Scopes and
deployment](scopes.md).

## HTTP server with bearer auth, TLS and a read-only token

```sh
NOONIEN_AUTH=bearer NOONIEN_AUTH_TOKEN="$ADMIN_TOKEN" \
NOONIEN_HTTP_HOST=0.0.0.0 NOONIEN_HTTP_PORT=3001 \
NOONIEN_HTTP_TLS_CERT=/etc/noonien/http.crt \
NOONIEN_HTTP_TLS_KEY=/etc/noonien/http.key \
NOONIEN_HTTP_ALLOWED_ORIGINS=https://app.example \
server-noonien --transport streamable-http
```

```sh
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" https://node1.example:3001/metrics
curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  https://node1.example:3001/admin/reload
```

A named-token file (`auth.tokensFile`, mode `0600`) stores entries
`{ id, tokenHash, subject, scopes, expiresAt? }` where `tokenHash` is the
SHA-256 hex of the raw token; a read-only client token sets
`"scopes": ["memory:read"]`, while the admin token above keeps full access.
Edit the file and the next request sees the change. See
[Authentication](authentication.md) for token scopes and profiles.

## Watch changes

Subscribe to `memory://changes?entity=Redis` (legacy `resources/subscribe` or a
modern `subscriptions/listen` stream); on notification call `read_changes` with
the previous `until` as `since` and a fresh explicit `until` (or read
`memory://changes?since=<previousUntil>&until=<now>`).

## Quotas

`config/quotas.json`:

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

```json
{
  "name": "noonien_edit",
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

Read metadata with `memory://knowledge-graph?attachments=1`, bytes with
`memory://blobs/<hash>` or `GET /blobs/<hash>` on the daemon, and manage stored
blobs with `noonien blob get|list|gc`. `blob gc` collects unreferenced blobs after
the grace window; on a `file` store it needs `"gc": true` and a daemon-less
directory with no other node's shard.

## Audit and revert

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

```sh
curl -s http://127.0.0.1:49778/metrics | grep '^noonien_gossip_'
curl -s http://127.0.0.1:49778/sync | jq
noonien status --json
noonien stats --health --json
```

The daemon's `/metrics` includes liveness, membership, stable watermark,
collection/frozen elements and per-peer absence. `/sync` on the peer listener
returns the detailed replication view; `noonien status` reads the loopback-only
`/sync` listener (token in the `daemon.local.stateFile` runtime file). Streamable HTTP
`/metrics` carries memory, scope, cost-signal and tool call series. See
[Operations](operations.md) for the metric families and cost signals.
