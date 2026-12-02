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
- `CHANGELOG.md` is the one historical artifact and is kept **by hand**: one line per release, with the
  pending change under `Unreleased`. Every user-visible change updates it.

## Getting started

```sh
npm install
npm run gate       # audit + check + typecheck + test + build
```

`npm run gate` must pass with **zero errors, zero warnings and zero residual issues** on the tree
that is pushed. It is not run after every change: work is committed in finished units and judged by
a review as it goes, while the gate runs once before a push (and before a release) — see
[`AGENTS.md`](AGENTS.md), which is authoritative. The five commands are `npm run audit`
(`npm audit --audit-level=high`), `npm run check` (Biome), `npm run typecheck` (tsc), `npm run test`
(Vitest) and `npm run build` (tsc → `dist/`). The same audit and the same commands run in CI, so a
dependency advisory fails there even if it was not run by hand.

## Making a change

1. Keep the drop-in contract: the same nine tools as `@modelcontextprotocol/server-memory`, with the
   same names, inputs and outputs. Extensions are allowed alongside them as long as the nine stay
   exact; the `update_*`, `merge_entities`, `read_conflicts`, `resolve_conflict`, `read_changes`,
   `find_nodes`, `expand_nodes`, `find_duplicates`, `read_history` and `set_observations` tools are
   the current ones.
2. Model behaviour as CRDT operations — additive or tombstone, never an in-place mutation — and add
   or extend the property tests when a change touches merge, serialization or ordering.
3. Add unit tests for the logic, keep the tree clean (no leftover files), and do not commit
   `.skip`/`.only`.
4. Update `README.md`/`docs/plan.md` when user-visible behaviour changes.

## Commits and pull requests

Small, conventional commits (`feat:`, `fix:`, `docs:`, `test:`, `ci:`, `chore:`). Open a pull
request against `main`; CI runs the whole gate on Node 22, 24 and 26 on `main` (Node 24 on a pull
request), verifies the packed tarball ships the entry points, checks that every documentation link
resolves and that the README documents every registered tool, and lints and security-checks the
workflows. Keep a pull request focused, and describe what changed and why.
