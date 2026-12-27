# v2 optimization plan

> **Forward-looking plan.** This document describes optimizations planned for the v2 (2.x) line,
> derived from the measured snapshot in [`docs/benchmark_v2.md`](../benchmark_v2.md). It is not
> current behavior; current behavior is described in [`README.md`](../../README.md) and
> [`docs/plan.md`](../plan.md).

## Purpose and baseline

The four-host benchmark of `server-noonien 2.0.1` (file backend, Node.js 26.15.1, four-node mesh)
shows a functionally complete and resilient v2 surface: 128/128 v2 feature-validation scenario runs
passed and the mesh converged, replicated blobs, enforced purge, caught up an offline node and
recovered a corrupt replica without manual intervention. The measured bottleneck is the **write
path**, with secondary opportunities in daemon memory and replication latency.

The plan keeps the v2 compatibility contract unchanged: the nine official MCP tools, grouped
extension tools, resources, shard format, wire protocol revision and CRDT fold semantics stay as
they are. It targets faster writes, lower daemon footprint and clearer operational visibility. The
core write-path design is deliberately simple: keep the server's own write in its in-memory caches
through a trusted append path, apply only the appended operations to the fold, and move checkpoint
persistence off the response path onto the existing maintenance cadence.

### Baseline findings that drive the plan

| Finding                                                                         | Measured baseline                                                                                                                                                    | Consequence                                                                                                                  |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Write cost grows with retained shard size                                       | read-after-write 20k → 50k: 590 → 1,290 ms (`node2`), 712 → 1,815 ms (`node3`), 1,533 → 3,930 ms (`node4`), 2,518 → 4,955 ms (`node1`) — 2.0–2.6×                    | Every append currently re-decodes the authored shard and rebuilds derived state; write-heavy graphs degrade as the log grows |
| Concurrent single-observation writes are slow                                   | 8 clients × 400 calls on a 6k–8.4k-op shard: 1.45–8.32 qps; p50 958–4,923 ms                                                                                         | Interactive agent writes are latency-bound; batching into `create_entities`/batch writes is 150–947 entities/s faster        |
| Checkpoint persistence sits on the write response path                          | `noteAppended` calls `currentGraph()`, which serializes and writes the derived checkpoint after each write                                                           | Every write pays a full-state serialize + gzip + object write; crash safety does not require it on the response path         |
| Current-state reads are already efficient                                       | 2,000 entities: 13.8–92.1 ms; 228,447 B → 13.8 KB gzip (16.6×) / 6.4 KB Brotli (35.5×); 20k/50k checkpoint ~11% / ~9% of shard                                       | Keep read latency and checkpoint footprint; do not trade them for write speed                                                |
| Mesh convergence is fast; mesh write rate follows the local write path          | 4,000 entities / 4,000 relations converge to one digest in 1.01 s (1.53 s from last write); mesh read 23–64 qps; tailnet ping p50 9–101 ms                           | Network is not the first bottleneck; write-path fixes raise mesh throughput too                                              |
| Blob propagation waits for anti-entropy scheduling                              | 16 × 64 KiB blobs fully replicated in 9.62 s with a 2 s anti-entropy interval                                                                                        | Attachment metadata can trigger eager, parallel blob transfer instead of waiting for the next round                          |
| Daemon RSS is high relative to the server                                       | At 4,299 entities / 4 nodes: daemon 380–392 MiB, server 177–285 MiB; store 8.28–8.54 MB/node                                                                         | Profile and remove duplicate per-scope graph/operations retention; full replication still bounds an island                   |
| Purge marker acknowledgement vs deferred blob collection is ambiguous in status | After `forget`, all four nodes ack the marker; three replicas still report `pendingBlobs` (4 hashes) and `doctor` warns “purge marker still pending acknowledgement” | Separate marker-ack status from deferred-blob-gc status in `forget --status`, `doctor` and `memory://health`                 |
| Feature coverage is complete across hosts                                       | 32/32 scenarios on each of `node1`–`node4` (128/128); no behavioral divergence across hosts                                                                          | Optimizations are performance/operability work, not feature repair                                                           |

