# Performance and evaluation report (v2)

> **Frozen report.** This document is the performance and evaluation snapshot pinned to release
> 2.0.0; later work is not folded back into it. The project's current state lives in
> [`README.md`](../README.md) and [`docs/plan.md`](plan.md).

## At a glance

- **Scope**: `server-noonien` 2.x on Node.js 26 (Node 24 is also supported), one node on the `file`
  backend and a three-node loopback daemon mesh.
- **Efficiency**: append-only per-node shards, gzip-compressed checkpoints, incremental folds and
  compressed HTTP responses. At 20,000 operations a 4.26 MB shard folds in 0.10 s with a 0.46 MB
  checkpoint and 58 MB heap; at 50,000 operations a 10.74 MB shard folds in 0.17 s with a 1.13 MB
  checkpoint and 111 MB heap.
- **Effectiveness**: the nine official MCP tools are conformance-checked against
  `@modelcontextprotocol/server-memory@2.2.4`; the in-repo Vitest suite covers the CRDT, tools,
  transports and safety paths; a 48-scenario end-to-end validation passed 48/48 on two Linux hosts.
- **Comparison at a glance**: versus the official memory server, noonien adds conflict-free
  multi-machine sharing, temporal/provenance features, retention and security at the cost of a
  fold/checkpoint layer; versus hosted memory services it keeps data and operations on your
  machines with no account or database, while hosted services can offer managed scale and broader
  semantic retrieval.
- **Reproduce**: `npm run build && npm run bench`, `npm run test` and `npm run test:mesh`. The
  numbers below are representative measurements, not latency guarantees.

## What this report measures

**Efficiency** answers “what does a call cost?” in time, throughput, storage, memory and network
bytes. **Effectiveness** answers “does it do the job correctly and completely?” in compatibility,
correctness, safety, features and operational coverage.

Three kinds of evidence are combined:

1. **In-repo cost model** — `npm run bench` runs the deterministic `file`-backend benchmark and
   enforces the budgets in [`scripts/bench-config.json`](../scripts/bench-config.json).
2. **In-repo suite** — `npm run test` runs the full Vitest suite, including the CRDT property
   tests; CI additionally runs fuzzing, the benchmark budgets and a two-daemon loopback mesh smoke,
   with a nightly seeded soak.
3. **Two-host validation snapshot** — a 48-scenario black-box harness exercised the installed
   binaries on two Linux hosts on 2026-12-25. Host `node1` had 4 vCPU AMD EPYC and 7.9 GB RAM; host
   `node2` had 8 vCPU Intel i5-8250U and 7.7 GB RAM; both ran Node 26.15.1. The harness is not part
   of this repository; its measurements are included for range and cross-host behaviour.

Timings vary with CPU, page cache, disk and Node.js version. Comparisons in this page are
architectural and contract-level unless a number is explicitly attributed to a measurement of
`server-noonien` itself.

## Efficiency

### Cost-model benchmark (`npm run bench`, Node 26.15.1, `file` backend)

The cost model runs on the `file` backend, single node. The budget is the CI regression threshold
from `scripts/bench-config.json`; every measured case stayed within it.

| Case                                           |   Measured |    Budget |
| ---------------------------------------------- | ---------: | --------: |
| `fold` (20,000 generated operations in memory) |    72.2 ms |  2,000 ms |
| `import` (500 entities)                        |    45.0 ms |  3,000 ms |
| `read-after-write` (memory backend)            |    54.4 ms |  2,000 ms |
| `file-20000-fold`                              |   102.7 ms |  3,000 ms |
| `file-20000-checkpoint-write`                  |   661.7 ms |  8,000 ms |
| `file-20000-checkpoint-load`                   |   861.7 ms |  5,000 ms |
| `file-20000-read-after-write`                  |   328.2 ms |  5,000 ms |
| `file-50000-fold`                              |   170.7 ms |  8,000 ms |
| `file-50000-checkpoint-write`                  | 1,616.1 ms | 20,000 ms |
| `file-50000-checkpoint-load`                   | 2,038.6 ms | 12,000 ms |
| `file-50000-read-after-write`                  |   855.0 ms | 12,000 ms |

Footprint and heap after a forced GC in the same run:

| Operations |              Shard file |            Checkpoint | Checkpoint / shard | Heap after GC |
| ---------: | ----------------------: | --------------------: | -----------------: | ------------: |
|     20,000 |   4,264,880 B (4.26 MB) |   457,611 B (0.46 MB) |              10.7% |       58.3 MB |
|     50,000 | 10,744,880 B (10.74 MB) | 1,134,903 B (1.13 MB) |              10.6% |      111.0 MB |

