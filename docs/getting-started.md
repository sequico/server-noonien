# Getting started

Connect an MCP client to one shared, conflict-free knowledge graph in minutes,
then share it across machines when you need to.

New to 2.0? Read [What's new in 2.0](whats-new-2.0.md) for the highlights, then
[Migration](migration.md) if you are upgrading from 1.x.

## At a glance

1. **Install** `server-noonien` (Node.js >= 24; development/CI baseline Node 26).
2. **Connect a client**: `noonien setup` detects Claude Desktop, Claude Code,
   Cursor, VS Code, Zed, Windsurf or OpenCode; or use the snippets in
   [Client setup](clients.md).
3. **Use the tools**: create entities/relations, add observations, query with
   `read_graph` / `search_nodes` / `open_nodes` or the grouped
   `noonien_find`, and edit with `noonien_edit`.
4. **Share across machines**: run `nooniend` on each machine with one discovery
   source (recommended), or point nodes at a shared folder (`file`) or bucket
   (`s3`).
5. **Operate it**: check `memory://health`, `noonien review` and `noonien doctor`;
   back up with `noonien export --out <dir> --verify` and restore with
   `noonien restore`.

Every binary documents itself: `server-noonien --help`, `noonien help <command>`
(or `noonien <command> --help`) and `nooniend --help`. An MCP agent also gets
`initialize.instructions`, full tool schemas and the self-contained
`memory://guide` resource.

## Prerequisites and installation

- **Node.js**: `engines.node >= 24`; `server-noonien` develops and runs CI on
  Node 26 (`.nvmrc`). The repository sets `engine-strict=true` in `.npmrc`, so
  `npm install` inside a checkout refuses Node older than 24; a global install
  outside this repository enforces it only when the user's npm has
  `engine-strict` enabled, but Node 24+ is always required.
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
client JSON is refused instead of overwritten. The complete one-copy snippets are
in [Client setup](clients.md).

### Manual stdio entry

Every client spawns `server-noonien` over stdio. The generic shape is:

```json
{
  "mcpServers": {
    "noonien": {
      "command": "npx",
      "args": ["-y", "server-noonien"],
      "env": { "NOONIEN_DIR": "~/.noonien", "NOONIEN_NODE_ID": "my-laptop" }
    }
  }
}
```

`dir` defaults to `~/.noonien`; a leading `~` is expanded even inside the
JSON settings file. Give each machine a unique `nodeId` (default: hostname).
Settings live in the versioned v2 JSON file (`version: 2`); see
[Configuration](configuration.md). Precedence is CLI operation flags > JSON
settings > defaults. On the first v2 start an unversioned v1 config file and
recognised v1 setting environment variables (`NOONIEN_*`, `NOONIEND_*`,
`MEMORY_FILE_PATH`) (like the client snippet above) are migrated automatically
into the JSON file with mode
`0600` (an existing v1 config file is backed up as `.v1.bak`; an
environment-only migration has no config backup); afterwards those variables
are ignored and reported by `status`/`doctor`. The environment examples below therefore work as
first-start migration inputs; on an existing v2 install put the same values in
`config.json` (see [`configuration.md`](configuration.md)) or use CLI flags
where the command supports them.

### Streamable HTTP

```sh
server-noonien --profile full --transport streamable-http
# memory MCP server listening on http://127.0.0.1:3001/mcp
```

The HTTP transport serves both protocol eras (`initialize` and 2026-07-28
`server/discover`) plus `/metrics` and `/admin/reload`. It binds loopback by
default; authenticated non-loopback exposure needs bearer auth and TLS (or an
explicit trusted proxy). List extra browser or alternate-host origins in
`http.allowedOrigins` when they are used. See
[Authentication and tool profiles](authentication.md).

## First memory

Connect any MCP client and call the drop-in tools. The server returns JSON text
and `structuredContent`; grouped extension tools require an `action` field and
echo it back.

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

```json
{
  "name": "create_relations",
  "arguments": { "relations": [{ "from": "Ada", "to": "London", "relationType": "lives in" }] }
}
```

```json
{
  "name": "noonien_edit",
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

Read and search:

- `read_graph` — whole graph, or page with `limit`/`offset`, filter with
  `entityTypes`, truncate observations with `observationLimit`.
- `search_nodes` — literal case-insensitive substring match over names, types
  and observations.
- `open_nodes` — known names; includes every relation touching them.
- `noonien_find` action `find_nodes` — BM25-ranked natural-language search with
  matched-observation results, `observationLimit`/`snippets`, bounded fuzzy
  fallback, structured filters (`entityType`, `key`, `value`, `relatedTo`,
  `relationType`, `updatedSince`), `sort` recent, proximity `depth`,
  `includeExpired` and historical/as-of views; each entity carries `updatedAt`
  and `changedBy`.
- `noonien_find` action `expand_nodes` — graph neighbourhood around names,
  optionally limited by `relationTypes`.
- `noonien_find` action `read_history` — operations for entities, or by
  `content`/`key`, optionally restricted by `since`/`until`.
- `memory://health`, `memory://diff`, `memory://quota` — inspect the live
  state, compare cuts and review limits in force.

The full reference with every option, result shape and example is
[MCP tools and resources](mcp-tools.md).

## Sharing one memory across machines

The MCP server always reads and writes its own shard (`<node>.jsonl`) through
the configured store backend (local directory by default, `s3` bucket or
in-process `memory`) and folds every shard it can see. The transport only
decides how shards reach other machines.

### Peer to peer with `nooniend`

Recommended when machines have no shared folder. Each machine runs one daemon
with the same store `dir` and unique `nodeId` as its server, plus one discovery
source (shown below as first-start migration environment variables; in
`config.json` these are `daemon.tailscale`, `daemon.peers`, etc.):

```sh
# On every machine, with Tailscale installed (node1 is this machine; give each
# machine its own unique id, e.g. node1, node2, node3):
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 NOONIEND_TAILSCALE=true nooniend

# Or seed one reachable peer; membership then propagates (same unique id per machine):
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 \
NOONIEND_PEERS=10.0.0.2:49778 nooniend
```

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
curl -s http://127.0.0.1:49778/health     # {"status":"ok"}
curl -s http://127.0.0.1:49778/status
curl -s http://127.0.0.1:49778/peers
```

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

If a shared area already exists, point every node at it:

```sh
# Shared directory (Syncthing, Dropbox, a mount, ...):
NOONIEN_BACKEND=file NOONIEN_DIR=/srv/noonien-shared NOONIEN_NODE_ID=node1 server-noonien

# S3-compatible bucket (AWS S3, Cloudflare R2, MinIO, ...):
NOONIEN_BACKEND=s3 NOONIEN_S3_BUCKET=my-bucket NOONIEN_S3_PREFIX=noonien/ \
NOONIEN_NODE_ID=node1 server-noonien
```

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
  `memory.jsonl`. On a first start with an empty scope (or only this node's own
  one-off shards), the server imports the file into `<node>-import` once, records
  the file hash in `state/<node>/import.json` and never modifies the source. A
  restart with the unchanged file is a no-op.
- **Manual import**: `noonien import ./memory.jsonl` imports the same format
  online; `noonien restore snapshot.json` restores a versioned snapshot.
- **Upgrade from 1.x**: update the package first
  (`npm install -g server-noonien@latest`), stop the MCP server and `nooniend`,
  and keep the v1 deployment's setting environment variables (at least
  `NOONIEN_DIR` and `NOONIEN_NODE_ID`) exported for the first v2 invocation; run
  `noonien upgrade --check` and `noonien upgrade` (which takes the exclusive
  store lock), then start the MCP server and `nooniend` again; no shard move is
  needed. Surviving deprecated flat extension names still work but new clients
  should call the grouped tools; see [Migration](migration.md) for the ordered
  procedure and the removed 1.x additions.

## Everyday checks

```sh
noonien status                 # node, scope, cost signals, mesh health
noonien stats --health --json  # counts + health summary
noonien review --days 30       # expired/unconfirmed/contested facts
noonien doctor --json          # read-only store verification
noonien export --out /var/backups/noonien --keep 14 --verify
```

## Next steps

- [MCP tools and resources](mcp-tools.md) — complete tool/action reference and examples.
- [CLI reference](cli.md) — every command and option.
- [Recipes](recipes.md) — copy-paste recipes for common tasks.
- [Concepts](concepts.md) — model, conflict resolution, search, scopes and deletion.
- [Operations](operations.md) — production runbook.
