# Benchmark and stress-test report (v2)

> **Measured snapshot.** This report records the benchmark, stress-test and v2 feature-validation
> snapshot of `server-noonien 2.0.1` measured on 2026-12-26 on a four-host Linux mesh (`node1`–`node4`,
> Node.js 26.15.1, `file` backend). Later work is not folded back into it. Current behavior lives in
> [`README.md`](../README.md), [`docs/plan.md`](plan.md) and the guides under [`docs/`](README.md);
> the historical log lives in [`CHANGELOG.md`](../CHANGELOG.md).

**Current status.** The standalone `@sequico/noonien-htclient` package exercised in the 2.0.1
snapshot was retired in 2.1.0; use any MCP client over stdio or Streamable HTTP.

## At a glance

- **Scope**: `server-noonien 2.0.1` on Node.js 26.15.1, four Linux hosts with `node1`–`node4` on a
  four-node peer-to-peer mesh.
- **Footprint**: shards stay compact — 20,000 operations use a 5.56 MiB shard and a ~0.50 MiB
  gzip checkpoint with ~77 MiB heap; 50,000 operations use 14.00 MiB, ~1.24 MiB and ~164 MiB heap.
- **Read path**: checkpointed current-state reads are milliseconds on an idle host (13.8–92.1 ms for
  a 2,000-entity graph; 42–151 qps under mixed concurrent reads on one host, 23–64 qps on the mesh).
- **Write path**: bulk writes reach 150–947 entities/s and 142–471 relations/s; concurrent
  single-observation MCP writes on an already sizable shard are 1.8–8.3 qps, and the cost model grows
  with shard size (20k → 50k read-after-write: 590 → 1,290 ms on `node2`, 2,518 → 4,955 ms on
  `node1`). Plan compaction, scopes and batch sizes for write-heavy workloads.
- **Mesh**: four nodes converge a 4,000-entity / 4,000-relation concurrent write workload to the same
  graph digest in **1.01 s** (1.53 s from the last write), replicate 16 × 64 KiB blobs in **9.62 s**,
  propagate a verified purge to all four nodes in **10.55 s**, catch up an offline node in **2.95 s**
  and recover a corrupted replica in **8.92 s**.
- **Feature validation**: **128/128** scenario runs passed — 32 scenarios on each of `node1`–`node4`
  — covering the nine official tools, grouped v2 extensions, retrieval, provenance, conflicts,
  transactions, blobs, export/restore/verify, deletion/retention, repair/audit/revert, quotas,
  limits, hygiene, profiles, HTTP auth/TLS, scopes, sealing, mTLS mesh, snapshots and the standalone
  SDK.
