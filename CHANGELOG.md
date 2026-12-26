# Changelog

Kept concise: one line per release, written by hand. [release-please][rp] computes the version and
creates the tag and the GitHub Release from the Conventional Commits, but it does not write this
file. A change is described under **Unreleased**; cutting a release turns that heading into the
version and its date.

[rp]: https://github.com/googleapis/release-please

## Unreleased

- **owner decision follow-ups**: a daemon serving a non-default scope refuses to start without mTLS, legacy HTTP sessions have an explicit 256-session ceiling with oldest-first eviction, lock heartbeats stay pinned to their inode with identity-checked release/steal, recreated shards continue above every prior purge-ack frontier, and the release preflight requires the changelog top heading to name the release version instead of `Unreleased`.
- **second-pass review hardenings**: concurrent writes no longer join another turn's staged transaction, historical cuts and reverts keep transactions whole and restore logical metadata/alias/settle stamps, absent-entity restores clear hidden surviving observation slots, purge content digests cover annotation sources and settle values, seal AAD binds the scope, memory backend tokens stay monotonic across delete/recreate, lock release reports guard failure without leaking, dry-run staging writes no purge baseline ack, health reports incomplete transactions, HTTP accepts configured bodies above the SDK's 4 MiB default and applies the configured cap through both eras, reload refuses bind/TLS changes, legacy client aborts cancel in-flight calls, modern `_meta["io.noonien/session"]` applies, resource listing/subscriptions require `memory:read`, write responses are never refused after commit, batch rename projections and `relationTypes` caps are enforced, help/version skip migration, `--apply --dry-run` is refused, and the in-process client mirrors `verify-backup` failure shapes.
- **correctness and security hardenings**: staged transaction writes stay visible only to their authoring turn, incremental folds fall back safely around incomplete transactions and purge changes, checkpoints cover idempotency records and validate the full fold on inspection, sealing authenticates ciphertext with its key and location while refusing plaintext and swapped payloads, HTTP enforces a Host allowlist and the configured payload cap, grouped batches validate every entry and dry runs skip blob writes and notifications, and gossip validates resumed snapshots, pushed lines and corrupt blob recovery.
- **focused memory surface**: removed the non-core OAuth/hybrid auth, backend and connector plugins, connector package, `confidence` metadata, `POST /blobs`, schema/migrations, decision queue, saved patterns/queries, MCP tasks/elicitation/completions, trust ranking/validity, local viewer, events/webhooks and OTel traces; added matched-observation `find_nodes` results with `observationLimit`/`snippets`, a bounded trigram fallback and bearer token simplification. Also removed `memory://about`, `memory://brief`, `memory://history/search`, `noonien query`, `noonien merge`, `noonien consolidate` (with its prompt and module), `POST /admin/profile` and `noonien blob put`; added `read_history` content/key filters, `find_nodes` `sort: "recent"`, `expand_nodes` `relationTypes` and `memory://diff{?from,to}`. Further trimmed the MCP prompts, the optional embedding provider extension and `find_duplicates` (with duplicate health counts); added `read_history` `since`/`until` and `find_nodes` `updatedAt`/`changedBy`.
- **v2 transactions and idempotency**: every v2 write is transactional when it produces more than one operation (single operations stay plain operations; only v1/legacy operations are untagged), with additive `tx`/`idempotency` metadata, all-or-nothing folding of incomplete transactions, `dryRun` preview and actor/scope idempotency keys on extension writes, HTTP headers and CLI flags, cross-node conflict reporting and revert integration; the nine official tools are unchanged.
- **v2 JSON settings and seamless migration**: one `version: 2` JSON settings file is the single runtime source, v1 config/environment settings migrate automatically at every entry point with `.v1.bak` backup and mode `0600`, v1 variables are ignored afterwards with a `status`/`doctor` hint, and tool aliases remain the only compatibility aliases.
- **v2 capability-preserving simplifications**: shared canonical JSON/hash, path-expansion and owner-only secret helpers, runtime bootstrap/maintenance/reload coordinator, unified shard decoder, file-lock primitive, layout key validator, snapshot verifier, diagnostics builder and shared HTTP response/origin helpers; sealing, TLS/mTLS/trust, bearer token files, peer discovery and the local status listener remain first-class.

## 2.0.0 (2026-12-25)

