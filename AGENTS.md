# server-noonien — project rules

> **Run gates deliberately.** Tests, typecheck, lint, build and `check:*` scripts are never run on
> your own initiative: reading the code and reviewing the change judge it as you go. Run the full
> gate once before a push (the tree that passes is the tree that is pushed) or before a release, or
> when a maintainer asks for it in that turn. Do not run the same check twice on an unchanged tree,
> and stop a check that has stopped paying off. A documentation-only push changes only prose, so it
> runs no gate.

Project rules for contributors and automated agents working in this repository. See
[`CONTRIBUTING.md`](CONTRIBUTING.md) for the contributor workflow.

## What this is

Shared, serverless, conflict-free memory for AI agents: a drop-in replacement for the official
`@modelcontextprotocol/server-memory` knowledge graph that converges across machines without a
server. Nodes need a path between them: the `file`/`s3` backends require a **shared area** (a
replicated shard directory or an object store) because the server merges the shards, it does not
move them, while the companion **`nooniend`** daemon replicates the shards peer to peer and needs
only IP reachability. See [`README.md`](README.md) and [`docs/plan.md`](docs/plan.md).

## Language

All repository content — code, identifiers, comments, docs and commit messages — is in **English**.

## Compatibility contract

- Expose the same nine tools as `@modelcontextprotocol/server-memory`, with the same names, inputs
  and outputs. Agents must be able to swap the server name without changing anything else.
- Extensions beyond the nine are allowed as long as the nine stay exact — same names, inputs,
  outputs and messages — and never depend on them. The listed extension surface is grouped
  `find_memory` and `edit_memory`, standalone `decide_memory`, `import_graph`, `export_graph` and
  `validate_memory`; the deprecated grouped names (`noonien_find`, `noonien_edit`, `noonien_decide`)
  and flat 1.x/2.0 names (including legacy-only `update_observations`) stay callable as unlisted
  aliases.
- Any behaviour change must be reflected in tests and in the README.

## CRDT semantics

- State is an **append-only operation log**. The merged state is the **fold** of all shards: an
  **LWW-Element-Set** whose elements are decided by the greatest `(HLC, node, sequence)` operation
  (adds and tombstones). The log also carries a per-shard `shard.compact` metadata operation, which
  the fold ignores.
- Every change to merge, serialization or ordering **must** ship property tests covering
  **idempotence, commutativity, associativity and convergence**.
- Graph operations are additive or tombstones; the `shard.compact` metadata operation is neither and
  never affects the folded graph. Never mutate shareable state in place.

## Engineering rules

- **SSOT** — one authoritative definition per concept, within code/config and within docs.
- **No duplication, no workarounds** — fix the root cause.
- **Clean tree** — no modified, untracked or temporary file left behind.
- **Gate 0/0/0** — `npm run audit`, `npm run check`, `npm run typecheck`, `npm run test`,
  `npm run build` and `npm run docs:check` must all pass with zero errors, zero warnings and zero
  residual issues.
- **Tests** — unit tests for logic, property tests for the CRDT. No `.skip`/`.only` committed.
- **Types** — strict; no `any` without a written justification.
- **Changelog** — `CHANGELOG.md` is the one historical artifact and is **maintained by hand with
  every user-visible change**: a concise summary of grouped bullets per release, never a per-commit
  dump or internal review log, with the pending change under `Unreleased`. release-please writes the
  version, the tag and the GitHub Release, never this file.
- **Docs** — `README.md`/`docs/plan.md` describe the current state only: no history, no changelog.
  `docs/wayforward/` holds what is forward-looking (`v3.md`), and the report in `docs/` is frozen at
  the release it pins.
- **README name history is permanent** — the ``## Why the name `noonien`?`` section in `README.md`
  (naming homage, Data/Lore, episode note, references and fan-homage disclaimer) is protected
  published content: never remove it, shorten it or rewrite it.
- Use the latest online documentation for libraries instead of relying on memory.

## Commands

```sh
npm run audit       # npm audit --audit-level=high
npm run check       # Biome: lint + format check + import order
npm run typecheck   # tsc --noEmit
npm run test        # Vitest
npm run build       # tsc -> dist/
npm run docs:check  # documentation accuracy and links
npm run gate        # all six, audit first
```

## Git

Small, conventional commits. Finished work is committed locally; pushing requires a maintainer's
approval. History on `main` stays **linear**: integrate by squash or rebase, never with a merge
commit.

## Releases

Releases are automated with **release-please** and are triggered only by a manual run of the
**Release** workflow (`workflow_dispatch`); an ordinary push runs CI only. Never run `npm publish`
by hand and never create a version tag or a GitHub Release manually. Changes to
`.github/workflows/` and the release configuration need maintainer approval.

The release runbook is in the project's release skill
([`.opencode/skills/noonien-release/SKILL.md`](.opencode/skills/noonien-release/SKILL.md)) and the
contributor summary in [`CONTRIBUTING.md`](CONTRIBUTING.md).
