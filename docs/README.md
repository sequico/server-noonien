# server-noonien documentation

<p align="center"><img src="cover.png" width="720" alt="server-noonien v2 — shared, serverless, conflict-free memory for AI agents"></p>

This directory is the reference set for `server-noonien` 2.x. The guides and
reference pages open with a short **At a glance** summary for scanning and
continue with detailed sections and concrete examples for implementation work.
The in-binary help and the MCP server's own field guide carry the same contract
for agents that never open a file.

## Start here

- New to the project? Read the [README](../README.md) introduction, then
  [Getting started](getting-started.md).
- Upgrading from 1.x or the official server? Read [Migration](migration.md)
  for the ordered upgrade and mixed-version compatibility; [What's new in 2.0](whats-new-2.0.md)
  summarizes the capability additions.
- Connecting an agent? Use [Client setup](clients.md), then the complete
  [MCP tools and resources reference](mcp-tools.md).
- Operating a server, daemon or backup? Read [Configuration](configuration.md)
  and [Operations](operations.md), with task walkthroughs in [Recipes](recipes.md).
- Evaluating performance, security or fit? Read the
  [Benchmark and stress-test report](benchmark_v2.md) and the
  [Comparison](../README.md#comparison).
- Changing or reviewing the code? Read [How it works](concepts.md),
  [Architecture plan](plan.md), [`../AGENTS.md`](../AGENTS.md) and
  [`../CONTRIBUTING.md`](../CONTRIBUTING.md).

## Reading paths

| If you want to...                           | Read in this order                                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Give an agent shared memory in five minutes | [README quick start](../README.md#quick-start) -> [Getting started](getting-started.md) -> [Clients](clients.md)             |
| Learn the whole tool surface                | [MCP tools and resources](mcp-tools.md) -> [Concepts](concepts.md) -> [Recipes](recipes.md)                                  |
| Run the CLI in scripts or maintenance jobs  | [CLI reference](cli.md) -> [Operations](operations.md) -> [Export format](export-format.md)                                  |
| Replicate across machines or scopes         | [Getting started](getting-started.md) -> [Configuration](configuration.md) -> [Scopes](scopes.md) -> [Protocol](protocol.md) |
| Expose the server over HTTP with auth       | [Authentication](authentication.md) -> [Configuration](configuration.md) -> [Operations](operations.md)                      |
| Use the typed SDK                           | [Extensions and SDK](extensions.md)                                                                                          |
| Upgrade from 1.x or the official server     | [Migration](migration.md) -> [What's new in 2.0](whats-new-2.0.md) -> [Recipes](recipes.md)                                  |
| Understand the CRDT and collection gate     | [Concepts](concepts.md) -> [Plan](plan.md) -> [Technical report](paper.md)                                                   |
| Evaluate performance and compare tools      | [Benchmark report](benchmark_v2.md) -> [Concepts](concepts.md) -> [Comparison](../README.md#comparison)                      |

## Documentation set

| Document                                              | What it covers                                                                                                                                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [README](../README.md)                                | Project overview, quick start, high-level capabilities, sharing models, comparison, compatibility and security summary; canonical details are linked to this set                           |
| [What's new in 2.0](whats-new-2.0.md)                 | Highlights of the 2.0 additions in priority order: scopes, attachments, history/provenance, retrieval, transactions, deletion, security, settings migration and adoption                   |
| [Getting started](getting-started.md)                 | Install, connect a client, first tool calls, choosing a transport, upgrading and where to go next                                                                                          |
| [MCP tools and resources](mcp-tools.md)               | Every listed tool and grouped action (inputs, outputs, semantics, examples), resources, protocol features and HTTP surface                                                                 |
| [CLI reference](cli.md)                               | `server-noonien`, `noonien` and `nooniend`: every command, option, output, exit status and example                                                                                         |
| [Recipes](recipes.md)                                 | End-to-end examples: agent memory, sharing, migration, conflicts, review, backup, retention, scopes, auth, blobs, audit and monitoring                                                     |
| [Concepts](concepts.md)                               | Data model, CRDT operations and metadata, HLC ordering, checkpoints, search, provenance, scopes, sealing, collection and snapshot semantics                                                |
| [Configuration reference](configuration.md)           | V2 JSON settings file (single runtime source), automatic v1 migration, precedence, field reference and reload behavior                                                                     |
| [Legacy environment reference](configuration-env.md)  | Every v1 `NOONIEN_*`, `NOONIEND_*` and `MEMORY_FILE_PATH` variable accepted as a migration input and its default                                                                           |
| [Authentication and tool profiles](authentication.md) | Transport auth modes, bearer tokens and token files, scopes, profiles and admin reload                                                                                                     |
| [Scopes and deployment](scopes.md)                    | Scope layout, store directories, certificate grants, upgrade and encryption at rest                                                                                                        |
| [Operations guide](operations.md)                     | Health, metrics, mesh view, backup/restore/verify, retention, verified deletion, quotas, maintenance, revert/audit, snapshots and limits                                                   |
| [Client setup](clients.md)                            | The single copy of client snippets and `noonien setup` usage                                                                                                                               |
| [Export format](export-format.md)                     | Versioned snapshot JSON, metadata side maps, blobs, fold digest, Markdown view and export markers                                                                                          |
| [Migration](migration.md)                             | Upgrading from 1.x to 2.x, flat-to-grouped extension mapping and mixed-version compatibility                                                                                               |
| [Extensions and SDK](extensions.md)                   | The typed client SDK package                                                                                                                                                               |
| [Wire protocol](protocol.md)                          | Normative `nooniend` HTTP/JSON protocol: routes, operation envelopes, scopes, snapshots, limits and security                                                                               |
| [Architecture plan](plan.md)                          | Goals, design decisions, storage layout, tool surface, CLI, distribution, testing and current state                                                                                        |
| [Technical report](paper.md)                          | Frozen release-1.0.0 report on the CRDT model and tombstone collection, with [bibliography](references.bib)                                                                                |
| [Benchmark and stress-test report](benchmark_v2.md)   | Measured 2.0.1 snapshot on four hosts: cost model, single-host stress, mesh throughput and resilience, v2 feature validation, limitations and comparison with other tools                  |
| [v2 optimization plan](wayforward/v2_optimization.md) | Forward-looking 2.x optimization plan driven by the benchmark findings: write-path tail decoding, checkpoint off the hot path, daemon memory, replica/blob efficiency and purge visibility |
| [3.0 plan](wayforward/v3.md)                          | Forward-looking plan for 3.x: crypto-shredding, compliance, enrichment, analytics, fine-grained authorisation, observability and scaling; not current behavior                             |

## In-binary documentation

The package is designed to be usable without these files:

- **`server-noonien --help` / `--version`** print the MCP surface summary,
  transport, profiles, tools and resources, or the version.
- **`noonien help [command]`**, **`noonien <command> --help`** and
  **`noonien --version`** print detailed command help with options, behavior and
  examples, or the version.
- **`nooniend --help` / `--version`** print every daemon setting, discovery rule,
  route group and TLS option, or the version.
- **MCP clients** receive the full tool/action descriptions, input and output
  schemas and `initialize.instructions`; the server also serves the read-only
  `memory://` resources `memory://guide`, `memory://knowledge-graph` (query
  `asOf`, `meta=1`, `attachments=1`), `memory://changes` (query `since`,
  `until`, `entity`, `entityType`, `relation`, `node`, `limit`, `offset`),
  `memory://diff` (`from` required, `to` defaults to now), `memory://health`
  (`?days=<n>`), `memory://entity/{name}/versions` (`limit`, `offset`),
  `memory://alias/{name}`, `memory://quota` and `memory://blobs/{hash}`. See
  the [README resource table](../README.md#resources).

## Accuracy gate

`npm run docs:check` checks that the README tools table matches the tools
registered in `src/`, CLI commands are present in `noonien help` and the README,
every registered `memory://` resource template prefix appears in the README,
`docs/protocol.md` covers the wire routes and
additive protocol capabilities, the configuration documents cover every
setting environment variable read by the code (and the README `## Configuration`
section only mentions documented variables), every client id from the setup
table appears in `docs/clients.md`, and every relative Markdown link and anchor
in the tracked Markdown resolves. `npm run test` verifies that the README tools
table matches the server's registered tools and that the JSON snippets in
`docs/clients.md` equal the shipped setup snippets. The same checks run in CI.
