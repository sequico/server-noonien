# Migrating from 1.x to 2.0

For the 2.0 highlights first, read [What's new in 2.0](whats-new-2.0.md), then follow this
migration guide.

## At a glance

1. Upgrade Node to **24 or later** (`engines.node >= 24`; development and CI
   baseline Node 26).
2. Update the npm package (`npm install -g server-noonien@latest`), keeping the
   same `NOONIEN_DIR` and `NOONIEN_NODE_ID`, and stop the running MCP server and
   `nooniend`. Existing v1 config/environment settings migrate automatically
   into the versioned v2 JSON file (`version: 2`, mode `0600`) on the first v2
   start (including `noonien upgrade`); an existing v1 config file is backed up
   as `config.json.v1.bak`, while an environment-only migration has no config
   backup. Afterwards v1 setting environment variables are ignored and reported
   by `status`/`doctor`.
3. Run `noonien upgrade --check`, then `noonien upgrade`, then start the MCP
   server (and `nooniend`) again — the default scope stays at the store root and
   **no shard move is needed**. `--check` may run with a live server, but
   `noonien upgrade` takes the exclusive store lock and refuses while a server
   or daemon holds the shared lock.
4. Keep using the nine drop-in tools unchanged. Move new code to the grouped
   extension tools (`noonien_find`, `noonien_edit`, `noonien_decide`); the
   surviving flat 1.x extension names and the pre-grouping 2.0 `attach_blob`
   alias remain callable as deprecated aliases (the removed 1.x additions are
   noted below).
5. Mixed v1/v2 meshes keep converging default-scope graph content; v2 metadata
   is replicated among v2 peers and preserved in snapshots, while metadata a v1
   relay drops is not automatically re-pulled. Non-default scopes and sealed
   shared `file`/`s3` areas require v2 on both sides.

```sh
# First v2 invocation: keep the v1 deployment's settings exported so they migrate
export NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1
npm install -g server-noonien@latest
# stop the MCP server and nooniend before the exclusive-lock upgrade
noonien upgrade --check
noonien upgrade
noonien doctor
# start the MCP server (and nooniend) again
```

## Step by step

1. **Node 24 or later** is accepted (`engines.node >= 24`); Sequi Company develops and runs CI
   on the Node 26 baseline. Node 24 works too; upgrade only if you are below 24.
2. **Your store needs no shard move.** After updating the package, stopping the MCP server and
   `nooniend`, and exporting the v1 deployment's setting environment variables (at least
   `NOONIEN_DIR` and `NOONIEN_NODE_ID`) for the first v2 invocation, the default scope still lives
   at the store root; run `noonien upgrade --check` to validate the layout, then `noonien upgrade`
   (which takes the exclusive store lock and refuses while a live server or daemon holds the shared
   lock) to create the `scopes/` container when you use a non-default `scope` setting, and start the
   MCP server and `nooniend` again afterwards.
3. **Mixed v1/v2 meshes keep working.** Default-scope shards, operations and routes are unchanged;
   v1 peers ignore the new metadata operations and continue converging graph content. Metadata
   (`observation.annotate`, `observation.confirm`, `entity.alias`, purge markers) is replicated
   normally between v2 peers and preserved by snapshots, though a v1 relay may drop it until
   upgraded; that loss is not detected automatically. Non-default scopes need the `scopes`
   capability and are refused for v1 peers. A sealed shared `file`/`s3` area requires every writer
   on that area to be v2; sealing a node-local store behind `nooniend` keeps mixed meshes
   compatible.
4. **Two 2.2.4 alignments are in by default**: `create_entities` deduplicates repeated observations
   inside one entity, and `create_relations` returns skipped relations plus a notice. The nine tools
   keep their names, inputs and outputs otherwise.
5. **New opt-in features**: Streamable HTTP (`--transport streamable-http`), tool profiles
   (`profile`), encryption at rest (`keyFile` or `keyring:<name>`), active retention
   (`retention: "enforce"`), quotas and the client SDK package. Set them in the v2 JSON settings
   file; the v1 environment names in this guide are migration inputs only before that file exists.
   Nothing becomes mandatory for a basic drop-in setup.

## Extension tools: flat 1.x names → grouped 2.0 tools

The nine drop-in tools are untouched. The extension surface is grouped into three tools with a
required `action` field. The surviving 1.x flat names stay **callable** as deprecated aliases
(never listed in `tools/list`) and return their legacy result shape, so an existing 1.x client that
calls them keeps working unchanged. The pre-grouping 2.0 `attach_blob` name is also accepted as a
deprecated alias (it is a 2.0 action, not a 1.x tool). New clients should use the grouped form:

