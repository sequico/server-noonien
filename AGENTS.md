# server-noonien — project rules

> **Gates are never run on your own initiative** (owner rule, 29 Oct 2026). Tests, typecheck, lint,
> build, a `check:*` script, a full or partial suite run only when (a) the owner asks for it in that
> turn, (b) the project's own commit procedure requires it, (c) the push procedure requires it (the
> gate before a push), or (d) the release procedure requires it. Running one "to be sure", "to check
> the fix", "while I am here", or because you judge it useful is a defect: ask the owner once instead
> of running it. Reading the code and the review judge a change; a suite does not.

Project law for this repository. Where it conflicts with the global agent rules, this file wins.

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
  `find_memory` and `edit_memory` (including `attach_blob`), standalone `decide_memory`,
  `import_graph`, `export_graph` and `validate_memory`; the deprecated grouped names
  (`noonien_find`, `noonien_edit`, `noonien_decide`) and flat 1.x/2.0 names (including legacy-only
  `update_observations` and `update_relations`) stay callable as unlisted aliases.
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
- **Changelog** — `CHANGELOG.md` is the one historical artifact and is **maintained by hand with every
  user-visible change**: a concise summary of grouped bullets per release, never a per-commit dump
  or internal review log, with the pending change under `Unreleased`. release-please writes the
  version, the tag and the GitHub Release, never this file.
- **Docs** — `README.md`/`docs/plan.md` describe the current state only: no history, no changelog.
  `docs/wayforward/` holds what is forward-looking (`v3.md`), and the report in `docs/` is
  frozen at the release it pins.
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

Small, conventional commits. Finished work is **committed locally** as the standard operation — a
review is fixed at full scope without asking — and pushed only when the owner explicitly asks.
History on `main` stays **linear**: integrate by squash or rebase, never with a merge commit.

## Releases

Releases are automated with **release-please** and are never started by an ordinary push — a push
runs CI only.

- A single manual run of the **Release** workflow (`workflow_dispatch`) does the whole release: it
  opens or refreshes the Release PR, merges it, tags `vX.Y.Z`, creates the GitHub Release, and
  publishes to npm with provenance via **Trusted Publishing** (no npm token).
- Ordinary pushes to `main` run CI only; the Release workflow is **not** triggered by a push.
- The publish job runs in the `npm` environment — the name the Trusted Publisher requires, with no
  required reviewers, so the publish is automatic. It installs with `--ignore-scripts` because it
  holds the OIDC token, and verifies the packed `bin` entry points before publishing.
- **After a successful npm publish, deprecate only older minor and patch versions within the same
  major line** as the release just published, never an older major line: releasing `2.3.0`
  deprecates older `2.x`, while every `1.x` stays installable and undeprecated (its last patch
  remains available); releasing `3.0.0` likewise leaves `2.x` undeprecated. Use an upgrade message
  pointing at the release just published: `npm deprecate 'server-noonien@<version>' "Upgrade to
  X.Y.Z: this version is superseded by the current release."`. `npm deprecate` needs a logged-in
  npm user token with 2FA (the headless web-auth flow); Trusted Publishing's OIDC token publishes
  only and cannot deprecate. Verify in the registry metadata that only the older versions of the
  new major line (when any exist) are deprecated and the new version is not.
- **Never** run `npm publish` by hand, and never create a version tag or a GitHub Release manually.
- Before triggering the Release workflow, cut `CHANGELOG.md`'s top heading by hand to
  `## X.Y.Z (YYYY-MM-DD)` for the version release-please will compute; release-please does not edit
  `CHANGELOG.md` and `npm run release:check` rejects `## Unreleased`.
- release-please bumps every versioned artifact — `package.json`, `.release-please-manifest.json`,
  `server.json` (both version fields) and `mcpb/manifest.json` — from Conventional Commits
  (`fix` → patch, `feat` → minor, breaking → major now that the project is past 1.0).
- Changes to `.github/workflows/` and the release configuration need the owner's approval.

See the `server-noonien releases` skill for the step-by-step procedure.
