---

name: server-noonien development
description: How to work on the server-noonien repository — layout, commands, CRDT rules, verification rules and the current v2/v3 state. Use when editing, adding tools, or reviewing code in this project.
---

# server-noonien development

## Sources of truth

- `AGENTS.md` is the project law (compatibility contract, CRDT semantics, engineering rules,
  commands, git and release rules).
- `README.md` and `docs/README.md` index the current-state documentation (snapshot mode: present
  state only, no history/diff); `docs/whatsnew_v2.md` is the v2-line snapshot highlights, not a
  changelog; `CHANGELOG.md` is the one historical artifact.
- `docs/wayforward/v3.md` is the forward-looking plan for the release after the shipped v2 line.
- `README.md`/`docs/*.md` describe current behavior; when a config, command, tool or behavior
  changes, update them in the same change.

## Layout

```
src/index.ts        bin `server-noonien`: the MCP server (no args, or `serve`)
src/noonien.ts      bin `noonien`: the maintenance CLI
src/gossip.ts       bin `nooniend`: the peer-to-peer replication daemon
src/server.ts       tools, graph resources, subscriptions and agent-facing instructions
src/tool-surface.ts listed extension actions, canonical names and deprecated alias routing
src/tool-schemas.ts tool input/output schemas built once and reused
src/serve.ts        stdio server bootstrap, reload and scheduler integration
src/http.ts         Streamable HTTP server, admin endpoints and reload
src/cli.ts          CLI commands (see `noonien help`); `upgrade` also writes the default config
src/config.ts       backend and runtime wiring
src/settings.ts     versioned JSON settings, v1 migration and resolution caches
src/runtime.ts      shared bootstrap, maintenance tick and reload coordinator
src/secrets.ts      shared owner-only secret resolver (settings/file/keyring)
src/paths.ts        shared path expansion/resolution helper
src/canonical.ts    canonical JSON and digest helper
src/auth.ts         bearer token validation and token-file watching
src/sealing.ts      AES-256-GCM at-rest sealing and reseal support
src/snapshot.ts     versioned export/restore and backup verification
src/diagnostics.ts  the single stderr channel
src/diagnostics-view.ts shared health/doctor/quota diagnostics view
src/health.ts       memory://health and cost signals
src/limits.ts       per-call limits, rate limiter and content hygiene
src/migrate.ts      official server-memory JSONL import
src/graph/          CRDT model: types, operations, hlc, codec, fold, graph, search, purge, transactions
src/store/          shard log, checkpoints, locks and upgrade
src/sync/           backends behind one interface: backend, file, s3, s3-aws, memory
src/gossip/         daemon: config, protocol, transport, server, exchange, replica, membership, knowledge, snapshot
scripts/            release preflight, docs/link checks, benchmarks, fuzz, mesh smoke and MCPB packaging
test/               Vitest: unit, integration, mixed-version and CRDT property tests
docs/               current-state reference set; docs/wayforward/ holds the v3 plan
```

The package ships **three commands**: `server-noonien` (MCP server), `noonien` (CLI) and `nooniend`
(replication daemon). Convergence needs a path between nodes: a shared area for `file`/`s3`, or
peer-to-peer replication for `nooniend` inside the trusted network path.

## Commands

```sh
npm run audit       # npm audit --audit-level=high
npm run check       # Biome: lint + format + import order
npm run typecheck   # tsc --noEmit
npm run test        # Vitest (fast-check property tests live here)
npm run build       # tsc -> dist/
npm run docs:check  # documentation accuracy and links
npm run gate        # all six, audit first

npm run release:check   # release preflight: versions, packaged bins, changelog heading
npm run mcpb            # build server-noonien-<version>.mcpb
```

Gates run **only** when the owner asks, when the commit procedure requires them, or once before a
push/release on the exact tree being shipped. Never run a gate after every change and never wrap or
route around the permission prompt. A passing gate is 0/0/0.

## Current contract (v2 line, 2.1 surface)

- **Wire compatibility**: protocol revision `1`; the nine official tools keep exact names, inputs,
  outputs and messages; the listed extension surface is grouped `find_memory` and `edit_memory`
  (structural actions `update_entities`, `update_relations`, `set_observations`, `merge_entities`,
  `attach_blob`, `delete_blob`), plus
  standalone `decide_memory` (no action selector), `import_graph`, `export_graph` and
  `validate_memory`. Deprecated grouped names (`noonien_find`, `noonien_edit`, `noonien_decide`) and
  flat 1.x/2.0 aliases stay callable and unlisted; `update_observations` exists only on the legacy
  alias surface. There is no separate client SDK package: clients use stdio or Streamable HTTP
  directly.
