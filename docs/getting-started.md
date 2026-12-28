# Getting started

This guide connects an MCP client to one shared, conflict-free knowledge graph,
then covers sharing it across machines.

New to `server-noonien` v2? Read [What's new in v2](whatsnew_v2.md) for the overview, then
[Migration](migration.md) if you are upgrading from 1.x.

## At a glance

1. **Install** `server-noonien` (Node.js >= 24).
2. **Connect a client**: `noonien setup` detects Claude Desktop, Claude Code,
   Cursor, VS Code, Zed, Windsurf or OpenCode; or use the snippets in
   [Client setup](clients.md).
3. **Use the tools**: create entities/relations, add observations, query with
   `read_graph` / `search_nodes` / `open_nodes` or the grouped
   `find_memory`, and edit with `edit_memory`.
4. **Share across machines**: run `nooniend` on each machine with one discovery
   source (recommended), or point nodes at a shared folder (`file`) or bucket
   (`s3`). `nooniend` requires the `file` backend.
5. **Operate it**: check `memory://health`, `noonien review` and `noonien doctor`;
   back up with `noonien export --out <dir> --verify` and restore with
   `noonien restore`.

Every binary documents itself: `server-noonien --help`, `noonien help <command>`
(or `noonien <command> --help`) and `nooniend --help`. An MCP agent also gets
`initialize.instructions`, full tool schemas and the self-contained
`memory://guide` resource.

## Prerequisites and installation

- **Node.js**: Node.js 24 or later is required (`engines.node >= 24`).
- **Tools and shell**: the verification steps use `curl`; `jq` is optional for
  formatting JSON. The shell examples and the systemd unit target Linux/POSIX
  shells; on macOS or Windows use the per-platform client configuration paths in
  [Client setup](clients.md) and run `nooniend` directly or through the platform's
  own service manager (the `systemd --user` steps apply to Linux only).
- **Package**: one npm package ships three commands:

```sh
npm install -g server-noonien
server-noonien --version
```

Without a global install, run the MCP server with `npx -y server-noonien`, the
CLI with `npx -y -p server-noonien noonien help`, and the daemon with
`npx -y -p server-noonien nooniend --help`.

The `s3` backend's `@aws-sdk/client-s3` is optional and loaded only when
`backend: "s3"` selects it. `npm install -g server-noonien --omit=optional` skips it.

## Connect an MCP client

### Automatic setup

```sh
noonien setup --dry-run          # preview the entry and diff without editing the client config
noonien setup                    # add the "noonien" entry (keeps a .bak)
noonien setup --client cursor   # choose a client explicitly
noonien setup --print            # print the JSON snippet only
```

Supported ids: `claude-desktop`, `claude-code`, `cursor`, `vscode`, `zed`,
`windsurf`, `opencode`. An existing entry is kept unless `--force`; a malformed
client JSON is refused instead of overwritten. Client snippets, with per-platform
configuration paths, are in [Client setup](clients.md); use `noonien setup --print`
to print the snippet for a detected client (or the generic one when none is
detected).

Every client spawns `server-noonien` over stdio. `dir` defaults to `~/.noonien`;
a leading `~` is expanded even inside the JSON settings file. Give each machine
a unique `nodeId` (default: hostname). Settings live in the single versioned v2
JSON file (`version: 2`, `$NOONIEN_CONFIG_FILE`, otherwise
`$XDG_CONFIG_HOME/noonien/config.json`, falling back to
`~/.config/noonien/config.json`); see [Configuration](configuration.md).
Precedence is CLI operation flags > JSON settings > defaults.

The `NOONIEN_DIR=~/.noonien` environment block that `noonien setup` writes into
a stdio snippet is a first-start migration input only. On the first v2 start,
recognised v1 setting environment variables (`NOONIEN_*`, `NOONIEND_*`,
`MEMORY_FILE_PATH`) and an unversioned v1 config file migrate automatically
into `config.json` with mode `0600`; an existing v1 config file is backed up as
`<path>.v1.bak` (for example `config.json.v1.bak`), while an environment-only
migration has no config backup. After that, those variables are ignored and
reported by `status`/`doctor`; edit `config.json` instead. See
[Configuration](configuration.md#environment-variables-and-v1-migration).

### Verify the connection

After `noonien setup` or a manual configuration edit, restart or reload the MCP
client so it respawns the server, then confirm:

1. The `noonien` server appears connected and the tool list shows the 15 listed
   tools: `create_entities`, `create_relations`, `add_observations`,
   `delete_entities`, `delete_observations`, `delete_relations`, `read_graph`,
   `search_nodes`, `open_nodes`, `find_memory`, `edit_memory`, `decide_memory`,
   `import_graph`, `export_graph` and `validate_memory`. Deprecated aliases
   remain callable but are not listed.
2. Reading the resource `memory://guide` returns the markdown field guide.
3. Calling `read_graph` with `{}` returns `{"entities":[],"relations":[]}` on a
   new memory, or the seeded graph after an import or migration. The result
   carries this object in `content` and `structuredContent`; envelope differences
   across tools are described in [MCP tools and resources](mcp-tools.md#at-a-glance).

### Streamable HTTP

```sh
server-noonien --transport streamable-http
# memory MCP server listening on http://127.0.0.1:3001/mcp
```

The tool profile defaults to `full`; pass `--profile read-only` (or set
`profile` in `config.json`) to restrict the exposed tools. The HTTP transport
serves both protocol eras (`initialize` and 2026-07-28 `server/discover`) plus
`/metrics` and `/admin/reload`. It binds loopback by default; authenticated
non-loopback exposure needs bearer auth and TLS (or an explicit trusted proxy).
List extra browser or alternate-host origins in `http.allowedOrigins` when they
are used. See [Authentication and tool profiles](authentication.md).

## First memory

Connect any MCP client and call the drop-in tools. Each JSON block below is a
**tool call** expressed as the tool `name` and its `arguments` — the fields a
client sends in an MCP `tools/call` request, not a full JSON-RPC envelope (over
HTTP, wrap it in
`{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"...","arguments":{...}}}`).
The server returns JSON text in `content` and structured data in
`structuredContent`; the two envelopes differ for some tools (for example
`create_entities`, `create_relations`, delete tools and grouped calls). Grouped
extension tools require an `action` field and echo it back. See the result
envelope rules in [MCP tools and resources](mcp-tools.md#at-a-glance).

```json
{
  "name": "create_entities",
  "arguments": {
    "entities": [
      { "name": "Ada", "entityType": "person", "observations": [] },
      { "name": "London", "entityType": "city", "observations": [] }
    ]
  }
}
```

Expected response:

```json
{
  "entities": [
    { "name": "Ada", "entityType": "person", "observations": [] },
    { "name": "London", "entityType": "city", "observations": [] }
  ]
}
```

```json
{
  "name": "create_relations",
  "arguments": { "relations": [{ "from": "Ada", "to": "London", "relationType": "lives in" }] }
}
```

Expected response:

```json
{
  "relations": [{ "from": "Ada", "to": "London", "relationType": "lives in" }]
}
```

```json
{
  "name": "edit_memory",
  "arguments": {
    "action": "set_observations",
    "entries": [
      {
        "entityName": "Ada",
        "key": "role",
        "value": "analyst",
        "source": "team notes"
      }
    ]
  }
}
```

Expected response:

```json
{
  "action": "set_observations",
  "results": [
    {
      "entityName": "Ada",
      "key": "role",
      "content": "role: analyst",
      "action": "added"
    }
  ]
}
```

Read and search:

- `read_graph` — whole graph, or page with `limit`/`offset`, filter with
  `entityTypes`, truncate observations with `observationLimit`.
- `search_nodes` — literal case-insensitive substring match over names, types
  and observations.
- `open_nodes` — known names; includes every relation touching them.
- `find_memory` action `find_nodes` — BM25-ranked natural-language search with
  matched-observation results, `observationLimit`/`snippets`, bounded fuzzy
  fallback, structured filters (`entityType`, `key`, `value`, `relatedTo`,
  `relationType`, `updatedSince`), `sort` recent, proximity `depth`,
  `includeExpired` and historical/as-of views; each entity carries `updatedAt`
  and `changedBy`.
- `find_memory` action `expand_nodes` — graph neighbourhood around names,
  optionally limited by `relationTypes`.
- `find_memory` action `read_history` — operations for entities, or by
  `content`/`key`, optionally restricted by `since`/`until`.
- `find_memory` action `read_conflicts` and `decide_memory` — inspect and settle
  contested elements.
- `export_graph`, `import_graph` and `validate_memory` — bulk snapshot export,
  atomic import and structural/vocabulary validation.
- `memory://guide` — self-contained markdown field guide.
- `memory://knowledge-graph` — folded graph; `asOf=<ISO>`, `meta=1`,
  `attachments=1`.
- `memory://changes` — changes in the last five minutes, or a window with
  `since`, `until`, `entity`, `entityType`, `relation`, `node`, `limit`,
  `offset`.
- `memory://diff?from=<ISO>&to=<ISO>` — entities added, removed or changed and
  relations added or removed between two cuts; `from` is required and `to`
  defaults to now, for example
  `memory://diff?from=2026-12-01T00:00:00.000Z&to=2026-12-26T00:00:00.000Z`.
- `memory://health`, `memory://quota`,
  `memory://entity/{name}/versions`, `memory://alias/{name}` and
  `memory://blobs/{hash}` — health, limits, history, aliases and attachments.

The full reference with every option, result shape and example — including the
complete [resources table](mcp-tools.md#resources) — is
[MCP tools and resources](mcp-tools.md).

## Sharing one memory across machines

The MCP server always reads and writes its own shard (`<node>.jsonl`) through
the configured store backend (local directory by default, `s3` bucket or
in-process `memory`) and folds every shard it can see. The transport only
decides how shards reach other machines. `nooniend` replicates a shard
directory, so it requires `backend: "file"` (the default) and refuses to start
with `backend: "s3"` or `backend: "memory"`.

### Peer to peer with `nooniend`

Recommended when machines have no shared folder. Each machine runs one daemon
with the same store `dir` and unique `nodeId` as its server, plus one discovery
source. Put these settings in the versioned settings file that both the MCP
server and `nooniend` read (`~/.config/noonien/config.json`, or the file named
by `$NOONIEN_CONFIG_FILE`):

```json
{
  "version": 2,
  "nodeId": "node1",
  "dir": "~/.noonien",
  "backend": "file",
  "daemon": { "tailscale": true }
}
```

Give every other machine its own unique `nodeId` (for example `node2`). With
Tailscale installed, `daemon.tailscale: true` discovers seed candidates from
`tailscale status`. Alternatively seed one reachable peer (membership then
propagates) with `"daemon": { "peers": ["node2@10.0.0.2:49778"] }`, or use
`"daemon": { "dnsSrv": "example.internal" }`; configure one discovery source
per deployment.

A v1 environment-only deployment can supply those settings once on its first
v2 start instead — for example
`NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 NOONIEND_TAILSCALE=true nooniend`.
That form is a first-start migration input only; after `config.json` exists,
changes to `NOONIEN_*`/`NOONIEND_*` variables are ignored. See
[Configuration](configuration.md) and
[v1 environment migration](configuration-env.md).

#### Systemd user unit

Create a user unit whose `ExecStart` is the absolute path printed by
`command -v nooniend`; discovery, storage and TLS settings come from
`config.json`. Set `Environment=NOONIEN_CONFIG_FILE=/path/to/config.json` under
`[Service]` only to point the daemon at a different settings file.

```sh
NOONIEND_BIN="$(command -v nooniend)"
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/nooniend.service <<EOF
[Unit]
Description=nooniend — peer-to-peer shard replication
After=network-online.target
Wants=network-online.target

[Service]
ExecStart=${NOONIEND_BIN}
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF

loginctl enable-linger "$USER"   # keep the user service running while logged out
systemctl --user daemon-reload
systemctl --user enable --now nooniend
systemctl --user status nooniend --no-pager
journalctl --user -u nooniend -n 50 --no-pager
```

```sh
curl -s http://127.0.0.1:49778/health     # {"status":"ok"}
curl -s http://127.0.0.1:49778/status
curl -s http://127.0.0.1:49778/peers
```

On both nodes, `/peers` lists the local node and the peer with health `alive`
(the address, numeric `version` and optional capabilities/scopes are the
node's own). For example, on `node1`:

```json
{
  "peers": [
    {
      "node": "node1",
      "address": "100.64.0.10:49778",
      "version": 1767000000000,
      "health": "alive"
    },
    {
      "node": "node2",
      "address": "100.64.0.11:49778",
      "version": 1767000001000,
      "health": "alive"
    }
  ]
}
```

On `node2` the same two entries appear with both nodes `alive`:

```json
{
  "peers": [
    {
      "node": "node1",
      "address": "100.64.0.10:49778",
      "version": 1767000000000,
      "health": "alive"
    },
    {
      "node": "node2",
      "address": "100.64.0.11:49778",
      "version": 1767000001000,
      "health": "alive"
    }
  ]
}
```

Check end to end by writing on one node and reading on the other. On `node1`,
call `create_entities` through its MCP server:

```json
{
  "name": "create_entities",
  "arguments": {
    "entities": [{ "name": "MeshCheck", "entityType": "note", "observations": ["from node1"] }]
  }
}
```

After the daemons reconcile (`daemon.push` plus the periodic anti-entropy
round), call `open_nodes` on `node2`'s MCP server:

```json
{ "name": "open_nodes", "arguments": { "names": ["MeshCheck"] } }
```

Expected response on `node2`:

```json
{
  "entities": [{ "name": "MeshCheck", "entityType": "note", "observations": ["from node1"] }],
  "relations": []
}
```

The reverse direction works the same way; `noonien status --json` shows mesh
health on each node.

- Discovery sources: `daemon.tailscale: true`, `daemon.dnsSrv: <domain>`
  (`_nooniend._tcp` records) or `daemon.peers: node@host:port,host:port`. A bare
  candidate joins only after answering `/info` with its own node id; a
  `node@host:port` static seed names its node id explicitly and enters
  membership directly.
- Use the same port on every node (`49778` by default; `daemon.listen` and
  `daemon.advertise` when needed).
- The daemon never authors graph operations: it pushes only its own shards (the
  base shard and its one-off `-import`, `-restore` and `-daemon` variants), pulls
  peers' shards, recovers its own shards if lost, and collects tombstones under
  the safety gate.
- For a private network, enable mTLS on the daemon (`daemon.tls.cert`,
  `daemon.tls.key`, `daemon.tls.ca`; client certificates required by
  default). The certificate CN must be the node id. See [Scopes and
deployment](scopes.md) and [Wire protocol](protocol.md).

### Shared folder or bucket

If a shared area already exists, point every node at it in `config.json`. Use a
unique `nodeId` on each machine. For a shared directory (Syncthing, Dropbox, a
mount, ...):

```json
{
  "version": 2,
  "nodeId": "node1",
  "backend": "file",
  "dir": "/srv/noonien-shared"
}
```

For an S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, ...):

```json
{
  "version": 2,
  "nodeId": "node1",
  "backend": "s3",
  "s3": { "bucket": "my-bucket", "prefix": "noonien/", "region": "eu-south-1" }
}
```

On a first v2 start only, the equivalent v1 environment one-liners work as
migration inputs (`NOONIEN_BACKEND=file NOONIEN_DIR=/srv/noonien-shared
NOONIEN_NODE_ID=node1 server-noonien`, or `NOONIEN_BACKEND=s3
NOONIEN_S3_BUCKET=my-bucket NOONIEN_S3_PREFIX=noonien/ NOONIEN_NODE_ID=node1
server-noonien`); after `config.json` exists they are ignored, so edit the JSON
file instead. These shared-area backends are for the MCP server only:
`nooniend` requires `backend: "file"` and refuses `"s3"` or `"memory"`. See
[Configuration](configuration.md) and [v1 environment migration](configuration-env.md).

The `s3` backend uses conditional writes (the bucket must honour `If-Match` /
`If-None-Match`); `file` works with any syncer. A shared area has no safe
automatic deletion without `gc: true` (single-writer promise), because it
cannot know whether an absent peer holds unsynced writes. See
[Concepts](concepts.md#deletion-and-collection) and [Recipes](recipes.md).

### Scopes

The `scope` setting selects an isolated partition (`default` keeps the legacy root
layout; other scopes live under `scopes/<name>/`). The daemon serves
`daemon.scopes`; non-default scopes require mTLS certificate URI SAN grants (an
exact scope allowlist) and refuse startup without daemon mTLS. Use scopes to
isolate projects or teams without running separate meshes.
See [Scopes and deployment](scopes.md).

## Migrating from the official memory server or 1.x

- **Automatic adoption**: set `memoryFilePath` in the v2 settings file (or
  `MEMORY_FILE_PATH` as a first-start migration input) to the official
  `memory.jsonl`. On a first start with an empty scope — tolerating only this
  node's own one-off `-import`, `-restore` and `-daemon` shards — the server
  imports the file into `<node>-import` once, records the file hash in
  `state/<node>/import.json` and never modifies the source. Any user-authored
  shard, including this node's own base `<node>.jsonl` or another node's shard,
  blocks auto-import; use `noonien import ./memory.jsonl` manually in that case.
  A restart with the unchanged file is a no-op.
- **Manual import**: `noonien import ./memory.jsonl` imports the same format
  online; `noonien restore snapshot.json` restores a versioned snapshot.
- **Upgrade from 1.x**: update the package first
  (`npm install -g server-noonien@latest`), stop the MCP server and `nooniend`,
  and keep the v1 deployment's setting environment variables (at least
  `NOONIEN_DIR` and `NOONIEN_NODE_ID`) exported for the first v2 invocation; run
  `noonien upgrade --check` and `noonien upgrade`, then start the MCP server and
  `nooniend` again; no shard move is needed. On the `file` backend `noonien
  upgrade` takes the exclusive store lock and refuses while a server or daemon
  holds it; on the `s3` and `memory` backends there is no lock, so stop all
  writers manually before running it. Surviving deprecated flat extension names
  still work, but new clients should call the listed extension tools; see
  [Migration](migration.md) for the ordered procedure.

## Everyday checks

```sh
mkdir -p ~/noonien-backups && chmod 700 ~/noonien-backups
noonien status                 # node, scope, cost signals, mesh health
noonien stats --health --json  # counts + health summary
noonien review --days 30       # expired/unconfirmed/contested facts
noonien doctor --json          # store verification
noonien export --out ~/noonien-backups --keep 14 --verify
```

Use a directory writable by your user and restricted to it: snapshots contain
the full memory contents. `--verify` checks the JSON snapshot (and bundled
blobs) and cannot be combined with `--format md`; Markdown is a human-readable
view and is refused by verification and restore.

## Next steps

- [MCP tools and resources](mcp-tools.md) — complete tool/action reference and examples.
- [Client setup](clients.md) — every client snippet, per-platform config paths and verification.
- [CLI reference](cli.md) — every command and option.
- [Recipes](recipes.md) — copy-paste recipes for common tasks.
- [Concepts](concepts.md) — model, conflict resolution, search, scopes and deletion.
- [Operations](operations.md) — production runbook.
