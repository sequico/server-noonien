# MCP tools and resources reference

Complete reference for the MCP surface of `server-noonien` 2.1: the nine
drop-in tools, the extension tools with every action, the resources, protocol
features and the Streamable HTTP surface. Examples show request arguments and
the shape of the structured result.

## At a glance

| Family                                          | Tools                                                                                                                                                                                                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Official drop-in (exact names, inputs, outputs) | `create_entities`, `create_relations`, `add_observations`, `delete_entities`, `delete_observations`, `delete_relations`, `read_graph`, `search_nodes`, `open_nodes`                                                                                                                  |
| Grouped read actions (`find_memory`)            | `find_nodes`, `expand_nodes`, `read_conflicts`, `read_history`, `read_changes`                                                                                                                                                                                                       |
| Grouped write actions (`edit_memory`)           | `update_entities`, `update_relations`, `set_observations`, `merge_entities`, `attach_blob`, `delete_blob`                                                                                                                                                                            |
| Standalone extension tools                      | `decide_memory` (write), `import_graph` (write), `export_graph` (read), `validate_memory` (read)                                                                                                                                                                                     |
| Deprecated aliases (callable, never listed)     | grouped `noonien_find`, `noonien_edit`, `noonien_decide`; flat `find_nodes`, `expand_nodes`, `read_conflicts`, `read_history`, `read_changes`, `update_entities`, `update_observations`, `update_relations`, `set_observations`, `merge_entities`, `resolve_conflict`, `attach_blob` |
| MCP resources (see [Resources](#resources))     | `memory://guide`, `memory://knowledge-graph`, `memory://changes`, `memory://diff`, `memory://health`, `memory://entity/{name}/versions`, `memory://alias/{name}`, `memory://quota`, `memory://blobs/{hash}`                                                                          |
| Transports                                      | stdio (default), Streamable HTTP (`/mcp`), both protocol eras (`initialize`, 2026-07-28 `server/discover`)                                                                                                                                                                           |

Shared rules in one paragraph:

- Entities are keyed by unique `name`. Relations are sets keyed by
  `(from, to, relationType)` and require both endpoints to exist. Observations
  are strings; `key: value` is the convention for facts kept current.
- Every mutation is an append-only operation on this node's shard; the graph is
  a conflict-free LWW fold replicated across machines. Deletes are durable
  tombstones. Many edits (rename, merge, relation repoint, observation replace)
  are a tombstone plus an add, but a type-only `update_entities` writes a new
  `entity.create`, a `set_observations` confirmation or metadata-only update
  writes metadata operations, and a no-op writes nothing.
- **Transactions and idempotency**: a v2 write producing two or more operations
  is one closed transaction on the author shard (additive `tx` tags; v2 peers
  apply it all-or-nothing; a partial tail is unapplied and reported by
  `doctor`/`status`; v1 operations stay untagged and degrade to ordinary CRDT
  operations). A single-operation write stays plain. Extension writes
  (`edit_memory` actions, `decide_memory`, `import_graph` and their deprecated
  aliases) accept optional `dryRun` (preview, write nothing) and
  `idempotencyKey` (actor/scope scoped: same-payload retry returns the stored
  result, different payload is refused with `refused: "idempotency"`, concurrent
  cross-node duplicates flag the loser in `read_conflicts`/`doctor` for revert);
  `edit_memory` actions and legacy write actions also accept `batch` (ordered
  write entries committed together; see [Batch writes](#batch-writes)).
  `dryRun` also skips blob writes and resource notifications.
- **Write controls are extension-only**: HTTP extension write calls
  (`edit_memory`/`decide_memory`/`import_graph` and their deprecated aliases) also read
  `Idempotency-Key` or `X-Idempotency-Key`, and `Dry-Run` or `X-Dry-Run`
  headers; explicit arguments override the headers. **The nine official tools
  ignore these headers and ignore `dryRun`/`idempotencyKey`/`batch` arguments
  rather than refusing them — passing `dryRun: true` or an idempotency key to
  `create_entities` or another official tool performs a real write.**
- **Result envelope**: JSON-result tools put JSON text in `content` and the
  result in `structuredContent`. `create_entities` and `create_relations` put
  the JSON array of created items only in `content[0].text`, with
  `structuredContent` shaped `{ entities, skipped? }` / `{ relations, skipped? }`;
  a skipped notice is a separate second text block, not part of
  `content[0].text`. `add_observations` (and the grouped row-based write
  actions) put the `results` array in `content[0].text` and `{ results }` in
  `structuredContent`. Other JSON tools return the same result object in both
  `content[0].text` and `structuredContent`. The official delete tools return
  their message string in `content` with
  `structuredContent: { success: true, message }`. Grouped single-action calls
  return the action's payload in `content[0].text` without the echoed action or
  `dryRun`, while `structuredContent` adds `action` and `dryRun: true` on dry
  runs; grouped batch calls return a JSON array of per-entry
  `{ action, ...result }` in `content[0].text` and
  `structuredContent: { action, results: [{ action, ...result }], dryRun? }`.
  Standalone `decide_memory` returns `{ results }` (plus `dryRun: true` on a dry
  run) without an `action` field; `import_graph`, `export_graph` and
  `validate_memory` return their result object directly. Deprecated flat aliases
  strip the echoed `action` and return the legacy shape.
- **Errors and refusals**: every failure sets `isError: true`. Structured
  refusals (`refused: "limit" | "precondition" | "idempotency"`) write nothing
  and appear in `structuredContent`; other failures (missing entity or
  observation, invalid arguments, disabled tool, blob errors) are text-only tool
  errors. Refusals raised by the limit gate, idempotency conflict and batch-entry
  paths are returned directly without an echoed grouped `action`; a top-level
  precondition refusal on a grouped action includes `action` (and
  `dryRun: true` on a dry run). See
  [Preconditions and refusals](#preconditions-and-refusals).
- Reads accept `limit`/`offset` where listed, and `result` carries relations
  touching the returned entities (including relations to entities outside the
  result set). `read_graph` additionally takes `entityTypes`; the three official
  reads (`read_graph`, `search_nodes`, `open_nodes`) take `observationLimit`.
- The nine official tools are drop-in exact; extensions never change them. A
  client written for `@modelcontextprotocol/server-memory` keeps working.

## Tools: official nine

These nine tools keep their exact official schemas. `dryRun`, `idempotencyKey`,
`batch` and the HTTP write-control headers do not apply to them: they are
ignored, not refused, so a controlled write must use `edit_memory`,
`decide_memory` or `import_graph`.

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

**Result:** `content[0].text` is the JSON array of created entities only;
`structuredContent` is `{ entities: created[], skipped?: string[] }`. When
anything is skipped, `content[1].text` is the separate official skipped notice.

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

**Result:** `content[0].text` is the JSON array of added relations only;
`structuredContent` is `{ relations: added[], skipped?: relations[] }`. When
anything is skipped, `content[1].text` is the separate official skipped notice.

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

**Result:** `content[0].text` is the JSON array of per-entity results;
`structuredContent` is `{ results: [{ entityName, addedObservations: string[] }] }`.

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
ones not found, and a fully successful call reports success. Counts cover
distinct requested names, so a repeated name counts once.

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
entities are named in the message (`Entities not found: ...`). A missing
observation on an existing entity is counted as not deleted but is not reported
as a missing entity. Counts cover distinct requested `(entityName, content)`
pairs, so duplicates count once. To replace content in place use `add_observations`
after `delete_observations`; the legacy `update_observations` alias remains callable
but unlisted.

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
unmatched entries are ignored and counted. Counts cover distinct requested
triples, so duplicates count once; when every distinct triple matched the
message is `Relations deleted successfully`, otherwise it reports
`Deleted X of Y relations. The rest matched nothing.` To delete an entity and
its edges use `delete_entities`.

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
`limit` and `offset` apply as above. `query` is at most 2048 characters. For
ranked natural-language search use `find_memory` action `find_nodes`.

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

## Tools: extensions

The extension surface has two grouped multi-action tools (`find_memory` and
`edit_memory`) and four standalone tools (`decide_memory`, `import_graph`,
`export_graph`, `validate_memory`). For the grouped tools `action` is required;
every other field is the action's own input. A single-action grouped call
returns the action's payload in `content[0].text` and
`structuredContent: { action, ...result }`, with `dryRun: true` added for a dry
run; the payload text itself does not echo `action` or `dryRun`. Deprecated
grouped names (`noonien_find`, `noonien_edit`, `noonien_decide`) and flat
1.x/2.0 names remain callable as unlisted aliases that return the legacy result
shape (without the echoed action); see [Migration](migration.md) for the mapping.

### Batch writes

`edit_memory` and the legacy write aliases accept `batch` alongside their
required top-level `action` (the top-level `action` is required and echoed in
the result even when every entry has its own action):

- `batch` is a non-empty array of write entries. Each entry has its own
  `action`, which must be a write action of the same tool
  (`update_entities`, `update_relations`, `set_observations`, `merge_entities`,
  `attach_blob`, `delete_blob` for `edit_memory`; `resolve_conflict` for legacy
  `noonien_decide`), plus that action's fields. Entries are validated against
  their action schema and apply in request order, so later entries see earlier
  entries' changes.
- Root `dryRun` and `idempotencyKey` apply to the whole batch: `dryRun` previews
  every entry and writes nothing, and the idempotency key is scoped to
  `{ action, batch }`. Entry-level `dryRun`, `idempotencyKey` and `batch` are
  stripped and ignored.
- Hard refusals (invalid entry or action, limit, stale precondition, idempotency
  conflict, missing entity/observation, blob error) abort the batch, roll back
  its transaction and write nothing. Soft per-entry results such as
  `updated: false`, `merged: false` or `changed: false` are ordinary results:
  they do not abort the batch, and the other entries commit.
- `content[0].text` is the JSON array of per-entry `{ action, ...result }`
  objects. `structuredContent` is
  `{ action, results: [{ action, ...result }], dryRun?: true }`.

```json
{
  "name": "edit_memory",
  "arguments": {
    "action": "update_entities",
    "batch": [
      { "action": "update_entities", "entities": [{ "name": "Ada", "newName": "Ada Lovelace" }] },
      {
        "action": "set_observations",
        "entries": [{ "entityName": "Ada Lovelace", "key": "role", "value": "analyst" }]
      }
    ]
  }
}
```

```json
{
  "action": "update_entities",
  "results": [
    {
      "action": "update_entities",
      "results": [
        { "name": "Ada", "renamedTo": "Ada Lovelace", "entityType": "person", "updated": true }
      ]
    },
    {
      "action": "set_observations",
      "results": [
        {
          "entityName": "Ada Lovelace",
          "key": "role",
          "content": "role: analyst",
          "action": "added"
        }
      ]
    }
  ]
}
```

### `find_memory` — read actions

Read-only. The tool accepts `limit`/`offset` across its paged actions and
**rejects write requests**. Its deprecated flat read names are callable but
unlisted.

#### `find_nodes`

BM25-ranked search with language-neutral Unicode tokenization, accent stripping
and CJK unigram+bigram segmentation; when BM25 finds no eligible entity, a bounded
language-neutral trigram fallback runs. Structured filters, optional graph
proximity, alias resolution and historical/as-of views. With query text, only
observations that matched are returned.

**Inputs**

| Field              | Type / default         | Meaning                                                                                                      |
| ------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| `query`            | string, max 2048       | Words to match; omit when filters alone select entities                                                      |
| `entityType`       | string                 | Exact entity type filter                                                                                     |
| `key`              | string                 | Entities holding an observation of this key (exact key or `key: value`)                                      |
| `value`            | string                 | With `key`, its current value; without `key`, exact observation content                                      |
| `relatedTo`        | string                 | Entities related to this entity (either relation direction)                                                  |
| `relationType`     | string                 | With `relatedTo`, only relations of this type to it; alone, entities with any incident relation of this type |
| `updatedSince`     | ISO-8601               | Entities touched by any operation (metadata included) at/after the instant                                   |
| `sort`             | `relevance` (default)  | Order by relevance (`relevance`) or by newest touching operation first (`recent`)                            |
| `depth`            | 0..5, default 0        | With query text, include neighbours of strong matches up to this many hops with decaying proximity boost     |
| `includeExpired`   | boolean, default true  | Whether expired TTL observations are shown; `false` can hide an entity whose observations all expired        |
| `resolveAliases`   | boolean, default false | Resolve canonical aliases in `query` (whole words), `relatedTo` and `value`                                  |
| `asOf`             | ISO-8601               | Search the graph as it stood at the cut                                                                      |
| `includeDeleted`   | boolean                | Also match deleted/replaced history retained in the log                                                      |
| `observationLimit` | number                 | Return at most N matched observations per entity and add `observationCount`                                  |
| `snippets`         | boolean                | With query text, add a snippets map (content -> excerpt around the first query match)                        |
| `limit`, `offset`  | numbers                | Page of ranked results                                                                                       |

**Result:** `{ entities: [{ name, entityType, observations, observationCount?, snippets?,
version?, updatedAt?, changedBy?, state?, node?, ts?, actor? }], relations, count,
scores: { [name]: { bm25|fuzzy, proximity? } }, scoring: { bm25, fuzzy?, proximity },
truncated?, historicalLimit? }` where `count` is the total before paging,
`observationCount` is the number of matching observations before `observationLimit`
(present only when `observationLimit` is given), and `updatedAt`/`changedBy` report the
newest touching operation's timestamp and node. `depth` and `snippets` only take effect
when query text is present. With `includeDeleted: true`, the retained log is searched and
current entities carry `state: "current"` while deleted-observation and deleted-entity
ghosts carry `state: "historical"` or `"deleted"` plus `version`, `node`, `ts`, `actor`
and `historicalLimit: "retained-log"`; `asOf` alone does not add those ghost fields.

```json
{
  "name": "find_memory",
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
{ "name": "find_memory", "arguments": { "action": "expand_nodes", "names": ["Ada"], "depth": 2 } }
```

#### `read_conflicts`

No inputs. Lists elements more than one author has written, each author's latest
value and timestamp, and the operation count. Authors are shards; an import
writes `<node>-import`, so an import and a later local deletion appear as two
authors. An element settled by `decide_memory` is excluded only while its
`conflict.settle` marker is newer than every author's latest operation and the
folded state still matches the settle outcome; a later competing operation or a
fold state that disagrees reopens the conflict.

**Result:** `{ conflicts: [{ element, authors: [{ node, ts, value }], operations }],
idempotencyConflicts?: [{ key, actor, scope, canonical: { node, txId, requestHash, opId },
losing: [{ node, txId, requestHash, opIds }] }] }`. The optional `idempotencyConflicts`
lists concurrent same-key writes from different nodes, with the canonical record that won
and the losing records to inspect or revert.

```json
{ "name": "find_memory", "arguments": { "action": "read_conflicts" } }
```

```json
{
  "action": "read_conflicts",
  "conflicts": [
    {
      "element": "observation \"Ada\" \"role: analyst\"",
      "authors": [
        { "node": "n1", "ts": "2026-01-01T00:00:00.000Z", "value": "role: analyst" },
        { "node": "n2", "ts": "2026-01-01T00:00:01.000Z", "value": "(deleted)" }
      ],
      "operations": 2
    }
  ]
}
```

#### `read_history`

Operations that touched the named entities, newest first. At least a non-empty
`entityNames` array, `content` or `key` is required (`entityNames: []` without
`content`/`key` is invalid).

| Field         | Default      | Meaning                                                                                                |
| ------------- | ------------ | ------------------------------------------------------------------------------------------------------ |
| `entityNames` | optional     | Entities to trace; a relation op counts for either endpoint but is returned once under the first match |
| `content`     | —            | Only operations on observations with exactly this content                                              |
| `key`         | —            | Only operations on observations whose key token (text before `: `) is this                             |
| `since`       | —            | Only operations at/after this ISO-8601 moment (HLC-physical)                                           |
| `until`       | —            | Only operations at/before this ISO-8601 moment (HLC-physical)                                          |
| `limit`       | 50 (max 500) | Page size                                                                                              |
| `offset`      | 0            | Skip this many operations                                                                              |
| `session`     | —            | Only operations authored in this operation session                                                     |

**Result:** `{ entries: [{ entityName, ts, node, kind, detail, actor?, session? }] }`.
Each operation produces at most one entry even when it names two endpoints or an
alias and its target; `entityName` is the first name in the operation's name order
that matches the filter. `actor`
is `{ kind: "http"|"stdio"|"cli", subject?, client?: { name, version }, transport?,
advisory? }` when stamped; `shard.compact` is omitted.

```json
{
  "name": "find_memory",
  "arguments": { "action": "read_history", "entityNames": ["Ada"], "limit": 10 }
}
```

```json
{
  "action": "read_history",
  "entries": [
    {
      "entityName": "Ada",
      "ts": "2026-01-01T00:00:00.000Z",
      "node": "n1",
      "kind": "observation.add",
      "detail": "role: analyst",
      "actor": { "kind": "http", "subject": "alice", "transport": "streamable-http" },
      "session": "session-1"
    }
  ]
}
```

#### `read_changes`

What moved in a window: entities touched (as they are at the end of the window,
or now without `until`) and deleted names.

| Field             | Meaning                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------ |
| `since`           | ISO-8601 lower edge; omit for the last five minutes, or pass the previous `until` with a fresh `until` |
| `until`           | Optional upper edge; with both `since` and `until`, the half-open HLC-physical window `(since, until]` |
| `limit`, `offset` | Page the entities                                                                                      |

Without `until`, the window uses timestamp comparison and is inclusive from five
minutes before `since` (or before now when `since` is omitted) up to this node's
clock; a future `since` is clamped to now, and operations stamped after the end are
excluded. With `until` alone, `since` defaults to five minutes before `until`. With
both `since` and `until`, the window is the HLC-physical half-open `(since, until]`
with no overlap; the response reports the normalized `since` and `until` cursors,
so pass the previous `until` as `since` with a fresh `until` for an exact delta.
Reading the same window twice is harmless.

**Result:** `{ entities, relations, since, until, deleted: string[] }`

`deleted` lists only names deleted in the window that are absent from the current
fold (or from the fold at `until` when an explicit `until` is given). Filters
`entityType` and `relation` omit deleted names from `deleted`, which can match `entity`
and `node` only.

```json
{
  "name": "find_memory",
  "arguments": {
    "action": "read_changes",
    "since": "2026-01-01T00:00:00.000Z",
    "until": "2026-01-01T00:05:00.000Z"
  }
}
```

```json
{
  "action": "read_changes",
  "entities": [{ "name": "Ada", "entityType": "person", "observations": ["role: analyst"] }],
  "relations": [],
  "since": "2026-01-01T00:00:00.000Z",
  "until": "2026-01-01T00:05:00.000Z",
  "deleted": ["Bob"]
}
```

### `edit_memory` — write actions

A write tool: absent from and refused by a read-only profile; `destructiveHint`
is true because some edits tombstone what they replace (a type-only update,
metadata-only `set_observations` and no-op entries write no tombstone or nothing
at all). `update_entities`, `update_relations`, `set_observations` and
`merge_entities` accept optional per-target version preconditions (see
[Preconditions and refusals](#preconditions-and-refusals)); `attach_blob` and
`delete_blob` take none. Each entry in a batch applies in order (see
[Batch writes](#batch-writes)). `action` is required and echoed. The legacy
`update_observations` action is not listed here; it remains callable through the
deprecated aliases only (see
[Deprecated legacy actions](#deprecated-legacy-actions)).

#### `update_entities`

Renames and/or changes the entity type, keeping observations, relations and
metadata. A rename tombstones the old entity and writes a canonical alias from the
old name to the new one; a rename onto an existing name is refused rather than
merging. A type-only change writes a new `entity.create`. `updated: true` means the
entry was accepted/applicable, even when it changes nothing (same name and type
writes no operation); `updated: false` with `reason` reports an unknown name or an
existing target name, and the batch keeps its other entries.

| Field                   | Meaning                                           |
| ----------------------- | ------------------------------------------------- |
| `entities[].name`       | Current name (required)                           |
| `entities[].newName`    | New name; omit to keep                            |
| `entities[].entityType` | New type; omit to keep                            |
| `entities[].version`    | Precondition: entity version from a previous read |

**Result:** `{ results: [{ name, renamedTo?, entityType?, updated, reason? }] }`

```json
{
  "name": "edit_memory",
  "arguments": {
    "action": "update_entities",
    "entities": [{ "name": "Ada", "newName": "Ada Lovelace", "entityType": "mathematician" }]
  }
}
```

#### `update_relations`

Changes the type of existing relations and/or repoints endpoints. Matched by
the current `(from, to, relationType)` triple; target endpoints must exist.
Missing relation or endpoint is reported with `updated: false`, not thrown.
`updated: true` means accepted/applicable, even when the new triple equals the
current one (a no-op writes nothing). The result echoes the original triple.

| Field                                                  | Meaning                          |
| ------------------------------------------------------ | -------------------------------- |
| `relations[].from`, `.to`, `.relationType`             | Current triple                   |
| `relations[].newFrom?`, `.newTo?`, `.newRelationType?` | Replacement values; omit to keep |
| `relations[].version`                                  | Precondition: relation version   |

**Result:** `{ results: [{ from, to, relationType, updated, reason? }] }`

```json
{
  "name": "edit_memory",
  "arguments": {
    "action": "update_relations",
    "relations": [
      { "from": "Ada", "to": "Bob", "relationType": "knows", "newRelationType": "mentors" }
    ]
  }
}
```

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
confirmed?, metadataUpdated? }] }`. On `added` or `replaced`, `source`/`expiresAt`
write observation metadata without an extra flag, while `confirm` has no effect
(it only affects an unchanged value); the result is just `action`. On
`unchanged`, `confirm: true` records freshness and reports `confirmed: true`,
`source`/`expiresAt` write annotation metadata and report `metadataUpdated: true`
(both may be true together), and unchanged with neither writes nothing.

```json
{
  "name": "edit_memory",
  "arguments": {
    "action": "set_observations",
    "entries": [
      {
        "entityName": "Ada",
        "key": "role",
        "value": "lead",
        "source": "team notes",
        "expiresAt": "2026-12-31T00:00:00.000Z"
      }
    ]
  }
}
```

```json
{
  "action": "set_observations",
  "results": [
    {
      "entityName": "Ada",
      "key": "role",
      "content": "role: lead",
      "action": "replaced"
    }
  ]
}
```

To confirm an unchanged value without rewriting it, send the same entry with
`"confirm": true`; the result reports `"action": "unchanged", "confirmed": true`
(and `metadataUpdated: true` if `source`/`expiresAt` were also supplied).

#### `merge_entities`

Merges one entity into another: union of observations (deduplicated), relations
repointed to the target, metadata copied, target keeps its name, source deleted
and recorded as a canonical alias. For observations already on the target, the
target's metadata wins over the source's. `observationsJoined` counts only
observations newly added to the target. `dryRun: true` reports the same counts
and `applied: false`, writing nothing; `applied` is `false` on a dry run or a
refused entry (`merged: false` with `reason`), and `true` when written. Each
entry accepts `fromVersion`/`intoVersion` preconditions.

**Input:** `{ merges: [{ from, into, fromVersion?, intoVersion? }], dryRun? }`  
**Result:** `{ results: [{ from, into, merged, reason?, observationsJoined?,
relationsRepointed?, removedName?, applied? }] }`

```json
{
  "name": "edit_memory",
  "arguments": {
    "action": "merge_entities",
    "merges": [{ "from": "Ada", "into": "Ada Lovelace" }],
    "dryRun": true
  }
}
```

#### `attach_blob`

Attaches a content-addressed binary blob (screenshot, PDF, audio) to an existing
observation without touching its text. Supply base64 `data` plus a non-empty
`mime` (required with `data`), or the `hash` of an already stored blob. If both
`data` and `hash` are supplied, `data` is used and `hash` is ignored. With
`hash`, the stored blob's own MIME type is returned and any supplied `mime` is
ignored; optional `name` is a display name (and overrides the stored name when
using `hash`). The target entity and exact observation must exist before any bytes
are stored. Bytes are deduplicated by SHA-256 and replicated by the daemon; size
and MIME limits from `blobs.*` apply, and a store backend is required.
`dryRun: true` validates the request, computes the metadata and writes neither the
blob nor the attachment.

**Result:** `{ hash, mime, size, name? }`

```json
{
  "name": "edit_memory",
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

#### `delete_blob`

Removes attachment links to a content-addressed blob and deletes its stored bytes
when no attachment references the hash remain. Give `entityName` and `content`
together to detach only that observation's link; omit both to detach every link to
the hash. Still-referenced bytes are kept. `dryRun: true` previews the detach
without writing metadata or deleting bytes; deleting an absent link or blob is a
no-op.

**Input:** `{ hash, entityName?, content?, dryRun?, idempotencyKey? }`

**Result:** `{ hash, detached: [{ entityName, content }], remainingReferences, blobDeleted }`

```json
{
  "name": "edit_memory",
  "arguments": {
    "action": "delete_blob",
    "hash": "64-hex-sha256",
    "entityName": "Ada",
    "content": "role: lead"
  }
}
```

### `decide_memory` — settle conflicts

A standalone write tool (absent from and refused by a read-only profile) with no
action selector. Input: `{ elements, dryRun?, idempotencyKey? }`.

Settles disputed observations or relations after `find_memory` action
`read_conflicts`: `keep: true` makes an element stand, `keep: false` makes it go.
A fresh add or delete is written only when the folded state disagrees with `keep`,
with a stamp ordering after everything this node has seen (clamped to the
clock-skew bound); when the fold already agrees, no graph operation is written. A
non-contested element already standing as asked writes nothing and reports
`changed: false`. A contested element (one listed by `read_conflicts`) writes the
`conflict.settle` marker even when the fold already agrees, reports
`changed: true`, and is excluded from conflicts only while the marker remains
newer than every author's latest operation and the fold still matches the settle
outcome; a later competing operation reopens it. Each entry names exactly one
observation (`entityName` + `content`) or one relation
(`from` + `to` + `relationType`), never both and never neither, and accepts an
optional `version` precondition. An observation requires the entity to exist; a
kept relation requires both endpoints.

**Result:** `{ results: [{ element, keep, changed }], dryRun? }` (JSON results
array in `content[0].text`).

```json
{
  "name": "decide_memory",
  "arguments": {
    "elements": [{ "entityName": "Ada", "content": "role: analyst", "keep": true }]
  }
}
```

```json
{
  "name": "decide_memory",
  "arguments": {
    "elements": [{ "from": "Bob", "to": "Rome", "relationType": "lives in", "keep": false }]
  }
}
```

### `import_graph`

Bulk imports a plain knowledge graph (`{ entities, relations }`) or a versioned
snapshot produced by `export_graph` as one atomic append. A plain graph adds
missing entities and relations, deduplicating observations, and skips existing or
endpoint-less relations; repeating the import adds nothing. A snapshot reconciles
the graph and replicated metadata to the snapshot, which can update an existing
entity type or clear metadata; snapshots with embedded blob bodies are refused (use
`noonien restore` for those). Accepts `dryRun` and `idempotencyKey`. Returns
`{ mode, entitiesCreated, observationsAdded, relationsCreated, metadataReplayed?,
skippedRelations?, missingBlobs?, skipped? }`. The CLI `noonien import`/`restore`
covers file-based operations and blob bodies.

### `export_graph`

Builds a portable versioned snapshot of the folded graph, replicated metadata
(aliases, annotations, confirmations, attachments, clears, conflict settlements
and purge bookkeeping), referenced blob hashes and the logical fold digest. It
takes no inputs and returns `{ format, formatVersion, exportedAt, node?, scope?,
graph, metadata, blobHashes?, foldDigest? }`. Use `read_graph` for live entities
and relations only; use the CLI `noonien export` for files, verification and
optional blob bodies.

### `validate_memory`

Read-only validation of the folded graph. Optional `allowedEntityTypes` and
`allowedRelationTypes` supply exact, case-sensitive allowlists (non-empty arrays;
omit for no constraint). Reports missing relation endpoints, duplicate
observations, dangling aliases, contested elements and missing attachment blobs,
plus `invalid_entity_type`/`invalid_relation_type` violations. Returns
`{ valid, issues: [{ code, element, message }], counts: { entities, observations,
relations } }`.

### Deprecated legacy actions

The deprecated grouped names `noonien_find`, `noonien_edit` and `noonien_decide`
remain callable but unlisted. Their flat aliases map as in
[Migration](migration.md). One action exists only on the legacy surface:

- **`update_observations`** (legacy `noonien_edit` action / flat alias): replaces
  observation content in place. Content-level: every occurrence of `oldContent`
  goes and `newContent` is added once; replacing with content the entity already
  holds only removes the old. `updated: true` means the replacement was
  accepted/applicable, even when `oldContent === newContent` on a present
  observation (a no-op writes nothing). Unknown entity or content returns
  `updated: false` with a reason. Input: `{ updates: [{ entityName, oldContent,
  newContent, version? }] }`; returns `{ results: [{ entityName, oldContent,
  newContent, updated, reason? }] }`.

The flat `update_relations` alias remains callable as a deprecated alias of the
listed `edit_memory` action `update_relations`. Legacy `resolve_conflict` is the
flat 2.0 alias of `decide_memory`; it accepts `elements` directly and returns the
legacy shape without `action`.

## Preconditions and refusals

Extension writes accept optimistic-concurrency preconditions:

| Action / tool                                       | Precondition field           | Compared with             |
| --------------------------------------------------- | ---------------------------- | ------------------------- |
| `update_entities`                                   | `version`                    | entity version            |
| `update_observations` (legacy alias only)           | `version`                    | observation version       |
| `update_relations`                                  | `version`                    | relation version          |
| `merge_entities`                                    | `fromVersion`, `intoVersion` | both entities' versions   |
| `set_observations`                                  | `version`                    | newest version of `key`   |
| `decide_memory` element (`resolve_conflict` legacy) | `version`                    | contested element version |

Read a version from `memory://knowledge-graph?meta=1`: the canonical observation
version is `metadata[entity][content].version`, entity versions are under
`versions.entities[name]`, and relation versions are under
`versions.relations[JSON.stringify(["relation", from, to, relationType])]`.
`versions.observations` retains internal JSON-encoded keys
`JSON.stringify(["observation-content", entityName, content])`. `find_nodes`
entities and `expand_nodes` entities also carry `version` (`find_nodes` reports the
version at the `asOf` cut when `asOf` is given).

A stale write returns `isError: true` with
`structuredContent: { refused: "precondition", expected, actual, current? }` and
changes nothing. `current` is the full current `Entity` (not a version string): it
is present for entity, observation and key targets when the entity exists, absent
when the entity is missing, and omitted for relation targets. `attach_blob` and
`delete_blob` take no version precondition.

Structured refusals set `isError: true` and put the refusal in `structuredContent`:

- **Precondition**: `{ refused: "precondition", expected, actual, current? }`.
- **Limit**: `{ refused: "limit", limit, message }` where `limit` is `elements`,
  `payload`, `hygiene`, `batch`, `observation`, `entities`, `observations`,
  `response`, `rate` or `concurrent`. Strict hygiene is a structured limit refusal
  with `limit: "hygiene"`.
- **Idempotency**: `{ refused: "idempotency", key, message }` when an idempotency
  key is reused with a different request payload.

A limit refusal from the call gate, an idempotency refusal, and a refusal thrown by
a batch entry are returned directly without the grouped `action`; a top-level
precondition refusal on a grouped action includes `action` (and `dryRun: true` on a
dry run). All structured refusals write nothing.

Other tool failures are text-only `isError: true` results without a structured
refusal: a missing entity or observation (`Entity with name ... not found`,
`Observation ... not found`), invalid arguments or schema validation failures, a
tool disabled by the active profile or token scope, missing blob store/data/hash,
blob policy or integrity errors, and other thrown errors.

## Resources

All resources are read-only and served through one query-aware dispatcher. They
answer JSON text except `memory://guide` (markdown) and `memory://blobs/{hash}`
(base64 `blob` binary content, no `text`). Unknown, duplicate or malformed query
parameters are refused by name; resource listing, reads and subscriptions require
`memory:read` under HTTP auth.

| Resource template                                                                                    | Query parameters                                                                | Returns                                                                  |
| ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `memory://guide`                                                                                     | none                                                                            | Markdown field guide with tools, actions, workflows, limits and examples |
| `memory://knowledge-graph`                                                                           | `asOf`, `meta`, `attachments`                                                   | Folded graph; optional metadata, versions and actors                     |
| `memory://changes` and `memory://changes{?since,until,entity,entityType,relation,node,limit,offset}` | `since`, `until`, `entity`, `entityType`, `relation`, `node`, `limit`, `offset` | Same body as `read_changes`                                              |
| `memory://diff{?from,to}`                                                                            | `from` (required), `to` (default now)                                           | Graph diff between cuts; rejects `from > to`                             |
| `memory://health`                                                                                    | `days`                                                                          | Health counts, mesh, cost, lastVerified and warnings                     |
| `memory://entity/{name}/versions`                                                                    | `limit`, `offset`                                                               | Entity versions oldest first; aliases resolved                           |
| `memory://alias/{name}`                                                                              | none                                                                            | Alias canonical target and redirect chain                                |
| `memory://quota`                                                                                     | none                                                                            | Scope usage, limits, remaining capacity and warnings                     |
| `memory://blobs/{hash}`                                                                              | none                                                                            | Base64 binary body and stored MIME type                                  |

### Resource details

- `memory://guide`: `text/markdown` field guide with tools, actions, workflows, limits and examples.
- `memory://knowledge-graph`: `{ entities, relations }`; query `asOf=<ISO>` for a cut,
  `meta=1` and/or `attachments=1` for metadata; see
  [Knowledge graph metadata](#knowledge-graph-metadata).
- `memory://changes` (bare, last five minutes) and
  `memory://changes{?since,until,entity,entityType,relation,node,limit,offset}`:
  query `since`, `until`, `entity`, `entityType`, `relation`, `node`, `limit`,
  `offset`; same body as `read_changes`
  (`{ entities, relations, since, until, deleted }`).
- `memory://diff{?from,to}`: `from` is a required ISO-8601 cut and `to` is an
  ISO-8601 cut defaulting to now; rejects invalid timestamps and `from > to`.
  Returns `{ from, to, entities: { added, removed, changed: [{ name, before,
  after }] }, relations: { added, removed } }`.
- `memory://health`: optional `days=<n>` for the review/unconfirmed window
  (default 30; stale window fixed at 90 days). Returns `{ staleEntities,
  openConflicts, expiredFacts, unconfirmed, observationsPerEntity,
  pendingPurges, pendingPurgeBlobs, oldestPendingPurgeBlobAgeMs?, purgedFacts,
  missingBlobs, hygiene, mesh, days, cost, lastVerified?, warnings }`; `cost`
  has `shardsHeld`, `shardCeiling`, `nearShardCeiling`, `operationCount`,
  `foldTimeMs` and optional `checkpointAgeMs`, `checkpointBytes`,
  `checkpointMatches`, `checkpointBehind`, `checkpointDirtyMs` and `compactions`;
  `lastVerified` is
  `{ node, time, file, digest?, result }` when a verification marker exists;
  `mesh` varies with daemon availability.
- `memory://entity/{name}/versions`: optional `limit`, `offset` page the
  `versions` array while keeping alias metadata. Returns `{ name, versions: [{ at,
  version, present, entity }] }` oldest first; `version` is the operation id of
  the newest touching operation at the cut; a deletion cut has `present: false,
  entity: null`. Resolves aliases to the canonical entity and, when queried by a
  retired name, adds `alias: { name, canonical, chain }`.
- `memory://alias/{name}`: returns `{ name, canonical?, chain, dangling, present }`.
  `chain` starts at `name`; `canonical` is omitted when unresolved; `dangling` is
  true when the chain ends at an absent name; `present` reports whether `name`
  exists now. A cyclic alias chain is an error.
- `memory://quota`: returns `{ scope, entities, relations, observations, bytes,
  opsWindow, windowMs, limits, remaining, overQuota, warnings }`. `limits` holds
  the configured quota fields (`maxEntities`, `maxRelations`, `maxObservations`,
  `maxBytes`, `maxOpsPerWindow`, `windowMs`, `softWarnings`); `remaining` holds
  the per-limit room left.
- `memory://blobs/{hash}`: one `contents[0]` `{ uri, mimeType, blob }` where `blob`
  is base64 of the stored bytes and `mimeType` is the stored MIME type; requires a
  store backend, and an unknown hash is an error.

### Knowledge graph metadata

With `meta=1` or `attachments=1`, `memory://knowledge-graph` adds
`metadata[entity][content]`: per-observation metadata (`source?`, `expiresAt?`,
`expired?`, `confirmedAt?`, `confirmedBy?`, `attachments?` with
`{ hash, mime, name? }`) plus `version` and `actor` when present. With `meta=1`
the body also adds top-level:

- `versions`: `{ entities, observations, relations }`; `entities` is keyed by
  entity name, while `observations` and `relations` retain internal JSON-encoded
  keys `JSON.stringify(["observation-content", entityName, content])` and
  `JSON.stringify(["relation", from, to, relationType])`.
- `actors`: `{ entities, observations }` mapping entities and observation contents
  to their newest operation's actor (`{ kind, subject?, client?: { name, version },
  transport?, advisory? }`).

With `asOf`, the graph, metadata, versions and actors are all taken at that cut.
Examples:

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
  `since`, `until`). Notification matching uses the `entity`, `entityType`,
  `relation` and `node` filters; `since`/`until` are validated as ISO-8601 when
  present but are not used for notification matching. A deleted name matches
  `entity`/`node` filters only and is skipped when `entityType` or `relation` is
  supplied. Filters are validated at subscribe and read; a refused stream never
  becomes active.
- Metadata-only changes notify the changes resources but not the
  knowledge-graph resource. A mutation that writes nothing is silent.

## MCP-native features

- **Progress**: calls carrying a progress token receive ordered
  `notifications/progress` events on a best-effort basis (notification failures
  are ignored). `read_graph` and `search_nodes` emit `0/2` then `1/2`;
  `read_changes` and `find_nodes` emit `0/2` then `2/2`. Other tools emit no
  progress events, and a terminal completion notification is not guaranteed.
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

| Route           | Method            | Scope / notes                                                                                                                                                                                                   |
| --------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/mcp`          | POST, GET, DELETE | `POST` opens/continues a legacy session or reaches the modern 2026-07-28 handler; `GET`/`DELETE` are for legacy sessions and require `mcp-session-id` (else `400`); authenticated unless `auth=off` on loopback |
| `/metrics`      | GET               | Prometheus text format; requires `memory:read` when auth is on; memory/scope gauges, tool call, per-request server and graph/log series                                                                         |
| `/admin/reload` | POST              | Re-read the configuration file and reapply the reloadable subset (profile, limits/hygiene, auth/origin policy, runtime policy); requires `memory:admin`                                                         |

Streamable HTTP JSON responses are compressed with Brotli or gzip at or above
1 KiB (1024 bytes) when the client accepts it; SSE streams are compressed through
the streaming transform whenever the client accepts it. Graceful shutdown on
`SIGINT`/`SIGTERM` drains in-flight requests, closes the transport and releases
the store lock; per-peer limits and byte budgets apply to the daemon, while
per-subject rate/concurrency limits, payload/batch/observation/response limits
and request timeouts apply to MCP calls.

HTTP statuses and troubleshooting:

- **`400`**: malformed header/body (for example an invalid `Dry-Run`/`X-Dry-Run`
  value, a legacy non-`POST` request without `mcp-session-id`, or a bad admin
  reload payload).
- **`401`**: missing or invalid bearer token when auth is on.
- **`403`**: missing scope (`memory:read` on `/metrics` or resources,
  `memory:admin` on `/admin/reload`), forbidden `Host`, forbidden browser
  `Origin`, or a session belonging to another authenticated subject. Tool profile
  or scope narrowing instead exposes fewer tools and rejects their calls as tool
  errors (`isError: true`), not as HTTP `403`.
- **`404`**: unknown path or unknown legacy session (for example after a server
  restart) — clear the stale session id and `initialize` again.
- **`405`**: unsupported method on `/mcp`, `/metrics` or `/admin/reload`.
- **`413`**: request body above `limits.payloadBytes` (the response closes the
  connection).
- **`429`/`503`**: `/mcp` does not emit `429`; per-subject call rate and
  concurrency limits are tool refusals (`refused: "limit"`, `limit: "rate"` or
  `"concurrent"`). The daemon listener may answer `429` with `Retry-After`; `/mcp`
  answers `503` when the server is draining or the modern handler is unavailable.
- **`500`**: internal error.
- **TLS**: plain HTTP on a non-loopback address is refused at startup unless
  `http.tls` is configured or `http.behindProxy` is set behind a trusted
  TLS-terminating proxy; TLS configuration errors also fail startup.

## Limits and defaults

| Limit                        | Default            | Configuration              |
| ---------------------------- | ------------------ | -------------------------- |
| Tool-call payload            | 4 MiB (4194304)    | `limits.payloadBytes`      |
| Batch entries                | 10000              | `limits.batch`             |
| Observation length           | 1,000,000 chars    | `limits.observation`       |
| Soft entity cap              | 1,000,000          | `limits.entities`          |
| Soft observation cap         | 10,000,000         | `limits.observations`      |
| Unpaged response             | 16 MiB (16777216)  | `limits.responseBytes`     |
| Combined input elements      | 100,000            | `limits.toolInputElements` |
| Calls per second per subject | 1000               | `limits.callsPerSecond`    |
| Concurrent calls per subject | 64                 | `limits.concurrent`        |
| Request timeout              | 120000 ms          | `limits.requestTimeoutMs`  |
| Blob size                    | 10 MiB (10485760)  | `blobs.maxBytes`           |
| Blob MIME allow-list         | all unless set     | `blobs.mime`               |
| Blob GC grace                | 24 h (86400000 ms) | `blobs.graceMs`            |

Cancellation aborts a write batch before commit and writes nothing. The response
cap applies to read calls; a write response is never refused after its commit.
`hygiene: "strict"` refuses control, NUL, bidi and invisible format characters
with the structured limit refusal `{ refused: "limit", limit: "hygiene",
message }`; the default `permissive` mode stores them byte-for-byte and reports
them in `memory://health` and `doctor`.
