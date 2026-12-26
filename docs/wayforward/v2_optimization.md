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
they are. It targets faster writes, lower daemon footprint and clearer operational visibility.

### Baseline findings that drive the plan

| Finding | Measured baseline | Consequence |
| --- | --- | --- |
| Write cost grows with retained shard size | read-after-write 20k → 50k: 590 → 1,290 ms (`node2`), 712 → 1,815 ms (`node3`), 1,533 → 3,930 ms (`node4`), 2,518 → 4,955 ms (`node1`) — 2.0–2.6× | Every append currently re-decodes the changed shard; write-heavy graphs degrade as the log grows |
| Concurrent single-observation writes are slow | 8 clients × 400 calls on a 6k–8.4k-op shard: 1.45–8.32 qps; p50 958–4,923 ms | Interactive agent writes are latency-bound; batching into `create_entities`/batch writes is 150–947 entities/s faster |
| Checkpoint persistence sits on the write response path | `noteAppended` calls `currentGraph()`, which serializes and writes the derived checkpoint after each write | Every write pays a full-state serialize + gzip + object write; crash safety does not require it on the response path |
| Current-state reads are already efficient | 2,000 entities: 13.8–92.1 ms; 228,447 B → 13.8 KB gzip (16.6×) / 6.4 KB Brotli (35.5×); 20k/50k checkpoint ~11% / ~9% of shard | Keep read latency and checkpoint footprint; do not trade them for write speed |
| Mesh convergence is fast; mesh write rate follows the local write path | 4,000 entities / 4,000 relations converge to one digest in 1.01 s (1.53 s from last write); mesh read 23–64 qps; tailnet ping p50 9–101 ms | Network is not the first bottleneck; write-path fixes raise mesh throughput too |
| Blob propagation waits for anti-entropy scheduling | 16 × 64 KiB blobs fully replicated in 9.62 s with a 2 s anti-entropy interval | Attachment metadata can trigger eager, parallel blob transfer instead of waiting for the next round |
| Daemon RSS is high relative to the server | At 4,299 entities / 4 nodes: daemon 380–392 MiB, server 177–285 MiB; store 8.28–8.54 MB/node | Profile and remove duplicate per-scope graph/operations retention; full replication still bounds an island |
| Purge marker acknowledgement vs deferred blob collection is ambiguous in status | After `forget`, all four nodes ack the marker; three replicas still report `pendingBlobs` (4 hashes) and `doctor` warns “purge marker still pending acknowledgement” | Separate marker-ack status from deferred-blob-gc status in `forget --status`, `doctor` and `memory://health` |
| Feature coverage is complete across hosts | 32/32 scenarios on each of `node1`–`node4` (128/128); no behavioral divergence across hosts | Optimizations are performance/operability work, not feature repair |

The single-host absolute numbers vary with host class and load (`node2` has 16 logical CPUs,
`node3` 8, `node1`/`node4` 4 vCPUs); the relative scaling behavior is consistent across all hosts.

## Goals and success criteria

Targets are measured on the same four-host benchmark panel and workloads as
[`benchmark_v2.md`](../benchmark_v2.md), on the same hardware classes.

