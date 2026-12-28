<p align="center"><img src="assets/icon.png" width="112" alt="server-noonien"></p>

# server-noonien

<p align="center">
  <a href="https://github.com/sequico/server-noonien/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/sequico/server-noonien/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI&labelColor=0B1220" alt="CI"></a>
  <a href="https://github.com/sequico/server-noonien/actions/workflows/codeql.yml"><img src="https://img.shields.io/github/actions/workflow/status/sequico/server-noonien/codeql.yml?branch=main&style=flat-square&logo=github&logoColor=white&label=CodeQL&labelColor=0B1220" alt="CodeQL"></a>
  <a href="https://www.npmjs.com/package/server-noonien"><img src="https://img.shields.io/npm/v/server-noonien?style=flat-square&logo=npm&logoColor=white&label=npm&labelColor=0B1220&color=CB3837" alt="npm"></a>
  <a href="https://www.npmjs.com/package/server-noonien"><img src="https://img.shields.io/npm/dm/server-noonien?style=flat-square&logo=npm&logoColor=white&label=downloads&labelColor=0B1220&color=2DD4BF" alt="npm downloads"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524-339933?style=flat-square&logo=node.js&logoColor=white&labelColor=0B1220" alt="Node.js ≥ 24"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MPL--2.0-4F8CF7?style=flat-square&logo=mozilla&logoColor=white&labelColor=0B1220" alt="License MPL-2.0"></a>
  <br>
  <a href="https://registry.modelcontextprotocol.io/v0.1/servers/io.github.sequico%2Fserver-noonien/versions/latest"><img src="https://img.shields.io/badge/MCP_Registry-server--noonien-4F8CF7?style=flat-square&logo=modelcontextprotocol&logoColor=white&labelColor=0B1220" alt="MCP Registry"></a>
  <a href="https://glama.ai/mcp/servers/sequico/server-noonien"><img src="https://img.shields.io/badge/Glama-TDQS_A_4.4-6366F1?style=flat-square&labelColor=0B1220" alt="Glama TDQS A 4.4"></a>
  <a href="https://www.tensorblock.co/mcp/servers/github-sequico-server-noonien-bec1b41c"><img src="https://img.shields.io/badge/TensorBlock-MCP_Index-2DD4BF?style=flat-square&labelColor=0B1220" alt="TensorBlock MCP Index"></a>
  <a href="https://mcprush.com/to/server-noonien-mcp?ref=badge"><img src="https://img.shields.io/badge/mcprush-Security_A-4F8CF7?style=flat-square&labelColor=0B1220" alt="mcprush Security A"></a>
</p>

**Shared agent memory with safe transactions.**

