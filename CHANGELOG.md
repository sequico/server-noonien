# Changelog

Kept concise: hand-written grouped bullets of user-visible changes per release, never a per-commit
dump or internal review log. [release-please][rp] computes the version and creates the tag and the
GitHub Release from the Conventional Commits, but it does not write this file. A change is described
under **Unreleased**; before the Release workflow runs, the top heading is hand-cut to the release
version and date (`## X.Y.Z (YYYY-MM-DD)`), which the release preflight requires exactly.

[rp]: https://github.com/googleapis/release-please

## 2.1.3 (2026-12-28)

- **Public metadata**: restored the permanent README name-history section and shortened the shared public description to the MCP Registry 100-character limit; `docs:check` enforces both from `docs/publication.json` and `README.md`.

## 2.1.2 (2026-12-28)

- **Public documentation**: refreshed the README badge row and rewrote the public guides and references for snapshot accuracy, concise technical prose, corrected protocol/configuration/tool contracts, removed internal planning notes and fan lore, and made README links npm-safe. The release workflow now verifies the packed README and synchronized npm, MCP Registry and MCPB metadata from `docs/publication.json`; `npm run docs:sync` updates those metadata fields and `npm run docs:check` validates the snapshot.

## 2.1.1 (2026-12-28)

- **Tool definitions**: clarified that `find_memory` and `edit_memory` are single grouped MCP tools whose actions are modes, not separate tools, and tightened their purpose and sibling-boundary descriptions plus action references in the official read/write descriptions and server instructions.

## 2.1.0 (2026-12-28)

- **Extension surface 2.1**: `find_memory` and `edit_memory` replace the grouped `noonien_find`/`noonien_edit` names (structural actions: `update_entities`, `update_relations`, `set_observations`, `merge_entities`, `attach_blob`, `delete_blob`), `decide_memory` replaces `noonien_decide` as a standalone conflict tool without an action selector, and `import_graph`, `export_graph` and `validate_memory` add bulk graph transfer and validation; all tool descriptions use the current listed surface and snapshot-mode wording, with concise structured text and `import_graph` annotations matching its snapshot-reconciliation semantics; deprecated grouped names (`noonien_find`, `noonien_edit`, `noonien_decide`) and flat 1.x/2.0 names (including legacy-only `update_observations` and `resolve_conflict`) remain callable and unlisted, while the nine official tools stay exact.
- **Standalone client package retired**: the optional `@sequico/noonien-htclient` package is removed from the repository, build, Docker image, release workflow and documentation in 2.1; it is deprecated on npm and client access uses any MCP client over stdio or Streamable HTTP.
- **Graceful server shutdown**: `server-noonien` handles `SIGINT`/`SIGTERM` for both Streamable HTTP and stdio — draining in-flight HTTP requests, stopping maintenance and releasing the store lock before exit, so an immediate exclusive maintenance command no longer waits on a stale shared lock.
- **Faster writes**: local appends update the authored-shard cache and apply the appended operation delta instead of re-reading and re-folding the shard; the derived checkpoint is flushed by maintenance, compaction or graceful shutdown rather than on every write, and any external change, compaction or unsupported backend falls back to the full decode. Full folds and restarts replay the shard tail safely.
- **Daemon and attachment efficiency**: the daemon health graph shares the replica's decoded operations and releases its fold view after each refresh; pushed attachment metadata triggers eager bounded-concurrency blob fetches with in-flight deduplication, pending/fetch metrics and periodic reconciliation.
- **Purge and diagnostics clarity**: `forget --status` reports marker acknowledgement separately from deferred blob collection with age/grace data; `memory://health` reports pending purge blobs and oldest age with separate warnings; `doctor` reports per-shard compaction generation/time and distinguishes a lazy checkpoint behind the shards from corruption, with checkpoint dirty-age metrics.
- **Benchmark report**: `docs/benchmark_v2.md` replaces the release-2.0.0 evaluation with the four-host cost-model, stress-test, mesh-resilience and v2 feature-validation snapshot.

## 2.0.1 (2026-12-26)

