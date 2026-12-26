# MCP tools and resources reference

Complete reference for the MCP surface of `server-noonien` 2.x: the nine
drop-in tools, the three grouped extension tools with every action, the
resources, protocol features and the Streamable HTTP surface. Examples show
request arguments and the shape of the structured result.

## At a glance

| Family                                          | Tools                                                                                                                                                                                                                 |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Official drop-in (exact names, inputs, outputs) | `create_entities`, `create_relations`, `add_observations`, `delete_entities`, `delete_observations`, `delete_relations`, `read_graph`, `search_nodes`, `open_nodes`                                                   |
| Grouped read actions (`noonien_find`)           | `find_nodes`, `expand_nodes`, `read_conflicts`, `read_history`, `read_changes`                                                                                                                                        |
| Grouped write actions (`noonien_edit`)          | `update_entities`, `update_observations`, `update_relations`, `set_observations`, `merge_entities`, `attach_blob`                                                                                                     |
| Grouped conflict action (`noonien_decide`)      | `resolve_conflict`                                                                                                                                                                                                    |
| Deprecated aliases (callable, never listed)     | `find_nodes`, `expand_nodes`, `read_conflicts`, `read_history`, `read_changes`, `update_entities`, `update_observations`, `update_relations`, `set_observations`, `merge_entities`, `resolve_conflict`, `attach_blob` |
| In-band documentation                           | `memory://guide`, `memory://diff`, `memory://health`, `memory://quota`                                                                                                                                                |
| Transports                                      | stdio (default), Streamable HTTP (`/mcp`), both protocol eras (`initialize`, 2026-07-28 `server/discover`)                                                                                                            |

Shared rules in one paragraph:

- Entities are keyed by unique `name`. Relations are sets keyed by
  `(from, to, relationType)` and require both endpoints to exist. Observations
  are strings; `key: value` is the convention for facts kept current.
- Every mutation is an append-only operation on this node's shard; the graph is
  a conflict-free LWW fold replicated across machines. Deletes are durable
  tombstones; edits (rename, replace, merge, set) are a tombstone plus an add.
- **Transactions and idempotency**: a v2 write producing two or more operations
  is one closed transaction on the author shard (additive `tx` tags; v2 peers
  apply it all-or-nothing; a partial tail is unapplied and reported by
  `doctor`/`status`; v1 operations stay untagged and degrade to ordinary CRDT
  operations). A single-operation write stays plain. Extension write actions
  accept optional `dryRun` (preview, write nothing), `idempotencyKey`
  (actor/scope scoped: same-payload retry returns the stored result, different
  payload is refused with `refused: "idempotency"`, concurrent cross-node
  duplicates flag the loser in `read_conflicts`/`doctor` for revert) and `batch`
  (ordered `{ action, ...fields }` write entries of that tool, validated against
  each action schema and committed as one transaction; a refused entry aborts the
  batch and writes nothing). `dryRun` also skips blob writes and resource
  notifications. HTTP extension write calls (`noonien_edit`/`noonien_decide` and
  their deprecated aliases) also read `Idempotency-Key` or `X-Idempotency-Key`
  and `X-Dry-Run` headers; the nine official tools ignore those headers and keep
  their exact schemas.
- JSON-result tools return JSON text in `content` and the same value as
  `structuredContent` (grouped tools add `action` to `structuredContent`). The
  official delete tools return their message string in `content` (with
  `structuredContent: { success: true, message }`), and skipped entities or
  relations add the official notice as a second text block. Errors set
  `isError: true`. Limit, stale-precondition and idempotency refusals return
  structured refusals (`refused: "limit" | "precondition" | "idempotency"`) and
  write nothing.
- Reads accept `limit`/`offset` where listed, and `result` carries relations
  touching the returned entities (including relations to entities outside the
  result set). `read_graph` additionally takes `entityTypes`; the three official
  reads (`read_graph`, `search_nodes`, `open_nodes`) take `observationLimit`.
- The nine official tools are drop-in exact; extensions never change them. A
  client written for `@modelcontextprotocol/server-memory` keeps working.

## Tools: official nine

### `create_entities`

Creates entities. A name that already exists, or repeats an earlier entity in the
same call, is skipped and left unchanged; its observations are not added and the
skipped names are returned with the official notice. Repeated observations inside
one entity are deduplicated (upstream 2.2.4). Observations are otherwise stored as
given.

**Input**

