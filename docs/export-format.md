# Export format

The versioned JSON snapshot written by `noonien export`, verified by `noonien verify-backup`,
restored by `noonien restore` and accepted by `noonien import`. For the fold model see
[Concepts](concepts.md), for command usage [CLI reference](cli.md) and for backup procedures
[Operations guide](operations.md).

## At a glance

| Command                        | Options                                                                                                                | Purpose                                                                                                                                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `noonien export`               | `--out <dir>`, `--keep <n>` (default `7`, `0` keeps all), `--format json\|md`, `--verify`, `--with-blobs`, `--dry-run` | Print the canonical JSON snapshot to stdout, or write a dated snapshot (never clobbering an existing file), verify it, prune older snapshots beyond `n` |
| `noonien restore <file>`       | `--dry-run`, `--idempotency-key <key>`                                                                                 | Per-element merge into `<node>-restore`; `--dry-run` prints the plan and writes nothing                                                                 |
| `noonien import <file>`        | none                                                                                                                   | Import an official JSONL file or a legacy/versioned snapshot into `<node>-import`                                                                       |
| `noonien verify-backup <file>` | `--json`                                                                                                               | Restore into a temporary store, compare `foldDigest` and bundled blob hashes, and record the verification marker                                        |

`--idempotency-key` follows the CLI parity rules: `restore` accepts it (a same-payload retry returns
the stored result; a different payload with the same key is refused), as do `revert` and
`alias add/remove`; other commands refuse the flag. `--format md` is a human view: it is not an
input to `restore` or `verify-backup`, and `--verify` with Markdown is refused.

```sh
noonien export --out /var/backups/noonien --keep 14 --verify --with-blobs
noonien verify-backup /var/backups/noonien/graph-2026-01-01T00-00-00-000Z.json --json
noonien restore /var/backups/noonien/graph-2026-01-01T00-00-00-000Z.json --dry-run
noonien restore /var/backups/noonien/graph-2026-01-01T00-00-00-000Z.json --idempotency-key restore-2026-01-01
```

## Canonical document

`noonien export` writes a named, versioned snapshot. The canonical JSON document is:

```json
{
  "format": "noonien-snapshot",
  "formatVersion": 1,
  "exportedAt": "2026-01-01T00:00:00.000Z",
  "node": "node-a",
  "scope": "default",
  "graph": { "entities": [], "relations": [] },
  "metadata": {
    "annotations": [],
    "confirmations": [],
    "attachments": [],
    "clears": [],
    "aliases": [],
    "conflictSettles": [],
    "purgeMarkers": [],
    "purgeRedactions": [],
    "purgeAcks": []
  },
  "blobHashes": [],
  "foldDigest": "sha256..."
}
```

- **Format and version.** `format` is `noonien-snapshot`; `formatVersion` is `1` for this build.
  A file with neither `format` nor `formatVersion` is read as the legacy unversioned snapshot shape
  (`{ "entities": [...], "relations": [...] }`), with `format` `"unversioned"`, version `0` and empty
  metadata. A file carrying a different `format` is refused with `unknown snapshot format …;
  expected noonien-snapshot`, and an unknown or non-numeric `formatVersion` with `unsupported
  snapshot formatVersion <v>; this build reads 1`.
- **Export metadata.** `exportedAt`, `node` and `scope` describe the exporting node and time. They are
  replay envelope metadata: they do not contribute to `foldDigest`.
- **Graph.** The graph is the canonical folded graph (entities sorted by name, relations sorted by
  from/to/type, observations in order). An entity object is `{ "name", "entityType",
  "observations": [string, …] }`; a relation object is `{ "from", "to", "relationType" }`.
- **Metadata.** Every visible replicated metadata side map is included with its logical `at`/`by`:
  annotations, confirmations, attachment references, active per-field clears (as tombstones, not
  absences), aliases, conflict settles and purge markers/redactions/acks. Values hidden by a clear
  are omitted, and a clear shadowed by a newer value of its field is omitted so logical-order replay
  cannot flip visibility. Entry shapes:
  - `annotations`: `{ entityName, content, source?, expiresAt?, at, by }`.
  - `confirmations`: `{ entityName, content, at, by }`.
  - `attachments`: `{ entityName, content, hash, mime, name?, at, by }`.
  - `clears`: `{ entityName, content, field, at, by }`, with `field` one of `annotation`,
    `confirmation`, `attachment`.
  - `aliases`: `{ alias, target?, removed?, at, by }`; `target` is omitted for a removed alias and
    `removed` is `true` on a tombstone.
  - `conflictSettles`: `{ target, present, value, at, by }`, where `target` is an observation target
    `{ entityName, content }` or a relation target `{ from, to, relationType }`, `present` is a
    boolean and `value` is a string.
  - `purgeMarkers`: `{ markerId, targets: { opIds: [string, …], digests: [{ kind, salt, sha256 }, …] },
    createdAt, at, by }`; `kind` is one of the five digest kinds `entityName`, `observation`,
    `content`, `key`, `relationKey`.
  - `purgeRedactions`: `{ markerId, targetOpId, kind, opaqueRef, preserve?, on?, at, by }`.
  - `purgeAcks`: `{ markerId, ackingNode, shards, blobs?, at, by }`; `shards` maps shard node to its
    acknowledged sequence and `blobs?` is a list of blob hashes.