**What the numbers mean.** A write appends to the author's shard and does not rewrite the graph:
write cost tracks the size of the mutation, not the size of the whole store. A current-state read
loads the compressed checkpoint and folds only the operations newer than its coverage; a checkpoint
rebuild, an evicted checkpoint or a historical `asOf` read folds the retained log
at the requested cut. Gzip keeps the checkpoint near one tenth of the shard size; the checkpoint
load time includes decompression. Heap grows roughly linearly with the operation count, so keep
independent collections in separate [`scopes`](scopes.md) and compact shards that accumulate
superseded operations.

### Latency and throughput (two-host validation snapshot)

Workload: 1,000 entities and 4,000 operations (create, two observations per entity and a relation
ring) on a checkpointed `file` store.

| Metric                                         |                   `node1` |                   `node2` |
| ---------------------------------------------- | ------------------------: | ------------------------: |
| Write time (4,000 ops)                         |                 338.21 ms |                 145.07 ms |
| Write throughput                               |              11,827 ops/s |              27,573 ops/s |
| Cold graph read                                |                   3.63 ms |                   1.87 ms |
| Search p50 / p95                               |           3.80 / 13.10 ms |            1.32 / 3.94 ms |
| MCP stdio calls p50 / p95 (50 calls)           |            3.30 / 6.47 ms |            0.86 / 1.31 ms |
| HTTP calls p50 / p95 (25 calls)                |            5.18 / 8.82 ms |            0.97 / 1.29 ms |
| HTTP MCP sequential p50 / p95 / p99 (40 calls) | 16.60 / 62.18 / 104.36 ms |    4.13 / 7.26 / 20.84 ms |
| HTTP MCP, 20 concurrent calls                  |       216.14 ms, 92.5 qps |       46.80 ms, 427.4 qps |
| HTTP server RSS delta during workload          |                +22,560 KB |                +26,624 KB |
| Large JSON response, plain vs gzip             | 20,804 B → 580 B (35.87×) | 20,804 B → 580 B (35.87×) |
| CLI startup p50                                |                 728.37 ms |                 260.48 ms |

### Backup, restore and mesh (two-host validation snapshot)

Backup workload: 300 entities, 300 relations and one 64 KiB blob in a JSON snapshot with the blob
bundled. Mesh workload: three isolated loopback daemons, 201 entities, 200 relations, 803 operations
and a 128 KiB blob, with convergence, purge propagation and daemon restart catch-up measured.

| Metric                                           |                 `node1` |                 `node2` |
| ------------------------------------------------ | ----------------------: | ----------------------: |
| Export (`--verify --with-blobs`)                 |             1,434.12 ms |               384.26 ms |
| Verify backup                                    |               761.42 ms |               330.58 ms |
| Restore into a new store                         |               739.04 ms |               301.72 ms |
| Snapshot size                                    |               168,878 B |               168,878 B |
| Three-node convergence (write start → all nodes) |               812.15 ms |               448.66 ms |
| Replication throughput                           |           1,768.6 ops/s |           2,550.4 ops/s |
| Blob replication after graph convergence         |               411.55 ms |               434.95 ms |
| Purge propagation to third node                  |             1,334.30 ms |               450.04 ms |
| Restart catch-up, 40 offline entities            | 902.93 ms (221.5 ops/s) | 314.14 ms (636.7 ops/s) |

**Efficiency interpretation.** Sub-second loopback convergence and backup/restore times show that
the full v2 surface is usable for local and mesh workloads without an external service. The
dominant costs are folding and checkpoint I/O, not network protocol overhead, on a local disk.
Page large reads (`limit`/`offset`, `entityTypes`, `observationLimit`) to bound response size; use
`noonien compact` and the daemon's collection round to reclaim superseded operations; restart to
release process high-water memory. Full replication means every node holds every shard, so one
graph is an island of roughly 10–100 nodes; partition with scopes instead of growing one graph.
The [3.0 plan](wayforward/v3.md) covers replication beyond one island.

## Effectiveness

### Compatibility and correctness

- **Exact drop-in contract** — the nine official tools (`create_entities`, `create_relations`,
  `add_observations`, `delete_entities`, `delete_observations`, `delete_relations`, `read_graph`,
  `search_nodes`, `open_nodes`) keep the same names, inputs, outputs and messages.
  `test/conformance.test.ts` checks them against the pinned
  `@modelcontextprotocol/server-memory@2.2.4`: tool descriptors, scripted call results and error
  messages. Extensions live beside the nine as grouped tools and surviving deprecated aliases,
  never changing the nine.