| Field      | Type                                                    | Required | Meaning            |
| ---------- | ------------------------------------------------------- | -------- | ------------------ |
| `entities` | array of `{ name, entityType, observations: string[] }` | yes      | Entities to create |

**Result:** `{ entities: created[], skipped?: string[] }`

```json
{
  "name": "create_entities",
  "arguments": {
    "entities": [
      { "name": "Ada", "entityType": "person", "observations": ["mathematician"] },
      { "name": "London", "entityType": "city", "observations": [] }
    ]
  }
}
```

```json
{
  "entities": [
    { "name": "Ada", "entityType": "person", "observations": ["mathematician"] },
    { "name": "London", "entityType": "city", "observations": [] }
  ]
}
```

### `create_relations`

Creates relations in active voice (`from`, `to`, `relationType`). One missing
endpoint fails the whole call with `Entity with name ... not found`. Relations
already present, or repeated in the same call, are skipped and listed in
`skipped` with a notice.

**Result:** `{ relations: added[], skipped?: relations[] }`

```json
{
  "name": "create_relations",
  "arguments": {
    "relations": [{ "from": "Ada", "to": "London", "relationType": "lives in" }]
  }
}
```

### `add_observations`

Adds observation contents to existing entities. Every named entity must exist
(missing fails the whole call). A content already present is skipped; a content
repeated inside one request is added once.

**Input:** `{ observations: [{ entityName, contents: string[] }] }`

**Result:** `{ results: [{ entityName, addedObservations: string[] }] }`

```json
{
  "name": "add_observations",
  "arguments": {
    "observations": [{ "entityName": "Ada", "contents": ["role: analyst", "lives in London"] }]
  }
}
```

### `delete_entities`

Deletes entities, their observations and their incident relations (durable
tombstones). Unknown names are ignored rather than failing; the message names the
ones not found, and a fully successful call reports success.

**Input:** `{ entityNames: string[] }`  
**Result:** `{ success: true, message }`

```json
{ "name": "delete_entities", "arguments": { "entityNames": ["Ada", "Ghost"] } }
```

```json
{ "success": true, "message": "Deleted 1 of 2 entities. Not found: Ghost" }
```

### `delete_observations`

Deletes observation content from entities. Deletion is content-level: every
occurrence of a listed content goes. A batch is not all-or-nothing; missing
entities are named in the message. Prefer `noonien_edit` action
`update_observations` to replace a content in place.

**Input:** `{ deletions: [{ entityName, observations: string[] }] }`  
**Result:** `{ success: true, message }`

```json
{
  "name": "delete_observations",
  "arguments": { "deletions": [{ "entityName": "Ada", "observations": ["role: analyst"] }] }
}
```

### `delete_relations`

Deletes relations matched by their exact `(from, to, relationType)` triple;
unmatched entries are ignored and counted. To delete an entity and its edges
use `delete_entities`.

**Input:** `{ relations: [{ from, to, relationType }] }`  
**Result:** `{ success: true, message }`

### `read_graph`

Reads the whole graph or a page. Entities are returned in name order; relations
are those touching the returned entities.

**Input (all optional)**

| Field              | Meaning                                                                                    |
| ------------------ | ------------------------------------------------------------------------------------------ |
| `entityTypes`      | array of exact entity types to include; relations touching them are kept                   |
| `limit`, `offset`  | page of entities in name order                                                             |
| `observationLimit` | first N observations per entity plus `observationCount`; `0` gives names, types and counts |

```json
{
  "name": "read_graph",
  "arguments": { "entityTypes": ["person"], "limit": 50, "observationLimit": 5 }
}
```

### `search_nodes`

Literal case-insensitive substring search over entity names, types and
observation contents; matches are returned in name order with their incident
relations. `entityType` narrows to one exact type; `observationLimit`,
`limit` and `offset` apply as above. For ranked natural-language search use
`noonien_find` action `find_nodes`.

```json
{
  "name": "search_nodes",
  "arguments": { "query": "foreign trade", "entityType": "note", "limit": 20 }
}
```

### `open_nodes`

Opens entities by exact name. Unknown names are omitted; every relation
touching the returned entities is included, including to entities outside the
result. `observationLimit` applies.

```json
{ "name": "open_nodes", "arguments": { "names": ["Ada", "London"] } }
```

## Tools: grouped extensions