- **Node.js 24 or later is supported**: `engines.node >= 24`, while development, CI and the type toolchain baseline Node 26 (the active LTS) and also check Node 24.
- **as-of reads (v2 F1)**: `memory://knowledge-graph?asOf=<ISO>` and `memory://entity/{name}/versions`, explicit `(since, until]` windows on `read_changes` and the changes resources, and a single query-aware resource dispatcher.
- **conformance guard (v2 F8)**: the nine tools are checksummed against pinned `@modelcontextprotocol/server-memory@2.2.4`; `create_entities` deduplicates repeated observations and `create_relations` reports `skipped` relations plus a notice.
- **zero-friction adoption (v2 F9)**: `MEMORY_FILE_PATH` auto-import on the first MCP server start, `noonien setup` for supported clients, and `docs/clients.md` as the one copy of client snippets.
- **filtered watch (F2)**: per-URI subscription filters on the changes resources, concrete-URI tracking for both protocol eras and malformed-filter refusals.
- **trust and provenance (F3/F33)**: observation metadata (`source`, `confidence`, `expiresAt`, confirmations, validity intervals and supersession), `set_observations` metadata fields/confirm, `review`, bitemporal `validAt`, and metadata copying on rewrites.
- **checkpointed fold (F4)**: incremental per-shard fold state persisted at `state/<node>/checkpoint.json`, coverage route and checkpoint report in `doctor`.
- **scopes and layout (F5)**: `NOONIEN_SCOPE`, per-scope directories/daemons/capabilities and the internal object layer on all backends.
- **hybrid retrieval (F6)**: BM25 ranking with language-neutral Unicode tokenization, accent stripping, CJK segmentation, structured filters, graph proximity, trust ranking and embedding plug-in with RRF.
- **Streamable HTTP and operability (F7)**: `/mcp` on both protocol eras, bearer/OAuth auth, origin checks, TLS, `/metrics` and traces.
- **verified restore and export (F8/F15/F31)**: versioned JSON snapshots with fold digest, Markdown graph/history view, export markers, `restore`, `verify-backup` and blob bundling.
- **MCP-native surface (F10)**: prompts, template/prompt completions, progress notifications, logging channel and opt-in elicitation confirmation on extension writes.
- **self-describing health (F11/F21)**: `memory://about`, `memory://health`, knowledge metrics, mesh `/sync` view, loopback token listener and `noonien status`.
- **guided maintenance (F12)**: `consolidate` (merges, conflict settle, review items, `--pick`, `--submit`) and `repair` with quarantine and generation bump.
- **hardening and encryption (F13)**: gossip per-peer limits, backpressure, TLS minimum policy, store locks, AES-256-GCM sealing and `reseal`.
- **actor, profiles and audit (F16/F17/F34)**: stamped operation actors, least-privilege tool profiles with admin reload, `audit`, `revert` and operation sessions.
- **verified deletion and retention (F18)**: `forget`, purge markers/redactions/acks, purge view across reads, active retention enforcement, and blob purge linkage.
- **limits and cancellation (F19)**: per-call payload/batch/observation/response limits, rate limits, timeouts/cancellation and permissive/strict hygiene.
- **schema and migrations (F22/F35)**: advisory per-scope schema, `memory://schema`, declarative `migrate`, leases and per-target applied markers.
- **extensibility and tasks (F23)**: backend plugin contract, one extension config and opt-in MCP tasks.
- **conditional writes (F24)**: optional graph-version preconditions on extension writes with structured refusals preserved on grouped, deprecated and modern tool results.
- **decision queue (F25)**: replicated `decision.record`, `propose_decision`, `memory://decisions`, `inbox`/`decide`.
- **viewer, events and webhooks (F26/F27)**: local read-only-by-default `/ui` inspector, declarative event rules and signed Standard Webhooks delivery.
- **aliases and queries (F28/F29)**: canonical aliases on rename/merge, `resolveAliases`, `memory://alias`, declarative patterns and saved named queries.
- **quotas and usage (F30)**: per-scope quotas, write-path guard and usage resources/metrics.
- **attachments (F32)**: content-addressed blobs, `attach_blob`, `memory://blobs`, `POST /blobs`, blob replication routes and export/restore bundling.
- **bootstrap, historical search and ecosystem (F36/F37/F38)**: shard snapshots, `includeDeleted`/`asOf` historical search, connector runner and typed client package.
- **agent guidance in the binary**: `initialize` instructions, tool descriptions, prompts and `memory://about` conventions cover the full v2 surface so agents can use features without reading external docs.
- **self-documenting binaries and guide**: `server-noonien --help`/`--version`, `noonien help [command]` and `<command> --help`, and `nooniend --help`/`--version` document every command, tool, action, resource and setting from the binary itself; the MCP server serves the self-contained `memory://guide` field guide (workflows, limits and examples) and every tool output field carries a description.
- **layered documentation set**: `docs/README.md` maps the guides by audience and reading path; new getting-started, MCP tools/resources, CLI, concepts, recipes and extensions/SDK references open with at-a-glance summaries and detailed examples, and existing guides carry summaries and examples without duplication.
- **v2 evaluation report**: `docs/evaluation.md` records measured efficiency and effectiveness, two-host validation evidence, limitations and comparison with the official server and hosted memory services.
- **documentation and in-band guidance audit**: refreshed the v2 documentation set, cover and demo assets with current capabilities; aligned tool schemas, prompts, CLI help, `memory://guide` and `memory://about` with actual behavior; fixed client-id validation and added saved-query completion coverage in `docs:check`/tests.
- **release distribution**: the Release workflow builds the MCPB bundle from the tagged tree and attaches it to the GitHub Release alongside the npm and MCP Registry publications.
- **standalone SDK packages**: `@sequico/noonien-htclient` and `@sequico/noonien-connectors` are documented with package READMEs and publish from the Release workflow with npm provenance alongside `server-noonien`.
- **grouped extension tools**: the flat extension tools are grouped into `noonien_find`, `noonien_edit` (including the `attach_blob` action) and `noonien_decide` (each with a required `action`); deprecated 1.x extension names — `attach_blob` included — stay callable but unlisted and return their legacy result shape, and the nine official tools are unchanged.
- **structured configuration**: one JSON configuration file (`$NOONIEN_CONFIG_FILE` or `~/.config/noonien/config.json`) groups settings into sections with validation, leaving a small canonical environment override set; every legacy `NOONIEN_*`/`NOONIEND_*` name remains accepted as a compatibility alias. `noonien upgrade` writes a starter config file when missing, and `SIGHUP` or `POST /admin/reload` reapplies the reloadable non-bind subset (profile, limits/hygiene, HTTP auth/origin policy, runtime policy).
- **scaling foundations**: cost-model benchmarks on the `file` backend (fold, read after write, checkpoint write/load/size, heap at 20k/50k ops), operator cost guidance in README, a placement seam in the collection gate, a versioned content-addressed shard snapshot manifest, and cost signals (`shardsHeld`, shard ceiling, operation count, fold time, checkpoint age/size) in health/about/status/doctor and metrics; the 1,000–10,000-node plan moved into the v3 forward plan.
- **performance choices**: compressed Streamable HTTP responses (Brotli/gzip for JSON and SSE), S3 metadata listing without shard GETs, cached gossip snapshots and per-scope folded graphs, cached BM25 index and memoized fold views, plus server-creation metrics.
- **remaining v2 completions**: decision arrays in changes, alias-aware versions/expansion, purge filtering on gossip/restore, daemon corrupt-replica re-pull, blob pull between daemons, event rules and SDK EventsExtension, schema warnings/metrics, graceful HTTP drain, shared HTTP rate limiting, backup verification failures and richer Markdown export.
- **runtime optimizations**: tool schemas are built once per process and reused by per-request HTTP servers; health, about, consolidation and search share one cached fold view, adjacency index and graph versions; checkpoints are gzip-compressed; configuration resolution caches file stats and resolved environments; snapshot transfers stream gunzip, hashing and JSONL decoding; duplicate detection precomputes keys with trigram blocking; metrics scrapes reuse a short health/quota cache.
- **authentication hardening**: `hybrid` mode combines OAuth and static bearer tokens; authenticated non-loopback HTTP requires TLS or an explicit trusted proxy; OAuth JWKS refreshes on key rotation, rejects unknown `kid`, checks key `use`/`alg` and applies fetch timeouts; OAuth `profile` claims are validated, scopes can come from role/group mappings with configurable defaults, and introspection rejects revoked tokens; the single bearer token supports scopes/profile/expiry, bearer token files reload on change, secret-bearing config files require mode `0600`, legacy sessions stay bound to their authenticated subject and refresh their profile and read permission on token changes.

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

