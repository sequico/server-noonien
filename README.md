<p align="center"><img src="https://raw.githubusercontent.com/sequico/server-noonien/main/assets/icon.png" width="112" alt="server-noonien"></p>

# server-noonien

<p align="center">
  <a href="https://github.com/sequico/server-noonien/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/sequico/server-noonien/ci.yml?branch=main&style=flat-square&logo=githubactions&logoColor=white&label=CI&labelColor=0B1220" alt="CI"></a>
  <a href="https://github.com/sequico/server-noonien/actions/workflows/codeql.yml"><img src="https://img.shields.io/github/actions/workflow/status/sequico/server-noonien/codeql.yml?branch=main&style=flat-square&logo=github&logoColor=white&label=CodeQL&labelColor=0B1220" alt="CodeQL"></a>
  <a href="https://www.npmjs.com/package/server-noonien"><img src="https://img.shields.io/npm/v/server-noonien?style=flat-square&logo=npm&logoColor=white&label=npm&labelColor=0B1220&color=CB3837" alt="npm"></a>
  <a href="https://www.npmjs.com/package/server-noonien"><img src="https://img.shields.io/npm/dm/server-noonien?style=flat-square&logo=npm&logoColor=white&label=downloads&labelColor=0B1220&color=2DD4BF" alt="npm downloads"></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/badge/Node.js-%E2%89%A524-339933?style=flat-square&logo=node.js&logoColor=white&labelColor=0B1220" alt="Node.js ≥ 24"></a>
  <a href="https://github.com/sequico/server-noonien/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-MPL--2.0-4F8CF7?style=flat-square&logo=mozilla&logoColor=white&labelColor=0B1220" alt="License MPL-2.0"></a>
  <br>
  <a href="https://registry.modelcontextprotocol.io/v0.1/servers/io.github.sequico%2Fserver-noonien/versions/latest"><img src="https://img.shields.io/badge/MCP_Registry-server--noonien-4F8CF7?style=flat-square&logo=modelcontextprotocol&logoColor=white&labelColor=0B1220" alt="MCP Registry"></a>
  <a href="https://glama.ai/mcp/servers/sequico/server-noonien"><img src="https://img.shields.io/badge/Glama-TDQS_A_4.4-6366F1?style=flat-square&labelColor=0B1220" alt="Glama TDQS A 4.4"></a>
  <a href="https://www.tensorblock.co/mcp/servers/github-sequico-server-noonien-bec1b41c"><img src="https://img.shields.io/badge/TensorBlock-MCP_Index-2DD4BF?style=flat-square&labelColor=0B1220" alt="TensorBlock MCP Index"></a>
  <a href="https://mcprush.com/to/server-noonien-mcp?ref=badge"><img src="https://img.shields.io/badge/mcprush-Security_A-4F8CF7?style=flat-square&labelColor=0B1220" alt="mcprush Security A"></a>
</p>

**Shared agent memory with safe transactions.**

