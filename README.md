<p align="center"><img src="assets/icon.png" width="112" alt="server-noonien"></p>

# server-noonien

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-sequico-server-noonien-bec1b41c/badge.svg)](https://www.tensorblock.co/mcp/servers/github-sequico-server-noonien-bec1b41c)

[![CI](https://github.com/sequico/server-noonien/actions/workflows/ci.yml/badge.svg)](https://github.com/sequico/server-noonien/actions/workflows/ci.yml)
[![CodeQL](https://github.com/sequico/server-noonien/actions/workflows/codeql.yml/badge.svg)](https://github.com/sequico/server-noonien/actions/workflows/codeql.yml)
[![Glama](https://glama.ai/mcp/servers/sequico/server-noonien/badges/score.svg)](https://glama.ai/mcp/servers/sequico/server-noonien)
[![mcprush](https://mcprush.com/badge/server-noonien-mcp/card.svg)](https://mcprush.com/sequico/server-noonien-mcp)
[![npm
version](https://img.shields.io/npm/v/server-noonien.svg)](https://www.npmjs.com/package/server-noonien)
[![License: MPL 2.0](https://img.shields.io/badge/license-MPL--2.0-blue.svg)](LICENSE) [![Node ≥
24](https://img.shields.io/badge/node-%E2%89%A524-brightgreen.svg)](https://nodejs.org)

**Shared, serverless, conflict-free memory for AI agents — with peer-to-peer sync.**

`server-noonien` is a drop-in replacement for the official
[`@modelcontextprotocol/server-memory`](https://github.com/modelcontextprotocol/servers/tree/main/src/memory)
knowledge graph — the same entities, observations and relations — that **converges across machines**
with no central server, no database and no merge conflicts.

Its headline feature is **peer-to-peer sync**: the `nooniend` daemon replicates each node's shards
directly to the others, so several machines share one memory with **no shared folder** — only IP
reachability over a VPN or a LAN.

## Quick start

```sh
npm install -g server-noonien      # Node.js >= 24 (baseline Node 26)
noonien setup --dry-run            # detect an MCP client and preview its config entry
noonien setup                      # write the entry (keeps a .bak and prints the diff)
```

The MCP client spawns `server-noonien` over stdio; `server-noonien --transport
streamable-http` serves the same memory at `/mcp` with optional bearer
authentication. Every binary is self-documenting: `server-noonien --help`,
`noonien help <command>` (or `noonien <command> --help`) and `nooniend --help`;
an MCP agent also gets `initialize.instructions`, the full tool/action schemas
with descriptions and the self-contained `memory://guide` resource.

- **New here?** [Getting started](docs/getting-started.md) takes one machine to a working memory and a mesh in steps.
- **New to 2.0?** [What's new in 2.0](docs/whats-new-2.0.md) highlights scopes, attachments, history/provenance, retrieval, transactions, deletion, security, settings migration and adoption; [Migration](docs/migration.md) covers upgrading from 1.x.
- **Using the tools?** [MCP tools and resources](docs/mcp-tools.md) documents every tool, action, resource and example.
- **Running maintenance?** [CLI reference](docs/cli.md) covers all three commands, and [Operations](docs/operations.md) covers backups, retention and health.
- **All documents, by audience and level:** [docs/README.md](docs/README.md).

## Table of contents

- [Quick start](#quick-start)
- [Why server-noonien](#why-server-noonien)
  - [The problem](#the-problem)
  - [How server-noonien solves it](#how-server-noonien-solves-it)
- [Demo](#demo)
- [Comparison](#comparison)
- [The three commands](#the-three-commands)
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
- [Security](#security)
- [Development](#development)
- [Why the name `noonien`?](#why-the-name-noonien)
- [Documentation](#documentation)
- [License & Disclaimer](#license--disclaimer)
  - [Support the Project](#-support-the-project-passive-monetization)

## Why server-noonien

### The problem

Agent memory today is local, and the official memory server is a single JSONL file that every
mutation reads and rewrites in full. That breaks the moment you have more than one machine:

- **It lives on one host.** Switch machine and your agent has forgotten everything.
- **Sharing it over a synced folder loses writes.** The server serializes mutations _in-process
  only_: two hosts each load the whole graph, mutate their own copy and write it back, so the last
  write silently discards the other's — and the sync tool forks the file into conflict copies
  instead of merging it.
- **The alternatives want a server, a database or a cloud.** The mainstream "shared memory" products
  are something you have to host, or they ship your memory off your machines.

### How server-noonien solves it

`server-noonien` removes the shared file and the central server at the root, and keeps the drop-in
tool surface:

- **Every node keeps its own memory.** Each machine writes only its own append-only shard
  (`<node>.jsonl`); a shard has a single writer by design, so no two servers ever write the same
  file and noonien itself never forks one — a shared area's syncer still can, and a conflict copy is
  just another shard to fold.
- **Shards merge, they do not overwrite.** The graph is a CRDT — an **LWW-Element-Set** ordered by
  `(HLC, node, sequence)` — whose merge is idempotent, commutative, associative and convergent. Any
  two machines that have seen the same operations hold the **identical** graph, in any order, so
  there is no "last write wins" data loss.
- **No shared area, no central server.** The shards travel **directly between machines** with the
  `nooniend` daemon — only IP reachability, over a VPN or a LAN — so several machines share one
  memory with **no shared folder** and **no service to host**. Prefer a folder or a bucket you
  already have? `file` and `s3` work too: the transport is a choice, not a lock-in.
- **Local-first and offline-friendly.** Every node reads and writes its own node-owned shard through
  the configured backend (local directory by default, bucket on `s3`, or in-process `memory`) and
  keeps a full replica of the shards it can see, so it keeps working offline; the mesh reconverges
  when the network returns.
- **Drop-in for the official server.** The same nine tools, inputs and outputs, so it slots under
  the `memory` server name with no agent changes — plus the extension tools under
  [Tools](#tools), the operations the official nine have no equivalent for.

## Demo

Two nodes write only their own shards; one read folds them into one graph — conflict-free, with no
shared write and no merge conflicts. The recording runs the shipped CLI and shows health and
verified backup alongside the fold:

![Two nodes writing separate shards, then one read folding them into one graph; health and verified backup](docs/demo.gif)

Each node keeps writing only its own `<node>.jsonl`; replace the shared folder with the `s3` backend
or remove it altogether with `nooniend` ([Share across machines](#share-across-machines)).

## Comparison

`server-noonien` vs the official memory server vs hosted memory services:

|                                | `server-noonien`                                                | Official `server-memory`              | Hosted memory services |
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

One npm package, **`server-noonien`**, ships **three commands** (Node.js **≥ 24**; the project baseline is Node 26). Install it once
and all three land on your `PATH`:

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
node dist/noonien.js   # noonien    — the maintenance CLI
node dist/gossip.js     # nooniend   — the replication daemon
```

### `server-noonien` — the MCP server

The entry every MCP client uses. With **no argument** (or `serve`) it speaks MCP over **stdio**, so
the client spawns it and it lives for the session; `--transport streamable-http` serves the same
memory and tools over HTTP (`/mcp`, `/metrics`, `/admin/reload`)
with optional bearer authentication (single token or token file) and tool profiles (see
[`docs/authentication.md`](docs/authentication.md)). `server-noonien --help` and `--version` print
the surface summary and version; the in-band `memory://guide` resource carries workflows and
examples for agents:

```sh
npx -y server-noonien                          # the stdio command the client runs
npx -y server-noonien --transport streamable-http
claude mcp add memory -- npx -y server-noonien # register it with Claude Code as the `memory` server
```

Install it in a client:

- **Every supported client** — `noonien setup` detects Claude Desktop, Claude Code, Cursor, VS Code,
  Zed, Windsurf or OpenCode, adds the `noonien` entry, backs up the configuration and prints the
  diff (`--dry-run` previews, `--force` overwrites, `--print` emits a snippet).
- **Claude Code** — `claude mcp add memory -- npx -y server-noonien`
- **Claude Desktop** — install the `.mcpb` bundle from
  [Releases](https://github.com/sequico/server-noonien/releases/latest) (drag it into Claude
  Desktop), or add the `noonien` entry from [`docs/clients.md`](docs/clients.md)
- **Cursor** — add the entry (or use the install link) from [`docs/clients.md`](docs/clients.md)
- **VS Code** — add the entry (or use the CLI command) from [`docs/clients.md`](docs/clients.md)
- **OpenCode** — add the block from [`docs/clients.md`](docs/clients.md)

The one copy of every client snippet lives in [`docs/clients.md`](docs/clients.md); point your client
at it and it works on one machine out of the box, and [sharing across
machines](#share-across-machines) is the next step. From a clone the command is
`["node", "/path/to/server-noonien/dist/index.js"]`. Because the nine drop-in tools keep the same
names, inputs and outputs, you can replace the `memory` server entry with `server-noonien` and change
nothing else.

### Migrating from the official server

Set `memoryFilePath` in the v2 settings file when starting the MCP server for the first time (a
legacy `MEMORY_FILE_PATH` environment variable is a first-start migration input): if the current
scope is empty (or holds only this node's own one-off shards) and the file exists, the server imports
the official memory file into its `<node>-import` shard as one atomic batch and records the file's
hash in `state/<node>/import.json`. A restart with the unchanged file is a no-op, the source file is never
modified, and a scope holding another node's shard is never auto-imported. The CLI reads stay
read-only.

### `noonien` — the maintenance CLI

| Command                                   | Does                                                                                                                                                                                                                                                                                                              |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `noonien serve`                           | run the MCP memory server over stdio (the same as `server-noonien`)                                                                                                                                                                                                                                               |
| `noonien import <file>`                   | import an official `server-memory` JSONL file (writes its own `<node>-import` shard, so it runs online)                                                                                                                                                                                                           |
| `noonien setup`                           | add the `noonien` entry to a detected MCP client configuration (`--dry-run`, `--force`, `--print`, `--client <id>`)                                                                                                                                                                                               |
| `noonien export [--out <dir> --keep <n>]` | print a versioned snapshot JSON to stdout, or write a dated one (`--format json\|md`, `--verify`, `--with-blobs`, `--dry-run`) and delete the oldest beyond `n` (7 by default, `0` keeps every one); a snapshot never clobbers another                                                                            |
| `noonien compact`                         | maintain this node's shard now — prune shadowed operations and, only where it is safe, physically delete its tombstones (the server's own rule: `gc`; a daemon that owns the directory keeps the whole view and the shard) — and prune **every** `*-import` shard the directory holds                             |
| `noonien stats`                           | count the graph, name the largest entities and list what has not been touched in 90 days; `--health` prints the health summary, `--health --json` returns stats plus health and `--json` emits the stats object                                                                                                   |
| `noonien review`                          | list expired/unconfirmed facts and contested elements (`--days`, `--json`)                                                                                                                                                                                                                                        |
| `noonien doctor`                          | verify the store — parse errors, torn lines, orphan relations, unmoved shards, incomplete transactions, idempotency conflicts, hygiene and migration hints — and exit 1 on parse errors, torn lines, orphan relations, incomplete transactions or idempotency conflicts (`--json`). Read-only: it repairs nothing |
| `noonien restore <file>`                  | restore a versioned JSON snapshot into `<node>-restore` (`--dry-run`)                                                                                                                                                                                                                                             |
| `noonien forget <target…>`                | plan or `--apply` verified deletion, and inspect marker/ack status with `--status`                                                                                                                                                                                                                                |
| `noonien verify-backup <file>`            | verify a JSON snapshot by restoring it into a temporary store (`--json`); Markdown is refused                                                                                                                                                                                                                     |
| `noonien repair`                          | quarantine corrupt authored-shard lines and rewrite cleanly; `--pull-replicas` re-pulls corrupt foreign replicas (`--json`)                                                                                                                                                                                       |
| `noonien alias add\|remove\|list`         | manage canonical aliases around retired names                                                                                                                                                                                                                                                                     |
| `noonien audit`                           | export the operation audit trail (`--since`, `--session`, `--json`)                                                                                                                                                                                                                                               |
| `noonien revert`                          | dry-run or `--apply` revert an entity (`--entity --to <version\|ISO>`) or session (`--session [--node]`)                                                                                                                                                                                                          |
| `noonien status [--entity <name>]`        | show store, mesh `/sync` health and entity reachability (`--json`)                                                                                                                                                                                                                                                |
| `noonien upgrade [--check]`               | validate/upgrade the scope layout, create the scope container and write the default config file when missing (`--check` reports without writing store data, containers or a starter config; the first-start v1 settings migration still writes the config file once)                                              |
| `noonien reseal --new-key-file <path>`    | seal a plaintext store or rotate the encryption key over every shard, object and daemon peer-knowledge file (resumable, exclusive lock on `file`)                                                                                                                                                                 |
| `noonien quota` / `noonien blob`          | per-scope quota usage, and `blob get\|list\|gc` content-addressed blobs                                                                                                                                                                                                                                           |
| `noonien help [command]`                  | list the commands or print detailed help and examples for one command (`noonien <command> --help`); `noonien --version` prints the version                                                                                                                                                                        |

### `nooniend` — the daemon

A long-lived service, **one per machine**, that replicates the shard directory peer to peer. With
no arguments it starts; `nooniend --help` prints every setting, discovery rule, route group and TLS
option, and `nooniend --version` prints the version. It is configured through the shared `dir` and
`nodeId` fields plus the `daemon` section of the versioned JSON settings file (`version: 2`); v1
`NOONIEN_*`, `NOONIEND_*` and `MEMORY_FILE_PATH` variables are migrated on first start and ignored
afterwards. See
[Peer to peer](#peer-to-peer--nooniend-recommended) for the setup.

## Capabilities

The server keeps the nine drop-in tools exact and adds, always available unless explicitly noted
as opt-in:

- **Grouped extension tools** — `noonien_find` (`find_nodes`, `expand_nodes`, `read_conflicts`,
  `read_history`, `read_changes`), `noonien_edit` (`update_entities`, `update_observations`,
  `update_relations`, `set_observations`, `merge_entities`, `attach_blob`) and `noonien_decide`
  (`resolve_conflict`). The surviving 1.x flat extension names and the pre-grouping 2.0
  `attach_blob` alias remain callable as deprecated unlisted aliases with their legacy result shape
  (see [Migration](docs/migration.md) for removed 1.x additions such as `find_duplicates`).
- **MCP-native surface and in-band guidance** — progress notifications, request/era-aware logging
  notifications, and the self-contained `memory://guide` field guide carrying workflows, limits
  and examples beside `memory://health`, `memory://quota` and `memory://changes`.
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
  `doctor --json`, conditional
  writes (`version` preconditions, structured refusals), `forget` with purge markers/acks across
  shards, replicas and blobs, active retention (`retention: "enforce"`) and content hygiene
  (`hygiene: "strict"`).
- **Scopes, quota and aliases** — `scope` with the `scopes/<name>/` layout, certificate scope
  grants and per-scope quotas; canonical retired-name aliases on rename/merge.
- **Attachments and blobs** — content-addressed attachments replicated with the mesh, blob GC grace
  period and `--with-blobs` export bundling.
- **HTTP and operational surface** — Streamable HTTP on both protocol eras (`/mcp`, `/metrics`,
  `/admin/reload`), bearer auth (static token or mode-0600 token file) with
  `memory:read`/`write`/`admin` scopes, least-privilege tool profiles with admin reload, gzip/brotli
  compression for large JSON responses, graceful drain, per-peer limits and byte budgets, structured
  audit trail, actor/session envelopes and `noonien audit`/`revert`.
- **Distributed operation** — verified compressed peer snapshots with byte-range resume and tail
  catch-up, blob replication by hash, optional AES-256-GCM sealing bound to key, location and
  scope (`keyFile`, file or `keyring:<name>`) with resumable `noonien reseal`, TLS minimum/cipher
  policy and certificate-CN validation, corruption detection with automatic replica re-pull, and the
  `noonien upgrade` layout validation.
- **SDK** — the standalone `@sequico/noonien-htclient` typed HTTP and in-process SDK
  (`packages/client`).
- **Compatibility** — the nine drop-in tools stay exact, default-scope shards keep the legacy store
  layout and the wire stays at protocol revision `1`, so v1 peers keep converging graph content; new
  metadata degrades on a v1 relay and is replicated among v2 peers, but a dropped operation or
  stripped envelope field is not automatically re-pulled. Surviving deprecated 1.x extension aliases
  and the pre-grouping 2.0 `attach_blob` alias stay callable but unlisted — see
  [`docs/migration.md`](docs/migration.md) for the removed 1.x additions.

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

Every node needs a unique `nodeId`. Steps and troubleshooting for each transport are in
[Getting started](docs/getting-started.md#sharing-one-memory-across-machines) and
[Recipes](docs/recipes.md). Command examples using v1 setting variables (`NOONIEN_*`, `NOONIEND_*`,
`MEMORY_FILE_PATH`) are first-start migration inputs; on an existing v2 install set the matching
JSON fields instead.

### Peer to peer — `nooniend` (recommended)

**The recommended way to share one memory across machines with no shared storage.** `nooniend` is a
long-lived daemon that replicates the local shard directory **peer to peer**. It only needs IP
reachability, so it runs over any VPN (WireGuard, Tailscale, OpenVPN, Netbird, ZeroTier, …) or a
plain LAN.

Give each machine a **unique** node id and run one `nooniend` per machine. Every daemon keeps a
full replica of the others' shards beside its own, in the same local directory the MCP server uses —
no shared folder required:

```sh
# on a tailnet
NOONIEN_DIR=~/.noonien \
NOONIEND_TAILSCALE=true \
nooniend

# or, with no self-listing underlay, seed one reachable peer
NOONIEN_DIR=~/.noonien \
NOONIEND_PEERS=node1.example:49778 \
nooniend
```

The peers **find each other** — you never list the machines. Configure **one** discovery source:
`daemon.tailscale` (from `tailscale status`), `daemon.dnsSrv` (the `_nooniend._tcp` SRV records),
or `daemon.peers` (a static seed; one is enough, membership then self-propagates).
A `node@host:port` static seed names its node id explicitly and enters membership directly on the
first discovery; a bare address or a Tailscale/DNS-SRV candidate joins only once it answers
`/info`, so a machine on the network that does not run `nooniend` is never adopted.
`daemon.advertise` is optional and defaults to the listen host, or the hostname when listening on a
wildcard address.

How it behaves:

- **Never authors graph operations.** The MCP server writes graph operations to its own base
  `<node>.jsonl` (with first-start auto-import in `<node>-import`), while `<node>-daemon` holds the
  live purge/acknowledgement metadata written by the server, CLI and daemon (explicit `forget`,
  pending-marker application and enforced retention); no node writes another node's shard. The
  daemon keeps replicas of the peers' shards and only ever pushes its own shards — the base shard
  and its one-off `-import`, `-restore` and `-daemon` shards — so the single-writer rule holds. It
  also restores its own shards from a peer's replica when the local copy is behind.
- **Push on change + periodic anti-entropy.** On a local change (`daemon.push`) and every
  `daemon.interval` seconds it compares the per-shard high-water `seq` and moves the delta in
  whichever direction is behind. Operations are idempotent, so delivery may be best-effort — no
  consensus, no ordering, only eventual completeness.
- **Scales past a full mesh.** By default it contacts **every** peer; `daemon.fanout` caps that
  to a random subset per round — which **excludes tombstone collection**, because a reachable peer
  the round did not sample suspends it, so the daemon refuses that combination — and at or above
  `daemon.digestMinShards` it reconciles through a fixed-size digest instead of the full shard list
  (with `daemon.channels` moving membership onto its own channel). A small mesh keeps
  behaving exactly like a full mesh, and a peer without the digest capability falls back to the
  plain list, so a mixed mesh never breaks.
- **Relays.** A node serves every replica it holds, so an offline node keeps converging through any
  peer that has its shard.
- **Discovery and membership.** Bootstrap adapters (Tailscale, DNS SRV, a static seed) return
  **candidates**; the peer set then gossips itself. A static `node@host:port` seed is explicit intent
  and enters membership directly; a **bare address** (a Tailscale or DNS-SRV candidate) joins only
  once it answers `/info`, and its id comes from that answer — never from the discovery source — so a
  device that does not run `nooniend` is never a member and never blocks collection. A node that
  comes up is adopted on its next probe, and the sources are re-read every
  `daemon.discoverInterval` seconds, so a joiner is found without a restart. Liveness comes from the exchange results — suspect
  after `daemon.suspectAfter` failures, dead after `daemon.deadAfter`, retried after
  `daemon.deadRetry`, and forgotten after `daemon.membershipTtl`. A peer that reaches this
  node with a **client certificate** naming it is marked alive at once, so it is re-engaged without
  waiting out `daemon.deadRetry`; a request header alone never does, because any host that can
  open a socket can send one, and reviving on a claim would keep a dead member reachable for ever —
  and hold collection open with it. A caller that is **not** a peer yet is never adopted from its headers: nothing it
  sends becomes membership, and its id is never taken on trust. It is offered as a discovery candidate
  instead — the host the request came from, the port it announces — and the daemon confirms it on
  `/info`, exactly like a Tailscale or DNS candidate. That is how a statically-seeded joiner is
  discovered by the seeds it reached, within a round, and why an address announced for a _different_
  host is never even probed. A node's own entry is authoritative; an address that serves a different
  node is dropped.
- **Wire and security.** A small HTTP/JSON service bound to `daemon.listen` (the full wire contract
  is in [`docs/protocol.md`](docs/protocol.md)); a shard accepts only its own node's operations. mTLS with
  per-peer certificates: the certificate's **common name is the node id**, so a peer may only push
  the shards it owns, while reads stay open to any authenticated peer — which is what lets a node
  relay. `daemon.revoked` refuses specific nodes on every route; `daemon.departed`
  additionally discards a departed node's replica and lets collection proceed past it.
- **Observability.** Prometheus metrics — liveness, peer health, the stable watermark and, for
  collection, how long each peer has been away (`noonien_gossip_absent_seconds`) and how many
  deleted elements are frozen (`noonien_gossip_frozen_elements`) — plus a per-shard stable
  watermark (the minimum high-water mark reached on every contactable peer, a conservative
  causal-stability bound), and status and graph routes for probes and operators — see [The daemon
HTTP API](#the-daemon-http-api).

Under systemd, a user unit:

```ini
[Unit]
Description=nooniend — peer-to-peer shard replication
After=network-online.target

[Service]
ExecStart=%h/.local/bin/nooniend
Restart=on-failure

[Install]
WantedBy=default.target
```

`nooniend` reads the default v2 settings file (`$XDG_CONFIG_HOME/noonien/config.json`, falling
back to `~/.config/noonien/config.json`); to point the service at another file, set
`Environment=NOONIEN_CONFIG_FILE=/path/to/config.json` in `[Service]` — the only runtime
environment pointer.

### The daemon HTTP API

`nooniend` serves a small HTTP/JSON API on `daemon.listen` (default `0.0.0.0:49778`). The full wire
contract — routes and payloads, the operation format, the protocol revision and capabilities, the
size limits and the mTLS model — is specified in [`docs/protocol.md`](docs/protocol.md).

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
_same_ area and each node's shard reaches the others:

```sh
NOONIEN_BACKEND=file NOONIEN_DIR=/srv/noonien-shared NOONIEN_NODE_ID=node1 server-noonien
# or
NOONIEN_BACKEND=s3 NOONIEN_S3_BUCKET=my-bucket NOONIEN_NODE_ID=node1 server-noonien
```

- **`file`** — shards are `*.jsonl` files in `dir`; point it at a folder replicated by
  Syncthing, Dropbox, a git working tree or a shared mount.
- **`s3`** — one object per shard, written with conditional writes retried on contention, waiting
  the same budget the `file` backend gives a lock, so a competing writer on one node id costs a wait
  rather than a failed write; uses
  `@aws-sdk/client-s3` (an optional dependency, loaded only when selected). Conditional writes need
  a store that honours `If-Match`/`If-None-Match` on `PutObject` (AWS S3, Cloudflare R2, MinIO do);
  a store that ignores them is not supported, and a conditional _write_ carrying an ETag the store
  cannot use — none, or a multipart one — is refused rather than guarded by a token that can never
  match. Reading is not conditional: a shard object with a multipart ETag reads and stats normally.
  An object store has no append, so **every
  mutation rewrites the whole shard object** (read-modify-write): correct, but O(shard size) per
  write.

The **`memory`** backend keeps shards in process only — for tests and throwaway sessions. See
[Configuration](#configuration) for the settings.

**What a shared area does not give you: a safe deletion.** `file`/`s3` share a graph; they cannot
say whether a peer holds a write it has not delivered yet. So without a daemon the maintenance
**prunes only**, and a physical deletion happens only where the operator declares the directory
written by this node alone (`gc: true`) — see [Deletion and
collection](#deletion-and-collection). Convergence is delegated to the syncer as well: noonien
neither verifies nor retransmits, so latency and conflict copies are the syncer's business, and a
conflict copy is just another shard to fold. And the daemon replicates a **directory**: `nooniend`
refuses to run with `backend: "s3"` (or `"memory"`), where it would replicate a local folder the
server never uses.

### Choosing a transport

- **Same machine only** — leave the default (`file`, `dir: ~/.noonien`); nothing else needed.
- **Several machines, no storage to share** — run `nooniend` on each with `daemon.tailscale: true`
  (or one `daemon.peers` seed, or `daemon.dnsSrv`). Every daemon keeps replicas beside its own
  shard; no shared folder. See [Getting started](docs/getting-started.md#peer-to-peer-with-nooniend).
- **An existing shared folder or bucket** — use `file` or `s3`; the syncer/bucket moves the shards
  and noonien folds them. See [Recipes](docs/recipes.md).
- **Isolation by project or team** — select a scope with `scope` (and `daemon.scopes` on the
  daemon); scopes require mTLS certificate grants (an exact URI allowlist). See
  [Scopes](docs/scopes.md).

Set `dir` and `nodeId` identically for the MCP server and the daemon on a machine.
A wrong port on one node makes it unreachable: use the same mesh port everywhere.

## Configuration

Settings live in one JSON configuration file — `$NOONIEN_CONFIG_FILE`, or
`$XDG_CONFIG_HOME/noonien/config.json` (`~/.config/noonien/config.json`) — with the `version: 2`
marker, grouped by area (`nodeId`, `dir`, `limits`, `auth`, `http`, `blobs`,
`daemon`, ...). It is the single runtime settings source: CLI operation flags override the JSON
file, and v1 setting environment variables are migration inputs only. On the first v2 start (or
`noonien upgrade`) v1 config/env settings are migrated automatically into the v2 JSON with mode
`0600`; an existing v1 config file is backed up as `.v1.bak`, while an environment-only migration
writes the v2 file without a backup. Afterwards v1 environment variables are ignored and reported by
`status`/`doctor` as a migration hint. `SIGHUP` or `POST /admin/reload` reapplies the reloadable
subset (profile, limits/hygiene, HTTP auth/origin policy and runtime policy) without a restart. The
complete reference, defaults, reloadable fields and v1 migration variables are in
[`docs/configuration.md`](docs/configuration.md) and
[`docs/configuration-env.md`](docs/configuration-env.md).

Every v2 write goes through the shared write path. A single operation is committed as one ordinary
operation; a write that produces two or more operations is a **transaction** — one closed append
batch on the author's shard with additive `tx` metadata, applied all-or-nothing by v2 peers and
degraded to ordinary CRDT operations by v1. Extension write actions accept a preview `dryRun` and
an actor/scope-scoped `idempotencyKey`; HTTP extension write calls accept
`Idempotency-Key`/`X-Idempotency-Key` and `X-Dry-Run` headers, while official tools ignore them.
CLI flags are `--dry-run` on the commands that document it and
`--idempotency-key` on `restore`, `revert` and `alias add/remove` (other commands refuse it).
Retries with the same payload return the stored result, a different payload with the same key is
refused, and concurrent cross-node same-key writes converge on the canonical LWW record with the
loser visible in `doctor`/`read_conflicts` for `revert`. The nine official MCP tools keep their
exact names, inputs and outputs.

`dir` and `nodeId` are shared by every command. They are **local to each machine**,
not a shared area: the MCP server and the daemon share the same directory _on the same host_, and
every machine keeps its **own** copy of every shard. Peer-to-peer sync with `nooniend` needs **no
shared folder or bucket**; a shared area is only the alternative transport for `file`/`s3`.

A node id is a **single-writer shard**: exactly one server process should append to it at a time.
The normal setup is one memory server per machine; if you run several servers against the same store
concurrently, give each its own `nodeId`. The tool does not enforce this, and it does not
have to be silent about it: an append carries the shard state the writer derived its sequence
numbers from, so a second writer is refused and re-derives instead of spending a sequence already
spent — both operations land, on their own sequences, and every peer receives both. Two writers that
land on the same millisecond still produce operations with the same id, which a read **fails
loudly** on. A unique node id is still a requirement, not something the tool can check.

The `gc` setting (server, default off) and the daemon's `daemon.gc` (default on) are different
switches; with the `memory` backend nothing is shared, so the server collects regardless of `gc`.

S3 credentials come from the standard AWS chain (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
profiles, instance roles, …); the region comes from `s3.region` (default `us-east-1`).

The local shard is compacted from a **timer**, never from a write: the server asks at startup
(because a session may close before the timer fires) and then once a minute, and a pass runs when the
shard has grown by `compactBytes` (default 8 MiB) or `compactAfter` operations have
been appended (default `1000`; `0` disables either signal). A mutation only counts itself, so no write
waits behind a rewrite; a pass that fails to win the compare-and-swap doubles its wait instead of
retrying on every mutation. The rewrite is a compare-and-swap against the content it read, and a
concurrent write — an append, or the `nooniend` daemon recovering the shard — makes it re-read and
retry, so nothing is ever lost; `noonien compact` runs the same compaction by hand. `noonien
import` authors its own `<node>-import` shard, so it too can run while the node's server is live,
re-importing is idempotent, and it prunes that shard on the way out.

`noonien compact` prunes **every** `*-import` shard the directory holds, this node's and a peer's.
An import only ever adds and is written once, on whichever machine ran it, so without that a
replica's shadowed adds stay contested in `read_conflicts` for ever — the machine that could have
pruned them may be gone or renamed. That prune needs neither the peer knowledge nor the
`gc` promise: it drops only the operations a later one shadowed, never a tombstone, and
rewrites only when something was dropped, so a repeat pass costs nothing and asks no peer to
re-pull. The folded
graph is byte-identical after the pass, and the pruned shard propagates in the next round. The one
window it cannot close is a re-import running on that shard's own machine at the same moment: the
compacted generation wins the round and the fresh import is superseded, so re-run the import — it is
idempotent.

On the `file` backend, `append` and `compact` take a per-shard lock, so they serialize
instead of racing even across processes — and the daemon takes the same lock. An append is synced
before it is acknowledged, so a write the server has confirmed is on disk; a lock nobody refreshes
is stolen once its mtime is older than the stale window, while a future-stamped lock is treated as
live until its mtime is old enough.

Within a node the timestamp is **monotonic**: if the wall clock steps back (NTP, a restored
snapshot, a manual `date`), a new operation keeps the previous timestamp rather than an older one,
so an earlier operation can never win over a later one of the same node.

### Daemon configuration

The daemon needs **at least one discovery source** — `daemon.tailscale`, `daemon.dnsSrv` or
`daemon.peers` — to reach the mesh; the rest is optional. Run it behind a VPN or firewall and enable
mTLS — see [Security](#security). All daemon fields and defaults are in
[`docs/configuration.md`](docs/configuration.md#daemon); `daemon.gc` is the gated collection and
`daemon.fanout > 0` excludes it, so the daemon refuses the combination.

**Listen port.** The daemon listens on `49778`, a port we select ourselves from the dynamic range
(49152-65535). Nothing assigns it and nothing has to: the expected deployment is a private
network — Tailscale or another VPN, with the port reachable only over it — where every peer is
configured with the port instead of looking it up, so no reserved number is needed.
A mesh is only as reachable as its ports: a seed that names no port takes the **dialer's** own,
and a DNS SRV record names one, so a node left on a different port is never found. Give every node
the same port, and set `daemon.listen` and `daemon.advertise` to match while they are mixed.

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
survives clock skew, and a node that has observed a claim can write a correction ordered after it.
An observed stamp further than a bounded skew in the future is clamped, so a wrong clock cannot drag
the node's timestamps into the future. Reads are **incremental**: each shard is decoded once and
cached against a cheap fingerprint, and the folded graph is memoized, so a read with nothing changed
costs only a fingerprint poll per shard. A shard whose last line a crash cut short is closed before
the next write — the torn bytes never were an operation — so the new operation lands on a line of its
own instead of being lost inside them.

Consequences, all covered by property tests:

- **Idempotent** — applying the same operations twice changes nothing.
- **Commutative** — order of operations across shards does not matter.
- **Associative** — folding shards in any grouping yields the same graph.
- **Convergent** — two nodes with the same operations produce the identical graph.

Ordering is deterministic: entities by name, relations by `(from, to, relationType)`, observations
in operation order (`HLC`, `node`, `sequence`).

### Compaction

The log grows with every mutation. Compaction rewrites this node's shard keeping, per element, only
the operations that no later operation shadows — the shadow index is built from the **merged** log,
so an operation superseded by _another node's_ later operation is dropped too, and the winner of
every element always survives, tombstones included. It runs **outside the write path**: a mutation
only counts itself, and a pass runs when the shard has grown by `compactBytes` or
`compactAfter` operations have been appended, from a timer in the server (with one attempt at
startup), so no write waits behind a rewrite; a pass that fails to win the compare-and-swap backs off
before trying again instead of retrying on every mutation. `noonien compact` does the same by hand.
When each also collects tombstones — the physical deletion — is under [Deletion and
collection](#deletion-and-collection). The rewrite is a compare-and-swap (a temporary file renamed
over the shard on the `file` backend, a conditional write on `s3`), so a crash midway can never
truncate it and a concurrent write — an append, or a gossip recovery — makes the whole compaction
re-read and retry instead of losing it.

Every compaction stamps a `shard.compact` metadata operation (never a graph element): its
`generation` is bumped each time, and its `seq` is the shard's durable high-water mark, so the
sequence never regresses and a compaction is never mistaken for a lost shard. Peers read the
generation from `/shards` and replace a stale replica with the compacted shard, so every copy
converges to the compacted content — a pruned `*-import` shard travels the same way. The rewrite
covers this node's own shard and every `*-import` shard (see above); a peer's own shard is never
touched, so compaction cannot conflict with its writer.

### Deletion and collection

A delete is an **operation**, not a removal: `delete_entities`, `delete_observations` and
`delete_relations` append tombstones, and the fold hides the element while a tombstone is the latest
operation for it. The tombstone is exactly what makes the deletion beat a concurrent write, so
dropping it while that write still exists would revive the element. A deletion is therefore only
physical once nobody can still hold one.

`nooniend` collects the shard it authors when the mesh is safe, **per element**. It first prunes
the operations a later one shadows that no retained off-mesh peer could still need, then it may drop
a surviving tombstone when no peer off the mesh could contest that element. Two conditions gate it,
per peer: the peer's **knowledge frontier** must be a subset of what this node already holds — a
peer holding any operation this node lacks could hold a _relayed_ operation on the element and is
treated as a blocker — and the frontier must cover no operation of the element, so only a peer that
folded it can contest it; a peer that never folded it can still mint a coincident element (an
independent name, an observation on an entity it knows), which the fold decides as a concurrent
genesis, not a revival. An element that appeared while a peer was already away is thus collectable
at once, without waiting for that peer to return; an element the peer did know stays frozen until
the peer comes back or is explicitly departed. A surviving operation on another shard also keeps the
tombstone, so the fold is always preserved. When a peer could contest an element, the operation it
knew is kept as the evidence the next round reads again — and by the node that **authored** it, not
only by the deleter: a node never prunes a shadowed operation on an element a peer off the mesh
could still contest, so the proof survives even when the tombstone lives on a different shard (a
delete by one node of an element another created).

The claim, in one line: collection needs **no barrier over the history** — a peer that never folded
an element cannot _causally_ contest it, however long it stays away, and neither a global round of
acknowledgements nor a timer on the data is needed. What it _does_ need is a **stable round over the
live set**: every retained peer that is still reachable must have been exchanged with in that round
(otherwise the round **suspends**, because such a peer may hold writes this node has not pulled),
and no retained peer may hold anything this node lacks. That is why `daemon.fanout` and
`daemon.gc` exclude each other. Liveness is not autonomous: a peer that is unreachable _and_
unverifiable — holding operations this node cannot read — blocks collection until the operator
departs it (`daemon.revoked` / `daemon.departed`); the retention window bounds _metadata_ and
forfeits no data, but it does not remove that decision. A peer this node has **never exchanged
with**, on the other hand, gates nothing — and not out of leniency: a _causally aware_ competitor,
the only thing a retained tombstone has to beat, means having folded the element, hence holding the
tombstone. An operation of this node leaves here only through a push, and a push is recorded with
the receiver's **post-push** high-water mark, so a tombstone that is collectable is held by nobody
at all; the other authors' work such a peer may hold is reported by the peer that relayed it, and a
mark this node lacks blocks on its own. An **inbound** push is recorded the same way, at once: the
pusher authored what it pushed, so it holds it — which keeps the elements it delivered frozen even
if it never answers again, and puts a pusher from outside the membership under the gate. Under mTLS
a peer that reaches this node with a push also stays reachable, so the round suspends until an
exchange has recorded the rest of its frontier. The peers tolerated this way are
published as `noonien_gossip_unreached_peers`.

Each peer's knowledge frontier — the greatest sequence it has been seen to hold of every author's
shard — is **durable**, persisted beside the shards in `.nooniend-peers.json`, so a machine gone
for a year keeps blocking only the elements it actually knew. A peer the round could still reach but
did not exchange with **suspends** collection entirely, because it may hold writes this node has not
pulled. Forgetting a peer (the membership TTL) does not unblock it — it may be alive off the mesh
with valid unsent writes — but `daemon.revoked` and `daemon.departed` do, the operator's
decision that its writes are expendable; a departed peer's replica is discarded outright. A
forfeited node's **authorship** is dropped from the gate as well, so it stops holding the collection
back through the peers that still hold its replica; a _revoked_ node's operations already here keep
their elements frozen until it is departed, which discards them. Turn the daemon's collection off
with `daemon.gc: false`.

The per-peer record is **bounded**. After `daemon.forgetAfter` seconds of silence (default 180
days) a peer is **retired**, and retirement is semantically invisible: it moves where the protection
lives, never which elements are guarded. An **accounted** peer — one whose frontier is a subset of
what this node already holds — is merged into a durable **retired frontier**, one elementwise
maximum per author. The maximum is exactly the union of the per-element decisions the peers would
have made, so it keeps gating every element those peers could have folded, **including deletions
that happen after the retirement**, over one map bounded by the shards this node holds rather than
one map per peer. (A per-element list computed at expiry would _not_ be sound: a tombstone created
later is not on it.) An **unaccounted** peer — one that claims operations this node cannot read —
leaves a durable **blanket** instead: the same "it could hold anything" that gated it while it was
live, stated once rather than carried as an unverifiable map. Nothing is forfeited by retiring,
which is why the window can be on by default. `daemon.revoked` and `daemon.departed` remain
the only forfeiture — and since a maximum cannot be un-merged, a node must be departed **before**
its window expires for its contribution to be lifted. A frontier that claims an author this node
cannot serve is never recorded: a peer cannot freeze the mesh with a claim it cannot back. A claimed
node that was never reached has nothing to materialise and gates nothing while it stays silent; its
own frontier gates it from the first exchange. The retired record is durable, so the daemon syncs it
before renaming it into place and refuses to start on a file it cannot read — an empty one included,
which only a crash that lost the write can leave. A **peer record it cannot parse** is one whose
protection is unknown, so it is not read as "this peer holds nothing": that node keeps a blanket,
and `noonien_gossip_blankets` counts it until an operator resolves the file.

**Without the daemon** a physical deletion needs an explicit promise. A daemon that owns the
directory (`.nooniend-peers.json` present) holds the peer knowledge and collects, and it is the
only writer that maintains the shard: the server and `noonien compact` keep their whole view there
— a shadowed operation is exactly the evidence the daemon's gate reads, so they must not prune it —
and leave the shard to the daemon. With no daemon there is no knowledge to gate on, and the
directory **cannot** tell whether a peer is merely absent: a machine that is offline, or configured
but not yet synced, leaves nothing to see, and its unsynced write would be lost by a collection —
which is the immediate deletion the official server performs. So the server's own maintenance and
`noonien compact` both prune only, until the operator declares the directory written by **this node
alone** (`gc: true`), the promise that makes it sound; a declaration contradicted by another
node's shard is refused and reported.

### Metrics

The daemon serves the mesh metrics at `/metrics`, plus the per-scope memory and scope gauges it
refreshes; the Streamable HTTP server serves those same per-scope gauges, the tool call
and MCP-server-creation series, and the graph/log series on its own `/metrics` (no gossip series —
those live only on the daemon). The daemon's collection and retention state:

| Metric                                     | Meaning                                                                  |
| ------------------------------------------ | ------------------------------------------------------------------------ |
| `noonien_gossip_frozen_elements`           | deleted elements kept because a peer off the mesh may still contest them |
| `noonien_gossip_absent_nodes`              | retained peers not exchanged with in the last round                      |
| `noonien_gossip_absent_seconds{node}`      | how long each peer has been away                                         |
| `noonien_gossip_retained_peers`            | peers whose knowledge still gates collection                             |
| `noonien_gossip_unreached_peers`           | retained peers never exchanged with, whose ignorance gates no collection |
| `noonien_gossip_retired_total`             | peers retired into the retired frontier                                  |
| `noonien_gossip_retired_unaccounted_total` | peers retired with a blanket                                             |
| `noonien_gossip_retired_authors`           | authors whose thresholds survive in the retired frontier                 |
| `noonien_gossip_blankets`                  | durable blankets in force                                                |

The same endpoint carries the transport and liveness families — `noonien_gossip_rounds_total`,
`noonien_gossip_round_seconds`, `noonien_gossip_round_bytes`, `noonien_gossip_links`,
`noonien_gossip_shards`, `noonien_gossip_stable_shards`, `noonien_gossip_membership_size`,
`noonien_gossip_peers_ok_total`, `noonien_gossip_peers_failed_total`,
`noonien_gossip_ops_pulled_total`, `noonien_gossip_ops_pushed_total`,
`noonien_gossip_digest_exchanges_total`, `noonien_gossip_membership_channel_failures_total`,
`noonien_gossip_bytes_sent_total`, `noonien_gossip_bytes_received_total`,
`noonien_gossip_fanout`, `noonien_gossip_up`, `noonien_gossip_hook_total`,
`noonien_gossip_hook_failed_total`, `noonien_gossip_cert_expiry_seconds`,
`noonien_gossip_sync_lag_ops`, `noonien_gossip_sync_lag_seconds` and
`noonien_gossip_clock_skew_seconds`. When the daemon collects its own shard, its collection
`ShardLog` contributes `noonien_mcp_shards_merged`, `noonien_mcp_shard_stat_total`,
`noonien_mcp_ops_decoded_total` and `noonien_mcp_compacted_total`. The Streamable HTTP server's
`/metrics` carries the remaining `noonien_mcp_*` series — per-request
`noonien_mcp_server_create_total`/`noonien_mcp_server_create_seconds`,
`noonien_mcp_tool_calls_total`/`noonien_mcp_tool_seconds`, and the
graph/log counters (`noonien_mcp_folds_total`, `noonien_mcp_fold_seconds`,
`noonien_mcp_ops_appended_total`, `noonien_mcp_compaction_failed_total`,
`noonien_mcp_compaction_skipped_total`).

## Scale and cost

Replication is **full** by design: every node holds every shard. A read folds the log
behind a checkpointed state, and each node's daemon caps the shards it holds at 10,000. That
makes one graph comfortable for an **island of ~10–100 nodes**; do not run 10,000 nodes in
one graph. Partition by project with `scopes` today, and see
[`docs/wayforward/v3.md`](docs/wayforward/v3.md) for the forward plan beyond an island (partial
replication, snapshot publication, federation).

The full measured v2 report — cost-model benchmarks, two-host latency and throughput, storage and
heap, mesh convergence, effectiveness evidence and comparative analysis with the official server
and hosted memory services — is in [`docs/evaluation.md`](docs/evaluation.md). `npm run bench`
reproduces the budgeted cost model on the `file` backend (Node 26, one node; timings vary with the
page cache and budgets are enforced in CI).

The checkpoint bounds the current-state read by the operations not yet applied; a historical or
as-of read, and a rebuilt or evicted checkpoint, still fold the retained log. Keep an island fast:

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
  (shards held, operation count, fold time, checkpoint age/size and proximity to the daemon's shard
  ceiling); `noonien doctor --json` reports the shard, operation and checkpoint figures; `/metrics`
  exposes the matching `noonien_memory_shards`, `_shard_ceiling`, `_operations`,
  `_fold_seconds`, `_checkpoint_age_seconds` and `_checkpoint_bytes` gauges.

## Tools

The MCP surface is the official nine, drop-in: names, inputs, outputs and messages match
`@modelcontextprotocol/server-memory`. Extensions the official server does not have are added on top
— an entity, a relation and an observation can be edited, two entities can be merged, the elements
more than one machine wrote are visible and can be settled, a window of changes can be read instead
of the whole graph, a search can be written the way a query is spoken, and a neighbourhood can be
walked — and the nine are never changed. `read_graph`
and `search_nodes` take an optional page and type filter; without them they return the complete
result.

Each tool's description states its contract and what the contract does not fix: when to reach for the
tool instead of a sibling, what it does to an entity that already exists, and how a batch fails.
Every parameter carries a description too, so a client shows the shape without guessing.
The complete per-tool and per-action reference, with inputs, outputs, semantics and examples, is
[`docs/mcp-tools.md`](docs/mcp-tools.md); an agent can also read the same surface in-band at
`memory://guide`.

| Tool                  | Does                                                                                                                                                                                                                                              |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_entities`     | create multiple new entities in the knowledge graph                                                                                                                                                                                               |
| `create_relations`    | create multiple new relations between entities (active voice)                                                                                                                                                                                     |
| `add_observations`    | add new observations to existing entities                                                                                                                                                                                                         |
| `delete_entities`     | delete entities and their associated relations                                                                                                                                                                                                    |
| `delete_observations` | delete specific observations from entities                                                                                                                                                                                                        |
| `delete_relations`    | delete multiple relations                                                                                                                                                                                                                         |
| `read_graph`          | read the entire knowledge graph                                                                                                                                                                                                                   |
| `search_nodes`        | search nodes by a query, matched against entity names, types and observation content                                                                                                                                                              |
| `open_nodes`          | open specific nodes by their names                                                                                                                                                                                                                |
| `noonien_find`        | read via a required `action`: `find_nodes` (BM25-ranked word search with matched observations/snippets and bounded fuzzy fallback), `expand_nodes` (neighbourhood walk), `read_conflicts`, `read_history`, `read_changes`                         |
| `noonien_edit`        | change what exists via a required `action`: `update_entities`, `update_observations`, `update_relations`, `set_observations`, `merge_entities` (with optional `dryRun`), `attach_blob` (content-addressed file from base64 data or existing hash) |
| `noonien_decide`      | settle a contested element via the required `action` `resolve_conflict` (keep/drop with a fresh stamp)                                                                                                                                            |

The multi-action extension tools are the listed surface; the surviving flat 1.x extension names (`update_entities`, `find_nodes`, `set_observations`, …) and the pre-grouping `attach_blob` name remain callable as deprecated unlisted aliases with their legacy result shape, so a v1 client keeps working. See [`docs/migration.md`](docs/migration.md) for the alias mapping and removed 1.x additions.

## Resources

Read-only `memory://` resources answer the same view the tools do; `memory://changes` and the graph
can also be subscribed to. Each resource rejects unknown, duplicate or malformed query parameters by
name.

| Resource                          | Does                                                                                                                    |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `memory://guide`                  | self-contained field guide for agents: tools, actions, workflows, limits and examples                                   |
| `memory://knowledge-graph`        | the folded graph; query `asOf`, `meta=1`, `attachments=1`                                                               |
| `memory://changes`                | the last five minutes of changes; query `since`, `until`, `entity`, `entityType`, `relation`, `node`, `limit`, `offset` |
| `memory://diff{?from,to}`         | entities and relations added, removed or changed between two cuts; `to` defaults to now                                 |
| `memory://health`                 | knowledge and mesh health counts; optional `?days=<n>`                                                                  |
| `memory://entity/{name}/versions` | one entity's version history and as-of views; query `limit`, `offset`                                                   |
| `memory://alias/{name}`           | the canonical name and alias chain for a retired name                                                                   |
| `memory://quota`                  | scope usage, limits, remaining capacity and window                                                                      |
| `memory://blobs/{hash}`           | the binary body of a content-addressed blob                                                                             |

Full parameter and response documentation with examples is in
[`docs/mcp-tools.md`](docs/mcp-tools.md#resources).

## Drop-in compatibility

The same nine tools ([Tools](#tools)), so it slots under the `memory` server name with no agent
changes. The extension tools sit beside them: a client written for the official server never calls
them and never notices they are there. A `create_entities` call that names an entity already present
returns only what it created and says which names it skipped, with the same notice as the official
server, so an agent does not read a skipped observation as stored; a `create_relations` call reports
relations it skipped for the same reason.

The `initialize` result also carries `instructions` naming the extension tools and when to prefer
them over composing `delete_*` + `create_*` (and each extension's description says what it replaces).
A model already knows the nine official tools, and a tool it does not know it will not call. The
`memory://guide` resource is the self-contained field guide for agents, with workflows, limits and
examples; `server-noonien --help`, `noonien help <command>` and `nooniend --help` document the
binaries.

The full graph is exposed at the `memory://knowledge-graph` resource (with `asOf`, `meta=1`
and `attachments=1` queries), and the changes window of `noonien_find` action
`read_changes` at `memory://changes` (the last five minutes) or
`memory://changes{?since,until,entity,entityType,relation,node,limit,offset}`. Clients can subscribe to them and
receive `notifications/resources/updated` when a mutation matches — via `resources/subscribe` on the
legacy protocol era, or a `subscriptions/listen` stream on the modern protocol era (revision
`2026-07-28`). The server speaks both: it answers the `initialize` handshake for legacy-era clients
and `server/discover` for modern-era clients.

Entities are keyed by name. Observations behave like the official server 2.2.4: `add_observations`
has no effect when the content is already present and collapses a content repeated within one
request, `create_entities` deduplicates repeated observations within one entity, and deleting an
observation removes every occurrence of that content. Relations are sets: adding the same relation
twice has no effect. `delete_entities` also removes the entity's observations and its incident relations. The
tombstones cover what the deleting node could see: an observation added concurrently on another node
survives as an element, so if the entity is later created again that observation reappears with it.

`noonien_edit` action `update_entities` renames an entity and/or changes its type, and action
`update_relations` changes a relation's type or endpoints. An edit is a tombstone plus an add, like every other mutation: a
rename tombstones the old name together with its observations (so re-creating the old name cannot
revive them) and re-creates the entity under the new name with the same observations and incident
relations, repointed. A rename onto an existing name is refused rather than merging the two
entities, and the endpoints of an updated relation must exist, as they must for a creation. A
rename that another node contests — or two renames in one call that touch the same relation —
settles per element by last-writer-wins, exactly like the rest of the graph.

`noonien_edit` action `update_observations` replaces a content with another (content-level, like the
delete it is built on: every occurrence of the old goes, the new is added once). Action
`merge_entities` combines two entities — the union of their observations, their relations repointed
— which is the operation a rename onto an existing name refuses to guess at; it is the way to un-do
a duplicate a concurrent rename left behind. `noonien_find` action `read_conflicts` lists exactly
those elements more than one author has written, with the authors, so a last-writer-wins resolution
is visible instead of silent — and the ones a migration
leaves behind clear on the next `noonien compact` from any node, which prunes every `*-import`
shard. An `import` writes its own `<node>-import` shard, so it is a distinct author: a migration's
addition and a later deletion on the same machine appear as a conflict between those two authors,
which the fold already settles by time. `read_graph` and
`search_nodes` accept an optional `limit`/`offset` (and `search_nodes` an `entityType` filter) so a
large graph is read a page at a time — a page carries the relations touching its entities — and
without those arguments they return the complete result. The official reads'
own options are there too: `read_graph` takes `entityTypes` and all three official reads
(`read_graph`, `search_nodes`, `open_nodes`) take `observationLimit`, which returns the first
observations of each entity and adds `observationCount`, so a graph is read as an overview first
and in full only where it is needed.

## Security

- **One writer per shard.** Keep `nodeId` unique and run one server per node id. A node id
  is sanitised to a bounded, path-safe shard-file stem, and every node id that arrives from a peer
  (a `/shards/{node}/ops` path, a gossiped summary, an announced header) is validated before it can
  name a file, enter the peer set or label a metric.
- **Replication.** `nooniend` is a network service. Run it behind a VPN or firewall, and enable
  mTLS (on by default when certificates are configured) so only authenticated peers replicate. The
  client **always verifies the peer certificate** — a configured CA, or the system trust store when
  none is set; an unverified connection is never used. Without TLS the daemon trusts the underlay; a
  peer's advertised address is still validated as a plain `host:port` before it is dialed, and a dial
  target only ever comes from a peer's own `/info`, a static seed, the membership list a peer gossips
  or a candidate built from **the host the request came from** — so an announced address can never
  point the dialer at another host. The store also refuses a **new** shard once it holds as many as a
  peer may advertise, so neither a pushed node id nor an advertised one can fill the directory. A
  refusal
  (`daemon.revoked` / `daemon.departed`) needs the client
  certificate that mTLS supplies — without it a peer has no identity to refuse. Setting
  `daemon.tls.requireClient: false` turns TLS back into an unauthenticated channel (any client
  can push any shard); the daemon logs a warning at startup in that mode.
- **Trust model.** mTLS authenticates **members**, not individual operations. Only a **certificate**
  marks a caller as alive: a header claiming a node id does nothing to that node's health, because a
  host that can open a socket could otherwise keep a peer that no longer answers alive for good —
  and a peer that is reachable and never covered suspends collection mesh-wide. Without mTLS a peer
  that comes back is revived by the round that reaches it. A node serves every
  shard it holds, so relaying is trusted: a member can carry another node's shard to a third node,
  and the daemon recovers its own lost shards from a peer's replica. Run `nooniend` only on machines
  you trust as peers. The fold's last-writer-wins order trusts the operation's HLC stamp, so a
  member whose clock is far ahead wins every conflict on its elements; a wrong clock is a
  correctness hazard, not a privilege boundary. Collection also **trusts what a member reports**:
  its frontier from `/shards` and the peer set it gossips — the certificate proves _who_ it is, not
  that its reports are true — and it assumes the mesh is the only path by which a node learns: a
  node that leaves must not keep receiving operations elsewhere (do not point a daemon and a shared
  `file`/`s3` area at the same directory, and a node bridging two meshes belongs to both or should
  be departed).
- **HTTP and tool profiles.** The Streamable HTTP transport is off by default and binds loopback;
  non-loopback authenticated exposure needs `auth.mode: "bearer"` and TLS (or
  `http.behindProxy: true` behind a trusted TLS-terminating proxy); list extra browser or
  alternate-host origins in `http.allowedOrigins` when they are used. A static
  token or a mode-0600 token file with per-token subjects, scopes and optional expiry authorizes
  `memory:read`, `memory:write` and `memory:admin`; tool profiles (`full`, `read-only`, `custom`)
  only narrow the tools the scopes already allow. Bearer token files and config files containing
  secrets require mode `0600`.
- **Encryption at rest.** `keyFile` enables optional AES-256-GCM sealing of shards,
  checkpoints, state, config, blobs, quarantine and daemon peer knowledge, authenticated per key
  location and scope so plaintext, repositioned or cross-scope ciphertext is refused; `noonien reseal`
  seals a plaintext store or rotates the key under an exclusive store lock on the `file` backend
  (for plaintext, set `keyFile` to the key and pass the same path to `--new-key-file`; after
  rotation put the new key at the configured `keyFile` path or edit `keyFile` before restarting). A
  sealed shared area requires every writer to be a current v2 node,
  while a node-local sealed store behind `nooniend` stays compatible with v1 peers because the
  daemon transfers ordinary operations over mTLS.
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
26 baseline. The distribution is npm; the Release workflow publishes `server-noonien` and the
`@sequico/noonien-htclient` standalone client package to npm, registers the server in the MCP Registry and attaches the
MCPB bundle for Claude Desktop to the GitHub Release. `npm run mcpb` builds the same bundle locally,
and `npm run release:check` runs the release preflight.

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

Each guide and reference opens with a quick summary and continues with a
detailed reference and examples; the full map by audience and reading level is
[`docs/README.md`](docs/README.md).

**Guides and reference**

- [`docs/whats-new-2.0.md`](docs/whats-new-2.0.md) — highlights of the 2.0 additions in priority
  order: scopes, attachments, history/provenance, retrieval, transactions, deletion, security, settings
  migration and adoption.
- [`docs/getting-started.md`](docs/getting-started.md) — install, connect a client, first calls and sharing one memory.
- [`docs/mcp-tools.md`](docs/mcp-tools.md) — every tool and grouped action, resource, protocol and HTTP-surface feature with examples.
- [`docs/cli.md`](docs/cli.md) — the complete reference for `server-noonien`, `noonien` and `nooniend`.
- [`docs/recipes.md`](docs/recipes.md) — task-oriented cookbook with end-to-end examples.
- [`docs/concepts.md`](docs/concepts.md) — how the graph, CRDT metadata, search, scopes, sealing and deletion gate work.
- [`docs/clients.md`](docs/clients.md) — the client configuration snippets and `noonien setup`.
- [`docs/extensions.md`](docs/extensions.md) — the typed client SDK package.
- [`docs/configuration.md`](docs/configuration.md) — the versioned JSON settings reference and automatic v1 migration.
- [`docs/configuration-env.md`](docs/configuration-env.md) — the v1 `NOONIEN_*`, `NOONIEND_*` and `MEMORY_FILE_PATH` environment migration reference.
- [`docs/authentication.md`](docs/authentication.md) — authentication policy, scopes and tool profiles.
- [`docs/scopes.md`](docs/scopes.md) — scopes, store layout, upgrade and encryption at rest.
- [`docs/operations.md`](docs/operations.md) — health, metrics, mesh view, backup, retention, quotas, maintenance, audit and revert.
- [`docs/export-format.md`](docs/export-format.md) — the versioned JSON snapshot format and digests.
- [`docs/migration.md`](docs/migration.md) — migrating from 1.x to 2.0 and the mixed-version matrix.

**Design and forward-looking material**

- [`docs/plan.md`](docs/plan.md) — architecture and design decisions.
- [`docs/protocol.md`](docs/protocol.md) — the `nooniend` wire protocol: transport, messages, limits and security.
- [`docs/evaluation.md`](docs/evaluation.md) — the frozen release-2.0.0 performance and evaluation report: measured efficiency and effectiveness, validation evidence, limitations and comparison with the official server and hosted memory services.
- [`docs/wayforward/v3.md`](docs/wayforward/v3.md) — the forward-looking plan for the release
  after v2: crypto-shredding, legal hold and compliance pack, content enrichment, graph analytics,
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

## ❤️ Support the Project (Passive Monetization)

If this component is saving your company hundreds of hours of infrastructure development, please
consider supporting the project:

- **Sponsor on GitHub:** Help keep this project alive by adding your company logo to this README.
  [👉 Sponsor Now](https://github.com/sponsors/sequico)
- **Back a Feature:** Want a specific bug fixed or a new protocol added? We use Polar.sh. Put a
  bounty on any GitHub Issue to incentivize its development. [👉 View Bounties](https://polar.sh)
