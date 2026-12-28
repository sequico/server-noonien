# What's new in server-noonien v2

`server-noonien` v2 is a drop-in upgrade for the official MCP memory server: the same nine
official tools, entities, observations and relations, still converging across machines without a
central server, account or merge conflicts. It adds scopes, attachments, history and provenance,
BM25 search, transactional writes, verified deletion, Streamable HTTP security, a versioned JSON
settings file and the extension tools.

The sections below summarize the v2 capabilities; they are an overview, not the canonical feature
reference. Complete inventories are in the [README](../README.md),
[MCP tools and resources](mcp-tools.md), [Operations](operations.md), [Concepts](concepts.md),
[Architecture plan](plan.md), [Benchmark and stress-test report](benchmark_v2.md) and
[CHANGELOG](../CHANGELOG.md).

## Scopes and quotas

Split memory into independent **scopes** with their own layout, daemon capabilities and per-scope
**quotas and usage views**, so teams and larger graphs do not share one flat pool while the same
nine official tools keep working across scopes. See [Scopes and deployment](scopes.md) and
[Configuration](configuration.md).

## Attachments and content-addressed blobs

Attachments are **content-addressed blobs** stored through `edit_memory` action `attach_blob`,
detached with `edit_memory` action `delete_blob`, read with the `memory://blobs/{hash}` resource
and managed with `noonien blob` commands. Blobs replicate between daemons and travel inside
export/restore bundles. See [MCP tools and resources](mcp-tools.md) and
[Operations](operations.md).

## History and temporal memory

- **As-of reads and entity versions** for the knowledge graph, with explicit time windows on
  changes.
- **Graph diff** at `memory://diff{?from,to}`: entities and relations added, removed or changed
  between two cuts.
- **Historical search** that can include deleted facts, and `find_memory` action `read_history`
  filtered by `content`, `key`, `since` and `until`.
- **Filtered subscriptions** that watch selected changes on both MCP protocol eras.

See [MCP tools and resources](mcp-tools.md) and [Concepts](concepts.md).

## Provenance and conflicts

- Observation **`source`** and **`expiresAt`** (TTL), with confirmations; metadata is preserved
  across rewrites.
- **`review`**, canonical **aliases**, conflict inspection with `find_memory` action
  `read_conflicts`, settlement with `decide_memory`, and **conditional writes** guarded by
  graph-version preconditions.

See [Recipes](recipes.md) and [Operations](operations.md).

## Retrieval

Search offers **BM25 ranking** with language-neutral Unicode tokenization, accent stripping and
CJK segmentation, matched-observation results with `observationLimit`/`snippets`, a bounded
language-neutral trigram fallback, **structured filters**, **graph proximity**, `sort: "recent"`
with `updatedAt`/`changedBy` on results, `relationTypes` filtering on `expand_nodes`, plus paging
on reads and cached indexes. See [MCP tools and resources](mcp-tools.md) and the
[Benchmark and stress-test report](benchmark_v2.md).

## Extension tools, transactions and idempotency

Multi-step changes are **transactional and idempotent** on extension writes, HTTP and the CLI
commands that document the flags. The nine official MCP tools stay exact; the listed extension
surface is grouped `find_memory` and `edit_memory`, standalone `decide_memory`, `import_graph`,
`export_graph` and `validate_memory`, with deprecated grouped names (`noonien_find`,
`noonien_edit`, `noonien_decide`) and flat 1.x/2.0 aliases kept callable but unlisted (see
[Migration](migration.md) for the alias mapping, including legacy-only `update_observations`).

- **All or nothing:** a multi-step change lands together or not at all; validation, precondition or
  limit failure writes nothing.
- **Preview with `dryRun`** before committing.
- **Safe retries with idempotency keys:** a retry returns the stored result without appending; a
  different payload under the same key is refused.
- **Visible races:** concurrent cross-node writes with the same key converge to one canonical
  record, and the losing change is flagged for review and revert.