`server-noonien` is a drop-in replacement for the official
[`@modelcontextprotocol/server-memory`](https://github.com/modelcontextprotocol/servers/tree/main/src/memory)
knowledge graph — the same entities, observations and relations — that converges across machines
without a central server, an account or merge conflicts. Each machine keeps its own append-only
shard, and the graph converges through a shared folder, an S3-compatible bucket, or peer-to-peer
replication with the bundled `nooniend` daemon.

It adds scopes and quotas, content-addressed attachments, history and provenance, BM25 search,
transactional writes, verified deletion, Streamable HTTP with bearer auth and mTLS, and a single
versioned JSON settings file. `nooniend` replicates the shards directly over a VPN or LAN with no
shared folder.

## Quick start

Prerequisites: **Node.js ≥ 24**, a POSIX/Linux shell for the examples, `curl` for the daemon
checks, and optionally `jq` for readable JSON output.

```sh
npm install -g server-noonien      # Node.js >= 24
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

- **New here?** Start with [Getting started](https://github.com/sequico/server-noonien/blob/main/docs/getting-started.md).
- **Upgrading from 1.x?** See [Migration](https://github.com/sequico/server-noonien/blob/main/docs/migration.md) and [Configuration](https://github.com/sequico/server-noonien/blob/main/docs/configuration.md).
- **Using the tools?** See [MCP tools and resources](https://github.com/sequico/server-noonien/blob/main/docs/mcp-tools.md).
- **Running maintenance?** See [CLI reference](https://github.com/sequico/server-noonien/blob/main/docs/cli.md) and [Operations](https://github.com/sequico/server-noonien/blob/main/docs/operations.md).
- **All documents:** [docs/README.md](https://github.com/sequico/server-noonien/blob/main/docs/README.md).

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
- [Drop-in compatibility](#drop-in-compatibility)
- [Resources](#resources)
- [Security](#security)
- [Development](#development)
- [Why the name `noonien`?](#why-the-name-noonien)
- [Documentation](#documentation)
- [License & Disclaimer](#license--disclaimer)
- [Support](#support)

## Why server-noonien

### The problem

The official memory server stores its graph in one JSONL file that every mutation reads and
rewrites in full. That model is local to one host and loses writes when more than one machine edits
the same file concurrently:

- **Single host.** A second machine has no access to the graph unless the file is moved or copied.
- **Conflicting writes.** Two hosts can each load the whole graph, mutate their copy and write it
  back, so the last write discards the other.
- **Central services.** Shared memory products that are not file-based require a server, a database
  or a cloud account.

### How server-noonien solves it

`server-noonien` keeps the drop-in tool surface and changes the storage and replication model:

- **Per-node shards.** Each machine writes only its own append-only shard (`<node>.jsonl`), so no
  two servers write the same file. A shared area's syncer can still create a conflict copy, which
  is just another shard to fold.
- **Conflict-free merge.** The graph is a CRDT — an **LWW-Element-Set** ordered by
  `(HLC, node, sequence)` — whose merge is idempotent, commutative, associative and convergent. Any
  two machines that have seen the same operations hold the identical graph, in any order. See
  [Concepts](https://github.com/sequico/server-noonien/blob/main/docs/concepts.md#operations-and-the-crdt-fold).
- **Transport choice.** Shards travel directly between machines with `nooniend` over IP
  reachability (VPN or LAN), with no shared folder; `file` and `s3` use a shared folder or bucket
  instead.
- **Local-first.** Every node reads and writes through its configured backend (local directory by
  default, bucket on `s3`, or in-process `memory`) and keeps a full replica of the shards it can
  see, so it keeps working offline and reconverges when the network returns.
- **Drop-in compatibility.** The same nine tools, inputs and outputs replace the official server
  entry without agent changes, with extension tools added under [Tools](#tools).

## Demo

Two nodes write only their own shards; one read folds them into one graph — conflict-free, with no
shared write and no merge conflicts. The recording runs the shipped CLI and shows health and
verified backup alongside the fold:

![Two nodes writing separate shards, then one read folding them into one graph; health and verified backup](https://raw.githubusercontent.com/sequico/server-noonien/main/docs/demo.gif)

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
| Migration                      | `noonien import memory.jsonl`                                   | —                                     | Export/import          |
| Model                          | Explicit knowledge graph                                        | Explicit knowledge graph              | Often vector/semantic  |
| Temporal history               | Yes — as-of/versions, TTL provenance, history search            | No                                    | Provider-dependent     |
| Security and control           | AES-256-GCM at rest, mTLS scopes, bearer auth, profiles, quotas | File permissions only                 | Provider-managed       |
| Verified backup and audit      | Fold digest, export --verify and verify-backup, audit/revert    | Current file only                     | Provider-dependent     |
| License                        | MPL-2.0                                                         | MIT                                   | Proprietary            |

**Hosted** covers services that host your memory. `server-noonien` keeps storage and the account
boundary on your machines.

**A shared area is required** for the `file`/`s3` backends — a folder or an object store every node
can reach. `nooniend` removes that requirement: it replicates the shards directly between nodes.

## The three commands

One npm package, **`server-noonien`**, ships three commands (Node.js ≥ 24). Install it once and all
three land on your `PATH`:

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
[`docs/authentication.md`](https://github.com/sequico/server-noonien/blob/main/docs/authentication.md)). `server-noonien --help` and `--version` print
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
  Desktop), or add the `noonien` entry from [`docs/clients.md`](https://github.com/sequico/server-noonien/blob/main/docs/clients.md)
- **Cursor** — add the entry (or use the install link) from [`docs/clients.md`](https://github.com/sequico/server-noonien/blob/main/docs/clients.md)
- **VS Code** — add the entry (or use the CLI command) from [`docs/clients.md`](https://github.com/sequico/server-noonien/blob/main/docs/clients.md)
- **OpenCode** — add the block from [`docs/clients.md`](https://github.com/sequico/server-noonien/blob/main/docs/clients.md)

Client snippets for every supported client are in [`docs/clients.md`](https://github.com/sequico/server-noonien/blob/main/docs/clients.md). After
configuring a client, restart it, confirm the tools list and call `read_graph` as in
[Quick start](#quick-start); [sharing across machines](#share-across-machines) is the next step.
From a clone the command is `["node", "/path/to/server-noonien/dist/index.js"]`. Because the nine
drop-in tools keep the same names, inputs and outputs, you can replace the official server entry
with `server-noonien` without changing anything else.

### Migrating from the official server

Set `memoryFilePath` in the v2 `config.json` when starting the MCP server for the first time (a
legacy `MEMORY_FILE_PATH` environment variable is a first-start migration input only; see
[Configuration](#configuration)). If the current scope holds only this node's own one-off shards
(`<node>-import`, `<node>-restore`, `<node>-daemon`) and the file exists, the server imports the
official memory file into `<node>-import` as one atomic batch and records its hash in
`state/<node>/import.json`. A restart with the unchanged file is a no-op and the source file is
never modified. A base `<node>.jsonl` or any other user-authored shard blocks auto-import; in that
case run `noonien import <file>` manually. CLI reads stay read-only. See
[Getting started](https://github.com/sequico/server-noonien/blob/main/docs/getting-started.md#migrating-from-the-official-memory-server-or-1x).

### `noonien` — the maintenance CLI

Every command documents its options, output and examples with `noonien help <command>` or
`noonien <command> --help`. The complete reference is [`docs/cli.md`](https://github.com/sequico/server-noonien/blob/main/docs/cli.md).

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
`noonien upgrade`, and start both again; no shard move is needed. On the `file` backend `noonien
upgrade` takes the exclusive store lock and refuses while a server or daemon holds it; on the `s3`
and `memory` backends there is no lock, so stop all writers manually before running it. Deprecated
grouped and flat extension names stay callable. See [`docs/migration.md`](https://github.com/sequico/server-noonien/blob/main/docs/migration.md) for the
ordered procedure and mixed-version matrix, and [`docs/whatsnew_v2.md`](https://github.com/sequico/server-noonien/blob/main/docs/whatsnew_v2.md) for the
v2 overview.

## Capabilities

The server keeps the nine drop-in tools exact and adds:

- **Extension tools** — `find_memory`, `edit_memory`, `decide_memory`, `import_graph`,
  `export_graph` and `validate_memory`; deprecated grouped and flat aliases stay callable as
  unlisted names. See [MCP tools and resources](https://github.com/sequico/server-noonien/blob/main/docs/mcp-tools.md) and [Migration](https://github.com/sequico/server-noonien/blob/main/docs/migration.md).
- **Search and history** — BM25-ranked search with filters, matched observations, `snippets`,
  graph proximity and bounded fuzzy fallback; `asOf` reads, entity versions, `memory://diff`,
  historical search including deleted facts, and filtered change subscriptions.
- **Provenance and review** — observation `source` and `expiresAt`, confirmations, `review`,
  conflict inspection with `read_conflicts`, settlement with `decide_memory`, and conditional writes
  with structured refusals.
- **Safety and maintenance** — transactions with additive `tx` metadata, `dryRun` and
  `idempotencyKey`; `doctor`, `repair` with quarantine, `forget` with purge markers and
  acknowledgements across shards, replicas and blobs; active retention and strict content hygiene;
  scopes, canonical aliases and per-scope quotas.
- **Attachments** — content-addressed blobs replicated with the mesh, blob GC and `--with-blobs`
  export.
- **HTTP and operations** — Streamable HTTP on both protocol eras (`/mcp`, `/metrics`,
  `/admin/reload`), bearer auth with `memory:read`/`write`/`admin` scopes, tool profiles,
  compression, graceful drain, structured audit trail and `noonien audit`/`revert`.
- **Distributed operation and sealing** — verified compressed peer snapshots with resume and tail
  catch-up, blob replication by hash, AES-256-GCM sealing via `keyFile`, resumable `noonien reseal`,
  TLS/mTLS policy and certificate-CN validation, corruption detection and automatic replica re-pull.
- **Compatibility** — the nine drop-in tools stay exact, default-scope shards keep the legacy layout
  and the wire stays at protocol revision `1`, so v1 peers keep converging graph content; new
  metadata degrades on a v1 relay and is not automatically re-pulled if dropped. See
  [Migration](https://github.com/sequico/server-noonien/blob/main/docs/migration.md) for the mixed-version compatibility matrix.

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
[Getting started](https://github.com/sequico/server-noonien/blob/main/docs/getting-started.md#sharing-one-memory-across-machines) and
[Recipes](https://github.com/sequico/server-noonien/blob/main/docs/recipes.md).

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
`"daemon": { "peers": ["node2@node2.example:49778"] }`. Configure **one** discovery source:
`daemon.tailscale` (from `tailscale status`), `daemon.dnsSrv` (the `_nooniend._tcp` SRV records) or
`daemon.peers` (a static seed; one is enough, membership then self-propagates). A `node@host:port`
static seed names its node id explicitly and enters membership directly on the first discovery; a
bare address or a Tailscale/DNS-SRV candidate joins only once it answers `/info`, so a machine on the
network that does not run `nooniend` is never adopted. `daemon.advertise` is optional and defaults to
the listen host, or the hostname when listening on a wildcard address. All daemon fields and
defaults are in [`docs/configuration.md`](https://github.com/sequico/server-noonien/blob/main/docs/configuration.md#daemon).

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
  [`docs/protocol.md`](https://github.com/sequico/server-noonien/blob/main/docs/protocol.md)); a shard accepts only its own node's operations. mTLS uses
  per-peer certificates whose **common name is the node id**, so a peer may only push the shards it
  owns, while reads stay open to any authenticated peer for relay. `daemon.revoked` refuses nodes on
  every route; `daemon.departed` additionally discards a departed node's replica and lets collection
  proceed past it.
- **Observability.** `/metrics` exposes mesh, liveness, watermark and collection series (for example
  `noonien_gossip_frozen_elements`, `noonien_gossip_absent_seconds` and
  `noonien_gossip_unreached_peers`); `/health`, `/status`, `/peers`, `/sync` and `/graph` serve probes
  and diagnostics. Collection and routing mechanics are detailed in
  [`docs/concepts.md`](https://github.com/sequico/server-noonien/blob/main/docs/concepts.md#deletion-and-collection) and
  [`docs/plan.md`](https://github.com/sequico/server-noonien/blob/main/docs/plan.md#gossip-sync--nooniend).

#### Systemd user unit

For the `systemd --user` unit, the `Environment=NOONIEN_CONFIG_FILE` override and service health
checks, see [Getting started](https://github.com/sequico/server-noonien/blob/main/docs/getting-started.md#systemd-user-unit).

### The daemon HTTP API

`nooniend` serves a small HTTP/JSON API on `daemon.listen` (default `0.0.0.0:49778`). The full wire
contract — routes and payloads, operation format, protocol revision and capabilities, size limits
and the mTLS model — is specified in [`docs/protocol.md`](https://github.com/sequico/server-noonien/blob/main/docs/protocol.md).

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
[Configuration](#configuration) and [`docs/configuration.md`](https://github.com/sequico/server-noonien/blob/main/docs/configuration.md) for the
settings.

**What a shared area does not give you: a safe deletion.** `file`/`s3` share a graph; they cannot
say whether a peer holds a write it has not delivered yet, so without a daemon maintenance prunes
only and physical deletion happens only under the single-writer promise `gc: true`. Convergence is
delegated to the syncer; `noonien` neither verifies nor retransmits. The daemon replicates a
**directory**: `nooniend` refuses to run with
`backend: "s3"` or `"memory"`. See [Deletion and collection](#deletion-and-collection) and
[`docs/concepts.md`](https://github.com/sequico/server-noonien/blob/main/docs/concepts.md#deletion-and-collection).

### Choosing a transport

- **Same machine only** — leave the default (`file`, `dir: ~/.noonien`); nothing else needed.
- **Several machines, no storage to share** — run `nooniend` on each with `daemon.tailscale: true`
  (or one `daemon.peers` seed, or `daemon.dnsSrv`). Every daemon keeps replicas beside its own
  shard; no shared folder. See
  [Getting started](https://github.com/sequico/server-noonien/blob/main/docs/getting-started.md#peer-to-peer-with-nooniend).
- **An existing shared folder or bucket** — use `file` or `s3`; the syncer/bucket moves the shards
  and noonien folds them. See [Recipes](https://github.com/sequico/server-noonien/blob/main/docs/recipes.md).
- **Isolation by project or team** — select a scope with `scope` (and `daemon.scopes` on the
  daemon); scopes require mTLS certificate grants (an exact URI allowlist). See
  [Scopes](https://github.com/sequico/server-noonien/blob/main/docs/scopes.md).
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

`SIGHUP` or `POST /admin/reload` reapplies the reloadable subset — `profile`/`tools`, `limits.*`
and `hygiene`, HTTP `auth.*`/`allowedOrigins`/`behindProxy`/`allowInsecure`, and runtime policy
(`retention`, blob `maxBytes`/`mime`) — without a restart. Restart-only fields are `backend`, `dir`,
`nodeId`, `scope`, `s3`, `compactAfter`, `compactBytes`, `gc`, `keyFile`, `http.host`/`http.port`
and TLS settings; `daemon.*` is read only by `nooniend`, which has no reload. The complete
reference, defaults, reload behavior and v1 migration variables are in
[`docs/configuration.md`](https://github.com/sequico/server-noonien/blob/main/docs/configuration.md) and
[`docs/configuration-env.md`](https://github.com/sequico/server-noonien/blob/main/docs/configuration-env.md).

### First-start v1 settings migration

On the first v2 start (including `noonien upgrade`) an unversioned v1 config file and recognised v1
setting variables (`NOONIEN_*`, `NOONIEND_*`, `MEMORY_FILE_PATH`) are migrated automatically into
the v2 JSON with mode `0600`; an existing v1 config file is backed up as `<path>.v1.bak` (for
example `config.json.v1.bak`), while an environment-only migration writes the v2 file without a
backup. A v1 environment form therefore
works only as that first-start input:

```sh
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 NOONIEND_TAILSCALE=true nooniend
```

Once the v2 `config.json` exists, adding or changing those v1 setting variables does **nothing**:
they are ignored and reported by `status`/`doctor` as a migration hint. `NOONIEN_CONFIG_FILE`
remains the only runtime environment pointer selecting the settings file. Edit `config.json`
instead; see [Migration](https://github.com/sequico/server-noonien/blob/main/docs/migration.md#upgrading-the-cli-and-mcp-client).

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
`revert`. See [`docs/mcp-tools.md`](https://github.com/sequico/server-noonien/blob/main/docs/mcp-tools.md#preconditions-and-refusals).

`dir` and `nodeId` are shared by every command and are **local to each machine**, not a shared area:
the MCP server and the daemon share the same directory _on the same host_, and every machine keeps
its **own** copy of every shard. Peer-to-peer sync with `nooniend` needs **no shared folder or
bucket**; a shared area is only the alternative transport for `file`/`s3`.

A node id is a **single-writer shard**: exactly one server process should append to it at a time,
and a unique node id is a requirement the tool cannot check. The normal setup is one memory server
per machine; if you run several servers against the same store concurrently, give each its own
`nodeId`. See [`docs/concepts.md`](https://github.com/sequico/server-noonien/blob/main/docs/concepts.md#storage-reads-and-checkpoints) for the
single-writer guard and conflict behavior.

The `gc` setting (server, default off) and the daemon's `daemon.gc` (default on) are different
switches; with the `memory` backend nothing is shared, so the server collects regardless of `gc`.
S3 credentials come from the standard AWS chain (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
profiles, instance roles, …); the region comes from `s3.region` (default `us-east-1`).

Compaction runs from a timer, never from a write, and `noonien compact` runs the same compaction by
hand and also prunes every `*-import` shard. See [Compaction](#compaction) and
[`docs/concepts.md`](https://github.com/sequico/server-noonien/blob/main/docs/concepts.md#compaction-and-generations).

### Daemon configuration

The daemon needs **at least one discovery source** — `daemon.tailscale`, `daemon.dnsSrv` or
`daemon.peers` — to reach the mesh; the rest is optional. Run it behind a VPN or firewall and enable
mTLS — see [Security](#security). All daemon fields and defaults are in
[`docs/configuration.md`](https://github.com/sequico/server-noonien/blob/main/docs/configuration.md#daemon); `daemon.gc` is the gated collection and
`daemon.fanout > 0` excludes it, so the daemon refuses the combination.

**Listen port.** The daemon listens on port `49778` by default, chosen from the dynamic range
(49152–65535). The expected deployment is a private network — Tailscale or another VPN — with the
port reachable only over it, where every peer is configured with the same port rather than
discovering it. Set `daemon.listen` and `daemon.advertise` to match on every node while they are
mixed.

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
acknowledgement. Full model and rationale: [`docs/concepts.md`](https://github.com/sequico/server-noonien/blob/main/docs/concepts.md) and
[`docs/plan.md`](https://github.com/sequico/server-noonien/blob/main/docs/plan.md).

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
the write path (timer at startup and once a minute, with `compactBytes` default 8 MiB and
`compactAfter` default 1000 appended operations; `0` disables either signal) as a compare-and-swap
that re-reads and retries on a lost race, and a peer's own shard is never touched. Every compaction
stamps a `shard.compact` metadata operation (never a graph element) with a bumped `generation` and
the shard's durable high-water `seq`; peers replace a stale replica with the compacted shard via
`/shards` so every copy converges. `noonien compact` does the same by hand. See
[`docs/concepts.md`](https://github.com/sequico/server-noonien/blob/main/docs/concepts.md#compaction-and-generations).

### Deletion and collection

A delete writes a tombstone; the element stays hidden in the fold while the tombstone is latest.
Physical removal is allowed only when no peer can still hold a concurrent write that the tombstone
does not cover.

With `nooniend`, collection runs per element when the mesh is safe: shadowed operations are pruned,
then a surviving tombstone is dropped only when no retained off-mesh peer could causally contest
that element. Peer knowledge frontiers live in `.nooniend-peers.json`; a peer whose frontier
contains an operation this node lacks blocks collection, and a stable round must exchange with
every still-reachable retained peer. After `daemon.forgetAfter` seconds of silence (default 180
days) a peer is retired into a durable retired frontier or blanket without forfeiting its elements.
Only `daemon.revoked` and `daemon.departed` forfeit a peer's contribution; `departed` also discards
its replica, and both require mTLS identities. `daemon.fanout` and `daemon.gc` are mutually
exclusive because a sampled round cannot guarantee the stable live round.

Without the daemon, maintenance and `noonien compact` prune only; physical deletion requires the
operator's single-writer promise (`gc: true`), which is refused when another node's shard contradicts
it. Where a daemon owns the directory (`.nooniend-peers.json` present), the server and `noonien
compact` leave shard maintenance to the daemon. With the `memory` backend collection is immediate
because nothing is shared. See [Concepts](https://github.com/sequico/server-noonien/blob/main/docs/concepts.md#deletion-and-collection) for the full
per-element gate, retention and forfeiture model.

### Metrics

The daemon's `/metrics` exposes mesh, liveness, watermark and collection series (for example
`noonien_gossip_frozen_elements`, `noonien_gossip_unreached_peers` and
`noonien_gossip_rounds_total`) plus per-scope memory and scope gauges. The Streamable HTTP server
serves per-scope gauges, tool-call, MCP-server-creation and graph/log series on its own `/metrics`;
gossip series exist only on the daemon. See
[`docs/operations.md`](https://github.com/sequico/server-noonien/blob/main/docs/operations.md#health-and-metrics) for health signals, metric semantics
and the full list.

## Scale and cost

Replication is full: every node holds every shard, and each node's daemon caps the shards it holds
at 10,000. One graph is comfortable for an island of roughly 10–100 nodes; do not run 10,000 nodes
in one graph. Use `scopes` to partition by project, and see
[`docs/wayforward/v3.md`](https://github.com/sequico/server-noonien/blob/main/docs/wayforward/v3.md) for the forward plan beyond one island (partial
replication, snapshot publication, federation).

The measured report in [`docs/benchmark_v2.md`](https://github.com/sequico/server-noonien/blob/main/docs/benchmark_v2.md) covers the cost model,
single-host stress, four-node mesh latency, throughput, resilience, v2 feature validation,
limitations and comparison with the official server and hosted services. `npm run bench`
reproduces the budgeted cost model on the `file` backend.

Reads fold the log behind a checkpoint. The checkpoint bounds a current-state read by operations not
yet applied; historical and as-of reads, or a rebuilt or evicted checkpoint, fold the retained log.
It is flushed by maintenance and graceful shutdown rather than on every write, so a crash replays
the shard tail from the last checkpoint. To keep an island fast:

- Page reads with `limit`/`offset` and `observationLimit`; `find_nodes` returns only matched
  observations with optional `snippets`.
- Run `noonien compact`, or let the daemon compact shards to what the fold still needs.
- Use `scopes` to keep independent graphs separate.
- Watch `memory://health`, `noonien status --json`, `noonien doctor --json` and the
  `noonien_memory_*` gauges for shard, operation, fold-time and checkpoint cost.

## Tools

The MCP surface starts with the nine official tools, keeping their names, inputs, outputs and
messages exact. Extension tools add editing of entities, relations and observations, entity merge,
conflict inspection and settlement, change windows, BM25 search, graph-neighbourhood expansion and
whole-graph import/export/validation. `read_graph` and `search_nodes` also accept an optional page
and type filter; without them they return the complete result.

Each tool description states its contract, when to prefer it over a sibling, what it does when an
entity already exists, and how a batch fails. Every parameter is described as well. The complete
reference is [`docs/mcp-tools.md`](https://github.com/sequico/server-noonien/blob/main/docs/mcp-tools.md); agents can read the same surface in-band at
`memory://guide`.

| Tool                  | Does                                                                                                                                                                                                                                                                                                                                                    |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_entities`     | create multiple new entities in the knowledge graph                                                                                                                                                                                                                                                                                                     |
| `create_relations`    | create multiple new relations between entities (active voice)                                                                                                                                                                                                                                                                                           |
| `add_observations`    | add new observations to existing entities                                                                                                                                                                                                                                                                                                               |
| `delete_entities`     | delete entities and their associated relations                                                                                                                                                                                                                                                                                                          |
| `delete_observations` | delete specific observations from entities                                                                                                                                                                                                                                                                                                              |
| `delete_relations`    | delete multiple relations                                                                                                                                                                                                                                                                                                                               |
| `read_graph`          | read the entire knowledge graph                                                                                                                                                                                                                                                                                                                         |
| `search_nodes`        | search nodes by a query, matched against entity names, types and observation content                                                                                                                                                                                                                                                                    |
| `open_nodes`          | open specific nodes by their names                                                                                                                                                                                                                                                                                                                      |
| `find_memory`         | read via a required `action`: `find_nodes` (BM25-ranked word search with matched observations/snippets and bounded fuzzy fallback), `expand_nodes` (neighbourhood walk), `read_conflicts`, `read_history`, `read_changes`                                                                                                                               |
| `edit_memory`         | change what exists structurally via a required `action`: `update_entities`, `update_relations`, `set_observations`, `merge_entities`, `attach_blob` (content-addressed file from base64 data or existing hash), `delete_blob` (detach and delete when unreferenced); all actions accept `dryRun` and `idempotencyKey`, and write actions accept `batch` |
| `decide_memory`       | settle a contested element directly (`elements`, `dryRun`, `idempotencyKey`) with keep/drop and a fresh stamp                                                                                                                                                                                                                                           |
| `import_graph`        | bulk import a plain graph or reconcile an `export_graph` snapshot atomically, with `dryRun` and `idempotencyKey`; embedded blob bodies require `noonien restore`                                                                                                                                                                                        |
| `export_graph`        | build a portable versioned snapshot of the folded graph, replicated metadata and fold digest                                                                                                                                                                                                                                                            |
| `validate_memory`     | check structural problems, conflicts, missing blobs and optional entity/relation type allowlists without writing                                                                                                                                                                                                                                        |

The grouped extension tools (`find_memory`, `edit_memory`) and the standalone extension tools
(`decide_memory`, `import_graph`, `export_graph`, `validate_memory`) are the listed surface; the
deprecated grouped names (`noonien_find`, `noonien_edit`, `noonien_decide`) and the flat 1.x/2.0
names (`update_entities`, `find_nodes`, `set_observations`, `update_observations`,
`update_relations`, `resolve_conflict`, `attach_blob`, …) remain callable as unlisted aliases with
their legacy result shape, so existing clients keep working. See
[`docs/migration.md`](https://github.com/sequico/server-noonien/blob/main/docs/migration.md) for the alias mapping.

## Drop-in compatibility

The same nine tools ([Tools](#tools)) replace the official server entry without agent changes, and
extension tools stay invisible to clients written for the official server. `create_entities` returns
only what it created and reports skipped names with the official notice; `create_relations` reports
skipped relations the same way. The `initialize` result carries `instructions` naming the extension
tools and when to prefer them over `delete_*` + `create_*`; `memory://guide` carries the same
guidance in-band.

The server supports both protocol eras: `initialize` for legacy-era clients and `server/discover`
for modern-era clients (revision `2026-07-28`). Clients can subscribe to `memory://knowledge-graph`
(with `asOf`, `meta=1` and `attachments=1`) and to `memory://changes` (the last five minutes, or
`memory://changes{?since,until,entity,entityType,relation,node,limit,offset}`) and receive
`notifications/resources/updated` for matching mutations — through `resources/subscribe` on the
legacy era or `subscriptions/listen` on the modern era.

Entities are keyed by name, relations behave as sets, and observations follow the official server
2.2.4 behavior: `add_observations` ignores content already present and collapses repeated content
within one request, `create_entities` deduplicates repeated observations within an entity, and
deleting an observation removes every occurrence of that content. `delete_entities` also removes the
entity's observations and incident relations. Tombstones cover what the deleting node could see: an
observation added concurrently on another node survives, and reappears if the entity is created
again.

Edits are tombstones plus adds: `update_entities` renames or retypes an entity (a rename repoints
its observations and relations; a name collision is refused), `update_relations` changes type or
endpoints in place (endpoints must exist), and `merge_entities` unions observations and relations
into the target. `delete_blob` detaches attachment links and deletes bytes only when no reference
remains. `read_conflicts` lists elements written by more than one author and `decide_memory`
settles them. `import_graph` and `export_graph` move a whole graph or snapshot, `validate_memory`
checks structure and optional type allowlists, and a migration's additions live in its own
`<node>-import` shard (`noonien compact` prunes every `*-import` shard). `read_graph` and
`search_nodes` accept optional `limit`/`offset` (and `search_nodes` an `entityType` filter); the
three official reads take `observationLimit` and return `observationCount`. Deprecated legacy names
stay callable as unlisted aliases. See [`docs/mcp-tools.md`](https://github.com/sequico/server-noonien/blob/main/docs/mcp-tools.md) for complete
contracts and examples.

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
[`docs/mcp-tools.md`](https://github.com/sequico/server-noonien/blob/main/docs/mcp-tools.md#resources).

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
- **Reporting a vulnerability.** Do not open a public issue — see [`SECURITY.md`](https://github.com/sequico/server-noonien/blob/main/SECURITY.md).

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

See [`CONTRIBUTING.md`](https://github.com/sequico/server-noonien/blob/main/CONTRIBUTING.md) for the workflow and the ground rules.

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

The full map by audience and reading level is [`docs/README.md`](https://github.com/sequico/server-noonien/blob/main/docs/README.md). Key entry points:

- [Getting started](https://github.com/sequico/server-noonien/blob/main/docs/getting-started.md) — install, connect a client, first tool calls and
  sharing across machines.
- [Client setup](https://github.com/sequico/server-noonien/blob/main/docs/clients.md) — configuration snippets for every supported client and
  `noonien setup`.
- [MCP tools and resources](https://github.com/sequico/server-noonien/blob/main/docs/mcp-tools.md) — every tool, action, resource, protocol and
  HTTP-surface feature with examples.
- [Configuration](https://github.com/sequico/server-noonien/blob/main/docs/configuration.md) and
  [legacy environment migration](https://github.com/sequico/server-noonien/blob/main/docs/configuration-env.md) — the versioned JSON settings reference
  and v1 variables.
- [CLI reference](https://github.com/sequico/server-noonien/blob/main/docs/cli.md) and [Operations](https://github.com/sequico/server-noonien/blob/main/docs/operations.md) — all commands, backups,
  retention, health, repair and quotas.
- [Concepts](https://github.com/sequico/server-noonien/blob/main/docs/concepts.md), [Wire protocol](https://github.com/sequico/server-noonien/blob/main/docs/protocol.md) and
  [Architecture plan](https://github.com/sequico/server-noonien/blob/main/docs/plan.md) — the CRDT model, collection gate, `nooniend` protocol and design
  decisions.
- [Migration](https://github.com/sequico/server-noonien/blob/main/docs/migration.md) — upgrading from 1.x and the mixed-version compatibility matrix.
- [What's new in v2](https://github.com/sequico/server-noonien/blob/main/docs/whatsnew_v2.md), [Benchmark report](https://github.com/sequico/server-noonien/blob/main/docs/benchmark_v2.md),
  [3.0 plan](https://github.com/sequico/server-noonien/blob/main/docs/wayforward/v3.md) and [Technical report](https://github.com/sequico/server-noonien/blob/main/docs/paper.md).
- [Contributing](https://github.com/sequico/server-noonien/blob/main/CONTRIBUTING.md), [Security](https://github.com/sequico/server-noonien/blob/main/SECURITY.md),
  [Code of conduct](https://github.com/sequico/server-noonien/blob/main/CODE_OF_CONDUCT.md), [AGENTS.md](https://github.com/sequico/server-noonien/blob/main/AGENTS.md) and
  [GitHub Discussions](https://github.com/sequico/server-noonien/discussions).

## License & Disclaimer

The source code is licensed under the [Mozilla Public License 2.0 (MPL-2.0)](https://github.com/sequico/server-noonien/blob/main/LICENSE). The report
[`docs/paper.md`](https://github.com/sequico/server-noonien/blob/main/docs/paper.md) is © Sequi Company and licensed under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/); see [`NOTICE`](https://github.com/sequico/server-noonien/blob/main/NOTICE).

This software is provided "as is", without warranties or conditions of any kind. Issues are handled
on a best-effort, voluntary basis. No commercial support, maintenance guarantee or uptime commitment
is offered.

## Support

Community support is best-effort through [GitHub Discussions](https://github.com/sequico/server-noonien/discussions)
and issue reports. Organizations that want to fund maintenance can
[sponsor the project on GitHub](https://github.com/sponsors/sequico).
