# Migrating from 1.x to v2

For the v2 highlights first, read [What's new in v2](whatsnew_v2.md), then follow this
migration guide.

## At a glance

1. Upgrade Node to **24 or later** (`engines.node >= 24`; development and CI
   baseline Node 26).
2. Update the npm package (`npm install -g server-noonien@latest`), keeping the
   same `NOONIEN_DIR` and `NOONIEN_NODE_ID`, and **stop the running MCP server and
   `nooniend` before the first v2 invocation**. Existing v1 config/environment
   settings migrate automatically into the versioned v2 JSON file (`version: 2`,
   mode `0600`) on the first v2 invocation; an existing v1 config file is backed
   up as `config.json.v1.bak`, while an environment-only migration has no config
   backup. The automatic migration runs before **every** non-help/version CLI
   command — including `noonien upgrade --check`, `doctor` and `status` — and on
   v2 service starts, so the first v2 command can write or back up `config.json`
   even though `--check` takes no store lock. Afterwards v1 setting environment
   variables are ignored and reported by `status`/`doctor`.
3. Run `noonien upgrade --check`, then `noonien upgrade`, then start the MCP
   server (and `nooniend`) again — the default scope stays at the store root and
   **no shard move is needed**. `noonien upgrade` takes the exclusive store lock
   and refuses while a server or daemon holds the shared lock. If you choose to
   run `--check` while a server is live, remember that the first v2 invocation
   may still migrate and rewrite `config.json`.
4. Keep using the nine drop-in tools unchanged. Move new code to the extension tools
   (`find_memory`, `edit_memory`, `decide_memory`, `import_graph`, `export_graph` and
   `validate_memory`); the surviving flat 1.x extension names and the pre-grouping 2.0
   `attach_blob` alias remain callable as deprecated aliases (the removed 1.x additions are
   noted below).
5. Mixed v1/v2 meshes keep converging default-scope graph content; v2 metadata
   is replicated among v2 peers and preserved in snapshots, while metadata a v1
   relay drops is not automatically re-pulled. Non-default scopes and sealed
   shared `file`/`s3` areas require v2 on both sides.

```sh
# Stop the MCP server and nooniend before the first v2 invocation. The first
# v2 command (even upgrade --check) migrates settings and may write config.json.
export NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1
npm install -g server-noonien@latest
noonien upgrade --check
noonien upgrade    # exclusive store lock
noonien doctor
# start the MCP server (and nooniend) again
```

## Step by step

1. **Node 24 or later** is accepted (`engines.node >= 24`); Sequi Company develops and runs CI
   on the Node 26 baseline. Node 24 works too; upgrade only if you are below 24.
2. **Your store needs no shard move.** Stop the MCP server and `nooniend` before the first v2
   invocation, after updating the package and exporting the v1 deployment's setting environment
   variables (at least `NOONIEN_DIR` and `NOONIEN_NODE_ID`). The automatic settings migration runs
   before every non-help/version CLI command (including `noonien upgrade --check`, `doctor` and
   `status`) and on service startup, so that first command may write or back up `config.json`;
   `upgrade --check` itself takes no store lock and can validate a live store if you accept that
   possible config rewrite. The default scope still lives at the store root; run `noonien upgrade
   --check` to validate the layout, then `noonien upgrade` (which takes the exclusive store lock
   and refuses while a live server or daemon holds the shared lock) to create the `scopes/`
   container when you use a non-default `scope` setting, and start the MCP server and `nooniend`
   again afterwards.
3. **Mixed v1/v2 meshes keep working.** Default-scope shards, operations and routes are unchanged;
   v1 peers ignore the new metadata operations and continue converging graph content. Metadata
   (`observation.annotate`, `observation.confirm`, `entity.alias`, purge markers) is replicated
   normally between v2 peers and preserved by snapshots, though a v1 relay may drop it until
   upgraded; that loss is not detected automatically. Non-default scopes need the `scopes`
   capability and are refused for v1 peers. A sealed shared `file`/`s3` area requires every writer
   on that area to be v2; sealing a node-local store behind `nooniend` keeps mixed meshes
   compatible.
4. **The nine tools align with upstream `@modelcontextprotocol/server-memory@2.2.4`.** The
   behavioural alignments are: `create_entities` deduplicates repeated observations inside one
   created entity and reports skipped names; `add_observations` collapses duplicates within one
   request and skips content already present; `create_relations` returns skipped relations plus the
   official notice; deleting an observation is content-level and removes every occurrence. The nine
   tools keep their names, official inputs, outputs and messages; additive optional inputs
   (`limit`/`offset`/`entityTypes`/`observationLimit`/`entityType` on the official reads) do not
   break drop-in compatibility.
5. **New opt-in features are configured in different places**:
   - **Streamable HTTP** is the `server-noonien --transport streamable-http` CLI flag (HTTP policy
     lives in the `http.*` settings); it is not a settings-file field.
   - **Settings-file fields in `config.json`**: tool profiles (`profile`, `tools`), encryption at
     rest (`keyFile` or `keyring:<name>`, with optional `keyring` entries) and active retention
     (`retention: "enforce"`).
   - **Quotas** live per scope in `config/quotas.json` under the scope directory, not in
     `config.json` (see [Operations](operations.md#quotas)).
   - **Client access** uses any MCP client over stdio or Streamable HTTP; the former
     `@sequico/noonien-htclient` package is retired in 2.1 and deprecated on npm.

The v1 environment names in this guide are migration inputs only before `config.json` exists.
Nothing becomes mandatory for a basic drop-in setup; see
[Configuration](configuration.md#configuration-file), [Legacy environment reference](configuration-env.md)
and [Scopes](scopes.md).

## Extension tools: 1.x/2.0 aliases → 2.1 listed tools

The nine drop-in tools are untouched. The 2.1 extension surface lists grouped `find_memory` and
`edit_memory` (both with a required `action` field), standalone `decide_memory`, `import_graph`,
`export_graph` and `validate_memory`. The surviving 1.x flat names stay **callable** as deprecated
aliases (never listed in `tools/list`) and return their legacy result shape, so an existing 1.x
client that calls them keeps working unchanged. The pre-grouping 2.0 `attach_blob` name is also
accepted as a deprecated alias (it is a 2.0 action, not a 1.x tool). New clients should use the
listed form:

| Old flat alias        | 2.1 listed tool (legacy route)                           |
| --------------------- | -------------------------------------------------------- |
| `find_nodes`          | `find_memory` action `find_nodes`                        |
| `expand_nodes`        | `find_memory` action `expand_nodes`                      |
| `read_conflicts`      | `find_memory` action `read_conflicts`                    |
| `read_history`        | `find_memory` action `read_history`                      |
| `read_changes`        | `find_memory` action `read_changes`                      |
| `update_entities`     | `edit_memory` action `update_entities`                   |
| `update_observations` | legacy-only: `noonien_edit` action `update_observations` |
| `update_relations`    | `edit_memory` action `update_relations`                  |
| `set_observations`    | `edit_memory` action `set_observations`                  |
| `merge_entities`      | `edit_memory` action `merge_entities`                    |
| `resolve_conflict`    | `decide_memory` direct (legacy route `noonien_decide`)   |
| `attach_blob` (2.0)   | `edit_memory` action `attach_blob`                       |

The grouped names `noonien_find`, `noonien_edit` and `noonien_decide` remain callable as
deprecated unlisted aliases; `decide_memory` is standalone and takes `elements` directly without an
action selector. `update_observations` stays available only through the deprecated legacy
grouped/flat names; `update_relations` is the listed `edit_memory` action (its flat alias remains
callable but deprecated). New code uses `delete_*` + `create_*`/`add_observations`, or
`edit_memory` structural actions including `update_relations` and `delete_blob`.

The extension tools classify as: `find_memory`, `export_graph` and `validate_memory` are read,
while `edit_memory`, `decide_memory` and `import_graph` are write. `tools` (and `--tools`) accepts a
deprecated name and resolves it to its listed tool.

## Removed from 1.x

- **`find_duplicates`** is no longer an action or a deprecated alias. Use `find_nodes` or
  `open_nodes` to inspect candidates and `edit_memory` action `merge_entities` (with `dryRun`
  first) to merge a pair. The duplicate-pair count is gone from `memory://health` and metrics.
- **`noonien merge`** is removed. Use `noonien stats --json` for the merged counts and the MCP
  `read_graph` or `read_history` tools for the graph and operation view.
- **`noonien query <text>`** is removed. Use the MCP `search_nodes` tool or `find_memory` action
  `find_nodes` (with `includeDeleted` for historical matches).
- **`noonien consolidate`** is removed. Use `noonien compact` for shard maintenance and the
  `find_memory`/`edit_memory` actions for graph or metadata changes.
- **`noonien blob put`** is removed. Attachments are created through the MCP tool `edit_memory`
  action `attach_blob` (base64 data or the hash of an existing blob) and removed with action
  `delete_blob`; `noonien blob get|list|gc` remain.
- The full list of focused-surface removals (non-core auth/plugins, OTel traces, local viewer,
  webhooks, prompts, embedding provider extension, `POST /blobs`, `POST /admin/profile` and removed
  resources) is recorded in the [CHANGELOG](../CHANGELOG.md).

## Mixed v1/v2 compatibility matrix

Settings and environment details live in [Configuration](configuration.md), the legacy names in
[Environment migration reference](configuration-env.md) and scope deployment in [Scopes](scopes.md).

| What                                                      | v1 peer / client                                                                     | v2 peer / client                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Default-scope shards and graph ops                        | works unchanged                                                                      | works unchanged                                                                      |
| Protocol revision and routes                              | revision `1`, existing routes                                                        | additive capabilities, same routes, `?scope=`                                        |
| Nine drop-in tools                                        | exact                                                                                | exact                                                                                |
| Extension tools                                           | surviving flat names (deprecated aliases still accepted)                             | listed extension tools; surviving old names callable but unlisted                    |
| v2 metadata ops (annotate/aliases/conflict settles/purge) | ignored and possibly dropped by a v1 relay; not automatically re-pulled              | replicated among v2 peers, folded and enforced                                       |
| Purge markers                                             | a v1 relay may drop them, blocking `forget` completion                               | markers and acks propagate among v2 peers                                            |
| Non-default scopes                                        | refused (`scopes` capability absent)                                                 | served under `scopes/<name>/` with certificate grants ([Scopes](scopes.md))          |
| Sealed shared `file`/`s3` area                            | not supported (v1 cannot read sealed lines)                                          | requires every writer on that area to be v2                                          |
| Node-local sealed store behind `nooniend`                 | compatible: v2 daemon transfers ordinary ops                                         | sealed at rest, decrypted for transfer over TLS/mTLS                                 |
| MCP logging notifications (`notifications/message`)       | legacy protocol era                                                                  | legacy and modern protocol eras                                                      |
| Transaction tags and idempotency records                  | v1 ignores/strips additive `tx`/`idempotency` fields and applies ordinary operations | v2 applies complete multi-op transactions all-or-nothing and records idempotency LWW |
| Settings JSON v2                                          | env/config settings are migration inputs                                             | one `version: 2` JSON file; v1 env variables ignored after migration with a hint     |

If a v1 relay drops metadata, upgrade the relay or replace it with a v2 path: the exchange
reconciles by `maxSeq` and `generation` and does not compare content digests, so a dropped
operation or stripped envelope field with the same high-water mark is not detected or re-pulled
automatically. Recovery differs by author:

- **A foreign replica** (another node's shard this node mirrors): stop `nooniend` first so the
  daemon does not race the repair, remove the incomplete replica and let the daemon pull it again
  from a v2 holder on its next round, or run `noonien repair --pull-replicas` while the daemon is
  stopped. A snapshot that carries the metadata restored into a fresh scope also recovers it.
- **A shard this node authored**: do not delete it. On the next exchange the daemon re-appends its
  own lost operations from a peer's replica of its shard (or adopts a newer compacted generation
  while preserving newer local operations); for corrupt lines in the authored shard run `noonien
  repair`, which quarantines and rewrites them, and restoring a snapshot into `<node>-restore`
  adds missing metadata back. `forget` completion still depends on acknowledgements from reachable
  peers.

## Upgrading the CLI and MCP client

Follow the ordered procedure above: stop the MCP server and `nooniend` before the first v2
invocation, update the installed package, run `noonien upgrade --check` and `noonien upgrade`, then
start both again, keeping the same `NOONIEN_DIR` and `NOONIEN_NODE_ID` until the first v2 start
migrates them (the first `noonien` command, including `--check`, may already migrate and write
`config.json`). The existing client configuration keeps working; the snippets in
[`clients.md`](clients.md) show the current forms.