| Goal | Baseline | Target | Guardrail |
| --- | --- | --- | --- |
| Make the write path independent of total shard size | 50k/20k read-after-write ratio 2.0–2.6× | 50k/20k read-after-write ratio **≤ 1.5×** on every host | Full-decode fallback still correct on token/generation mismatch |
| Raise concurrent single-observation write throughput | 1.45–8.32 qps at 6k–8.4k operations | **≥ 4× qps** and **≥ 4× lower p50** on each host at the same workload; p50 ≤ 500 ms on the faster hosts | No lost operations; torn-line and concurrent-writer tests stay green |
| Remove checkpoint serialization from the write response path | Blocking checkpoint serialize/gzip/write per write | **0 checkpoint work on the HTTP/tool-call response path** in steady state; checkpoint persisted by coalesced background flush with a bounded dirty window (initial target ≤ 1 s or ≤ 64 appended operations, configurable only if needed) | Graceful shutdown flushes pending state; a crash recovers by applying the shard tail from the last checkpoint |
| Preserve read performance | read_graph 2,000 entities 13.8–92.1 ms; gzip/Brotli ratios 16.6× / 35.5× | Read latency regression **≤ 10%**; compression ratios unchanged within 2 percentage points; checkpoint size growth **≤ 10%** | Cost-model read budgets stay enforced in CI |
| Reduce daemon memory at the reference mesh workload | Daemon 380–392 MiB at 4,299 entities / 4 nodes | **≥ 30% reduction** (≤ 250–270 MiB) after profiling, with no throughput regression | No increase in server RSS; collection gate and membership caches unchanged |
| Shorten blob propagation | 16 × 64 KiB in 9.62 s at a 2 s anti-entropy interval | **≤ 2.5 s** end-to-end for the same workload with eager fetch enabled by default | Still reconciles missing blobs on later rounds; no duplicate blob traffic while idle |
| Make purge/blob status unambiguous | `pendingBlobs` reported as marker pending acknowledgement | `forget --status`, `doctor` and `memory://health` distinguish marker ack from deferred blob collection with age/grace data | JSON additions are additive; existing fields keep their meaning |
| Keep mesh convergence/resilience | 1.01 s convergence; 2.95 s offline catch-up; 8.92 s corrupt-replica recovery | No regression; target convergence **≤ 1.5 s** after write optimization | Mesh stress panel re-run on all four hosts |

## Non-goals and invariants

- **No wire, shard-format or MCP contract change.** Protocol revision stays `1`; the nine official
  tool outputs remain exact; v1/v2 mixed-version replication keeps working.
- **No change to CRDT semantics.** LWW ordering by `(HLC, node, sequence)`, tombstones, transaction
  tags, idempotency records and collection gating remain unchanged.
- **No new central service or database.** The `file`/`s3`/`memory` backends and `nooniend` remain
  serverless and peer-to-peer.
- **No partial replication or federation.** Islands, placement and partial replication remain the
  [3.0 plan](v3.md) scope; v2 optimizations only make the current full-replication island faster and
  leaner.
- **No semantic change to compaction.** Daemon-owned directories still leave tombstone collection to
  the daemon gate; this plan only clarifies status and reports pending blob collection accurately.

## Workstreams

### P0 — Instrumentation and regression guard

1. Add write-path counters and timings to the existing metrics registry and `doctor`/`status` cost
   view: shard bytes reread and operations decoded per read, tail-decode hits/fallbacks, checkpoint
   flush count/duration/bytes/dirty age, write queue wait, blob fetch attempts/latency, daemon
   per-scope operation-cache bytes.
2. Extend the in-repo cost model (`scripts/bench.mjs`, `scripts/bench-config.json`) with deterministic
   cases for the two new hot paths:
   - `file-<n>-append-read`: append a single observation to a 20k/50k-operation shard and read the
     current graph, with the new tail path exercised;
   - `file-<n>-write-after-write`: repeated single-operation writes against a checkpointed store,
     measuring per-write p50 without background checkpoint work.
3. Keep budgets machine-independent where possible (operation ratios and ms per operation with
   generous thresholds); the four-host panel remains the release-level measurement, not a CI gate.

**Exit criteria.** Baseline metrics are emitted by `/metrics`, CLI diagnostics and the benchmark
script; every proposed change below has a before/after number on every host.

### P1 — Incremental shard tail decoding (highest impact)

**Problem.** `ShardLog.read()` reparses the whole changed shard whenever its stat token changes.
On an append-only file, the previous bytes are immutable; only the appended suffix is new.

**Design.**

- Extend the file backend append path to return (or record) the resulting shard stat/size and keep
  the previous `(token, size, identity, offset)` in the log's shard cache.