- **Tool descriptions**: sharpened the listed MCP tool and grouped-extension descriptions — purpose, sibling routing, parameter interactions and failure/transaction behavior — without changing any tool names, schemas or results.

## 2.0.0 (2026-12-26)

- **Structured JSON settings and migration**: one `version: 2` JSON settings file (`$NOONIEN_CONFIG_FILE`, `$XDG_CONFIG_HOME/noonien/config.json` or `~/.config/noonien/config.json`) is the single runtime source; v1 config and `NOONIEN_*`/`NOONIEND_*`/`MEMORY_FILE_PATH` environment settings migrate automatically on first start with mode `0600` (an existing v1 config file is backed up as `.v1.bak`; an environment-only migration has no config backup), then v1 variables are ignored and reported by `status`/`doctor`. `SIGHUP` or `POST /admin/reload` reapplies the reloadable profile, limits/hygiene, HTTP policy and runtime policy, while storage, identity, compaction/collection, HTTP bind/TLS, `keyFile` and daemon settings need a restart (and `nooniend` has no reload).
- **Agent-facing embedded help**: complete resource templates with query forms in the server help and field guide, a refusals and troubleshooting section in `memory://guide`, an explicit statement that live tool schemas are the per-field contract, and parity tests over CLI commands, tools/actions, resources and settings. Strict hygiene is documented as a structured limit refusal, and the `set_observations` example no longer suggests `confirm` applies to a new value.
- **Documentation accuracy**: corrected security, migration, backup/restore, tool/result, protocol, CLI and operations guidance across `README.md` and `docs/`, standardized client snippet entry names and config paths, verified Cursor deeplink and VS Code CLI snippets in tests, and aligned `noonien doctor` wording with its optional derived-checkpoint refresh.
- **Scopes, encryption and maintenance**: the `scope` setting with per-scope directories, shards and daemon grants (non-default scopes require mTLS); `keyFile` AES-256-GCM sealing bound to key, location and scope with resumable `reseal`; shared store locks, `compact`, `repair` with sealed quarantine and replica re-pull, `doctor`, `status`, `forget` with purge markers/acks across shards, replicas and blobs, active retention, `audit`, `revert` and `quota`.
- **Grouped extension tools and v2 writes**: `noonien_find`, `noonien_edit` (including `attach_blob`) and `noonien_decide` expose the extension actions; surviving deprecated 1.x extension aliases and the pre-grouping 2.0 `attach_blob` alias remain callable and unlisted; the nine drop-in tools stay exact. Writes producing two or more operations are closed v2 transactions with additive `tx`/`idempotency` metadata, applied all-or-nothing by v2 peers, with dry-run previews and actor/scope idempotency keys across extension writes, HTTP extension write headers and the CLI commands that document the flags.
- **History, provenance and retrieval**: `asOf` reads, `memory://entity/{name}/versions`, explicit `(since, until]` change windows, `memory://diff{?from,to}`, `read_history` filters and filtered subscriptions; observation metadata (`source`, `expiresAt`), confirmations, per-field clears, canonical aliases and rename/merge metadata copying; BM25 ranking with language-neutral Unicode/CJK tokenization, structured filters, graph proximity, bounded trigram fallback, matched-observation results and paging.
- **Attachments, export and restore**: content-addressed blobs via `attach_blob`, `memory://blobs/{hash}`, canonical alias resources, replication routes, blob GC and export/restore bundling; per-scope quotas; versioned JSON snapshots with fold digest, Markdown graph/history view, `export`, `restore`, `verify-backup`, `memoryFilePath`/`MEMORY_FILE_PATH` auto-import and `noonien import` for official JSONL or snapshots.
- **Streamable HTTP, auth and operability**: `/mcp` on both protocol eras, bearer auth with static tokens or mode-0600 token files, Host/origin allowlists, TLS/mTLS, payload caps, compression, graceful drain, `/metrics`, `memory://health`, mesh `/sync` view, loopback status listener and `noonien status`. Authenticated non-loopback HTTP requires TLS or an explicit trusted proxy; secret-bearing config files require mode `0600`; legacy sessions stay bound to their subject, refresh policy on changes and evict oldest past 256; non-default daemon scopes require mTLS.
- **Replication and SDK**: peer-to-peer `nooniend` with discovery, TLS/mTLS/trust and revocation, scopes, digest/coverage routes, resumable shard snapshots with purge filtering, corrupt-replica recovery and blob pull; typed `@sequico/noonien-htclient` HTTP and in-process SDK.
- **Service hardening**: per-peer gossip limits and backpressure, TLS 1.2/1.3 minimum and cipher policy, operation actors and sessions, least-privilege tool profiles, strict/permissive hygiene, limits, rate limits, timeouts, cancellation, conditional writes with structured refusals, and incremental checkpointed folds with health/coverage reporting.
- **Official-server conformance**: the nine tools align with pinned `@modelcontextprotocol/server-memory@2.2.4`; `create_entities` deduplicates observations repeated within one entity and `create_relations` reports skipped relations with the official notice.
- **Focused surface**: removed non-core OAuth/hybrid auth, connector plugins and packages, OTel traces, local viewer, webhooks, prompts, the embedding provider extension, `find_duplicates`, `POST /blobs`, `POST /admin/profile`, `noonien query|merge|consolidate`, `noonien blob put`, `memory://about|brief|history/search` and confidence/validity/trust ranking.
- **Agent and operator guidance**: self-documenting binaries (`server-noonien --help`, `noonien help`, `nooniend --help`), in-band `memory://guide`, tool descriptions and output schemas, `noonien setup` client configuration, and the layered documentation set aligned by `npm run docs:check`.
- **Evaluation, packaging and support**: `docs/evaluation.md` records measured efficiency, effectiveness, two-host validation and comparison; the MCPB bundle, npm packages and MCP Registry publication ship from the Release workflow; Node.js 24 or later is supported (`engines.node >= 24`) with development and CI on Node 26.