The extension surface is grouped into three multi-action tools. `action` is
required; every other field is the action's own input; the result echoes
`action` in `structuredContent` together with the action's result shape. The
surviving 1.x flat names and the pre-grouping 2.0 `attach_blob` name remain
callable as deprecated, unlisted aliases that return the legacy result shape
(without the echoed action); see [Migration](migration.md) for removed 1.x
additions such as `find_duplicates`.

### `noonien_find` — read actions

Read-only. The tool accepts `limit`/`offset` across its paged actions and
**rejects write requests**.

#### `find_nodes`

BM25-ranked search with language-neutral Unicode tokenization, accent stripping
and CJK unigram+bigram segmentation; when BM25 finds no eligible entity, a bounded
language-neutral trigram fallback runs. Structured filters, optional graph
proximity, alias resolution and historical/as-of views. With query text, only
observations that matched are returned.

**Inputs**

| Field                       | Type / default         | Meaning                                                                     |
| --------------------------- | ---------------------- | --------------------------------------------------------------------------- |
| `query`                     | string                 | Words to match; omit when filters alone select entities                     |
| `entityType`                | string                 | Exact entity type filter                                                    |
| `key`                       | string                 | Entities holding an observation of this key (exact key or `key: value`)     |
| `value`                     | string                 | With `key`, its current value; without `key`, exact observation content     |
| `relatedTo`, `relationType` | strings                | Entities related to `relatedTo` (optionally one relation type)              |
| `updatedSince`              | ISO-8601               | Entities touched by any operation (metadata included) at/after the instant  |
| `sort`                      | `relevance` (default)  | Order by relevance or by newest touching operation first                    |
| `depth`                     | 0..5, default 0        | Include graph neighbours up to this many hops with decaying proximity boost |
| `includeExpired`            | boolean, default true  | Whether expired TTL facts are shown                                         |
| `resolveAliases`            | boolean, default false | Resolve canonical aliases in query and filters                              |
| `asOf`                      | ISO-8601               | Search the graph as it stood at the cut                                     |
| `includeDeleted`            | boolean                | Also match deleted/replaced history retained in the log                     |
| `observationLimit`          | number                 | Return at most N matched observations per entity and add observationCount   |
| `snippets`                  | boolean                | Add a snippets map (content -> excerpt around the first query match)        |
| `limit`, `offset`           | numbers                | Page of ranked results                                                      |

**Result:** `{ entities: [{ name, entityType, observations, observationCount?, snippets?,
version, updatedAt, changedBy, state?, node?, ts?, actor? }],
relations, count, scores: { [name]: { bm25|fuzzy, proximity? } },
scoring: { bm25, fuzzy?, proximity }, truncated?, historicalLimit? }`
where `count` is the total before paging, `observationCount` is the number of matching
observations before `observationLimit`, and `updatedAt`/`changedBy` report the newest
touching operation's timestamp and node. With historical/`includeDeleted` searches,
`state` is `current`, `historical` for deleted observations or `deleted` for deleted entities.

```json
{
  "name": "noonien_find",
  "arguments": {
    "action": "find_nodes",
    "query": "port redis",
    "entityType": "service",
    "depth": 1,
    "includeExpired": false,
    "limit": 10
  }
}
```

```json
{
  "action": "find_nodes",
  "entities": [
    {
      "name": "redis-prod",
      "entityType": "service",
      "observations": ["port: 6379"],
      "version": "...",
      "updatedAt": "2026-01-01T00:00:00.000Z",
      "changedBy": "node1"
    }
  ],
  "relations": [],
  "count": 1,
  "scores": { "redis-prod": { "bm25": 3.12, "proximity": 0.6 } },
  "scoring": { "bm25": true, "proximity": true }
}
```

#### `expand_nodes`

Undirected breadth-first walk from the named entities (cycles stopped, unknown
names skipped, relation direction ignored).

| Field            | Default   | Meaning                                                                       |
| ---------------- | --------- | ----------------------------------------------------------------------------- |
| `names`          | required  | Starting entity names                                                         |
| `depth`          | 1 (max 5) | Hops to walk                                                                  |
| `limit`          | 200       | Maximum entities returned; farthest frontier is dropped and `truncated: true` |
| `resolveAliases` | off       | Resolve retired names through canonical aliases                               |
| `relationTypes`  | all       | Only traverse and return relations of these types                             |

**Result:** `{ entities (with version), relations, truncated }`