- When `stat` reports a larger size with an unchanged file identity (same inode/change token family
  and no rewrite), read only the byte range after the cached offset, decode complete new lines, and
  append to the cached parsed operations. Handle a torn final line exactly as the full decoder does.
- Fall back to a full decode on any uncertainty: size shrink, rewritten inode, changed
  compaction generation, torn-tail rewrite, missing offset, or backend without ranged reads (the S3
  backend keeps full decode). The fallback is a testable, observable path, not an error.
- Preserve the current per-shard cache and HLC clock observation behavior; validate with a
  differential test that decodes the same generated operation stream incrementally and in full and
  compares operation arrays byte-for-byte.
- Keep the file lock and compare-and-swap append protocol unchanged; a concurrent writer that
  advances the shard is detected by the same token check.

**Expected effect.** Per-write decode cost becomes proportional to the appended batch and not to
the retained shard size; the 50k/20k read-after-write slope flattens. It also accelerates the
daemon's replica reads and the `Mesh` write path.

**Tests.** Tail append normal, empty shard, torn tail, truncated tail, appended transaction groups,
compaction rewrite/generation change, concurrent writer contention, sealed backend compatibility,
S3 fallback, property test against full decode, `doctor`/checkpoint equivalence.

### P2 — Move checkpoint persistence off the write hot path

**Problem.** `noteAppended()` calls `currentGraph()`, which persists the derived checkpoint after
each write. The append to the shard is already durable (`fsync`); the checkpoint is an acceleration
artifact and can lag safely because checkpoint restoration already applies the shard tail.

**Design.**

- Introduce a coalescing checkpoint scheduler owned by the graph: mark the cache dirty after an
  append; a single-flight background flush runs after a short idle debounce with a maximum dirty
  age/operation bound (initial target: flush after 250 ms idle or 1 s / 64 operations, whichever
  comes first). Do not await the flush in the tool-call response.
- Keep the in-memory incremental fold authoritative for reads and subsequent writes; reads during a
  dirty window use the existing fold cache and apply new operations exactly in memory, without
  waiting on disk.
- Flush synchronously on graceful shutdown (`SIGINT`/`SIGTERM`, stdio close, explicit `close`) and
  before maintenance/compaction when the graph owns the store. A killed process leaves a stale
  checkpoint; restart applies only the unapplied shard tail (already the contract) and must produce
  the same graph digest.
- Skip scheduling for `memory`/uncheckpointed graphs and make flush failures warn and retry with
  backoff without failing the already-durable write; expose a dirty-age gauge.
- Checkpoint writes remain atomic and single-writer per store; the CLI and daemon continue their
  existing lock and generation rules.

**Expected effect.** Removes full-state serialization, gzip and object write from every write
response; the shard append remains the only synchronous durable step.

**Tests.** Kill/restart with dirty checkpoint recovers identical digest; concurrent read during
flush; flush failure and retry; graceful shutdown flushes; multi-process CLI writes invalidate
cache/checkpoint correctly; stale checkpoint generation fallback; checkpoint size unchanged within
budget; no lost idempotency/transaction metadata.

### P3 — Daemon memory and mesh replication efficiency

1. **Replica tail reads.** Apply the P1 incremental tail path to `ReplicaStore`/daemon reads of a
   changed peer shard; on token mismatch or compaction generation change, fall back to full read or
   snapshot pull. Measure daemon CPU during mesh write.
2. **Daemon footprint profiling.** Profile the 4-node mesh workload (4,299 entities) to account for
   the ~380–392 MiB daemon RSS: per-scope operation caches, replica snapshots, membership/knowledge
   maps, metrics/health graph caches and parsed-object overhead. Remove duplicate op retention
   (store parsed operations once per shard), make health/metrics graph materialization lazy and
   bounded, and add an explicit cache-budget metric. Target ≥ 30% RSS reduction at the reference
   workload with no read/collection regression.