- **One-session undo:** a session's conflict settlements and review metadata can be reverted
  together; each `edit_memory` `batch` commits its own actions as one transaction.
- **Additive and compatible:** through a v1 relay a transaction degrades to ordinary operations
  that still converge.
- **Bulk graph transfer and validation:** `export_graph` builds a versioned snapshot,
  `import_graph` imports a plain graph or snapshot atomically, and `validate_memory` checks
  structural and optional vocabulary constraints.

See [MCP tools and resources](mcp-tools.md) and [Operations](operations.md).

## Verified deletion and retention

- **Verified deletion** with `noonien forget`: purge markers, redactions and acknowledgements
  propagate across shards, replicas and blobs and are hidden from folds, history, search, conflicts
  and exports.
- **Active retention enforcement** for expired facts.
- **Audit, revert and operation sessions** for accountable changes.

See [Operations](operations.md) and [Recipes](recipes.md).

## Secure HTTP and sealing

- **Streamable HTTP** on both MCP protocol eras, with compression, **bearer** authentication
  (single token or mode-0600 token file) and **tool profiles** with admin reload.
- **AES-256-GCM sealing at rest** with `reseal` and keyring sources; **TLS/mTLS** with trust files
  and revocation.

See [Authentication and tool profiles](authentication.md), [Configuration](configuration.md) and
[Operations](operations.md).

## Versioned JSON settings

**One versioned JSON settings file** is the single runtime source (`$NOONIEN_CONFIG_FILE`, or
`$XDG_CONFIG_HOME/noonien/config.json` falling back to `~/.config/noonien/config.json`).
Upgrading takes no manual step: on first start, an existing v1 configuration file and v1 setting
environment variables are migrated automatically using the old precedence, with an atomic write
and mode **`0600`**; an existing v1 configuration file is backed up as `<path>.v1.bak` (for example
`config.json.v1.bak`), while an environment-only migration creates the JSON file without a backup.
Migration is idempotent; leftover v1 environment variables are ignored and reported by
`status`/`doctor`. Existing CLI commands and options keep working except the explicit removals
recorded in [CHANGELOG](../CHANGELOG.md) and [Migration](migration.md), and the nine official MCP
tools plus the deprecated extensions keep working. See [Configuration](configuration.md) and
[Migration](migration.md).

## Agents and adoption

- **MCP-native agents:** progress notifications, request/era-aware logging, the self-contained
  `memory://guide`, and binaries that document their own commands, tools and settings.
- **Automatic adoption:** `memoryFilePath` (or `MEMORY_FILE_PATH` as a first-start migration input)
  imports an existing official memory file on first start when the current scope holds only this
  node's own one-off `<node>-import`, `<node>-restore` and `<node>-daemon` shards. Any base
  `<node>.jsonl` or other user-authored shard blocks auto-import; in that case run
  `noonien import ./memory.jsonl` manually. `noonien setup` configures Claude Desktop/Code, Cursor,
  VS Code, Zed, Windsurf and OpenCode with a backup and diff.

See [Client setup](clients.md) and [Getting started](getting-started.md).

## Other capabilities

- Versioned shard snapshots, export digests, `verify-backup`, `doctor` and `repair` with quarantine.
- Prometheus metrics, health/diff/quota views, mesh sync status and `noonien status`.
- Content hygiene (`hygiene: "strict"`), limits, rate limits and cancellation.
- Checkpointed folds, automatic compaction, compressed snapshots and HTTP.
- Self-documenting binaries (`server-noonien --help`, `noonien help`, `nooniend --help`) and
  Node.js 24+ support.

## Where to go next

- [Getting started](getting-started.md) — install, connect a client and share one memory.
- [MCP tools and resources](mcp-tools.md) — every tool, action, resource and example.
- [Migration](migration.md) — the flat-to-grouped tool mapping and mixed-version compatibility.
- [Benchmark and stress-test report](benchmark_v2.md) — measured efficiency, four-host mesh
  behaviour, feature-validation evidence and limits.
- [Documentation index](README.md) — the full map of guides and references.