- **The default listen port is `49778`**, selected from the dynamic range (49152-65535). The service
  is meant for a private network — Tailscale or another VPN — where the port is configured on every
  peer instead of looked up, so no reserved number is needed; a mesh runs one port on every node.
- The README header carries the mcprush grade badge next to the Glama one, both linking to the
  server listing.
- **Two servers on one node id no longer strand each other's writes.** An append now carries the
  shard state its sequence numbers were derived from, so the writer that loses the race is refused
  and re-derives: both operations land on their own sequences and every peer receives both, instead
  of two operations sharing a sequence that no peer at that sequence ever sees.
- **Only a certificate marks a peer alive.** Reviving health on an announced header let any host
  that could open a socket keep a member that no longer answers "reachable", which suspended
  tombstone collection across the mesh; the round that reaches the peer is what revives it now.
- A lock nobody refreshes is stolen by its age in **either** direction, so a lock replicated from a
  machine whose clock runs ahead no longer stalls every write for the full deadline — and a steal
  that failed no longer spins the retry loop without pausing. An append is synced before it is
  acknowledged, so a write the server confirmed is on disk.
- A durable peer record the daemon cannot parse leaves a **blanket** instead of reading as "this
  peer holds nothing"; the record is synced before the rename and an empty one stops the daemon,
  because the only way it appears is a crash that lost the write.