`server-noonien` is a drop-in replacement for the official
[`@modelcontextprotocol/server-memory`](https://github.com/modelcontextprotocol/servers/tree/main/src/memory)
knowledge graph — the same entities, observations and relations — built multi-machine by design:
each machine keeps its own append-only shard and the graph **converges across machines** through a
shared folder, an S3-compatible bucket, or peer-to-peer with the bundled `nooniend` daemon, with no
central server, no account and no merge conflicts.

Scopes and quotas, content-addressed attachments, history and provenance, better retrieval,
transactional writes, verified deletion, secure Streamable HTTP with bearer auth and mTLS, and one
versioned JSON settings file make the memory safe to rely on — and `nooniend` replicates the shards
directly over a VPN or a LAN with **no shared folder**.

## Quick start

Prerequisites: **Node.js ≥ 24** (development and CI baseline: Node 26), a POSIX/Linux shell for the
examples, `curl` for the daemon checks, and optionally `jq` for readable JSON output.

```sh
npm install -g server-noonien      # Node.js >= 24 (baseline Node 26)
noonien setup --dry-run            # detect an MCP client and preview its noonien entry
noonien setup                      # write the entry (keeps a .bak and prints the diff)
```

The MCP client spawns `server-noonien` over stdio; `server-noonien --transport streamable-http`
serves the same memory at `/mcp` with optional bearer authentication. Every binary is
self-documenting: `server-noonien --help`, `noonien help <command>` (or `noonien <command> --help`)
and `nooniend --help`; an MCP agent also gets `initialize.instructions`, the full tool/action
schemas with descriptions and the self-contained `memory://guide` resource.

Verify the connection:

- Restart the MCP client (or reload its MCP servers) after `noonien setup` edits its configuration.
- List the tools: the nine drop-in tools plus `find_memory`, `edit_memory`, `decide_memory`,
  `import_graph`, `export_graph` and `validate_memory`.
- Call `read_graph` — a fresh store returns an empty graph — and read `memory://guide`.

Start here:

- **New here?** [Getting started](docs/getting-started.md) takes one machine to a working memory and a mesh in steps.
- **Upgrading from 1.x?** [Migration](docs/migration.md) covers the ordered upgrade and mixed-version compatibility; [Configuration](docs/configuration.md) is the settings reference.
- **Using the tools?** [MCP tools and resources](docs/mcp-tools.md) documents every tool, action, resource and example.
- **Running maintenance?** [CLI reference](docs/cli.md) covers all three commands, and [Operations](docs/operations.md) covers backups, retention, health and repair.
- **All documents, by audience and level:** [docs/README.md](docs/README.md).

## Table of contents

- [Quick start](#quick-start)
- [Why server-noonien](#why-server-noonien)
  - [The problem](#the-problem)
  - [How server-noonien solves it](#how-server-noonien-solves-it)
- [Demo](#demo)
- [Comparison](#comparison)
- [The three commands](#the-three-commands)
  - [`server-noonien` — the MCP server](#server-noonien--the-mcp-server)
  - [Migrating from the official server](#migrating-from-the-official-server)
  - [`noonien` — the maintenance CLI](#noonien--the-maintenance-cli)
  - [`nooniend` — the daemon](#nooniend--the-daemon)
  - [Upgrading from 1.x](#upgrading-from-1x)
- [Capabilities](#capabilities)
- [Share across machines](#share-across-machines)
  - [In short](#in-short)
  - [Peer to peer — `nooniend` (recommended)](#peer-to-peer--nooniend-recommended)
  - [The daemon HTTP API](#the-daemon-http-api)
  - [Shared area — `file` and `s3`](#shared-area--file-and-s3)
  - [Choosing a transport](#choosing-a-transport)
- [Configuration](#configuration)
  - [Daemon configuration](#daemon-configuration)
- [How it works](#how-it-works)
  - [Compaction](#compaction)
  - [Deletion and collection](#deletion-and-collection)
  - [Metrics](#metrics)
- [Scale and cost](#scale-and-cost)
- [Tools](#tools)
- [Resources](#resources)
- [Drop-in compatibility](#drop-in-compatibility)
- [Security](#security)
- [Development](#development)
- [Why the name `noonien`?](#why-the-name-noonien)
- [Documentation](#documentation)
- [License & Disclaimer](#license--disclaimer)
- [Support](#support)

## Why server-noonien

### The problem

Agent memory today is local, and the official memory server is a single JSONL file that every
mutation reads and rewrites in full. That breaks the moment you have more than one machine:

- **It lives on one host.** Switch machine and your agent has forgotten everything.
- **Sharing it over a synced folder loses writes.** The server serializes mutations _in-process
  only_: two hosts each load the whole graph, mutate their own copy and write it back, so the last
  write silently discards the other's.
- **The alternatives want a server, a database or a cloud.** The mainstream "shared memory" products
  are something you have to host, or they ship your memory off your machines.

### How server-noonien solves it

`server-noonien` removes the shared file and the central server at the root, and keeps the drop-in
tool surface:

- **Every node keeps its own memory.** Each machine writes only its own append-only shard
  (`<node>.jsonl`); a shard has a single writer by design, so no two servers write the same file. A
  shared area's syncer can still create a conflict copy, which is just another shard to fold.
- **Shards merge, they do not overwrite.** The graph is a CRDT — an **LWW-Element-Set** ordered by
  `(HLC, node, sequence)` — whose merge is idempotent, commutative, associative and convergent. Any
  two machines that have seen the same operations hold the **identical** graph, in any order, so
  there is no "last write wins" data loss. See [Concepts](docs/concepts.md#operations-and-the-crdt-fold).
- **No shared area, no central server.** The shards travel **directly between machines** with the
  `nooniend` daemon — only IP reachability, over a VPN or a LAN — so several machines share one
  memory with **no shared folder** and **no service to host**. Prefer a folder or a bucket you
  already have? `file` and `s3` work too: the transport is a choice, not a lock-in.
- **Local-first and offline-friendly.** Every node reads and writes through the configured backend
  (local directory by default, bucket on `s3`, or in-process `memory`) and keeps a full replica of
  the shards it can see, so it keeps working offline; the mesh reconverges when the network returns.
- **Drop-in for the official server.** The same nine tools, inputs and outputs, so it replaces the
  official server entry with no agent changes — plus the extension tools under [Tools](#tools), the
  operations the official nine have no equivalent for.

## Demo

Two nodes write only their own shards; one read folds them into one graph — conflict-free, with no
shared write and no merge conflicts. The recording runs the shipped CLI and shows health and
verified backup alongside the fold:

![Two nodes writing separate shards, then one read folding them into one graph; health and verified backup](docs/demo.gif)

Each node keeps writing only its own `<node>.jsonl`; replace the shared folder with the `s3` backend
or remove it altogether with `nooniend` ([Share across machines](#share-across-machines)).

## Comparison

`server-noonien` vs the official memory server vs hosted memory services:

| Aspect                         | `server-noonien`                                                | Official `server-memory`              | Hosted memory services |
| ------------------------------ | --------------------------------------------------------------- | ------------------------------------- | ---------------------- |
| Multi-machine                  | Yes — per-node shards, one graph                                | No — one local file                   | Yes, via the service   |
| Sharing a synced folder        | Safe — append-only, conflict-free                               | Unsafe — whole-file read-modify-write | N/A                    |
| Needs a server / database      | No                                                              | No                                    | Yes                    |
| Needs a cloud account          | No                                                              | No                                    | Yes                    |
| Works offline                  | Yes (`file` backend)                                            | Yes                                   | No                     |
| Storage                        | Folder or S3-compatible bucket, your choice                     | One JSONL file                        | Their cloud            |
| Drop-in for the official tools | Yes — same nine, plus extension tools                           | —                                     | No                     |
| Migration                      | `noonien import memory.jsonl`                                   | —                                     | Export/import dance    |
| Model                          | Explicit knowledge graph                                        | Explicit knowledge graph              | Often vector/semantic  |
| Temporal history               | Yes — as-of/versions, TTL provenance, history search            | No                                    | Provider-dependent     |
| Security and control           | AES-256-GCM at rest, mTLS scopes, bearer auth, profiles, quotas | File permissions only                 | Provider-managed       |
| Verified backup and audit      | Fold digest, verified export/restore, audit/revert              | Current file only                     | Provider-dependent     |
| License                        | MPL-2.0                                                         | MIT                                   | Proprietary            |

**Hosted** is a category, not a product: it covers services that host your memory for you.
`server-noonien` is the local-first opposite — you own the storage and there is no account.

**A shared area is required** for the `file`/`s3` backends — a folder or an object store every node
can reach. `nooniend` removes that requirement: it replicates the shards directly between nodes.

## The three commands

One npm package, **`server-noonien`**, ships **three commands** (Node.js **≥ 24**; the project
baseline is Node 26). Install it once and all three land on your `PATH`:

```sh
npm install -g server-noonien
```

The `s3` backend's `@aws-sdk/client-s3` is an **optional** dependency, loaded only when
`backend: "s3"` selects it. `npm install -g server-noonien --omit=optional` skips it when you
never use `s3`.

| Command              | Role                                | How it runs                                                              |
| -------------------- | ----------------------------------- | ------------------------------------------------------------------------ |
| **`server-noonien`** | the MCP memory server               | **spawned by the MCP client** over stdio, or served over Streamable HTTP |
| **`noonien`**        | the maintenance CLI                 | **one-shot**, run by hand                                                |
| **`nooniend`**       | the peer-to-peer replication daemon | **long-lived**, one per machine                                          |

Only `server-noonien` matches the package name, so it is the only command `npx` can run by package
name. Run the other two with `--package`, or from the global install above:

```sh
npx -y server-noonien                       # the MCP server (no argument serves over stdio)
npx -y -p server-noonien noonien help       # the maintenance CLI
npx -y -p server-noonien nooniend           # the replication daemon
```

From a clone — for development, or to run code not yet on npm:

```sh
git clone https://github.com/sequico/server-noonien.git
cd server-noonien && npm install && npm run build

node dist/index.js      # server-noonien — the MCP server
node dist/noonien.js    # noonien    — the maintenance CLI
node dist/gossip.js     # nooniend   — the replication daemon
```

### `server-noonien` — the MCP server

The entry every MCP client uses. With **no argument** (or `serve`) it speaks MCP over **stdio**, so
the client spawns it and it lives for the session; `--transport streamable-http` serves the same
memory and tools over HTTP (`/mcp`, `/metrics`, `/admin/reload`) with optional bearer authentication
(single token or token file) and tool profiles (see
[`docs/authentication.md`](docs/authentication.md)). `server-noonien --help` and `--version` print
the surface summary and version; the in-band `memory://guide` resource carries workflows and
examples for agents:

```sh
npx -y server-noonien                           # the stdio command the client runs
npx -y server-noonien --transport streamable-http
claude mcp add noonien -- npx -y server-noonien # register it with Claude Code as `noonien`
```

Install it in a client:

- **Every supported client** — `noonien setup` detects Claude Desktop, Claude Code, Cursor, VS Code,
  Zed, Windsurf or OpenCode, adds the `noonien` entry, backs up the configuration and prints the
  diff (`--dry-run` previews, `--force` overwrites, `--print` emits a snippet).
- **Claude Code** — `claude mcp add noonien -- npx -y server-noonien`
- **Claude Desktop** — install the `.mcpb` bundle from
  [Releases](https://github.com/sequico/server-noonien/releases/latest) (drag it into Claude
  Desktop), or add the `noonien` entry from [`docs/clients.md`](docs/clients.md)
- **Cursor** — add the entry (or use the install link) from [`docs/clients.md`](docs/clients.md)
- **VS Code** — add the entry (or use the CLI command) from [`docs/clients.md`](docs/clients.md)
- **OpenCode** — add the block from [`docs/clients.md`](docs/clients.md)

The one copy of every client snippet lives in [`docs/clients.md`](docs/clients.md); point your client
at it and it works on one machine out of the box, and
[sharing across machines](#share-across-machines) is the next step. Restart the client, confirm the
tools list and call `read_graph` as in [Quick start](#quick-start). From a clone the command is
`["node", "/path/to/server-noonien/dist/index.js"]`. Because the nine drop-in tools keep the same
names, inputs and outputs, you can replace the official server entry with `server-noonien` and
change nothing else.

### Migrating from the official server

Set `memoryFilePath` in the v2 `config.json` when starting the MCP server for the first time (a
legacy `MEMORY_FILE_PATH` environment variable is a first-start migration input only; see
[Configuration](#configuration)). If the current scope holds no shards other than this node's own
one-off shards — `<node>-import`, `<node>-restore` and `<node>-daemon` — and the file exists, the
server imports the official memory file into its `<node>-import` shard as one atomic batch and
records the file's hash in `state/<node>/import.json`. A restart with the unchanged file is a no-op
and the source file is never modified. Auto-import does **not** tolerate this node's base
`<node>.jsonl` shard or any other user-authored shard: a base or user shard blocks auto-import, so
run `noonien import <file>` manually. CLI reads stay read-only.

### `noonien` — the maintenance CLI

Every command documents its options, output and examples with `noonien help <command>` or
`noonien <command> --help`. The complete reference is [`docs/cli.md`](docs/cli.md).

| Command                                   | Summary                                                                                                                       |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `noonien serve`                           | run the MCP memory server over stdio (same as `server-noonien`)                                                               |
| `noonien setup`                           | add the `noonien` entry to a detected MCP client configuration (`--dry-run`, `--force`, `--print`, `--client <id>`)           |
| `noonien import <file>`                   | import an official `server-memory` JSONL file into its own `<node>-import` shard (runs online)                                |
| `noonien restore <file>`                  | restore a versioned JSON snapshot into `<node>-restore` (`--dry-run`)                                                         |
| `noonien export [--out <dir> --keep <n>]` | print/write a versioned snapshot (`--format json\|md`, `--verify`, `--with-blobs`, `--dry-run`)                               |
| `noonien verify-backup <file>`            | verify a JSON snapshot by restoring it into a temporary store (`--json`); Markdown is refused                                 |
| `noonien compact`                         | maintain this node's shard and every `*-import` shard now, pruning shadowed operations and deleting tombstones only when safe |
| `noonien stats`                           | graph counts, largest entities and stale entities; `--health` / `--json`                                                      |
| `noonien review`                          | list expired/unconfirmed facts and contested elements (`--days`, `--json`)                                                    |
| `noonien doctor`                          | store verification and migration hints; exits 1 on errors                                                                     |
| `noonien repair`                          | quarantine corrupt authored-shard lines and rewrite cleanly; `--pull-replicas` re-pulls corrupt foreign replicas              |
| `noonien forget <target…>`                | plan or `--apply` verified deletion; inspect markers/acks with `--status`                                                     |
| `noonien alias add\|remove\|list`         | manage canonical aliases around retired names                                                                                 |
| `noonien audit`                           | export the operation audit trail (`--since`, `--session`, `--json`)                                                           |
| `noonien revert`                          | dry-run or `--apply` revert an entity (`--entity --to <version\|ISO>`) or session                                             |
| `noonien status`                          | show store, mesh `/sync` health and entity reachability (`--json`)                                                            |
| `noonien upgrade [--check]`               | validate/upgrade the scope layout and write the default config file when missing                                              |
| `noonien reseal --new-key-file <path>`    | seal a plaintext store or rotate the encryption key over every shard, object and daemon peer-knowledge file                   |
| `noonien quota` / `noonien blob`          | per-scope quota usage, and `blob get\|list\|gc` content-addressed blobs                                                       |

### `nooniend` — the daemon

A long-lived service, **one per machine**, that replicates the shard directory peer to peer. With
no arguments it starts; `nooniend --help` prints every setting, discovery rule, route group and TLS
option, and `nooniend --version` prints the version. It is configured through the shared `dir` and
`nodeId` fields plus the `daemon` section of the versioned JSON settings file (`version: 2`). See
[Peer to peer](#peer-to-peer--nooniend-recommended) for setup and
[Configuration](#configuration) for the settings model.

### Upgrading from 1.x

Update the package, stop the MCP server and `nooniend`, keep any v1 setting environment variables
exported for the first v2 invocation so they migrate once, run `noonien upgrade --check` then
`noonien upgrade` (it takes the exclusive store lock and refuses while a server or daemon holds the
shared lock), and start both again; no shard move is needed. Deprecated grouped and flat extension
names stay callable. The ordered procedure and mixed-version matrix are in
[`docs/migration.md`](docs/migration.md); the v2 capability highlights are in
[`docs/whatsnew_v2.md`](docs/whatsnew_v2.md).

## Capabilities

The server keeps the nine drop-in tools exact and adds, always available unless explicitly noted
as opt-in:

- **Extension tools** — `find_memory` (`find_nodes`, `expand_nodes`, `read_conflicts`,
  `read_history`, `read_changes`), `edit_memory` (`update_entities`, `update_relations`,
  `set_observations`, `merge_entities`, `attach_blob`, `delete_blob`), standalone `decide_memory`,
  `import_graph`, `export_graph` and `validate_memory`. Deprecated grouped names (`noonien_find`,
  `noonien_edit`, `noonien_decide`) and flat 1.x/2.0 names stay callable as unlisted aliases with
  their legacy result shape; see [Migration](docs/migration.md) and the complete reference in
  [`docs/mcp-tools.md`](docs/mcp-tools.md).
- **MCP-native surface and in-band guidance** — progress notifications, request/era-aware logging
  notifications, and the self-contained `memory://guide` field guide carrying workflows, limits and
  examples beside the other [`memory://` resources](#resources).
- **Reads and search** — point-in-time `asOf` reads, entity versions, `memory://diff` between two
  cuts, historical search with `includeDeleted` (including deleted facts and tombstones), BM25
  ranking with language-neutral Unicode tokenization, accent stripping and CJK unigram+bigram
  segmentation, matched-observation results with `observationLimit`/`snippets`, a bounded
  language-neutral trigram fallback when BM25 finds nothing, filters, recent sort and graph
  proximity; each returned entity carries `updatedAt` and `changedBy`.
- **Provenance, health and history** — annotations (`source`, `expiresAt`), confirmations and
  per-field clears, `review`, `read_history` with content/key and since/until filters,
  `memory://health`, `memory://quota`, mesh `/sync` health and `noonien status`.
- **Maintenance and safety** — checkpointed incremental folds, `repair` with sealed quarantine,
  `doctor --json`, conditional writes (`version` preconditions, structured refusals), `forget` with
  purge markers/acks across shards, replicas and blobs, active retention (`retention: "enforce"`) and
  content hygiene (`hygiene: "strict"`).
- **Scopes, quota and aliases** — `scope` with the `scopes/<name>/` layout, certificate scope grants
  and per-scope quotas; canonical retired-name aliases on rename/merge.
- **Attachments and blobs** — content-addressed attachments replicated with the mesh, blob GC grace
  period and `--with-blobs` export bundling.
- **HTTP and operational surface** — Streamable HTTP on both protocol eras (`/mcp`, `/metrics`,
  `/admin/reload`), bearer auth (static token or mode-0600 token file) with
  `memory:read`/`write`/`admin` scopes, least-privilege tool profiles with admin reload, gzip/brotli
  compression for large JSON responses, graceful drain, per-peer limits and byte budgets, structured
  audit trail, actor/session envelopes and `noonien audit`/`revert`.
- **Distributed operation** — verified compressed peer snapshots with byte-range resume and tail
  catch-up, blob replication by hash, optional AES-256-GCM sealing bound to key, location and scope
  (`keyFile`, file or `keyring:<name>`) with resumable `noonien reseal`, TLS minimum/cipher policy and
  certificate-CN validation, corruption detection with automatic replica re-pull, and the
  `noonien upgrade` layout validation.
- **Compatibility** — the nine drop-in tools stay exact, default-scope shards keep the legacy store
  layout and the wire stays at protocol revision `1`, so v1 peers keep converging graph content; new
  metadata degrades on a v1 relay and is replicated among v2 peers, but a dropped operation or
  stripped envelope field is not automatically re-pulled. See
  [`docs/migration.md`](docs/migration.md) for the mixed-version compatibility matrix.

## Share across machines

`noonien` merges shards; it does not move them by itself. How the shards travel between machines is
your choice: **peer to peer** (a companion daemon — the recommended default) or a **shared area** (a
folder or a bucket that already exists). The MCP server always reads and writes its own local shard;
only the transport differs.

### In short

| Transport  | Needs                                                        | Best for                                                   | Setup                                                   |
| ---------- | ------------------------------------------------------------ | ---------------------------------------------------------- | ------------------------------------------------------- |
| `nooniend` | IP reachability (Tailscale/VPN/LAN)                          | Several machines, no shared storage; automatic replication | One daemon per machine, one discovery source; see below |
| `file`     | A shared directory replicated by Syncthing/Dropbox/git/mount | A folder you already share                                 | `backend: file`, `dir: /srv/shared` on every node       |
| `s3`       | An S3-compatible bucket                                      | Cloud/off-site shared area without a daemon                | `backend: s3`, `s3.bucket: ...` on every node           |
| `memory`   | Nothing (in-process only)                                    | Tests and throwaway sessions                               | `backend: memory`                                       |

Every node needs a unique `nodeId`. Configure the shared store `dir` and unique `nodeId` identically
for the MCP server and `nooniend` on the same machine. The examples below use `config.json`
(`$XDG_CONFIG_HOME/noonien/config.json`, falling back to `~/.config/noonien/config.json`); steps and
troubleshooting for each transport are in
[Getting started](docs/getting-started.md#sharing-one-memory-across-machines) and
[Recipes](docs/recipes.md).

### Peer to peer — `nooniend` (recommended)

**The recommended way to share one memory across machines with no shared storage.** `nooniend` is a
long-lived daemon that replicates the local shard directory **peer to peer**. It only needs IP
reachability, so it runs over any VPN (WireGuard, Tailscale, OpenVPN, Netbird, ZeroTier, …) or a
plain LAN.

Give each machine a **unique** node id and run one `nooniend` per machine. Every daemon keeps a
full replica of the others' shards beside its own, in the same local directory the MCP server uses —
no shared folder required. Put this in the `config.json` both processes read on that machine:

```json
{
  "version": 2,
  "nodeId": "node1",
  "dir": "~/.noonien",
  "daemon": { "tailscale": true }
}
```

With no Tailscale, replace the `daemon` block with a static seed such as
`"daemon": { "peers": ["node1.example:49778"] }`. Configure **one** discovery source:
`daemon.tailscale` (from `tailscale status`), `daemon.dnsSrv` (the `_nooniend._tcp` SRV records) or
`daemon.peers` (a static seed; one is enough, membership then self-propagates). A `node@host:port`
static seed names its node id explicitly and enters membership directly on the first discovery; a
bare address or a Tailscale/DNS-SRV candidate joins only once it answers `/info`, so a machine on the
network that does not run `nooniend` is never adopted. `daemon.advertise` is optional and defaults to
the listen host, or the hostname when listening on a wildcard address. All daemon fields and
defaults are in [`docs/configuration.md`](docs/configuration.md#daemon).

How it behaves:

- **Never authors graph operations.** The MCP server writes graph operations to its own base
  `<node>.jsonl` (with first-start auto-import in `<node>-import`), while `<node>-daemon` holds the
  live purge/acknowledgement metadata written by the server, CLI and daemon. The daemon keeps
  replicas of peer shards, pushes only its own shards (base plus one-off `-import`, `-restore` and
  `-daemon` shards), restores its own lost shards from a peer's replica, and never writes another
  node's shard.
- **Push on change + periodic anti-entropy.** On local change (`daemon.push`) and every
  `daemon.interval` seconds it compares per-shard high-water `seq` and moves deltas in whichever
  direction is behind. Operations are idempotent, so delivery is best-effort eventual completeness —
  no consensus and no ordering.
- **Scales past a full mesh.** By default it contacts every peer; `daemon.fanout` caps sampling per
  round (which excludes tombstone collection, so the daemon refuses that combination). At or above
  `daemon.digestMinShards` it reconciles with a fixed-size digest, falling back to the plain list
  with older peers; `daemon.channels` can move membership onto its own channel. A node serves every
  replica it holds, so an offline node keeps converging through any peer that has its shard.
- **Discovery and membership.** Bootstrap adapters (Tailscale, DNS SRV, static seed) return
  candidates; the live peer set then gossips itself. A static `node@host:port` seed is explicit
  intent; a bare candidate joins only after answering `/info` with its own node id. Liveness comes
  from exchange results (`daemon.suspectAfter`, `daemon.deadAfter`, `daemon.deadRetry`,
  `daemon.membershipTtl`), and discovery sources are re-read every `daemon.discoverInterval` seconds.
  Under mTLS a peer that reaches this node with a client certificate naming it is revived at once; a
  request header alone never is, and an unknown caller is only offered as a discovery candidate.
- **Wire and security.** A small HTTP/JSON service bound to `daemon.listen` (full wire contract in
  [`docs/protocol.md`](docs/protocol.md)); a shard accepts only its own node's operations. mTLS uses
  per-peer certificates whose **common name is the node id**, so a peer may only push the shards it
  owns, while reads stay open to any authenticated peer for relay. `daemon.revoked` refuses nodes on
  every route; `daemon.departed` additionally discards a departed node's replica and lets collection
  proceed past it.
- **Observability.** `/metrics` exposes mesh, liveness, watermark and collection series (for example
  `noonien_gossip_frozen_elements`, `noonien_gossip_absent_seconds` and
  `noonien_gossip_unreached_peers`); `/health`, `/status`, `/peers`, `/sync` and `/graph` serve probes
  and diagnostics. Collection and routing mechanics are detailed in
  [`docs/concepts.md`](docs/concepts.md#deletion-and-collection) and
  [`docs/plan.md`](docs/plan.md#gossip-sync--nooniend).

#### Systemd user unit

Derive the installed binary path with `command -v nooniend` rather than hardcoding a path, and keep
discovery, TLS and port settings in the `daemon` section of `config.json`:

```sh
NOONIEND_BIN="$(command -v nooniend)"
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

loginctl enable-linger "$USER"      # start at boot without an interactive login
systemctl --user daemon-reload
systemctl --user enable --now nooniend
systemctl --user status nooniend
```

`nooniend` reads the default v2 settings file (`$XDG_CONFIG_HOME/noonien/config.json`, falling back
to `~/.config/noonien/config.json`); to point the unit at another file, set
`Environment=NOONIEN_CONFIG_FILE=/path/to/config.json` in `[Service]` — the only runtime environment
pointer. Check the service and mesh:

```sh
journalctl --user -u nooniend -n 50 --no-pager
curl -s http://127.0.0.1:49778/health
curl -s http://127.0.0.1:49778/status
curl -s http://127.0.0.1:49778/peers
```

End-to-end check: `/peers` lists the other node(s) after discovery. Write an entity on node A
(`create_entities`) and, after the next exchange or at most `daemon.interval` seconds, read it on
node B (`read_graph` or `open_nodes`). If the peer is missing, verify both nodes use the same port,
one discovery source and a matching VPN/firewall path; with mTLS, verify the certificates and CN/node
id match.

### The daemon HTTP API

`nooniend` serves a small HTTP/JSON API on `daemon.listen` (default `0.0.0.0:49778`). The full wire
contract — routes and payloads, operation format, protocol revision and capabilities, size limits
and the mTLS model — is specified in [`docs/protocol.md`](docs/protocol.md).

```sh
curl -s http://127.0.0.1:49778/health
curl -s http://127.0.0.1:49778/status
curl -s http://127.0.0.1:49778/peers
curl -s http://127.0.0.1:49778/graph | jq '{entities: (.entities|length), relations: (.relations|length)}'
```

`/graph` folds everything the node holds, so it is a diagnostic for a normal directory: past 50 000
operations it answers `413` and asks for the shards instead, which serve the same data a page at a
time.

### Shared area — `file` and `s3`

The `file` and `s3` backends converge through a **shared area** that already exists and is
replicated outside noonien — a folder or a bucket every node can reach. Point every node at the
_same_ area (with a unique `nodeId` each) in `config.json`; each node's shard reaches the others:

```json
{
  "version": 2,
  "nodeId": "node1",
  "backend": "file",
  "dir": "/srv/noonien-shared"
}
```

```json
{
  "version": 2,
  "nodeId": "node1",
  "backend": "s3",
  "s3": { "bucket": "my-bucket" }
}
```

- **`file`** — shards are `*.jsonl` files in `dir`; point it at a folder replicated by Syncthing,
  Dropbox, a git working tree or a shared mount.
- **`s3`** — one object per shard, written with conditional writes retried on contention; uses
  `@aws-sdk/client-s3` (an optional dependency). Conditional writes need a store that honours
  `If-Match`/`If-None-Match` on `PutObject` (AWS S3, Cloudflare R2, MinIO do); a store that ignores
  them is unsupported. An object store has no append, so every mutation rewrites the whole shard
  object (read-modify-write), O(shard size) per write.

The **`memory`** backend keeps shards in process only — for tests and throwaway sessions. See
[Configuration](#configuration) and [`docs/configuration.md`](docs/configuration.md) for the
settings.

**What a shared area does not give you: a safe deletion.** `file`/`s3` share a graph; they cannot
say whether a peer holds a write it has not delivered yet, so without a daemon maintenance prunes
only and physical deletion happens only under the single-writer promise `gc: true`. Convergence is
delegated to the syncer; `noonien` neither verifies nor retransmits. The daemon replicates a
**directory**: `nooniend` refuses to run with
`backend: "s3"` or `"memory"`. See [Deletion and collection](#deletion-and-collection) and
[`docs/concepts.md`](docs/concepts.md#deletion-and-collection).

### Choosing a transport

- **Same machine only** — leave the default (`file`, `dir: ~/.noonien`); nothing else needed.
- **Several machines, no storage to share** — run `nooniend` on each with `daemon.tailscale: true`
  (or one `daemon.peers` seed, or `daemon.dnsSrv`). Every daemon keeps replicas beside its own
  shard; no shared folder. See
  [Getting started](docs/getting-started.md#peer-to-peer-with-nooniend).
- **An existing shared folder or bucket** — use `file` or `s3`; the syncer/bucket moves the shards
  and noonien folds them. See [Recipes](docs/recipes.md).
- **Isolation by project or team** — select a scope with `scope` (and `daemon.scopes` on the
  daemon); scopes require mTLS certificate grants (an exact URI allowlist). See
  [Scopes](docs/scopes.md).
- **Same port everywhere** — use the same mesh port on every node; a wrong port on one node makes
  it unreachable. Set `daemon.listen` and `daemon.advertise` to match while they are mixed. The
  daemon defaults to port `49778`.

## Configuration

Settings live in one JSON configuration file — `$NOONIEN_CONFIG_FILE`, or
`$XDG_CONFIG_HOME/noonien/config.json` (`~/.config/noonien/config.json`) — with the `version: 2`
marker, grouped by area (`nodeId`, `dir`, `limits`, `auth`, `http`, `blobs`, `daemon`, ...). It is
the single runtime settings source: CLI operation flags override the JSON file, and v1 setting
environment variables are migration inputs only.

```json
{
  "version": 2,
  "nodeId": "node1",
  "dir": "~/.noonien",
  "backend": "file",
  "profile": "full",
  "daemon": { "listen": "0.0.0.0:49778", "tailscale": true, "gc": true }
}
```

`SIGHUP` or `POST /admin/reload` reapplies the reloadable subset (profile, limits/hygiene, HTTP
auth/origin policy and runtime policy) without a restart; identity, storage, TLS, `keyFile` and
`daemon.*` changes need a restart. The complete reference, defaults, reloadable fields and v1
migration variables are in [`docs/configuration.md`](docs/configuration.md) and
[`docs/configuration-env.md`](docs/configuration-env.md).

### First-start v1 settings migration

On the first v2 start (including `noonien upgrade`) an unversioned v1 config file and recognised v1
setting variables (`NOONIEN_*`, `NOONIEND_*`, `MEMORY_FILE_PATH`) are migrated automatically into
the v2 JSON with mode `0600`; an existing v1 config file is backed up as `.v1.bak`, while an
environment-only migration writes the v2 file without a backup. A v1 environment form therefore
works only as that first-start input:

```sh
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 NOONIEND_TAILSCALE=true nooniend
```

Once the v2 `config.json` exists, adding or changing those v1 setting variables does **nothing**:
they are ignored and reported by `status`/`doctor` as a migration hint. `NOONIEN_CONFIG_FILE`
remains the only runtime environment pointer selecting the settings file. Edit `config.json`
instead; see [Migration](docs/migration.md#upgrading-the-cli-and-mcp-client).

Every v2 write goes through the shared write path. A single operation is committed as one ordinary
operation; a write that produces two or more operations is a **transaction** — one closed append
batch on the author's shard with additive `tx` metadata, applied all-or-nothing by v2 peers and
degraded to ordinary CRDT operations by v1. Extension write actions accept a preview `dryRun` and an
actor/scope-scoped `idempotencyKey`; HTTP extension write calls accept
`Idempotency-Key`/`X-Idempotency-Key` and `X-Dry-Run` headers, while official tools ignore them. CLI
flags are `--dry-run` on the commands that document it and `--idempotency-key` on `restore`, `revert`
and `alias add/remove` (other commands refuse it). Retries with the same payload return the stored
result, a different payload with the same key is refused, and concurrent cross-node same-key writes
converge on the canonical LWW record with the loser visible in `doctor`/`read_conflicts` for
`revert`. See [`docs/mcp-tools.md`](docs/mcp-tools.md#preconditions-and-refusals).

`dir` and `nodeId` are shared by every command and are **local to each machine**, not a shared area:
the MCP server and the daemon share the same directory _on the same host_, and every machine keeps
its **own** copy of every shard. Peer-to-peer sync with `nooniend` needs **no shared folder or
bucket**; a shared area is only the alternative transport for `file`/`s3`.

A node id is a **single-writer shard**: exactly one server process should append to it at a time,
and a unique node id is a requirement the tool cannot check. The normal setup is one memory server
per machine; if you run several servers against the same store concurrently, give each its own
`nodeId`. See [`docs/concepts.md`](docs/concepts.md#storage-reads-and-checkpoints) for the
single-writer guard and conflict behavior.

The `gc` setting (server, default off) and the daemon's `daemon.gc` (default on) are different
switches; with the `memory` backend nothing is shared, so the server collects regardless of `gc`.
S3 credentials come from the standard AWS chain (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
profiles, instance roles, …); the region comes from `s3.region` (default `us-east-1`).

Compaction runs from a timer, never from a write: at startup and then once a minute when the shard
grows by `compactBytes` (default 8 MiB) or `compactAfter` appended operations (default `1000`; `0`
disables either signal). A mutation only counts itself, and the rewrite is a compare-and-swap that
re-reads and retries on a lost race. `noonien compact` runs the same compaction by hand and also
prunes every `*-import` shard. See [Compaction](#compaction) and
[`docs/concepts.md`](docs/concepts.md#compaction-and-generations).

### Daemon configuration

The daemon needs **at least one discovery source** — `daemon.tailscale`, `daemon.dnsSrv` or
`daemon.peers` — to reach the mesh; the rest is optional. Run it behind a VPN or firewall and enable
mTLS — see [Security](#security). All daemon fields and defaults are in
[`docs/configuration.md`](docs/configuration.md#daemon); `daemon.gc` is the gated collection and
`daemon.fanout > 0` excludes it, so the daemon refuses the combination.

**Listen port.** The daemon listens on `49778`, a port we select ourselves from the dynamic range
(49152-65535). Nothing assigns it and nothing has to: the expected deployment is a private network —
Tailscale or another VPN, with the port reachable only over it — where every peer is configured with
the port instead of looking it up. Give every node the same port, and set `daemon.listen` and
`daemon.advertise` to match while they are mixed.

## How it works

Every mutation is recorded as an **operation** in an append-only log, split into per-node shards:

- `create_entities` / `add_observations` / `create_relations` add elements;
- `delete_entities` / `delete_observations` / `delete_relations` write tombstones (a deleted entity
  also tombstones its observations and incident relations).

A read **folds** all shards: each element (entity, observation occurrence, relation) is an LWW
register decided by `(HLC, node, sequence)`. A delete of an observation is content-level: it removes
every occurrence older than it. Observations are shown while their entity is present, relations
while both endpoints are present. The fold depends only on the _set_ of operations, never on the
order shards or lines were read. Operations are ordered by a **Hybrid Logical Clock**: the order
survives clock skew, a node that has observed a claim can write a correction ordered after it, and
an observed stamp further than a bounded skew in the future is clamped. Reads are **incremental**:
each shard is decoded once and cached against a cheap fingerprint, and the folded graph is memoized,
so a read with nothing changed costs only a fingerprint poll per shard. A shard whose last line a
crash cut short is closed before the next write, so the new operation lands on a line of its own. On
the `file` backend appends and compaction take a per-shard lock and append is synced before
acknowledgement. Full model and rationale: [`docs/concepts.md`](docs/concepts.md) and
[`docs/plan.md`](docs/plan.md).

Consequences, all covered by property tests:

- **Idempotent** — applying the same operations twice changes nothing.
- **Commutative** — order of operations across shards does not matter.
- **Associative** — folding shards in any grouping yields the same graph.
- **Convergent** — two nodes with the same operations produce the identical graph.

Ordering is deterministic: entities by name, relations by `(from, to, relationType)`, observations
in operation order (`HLC`, `node`, `sequence`).

### Compaction

The log grows with every mutation. Compaction rewrites this node's own shard and every `*-import`
shard keeping, per element, only the operations that no later operation shadows — the shadow index
is built from the **merged** log, so an operation superseded by _another node's_ later operation is
dropped too, and the winner of every element always survives, tombstones included. It runs outside
the write path (timer at startup and once a minute, with `compactBytes`/`compactAfter` thresholds)
as a compare-and-swap that re-reads and retries on a lost race, and a peer's own shard is never
touched. Every compaction stamps a `shard.compact` metadata operation (never a graph element) with a
bumped `generation` and the shard's durable high-water `seq`; peers replace a stale replica with the
compacted shard via `/shards` so every copy converges. `noonien compact` does the same by hand. See
[`docs/concepts.md`](docs/concepts.md#compaction-and-generations).

### Deletion and collection

A delete is an **operation**, not a removal: the tombstone hides the element in the fold while it is
the latest operation for it, and dropping it while a concurrent write still exists would revive the
element. Physical deletion is therefore allowed only once nobody can still hold such a write.

`nooniend` collects the shard it authors when the mesh is safe, **per element**: it prunes shadowed
operations, then drops a surviving tombstone when no retained off-mesh peer could causally contest
that element. Each peer has a durable knowledge frontier in `.nooniend-peers.json`; a peer whose
frontier contains an operation this node lacks blocks collection, and a stable round must exchange
with every still-reachable retained peer. A peer that never folded an element cannot causally
resurrect it, and an unknown caller is not trusted from headers. After `daemon.forgetAfter` seconds
of silence (default 180 days) a peer is retired into a durable retired frontier (accounted peers) or
blanket (unaccounted peers): retirement moves protection without forfeiting elements. Only
`daemon.revoked` and `daemon.departed` forfeit a peer's contribution; `departed` also discards its
replica, and revocation/conflict decisions need mTLS identities. `daemon.fanout` and `daemon.gc`
exclude each other because a sampled round cannot guarantee the stable live round.

**Without the daemon** a physical deletion needs an explicit promise: maintenance and
`noonien compact` prune only until the operator declares the directory written by this node alone
(`gc: true`), which is refused when another node's shard contradicts it. Where a daemon owns the
directory (`.nooniend-peers.json` present), the server and `noonien compact` keep their whole view
and leave shard maintenance to the daemon. With the `memory` backend nothing is shared, so
collection is immediate. The complete per-element gate, retention and forfeiture theory is in
[`docs/concepts.md`](docs/concepts.md#deletion-and-collection) and
[`docs/plan.md`](docs/plan.md#gossip-sync--nooniend).

### Metrics

The daemon serves mesh metrics at `/metrics` plus the per-scope memory and scope gauges it refreshes;
the Streamable HTTP server serves the per-scope gauges, tool-call and MCP-server-creation series and
graph/log series on its own `/metrics` (no gossip series — those live only on the daemon). Important
collection metrics include `noonien_gossip_frozen_elements`, `noonien_gossip_absent_nodes`,
`noonien_gossip_absent_seconds{node}`, `noonien_gossip_retained_peers`,
`noonien_gossip_unreached_peers`, `noonien_gossip_retired_total`, `noonien_gossip_blankets` and the
transport/liveness families `noonien_gossip_rounds_total`, `noonien_gossip_links`,
`noonien_gossip_shards`, `noonien_gossip_membership_size`, `noonien_gossip_ops_pulled_total`,
`noonien_gossip_ops_pushed_total`, `noonien_gossip_bytes_sent_total`,
`noonien_gossip_bytes_received_total`, `noonien_gossip_up`, `noonien_gossip_sync_lag_ops`,
`noonien_gossip_sync_lag_seconds` and `noonien_gossip_clock_skew_seconds`. See
[`docs/operations.md`](docs/operations.md#health-and-metrics) for health, cost signals and metric
semantics.

## Scale and cost

Replication is **full** by design: every node holds every shard. A read folds the log behind a
checkpointed state, and each node's daemon caps the shards it holds at 10,000. That makes one graph
comfortable for an **island of ~10–100 nodes**; do not run 10,000 nodes in one graph. Partition by
project with `scopes` today, and see [`docs/wayforward/v3.md`](docs/wayforward/v3.md) for the
forward plan beyond an island (partial replication, snapshot publication, federation).

The full measured v2 report — cost-model benchmarks, single-host stress, four-node mesh latency,
throughput, resilience, v2 feature-validation evidence, limitations and comparative analysis with
the official server and hosted memory services — is in
[`docs/benchmark_v2.md`](docs/benchmark_v2.md). `npm run bench` reproduces the budgeted cost model
on the `file` backend (Node 26, one node; timings vary with the page cache and budgets are enforced
in CI).

The checkpoint bounds the current-state read by the operations not yet applied; a historical or
as-of read, and a rebuilt or evicted checkpoint, still fold the retained log. The checkpoint is
flushed by maintenance and graceful shutdown rather than on every write, so a crash replays the
shard tail from the last checkpoint. Keep an island fast:

- **Page the surface.** `read_graph` and `search_nodes` take `limit`/`offset`, `read_graph` accepts
  `entityTypes` and `observationLimit`, `find_nodes` paginates too and returns only matched
  observations with optional `observationLimit`/`snippets`, so no single call builds the whole
  answer.
- **Compact.** `noonien compact` (or the daemon's own round) rewrites a shard to what the fold still
  needs, shrinking the file, the fold and the RAM together.
- **Restart frees RAM.** State is rebuilt from the files on start, so the resident set follows the
  compacted size instead of the process high-water mark.
- **Keep one graph small.** Use `scopes` to split independent collections instead of putting
  everything on one mesh.
- **Watch the cost signals.** `memory://health` and `noonien status --json` report the cost block
  (shards held, operation count, fold time, checkpoint age/size/dirty age, compaction visibility and
  proximity to the daemon's shard ceiling); `noonien doctor --json` reports the shard, operation,
  checkpoint and per-shard compaction figures; `/metrics` exposes the matching
  `noonien_memory_shards`, `_shard_ceiling`, `_operations`, `_fold_seconds`,
  `_checkpoint_age_seconds`, `_checkpoint_dirty_seconds` and `_checkpoint_bytes` gauges.

## Tools

The MCP surface is the official nine, drop-in: names, inputs, outputs and messages match
`@modelcontextprotocol/server-memory`. Extensions the official server does not have are added on top
— an entity, a relation and an observation can be edited, two entities can be merged, the elements
more than one machine wrote are visible and can be settled, a window of changes can be read instead
of the whole graph, a search can be written the way a query is spoken, and a neighbourhood can be
walked — and the nine are never changed. `read_graph` and `search_nodes` take an optional page and
type filter; without them they return the complete result.

Each tool's description states its contract and what the contract does not fix: when to reach for the
tool instead of a sibling, what it does to an entity that already exists, and how a batch fails.
Every parameter carries a description too, so a client shows the shape without guessing. The
complete per-tool and per-action reference, with inputs, outputs, semantics and examples, is
[`docs/mcp-tools.md`](docs/mcp-tools.md); an agent can also read the same surface in-band at
`memory://guide`.

| Tool                  | Does                                                                                                                                                                                                                                                                                         |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_entities`     | create multiple new entities in the knowledge graph                                                                                                                                                                                                                                          |
| `create_relations`    | create multiple new relations between entities (active voice)                                                                                                                                                                                                                                |
| `add_observations`    | add new observations to existing entities                                                                                                                                                                                                                                                    |
| `delete_entities`     | delete entities and their associated relations                                                                                                                                                                                                                                               |
| `delete_observations` | delete specific observations from entities                                                                                                                                                                                                                                                   |
| `delete_relations`    | delete multiple relations                                                                                                                                                                                                                                                                    |
| `read_graph`          | read the entire knowledge graph                                                                                                                                                                                                                                                              |
| `search_nodes`        | search nodes by a query, matched against entity names, types and observation content                                                                                                                                                                                                         |
| `open_nodes`          | open specific nodes by their names                                                                                                                                                                                                                                                           |
| `find_memory`         | read via a required `action`: `find_nodes` (BM25-ranked word search with matched observations/snippets and bounded fuzzy fallback), `expand_nodes` (neighbourhood walk), `read_conflicts`, `read_history`, `read_changes`                                                                    |
| `edit_memory`         | change what exists structurally via a required `action`: `update_entities`, `update_relations`, `set_observations`, `merge_entities` (with optional `dryRun`), `attach_blob` (content-addressed file from base64 data or existing hash), `delete_blob` (detach and delete when unreferenced) |
| `decide_memory`       | settle a contested element directly (`elements`, `dryRun`, `idempotencyKey`) with keep/drop and a fresh stamp                                                                                                                                                                                |
| `import_graph`        | bulk import a plain graph or reconcile an `export_graph` snapshot atomically, with `dryRun` and `idempotencyKey`; embedded blob bodies require `noonien restore`                                                                                                                             |
| `export_graph`        | build a portable versioned snapshot of the folded graph, replicated metadata and fold digest                                                                                                                                                                                                 |
| `validate_memory`     | check structural problems, conflicts, missing blobs and optional entity/relation type allowlists without writing                                                                                                                                                                             |

The grouped extension tools (`find_memory`, `edit_memory`) and the standalone extension tools
(`decide_memory`, `import_graph`, `export_graph`, `validate_memory`) are the listed surface; the
deprecated grouped names (`noonien_find`, `noonien_edit`, `noonien_decide`) and the flat 1.x/2.0
names (`update_entities`, `find_nodes`, `set_observations`, `update_observations`,
`update_relations`, `resolve_conflict`, `attach_blob`, …) remain callable as unlisted aliases with
their legacy result shape, so existing clients keep working. See
[`docs/migration.md`](docs/migration.md) for the alias mapping.

## Resources

Read-only `memory://` resources answer the same view the tools do; `memory://changes` and the graph
can also be subscribed to. Each resource rejects unknown, duplicate or malformed query parameters by
name.

| Resource                          | Does                                                                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `memory://guide`                  | self-contained field guide for agents: tools, actions, workflows, limits and examples                                                |
| `memory://knowledge-graph`        | the folded graph; query `asOf=<ISO>`, `meta=1`, `attachments=1`                                                                      |
| `memory://changes`                | the last five minutes of changes; `memory://changes{?since,until,entity,entityType,relation,node,limit,offset}` filters the window   |
| `memory://diff`                   | entities and relations added, removed or changed between cuts; `from=<ISO>` is required and `to=<ISO>` defaults to now               |
| `memory://health`                 | knowledge and mesh health counts; optional `?days=<n>` for the review/unconfirmed window (default 30; stale window fixed at 90 days) |
| `memory://entity/{name}/versions` | one entity's version history and as-of views; query `limit`, `offset`; resolves aliases and includes the alias chain                 |
| `memory://alias/{name}`           | the canonical target and alias chain for a retired name                                                                              |
| `memory://quota`                  | scope usage, limits, remaining capacity and window                                                                                   |
| `memory://blobs/{hash}`           | the binary body of a content-addressed blob by its SHA-256 hash                                                                      |

Examples:

```text
memory://knowledge-graph?asOf=2026-01-01T00:00:00.000Z&meta=1
memory://changes?since=2026-01-01T00:00:00.000Z&entity=Ada
memory://diff?from=2026-01-01T00:00:00.000Z
memory://health?days=60
```

Full parameter and response documentation with examples is in
[`docs/mcp-tools.md`](docs/mcp-tools.md#resources).

## Drop-in compatibility

The same nine tools ([Tools](#tools)) replace the official server entry with no agent changes. The
extension tools sit beside them: a client written for the official server never calls them and never
notices they are there. A `create_entities` call that names an entity already present returns only
what it created and says which names it skipped, with the same notice as the official server, so an
agent does not read a skipped observation as stored; a `create_relations` call reports relations it
skipped for the same reason.

The `initialize` result also carries `instructions` naming the extension tools and when to prefer
them over composing `delete_*` + `create_*` (and each extension's description says what it replaces).
A model already knows the nine official tools, and a tool it does not know it will not call. The
`memory://guide` resource is the self-contained field guide for agents, with workflows, limits and
examples; `server-noonien --help`, `noonien help <command>` and `nooniend --help` document the
binaries.

The full graph is exposed at `memory://knowledge-graph` (with `asOf`, `meta=1` and `attachments=1`
queries), and the changes window of `find_memory` action `read_changes` at `memory://changes` (the
last five minutes) or `memory://changes{?since,until,entity,entityType,relation,node,limit,offset}`.
Clients can subscribe to them and receive `notifications/resources/updated` when a mutation matches
— via `resources/subscribe` on the legacy protocol era, or a `subscriptions/listen` stream on the
modern protocol era (revision `2026-07-28`). The server speaks both: it answers the `initialize`
handshake for legacy-era clients and `server/discover` for modern-era clients.

Entities are keyed by name. Observations behave like the official server 2.2.4: `add_observations`
has no effect when the content is already present and collapses a content repeated within one
request, `create_entities` deduplicates repeated observations within one entity, and deleting an
observation removes every occurrence of that content. Relations are sets: adding the same relation
twice has no effect. `delete_entities` also removes the entity's observations and its incident
relations. The tombstones cover what the deleting node could see: an observation added concurrently
on another node survives as an element, so if the entity is later created again that observation
reappears with it.

`edit_memory` action `update_entities` renames an entity and/or changes its type, and
`update_relations` changes a relation's type or endpoints in place. An edit is a tombstone plus an
add, like every other mutation: a rename tombstones the old name together with its observations and
re-creates the entity under the new name with the same observations and incident relations,
repointed. A rename onto an existing name is refused rather than merging the two entities, and
relation endpoints must exist. `merge_entities` combines two entities into the union of
observations and relations repointed to the target. `delete_blob` detaches attachment links and
deletes stored blob bytes when no reference remains; still-referenced bytes are kept. The
deprecated legacy action `update_observations` remains callable through the unlisted aliases for
content-level replacement. `find_memory` action `read_conflicts` lists elements more than one
author has written with the authors, so LWW resolution is visible instead of silent, and
`decide_memory` settles them; `import_graph` and `export_graph` move a whole graph or snapshot, and
`validate_memory` checks structure and optional type allowlists. A migration's additions live in
its own `<node>-import` shard, and any `noonien compact` prunes every `*-import` shard.
`read_graph` and `search_nodes` accept optional `limit`/`offset` (and `search_nodes` an
`entityType` filter); all three official reads take `observationLimit`, returning the first
observations per entity plus `observationCount`. The complete tool contracts and examples are in
[`docs/mcp-tools.md`](docs/mcp-tools.md).

## Security

- **One writer per shard.** Keep `nodeId` unique and run one server per node id. A node id is
  sanitised to a bounded, path-safe shard-file stem, and every node id that arrives from a peer is
  validated before it can name a file, enter the peer set or label a metric.
- **Replication.** `nooniend` is a network service. Run it behind a VPN or firewall, and enable mTLS
  (on by default when certificates are configured) so only authenticated peers replicate. The client
  **always verifies the peer certificate** — a configured CA, or the system trust store when none is
  set; an unverified connection is never used. Without TLS the daemon trusts the underlay; a peer's
  advertised address is still validated as a plain `host:port` before it is dialed, and a dial
  target only ever comes from a peer's own `/info`, a static seed, the membership list a peer gossips
  or a candidate built from **the host the request came from** — so an announced address can never
  point the dialer at another host. The store refuses a new shard once it holds as many as a peer
  may advertise. A refusal (`daemon.revoked` / `daemon.departed`) needs the client certificate that
  mTLS supplies — without it a peer has no identity to refuse. Setting
  `daemon.tls.requireClient: false` turns TLS back into an unauthenticated channel (any client can
  push any shard); the daemon logs a warning at startup.
- **Trust model.** mTLS authenticates **members**, not individual operations. Only a **certificate**
  marks a caller as alive: a header claiming a node id does nothing to that node's health, because a
  host that can open a socket could otherwise keep a peer alive for good and suspend collection
  mesh-wide. A node serves every shard it holds, so relaying is trusted: a member can carry another
  node's shard to a third node, and the daemon recovers its own lost shards from a peer's replica.
  Run `nooniend` only on machines you trust as peers. The fold's last-writer-wins order trusts the
  operation's HLC stamp, so a member whose clock is far ahead wins every conflict on its elements; a
  wrong clock is a correctness hazard, not a privilege boundary. Collection also **trusts what a
  member reports** — its frontier from `/shards` and the peer set it gossips — and assumes the mesh
  is the only path by which a node learns: do not point a daemon and a shared `file`/`s3` area at
  the same directory, and a node bridging two meshes belongs to both or should be departed.
- **HTTP and tool profiles.** The Streamable HTTP transport is off by default and binds loopback;
  non-loopback authenticated exposure needs `auth.mode: "bearer"` and TLS (or
  `http.behindProxy: true` behind a trusted TLS-terminating proxy); list extra browser or
  alternate-host origins in `http.allowedOrigins` when they are used. A static token or a mode-0600
  token file with per-token subjects, scopes and optional expiry authorizes `memory:read`,
  `memory:write` and `memory:admin`; tool profiles (`full`, `read-only`, `custom`) only narrow the
  tools the scopes already allow. Bearer token files and config files containing secrets require
  mode `0600`.
- **Encryption at rest.** `keyFile` enables optional AES-256-GCM sealing of shards, checkpoints,
  state, config, blobs, quarantine and daemon peer knowledge, authenticated per key location and
  scope so plaintext, repositioned or cross-scope ciphertext is refused; `noonien reseal` seals a
  plaintext store or rotates the key under an exclusive store lock on the `file` backend (for
  plaintext, set `keyFile` to the key and pass the same path to `--new-key-file`; after rotation put
  the new key at the configured `keyFile` path or edit `keyFile` before restarting). A sealed shared
  area requires every writer to be a current v2 node, while a node-local sealed store behind
  `nooniend` stays compatible with v1 peers because the daemon transfers ordinary operations over
  mTLS.
- **Reporting a vulnerability.** Do not open a public issue — see [`SECURITY.md`](SECURITY.md).

## Development

```sh
git clone https://github.com/sequico/server-noonien.git
cd server-noonien
npm install

npm run audit       # npm audit --audit-level=high
npm run check       # Biome: lint + format + import order
npm run typecheck   # tsc --noEmit
npm run test        # Vitest, including the CRDT property tests
npm run build       # tsc -> dist/
npm run docs:check  # tool, resource, CLI, env, route, client-id and link accuracy
npm run gate        # all six, audit first

npm run fuzz        # parser, resource and HTTP route fuzz targets
npm run bench       # benchmark thresholds
npm run test:mesh   # multi-process mesh smoke test

npm run release:check   # versions, bin and package tarballs, changelog agree
npm run mcpb            # build server-noonien-<version>.mcpb for Claude Desktop
```

Node.js 24 or later is supported; the development and CI baseline is Node 26 (`.nvmrc`). CI runs
the gate on Node 26 and Node 24, and the guarantees job (fuzz, benchmarks, mesh smoke) on the Node
26 baseline. The distribution is npm; the Release workflow publishes `server-noonien` to npm,
registers the server in the MCP Registry and attaches the MCPB bundle for Claude Desktop to the
GitHub Release. `npm run mcpb` builds the same bundle locally, and `npm run release:check` runs the
release preflight.

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the workflow and the ground rules.

## Why the name `noonien`?

The name is an homage to _Star Trek: The Next Generation_. The project was first meant to be called
**"Datalore"** — the title of the episode (Season 1, Episode 13, first aired 18 January 1988) that
introduces **Data** and his twin brother **Lore**, the two Soong-type androids built by Dr. **Noonien
Soong**. _Data_ is the good one; _Lore_ is the flawed, emotional, malicious prototype. Both are
played by the same actor, Brent Spiner.

The episode title is a portmanteau of the two androids, and the two names fit a knowledge graph
almost too well:

- **Data** — a _datum_: a single fact.
- **Lore** — the body of _knowledge and tradition_ shared by a community.

So _datalore_ would have meant the facts **plus** the shared lore — exactly what a shared agent
memory is. But "Datalore" is also the name of an unrelated commercial product in the same software
space, so rather than carry that brand conflict the project was renamed **`noonien`**, after the
androids' creator, Dr. Noonien Soong. Naming it after their maker keeps the homage to **both** Data
and Lore.

The twin motif maps onto this project's core problem — many copies of the same graph, on different
machines, that must stay consistent. Data's good twin and Lore's evil twin are the two failure
modes; in `server-noonien` the copies cannot drift apart, because the merge is conflict-free by
construction. The graph has **no evil twin**.

A small production gem: the episode was first pitched as a romance for Data with a female android.
It was **Brent Spiner himself who suggested the evil-twin plot** instead — so the actor who played
both twins also shaped the episode's twist.

References:

- Memory Alpha — _Datalore (episode)_: <https://memory-alpha.fandom.com/wiki/Datalore_(episode)>
- Memory Alpha — _Noonien Soong_: <https://memory-alpha.fandom.com/wiki/Noonien_Soong>
- Memory Alpha — _Lore_: <https://memory-alpha.fandom.com/wiki/Lore>

_This project is an independent fan homage. "Star Trek", "Data", "Lore" and "Noonien Soong" are the
property of their respective rights holders; this project is not affiliated with or endorsed by
them._

## Documentation

Each guide and reference opens with a quick summary and continues with a detailed reference and
examples; the full map by audience and reading level is [`docs/README.md`](docs/README.md).

**Guides and reference**

- [`docs/whatsnew_v2.md`](docs/whatsnew_v2.md) — highlights of the v2 line in priority order:
  scopes, attachments, history/provenance, retrieval, transactions, deletion, security, settings
  migration and adoption.
- [`docs/getting-started.md`](docs/getting-started.md) — install, connect a client, first calls and
  sharing one memory.
- [`docs/mcp-tools.md`](docs/mcp-tools.md) — every tool and grouped action, resource, protocol and
  HTTP-surface feature with examples.
- [`docs/cli.md`](docs/cli.md) — the complete reference for `server-noonien`, `noonien` and
  `nooniend`.
- [`docs/recipes.md`](docs/recipes.md) — task-oriented cookbook with end-to-end examples.
- [`docs/concepts.md`](docs/concepts.md) — how the graph, CRDT metadata, search, scopes, sealing and
  deletion gate work.
- [`docs/clients.md`](docs/clients.md) — the client configuration snippets and `noonien setup`.
- [`docs/configuration.md`](docs/configuration.md) — the versioned JSON settings reference and
  automatic v1 migration.
- [`docs/configuration-env.md`](docs/configuration-env.md) — the v1 `NOONIEN_*`, `NOONIEND_*` and
  `MEMORY_FILE_PATH` environment migration reference.
- [`docs/authentication.md`](docs/authentication.md) — authentication policy, scopes and tool
  profiles.
- [`docs/scopes.md`](docs/scopes.md) — scopes, store layout, upgrade and encryption at rest.
- [`docs/operations.md`](docs/operations.md) — health, metrics, mesh view, backup, retention, quotas,
  maintenance, audit and revert.
- [`docs/export-format.md`](docs/export-format.md) — the versioned JSON snapshot format and digests.
- [`docs/migration.md`](docs/migration.md) — upgrading from 1.x to 2.x, the extension alias mapping
  and the mixed-version compatibility matrix.

**Design and forward-looking material**

- [`docs/plan.md`](docs/plan.md) — architecture and design decisions.
- [`docs/protocol.md`](docs/protocol.md) — the `nooniend` wire protocol: transport, messages, limits
  and security.
- [`docs/benchmark_v2.md`](docs/benchmark_v2.md) — the measured snapshot for `server-noonien 2.0.1`
  across a four-host mesh: cost model, single-host stress, mesh throughput/convergence/resilience,
  full v2 feature-validation results, limitations and comparison with the official server and hosted
  memory services.
- [`docs/wayforward/v3.md`](docs/wayforward/v3.md) — the forward-looking plan for the release after
  v2: crypto-shredding, legal hold and compliance pack, content enrichment, graph analytics,
  fine-grained authorisation, the observability pack and scaling beyond one island (partial
  replication, snapshot publication, federation of islands).
- [`docs/paper.md`](docs/paper.md) — the technical report: the model, the tombstone-collection
  contribution and the evaluation, with the bibliography in
  [`docs/references.bib`](docs/references.bib) (frozen at release 1.0.0; the report is © Sequi
  Company under CC BY 4.0 — see [`NOTICE`](NOTICE)).
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — how to contribute.
- [One MCP memory across your machines, with no server and no merge conflicts](https://dev.to/sequico/one-mcp-memory-across-your-machines-with-no-server-and-no-merge-conflicts-390e)
  — the dev.to write-up: the problem, the model, the demo and the tool surface.
- [GitHub Discussions](https://github.com/sequico/server-noonien/discussions) — questions, ideas and
  show-and-tell.
- [`AGENTS.md`](AGENTS.md) — the project rules for contributors and agents.
- [`SECURITY.md`](SECURITY.md) — security policy and how to report a vulnerability.
- [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) — the community code of conduct.

## License & Disclaimer

The source code is licensed under the [Mozilla Public License 2.0 (MPL-2.0)](LICENSE); the report
[`docs/paper.md`](docs/paper.md) is © Sequi Company, licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) — see [`NOTICE`](NOTICE).

⚠️ **NO WARRANTY & NO SUPPORT:** This software is provided "as is". The author offers **absolutely
no commercial support, no maintenance guarantees, and no uptime assistance**. If you open an issue,
it will be addressed purely on a voluntary basis.

## Support

If this component is saving your company hundreds of hours of infrastructure development, please
consider supporting the project:

- **Sponsor on GitHub:** Help keep this project alive by adding your company logo to this README.
  [👉 Sponsor Now](https://github.com/sponsors/sequico)
- **Back a Feature:** Want a specific bug fixed or a new protocol added? We use Polar.sh. Put a
  bounty on any GitHub Issue to incentivize its development. [👉 View Bounties](https://polar.sh)