- **CRDT correctness** — state is an append-only operation log folded as an LWW-Element-Set ordered
  by `(HLC, node, sequence)`. Property tests cover idempotence, commutativity, associativity and
  convergence, including concurrent edits, deletes, tombstones, compaction and retention.
- **Surface coverage** — grouped `noonien_find` / `noonien_edit` / `noonien_decide`, as-of
  reads, graph diffs, BM25 with language-neutral Unicode tokenization, accent stripping and CJK
  segmentation, matched-observation results with `observationLimit`/`snippets`, bounded fuzzy
  fallback, structured filters, recent sort and graph proximity; provenance metadata, aliases,
  quotas, limits, content hygiene and conditional writes with structured refusals;
  export/restore/verify, blobs, purge and retention.
- **Operations and security** — stock MCP stdio and Streamable HTTP on both protocol eras, bearer
  authentication with single tokens or mode-0600 token files, mTLS and scope grants,
  least-privilege tool profiles, AES-256-GCM sealing at rest, audit/revert and Prometheus metrics.
- **Validation result** — the 48-scenario two-host validation passed 48/48 on both hosts. It
  covered the binary/help surfaces, MCP tools/resources, provenance, aliases,
  conflicts, checkpoints/health/doctor, export/restore/blobs, forget/purge/retention,
  quotas/limits/hygiene/profiles, repair/audit/revert/sessions, the SDK,
  HTTP bearer auth/TLS, scopes/config/upgrade, sealing/reseal, mesh
  snapshots/blobs/mTLS, daemon resilience, watch/progress, and performance/resource checks. All
  safety, privacy and integrity checks passed on both hosts; cleanup restored the v1 installation
  after measurement.

### Safety, privacy and integrity evidence

All of the following passed on both hosts during validation:

- **Sealing at rest** — AES-256-GCM store with no plaintext in shard, metadata, blob or state
  files; a wrong key is refused and never falls back to plaintext; `reseal` rotates the key.
- **Verified deletion** — `forget` purges entity/observation/key/content/relation targets, hides
  covered operations across folds, history, search, conflicts, changes and exports, propagates
  purge markers/acks through the mesh, scrubs snapshots and enforces retention removal.
- **Authentication and transport** — named hashed tokens with read/write/admin scopes, expiry and
  live rotation; profile narrowing; HTTPS with strict origin checks; mTLS scope grants and
  wrong-certificate refusal.
- **Limits and validation** — payload, batch, observation, response, rate, timeout and quota caps;
  strict vs permissive hygiene; read-only profiles; export tamper detection; configuration
  validation and mode `0600` secret files.

## Comparative analysis with other tools

The comparison below is architectural and contract-level. It does not claim cross-vendor
wall-clock numbers; the measured numbers in this report are `server-noonien` only. The official
`server-memory` column reflects the shipped `@modelcontextprotocol/server-memory@2.2.4`
implementation; hosted and database-backed tools are grouped as categories because their
implementations, prices and retention policies vary by provider.

### Efficiency comparison

| Dimension                     | `server-noonien` v2                                                                      | Official `server-memory` 2.2.4                                                       | Hosted memory services / database-backed memory                                   |
| ----------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| Write path                    | Append to the author's per-node shard; derived fold checkpoint                           | Reads and rewrites the whole JSONL graph under a lock on every mutation              | Remote API round trip; provider-managed storage and indexing                      |
| Write cost as the graph grows | Tracks the appended mutation, not the whole graph                                        | Grows with the whole graph because the full file is parsed and rewritten             | Depends on provider engine; usually a network round trip plus provider-side write |
| Current read path             | Load compressed checkpoint, fold only newer operations                                   | Parse the whole JSONL file                                                           | Provider query/index; network round trip                                          |
| Historical / as-of search     | Folds the retained log at the requested cut; no checkpoint shortcut                      | No model for `asOf`, versions or retained tombstones                                 | Provider-dependent history/retention features                                     |
| Multi-machine transport       | Shared folder/S3 or `nooniend` delta exchange; no central server                         | One local file; not designed for multi-machine writers                               | Central service; online by design                                                 |
| Storage overhead              | Ops JSONL shards + gzip checkpoint (~11% of shard in the benchmark) + blobs              | One JSONL file                                                                       | Provider-managed; opaque to the user                                              |
| Search engine                 | BM25 + matched-observation snippets/limit + bounded fuzzy fallback + filters + proximity | Simple text/name matching over the loaded graph                                      | Often vector/semantic retrieval, sometimes hybrid or graph features               |
| Client footprint              | Local Node process, no database/account; stdio or HTTP                                   | Local Node process, one file                                                         | Thin client, requires network and account                                         |
| Measured scale envelope       | 20k/50k-operation budgets, sub-second warm reads, ~10–100-node island                    | Suitable for a single-host graph; shared file risks lost updates and conflict copies | Provider-defined; can scale centrally but data leaves the machines                |