The single-host absolute numbers vary with host class and load (`node2` has 16 logical CPUs,
`node3` 8, `node1`/`node4` 4 vCPUs); the relative scaling behavior is consistent across all hosts.

### Root causes in the write path

The measured scaling has four distinct causes in the current write path, not only file decoding:

- `commitTransaction()` invalidates the authored shard cache and the merged operation array after
  every append, so the next graph read re-reads and decodes the whole shard.
- `collect()` rebuilds the merged operation map and array across all shards, while `snapshots()`
  rescans every cached operation to recompute `maxSeq` and `generation`.
- `planIncrementalShard()` runs `retainsApplied()` and `rewritePreservesApplied()` over the whole
  changed shard, encoding every old and new operation; multi-operation writes also scan transaction
  groups across the snapshot set.
- `applyCachedFold()` rebuilds `FoldState.graph()` and `persistCheckpoint()` serializes, compresses
  and atomically writes the complete derived state on every changed write.

## Goals and success criteria

Targets are measured on the same four-host benchmark panel and workloads as
[`benchmark_v2.md`](../benchmark_v2.md), on the same hardware classes.

| Goal                                                         | Baseline                                                                                                 | Target                                                                                                                                                                                                     | Guardrail                                                                                                                    |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Make per-write cost proportional to the appended batch       | 50k/20k read-after-write ratio 2.0–2.6×; full own-shard decode, merge and rewrite verification per write | 50k/20k read-after-write ratio **≤ 1.5×** on every host; a local append updates only the batch and the delta fold                                                                                          | Full-decode/full-fold fallback on cache miss, external rewrite, compaction generation change, restart or unsupported backend |
| Raise concurrent single-observation write throughput         | 1.45–8.32 qps at 6k–8.4k operations                                                                      | **≥ 4× qps** and **≥ 4× lower p50** on each host at the same workload; p50 ≤ 500 ms on the faster hosts                                                                                                    | No lost operations; torn-line and concurrent-writer tests stay green                                                         |
| Remove checkpoint serialization from the write response path | Blocking checkpoint serialize/gzip/write per write                                                       | **0 checkpoint work on the HTTP/tool-call response path** in steady state; the derived checkpoint is dirty in memory and flushed by the existing maintenance tick, before compaction and on graceful close | Graceful shutdown flushes pending state; a crash recovers by applying the shard tail from the last checkpoint                |
| Preserve read performance                                    | read_graph 2,000 entities 13.8–92.1 ms; gzip/Brotli ratios 16.6× / 35.5×                                 | Read latency regression **≤ 10%**; compression ratios unchanged within 2 percentage points; checkpoint size growth **≤ 10%**                                                                               | Cost-model read budgets stay enforced in CI                                                                                  |
| Reduce daemon memory at the reference mesh workload          | Daemon 380–392 MiB at 4,299 entities / 4 nodes                                                           | **≥ 30% reduction** (≤ 250–270 MiB) after profiling, with no throughput regression                                                                                                                         | No increase in server RSS; collection gate and membership caches unchanged                                                   |
| Shorten blob propagation                                     | 16 × 64 KiB in 9.62 s at a 2 s anti-entropy interval                                                     | **≤ 2.5 s** end-to-end for the same workload with eager fetch enabled by default                                                                                                                           | Still reconciles missing blobs on later rounds; no duplicate blob traffic while idle                                         |
| Make purge/blob status unambiguous                           | `pendingBlobs` reported as marker pending acknowledgement                                                | `forget --status`, `doctor` and `memory://health` distinguish marker ack from deferred blob collection with age/grace data                                                                                 | JSON additions are additive; existing fields keep their meaning                                                              |
| Keep mesh convergence/resilience                             | 1.01 s convergence; 2.95 s offline catch-up; 8.92 s corrupt-replica recovery                             | No regression; target convergence **≤ 1.5 s** after write optimization                                                                                                                                     | Mesh stress panel re-run on all four hosts                                                                                   |

## Non-goals and invariants

- **No wire, shard-format or MCP contract change.** Protocol revision stays `1`; the nine official
  tool outputs remain exact; v1/v2 mixed-version replication keeps working.
