// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * The self-contained field guide served at `memory://guide`. It is written for an
 * agent that has no repository docs at hand: which tool or action to call, what
 * it accepts and returns, examples, limits, refusals and resources.
 * Markdown code fences use tildes so the string needs no escaping.
 */
export const GUIDE_MARKDOWN = `# server-noonien field guide

Self-contained guide to this MCP memory server. Prefer this resource, the tool
descriptions and the live state resources over guessing. The live tools/list
descriptions and input/output schemas are the exact per-field contract; this
guide explains how to choose and combine them. Nothing here requires an
external document.

## 1. In short

- The memory is a knowledge graph of **entities** (name, entityType, observations),
  **relations** (from, to, relationType) and **observations** (strings, commonly
  'key: value'). Entity names are unique. Relations need both endpoints to exist.
- Every write is an append-only operation on this node's shard; the merged graph is
  a conflict-free LWW fold ordered by (HLC, node, seq), replicated across machines.
  Deletes are durable tombstones; a rename, edit or merge is a tombstone plus an add.
- **15 listed tools**: the 9 official @modelcontextprotocol/server-memory tools
  (create_entities, create_relations, add_observations, delete_entities,
  delete_observations, delete_relations, read_graph, search_nodes, open_nodes), the
  two grouped extension tools **find_memory** and **edit_memory** (required 'action'
  field), the standalone conflict tool **decide_memory**, and the graph tools
  **import_graph**, **export_graph** and **validate_memory**. Deprecated grouped
  names (noonien_find, noonien_edit, noonien_decide) and flat pre-grouping names
  (1.x names and attach_blob) stay callable as unlisted aliases.
- Grouped tool results echo the action alongside the action's own result shape.
  Failed calls set isError: true. Limits and stale precondition writes return a
  structured refusal (refused: 'limit' | 'precondition') and write nothing; a
  reused idempotency key with another payload returns refused: 'idempotency'.
- **Writes, transactions and idempotency**: a v2 write producing two or more
  operations is one closed transaction on the author shard (additive tx tags,
  all-or-nothing on v2 peers; v1 operations stay untagged and degrade to ordinary
  CRDT operations). A single operation stays a single operation. Every extension
  write (edit_memory actions, decide_memory, import_graph and legacy write aliases)
  accepts optional dryRun (preview, write nothing) and idempotencyKey
  (actor/scope scoped: same payload retry returns the stored result, a different
  payload is refused, concurrent cross-node duplicates flag the loser in
  read_conflicts/doctor for revert); edit_memory actions and legacy grouped writes
  also accept batch (ordered write actions committed as one transaction). HTTP
  extension write calls also accept Idempotency-Key or X-Idempotency-Key and
  X-Dry-Run headers; official tools ignore them. The nine official tools are unchanged.
- Live facts: **memory://health** (counts/warnings), **memory://quota**,
  **memory://guide**.
- Capabilities: as-of reads, versions and graph diffs; BM25 with matched-observation
  results, observationLimit/snippets, bounded fuzzy fallback, filters, recent sort and
  proximity; provenance/TTL, aliases and conflicts; quotas, limits and hygiene; scopes,
  AES-256-GCM at rest, verified export/restore/purge, and bearer HTTP auth/profiles.

## 2. Choose the right tool or action

| Goal | Call |
| --- | --- |
| Read the whole graph, a page, or only chosen types | read_graph |
| Literal case-insensitive substring search | search_nodes |
| Open entities whose names are known | open_nodes |
| Ranked natural-language search, matched observations/snippets, filters, recent sort, proximity, aliases, includeExpired, historical/as-of views | find_memory action find_nodes |
| Walk the neighbourhood around named entities (relationTypes narrows the walk) | find_memory action expand_nodes |
| List contested elements (multiple authors) | find_memory action read_conflicts |
| Operations that touched entities (content/key, since/until and session filters; entries carry actor) | find_memory action read_history |
| What moved in a time window, incl. deletions | find_memory action read_changes |
| Create entities / relations / add observations | create_entities, create_relations, add_observations |
| Delete entities / observations / relations | delete_entities, delete_observations, delete_relations |
| Rename or change the type of an entity | edit_memory action update_entities |
| Change a relation's type and/or endpoints | edit_memory action update_relations |
| Keep a 'key: value' fact current (metadata, TTL, confirm) | edit_memory action set_observations |
| Merge one entity into another (optionally dryRun) | edit_memory action merge_entities |
| Attach a content-addressed blob to an observation | edit_memory action attach_blob |
| Delete a blob link and unreferenced blob bytes | edit_memory action delete_blob |
| Settle a contested observation or relation | decide_memory |
| Export the whole graph and metadata as a snapshot | export_graph |
| Import a plain graph or exported snapshot | import_graph |
| Check structural issues and allowed entity/relation types | validate_memory |

## 3. Conventions shared by every tool

- **Official reads and expand_nodes** return entities sorted by name, relations
  sorted by (from, to, relationType), observations in operation order. find_nodes
  returns ranked order; relations touching returned entities are included, even to
  entities outside the result set.
- **Paging**: read_graph, search_nodes, find_memory actions find_nodes,
  read_history and read_changes accept limit/offset. read_graph accepts
  entityTypes; search_nodes and find_nodes accept an exact entityType. The three
  official reads (read_graph, search_nodes, open_nodes) accept observationLimit
  (first N observations plus observationCount); find_nodes also accepts
  observationLimit and snippets over its matched observations.
- **create_entities**: a name that already exists or repeats an earlier entity in the
  same call is skipped and reported in skipped with a notice; observations of a
  skipped entity are not added. Repeated observations inside one created entity are
  deduplicated (upstream 2.2.4).
- **create_relations**: both endpoints must exist; one missing endpoint fails the
  whole call with 'Entity with name ... not found'. Relations already present or
  repeated in the call are skipped and returned in skipped.
- **add_observations**: every named entity must exist (missing fails the call).
  Existing contents are not re-added; a content repeated in the request is stored
  once and reported in addedObservations.
- **Deletes**: delete_entities also tombstones observations and incident relations;
  unknown names are reported, not errors. delete_observations is content-level
  (all occurrences of that content); unknown entities are reported. delete_relations
  matches the exact triple; unmatched entries are ignored and counted.
- **Edits**: update_entities, update_relations, set_observations and merge_entities are
  tombstone + add; entries in one batch apply in order, so later entries see earlier
  changes. Metadata (annotations, confirmations, attachments) is copied on rename,
  merge and observation replace; set_observations writes the metadata given on the
  entry and does not inherit metadata from the replaced content. delete_blob removes
  attachment metadata and deletes stored blob bytes only when no attachment references
  the hash remain; still-referenced bytes are kept.
- **Version preconditions (optimistic concurrency)** on extension writes:
  update_entities accepts version; update_relations version; merge_entities
  fromVersion/intoVersion; set_observations version; decide_memory elements version.
  The deprecated legacy action update_observations also accepts version. Read the
  current version from memory://knowledge-graph?meta=1 (versions.entities /
  observations / relations), from find_nodes entity.version, or from expand_nodes
  entity.version. A stale precondition returns isError: true with structuredContent
  { refused: 'precondition', expected, actual, current? } and writes nothing;
  current is present for entity, observation and key targets, and attach_blob/delete_blob
  have no version precondition.
- **Limits**: defaults are payload 4 MiB, batch 10,000 entries, observation
  1,000,000 chars, soft entity cap 1,000,000, soft observation cap 10,000,000,
  response 16 MiB, tool-input elements 100,000, rate 1000/s, 64 concurrent calls
  per subject and request timeout 120 s; blobs default to 10 MiB with a 24 h grace
  window unless configured. Refusals return isError: true with structuredContent
  { refused: 'limit', limit, message }, where limit is one of elements, payload,
  hygiene, batch, observation, entities, observations, response, rate or
  concurrent. Page large reads with limit/offset to stay under the response limit.
- **Hygiene**: the default permissive mode stores control/bidi/invisible characters
  and flags them in memory://health and doctor; hygiene: strict in the settings
  file refuses them with a structured limit refusal (limit: 'hygiene').

## 4. The nine drop-in tools

### create_entities
Input: { entities: [{ name, entityType, observations: string[] }] }
Returns: { entities: created[], skipped?: names[] } (JSON text + structuredContent).
Skips names already present or repeated in the call; deduplicates repeated observations per entity.
~~~json
{ "name": "create_entities",
  "arguments": { "entities": [ { "name": "Ada", "entityType": "person", "observations": ["mathematician", "role: analyst"] } ] } }
~~~
### create_relations
Input: { relations: [{ from, to, relationType }] }
Returns: { relations: added[], skipped?: relations[] }.
~~~json
{ "name": "create_relations", "arguments": { "relations": [ { "from": "Ada", "to": "London", "relationType": "lives in" } ] } }
~~~
### add_observations
Input: { observations: [{ entityName, contents: string[] }] }
Returns: { results: [{ entityName, addedObservations: string[] }] }.
~~~json
{ "name": "add_observations", "arguments": { "observations": [ { "entityName": "Ada", "contents": ["role: lead"] } ] } }
~~~
### delete_entities / delete_observations / delete_relations
Inputs: { entityNames: string[] } / { deletions: [{ entityName, observations: string[] }] } /
{ relations: [{ from, to, relationType }] }.
All return { success: true, message } summarising what was deleted and any not-found names
(counts cover distinct requested items).
### read_graph
Input (all optional): { entityTypes?: string[], observationLimit?: number, limit?: number, offset?: number }.
Returns { entities, relations }. observationLimit adds observationCount to each entity.
~~~json
{ "name": "read_graph", "arguments": { "entityTypes": ["person"], "limit": 50, "observationLimit": 5 } }
~~~
### search_nodes
Input: { query, entityType?, observationLimit?, limit?, offset? }. Literal
case-insensitive substring match over name, type and observations; matches are in
name order; relations touching them are included.
### open_nodes
Input: { names: string[], observationLimit? }. Missing names are omitted; every
relation touching the returned entities is included, even when the other endpoint
is outside the result.

## 5. find_memory (read actions)

Envelope: { action: <name>, ...action inputs }. Result carries action plus the
action's own shape. The tool is read-only.

### find_nodes
Ranked BM25 search with language-neutral Unicode tokenization, accent stripping and CJK
unigram+bigram segmentation; when BM25 finds nothing a bounded language-neutral trigram
fallback runs (per-document tokens, capped comparisons). Structured filters, optional graph
proximity and historical/as-of views. Inputs (all optional; supply query or filters):
- query: words to match (BM25 over weighted name, type, observations)
- entityType: exact type filter
- key, value: observation key filter (exact key or 'key: ' prefix) and its value;
  without key, value is exact observation content
- relatedTo, relationType: entities related to another entity (optionally one type)
- updatedSince: ISO instant; entities touched by any op since then (metadata included)
- sort: 'relevance' (default) or 'recent' (newest touching operation first)
- depth: 0..5 hops of graph-proximity boost for strong matches
- includeExpired: default true (false hides expired TTL facts)
- resolveAliases: resolve canonical aliases in query and filters (default off)
- asOf: ISO cut over the retained log; includeDeleted: also match deleted/replaced
  history
- observationLimit: cap returned observations per entity and add observationCount
- snippets: add a snippets map (observation content -> excerpt around first match)
- limit, offset: paging in ranked order
With query text only observations that matched are returned. Returns { entities (with version,
updatedAt, changedBy; matched observations; optional observationCount/snippets; historical
ghosts carry state/version/node/ts/actor), relations, count, scores: { name: { bm25|fuzzy,
proximity? } }, scoring: { bm25, fuzzy?, proximity }, truncated?, historicalLimit? }.
~~~json
{ "name": "find_memory", "arguments": { "action": "find_nodes", "query": "port redis", "entityType": "service", "depth": 1, "limit": 10 } }
~~~
### expand_nodes
Input: { names: string[], depth?: 1..5 (default 1), limit?: number (default 200),
resolveAliases?: boolean, relationTypes?: string[] }. relationTypes limits both the
walk and the relations returned to those types. Undirected breadth-first walk, stops
on cycles, skips unknown names, returns { entities, relations, truncated } with
relations touching the result.
~~~json
{ "name": "find_memory", "arguments": { "action": "expand_nodes", "names": ["Ada"], "depth": 2 } }
~~~
### read_conflicts
No inputs. Returns { conflicts: [{ element, authors: [{ node, ts, value }], operations }],
idempotencyConflicts?: [{ key, actor, scope, canonical: { node, txId, requestHash, opId },
losing: [{ node, txId, requestHash, opIds }] }] }.
Each author contributes its latest operation; an element settled by a newer
decide_memory call is excluded. idempotencyConflicts lists concurrent same-key writes
from different nodes, with the canonical winner and the losers for revert. Use
decide_memory to settle.
### read_history
Input: { entityNames?: string[], content?: string, key?: string, since?: ISO, until?: ISO,
limit?: 1..500 (default 50), offset?: number, session?: string }. At least entityNames,
content or key is required. content filters to operations on observations with exactly
that content; key filters to observations whose key token (text before ': ') matches;
either can trace a fact across every entity. since/until restrict to operations on the
HLC-physical time basis (inclusive). Returns { entries: [{ entityName, ts, node, kind,
detail, actor?, session? }] } newest first; a relation matches under both endpoints;
shard.compact is omitted.
~~~json
{ "name": "find_memory", "arguments": { "action": "read_history", "entityNames": ["Ada"], "limit": 20 } }
~~~
### read_changes
Input: { since?: ISO, until?: ISO, limit?, offset? }.
Returns { entities (as they are now), relations, since, until, deleted: names[] }.
Without until, the window ends at this node's clock and starts
five minutes before since (clock-skew overlap); with until alone, since defaults to
five minutes before until. With both since and until, the window is the HLC-physical
half-open (since, until] basis with no overlap and exact normalized cursors; pass the
previous until as since with a fresh explicit until to continue.

## 6. edit_memory (write actions)

Envelope: { action: <name>, ...action inputs }; result echoes
action. update_entities, update_relations and set_observations
accept an optional version precondition; merge_entities accepts fromVersion/intoVersion;
attach_blob and delete_blob have no version precondition. A stale refusal carries current when the
target is an entity, observation or key (see section 3). The tool is destructive
(edits tombstone what they replace) and write-only in profiles.

### update_entities
Input: { entities: [{ name, newName?, entityType?, version? }] }.
Renames and/or retypes, keeping observations, relations and metadata; a rename
records a canonical alias from old to new. Refuses a newName that already exists;
unknown names are reported in result.reason without failing the batch. Returns
{ results: [{ name, renamedTo?, entityType?, updated, reason? }] }.
~~~json
{ "name": "edit_memory", "arguments": { "action": "update_entities", "entities": [ { "name": "Ada", "newName": "Ada Lovelace", "entityType": "mathematician" } ] } }
~~~
### update_relations
Input: { relations: [{ from, to, relationType, newFrom?, newTo?, newRelationType?, version? }] }.
Matched by the current (from, to, relationType) triple; target endpoints must exist.
Missing match or endpoint is reported with updated: false without failing the batch.
Returns { results: [{ from, to, relationType, updated, reason? }] }.
~~~json
{ "name": "edit_memory", "arguments": { "action": "update_relations", "relations": [ { "from": "Ada", "to": "Bob", "relationType": "knows", "newRelationType": "mentors" } ] } }
~~~
### set_observations
Input: { entries: [{ entityName, key, value, source?, expiresAt?,
confirm?, version? }] }.
Writes 'key: value', replacing every observation owned by key (exactly key or
starting 'key: '); key may not contain ': '. A missing entity fails the call.
action is added, replaced or unchanged. Source/expiresAt (TTL) attach
provenance; confirm: true only records freshness for an unchanged value without
rewriting (it has no effect on added or replaced). Expired facts are flagged, not
hidden, unless retention enforcement is enabled. Unchanged with neither confirm
nor metadata writes nothing; unchanged with metadata reports metadataUpdated: true;
confirmed reports confirmed: true (both may be true). Returns { results:
[{ entityName, key, content, action, confirmed?, metadataUpdated? }] }.
~~~json
{ "name": "edit_memory", "arguments": { "action": "set_observations", "entries": [ { "entityName": "Ada", "key": "role", "value": "lead", "source": "team notes" } ] } }
~~~
### merge_entities
Input: { merges: [{ from, into, fromVersion?, intoVersion? }], dryRun?: boolean }.
Unions observations (deduplicated), repoints incident relations, copies metadata,
keeps the target name, deletes the source and records an alias source -> target.
dryRun reports counts without writing. Returns { results: [{ from, into, merged,
reason?, observationsJoined?, relationsRepointed?, removedName?, applied? }] };
applied is false for dry run.
### attach_blob
Input: { entityName, content, data?: base64, hash?: string, mime?: string, name?: string }.
Supply base64 data plus mime, or the hash of an existing blob. Bytes are
deduplicated by SHA-256 and subject to blob size/MIME limits. Links the blob to an
existing observation (text untouched). Returns { hash, mime, size, name? }.
~~~json
{ "name": "edit_memory", "arguments": { "action": "attach_blob", "entityName": "Ada", "content": "role: lead", "data": "iVBORw0KGgo=", "mime": "image/png", "name": "badge.png" } }
~~~
### delete_blob
Input: { hash, entityName?, content?, dryRun?, idempotencyKey? }.
Give entityName + content to detach only that observation's attachment, or omit both
to detach every attachment link to the hash. Deletes stored blob bytes when no
attachment references the hash remain; still-referenced bytes are kept and reported
in remainingReferences. Returns { hash, detached: [{ entityName, content }],
remainingReferences, blobDeleted }. dryRun previews detach without writing or
deleting bytes; deleting an absent link or blob is a no-op.
~~~json
{ "name": "edit_memory", "arguments": { "action": "delete_blob", "hash": "<sha256>", "entityName": "Ada", "content": "role: lead" } }
~~~

## 7. decide_memory (settle conflicts)

Standalone write tool with no action selector. Input:
{ elements: [{ entityName?, content?, from?, to?, relationType?, keep: boolean, version? }],
dryRun?: boolean, idempotencyKey?: string }.
Each entry names exactly one observation (entityName + content) or one relation
(from + to + relationType). keep:true makes it stand; keep:false makes it go; a
fresh stamp after everything seen wins as it propagates (clamped to the
clock-skew bound). Re-creating an existing element is skipped and deleting an
already tombstoned one changes nothing, so use this instead. A non-contested
element already standing as asked writes nothing and reports changed: false; a
contested element already standing still writes the conflict.settle marker and
reports changed: true. Observation needs the entity; a kept relation needs both
endpoints. Returns { results: [{ element, keep, changed }] } (structuredContent)
with the JSON results array as content.
~~~json
{ "name": "decide_memory", "arguments": { "elements": [ { "entityName": "Ada", "content": "role: analyst", "keep": true } ] } }
~~~

## 8. Resources (read-only views; all reject unknown/duplicate/malformed params)

- memory://guide — this field guide (text/markdown).
- memory://knowledge-graph — folded graph. Query: asOf=<ISO> (graph at cut),
  meta=1 (per-observation metadata, versions and actors), attachments=1
  (attachment metadata).
- memory://changes — last five minutes; the window template
  memory://changes{?since,until,entity,entityType,relation,node,limit,offset}
  takes the same body as read_changes and is subscribable with filters.
- memory://diff{?from,to} — compare the graph at two ISO cuts (from required, to
  defaults to now): entities and relations added, removed, or changed.
- memory://health[?days=<n>] — stale, conflicts, expired, unconfirmed, pending
  purges, purged facts, missing blobs, hygiene, mesh health, cost signals, warnings.
- memory://entity/{name}/versions[?limit=&offset=] — content at every cut where an
  entity changed (resolves aliases and includes alias chain).
- memory://alias/{name} — canonical target and redirect chain of a retired name.
- memory://quota — scope usage, limits, remaining capacity and warnings.
- memory://blobs/{hash} — binary body (base64 result) of a content-addressed blob.

Subscriptions: subscribe to memory://knowledge-graph or a concrete
memory://changes URI (filters entity/entityType/relation/node/since/until are
validated at subscribe and read). On the legacy protocol era use resources/subscribe
and notifications/resources/updated; on the modern 2026-07-28 era open a
subscriptions/listen stream. Metadata-only changes notify the changes resources
but not the knowledge-graph resource. A mutation that writes nothing is silent.

## 9. Refusals and troubleshooting

- **Structured refusals** return isError: true with structuredContent.refused:
  - refused: 'limit' — inspect limit and message; page reads with limit/offset,
    reduce batch entries/payload/observation length, wait for rate limits or lower
    concurrency, or adjust limits, blobs and hygiene in the settings file.
  - refused: 'precondition' — re-read the current version from
    memory://knowledge-graph?meta=1 or find_nodes/expand_nodes and retry with it;
    expected, actual and current are included.
  - refused: 'idempotency' — the key was used with a different payload; retry the
    exact payload or use a new key. Concurrent same-key winners/losers appear in
    read_conflicts and doctor; revert can undo the losing transaction.
- **Ordinary tool errors** set isError: true with a text message: missing entity or
  observation, invalid arguments, a disabled tool from the profile, blob limits or
  a missing blob hash. Re-read the live schema and the current graph before retrying;
  a refused write writes nothing.
- **HTTP and sessions**: 401/403 means the bearer token or its memory:read,
  memory:write or memory:admin scope is missing, or the profile removed the tool;
  memory:read is also required for resource reads and subscriptions. Authenticated
  non-loopback HTTP requires TLS or an explicit trusted proxy, an allowed Host and
  an allowed Origin. After a server restart a stale mcp-session-id receives 404:
  initialize again, drop the old session id and re-subscribe. 413 means the body
  exceeded the payload limit; 405 means the route/method is not allowed.
- **Sealing and settings**: a wrong key or unsealed data while keyFile is set fails
  loudly and never falls back to plaintext; distribute the new key to every node
  before resuming writers after noonien reseal. Once the v2 JSON file exists, v1
  setting environment variables are ignored; status/doctor report the migration
  hint, and doctor/status also show incomplete transactions, conflicts and parse or
  torn-line problems.
- **Resources and subscriptions**: unknown, duplicate or malformed query parameters
  and missing memory:read fail explicitly. Subscribe to memory://knowledge-graph or
  a concrete memory://changes URI only after validating its filters; metadata-only
  mutations notify changes resources but not knowledge-graph, and a mutation that
  writes nothing is silent.

## 10. MCP features

- Progress: requests carrying a progressToken receive ordered notifications/progress
  events for read_graph, search_nodes, read_changes and find_nodes.
- Logging: protocol-era logging messages when the server reports notices.

## 11. HTTP server, auth, profiles, scopes and security (when served with --transport streamable-http)

Routes: /mcp (POST JSON-RPC, GET/DELETE for Streamable HTTP sessions), /metrics
(memory:read), POST /admin/reload (memory:admin).
Auth modes: off (loopback only unless explicitly allowed) and bearer (static
token or mode-0600 tokens file with per-token subjects, scopes and optional
expiry). Auth scopes: memory:read, memory:write, memory:admin. Profiles:
full, read-only, custom (profile and tools in the settings file, or
--profile/--tools on server-noonien), intersected with the token's scopes.
Authenticated non-loopback binds require TLS or an explicit trusted proxy. SIGHUP
or /admin/reload re-reads reloadable policy.

Settings: one versioned JSON file (version: 2, $NOONIEN_CONFIG_FILE or
$XDG_CONFIG_HOME/noonien/config.json, fallback ~/.config/noonien/config.json) is
the single runtime source; CLI operation flags win. Recognised v1 setting
environment variables (NOONIEN_*, NOONIEND_* and MEMORY_FILE_PATH) are migration
inputs only and are ignored once the JSON file exists. Scopes and encryption: scope in the
settings file selects the partition (default keeps the store root; named scopes live
under scopes/<name>/); non-default scopes require mTLS with a certificate URI SAN
grant (urn:noonien:scope:<name> or noonien://scope/<name>), and daemon.scopes lists
the scopes a daemon serves (a non-default daemon scope refuses startup without
mTLS). URI grants are an exact allowlist: with no URI grant the certificate
serves default only, while any grant serves only the listed scopes (list default
too when needed). keyFile
seals shards, checkpoints, state, config, blobs and daemon peer knowledge with
AES-256-GCM; a wrong key fails loudly and
noonien reseal seals a plaintext store or rotates it (set keyFile to the key and
pass the same path to --new-key-file to seal plaintext; after rotation put the
new key at the configured keyFile path or edit keyFile before restarting).
Per-scope quotas live in
config/quotas.json and report in memory://quota. Back up and restore with
noonien export --verify --with-blobs, noonien verify-backup and noonien restore;
erase with noonien forget (purge markers and acks propagate across the mesh). The CLI
(noonien help) documents every command.

## 12. Worked workflows

### Remember a fact and keep it current
1. create_entities [{ name: 'Ada', entityType: 'person', observations: [] }]
2. edit_memory { action: 'set_observations', entries: [{ entityName: 'Ada', key: 'role', value: 'analyst', source: 'team notes' }] }
3. Later: edit_memory { action: 'set_observations', entries: [{ entityName: 'Ada', key: 'role', value: 'lead' }] }
   (replaces the old role without needing its previous text).

### Find, cite and verify
1. find_memory { action: 'find_nodes', query: 'role Ada', includeExpired: false }
2. open_nodes { names: ['Ada'] }
3. find_memory { action: 'read_history', entityNames: ['Ada'] }
4. Read memory://knowledge-graph?meta=1 for metadata/versions, or
   memory://entity/Ada/versions for point-in-time history.

### Resolve a cross-machine conflict
1. find_memory { action: 'read_conflicts' }
2. Decide; decide_memory { elements: [{ entityName: 'Ada', content: 'role: lead', keep: true }] }
3. Verify with find_memory { action: 'read_conflicts' } (empty) and
   find_memory { action: 'read_history', entityNames: ['Ada'] }.

### Merge duplicates safely
1. open_nodes { names: [a, b] } to inspect both.
2. edit_memory { action: 'merge_entities', merges: [{ from: a, into: b }], dryRun: true }
3. Repeat without dryRun; the source becomes a canonical alias of the target.

### Watch changes
Subscribe to memory://changes?entity=Ada (legacy resources/subscribe or modern
subscriptions/listen); on notification call find_memory action read_changes with the
previous until as since and a fresh explicit until to fetch the exact half-open delta.
Also available: noonien export --verify --with-blobs, noonien verify-backup and
noonien restore for verified backups, and noonien forget for purge markers/acks.

## 13. Graph transfer, validation and legacy aliases

### export_graph
No inputs. Builds a portable versioned snapshot (format, formatVersion, exportedAt,
node, scope, graph, metadata, blobHashes, foldDigest) from the folded graph and
replicated metadata. Use read_graph for live graph content only; use the CLI
noonien export for files, verification and optional blob bodies.

### import_graph
Input: { source: { entities, relations } | snapshot, dryRun?, idempotencyKey? }.
A plain graph adds missing entities/relations (deduplicating observations and
skipping existing or endpoint-less relations); repeating adds nothing. A versioned
snapshot reconciles the graph and replicated metadata to the snapshot, which can
update an existing entity type or clear metadata; embedded blob bodies are refused
(use noonien restore). Returns mode, counts, and snapshot metadataReplayed or graph
skippedRelations. One atomic append; dryRun previews counts without writing.

### validate_memory
Input: { allowedEntityTypes?: string[], allowedRelationTypes?: string[] }.
Read-only structural check. Reports missing relation endpoints, duplicate
observations, dangling aliases, contested elements and missing attachment blobs.
Allowlists are exact, case-sensitive and non-empty; omit them for no constraint.
Returns { valid, issues, counts }.

### Deprecated aliases
The deprecated grouped names noonien_find, noonien_edit and noonien_decide and the flat
1.x/2.0 names (find_nodes, expand_nodes, read_conflicts, read_history, read_changes,
update_entities, update_observations, update_relations, set_observations,
merge_entities, attach_blob, resolve_conflict) stay callable but are never listed.
update_observations is available only through those legacy aliases; update_relations
is listed as edit_memory action update_relations. For new calls use delete_observations
+ add_observations or edit_memory structural actions. Legacy resolve_conflict is the
2.0 flat alias of decide_memory.

Use the CLI (noonien help, noonien help <command>) or the daemon (nooniend --help)
for administrative operations outside the MCP surface.
`
