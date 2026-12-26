# Export format

## At a glance

| Command                                          | Purpose                                                                                                              |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `noonien export --out <dir> --keep <n> --verify` | Write a dated JSON snapshot (never clobbering an existing file), verify its digest, prune older snapshots beyond `n` |
| `noonien export`                                 | Print the canonical JSON snapshot to stdout                                                                          |
| `noonien export --format md --out <dir>`         | Human-readable graph and history view (not restorable, `--verify` refused)                                           |
| `noonien export --with-blobs`                    | Bundle referenced content-addressed blobs as base64                                                                  |
| `noonien verify-backup <file> --json`            | Restore into a temporary store, compare `foldDigest` and blob hashes                                                 |
| `noonien restore <file> [--dry-run]`             | Per-element merge into `<node>-restore`                                                                              |
| `noonien import <file>`                          | Import an official JSONL file or versioned snapshot into `<node>-import`                                             |

- `format` is `noonien-snapshot`, `formatVersion` is `1`. Unknown versions are
  refused; legacy unversioned snapshots are read as legacy and verify as
  `verified: false`.
- `foldDigest` hashes the normalized logical state (graph, sorted metadata with
  logical stamps and clear tombstones, and the sorted referenced blob hashes),
  excluding replay envelope identity/time/node. The hash list is always included,
  bundled or not.
- `blobHashes` always lists every referenced content-addressed blob; `--with-blobs`
  adds their base64 payloads in `blobs`. Without it, one warning names all
  referenced blobs that are not bundled; with it, one warning lists every missing
  hash.
- Each real export (not `--dry-run`) records last export, retained paths and
  last verification in `state/<node>/export.json`; `memory://health` reads the
  union over nodes, reports last verification and warns when purge markers
  coexist with retained snapshots.

```sh
noonien export --out /var/backups/noonien --keep 14 --verify --with-blobs
noonien verify-backup /var/backups/noonien/graph-2026-01-01T00-00-00-000Z.json --json
noonien restore /var/backups/noonien/graph-2026-01-01T00-00-00-000Z.json --dry-run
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
  "blobs": [],
  "foldDigest": "sha256..."
}
```

- **Format and version.** `format` is `noonien-snapshot`; `formatVersion` is `1` for this build.
  Files without these fields are read as the legacy unversioned snapshot shape; an unknown version
  is refused with a message naming the version and this build's supported range.
- **Graph and metadata.** The graph is the canonical folded graph (entities sorted by name,
  relations sorted by from/to/type, observations in order). Every visible replicated metadata side
  map is included with its logical `at`/`by`: annotations, confirmations, attachment references,
  active per-field clears (as tombstones, not absences), aliases, conflict settles and purge
  markers/redactions/acks. Values hidden by a clear are omitted, and a clear shadowed by a newer
  value of its field is omitted so logical-order replay cannot flip visibility.
- **Blobs.** `blobHashes` always lists every referenced content-addressed blob; `--with-blobs`
  bundles those blobs in `blobs` (base64 data, MIME, optional name) and restore verifies each hash
  and stores blobs before replaying attachment links. Without `--with-blobs`, one warning lists the
  referenced blobs that are not bundled; with it, one warning lists every missing hash.
- **Fold digest.** `foldDigest` is SHA-256 over the normalized logical state (canonical graph plus
  sorted metadata maps with logical fields and cleared-field tombstones, plus the sorted blob hash
  list). Replay envelope identity, node and time are excluded, so a snapshot restored on another
  node at another time has the same digest. `verify-backup` checks it and restores into a temporary
  empty store before comparing digests.
- **Markdown view.** `--format md` renders the graph and retained history (entity timeline,
  relations, metadata, purges) deterministically for humans; it is not an input to `restore` or
  `verify-backup`, and `--verify` with Markdown is refused.
- **Marker.** Each node records its last export, retained snapshot paths and last verification in
  `state/<node>/export.json` (a `--dry-run` export updates nothing); `memory://health` reads the
  scope-wide union over every node's marker, reports last verification and warns when purge markers
  coexist with retained snapshots.