- **Reproduce**: in-repo checks are `npm run bench`, `npm run test` and `npm run test:mesh`; see
  [Reproducing the report](#reproducing-the-report) and the [Operations guide](operations.md).

## Hosts and methodology

All four hosts ran the installed `server-noonien 2.0.1` binaries (`server-noonien`, `noonien`,
`nooniend`) and Node.js 26.15.1. Names `node1`–`node4` are the benchmark labels used throughout this
report; no production store was modified.

| Node  | OS                  | Kernel            | CPU                 | Logical CPUs |      RAM | Disk free |
| ----- | ------------------- | ----------------- | ------------------- | -----------: | -------: | --------: |
| node1 | Ubuntu 26.04.1 LTS  | 7.0.0-56-generic  | AMD EPYC            |            4 |  7.7 GiB |  10.7 GiB |
| node2 | Debian GNU/Linux 13 | 7.3.8+deb13-amd64 | Intel Core i7-10700 |           16 | 31.1 GiB | 448.9 GiB |
| node3 | Debian GNU/Linux 13 | 7.3.9-2-liquorix  | Intel Core i5-8250U |            8 |  7.5 GiB | 216.8 GiB |
| node4 | Ubuntu 26.04.1 LTS  | 7.0.0-56-generic  | AMD EPYC            |            4 |  7.7 GiB | 178.5 GiB |

The panel combines four parts:

1. **Cost model** — deterministic in-memory and `file`-backend cases at 20,000 and 50,000 operations
   (fold, import, read-after-write, checkpoint write/load, shard/checkpoint/heap footprint),
   measured on each host.
2. **Single-host stress** — an isolated `server-noonien --transport streamable-http` instance per
   host: 2,000 entities, 2,000 relations and 4,000 seeded operations, 8 concurrent mixed write
   clients (400 calls) and 8 concurrent read clients (800 mixed reads), a 2,000-entity read,
   identity/gzip/Brotli response bytes, 64 KiB blob attachments, export/verify/restore, 500 entity
   deletions + `compact`, and a cold restart.
3. **Four-node mesh stress and resilience** — isolated `nooniend` + `server-noonien` instances on
   the four hosts: membership and ping, simultaneous writes on all four nodes, convergence digest,
   mixed concurrent reads, blob replication, purge propagation, compaction, offline catch-up and
   corrupt-replica recovery, plus final health.
4. **v2 feature validation** — 32 black-box scenarios per node exercising the complete documented
   v2 surface (official and grouped MCP tools, resources, provenance, conflicts, transactions,
   blobs, backup/restore, deletion/retention, repair/audit/revert, quotas, limits, hygiene, HTTP
   auth/TLS/profiles, scopes, sealing, mesh routes/mTLS/snapshots and the SDK). Results: 32/32 on each
   node, 128/128 total.

Timings vary with CPU class, host load, page cache and disk. Numbers are representative measurements
of this snapshot, not latency guarantees.

## Efficiency

### Cost model

Table: milliseconds per case; lower is better. `RAW` is read-after-write on the named backend.

| Node  | fold (in-memory) | import | RAW (memory) | 20k fold | 20k cp-write | 20k cp-load | 20k RAW | 50k fold | 50k cp-write | 50k cp-load | 50k RAW |
| ----- | ---------------: | -----: | -----------: | -------: | -----------: | ----------: | ------: | -------: | -----------: | ----------: | ------: |
| node1 |            515.8 |  304.5 |        532.3 |    464.2 |       1914.6 |      2062.7 |  2518.3 |    483.0 |       2134.0 |      2783.1 |  4954.9 |
| node2 |             41.8 |   27.6 |         34.7 |     50.2 |        272.3 |       355.1 |   589.8 |    114.7 |        622.2 |       894.1 |  1290.0 |
| node3 |             60.5 |   38.4 |         48.3 |     71.2 |        367.6 |       491.2 |   712.2 |    166.5 |        891.1 |      1276.8 |  1815.0 |
| node4 |            290.6 |  121.1 |        175.6 |    446.9 |        694.0 |      1191.6 |  1532.7 |    305.2 |       1522.9 |      2759.8 |  3929.6 |

Footprint and heap after a forced GC in the same run:

| Node  | 20k shard | 20k checkpoint | 20k heap | 50k shard | 50k checkpoint |  50k heap |
| ----- | --------: | -------------: | -------: | --------: | -------------: | --------: |
| node1 |  5.56 MiB |       0.51 MiB | 77.3 MiB | 14.00 MiB |       1.25 MiB | 164.3 MiB |
| node2 |  5.56 MiB |       0.50 MiB | 77.0 MiB | 14.00 MiB |       1.23 MiB | 164.6 MiB |
| node3 |  5.56 MiB |       0.50 MiB | 77.0 MiB | 14.00 MiB |       1.24 MiB | 164.7 MiB |
| node4 |  5.56 MiB |       0.51 MiB | 77.2 MiB | 14.00 MiB |       1.25 MiB | 164.4 MiB |

The checkpoint is about one tenth of the shard size in both sizes. Heap growth is linear in the
retained operation count; split independent graphs with [`scopes`](scopes.md) and compact shards that
accumulate superseded operations.

### Single-host stress

Bulk writes and concurrent traffic on one isolated `file` store (2,000 entities, 2,000 relations,
4,000 seeded operations, 64 KiB blobs):

| Node  | bulk create entities/s | create call p50/p95 | bulk create relations/s | relation p50/p95 | concurrent writes 400 calls (qps) | write p50 / p95 / p99 | concurrent reads 800 calls (qps) | large read (2,000 entities) |
| ----- | ---------------------: | ------------------: | ----------------------: | ---------------: | --------------------------------: | --------------------: | -------------------------------: | --------------------------: |
| node1 |                  166.8 |       261.4 / 546.9 |                    83.5 |   431.2 / 1195.5 |                              2.49 | 2973 / 4739 / 5315 ms |                             42.4 |                     92.1 ms |
| node2 |                  946.7 |         50.4 / 84.7 |                   470.7 |    103.2 / 127.0 |                              8.32 |  958 / 1018 / 1065 ms |                            150.8 |                     13.8 ms |
| node3 |                  670.1 |        72.7 / 120.3 |                   332.9 |    146.7 / 173.0 |                              5.84 | 1369 / 1422 / 1466 ms |                            107.3 |                     19.4 ms |
| node4 |                  270.2 |       155.6 / 307.3 |                   142.2 |    310.5 / 659.3 |                              2.89 | 2522 / 3893 / 7862 ms |                             50.6 |                     48.9 ms |

Concurrent read latency by kind, p50 / p95 in milliseconds (4 clients × 200 calls total; 800 mixed
calls per node):

| Node  |    read_graph |  search_nodes |    find_nodes |    open_nodes |  read_history |  read_changes |
| ----- | ------------: | ------------: | ------------: | ------------: | ------------: | ------------: |
| node1 | 136.6 / 260.6 | 139.4 / 368.2 | 153.0 / 400.6 | 142.5 / 362.3 | 187.6 / 364.2 | 249.3 / 406.4 |
| node2 |   43.3 / 81.2 |   48.5 / 85.7 |   49.4 / 78.9 |   41.6 / 71.0 |   52.2 / 80.8 |  70.9 / 113.4 |
| node3 |  62.7 / 108.0 |  61.0 / 101.3 |  65.5 / 113.7 |   60.5 / 95.8 |  73.3 / 105.9 |  97.9 / 139.2 |
| node4 | 127.3 / 287.7 | 126.2 / 280.9 | 130.0 / 287.9 | 125.7 / 284.2 | 151.0 / 268.6 | 198.4 / 334.6 |

Large read, compression, blobs, backup/restore, deletion/compaction, memory and restart:

| Node  | compression payload |     gzip (ratio) |  Brotli (ratio) | blob attach p50/p95 | export / verify / restore |  snapshot | delete 500 / compact |    shard before → after | checkpoint |          RSS initial / peak / Δ | restart ready / cold read | RSS after restart |
| ----- | ------------------: | ---------------: | --------------: | ------------------: | ------------------------: | --------: | -------------------: | ----------------------: | ---------: | ------------------------------: | ------------------------: | ----------------: |
| node1 |           228,447 B | 13,767 B (16.6×) | 6,432 B (35.5×) |    347.8 / 380.4 ms |      1.69 / 1.25 / 1.10 s | 911,415 B |        4.58 / 1.41 s | 3,502,205 → 3,494,925 B |  281,778 B | 103,824 / 478,212 / 374,388 KiB |           1.01 s / 736 ms |       207,224 KiB |
| node2 |           228,447 B | 13,772 B (16.6×) | 6,443 B (35.5×) |    126.2 / 139.1 ms |      0.63 / 0.46 / 0.33 s | 911,415 B |        1.47 / 0.51 s | 3,502,205 → 3,494,924 B |  276,453 B | 103,776 / 435,780 / 332,004 KiB |           0.31 s / 274 ms |       222,796 KiB |
| node3 |           228,447 B | 13,767 B (16.6×) | 6,429 B (35.5×) |    179.0 / 198.8 ms |      0.90 / 0.67 / 0.49 s | 911,415 B |        2.09 / 0.75 s | 3,502,205 → 3,494,926 B |  277,427 B | 104,228 / 477,484 / 373,256 KiB |           0.45 s / 378 ms |       214,436 KiB |
| node4 |           228,447 B | 13,772 B (16.6×) | 6,427 B (35.5×) |    349.9 / 468.8 ms |      1.97 / 1.69 / 1.39 s | 911,415 B |        4.30 / 1.77 s | 3,502,205 → 3,494,945 B |  280,053 B | 104,732 / 463,036 / 358,304 KiB |           0.90 s / 700 ms |       210,916 KiB |

All four nodes finished the stress run with `doctor` clean: 8,405 operations, 0 parse errors, 0 torn
lines, 0 orphan relations and a matching checkpoint. After 500 deletions, `compact` pruned only
shadowed operations (about 7 KiB per shard) because tombstones await the collector's gate.

Current-state reads benefit from the incremental fold and checkpoint: a 2,000-entity graph is read in
13.8–92.1 ms and compressed from 228 KiB to 13.8 KiB (gzip) or 6.4 KiB (Brotli). Bulk mutation is
fast (150–947 entities/s, 142–471 relations/s across hosts). The write path still decodes the changed
shard and persists the derived checkpoint on each MCP write: read-after-write grows with the retained
log between 20k and 50k operations, and 400 concurrent single-observation writes on a
6k–8.4k-operation shard reach only 1.8–8.3 qps. Keep write-heavy graphs compact, page reads, and
partition independent memories with scopes.

#### Response compression

On every host the 228,447-byte identity response compressed to about 13.8 KiB with gzip and 6.4 KiB
with Brotli (16.6× and 35.5×), with `Vary: accept-encoding` on negotiated responses. The smaller
numbers on `node2` reflect that host's faster CPU; byte sizes are identical across hosts because the
workload is deterministic.

#### Backup, restore and compaction

Export produced a 911,415-byte snapshot with bundled blobs, `verify-backup` confirmed the fold
digest, and `restore` rebuilt the graph with the same digest and 0 doctor errors on every host.
Snapshot sizes are identical across nodes; the wall-clock differences track CPU and disk.

### Four-node mesh stress and resilience

All four isolated daemons and servers ran over a private overlay network on dedicated test ports.

| Metric                   | Result                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Startup and membership   | per-node ready 256–1009 ms; full four-node membership **2.43 s**; 3/3 peers `alive` on every node; membership response 305 ms                                                                                                                                                                                                                                                           |
| Mesh ping, p50 (p95)     | node1→node2 39.4 (76.2) ms, node1→node3 78.1 (136.8) ms, node1→node4 9.9 (40.4) ms; node2→node1 36.4 (71.5) ms, node2→node3 97.1 (183.2) ms, node2→node4 48.7 (92.8) ms; node3→node1 76.4 (126.4) ms, node3→node2 100.9 (193.4) ms, node3→node4 77.3 (121.1) ms; node4→node1 9.4 (21.0) ms, node4→node2 53.8 (97.1) ms, node4→node3 70.8 (139.6) ms; 0 errors across 20 probes per pair |
| Concurrent write         | 4,000 entities / 4,000 relations created in parallel; **4,200 operations per authored shard** (maxSeq 4199); final graph 4000 entities / 4000 relations (702,748 B)                                                                                                                                                                                                                     |
| Convergence              | **1.005 s** measured after the last write check; **1.532 s** from the actual last write; all four nodes produced the same fold digest and identical shard summaries                                                                                                                                                                                                                     |
| Concurrent read          | 200 mixed calls per node, 4 clients/node, 0 errors; qps node1 23.3, node2 64.1, node3 46.0, node4 24.3                                                                                                                                                                                                                                                                                  |
| Blob replication         | 16 × 64 KiB blobs (1,048,576 B total) attached across the mesh; attach wall 3.51 s; complete verified replication (SHA-256 on every node) in **9.62 s**                                                                                                                                                                                                                                 |
| Purge propagation        | `forget entity:node1-entity-0`: apply 6.75 s (11 opIds, 5 digests, 11 scrubbed, 4 redacted); entity hidden on all four nodes in **10.55 s**; purge marker acknowledged by all four; deferred attached-blob collection pending on the three replicas (4 hashes) per blob grace policy                                                                                                    |
| Mesh compaction          | per-node compaction command 0.58–1.89 s; store bytes unchanged on every node (see table below); convergence **2.65 s**; daemon-owned directories kept shards whole and recorded compaction generations                                                                                                                                                                                  |
| Offline catch-up         | `node4` daemon stopped; 300 entities seeded on `node1` (bulk 5.69 s; 40 concurrent observations 36.02 s at 1.11 qps); online three-node convergence 3.25 s; `node4` restart ready 2.42 s; full four-node convergence **2.95 s**; final 4,299 entities / 3,998 relations                                                                                                                 |
| Corrupt replica recovery | `node4` replica of `node1` corrupted (2,164,693 → 2,164,729 B); automatic recovery **8.92 s**; convergence 1.17 s; `doctor` on `node4` clean (0 parse errors, 0 torn lines, 0 orphan relations); final 4,299 entities / 3,998 relations                                                                                                                                                 |
| Final state              | 17,755 visible operations (17,756 raw doctor count) on every node; 8 shard files/node, store 8.28–8.54 MB/node; daemon RSS 380–392 MB, server RSS 177–285 MB; identical graph counts and doctor results on all four nodes                                                                                                                                                               |

Mesh write and read detail per node:

| Node  | bulk create entities/s | bulk create relations/s | concurrent writes 200 calls qps |  write p50 / p95 / p99 | server RSS Δ | daemon RSS Δ |
| ----- | ---------------------: | ----------------------: | ------------------------------: | ---------------------: | -----------: | -----------: |
| node1 |                   52.5 |                    48.2 |                            1.84 |  4040 / 6135 / 7802 ms |  371,220 KiB |  409,516 KiB |
| node2 |                 1430.1 |                   807.1 |                            7.31 |  1075 / 1433 / 1939 ms |  335,584 KiB |  306,908 KiB |
| node3 |                  844.2 |                   367.1 |                            4.89 |  1580 / 2013 / 2082 ms |  335,860 KiB |  332,356 KiB |
| node4 |                  150.0 |                    57.5 |                            1.45 | 4923 / 8474 / 10139 ms |  354,620 KiB |  411,336 KiB |

| Node  | read qps | read_graph p50/p95 | search_nodes p50/p95 | find_nodes p50/p95 | open_nodes p50/p95 | read_history p50/p95 | read_changes p50/p95 |
| ----- | -------: | -----------------: | -------------------: | -----------------: | -----------------: | -------------------: | -------------------: |
| node1 |     23.3 |      105.6 / 275.7 |        105.3 / 241.6 |      116.9 / 511.0 |      111.5 / 254.2 |        154.2 / 273.4 |        166.1 / 446.6 |
| node2 |     64.1 |        39.9 / 74.5 |         37.0 / 105.5 |       40.7 / 104.7 |       34.7 / 105.0 |          56.1 / 88.5 |          61.7 / 97.7 |
| node3 |     46.0 |        49.6 / 87.5 |         56.1 / 151.6 |       55.2 / 150.3 |       49.4 / 151.3 |         82.6 / 127.0 |         91.7 / 144.9 |
| node4 |     24.3 |       96.5 / 288.8 |         83.5 / 309.9 |      104.6 / 330.9 |      110.6 / 383.1 |        186.2 / 333.8 |        204.9 / 359.9 |

Mesh compaction detail per node:

| Node  | compaction | store before | store after | authored shard                                   |                convergence after compaction |
| ----- | ---------: | -----------: | ----------: | ------------------------------------------------ | ------------------------------------------: |
| node1 |     1.89 s |  8,146,803 B | 8,146,803 B | node1.jsonl 4194 → 4194 operations, generation 1 | 2.65 s (all four nodes, digest `b3a7b405…`) |
| node2 |     0.58 s |  8,146,799 B | 8,146,799 B | node2.jsonl 4204 → 4204 operations               |                                    same run |
| node3 |     0.83 s |  8,146,805 B | 8,146,805 B | node3.jsonl 4204 → 4204 operations               |                                    same run |
| node4 |     1.80 s |  7,884,015 B | 7,884,015 B | node4.jsonl 4204 → 4204 operations               |                                    same run |

Final mesh status per node:

| Node  | shard files | doctor operations | doctor parse/torn/orphan | entities / relations | observations | visible operations | store bytes |  daemon RSS |  server RSS |
| ----- | ----------: | ----------------: | -----------------------: | -------------------: | -----------: | -----------------: | ----------: | ----------: | ----------: |
| node1 |           8 |            17,756 |                    0/0/0 |          4299 / 3998 |        9,436 |             17,755 |   8,543,339 | 391,652 KiB | 285,368 KiB |
| node2 |           8 |            17,756 |                    0/0/0 |          4299 / 3998 |        9,436 |             17,755 |   8,280,549 | 390,144 KiB | 250,772 KiB |
| node3 |           8 |            17,756 |                    0/0/0 |          4299 / 3998 |        9,436 |             17,755 |   8,280,553 | 387,316 KiB | 180,692 KiB |
| node4 |           8 |            17,756 |                    0/0/0 |          4299 / 3998 |        9,436 |             17,755 |   8,280,574 | 379,888 KiB | 177,120 KiB |

A four-node full-mesh island converges in about a second for a 4,000-entity workload; blob
replication and purge propagation complete in single-digit to low-double digit seconds, and a node
that was offline or whose replica was corrupted rejoins without manual intervention. As expected
for a full-replication AP island, every node stores the whole graph (~8.3–8.5 MB here) and holds
the full log in memory (~180–285 MB for the server, ~380–392 MB for the daemon at this size). In a
daemon-owned directory the daemon owns tombstone collection, so `noonien compact` keeps the shards
whole and records a new generation.

## Effectiveness — v2 feature validation

The functional panel ran the same 32 black-box scenarios on every host against the installed 2.0.1
binaries, each in an isolated temporary store and port set. Total suite time was 118.9 s on `node1`,
38.3 s on `node2`, 53.2 s on `node3` and 142.7 s on `node4`. Every scenario passed on every node:

| Group                      | Scenarios per node |     node1 |     node2 |     node3 |     node4 |
| -------------------------- | -----------------: | --------: | --------: | --------: | --------: |
| CLI and adoption           |                  3 |       3/3 |       3/3 |       3/3 |       3/3 |
| Configuration and scopes   |                  2 |       2/2 |       2/2 |       2/2 |       2/2 |
| MCP core and grouped tools |                  9 |       9/9 |       9/9 |       9/9 |       9/9 |
| HTTP surface               |                  5 |       5/5 |       5/5 |       5/5 |       5/5 |
| Limits and quotas          |                  3 |       3/3 |       3/3 |       3/3 |       3/3 |
| Provenance and lifecycle   |                  4 |       4/4 |       4/4 |       4/4 |       4/4 |
| Backup and data lifecycle  |                  1 |       1/1 |       1/1 |       1/1 |       1/1 |
| Security                   |                  1 |       1/1 |       1/1 |       1/1 |       1/1 |
| Mesh and daemon            |                  3 |       3/3 |       3/3 |       3/3 |       3/3 |
| SDK                        |                  1 |       1/1 |       1/1 |       1/1 |       1/1 |
| **Total**                  |             **32** | **32/32** | **32/32** | **32/32** | **32/32** |

### What the 32 scenarios verify

- **CLI and adoption (3)** — `server-noonien`, `noonien` and `nooniend` help/version surfaces, all
  documented CLI commands, `noonien setup` snippet and dry-run/apply backup behaviour; v1→v2 JSON
  settings migration (existing file backed up as `config.json.v1.bak`, environment-only migration, mode `0600`,
  legacy environment ignored afterwards, validation of unknown fields and secret-bearing file
  permissions); `memoryFilePath` first-start auto-import, idempotent restart and `noonien import` of
  official JSONL with missing-endpoint and duplicate reporting.
- **Configuration and scopes (2)** — `noonien upgrade --check` without side effects, idempotent
  upgrade creating the configured non-default scope layout, isolated `default` vs `team` stores.
- **MCP core and grouped tools (9)** — the nine official tools (names, descriptions, annotations,
  schemas, outputs, paging, hidden extension-argument handling and errors); `find_memory`
  (`find_nodes` BM25, accent stripping, CJK tokenization, snippets, filters, proximity, paging,
  recent sort, `updatedAt`/`changedBy`, as-of, historical `includeDeleted`, aliases; `expand_nodes`;
  `read_history` content/key/paging; `read_changes` paging and windows); `edit_memory` (rename/retype
  and aliases, observation and relation updates, `set_observations` source/expiry/confirm, merge
  dry-run/apply, blob attach by data/hash, ordered batch, dry-run rollback, idempotent retry and
  conflict refusal, structured preconditions); deprecated flat aliases listed nowhere yet callable;
  conflict listing and `resolve_conflict` plus cross-node idempotency conflicts; all `memory://`
  resources (guide, graph with `meta`/`attachments`/`asOf`, diff, changes filters, health, entity
  versions via alias, alias, quota, blobs and invalid-query refusal); stdio transport with ordered
  progress notifications, logging level and filtered resource subscriptions; HTTP transactions and
  `X-Dry-Run`/`Idempotency-Key` headers; blob lifecycle including dry-run, CLI get/list/gc and purge
  cleanup.
- **HTTP surface (5)** — modern 2026-07-28 `server/discover`, session hints, `subscriptions/listen`
  filters and notifications, origin/Host validation, HTTP 400/403/405/413 statuses and metrics;
  gzip/Brotli/identity negotiation and `Vary`; bearer authentication with static token and
  mode-0600 token files, read/write/admin scopes, expiry, subject-bound sessions, live token rotation
  and fail-closed permissions; HTTPS with self-signed CA validation, foreign-origin refusal and
  payload cap; read-only/custom profiles and `/admin/reload` with invalid-reload refusal.
- **Limits and quotas (3)** — per-scope quotas with entity/observation refusals, soft warnings,
  cleanup and invalid quota schema; entity, observation, length and batch limits; strict and
  permissive content hygiene with international text preservation; per-subject call rate limit and
  recovery.
- **Provenance and lifecycle (4)** — TTL metadata and `expired` flags, `review`, enforced retention
  removing expired facts; verified deletion by observation, exact entity, key and relation targets
  with scrub, opaque markers, status, export hiding and blob cleanup; corrupt-line detection by
  `doctor`, `repair` quarantine/rewrite and clean follow-up; audit trail, session filters, entity
  revert dry-run/apply and modern-session revert.
- **Backup and data lifecycle (1)** — versioned JSON/Markdown export, bundled blobs, `verify-backup`
  success and tamper refusal, Markdown refusal, restore dry-run, restore with identical fold digest,
  and restore idempotency on retry/conflict.
- **Security (1)** — AES-256-GCM sealing at rest of shards, blobs and metadata, wrong-key refusal,
  `reseal` rotation and idempotence, keyring literal override and secret-bearing config `0600`.
- **Mesh and daemon (3)** — local daemon routes (`/info`, `/health`, `/status`, `/peers`,
  `/membership`, `/shards`, `/shards/digest`, `/shards/coverage`, `/watermark`, `/graph`, `/blobs`,
  `/sync`, `/metrics`), local
  state file `0600`, `noonien status` live and fallback views, gzip snapshot route with manifest
  headers and byte-range reassembly; mTLS daemon with certificate URI scope grants, `team` scope
  replication, refusal of ungranted/missing certificates and revoked peers, non-default scope
  refusal without mTLS; empty-daemon snapshot bootstrap converging the full graph.
- **SDK (1)** — standalone `@sequico/noonien-htclient` HTTP client (typed tools, resources, history,
  versions, health, quota, as-of, diff, conflicts; retired in 2.1.0, so current users reach the
  server through any MCP client over stdio or Streamable HTTP) and in-process admin client (graph
  access, export/verify, status, audit, review, quota, forget plan/apply).

The in-repo Vitest suite remains the exhaustive unit, property, conformance and fault-injection
layer; this panel is the black-box, cross-host evidence on the shipped binaries.

## Comparative analysis with other tools

The comparison below is architectural and contract-level. It does not claim cross-vendor wall-clock
numbers; the measured numbers in this report are `server-noonien` only. The official
`server-memory` column reflects the shipped `@modelcontextprotocol/server-memory@2.2.4`
implementation; hosted and database-backed tools are grouped as categories because their
implementations, prices and retention policies vary by provider.

### Efficiency comparison

| Dimension                 | `server-noonien` v2 2.0.1                                                                                     | Official `server-memory` 2.2.4                                              | Hosted memory services / database-backed memory              |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Write path                | Append to the author's per-node shard; derived fold checkpoint; measured write cost grows with shard size     | Reads and rewrites the whole JSONL graph under a lock on every mutation     | Remote API round trip; provider-managed storage and indexing |
| Read path                 | Load compressed checkpoint, fold only newer operations; paging/limits bound large reads                       | Parse the whole JSONL file                                                  | Provider query/index; network round trip                     |
| Historical / as-of search | Folds the retained log at a requested cut; no checkpoint shortcut                                             | No model for `asOf`, versions or retained tombstones                        | Provider-dependent history/retention features                |
| Multi-machine transport   | Shared folder/S3 or `nooniend` peer-to-peer daemon with snapshots, scopes and blob replication                | One local file; not designed for multi-machine writers                      | Central server or managed database; online by design         |
| Storage overhead          | Ops JSONL shards + gzip checkpoint (~10% of shard here) + blobs                                               | One JSONL file                                                              | Provider-managed; opaque to the user                         |
| Search engine             | BM25 + snippets/limit + bounded fuzzy fallback + filters + proximity                                          | Simple text/name matching over the loaded graph                             | Often vector/semantic retrieval, sometimes hybrid or graph   |
| Client footprint          | Local Node process, no database/account; stdio or HTTP                                                        | Local Node process, one file                                                | Thin client, requires network and account                    |
| Measured scale envelope   | 20k/50k-operation budgets, sub-second mesh convergence, ~8.3 MB and ~400 MB daemon RSS at 4k entities/4 nodes | Single-host graph; shared-file writers risk lost updates or conflict copies | Provider-defined scale; data leaves the machines             |

**Efficiency trade-off.** Noonien pays for append-only per-node shards, deterministic merge and
multi-machine convergence with a fold/checkpoint layer; the measurements show the read benefit and
the write trade-off clearly. The official server has fewer moving parts for a tiny single-user graph
but rewrites the whole file on every mutation and has no built-in multi-machine model. Hosted
services avoid local operations entirely, at the cost of network calls and data leaving the
machines.

### Effectiveness comparison

| Dimension                      | `server-noonien` v2 2.0.1                                                                                       | Official `server-memory` 2.2.4                                   | Hosted memory services / database-backed memory                                                      |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Drop-in for the nine MCP tools | Yes, exact names/inputs/outputs/messages plus grouped extensions                                                | Reference implementation                                         | Usually a different API/schema; migration or client changes needed                                   |
| Multi-machine convergence      | Conflict-free LWW fold over per-node shards; shared area or peer-to-peer daemon                                 | Single local file; concurrent writers can lose updates or fork   | Central authority manages replication; connectivity required                                         |
| Offline operation              | Yes on `file` backend; peers catch up on reconnect (2.95 s catch-up measured)                                   | Yes on one host                                                  | Usually no                                                                                           |
| Temporal and provenance model  | `asOf`, versions, history, provenance metadata, aliases, diffs and subscriptions                                | None beyond the current graph                                    | Provider-dependent; often limited or opaque                                                          |
| Deletion and retention         | Peer-knowledge-gated tombstone collection, purge markers/acks across nodes and blobs, active retention          | Immediate overwrite of the file; no distributed tombstone safety | Provider policy; no local audit trail by default                                                     |
| Security and privacy           | Local ownership; bearer auth and token files, mTLS scopes, profiles, quotas, AES-256-GCM, strict hygiene        | File permissions only; no multi-user authorization layer         | Provider security/compliance and account controls; data hosted remotely                              |
| Audit and recovery             | Operation log, fold digest, verified backup/restore, audit/revert, corrupt-replica recovery, Prometheus metrics | Current JSONL file; no operation history or digest               | Provider backups/audit vary; portability often limited                                               |
| Operational requirements       | One Node process; optional daemon; no database or account                                                       | One Node process; no server/account                              | Account, network, subscription and provider operations                                               |
| Best fit                       | Local-first or multi-machine agent memory that must stay offline, auditable and MCP-compatible                  | A single local graph with minimal setup                          | Centrally managed, always-online memory where managed scale and semantic retrieval outweigh locality |

## Limitations and what is not claimed

- **No universal competitor benchmark.** The measured numbers are for `server-noonien` on the
  described Node 26 environments and workloads. A head-to-head wall-clock comparison against another
  product requires the same workload, hardware, indexing settings and durability policy; it is not
  inferred here.
- **Representative hardware and load.** Four hosts with different CPU/RAM profiles were measured;
  wall-clock results depend on host load and page cache, and the larger-end single-host timings on
  the four-vCPU hosts are not a lower bound for unloaded hardware.
- **File backend scope.** The cross-host measurements use the `file` backend and local disks; S3 and
  memory backends are covered by the repository conformance suite but were not part of this
  four-host panel.
- **Full replication by design.** Every node holds every shard; one graph is an island of roughly
  10–100 nodes and the daemon caps held shards at 10,000. Use [`scopes`](scopes.md) to partition
  independent collections and see the [3.0 plan](wayforward/v3.md) for federation beyond an island.
- **AP, not linearizable.** There is no coordinator or consensus; reads are local and converge by
  merge. A historical or as-of read folds the retained log and is slower than a current-state read.
- **Write cost depends on shard size.** The measured write path decodes the changed shard and
  persists the derived checkpoint per write; large append-only shards trade write latency for read
  checkpointing. Compaction, scopes and batching are the operational levers.
- **No support or uptime guarantee.** See the repository license and disclaimer in
  [`README.md`](../README.md). Hosted services may be preferable when a managed SLA or a global
  always-online deployment is mandatory.

## Reproducing the report

The in-repo reproducible checks remain:

```sh
npm run build
npm run bench       # budgeted single-node cost model and scaling cases
npm run test        # unit, property, conformance, security and fault-injection suites
npm run test:mesh   # multi-process loopback mesh smoke/soak
npm run gate        # audit, check, typecheck, test, build and docs-check
```

The four-host measurements and the 32-scenario feature panel were collected on isolated temporary
stores and dedicated ports on `node1`–`node4` using the installed `server-noonien 2.0.1` binaries.
`npm run bench` prints the cost-model cases and budgets and exits non-zero if a budget is exceeded;
`npm run gate` covers the full repository verification.
Health, metrics, cost signals and operator procedures for a running deployment are documented in
[Operations](operations.md) and [Concepts](concepts.md); the frozen 1.0.0 technical report in
[`paper.md`](paper.md) covers the CRDT model and tombstone-collection proof.