- On S3, a shard object with a multipart ETag reads and stats normally — only a conditional _write_
  refuses a token the store cannot use, instead of one such object failing every tool call.
- Bound what an unauthenticated request can grow: the discovery candidate set and the forgotten
  versions carry the peer set's ceiling, and a round exchanges with a bounded number of peers at
  once instead of opening one exchange per peer in a single burst.
- Cap the daemon's decode cache at the store's own shard ceiling, so above 256 shards a read no
  longer re-decodes the mesh; report an import's skipped lines once per kind instead of once per
  line, which a pretty-printed `memory.json` turned into a hundred thousand blocking writes.
- Refuse a `NOONIEND_ADVERTISE` value that is not a `host:port` at startup, instead of letting every
  peer drop the entry and leaving the node a member nowhere.
- **A corrupt shard line is now something an operator can find.** The decoder names the lines it
  dropped and reports that corruption once per shard instead of once per read — a peer repeating the
  same body no longer writes the same warning every round — and a rewrite that would erase an
  unreadable line refuses with the line numbers in the message.
- On `s3`, contention is waited out on the same budget the `file` backend gives a lock, with a
  growing pause between attempts, instead of giving up after five immediate retries.
- `npm run gate` (and CI) now runs `npm audit --audit-level=high`, and the release workflow pins
  `mcp-publisher` by version and digest instead of downloading `latest` next to an OIDC token.
- **Security.** A caller that is not a member yet is no longer adopted from the headers of its
  request: nothing it sends becomes membership and its id is never taken on trust. It is offered as a
  discovery candidate instead — the host the request came from, the port it announces — and joins
  only after answering `/info`, so a statically-seeded joiner is still discovered by its seed while an
  address announced for another host is never even probed.
- Record what an **inbound push** carries as the pusher's own knowledge: it authored those
  operations, so it holds them, and the elements it delivered stay frozen even if it never answers
  again — instead of reading as uncontested once it is gone.
- Collection is no longer frozen for ever by a member this node never exchanged with: such a peer cannot
  hold a _causally aware_ competitor — that requires the tombstone, and an operation of this node
  leaves here only through a push, which is recorded with the receiver's post-push high-water mark —
  so it no longer counts as "could hold anything" and blocks every deletion on the mesh. The peers
  tolerated this way are published as `noonien_gossip_unreached_peers`.
- Bound the shards a node takes on: the store refuses a new one past the same ceiling a peer may
  advertise (answering `507`), so neither a pushed node id nor an advertised one can fill the
  directory.
- Reconcile shards in bounded parallel batches instead of one round trip each, so a fresh node
  catches up in batches and one round never becomes thousands of simultaneous requests.
- Order each entity's observations while folding instead of sorting every addition in the graph at
  once: restricting a total order to a subsequence keeps the result identical, and the graph-wide
  comparison sort (and its temporary list) is gone.
- Write the daemon's knowledge record only when a round changed it, instead of on every round.
- Cap what one request can ask of the daemon: `/graph` answers `413` above 50 000 operations and asks
  for the shards instead, and the pushed-body cap is configurable per server.
- Answer a push for the local node's own shard with `403` instead of an internal error.
- Run the container as its unprivileged `node` user, keep the S3 not-found predicate named for its
  backend, and export fewer internals.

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