- **No change to CRDT semantics.** LWW ordering by `(HLC, node, sequence)`, tombstones, transaction
  tags, idempotency records and collection gating remain unchanged.
- **No weakening of durability.** The shard append and fsync remain the synchronous durable step
  before acknowledgement; the checkpoint is an acceleration artifact only.
- **No new central service or database.** The `file`/`s3`/`memory` backends and `nooniend` remain
  serverless and peer-to-peer.
- **No new background scheduler or file-range decoder in the first iteration.** The trusted
  write-through path covers local server appends; tail decoding for replicas/external writes and
  off-thread checkpoint compression are conditional follow-ups after measurement.
- **No partial replication or federation.** Islands, placement and partial replication remain the
  [3.0 plan](v3.md) scope; v2 optimizations only make the current full-replication island faster and
  leaner.
- **No semantic change to compaction.** Daemon-owned directories still leave tombstone collection to
  the daemon gate; this plan only clarifies status and reports pending blob collection accurately.

## Workstreams

### P0 — Instrumentation and regression guard

1. Add write-path timings and counters to the existing metrics registry and `doctor`/`status` cost
   view: append/fsync, authored-shard decode, merged-set rebuild, incremental verification and
   encoding, `FoldState.graph()` materialization, checkpoint serialize/compress/write, write queue
   wait, blob fetch attempts/latency and daemon per-scope operation-cache bytes.
2. Extend the in-repo cost model (`scripts/bench.mjs`, `scripts/bench-config.json`) with deterministic
   cases for the new hot paths:
   - `file-<n>-append-read`: append a single observation to a 20k/50k-operation shard and read the
     current graph, with the write-through path exercised;
   - `file-<n>-write-after-write`: repeated single-operation writes against a checkpointed store,
     measuring per-write p50 without checkpoint work on the response path.
3. Keep budgets machine-independent where possible (operation ratios and ms per operation with
   generous thresholds); the four-host panel remains the release-level measurement, not a CI gate.

**Exit criteria.** The breakdown above is visible for the real write path; every proposed change
below has a before/after number on every host, and the size of `FoldState.graph()` versus shard
decode/checkpoint is known before deciding on follow-ups.

### P1 — Write-through authored-shard cache

**Problem.** `commitTransaction()` invalidates the cached authored shard after appending, even
though the server already holds the exact `finalOps` it wrote. The next read re-reads and decodes the
whole shard, rebuilds the merged operation set and rescans per-shard metadata.

**Design.**

- Return (or capture atomically) the post-append shard token and size from the backend append
  operation while the file lock or compare-and-swap write is still held. For `file`, stat the open
  handle before close; for backends that cannot provide an atomic post-write token, keep the
  existing full-read fallback.
- When the cached authored shard exists and matches the pre-append token, after a successful append
  keep the cache instead of deleting it: append `finalOps` to the cached shard operations, update
  the merged operation cache incrementally, and refresh sequence, token, size, `maxSeq`,
  `generation` and `opsCount`.
- Store `maxSeq`, `generation` and `opsCount` in the per-shard cache so `snapshots()` needs only
  cached metadata instead of scanning every operation of every shard on every call.
- Keep the append lock, compare-and-swap token check and fsync semantics unchanged.
- Fall back to the current full read/decode path on any mismatch or uncertainty: missing cache,
  token/generation change, compaction rewrite, external/CLI writer, restart, torn tail, multi-shard
  change or unsupported backend. The fallback is observable through metrics, not an error.

**Expected effect.** Local MCP writes stop paying full authored-shard decode and full merged-set
rebuild; per-write log work becomes proportional to the appended batch and the number of shards.
External changes and daemon replicas keep the existing safe path.

**Tests.** Normal single-operation append, multi-operation transaction/batch, empty store and first
write, cache miss/restart, external rewrite and token mismatch, compaction generation change,
concurrent CLI/server writers, sealed store, S3 fallback, and a differential property test that
compares the write-through view with a full decode after generated operation streams.

### P2 — Delta fold for trusted local appends

**Problem.** `planIncrementalShard()` scans and encodes the entire changed shard to verify that a
rewrite preserved previous operations, then filters all operations for new ids. Multi-operation
writes also rescan transaction groups; `applyCachedFold()` rebuilds the full materialized graph on
every change.