```json
{ "name": "noonien_find", "arguments": { "action": "expand_nodes", "names": ["Ada"], "depth": 2 } }
```

#### `read_conflicts`

No inputs. Lists elements more than one author has written, each author's latest
value and timestamp, and the operation count. Authors are shards; an import
writes `<node>-import`, so an import and a later local deletion appear as two
authors. An element settled by a newer `resolve_conflict` `conflict.settle` is
excluded.

**Result:** `{ conflicts: [{ element, authors: [{ node, ts, value }], operations }],
idempotencyConflicts?: [{ key, actor, scope, canonical: { node, txId, requestHash, opId },
losing: [{ node, txId, requestHash, opIds }] }] }`. The optional `idempotencyConflicts`
lists concurrent same-key writes from different nodes, with the canonical record that won
and the losing records to inspect or revert.

#### `read_history`

Operations that touched the named entities, newest first. At least `entityNames`,
`content` or `key` is required.

| Field         | Default      | Meaning                                                                    |
| ------------- | ------------ | -------------------------------------------------------------------------- |
| `entityNames` | optional     | Entities to trace; a relation counts under both of its endpoints           |
| `content`     | —            | Only operations on observations with exactly this content                  |
| `key`         | —            | Only operations on observations whose key token (text before `: `) is this |
| `since`       | —            | Only operations at/after this ISO-8601 moment (HLC-physical)               |
| `until`       | —            | Only operations at/before this ISO-8601 moment (HLC-physical)              |
| `limit`       | 50 (max 500) | Page size                                                                  |
| `offset`      | 0            | Skip this many operations                                                  |
| `session`     | —            | Only operations authored in this operation session                         |

**Result:** `{ entries: [{ entityName, ts, node, kind, detail, actor?, session? }] }`.
`actor` is `{ kind: "http"|"stdio"|"cli", subject?, client?, transport?,
advisory? }` when stamped; aliases appear under both names; `shard.compact` is
omitted.

#### `read_changes`

What moved in a window: entities touched (as they are now) and deleted names.

| Field             | Meaning                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `since`           | ISO-8601 moment to read after; omit for the last five minutes, or pass the previous `until` with a fresh explicit `until`                                                                                                |
| `until`           | Optional upper edge; with both `since` and `until` the window is the HLC-physical half-open `(since, until]` with no overlap and normalized cursors; with `until` alone, `since` defaults to five minutes before `until` |
| `limit`, `offset` | Page the entities                                                                                                                                                                                                        |

Without `until`, the window ends at this node's clock and reaches five minutes
further back than `since` to absorb clock skew. With `until` alone, `since`
defaults to five minutes before `until`; pass the previous `until` as `since`
together with an explicit fresh `until` for an exact non-overlapping delta.
Reading the same window twice is harmless.

**Result:** `{ entities, relations, since, until, deleted: string[] }`

### `noonien_edit` — write actions