**Efficiency trade-off.** For a tiny single-user, single-host graph, the official server has fewer
moving parts: there is no fold, checkpoint or compaction layer. Noonien pays for that derived layer
in exchange for append-only writes, deterministic merge and multi-machine convergence; its write
path no longer rewrites the whole graph on every call. Hosted services avoid local operational
work entirely, but every call crosses the network, the data leaves the machines and cost/limits are
provider-defined; their advantage is managed scaling and richer hosted retrieval, not local-first
latency or offline operation.

### Effectiveness comparison

| Dimension                      | `server-noonien` v2                                                                                               | Official `server-memory` 2.2.4                                   | Hosted memory services / database-backed memory                                                             |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| Drop-in for the nine MCP tools | Yes, exact names/inputs/outputs/messages plus extensions                                                          | Reference implementation                                         | Usually a different API/schema; migration or client changes needed                                          |
| Multi-machine convergence      | Conflict-free LWW fold over per-node shards; shared area or peer-to-peer daemon                                   | Single local file; concurrent writers can lose updates or fork   | Central authority manages replication, requiring connectivity                                               |
| Offline operation              | Yes on `file` backend; peers catch up on reconnect                                                                | Yes on one host                                                  | Usually no                                                                                                  |
| Temporal and provenance model  | `asOf`, versions, history search, provenance metadata, aliases                                                    | None beyond the current graph                                    | Provider-dependent; often limited or opaque                                                                 |
| Deletion and retention         | Peer-knowledge-gated tombstone collection with purge markers/acks; explicit `gc` setting promise without a daemon | Immediate overwrite of the file; no distributed tombstone safety | Provider policy; no local audit trail by default                                                            |
| Security and privacy           | Local ownership; bearer auth and token files, mTLS scopes, profiles, quotas, AES-256-GCM at rest, strict hygiene  | File permissions only; no multi-user authorization layer         | Provider security/compliance and account controls; data hosted remotely                                     |
| Audit and recovery             | Operation log, fold digest, verified backup/restore, audit/revert, Prometheus metrics                             | Current JSONL file; no operation history or digest               | Provider backups/audit vary; portability often limited                                                      |
| Operational requirements       | One Node process; optional daemon; no database or account                                                         | One Node process; no server/account                              | Account, network, subscription and provider ops                                                             |
| Best fit                       | Local-first or multi-machine agent memory that must stay offline, auditable and MCP-compatible                    | A single local graph with minimal setup                          | Centrally managed, always-online memory where managed scaling and semantic retrieval outweigh data locality |

**Effectiveness trade-off.** Noonien is stronger when the memory must survive several machines,
offline periods, deletions, audits and MCP compatibility without a central service. The official
server is simpler and sufficient when one local file is the whole requirement. Hosted and
database-backed tools can be stronger for centrally managed, always-online semantic retrieval or
very large multi-tenant deployments, but they require trusting a service or operating a database,
and they are generally not a drop-in replacement for the official MCP memory surface.

## Limitations and what is not claimed

- **No universal competitor benchmark.** The measured numbers are for `server-noonien` on the
  described Node 26 environments. A head-to-head wall-clock comparison against another product
  requires the same workload, hardware, indexing settings and durability policy; it is not
  inferred here.
- **Full replication by design.** Every node holds every shard; one graph is an island of roughly
  10–100 nodes and the daemon caps held shards at 10,000. Use [`scopes`](scopes.md) to partition
  independent collections and see the [3.0 plan](wayforward/v3.md) for federation beyond one
  island.
- **AP, not linearizable.** There is no coordinator or consensus; reads are local and converge by
  merge. A historical or as-of read folds the retained log and is slower than a current-state read.
- **Operational caveats.** No support or uptime guarantee is offered; see the repository
  [license and disclaimer](../README.md). Hosted services may be preferable when a managed SLA or
  global always-online deployment is mandatory.

## Reproducing the report

```sh
npm run build
npm run bench
npm run test
npm run test:mesh
```

`npm run bench` prints the measured cases and budgets and exits non-zero if a budget is exceeded;
`npm run gate` covers audit, Biome, typecheck, tests, build and docs-check. The frozen 1.0.0
technical report in [`paper.md`](paper.md) covers the CRDT model and the tombstone-collection
proof; this page covers the v2 performance and evaluation snapshot. Health, metrics and cost
signals in a running deployment are documented in [Operations](operations.md) and
[Concepts](concepts.md).