**Design.**

- Carry the trusted appended operations as a delta in the snapshot produced by the P1 write-through
  path. `MemoryGraph` applies only that delta to `FoldCache.state`, updates `appliedIds` and shard
  metadata, and skips `retainsApplied()`, `rewritePreservesApplied()`, the full-shard `added` filter
  and the transaction-group scan for a locally closed, complete append.
- Keep the complete validation path for every non-local change (another shard changed, external
  writer, compaction, restart, missing cache). A locally staged transaction is complete by
  construction at commit; single-operation writes stay ordinary operations.
- Validate the delta path with a differential property test against full `foldOperations()` and a
  test that forces fallback on every non-local change type.
- Invalidate the materialized `KnowledgeGraph` lazily rather than rebuilding it on every write; the
  next read materializes it once. If P0 shows write planning still pays a material graph rebuild
  because actions call `currentGraph()`, move those planning lookups to `FoldState` maps as a
  measured follow-up (P6).

**Expected effect.** Per-write fold work becomes proportional to the appended batch. Full graph
materialization happens on reads and only once per dirty state, not on every mutation response.

**Tests.** Delta vs full fold property test, multi-operation transaction and idempotency metadata,
conflict/retention/purge operations falling back to full fold, concurrent writer, restart, and
no-change reads remaining on the cached graph.

### P3 — Lazy checkpoint on the existing maintenance cadence

**Problem.** `noteAppended()` calls `currentGraph()` and `applyCachedFold()` calls
`persistCheckpoint()` on every changed write. The append is already durable in the shard; the
checkpoint is a derived acceleration artifact and can lag safely because checkpoint restoration
already applies the shard tail.

**Design.**

- Remove `persistCheckpoint()` from `applyCachedFold()`/`currentGraph()` and stop forcing
  `currentGraph()` from `noteAppended()`. Apply the P2 delta to the in-memory fold, update the
  uncompacted counters and mark the checkpoint dirty; do not await checkpoint work in the tool-call
  response.
- Flush a dirty checkpoint inside the existing serialized maintenance pass (the current 60-second
  tick), before maintenance/compaction that owns the store, after a full fold when no valid
  checkpoint exists, and on graceful shutdown (`SIGINT`/`SIGTERM`, stdio close, explicit close)
  through a single `flushCheckpoint()` method.
- On flush failure, log/warn and leave the checkpoint dirty for the next tick; never fail an
  already-durable write. Keep atomic checkpoint writes and the existing single-writer rules.
- Expose checkpoint dirty state/age in diagnostics; `doctor` treats a stale-but-valid derived
  checkpoint as expected lag (restart replays the shard tail), distinct from corruption or a
  missing checkpoint.

**Expected effect.** Zero checkpoint serialization, compression and object writes on the write
response path, with no new scheduler, worker or lock; crash recovery remains correct through shard
tail replay.

**Tests.** Kill/restart with a dirty checkpoint recovers an identical digest; graceful shutdown
flushes; maintenance tick flushes; reset after a failed flush; read during dirty window; compaction
and import flush safely; stale checkpoint accepted by `doctor`; memory/uncheckpointed stores skip
flushing; `CHANGELOG` and docs updated for the changed derived-cache semantics.

### P4 — Daemon memory and mesh replication efficiency

1. **Daemon footprint profiling.** Profile the 4-node mesh workload (4,299 entities) to account for
   the ~380–392 MiB daemon RSS: per-scope operation caches, replica snapshots, membership/knowledge
   maps, metrics/health graph caches and parsed-object overhead. Remove duplicate op retention
   (store parsed operations once per shard), make health/metrics graph materialization lazy and
   bounded, and add an explicit cache-budget metric. Target ≥ 30% RSS reduction at the reference
   workload with no read/collection regression.
2. **Eager blob transfer.** When a node observes a new `observation.attachment` operation, enqueue an
   immediate bounded-concurrency fetch of the missing blob from the originating peer (or any
   advertising peer) instead of waiting for the next anti-entropy round. Keep periodic reconciliation
   as a safety net, deduplicate in-flight hashes, and expose pending/fetch metrics. Verify with a
   multi-node test that 16 × 64 KiB blobs arrive in ≤ 2.5 s with a 2 s anti-entropy interval.