A write tool: absent from and refused by a read-only profile; `destructiveHint`
is true because edits tombstone what they replace. `update_entities`,
`update_observations`, `update_relations`, `set_observations` and `merge_entities`
accept optional per-target version preconditions (see
[Preconditions and refusals](#preconditions-and-refusals)); `attach_blob` takes
none. Each entry in a batch applies in order. `action` is required and echoed.

#### `update_entities`

Renames and/or changes the entity type, keeping observations, relations and
metadata. A rename records a canonical alias from the old name to the new one; a
rename onto an existing name is refused rather than merging. Unknown names are
reported in `reason`; the batch keeps its other entries.

| Field                   | Meaning                                           |
| ----------------------- | ------------------------------------------------- |
| `entities[].name`       | Current name (required)                           |
| `entities[].newName`    | New name; omit to keep                            |
| `entities[].entityType` | New type; omit to keep                            |
| `entities[].version`    | Precondition: entity version from a previous read |

**Result:** `{ results: [{ name, renamedTo?, entityType?, updated, reason? }] }`

```json
{
  "name": "noonien_edit",
  "arguments": {
    "action": "update_entities",
    "entities": [{ "name": "Ada", "newName": "Ada Lovelace", "entityType": "mathematician" }]
  }
}
```

#### `update_observations`

Replaces observation content in place. Content-level: every occurrence of
`oldContent` goes and `newContent` is added once; replacing with content the
entity already holds only removes the old. Unknown entity/content returns
`updated: false` with a reason.

| Field                  | Meaning                           |
| ---------------------- | --------------------------------- |
| `updates[].entityName` | Entity holding the observation    |
| `updates[].oldContent` | Content to replace                |
| `updates[].newContent` | Replacement content               |
| `updates[].version`    | Precondition: observation version |

**Result:** `{ results: [{ entityName, oldContent, newContent, updated, reason? }] }`

```json
{
  "name": "noonien_edit",
  "arguments": {
    "action": "update_observations",
    "updates": [{ "entityName": "Ada", "oldContent": "math", "newContent": "mathematics" }]
  }
}
```

#### `update_relations`

Changes the type of existing relations and/or repoints endpoints. Matched by
current `(from, to, relationType)`; target endpoints must exist. Missing
relation or endpoint is reported with `updated: false`, not thrown.

| Field                                                  | Meaning                          |
| ------------------------------------------------------ | -------------------------------- |
| `relations[].from`, `.to`, `.relationType`             | Current triple                   |
| `relations[].newFrom?`, `.newTo?`, `.newRelationType?` | Replacement values; omit to keep |
| `relations[].version`                                  | Precondition: relation version   |

**Result:** `{ results: [{ from, to, relationType, updated, reason? }] }`

#### `set_observations`

Keeps one `key: value` fact current: writes `key: value` replacing every
observation owned by `key` (exactly `key` or starting `key: `), so a drifted
twin cannot survive. `key` may not contain `: `. A missing entity fails as
`add_observations` does.

| Field                  | Meaning                                                           |
| ---------------------- | ----------------------------------------------------------------- |
| `entries[].entityName` | Entity holding the fact                                           |
| `entries[].key`        | Fact key                                                          |
| `entries[].value`      | Current value                                                     |
| `entries[].source?`    | Declared origin (URL or name)                                     |
| `entries[].expiresAt?` | TTL instant; expired facts are flagged, not hidden by default     |
| `entries[].confirm?`   | Confirm an unchanged value and record freshness without rewriting |
| `entries[].version?`   | Precondition: newest version of the key                           |

**Result:** `{ results: [{ entityName, key, content, action: "added"|"replaced"|"unchanged",
confirmed?, metadataUpdated? }] }`. An unchanged value with `confirm`
reports `confirmed: true`; unchanged with metadata reports
`metadataUpdated: true`; unchanged with neither writes nothing.

```json
{
  "name": "noonien_edit",
  "arguments": {
    "action": "set_observations",
    "entries": [
      {
        "entityName": "Ada",
        "key": "role",
        "value": "lead",
        "source": "team notes",
        "expiresAt": "2026-12-31T00:00:00.000Z",
        "confirm": true
      }
    ]
  }
}
```

#### `merge_entities`

Merges one entity into another: union of observations (deduplicated), relations
repointed to the target, metadata copied, target keeps its name, source deleted
and recorded as a canonical alias. `dryRun: true` reports the same counts and
writes nothing. Each entry accepts `fromVersion`/`intoVersion` preconditions.

**Input:** `{ merges: [{ from, into, fromVersion?, intoVersion? }], dryRun? }`  
**Result:** `{ results: [{ from, into, merged, reason?, observationsJoined?,
relationsRepointed?, removedName?, applied? }] }`

```json
{
  "name": "noonien_edit",
  "arguments": {
    "action": "merge_entities",
    "merges": [{ "from": "Ada", "into": "Ada Lovelace" }],
    "dryRun": true
  }
}
```

#### `attach_blob`

Attaches a content-addressed binary blob (screenshot, PDF, audio) to an existing
observation without touching its text. Supply base64 `data` plus `mime`, or the
`hash` of an existing blob; optional `name` is a display name. Bytes are
deduplicated by SHA-256 and replicated by the daemon; size and MIME limits from
`blobs.*` apply. `dryRun: true` validates the request, computes the metadata and
writes neither the blob nor the attachment.

**Result:** `{ hash, mime, size, name? }`

```json
{
  "name": "noonien_edit",
  "arguments": {
    "action": "attach_blob",
    "entityName": "Ada",
    "content": "role: lead",
    "data": "iVBORw0KGgo=",
    "mime": "image/png",
    "name": "badge.png"
  }
}
```

### `noonien_decide` — conflict action

A write tool (absent from and refused by a read-only profile); the result echoes
`action`.

#### `resolve_conflict`

Settles a contested observation or relation after `noonien_find` action `read_conflicts`: `keep: true`
makes it stand, `keep: false` makes it go, with a fresh stamp ordering after
everything this node has seen (clamped to the clock-skew bound). Re-creating an
existing element is skipped and deleting an already tombstoned one changes
nothing, so use this action instead. A non-contested element already standing as
asked writes nothing and reports `changed: false`; a contested element already
standing as asked still writes the `conflict.settle` marker and reports
`changed: true`. Each entry names exactly one observation
(`entityName` + `content`) or one relation (`from` + `to` + `relationType`), and
accepts an optional `version` precondition. An observation requires the entity
to exist; a kept relation requires both endpoints.

**Result:** `{ results: [{ element, keep, changed }] }`

```json
{
  "name": "noonien_decide",
  "arguments": {
    "action": "resolve_conflict",
    "elements": [{ "entityName": "Ada", "content": "role: analyst", "keep": true }]
  }
}
```

## Preconditions and refusals

Extension writes accept optimistic-concurrency preconditions:

| Action                | Precondition field           | Compared with             |
| --------------------- | ---------------------------- | ------------------------- |
| `update_entities`     | `version`                    | entity version            |
| `update_observations` | `version`                    | observation version       |
| `update_relations`    | `version`                    | relation version          |
| `merge_entities`      | `fromVersion`, `intoVersion` | both entities' versions   |
| `set_observations`    | `version`                    | newest version of `key`   |
| `resolve_conflict`    | `version`                    | contested element version |

Read a version from `memory://knowledge-graph?meta=1` (`versions.entities`,
`versions.observations`, `versions.relations`), `find_nodes` entities
(`version`), or `expand_nodes` entities. A stale write returns `isError: true`
with `structuredContent: { refused: "precondition", expected, actual, current? }`
and changes nothing. `current` is present for entity, observation and key targets
and omitted for relation targets; `attach_blob` takes no version precondition.

Limit refusals return `isError: true` with `structuredContent: { refused: "limit",
limit, message }` where `limit` is `elements`, `payload`, `hygiene`, `batch`,
`observation`, `entities`, `observations`, `response`, `rate` or `concurrent`.

## Resources

All resources are read-only and answer JSON (or markdown for the guide) through
one query-aware dispatcher. Unknown, duplicate or malformed query parameters are
refused by name; resource listing, reads and subscriptions require `memory:read`
under HTTP auth.

| Resource                          | Query parameters                                                                  | Returns                                                                                                                                                                                                                                                                                 |
| --------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `memory://guide`                  | none                                                                              | Self-contained markdown field guide with tools, actions, workflows, limits and examples                                                                                                                                                                                                 |
| `memory://knowledge-graph`        | `asOf=<ISO>`, `meta=1`, `attachments=1`                                           | Folded graph; with `asOf` the graph at that cut; with `meta=1` or `attachments=1`, per-observation metadata (and with `meta=1`, graph versions and top-level actors)                                                                                                                    |
| `memory://changes`                | `since`, `until`, `entity`, `entityType`, `relation`, `node`, `limit`, `offset`   | Same body as `read_changes`; bare URI is the last five minutes                                                                                                                                                                                                                          |
| `memory://diff`                   | `from` (required ISO-8601 cut), `to` (ISO-8601 cut, default now)                  | Entities added, removed or changed and relations added or removed between the two cuts                                                                                                                                                                                                  |
| `memory://health`                 | `days=<n>` (review/unconfirmed window, default 30; stale window fixed at 90 days) | Health counts (stale, conflicts, expired, unconfirmed, pending purges, purged facts, missing blobs, hygiene), mesh state, cost signals (`shardsHeld`, `shardCeiling`, `nearShardCeiling`, `operationCount`, `foldTimeMs`, checkpoint age/bytes/matches), last verification and warnings |
| `memory://entity/{name}/versions` | `limit`, `offset`                                                                 | Entity content at each cut where it changed; resolves aliases and includes the alias chain                                                                                                                                                                                              |
| `memory://alias/{name}`           | none                                                                              | Canonical target and redirect chain of a retired name                                                                                                                                                                                                                                   |
| `memory://quota`                  | none                                                                              | Scope usage, limits, remaining capacity, over-quota entries and warnings                                                                                                                                                                                                                |
| `memory://blobs/{hash}`           | none                                                                              | Content-addressed binary body (base64 in resource contents, original MIME type)                                                                                                                                                                                                         |

`limit` and `offset` on `memory://entity/{name}/versions` page the `versions` array while keeping
the alias metadata. Examples:

```text
memory://knowledge-graph?asOf=2026-01-01T00:00:00.000Z&meta=1
memory://changes?since=2026-01-01T00:00:00.000Z&entity=Ada&entityType=person
memory://health?days=60
memory://diff?from=2026-01-01T00:00:00.000Z
```

Subscriptions:

- On the legacy protocol era, subscribe with `resources/subscribe` and receive
  `notifications/resources/updated` only for the exact URI subscribed.
- On the modern 2026-07-28 era, open a `subscriptions/listen` stream with a
  filter list; the SDK sends `resources/updated` on that stream.
- Subscribe to `memory://knowledge-graph` for graph changes, or to a concrete
  `memory://changes` URI with filters (`entity`, `entityType`, `relation`, `node`,
  `since`, `until`). Filters are validated at subscribe and read; a refused
  stream never becomes active.
- Metadata-only changes notify the changes resources but not the
  knowledge-graph resource. A mutation that writes nothing is silent.

## MCP-native features

- **Progress**: calls carrying a progress token receive ordered
  `notifications/progress` events (`read_graph`, `search_nodes`, `read_changes`
  and `find_nodes`).
- **Logging**: runtime notices are emitted through the era-appropriate logging
  channel (`notifications/message`, with legacy `logging/setLevel` filtering and
  modern per-request log levels).
- **Server instructions**: the `initialize` result carries a compact description
  of the nine tools, the grouped extension actions, search/provenance features
  and resources, pointing to `memory://guide` for the full guide.

## Streamable HTTP surface

`server-noonien --transport streamable-http` serves MCP at `/mcp` and the
operational routes below on `http.host:http.port` (default `127.0.0.1:3001`).
Foreign browser origins are refused with `403`; no CORS
headers are sent. See [Authentication and tool profiles](authentication.md) for
auth modes, scopes, TLS and profiles.

| Route           | Method            | Scope / notes                                                                                                                                           |
| --------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/mcp`          | POST, GET, DELETE | MCP over both protocol eras (legacy sessions and modern handler); authenticated unless `auth=off` on loopback                                           |
| `/metrics`      | GET               | Prometheus text format; requires `memory:read` when auth is on; memory/scope gauges, tool call, per-request server and graph/log series                 |
| `/admin/reload` | POST              | Re-read the configuration file and reapply the reloadable subset (profile, limits/hygiene, auth/origin policy, runtime policy); requires `memory:admin` |

Streamable HTTP JSON responses are compressed with Brotli or gzip above 1 KiB
when the client accepts it; SSE streams are compressed through the streaming
transform whenever the client accepts it. Graceful shutdown drains in-flight
requests; per-peer limits and byte budgets apply to the daemon, while
per-subject rate/concurrency limits, payload/batch/observation/response limits
and request timeouts apply to MCP calls.

## Limits and defaults

| Limit                        | Default            | Configuration                |
| ---------------------------- | ------------------ | ---------------------------- |
| Tool-call payload            | 4 MiB (4194304)    | `limits.payloadBytes`        |
| Batch entries                | 10000              | `limits.batch`               |
| Observation length           | 1,000,000 chars    | `limits.observation`         |
| Soft entity cap              | 1,000,000          | `limits.entities`            |
| Soft observation cap         | 10,000,000         | `limits.observations`        |
| Unpaged response             | 16 MiB (16777216)  | `limits.responseBytes`       |
| Combined input elements      | 100,000            | `limits.toolInputElements`   |
| Calls per second per subject | 1000               | `limits.callsPerSecond`      |
| Concurrent calls per subject | 64                 | `limits.concurrent`          |
| Request timeout              | 120000 ms          | `limits.requestTimeoutMs`    |
| Blob size                    | 10 MiB (10485760)  | `blobs.maxBytes`             |
| Blob MIME allow-list         | all unless set     | `blobs.mime`                 |
| Blob GC grace                | 24 h (86400000 ms) | `blobs.graceMs`              |

Cancellation aborts a write batch before commit and writes nothing. The response
cap applies to read calls; a write response is never refused after its commit.
`hygiene: "strict"` refuses control, NUL, bidi and invisible format characters
with a named error; the default `permissive` mode stores them byte-for-byte and
reports them in `memory://health` and `doctor`.