## 1.4.2 (2026-12-24)

- **Node.js 26 or later is required** (the active LTS; the type toolchain and CI run on Node 26).
- **npm does not enforce the Node 26 baseline on install** (`engine-strict=false`): a builder on an
  older Node, such as Glama's Node 24 container, can still install and build; Node 26 remains the
  baseline in `engines`, `.nvmrc`, CI and the Dockerfile.

## 1.4.1 (2026-12-23)

- **A shard object with a multipart ETag reads and stats normally**; only a conditional write
  refuses the unusable token, instead of one such object failing every read.
- **A leftover daemon knowledge file in `NOONIEN_DIR` no longer blocks maintenance on the `s3`
  backend**, which no daemon owns.
- **An inbound caller's discovery candidate is a validated `host:port`**: a malformed announced
  address is never offered to the probe set, even when its host matches the source.
- **A legacy subscriber to a concrete `memory://changes?since=…` URI is notified** on a
  mutation, as one subscribed to `memory://changes` already was.
- **The `resolve_conflict` description and the protocol limits state the real behaviour**: the
  clock-skew clamp can still lose to an extreme clock, a push batch is 8 MiB except one larger
  operation, and `/peers` and `/membership` include the local node.

## 1.4.0 (2026-12-06)

- **A mutation that writes nothing no longer announces an update**: `resources/updated` is sent only
  when the call actually changed the graph — a create whose name exists, a delete that matched
  nothing, an update with no effect or a `set_observations` that already held the value is silent.
- **The three additive tools advertise `idempotentHint`**, as the official server does: creating
  an entity, a relation or an observation that already exists is a no-op.
- **A shard already over the byte threshold is compacted at the server's startup attempt**, not only
  once this session has grown it, so a short session no longer leaves it uncompacted; a pass that
  lost its race is retried when the backoff elapses even if nothing else changed.
- **A shard whose last write was cut short is closed before the next append**, instead of gluing the
  new operation onto the torn bytes and losing it: the fragment never was an operation, so it is
  dropped (a line that parses as JSON is kept).

## 1.3.1 (2026-12-03)

- **The `memory://changes{?since}` resource refuses a malformed moment**, as the tool does, instead of
  answering it with the default window.