### P5 — Compaction, purge and operational visibility

1. Split purge status into two explicit states in `noonien forget --status --json`: marker
   acknowledgement per peer (today's `ackedBy`/`pendingNodes`) and deferred blob collection
   (`pendingBlobs` with age vs grace). `doctor` warnings must not call deferred blob collection a
   pending purge acknowledgement; `memory://health` reports pending blob count/oldest age.
2. Expose the same distinction in the CLI text and in health diagnostics; keep existing fields
   backwards compatible and additive.
3. Report compaction generation, last maintenance time and checkpoint dirty age per shard in
   `doctor --json`/`status`, so operators can see when daemon-owned compaction has run and whether a
   stale checkpoint is intentionally waiting for the maintenance flush.

### P6 — Conditional follow-ups after P0–P5 measurements

Do not start these unless the earlier work misses its budgets or profiling shows a remaining
dominant cost:

- **Disk tail decoding for replicas and external shards.** If daemon/replica reads of changed peer
  shards or external-process writes remain a dominant cost after P1–P3, decode only the appended
  byte suffix with full fallback on size shrink, inode/token change, compaction generation change,
  torn-tail rewrite or backend without ranged reads. This is secondary to the local write-through
  path.
- **Group commit.** If concurrent writes are capped by serialized fsync/lock after the response path
  is shortened, coalesce fsyncs across queued writes while acknowledging only after the shared sync
  completes; never weaken per-write durability.
- **Off-thread checkpoint compression.** If the maintenance flush causes event-loop stalls or
  measurable latency spikes, move `serializeFold`/gzip to a bounded worker while keeping the
  flush/save contract and atomic write unchanged.
- **Incremental graph materialization.** If P0 shows `FoldState.graph()` remains significant, avoid
  rebuilding the sorted graph for write planning by reading `FoldState` maps directly or update
  graph materialization incrementally; keep read output ordering and digest unchanged.
- **Historical/as-of read acceleration.** If retained logs make `asOf`/version/search cuts
  expensive at 50k+ operations, evaluate periodic cut snapshots or a segmented index (read-only
  acceleration artifact; fold semantics unchanged).
- **Checkpoint serialization format/cache.** If flushing still costs measurable CPU or bytes after
  P3, evaluate a faster canonical encoding while keeping checkpoint validation and compatibility.
- **Compaction policy tuning.** Revisit online compaction thresholds (`compactAfter`/`compactBytes`)
  only if write logs with many shadowed operations still hit latency budgets; live append-only
  operations are not removable without changing the CRDT contract.

## Tool-definition quality feedback (Glama TDQS)

Glama's Tool Definition Quality Score (TDQS) for `server-noonien` (scored 2026-12-26 19:45 UTC
across the 12 listed tools) is **A — 4.5/5.0**, with description quality 4.7/5.0. The external
review judges the published tool catalog and descriptions, not runtime performance; its findings
and planned responses are:

| Dimension          | Score | Glama assessment                                                                                                                                                                                                                                                                                                                                                       | Planned v2 response                                                                                                                                                                                                                                   |
| ------------------ | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Disambiguation     | 3/5   | The basic CRUD tools are distinct, but `noonien_find` duplicates functions of `read_graph`, `search_nodes` and `open_nodes`, while `noonien_edit` and `noonien_decide` partially overlap with add/delete operations. The descriptions explicitly route between overlaps, which keeps them usable, but an agent still has multiple plausible tools for several queries. | Keep the nine official tools exact, and sharpen the intent-to-tool routing in `initialize.instructions`, the affected tool descriptions and `memory://guide`; show the recommended default and the boundary where a sibling tool is the right choice. |
| Naming consistency | 3/5   | Most tools follow `snake_case` verb_noun (`create_entities`, `delete_relations`, `read_graph`), but the final three switch to a prefixed action-selector style (`noonien_find`, `noonien_edit`, `noonien_decide`). Both conventions are readable, yet the mixed pattern is noticeable.                                                                                 | Keep the listed names stable for the 2.x line; document the deliberate two-style convention and avoid adding a third pattern. A rename would be a breaking major-version change, not a v2 optimization.                                               |
| Tool count         | 5/5   | Twelve tools is well within the appropriate range for a knowledge-graph server, and each tool covers a meaningful operation or action family. Complex advanced operations are consolidated into action selectors rather than sprawling into dozens of tools.                                                                                                           | Preserve the compact surface: extend existing grouped actions for new capabilities instead of adding top-level tools or splitting action selectors.                                                                                                   |
| Completeness       | 5/5   | The surface covers full entity, observation and relation lifecycle operations, plus search, pagination, updates, merges, conflict resolution, history, transactions and blob attachment. No obvious CRUD or workflow gaps remain for the stated knowledge-graph purpose.                                                                                               | Do not add tools merely for coverage; keep new workflows inside the existing action families.                                                                                                                                                         |