- **Blobs.** `blobHashes` always lists every referenced content-addressed blob, bundled or not.
  `--with-blobs` adds `blobs`, an array of `{ "hash", "mime", "name"?, "data" }` entries where `data`
  is base64. The `blobs` key is **omitted** when `--with-blobs` is not used, even when `blobHashes`
  is non-empty. When `blobs` is present, `verify-backup` checks every entry's hash and requires
  every hash in `blobHashes` to be bundled; an empty `blobs` array with a non-empty `blobHashes`
  therefore fails verification. Without `--with-blobs`, one warning names all referenced blobs that
  are not bundled; with it, each missing hash warns separately.
- **Fold digest.** `foldDigest` is SHA-256 over the normalized logical state (canonical graph plus
  sorted metadata maps with logical fields and cleared-field tombstones, plus the sorted blob hash
  list). Replay envelope identity, node, scope and time are excluded, so a snapshot restored on
  another node, scope or time has the same digest. `verify-backup` checks it and restores into a
  temporary empty store before comparing digests.

## Restore, import and verification

- **Legacy shapes.** `restore`, `import` and `verify-backup` accept legacy unversioned snapshot shapes
  as well as the versioned `noonien-snapshot` shape. A legacy snapshot has no `foldDigest`, so it
  cannot be verified as content-addressed.
- **Restore and import check bundled blob hashes, not `foldDigest`.** Both verify each bundled blob's
  SHA-256 against its `hash` and store the blobs before replaying attachment links (`restore
  --dry-run` stores nothing). Neither compares `foldDigest`, so run `verify-backup` first when
  authenticity matters. `verify-backup` is the command that checks `foldDigest` by restoring the
  snapshot into a temporary empty store and comparing digests.
- **Blobs without `--with-blobs`.** Attachment links are still restored, but the referenced blobs are
  absent from the snapshot; after restore `memory://health` reports them in `missingBlobs` until the
  blobs come from a peer or another source, and a later export lists the same hashes again.
- **Blob size cost.** `--with-blobs` stores blob bytes as base64 inside JSON, duplicating the blob
  content outside the blob store and inflating the snapshot size to roughly 4/3 of the blob bytes
  plus JSON overhead.
- **Unverified edge in `verify-backup`.** On a legacy snapshot or a versioned snapshot without
  `foldDigest`, verification returns `ok: true, verified: false` with reason `snapshot has no
  foldDigest (legacy unverified)` and short-circuits before checking bundled blobs (its digest check
  runs before the blob check). Exit status is still `0`; `--json` shows `verified: false`. A
  versioned snapshot whose `foldDigest` does not match its content fails with `ok: false, verified:
  false`. Unknown versions are refused with the message above before verification.
- **Markdown view.** `--format md` renders a deterministic human view: header (format, version,
  exported time, fold digest), `Entities` (each entity's type, observations, annotations,
  confirmations, attachments and per-entity history), `Relations`, `Aliases` (when present),
  `Purges` (when purge metadata is present) and `History` (with a note when compacted generations
  are present). Clears and conflict settles are not rendered as metadata sections — those side-map
  entries are JSON-only; operations that carry them still appear as history lines when retained.
  Markdown is not an input to `restore` or `verify-backup`, and `--verify` with Markdown is refused.
- **Marker.** Each node records its last export, retained snapshot paths and last verification in
  `state/<node>/export.json` (a `--dry-run` export updates nothing). `export --verify` records a
  verification result too, and `verify-backup` updates the marker with `ok`, `unverified` or
  `failed` for every JSON snapshot, including a failed or unverified check (Markdown is not
  recorded). `memory://health` reads the scope-wide union over every node's marker, reports last
  verification, warns when the newest verification failed or was unverified, and warns when purge
  markers coexist with retained snapshots.

See [Operations guide](operations.md#backup-export-restore-and-verify) for the backup and verification
procedure and [CLI reference](cli.md) for every option.
