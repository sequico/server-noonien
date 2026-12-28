# Contributing

Thanks for your interest in server-noonien. Read [`README.md`](README.md) for usage,
[`docs/plan.md`](docs/plan.md) for the design, and follow the
[`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md). Coding and repository conventions for human and automated
contributors are in [`AGENTS.md`](AGENTS.md); this guide is the canonical contributor workflow. By
contributing you agree that your contributions are licensed under the
[Mozilla Public License 2.0](LICENSE).

## Ground rules

- Everything in the repository is in **English**: code, identifiers, comments, docs and commits.
- **SSOT**, no duplication and no workarounds, within code/config and within docs.
- Docs describe the **current state** only: no history, no changelog.
- `CHANGELOG.md` is the one historical artifact and is kept **by hand**: concise grouped bullets of
  user-visible changes per release, never a per-commit dump, with the pending change under
  `Unreleased`. Every user-visible change updates it.

## Getting started

```sh
npm install
npm run gate       # audit + check + typecheck + test + build + docs:check
```

`npm run gate` must pass with **zero errors, zero warnings and zero residual issues** on the tree
that is pushed. Do not run it after every change: commit work in finished units and judge each
change by reading and review as it goes; run the gate once before a push and once before a release.
The six commands are `npm run audit` (`npm audit --audit-level=high`), `npm run check` (Biome),
`npm run typecheck` (tsc), `npm run test` (Vitest), `npm run build` (tsc → `dist/`) and
`npm run docs:check` (tool/env/link accuracy). The same audit and commands run in CI, so a
dependency advisory fails there even if it was not run by hand. Node 24 or later is supported; the
development and CI baseline is Node 26 (`.nvmrc`).

## Making a change

1. Keep the drop-in contract: the same nine tools as `@modelcontextprotocol/server-memory`, with the
   same names, inputs and outputs. Extensions are allowed alongside them as long as the nine stay
   exact; the listed extension surface is grouped `find_memory` and `edit_memory`, standalone
   `decide_memory`, `import_graph`, `export_graph` and `validate_memory`, while deprecated grouped
   names and flat 1.x/2.0 aliases remain callable but unlisted.
2. Model behaviour as CRDT operations — additive or tombstone, never an in-place mutation — and add
   or extend the property tests when a change touches merge, serialization or ordering.
3. Add unit tests for the logic, keep the tree clean (no leftover files), and do not commit
   `.skip`/`.only`.
4. Update `README.md`/`docs/plan.md` when user-visible behaviour changes.

## Commits and pull requests

Small, conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `ci:`, `chore:`). Open a pull
request against `main`; CI runs the whole gate on Node 26 and Node 24 (`audit`, `check`, `typecheck`,
`test`, `build`, `docs:check`), the docs accuracy checks (tools, resources, CLI commands,
capabilities, routes, environment variables, client ids, links and anchors; `npm run test` owns
snippet equality), verifies the packed tarball ships the entry points, and lints and security-checks
the workflows. The `guarantees` job (fuzzing, benchmark thresholds and the mesh smoke selection)
runs on the Node 26 baseline. The PR title must be a Conventional Commit because a squash merge
uses it and release-please versions from it. Keep a pull request focused, and describe what changed
and why. Report security problems privately as described in [`SECURITY.md`](SECURITY.md), never in a
public issue.

Releases are automated with release-please: never run `npm publish` by hand and never create a tag
or a GitHub Release. A manual **Release** workflow run handles the release (Release PR, version
tag, GitHub Release, npm and MCP Registry publication, and the MCPB bundle). `CHANGELOG.md` stays
hand-written: pending changes go under `Unreleased`, and before a release the maintainer turns that
heading into `## X.Y.Z (YYYY-MM-DD)` for the version release-please will compute; release-please
bumps the versioned artifacts from Conventional Commits. Changes to `.github/workflows/` and the
release configuration need maintainer approval. The step-by-step release procedure is in the
project's release skill
([`.opencode/skills/noonien-release/SKILL.md`](.opencode/skills/noonien-release/SKILL.md)).