- **CRDT**: append-only operation log; LWW-Element-Set fold ordered by `(HLC, node, seq)`;
  tombstones for deletes; `shard.compact` metadata is ignored by the fold. A v2 write producing two
  or more operations is one closed transaction with additive `tx`/idempotency metadata (v1 codecs
  ignore/strip it; incomplete transactions are unapplied and reported in doctor/status); a
  single-operation write stays ordinary.
- **Settings**: one versioned JSON file (`version: 2`) is the single runtime source; v1 config and
  environment settings migrate automatically at every entry point with mode `0600` (an existing
  v1 config file is backed up as `.v1.bak`; an environment-only migration has no config backup);
  afterward v1 setting env variables are ignored with a status/doctor hint. CLI operation flags
  override JSON settings.
- **Security and operations**: keep off/bearer auth, bearer token files, TLS/mTLS and
  trust/certificate policy, `revoked`/`behindProxy`/`allowInsecure`, AES-256-GCM sealing and
  `reseal`, peer discovery, the local status listener and `daemon.local.*` settings.
- **Shared internals**: the runtime bootstrap/maintenance/reload coordinator, secret resolver,
  path helper, canonical JSON/hash helper, shard codec, file-lock primitive, layout validator,
  snapshot verifier, diagnostics builder, HTTP response/origin helpers and extension-write path
  are the single implementations; do not add parallel parsers, locks, timers, secret loaders or
  snapshot verifiers.

## Documentation and tests

- **Snapshot-mode docs:** current-state Markdown listed in `docs/README.md` plus root `README.md`
  describes only what exists in current behavior; never list absent/removed features, absence,
  history or diff outside `CHANGELOG.md`.
- **In-binary docs:** keep `GUIDE_MARKDOWN`, `SERVER_HELP`/`DAEMON_HELP`, `cliCommandHelp`,
  `HELP`, tool/resource descriptions and `memory://guide`/`memory://health` aligned with current
  behavior and docs together in the same change.
- **Tests:** unit tests for logic, property tests for CRDT merge/serialization/ordering, mixed
  version convergence tests, transaction/idempotency and migration regression tests; no
  `.skip`/`.only`. Record user-visible changes in `CHANGELOG.md` under `Unreleased` between
  releases, then cut the top heading to `## X.Y.Z (YYYY-MM-DD)` before the Release workflow runs.

## Adding or changing a tool or command

1. Keep the nine official tool names, inputs and outputs exact. The extension surface is grouped
   `find_memory` and `edit_memory`, plus standalone `decide_memory`, `import_graph`, `export_graph`
   and `validate_memory`; declared actions and deprecated aliases live in `src/tool-surface.ts` and
   stay unlisted when deprecated. Hidden legacy grouped tools are filtered from `tools/list`.
2. Model graph changes as additive/tombstone operations in `src/graph/`; never mutate shareable state
   in place.
3. Register names/settings/commands/resources in their single catalogs, then update in-binary
   help/guide and current-state docs (including `docs/whatsnew_v2.md` when a v2 highlight changes).
4. If merge/serialization/ordering changes, extend property tests for idempotence, commutativity,
   associativity and convergence.
5. Read the code and review the diff; do not run gates on your own.

## Editing files safely

1. **Read the target immediately before editing** with `read`; copy exact text including indentation,
   quotes, commas and blank lines (omit the line-number prefix).
2. Keep anchors small and unique. Edit one file at a time; after a rewrite/reformat, re-read before
   editing again. If an edit fails twice, re-read exact content and use `write`.
3. Never edit files with shell `sed -i`, heredocs, `tee`, Python or redirection. Shell is for
   commands, inspection and data computation (`jq`, `rg`, `sort`, `comm`, `diff`).
4. **Format Markdown after editing it.** Biome formats Markdown tables as well as code, and
   `npm run check` (CI) fails on misaligned table columns. After editing any Markdown file — docs,
   README, changelog or skills — run `npx biome format --write <touched-paths>` before committing.
   This is a formatter pass, not a gate, and is required even on a documentation-only push that
   skips the gate; never push hand-formatted Markdown tables without it.

## Rules

- SSOT and no duplication within code/config and within docs; no workarounds; fix the root cause.
- English repository content. Clean tree. Commit finished work locally as the standard operation; push
  only when the owner asks.
- Markdown is Biome-formatted too: a docs-only push skips the gate but must still pass
  `npx biome format <touched-paths>`; otherwise CI's `npm run check` fails on table alignment.
- Releases are automated with release-please and bounded by `.github/workflows/` approval rules: see
  the `server-noonien releases` skill before touching versioning, release configuration or CI
  workflows.