Glama's overall coherence summary notes a comprehensive, well-scoped knowledge-graph server with
strong completeness and an appropriate tool count; its main weakness is overlap between the basic
CRUD tools and the grouped action selectors, followed by the naming shift of the final three tools.

### Tool-surface refinements

1. **Add a routing matrix for overlapping read and write paths.** In `initialize.instructions`,
   `memory://guide` and the descriptions of `read_graph`, `search_nodes`, `open_nodes`,
   `noonien_find`, `add_observations`, the `delete_*` tools, `noonien_edit` and `noonien_decide`,
   state one recommended default per intent and the condition that selects the sibling:
   literal substring vs BM25-ranked/filtered/history search; full-graph enumeration vs exact-name
   lookup; path walk vs ranked search; ordinary edit vs conflict settlement; uncontested deletion
   vs explicit keep/drop resolution. Keep names, schemas, result shapes and error messages
   unchanged, and add checks that the descriptions document those routing choices.
2. **Make the naming convention explicit.** State in the tool reference that the nine official
   tools keep the upstream verb_noun convention for drop-in compatibility, while the extension
   family uses the `noonien_` prefix with a required action selector to keep advanced operations
   grouped under three tools. New v2 capabilities stay inside the existing actions; do not add a
   third naming pattern.
3. **Protect the strong dimensions.** Keep the 12-tool surface rather than splitting
   `noonien_find`, `noonien_edit` or `noonien_decide` into many top-level tools, and do not add
   low-value tools for coverage. This preserves the 5/5 tool-count and completeness scores.
4. **Re-score after the description work.** Re-run Glama's TDQS assessment after the routing and
   naming documentation changes, with a target of at least 4/5 disambiguation without adding or
   renaming tools, and re-check whenever the tool list or descriptions change.

## MCP context surface efficiency

An agent pays for the server's published guidance in context on every session: the 12 tool
definitions and their descriptions, `initialize.instructions` and `memory://guide` are read before
the first memory call. Measure and reduce that prompt footprint without weakening tool selection.

- **Baseline and budget.** Add a deterministic measurement (bytes and estimated tokens) for the
  published tool catalog, `initialize.instructions` and `memory://guide`, wired into the existing
  tests/benchmarks. Use it as a regression guardrail and set a reduction target for duplicated
  routing prose, without adding a new runtime dependency for token counting.
- **One routing text, referenced concisely.** Keep the intent-to-tool/action routing matrix from the
  Glama TDQS work in its canonical place and have the affected descriptions, `initialize.instructions`
  and `memory://guide` point to the short rule they need locally instead of repeating the full
  explanation in every surface. Preserve any tool-local warning that a client needs when a tool
  description is read without the guide.
- **Keep the compatibility contract exact.** The nine official tools keep their exact names,
  descriptions, input/output schemas, annotations and result messages; trim only extension guidance
  and duplicated routing prose where the contract allows. Tighten the `noonien_find`, `noonien_edit`
  and `noonien_decide` action summaries and resource descriptions while keeping every action
  contract, parameter and example discoverable in `memory://guide` and `docs/mcp-tools.md`.