- **A puller that truncates a page cannot stall or crash the daemon**: a page that carries no
  complete operation is refused with a named error instead of a silent empty pull, and a connection
  that breaks mid-response is the connection's error, not the process's.
- **`set_observations` reports `unchanged` when the key already holds the value**, instead of claiming a
  replacement that never happened.
- **`find_nodes` keeps a field ahead of a word position**: a name prefix at any position still beats
  an exact type match, and a type prefix still beats an observation, as the ranking promises.
- **Every distribution carries the licence**: the MCPB bundle stages `LICENSE` and `NOTICE`, and the
  container image copies them; the notice now names the documents that exist.
- **A daemon that fails to start leaves no ownership record**: the file written before the listener
  opens is removed when binding fails, so a port clash can no longer stop the server and
  `noonien compact` from collecting for ever.
- **A peer frontier may only name a safe node id**: an unsafe author would be merged into the
  retired frontier and make the next daemon start refuse the file it had written; such a record now
  keeps a blanket instead.
- **`export --keep` validates its value**: a typo is refused instead of silently disabling retention,
  `0` keeps every snapshot, and `noonien help` documents the flag.
- **A shard is served in sequence order, so a paged pull cannot skip an operation**: the gossip
  route pages by the last sequence received, and the fold order could let a recovered or legacy
  operation with a higher sequence sort earlier and be skipped for ever.
- **`doctor` reports a real orphan, not a stale one**: a relation added and then properly deleted no
  longer counts, and the relation itself is named instead of a bare count.
- **A malformed last line that ends with a newline is corruption, not a torn append**: a rewrite
  now refuses to erase it, as it does for corruption anywhere else in the shard.
- **The read tools take the official server's own options** — `entityTypes` on `read_graph` and
  `observationLimit` on `read_graph`, `search_nodes` and `open_nodes`, which adds `observationCount`
  to each entity.
- **`create_entities` reports the names it skipped**, with the official server's notice, instead of
  returning the created entities alone.
- **`add_observations` collapses a content repeated in one request**, as the official server does;
  `create_entities` still preserves the duplicate contents it is given.

## 1.3.0 (2026-11-10)

- **Seven new tools.** `read_changes` reads only what moved in a window, with the names deleted in
  it; `find_nodes` searches the way a query is written (every word must match, a word matches a
  prefix, results are ranked) beside the literal `search_nodes`; `expand_nodes` walks a neighbourhood
  out from the entities named; `resolve_conflict` settles an element two machines wrote with a stamp
  newer than anything in the log; `find_duplicates` proposes pairs that may be the same thing, by
  normalised name or by content; `read_history` reports who wrote an entity and when; and
  `set_observations` keeps a `key: value` fact current, collapsing a drifted twin.
- **`read_conflicts` now carries what each node left and when**, not just its name, and
  `merge_entities` takes a `dryRun` that reports the observations joined, the relations repointed and
  the name that disappears without writing anything.
- **The `read_changes` window is also a resource**, `memory://changes` for the last five minutes and
  `memory://changes{?since}` for a moment you name, subscribable like the graph.
- **`noonien stats` and `noonien doctor`.** `stats` counts the graph, the type spread, the largest
  entities and what nobody has confirmed in 90 days (`--json` for a timer); `doctor` verifies the
  store — parse errors, torn lines, orphan relations, shards untouched for a week — and exits 1 on a
  defect, read-only. `noonien export --out <dir> --keep <n>` writes dated snapshots and prunes the
  oldest beyond `n`.
- **Compaction runs outside the write path and by bytes.** `NOONIEN_COMPACT_BYTES` (default 8 MiB of
  growth) trips with the existing operation count, a timer in the server runs the pass (with one
  attempt at startup, because a session may close first), and a failed pass backs off instead of
  retrying on every mutation. The folded graph is unchanged by construction.
- **Richer tool descriptions and parameter docs.** Each tool now says when to
  reach for it instead of a sibling, what happens to an entity that already exists, and how a batch
  fails; every parameter carries a description. Names, inputs and outputs of the nine are unchanged,
  so a drop-in client sees the same surface — only the metadata an agent reads got fuller (Glama's
  TDQS scored the inherited one-sentence descriptions at 2.8-3.8 of 5).