3. **Eager blob transfer.** When a node observes a new `observation.attachment` operation, enqueue an
   immediate bounded-concurrency fetch of the missing blob from the originating peer (or any
   advertising peer) instead of waiting for the next anti-entropy round. Keep periodic reconciliation
   as a safety net, deduplicate in-flight hashes, and expose pending/fetch metrics. Verify with a
   multi-node test that 16 × 64 KiB blobs arrive in ≤ 2.5 s with a 2 s anti-entropy interval.

### P4 — Compaction, purge and operational visibility

1. Split purge status into two explicit states in `noonien forget --status --json`: marker
   acknowledgement per peer (today's `ackedBy`/`pendingNodes`) and deferred blob collection
   (`pendingBlobs` with age vs grace). `doctor` warnings must not call deferred blob collection a
   pending purge acknowledgement; `memory://health` reports pending blob count/oldest age.
2. Expose the same distinction in the CLI text and in health diagnostics; keep existing fields
   backwards compatible and additive.
3. Report compaction generation and last maintenance time per shard in `doctor --json`/`status`, so
   operators can see when daemon-owned compaction has run even when store bytes intentionally stay
   unchanged.

### P5 — Conditional follow-ups after P1–P4 measurements

Do not start these unless the earlier work misses its budgets or profiling shows a remaining
dominant cost:

- **Historical/as-of read acceleration.** If retained logs make `asOf`/version/search cuts
  expensive at 50k+ operations, evaluate periodic cut snapshots or a segmented checkpoint index
  (read-only acceleration artifact; fold semantics unchanged).
- **Checkpoint serialization format/cache.** If flushing still costs measurable CPU after P2,
  evaluate a faster canonical encoding or reusing the existing compressed checkpoint payload only
  when dirty; keep gzip/file layout readable and compatible with current checkpoint validation.
- **Compaction policy tuning.** Revisit online compaction thresholds (`compactAfter`/`compactBytes`)
  only if write logs with many shadowed operations still hit latency budgets; live append-only
  operations are not removable without changing the CRDT contract, so compaction remains pruning,
  not log compaction of live history.

## Delivery order and milestones

| Milestone | Content | Acceptance evidence |
| --- | --- | --- |
| M0 | P0 instrumentation + extended cost-model cases + baseline capture | Counters visible; deterministic cases reproduce baseline ratios |
| M1 | P1 tail decode on `file` backend | Differential tests green; 50k/20k write-read ratio ≤ 1.5× on all four hosts |
| M2 | P2 coalesced checkpoint flush + shutdown/crash tests | 0 blocking checkpoint work per write; crash/restart digest identical; graceful close flushes |
| M3 | P3 replica tail reads + daemon profiling/RSS + eager blob fetch | Daemon RSS ≤ 250–270 MiB at reference workload; blob propagation ≤ 2.5 s; mesh throughput improved |
| M4 | P4 status/health/doctor visibility | `forget --status`, `doctor`, `memory://health` distinguish marker ack vs deferred blob collection; docs updated |
| M5 | Re-run the four-host benchmark panel and publish an updated measured snapshot | All guardrail budgets met; no regressions in 128/128 feature scenarios |

## Risks and mitigations

- **Tail decode bugs** could corrupt the merged view or miss a rewrite. Mitigate with differential
  property tests, strict fallback on any token/identity mismatch, generation checks and fault
  injection for torn tails.
- **Checkpoint lag** could make restart slower or resurrect a stale checkpoint. The existing
  checkpoint validation already applies the shard tail; add crash/kill tests, dirty-age metrics and
  a configurable bound; keep atomic checkpoint writes.
- **Background checkpoint writes** could race maintenance/compaction. Use the existing graph write
  queue/single-flight flush, invalidate on generation change, and flush or cancel before compaction.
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
  serialization or ordering behavior is touched; integration tests for file/S3 fallback, shutdown,
  crash recovery, daemon memory, eager blob fetch and purge status;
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