- **Acceptance.** After the edits, the token/size measurement and Glama TDQS scoring are re-run;
  disambiguation stays at least 4/5, no documented action or resource contract loses coverage, and
  the official-tool conformance tests remain unchanged and green.

## Delivery order and milestones

| Milestone | Content                                                              | Acceptance evidence                                                                                               |
| --------- | -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| M0        | P0 instrumentation + extended cost-model cases + baseline capture    | Breakdown visible; deterministic cases reproduce baseline ratios                                                  |
| M1        | P1 write-through authored-shard cache + fallback tests               | Local append O(batch); differential tests green; 50k/20k write-read ratio ≤ 1.5× on all four hosts                |
| M2        | P2 delta fold + lazy graph materialization                           | Delta vs full-fold property tests green; no full-shard scan/encode on trusted local append                        |
| M3        | P3 lazy checkpoint flush on maintenance/close + crash/restart tests  | 0 checkpoint work on response path; crash/restart digest identical; graceful close flushes                        |
| M4        | P4 daemon profiling/RSS + eager blob fetch                           | Daemon RSS ≤ 250–270 MiB at reference workload; blob propagation ≤ 2.5 s; mesh throughput improved                |
| M5        | P5 status/health/doctor visibility                                   | Purge/blob status distinguishes marker ack vs deferred collection; checkpoint dirty age and compaction visibility |
| M6        | Re-run the four-host benchmark panel and publish an updated snapshot | All guardrail budgets met; no regressions in 128/128 feature scenarios                                            |

## Risks and mitigations

- **Write-through cache staleness** if another process, compaction or an external writer changes the
  authored shard. Mitigate by capturing the post-append token/size atomically under the backend
  lock/CAS, checking token and generation on every read, and falling back to full read/decode on
  any mismatch; test concurrent CLI/server writers and compaction.
- **Delta fold correctness** could miss or duplicate operations. Mitigate with differential
  property tests against full `foldOperations()`, transaction completeness checked at commit, and
  full validation fallback for every non-local change.
- **Stale checkpoint** must remain a normal derived-cache state. Restart already applies the shard
  tail; add crash/kill tests, dirty-age metrics, flush on shutdown and before compaction, and
  distinguish stale freshness from corruption in `doctor`.
- **Maintenance flush pauses** could stall writers. The flush runs inside the existing serialized
  queue; measure event-loop lag and move compression off-thread (P6) only if measurements show a
  real pause.
- **Daemon cache reductions** must not weaken collection gating or membership knowledge. Keep those
  durable structures intact; only bound derived caches and verify tombstone collection and mesh
  convergence tests.
- **Eager blob traffic** could overload a peer. Use bounded concurrency, per-peer backoff and
  deduplication; periodic anti-entropy remains the reconciliation path.
- **Performance measurements vary with host load.** Use same-host before/after runs on the four-host
  panel, keep the deterministic ratio cases in CI, and report absolute numbers with host context.

## Validation and documentation

Every change follows the repository contract:

- unit tests for new logic and fault paths; property tests for CRDT equivalence where merge,
  serialization or ordering behavior is touched; integration tests for write-through fallback,
  delta fold, lazy checkpoint, shutdown, crash recovery, daemon memory, eager blob fetch and purge
  status;
- benchmark budgets added to `scripts/bench-config.json` for the deterministic cost cases, with
  the four-host panel re-run for release evidence;
- current-state docs updated in the same change: [`README.md`](../../README.md),
  [`docs/plan.md`](../plan.md), [`docs/operations.md`](../operations.md),
  [`docs/protocol.md`](../protocol.md) if routes/metrics are added, and
  [`docs/benchmark_v2.md`](../benchmark_v2.md) when a new measured snapshot is published;
- [`CHANGELOG.md`](../../CHANGELOG.md) updated by hand under `Unreleased` for each user-visible
  write-performance, memory or status improvement.

Related documents: [`docs/benchmark_v2.md`](../benchmark_v2.md) for the measurements that drive
this plan, [`docs/concepts.md`](../concepts.md) for the fold/checkpoint model,
[`docs/operations.md`](../operations.md) for operational surfaces, and
[`docs/wayforward/v3.md`](v3.md) for work beyond the v2 line.
