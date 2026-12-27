# v2 optimization plan

> **Forward-looking plan.** This document describes the remaining optimization work planned for
> the v2 (2.x) line, complementary to [`docs/benchmark_v2.md`](../benchmark_v2.md). It is not
> current behavior; current behavior is described in [`README.md`](../../README.md) and
> [`docs/plan.md`](../plan.md).

## Remaining scope

The write-through write path, delta fold, lazy checkpoint, daemon memory sharing, eager blob
fetching and purge/compaction visibility are implemented in current behavior. This plan keeps the
remaining, not-yet-executed work:

- **P0 — instrument and guard the write path** before selecting any further optimization;
- **P6 — conditional follow-ups**, started only when P0 measurements show a remaining dominant
  cost;
- **tool-definition quality feedback** from Glama TDQS;
- **MCP context surface efficiency** for the published instructions and tool guidance.

## P0 — Instrumentation and regression guard

1. Add write-path timings and counters to the existing metrics registry and `doctor`/`status` cost
   view: append/fsync, authored-shard decode, merged-set rebuild, incremental verification and
   encoding, `FoldState.graph()` materialization, checkpoint serialize/compress/write, write queue
   wait, blob fetch attempts/latency and daemon per-scope operation-cache bytes.
2. Extend the in-repo cost model (`scripts/bench.mjs`, `scripts/bench-config.json`) with deterministic
   cases for the current hot paths:
   - `file-<n>-append-read`: append a single observation to a 20k/50k-operation shard and read the
     current graph, with the write-through path exercised;
   - `file-<n>-write-after-write`: repeated single-operation writes against a checkpointed store,
     measuring per-write p50 without checkpoint work on the response path.
3. Keep budgets machine-independent where possible (operation ratios and ms per operation with
   generous thresholds); the four-host panel remains the release-level measurement, not a CI gate.

**Exit criteria.** The breakdown above is visible for the real write path; any proposed follow-up
has a before/after number on every host, and the size of `FoldState.graph()` versus shard
decode/checkpoint is known before deciding on P6 work.

## P6 — Conditional follow-ups after P0 measurements

Do not start these unless P0 or profiling shows a remaining dominant cost:

- **Disk tail decoding for replicas and external shards.** If daemon/replica reads of changed peer
  shards or external-process writes remain a dominant cost, decode only the appended byte suffix
  with full fallback on size shrink, inode/token change, compaction generation change, torn-tail
  rewrite or backend without ranged reads.
- **Group commit.** If concurrent writes are capped by serialized fsync/lock, coalesce fsyncs across
  queued writes while acknowledging only after the shared sync completes; never weaken per-write
  durability.
- **Off-thread checkpoint compression.** If the maintenance checkpoint flush causes event-loop
  stalls or measurable latency spikes, move `serializeFold`/gzip to a bounded worker while keeping
  the flush/save contract and atomic write unchanged.
- **Incremental graph materialization.** If P0 shows `FoldState.graph()` remains significant, avoid
  rebuilding the sorted graph for write planning by reading `FoldState` maps directly or update
  graph materialization incrementally; keep read output ordering and digest unchanged.
- **Historical/as-of read acceleration.** If retained logs make `asOf`/version/search cuts
  expensive at 50k+ operations, evaluate periodic cut snapshots or a segmented index (read-only
  acceleration artifact; fold semantics unchanged).
- **Checkpoint serialization format/cache.** If checkpoint flushing still costs measurable CPU or
  bytes, evaluate a faster canonical encoding while keeping checkpoint validation and compatibility.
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

| Milestone | Content                                                              | Acceptance evidence                                                              |
| --------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| M0        | P0 instrumentation + extended cost-model cases + baseline capture    | Breakdown visible; deterministic cases reproduce baseline ratios                 |
| M1        | Conditional P6 work selected by P0 measurements                      | Started only for a measured dominant cost; each change has before/after evidence |
| M2        | Re-run the four-host benchmark panel and publish an updated snapshot | All guardrail budgets met; no regressions in 128/128 feature scenarios           |

## Risks and mitigations

- **Performance measurements vary with host load.** Use same-host before/after runs on the four-host
  panel, keep deterministic ratio cases in CI, and report absolute numbers with host context.
- **Premature optimization.** Do not start a P6 follow-up without P0 evidence; keep each change
  small and reversible, and validate with the same benchmark panel.
- **Off-thread and group-commit changes** must preserve the shard append/fsync durability contract
  and atomic checkpoint writes; add fault-injection and crash/restart tests with each change.
- **Tool-description compression** must not lose required contract coverage or the nine official
  tools' exact schemas/messages; keep conformance tests unchanged and re-score TDQS.

## Validation and documentation

Every selected change follows the repository contract:

- unit tests for new logic and fault paths; property tests for CRDT equivalence where merge,
  serialization or ordering behavior is touched; integration tests for backend fallback, shutdown,
  crash recovery, daemon memory, eager blob fetch and purge status;
- benchmark budgets added to `scripts/bench-config.json` for deterministic cost cases, with the
  four-host panel re-run for release evidence;
- current-state docs updated in the same change: [`README.md`](../../README.md),
  [`docs/plan.md`](../plan.md), [`docs/operations.md`](../operations.md),
  [`docs/protocol.md`](../protocol.md) if routes/metrics are added, and
  [`docs/benchmark_v2.md`](../benchmark_v2.md) when a new measured snapshot is published;
- [`CHANGELOG.md`](../../CHANGELOG.md) updated by hand under `Unreleased` for each user-visible
  improvement.

Related documents: [`docs/benchmark_v2.md`](../benchmark_v2.md) for the measured snapshot,
[`docs/concepts.md`](../concepts.md) for the fold/checkpoint model,
[`docs/operations.md`](../operations.md) for operational surfaces, and
[`docs/wayforward/v3.md`](v3.md) for work beyond the v2 line.