| Old flat alias         | 2.0 tool and action                         |
| ---------------------- | ------------------------------------------- |
| `find_nodes`           | `noonien_find` action `find_nodes`          |
| `expand_nodes`         | `noonien_find` action `expand_nodes`        |
| `read_conflicts`       | `noonien_find` action `read_conflicts`      |
| `read_history`         | `noonien_find` action `read_history`        |
| `read_changes`         | `noonien_find` action `read_changes`        |
| `update_entities`      | `noonien_edit` action `update_entities`     |
| `update_observations`  | `noonien_edit` action `update_observations` |
| `update_relations`     | `noonien_edit` action `update_relations`    |
| `set_observations`     | `noonien_edit` action `set_observations`    |
| `merge_entities`       | `noonien_edit` action `merge_entities`      |
| `resolve_conflict`     | `noonien_decide` action `resolve_conflict`  |
| `attach_blob` (2.0)    | `noonien_edit` action `attach_blob`         |

Profiles classify the grouped tools: `noonien_find` is read, while `noonien_edit` and
`noonien_decide` are write. `tools` (and `--tools`) accepts a deprecated name and resolves it to
its group.

## Removed from 1.x

- **`find_duplicates`** is no longer an action or a deprecated alias. Use `find_nodes` or
  `open_nodes` to inspect candidates and `noonien_edit` action `merge_entities` (with `dryRun`
  first) to merge a pair. The duplicate-pair count is gone from `memory://health` and metrics.
- **`noonien merge`** is removed. Use `noonien stats --json` for the merged counts and the MCP
  `read_graph` or `read_history` tools for the graph and operation view.
- **`noonien query <text>`** is removed. Use the MCP `search_nodes` tool or `noonien_find` action
  `find_nodes` (with `includeDeleted` for historical matches).

## Mixed v1/v2 compatibility matrix

| What                                                      | v1 peer / client                                                                        | v2 peer / client                                                                     |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Default-scope shards and graph ops                        | works unchanged                                                                         | works unchanged                                                                      |
| Protocol revision and routes                              | revision `1`, existing routes                                                           | additive capabilities, same routes, `?scope=`                                        |
| Nine drop-in tools                                        | exact                                                                                   | exact                                                                                |
| Extension tools                                           | surviving flat names (deprecated aliases still accepted)                                | grouped tools; surviving old names callable but unlisted                             |
| v2 metadata ops (annotate/aliases/conflict settles/purge) | ignored and possibly dropped by a v1 relay; not automatically re-pulled                | replicated among v2 peers, folded and enforced                                       |
| Purge markers                                             | a v1 relay may drop them, blocking `forget` completion                                  | markers and acks propagate among v2 peers                                            |
| Non-default scopes                                        | refused (`scopes` capability absent)                                                    | served under `scopes/<name>/` with certificate grants                                |
| Sealed shared `file`/`s3` area                            | not supported (v1 cannot read sealed lines)                                             | requires every writer on that area to be v2                                          |
| Node-local sealed store behind `nooniend`                 | compatible: v2 daemon transfers ordinary ops                                            | sealed at rest, decrypted for transfer over mTLS                                     |
| Logging                                                   | legacy era supports logging                                                             | logging on both eras                                                                 |
| Transaction tags and idempotency records                  | v1 ignores/strips additive `tx`/`idempotency` fields and applies ordinary operations    | v2 applies complete multi-op transactions all-or-nothing and records idempotency LWW |
| Settings JSON v2                                          | env/config settings are migration inputs                                                | one `version: 2` JSON file; v1 env variables ignored after migration with a hint     |

If a v1 relay drops metadata, upgrade the relay or replace it with a v2 path: the exchange
reconciles by `maxSeq` and `generation` and does not compare content digests, so a dropped
operation or stripped envelope field with the same high-water mark is not detected or re-pulled
automatically. To restore such a shard, re-pull it explicitly from a v2 holder (for example by
removing the incomplete replica and letting the daemon pull it again) or restore a snapshot that
carries the metadata. `forget` completion still depends on acknowledgements from reachable peers.

## Upgrading the CLI and MCP client

Follow the ordered procedure above: update the installed package, stop the MCP server and
`nooniend`, run `noonien upgrade --check` and `noonien upgrade`, then start both again, keeping the
same `NOONIEN_DIR` and `NOONIEN_NODE_ID` until the first v2 start migrates them. The existing client
configuration keeps working; the snippets in [`clients.md`](clients.md) show the current forms.