## 1.2.0 (2026-11-08)

- **`noonien compact` maintains every `*-import` shard in the directory, not only this node's.** A
  replica kept a peer's shadowed import adds for ever, contested in `read_conflicts` with no host
  able to clear them; an import shard only ever adds and a tombstone is never dropped, so any node
  can prune it — and a repeat pass still rewrites nothing.

## 1.1.2 (2026-10-26)

- **Security.** `zod` is held above the advisory on oversized constrained collections
  (GHSA-mrhx-c7xc-m3w5), which every operation, shard line and tool input is validated with.

## 1.1.1 (2026-10-21)

- **Default listen port `49778`**, selected from the dynamic range because a private mesh configures
  one port on every peer instead of discovering it.
- **Safer mesh coordination**: only a certificate marks a peer alive; unauthenticated callers are
  no longer adopted from request headers; inbound pushes count as the pusher's own knowledge; peers
  never exchanged with no longer freeze collection; shard and candidate ceilings are enforced; and
  corrupt shard lines are reported with locations and never erased silently.
- **Safer writes and locks**: two servers on one node id no longer strand each other's writes; a
  stale lock is stolen in either clock direction; an append is synced before acknowledgement; and an
  unreadable durable peer record becomes a blanket instead of reading as empty.
- **Storage and daemon efficiency**: S3 multipart ETags read normally; `s3` lock contention uses the
  same budget as `file`; the daemon decodes at most the shard ceiling, reconciles shards in bounded
  parallel batches, serves large `/graph` requests via shards (`413` above 50 000 operations),
  refuses remote pushes for the local shard with `403`, and writes peer knowledge only when it
  changed.
- **Packaging and release**: the README carries the mcprush grade badge beside Glama, the container
  runs as the unprivileged `node` user, the release workflow pins `mcp-publisher` by version and
  digest, and the gate runs `npm audit --audit-level=high`.

## 1.1.0 (2026-10-16)

- Add `update_entities` (rename an entity and/or change its type, keeping its observations and its
  relations) and `update_relations` (change a relation's type or repoint its endpoints) — the edits
  the official nine have no operation for.
- Add `update_observations` (replace an observation content), `merge_entities` (union two entities,
  repointing their relations) and `read_conflicts` (the elements more than one node wrote) as further
  extensions, and give `read_graph`/`search_nodes` an optional page and entity-type filter. The
  server's `instructions` name them and each description says what it replaces, so a model reaches
  for an update or a merge instead of composing delete + create.
- Re-probe a discovery candidate as soon as a refresh proposes it again, so a peer that moved port is
  adopted at once, and warn when `NOONIEND_ADVERTISE` and `NOONIEND_LISTEN` disagree on the port.
- `nooniend` POSTs `{ node, watermark }` to `NOONIEND_HOOK_URL` when the stable watermark advances, so
  a listener learns that a peer wrote something (best effort; it never announces a regression).
- Change the default `nooniend` listen port to `27878`. A mesh must run one port on every node — a
  discovery seed carries none and takes the dialer's own — so upgrade the nodes together, or pin
  `NOONIEND_LISTEN` while they are mixed.
- Document the `nooniend` wire protocol in [`docs/protocol.md`](docs/protocol.md); the README's daemon
  API section now points to it.
- Disclose the package's one process spawn — `execFile` without a shell, in `nooniend` only and
  opt-in — in [`SECURITY.md`](SECURITY.md).

## 1.0.2 (2026-10-10)

- Discovery: a peer joins the mesh only after its identity handshake, so a device that does not run
  `nooniend` is never adopted, and the sources are re-read periodically so a node joining the network
  is found without a restart.

## 1.0.1 (2026-10-08)

- Ship `mcpName` so the MCP Registry can verify npm ownership.

## 1.0.0 (2026-10-08)

- Release `server-noonien` 1.0.0: the MCP server, the `noonien` CLI and the `nooniend` daemon.
