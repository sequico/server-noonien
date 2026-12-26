# Contributing

Thanks for your interest in server-noonien. This is the short version; the project rules in
[`AGENTS.md`](AGENTS.md) are the authoritative ones. Read [`README.md`](README.md) for usage and
[`docs/plan.md`](docs/plan.md) for the design, and follow the [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md). By
contributing you agree that your contributions are licensed under the [Mozilla Public License
2.0](LICENSE).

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
that is pushed. It is not run after every change: work is committed in finished units and judged by
a review as it goes, while the gate runs once before a push (and before a release) — see
[`AGENTS.md`](AGENTS.md), which is authoritative. The six commands are `npm run audit`
(`npm audit --audit-level=high`), `npm run check` (Biome), `npm run typecheck` (tsc), `npm run test`
(Vitest), `npm run build` (tsc → `dist/`) and `npm run docs:check` (tool/env/link accuracy). The same
audit and the same commands run in CI, so a dependency advisory fails there even if it was not run
by hand. Node 24 or later is supported; the development and CI baseline is Node 26 (`.nvmrc`).

## Making a change

1. Keep the drop-in contract: the same nine tools as `@modelcontextprotocol/server-memory`, with the
   same names, inputs and outputs. Extensions are allowed alongside them as long as the nine stay
   exact; the current extension tools are the grouped `noonien_find`, `noonien_edit` (including the
   `attach_blob` action) and `noonien_decide`, while the surviving deprecated 1.x extension names
   and the pre-grouping 2.0 `attach_blob` alias remain callable but unlisted (removed 1.x additions
   are listed in [Migration](docs/migration.md)).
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
uses it and release-please versions from it.

Releases are automated: never run `npm publish` by hand and never create a tag or a GitHub Release.
The manual **Release** workflow opens, gates and merges the Release PR, tags the version, publishes
`server-noonien` and `@sequico/noonien-htclient` to npm with Trusted
Publishing (the standalone client package after the core package) and to the MCP Registry, and attaches the
built MCPB bundle to the GitHub Release. After publishing, only older minor/patch versions of the same
major line are deprecated; older major lines stay installable and undeprecated
(v1 stays available when v2 ships, v2 when v3 ships). `CHANGELOG.md` is written by hand: concise
grouped bullets of user-visible changes per release, pending changes under **Unreleased**, then the
top heading hand-cut to
`## X.Y.Z (YYYY-MM-DD)` for the version release-please will compute before the Release workflow is
triggered (`npm run release:check` rejects `Unreleased` and checks that the versioned artifacts, the
packed tarballs and the changelog heading agree before the merge). Workflow and release-config
changes need the owner's approval. Report security problems privately as described in
[`SECURITY.md`](SECURITY.md), never in a public issue. Keep a pull request focused, and describe
what changed and why.

### One-time npm setup for the standalone client package

npm only binds a Trusted Publisher to a package that already exists. Before the first release of
`@sequico/noonien-htclient`, the owner bootstraps the package once from a temporary checkout of the
release tree with a prerelease version and a `bootstrap` tag, then binds it to this repository's
Release workflow and the `npm` environment:

```sh
npm ci && npm run build
(cd packages/client && npm version 2.0.0-bootstrap.0 --no-git-tag-version)
(cd packages/client && npm publish --access public --provenance=false --tag bootstrap)

npm trust github @sequico/noonien-htclient \
  --file release.yml --repo sequico/server-noonien --env npm --allow-publish
npm trust list @sequico/noonien-htclient
```

This needs npm 11.15 or later, a logged-in owner with 2FA and write access to the `@sequico` scope;
the temporary checkout is never committed. After that, the Release workflow publishes both packages
with provenance; the bootstrap prerelease can be deprecated once v2 is out.
