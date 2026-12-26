---

name: server-noonien releases
description: How server-noonien releases work — release-please, versioning, npm Trusted Publishing and the release workflow. Use when cutting a release, bumping a version, or touching release/CI/update configuration.
---

# server-noonien releases

Releases are automated with **release-please** and are **never** started by an ordinary push: a push
runs CI only (`.github/workflows/ci.yml`). Changes to `.github/workflows/` and release configuration
require the owner's approval.

## Flow

1. Land feature work on `main` with **Conventional Commits** (`fix:`, `feat:`, `feat!:` / `BREAKING
   CHANGE`). A v2 release ships the complete v2 tree; do not ship a partial release.
2. Before triggering the Release workflow, cut the top heading of `CHANGELOG.md` by hand to the
   version release-please will compute, formatted `## X.Y.Z (YYYY-MM-DD)`. release-please has
   `skip-changelog: true` and never edits this file; the preflight rejects `## Unreleased`.
3. Trigger the **Release** workflow manually (`workflow_dispatch`, the "Run workflow" button). It
   does everything else itself: release-please opens or refreshes the Release PR, the workflow gates
   its head (`npm run gate`) and runs the **release preflight** (`npm run release:check`: every
   versioned artifact and packed tarball agrees, every `bin` is in the tarball, the changelog's top
   heading is exactly the version going out with its date), then merges it, then release-please tags
   `vX.Y.Z` and creates the GitHub Release, and the same run publishes `server-noonien` and
   `@sequico/noonien-htclient` to npm with provenance. Ordinary pushes to `main` run CI only and
   never release.
4. Nothing else to do: the `npm` environment has no required reviewers, so the publish runs
   automatically. The standalone client package's Trusted Publisher must be bound to this workflow
   and the `npm` environment before the first release; npm only allows that after its one-time
   bootstrap publish (see `CONTRIBUTING.md`, "One-time npm setup for the standalone client
   package").
5. After the npm publish has succeeded, **deprecate only older minor and patch versions within the
   same major line** as the release just published, never an older major line: releasing `2.3.0`
   deprecates older `2.x`, while every `1.x` stays installable and undeprecated (its last patch
   remains available); releasing `3.0.0` likewise leaves `2.x` undeprecated. Use an upgrade message
   pointing at the release just published:
   `npm deprecate 'server-noonien@<version>' "Upgrade to X.Y.Z: this version is superseded by the
   current release."`. `npm deprecate` needs a logged-in npm user token with 2FA (the headless
   web-auth flow); Trusted Publishing's OIDC token only publishes and cannot deprecate. Verify in
   `https://registry.npmjs.org/server-noonien` that only the older versions of the new major line
   (when any exist) are deprecated and `X.Y.Z` is not.

## Versioning

- `release-type: node` with `bump-minor-pre-major`: `fix` → patch, `feat` → minor; a breaking change
  bumps the major now that the project is past 1.0.
- Tags are `vX.Y.Z` (`include-component-in-tag: false`).
- The Release PR bumps **every versioned artifact**: `package.json` and
  `.release-please-manifest.json` by the strategy, plus `server.json` (both version fields),
  `mcpb/manifest.json` and `packages/client/package.json` through `extra-files`. Those files join
  `package.json` in being excluded from Biome's formatter, because release-please owns their
  formatting — a hand-edit must match what its JSON updater writes (arrays expanded, two-space
  indent).
- `skip-changelog: true`: release-please does not write `CHANGELOG.md`. That file is the one
  historical artifact, kept concise by hand — grouped bullets of user-visible changes per release,
  never a per-commit dump or internal review log, pending changes under `Unreleased` between
  releases, then hand-cut to `## X.Y.Z (YYYY-MM-DD)` before the Release workflow runs.
  `README.md`/`docs/plan.md` stay snapshot-only, and in-binary help/guide/descriptions ship the
  same contract.

## Files

- `release-please-config.json` — release-please configuration (no leading dot).
- `.release-please-manifest.json` — the last released version; release-please maintains it.
- `CHANGELOG.md` — the release history, concise hand-written grouped bullets per release.
- `.github/workflows/release.yml` — release-please and npm publish.
- `scripts/release-check.mjs` — the release preflight (`npm run release:check`), including standalone
  package metadata and tarballs.
- `docs/wayforward/v3.md` — the forward-looking plan after shipped v2.
- `packages/client` — the `@sequico/noonien-htclient` package, published in lockstep with the root
  release.

## Rules

- **Never** run `npm publish` by hand, and never create a version tag or a GitHub Release manually.
  The single exception is the owner's one-time bootstrap publish of the standalone client package
  before its Trusted Publisher exists, documented in `CONTRIBUTING.md`.
- **Always deprecate the older minor/patch versions of the same major line after a successful
  publish** (the release step above); never deprecate an older major line — prior majors stay
  available and undeprecated. A release is finished only when the registry metadata shows the new
  version and the older major lines undeprecated.
- npm uses **Trusted Publishing** (OIDC via `id-token: write`); there is no `NPM_TOKEN`. A published
  version is immutable, so any change means a new version.
- The publish step is gated on the action output `release_created`, so it runs only in the run that
  actually creates a release.
- The Release PR is created with `GITHUB_TOKEN`; CI jobs skip `release-please--` branches
  unconditionally, and the Release workflow gates the PR head itself before merging it. `main` does
  not require status checks, so it is still mergeable.
- Before hand-signing anything for tests/manual checks, use documented local tooling and keep private
  keys/tokens out of the repository, logs and shared memory.

## Verification

- After a release: `gh release view vX.Y.Z`, `npm view server-noonien@X.Y.Z` and
  `npm view @sequico/noonien-htclient@X.Y.Z` (with their Provenance badges), plus the `.mcpb` asset
  on the GitHub Release.
- Deprecations: `curl -s https://registry.npmjs.org/server-noonien | jq '[.versions|to_entries[]|select(.value.deprecated)|.key]'`
  — every older version of the same major as `X.Y.Z` (when any exist) must be listed, while `X.Y.Z`
  and every older major line must not.
- To prove a tag reproduces the published artifact: the tarball built from the tag must carry the
  same sha1 as the npm tarball (npm refuses to republish an existing version, which confirms the
  match).
- Gates run once on the tree being released; do not rerun passing gates after an unrelated docs-only
  change.
