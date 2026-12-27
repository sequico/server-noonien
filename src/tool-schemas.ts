// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

// biome-ignore-all lint/style/useNamingConvention: tool names are snake_case protocol identifiers
import { z } from "zod"
import { isBlobHash } from "./blobs.js"
import { EntitySchema, KnowledgeGraphSchema, RelationSchema } from "./graph/types.js"
import { isIsoTimestamp } from "./iso.js"

/**
 * Tool input/output schemas, built once per process so a short-lived per-request
 * server (Streamable HTTP stateless serving) reuses the same Zod definitions
 * instead of rebuilding every schema for every request.
 */

/** An entity as a drop-in read returns it. */
const ReadEntitySchema = EntitySchema.extend({
  observationCount: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Total observations the entity holds; present only when observationLimit was given"),
})

/** The graph shape a drop-in read returns. */
const ReadGraphSchema = z.object({
  entities: z.array(ReadEntitySchema).describe("Entities matching the read, in name order"),
  relations: z
    .array(RelationSchema)
    .describe("Every relation touching a returned entity, including relations to other entities"),
})

/** The same optional inputs the official server's reads take. */
const ObservationLimitSchema = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe(
    "Return at most this many observations per entity (the first ones, in the order they were added) and add each entity's total as observationCount; 0 gives names, types and counts only. Omit to return every observation.",
  )

const EntityTypesSchema = z
  .array(z.string())
  .min(1)
  .optional()
  .describe(
    "Return only entities whose entityType is one of these (exact match), and only the relations that touch one of them. Omit to return every entity.",
  )

/** Common write controls accepted by every extension write action. */
const WriteDryRunSchema = z.boolean().optional().describe("Preview the result and write nothing")
const IdempotencyKeySchema = z
  .string()
  .min(1)
  .max(256)
  .optional()
  .describe(
    "Actor/scope-scoped idempotency key; retries with the same payload return the stored result, a different payload is refused",
  )
const BatchEntriesSchema = z
  .array(z.record(z.string(), z.unknown()))
  .min(1)
  .describe("Ordered write actions committed together as one transaction")
const BatchSchema = BatchEntriesSchema.optional()

const SuccessResultSchema = z.object({
  success: z
    .boolean()
    .describe("True when the call completed; missing names are reported in message"),
  message: z.string().describe("Human-readable summary with counts and any not-found names"),
})

const IsoTimestampSchema = z.string().refine(isIsoTimestamp, {
  message: "must be an ISO-8601 timestamp",
})

const BlobHashSchema = z.string().refine(isBlobHash, {
  message: "must be a 64-character lowercase hexadecimal SHA-256 hash",
})

const ResolveElementSchema = z.object({
  entityName: z
    .string()
    .optional()
    .describe("The entity that holds an observation; give it with content"),
  content: z.string().optional().describe("The observation content; give it with entityName"),
  from: z
    .string()
    .optional()
    .describe("The name where a relation starts; give it with to and relationType"),
  to: z
    .string()
    .optional()
    .describe("The name where a relation ends; give it with from and relationType"),
  relationType: z.string().optional().describe("The relation type; give it with from and to"),
  keep: z.boolean().describe("True to make the element stand, false to make it go"),
  version: z.string().optional().describe("Graph-version precondition: the element's version"),
})

const ResolveElementsSchema = z
  .array(ResolveElementSchema)
  .describe("One entry per element: an observation or a relation, and whether it stands")

const ResolveResultSchema = z.object({
  element: z.string().describe("Label of the settled observation or relation"),
  keep: z.boolean().describe("The requested final presence"),
  changed: z
    .boolean()
    .describe(
      "True when an operation was written (including the settle marker on a contested element that already stands as asked); false only when a non-contested element already stood as asked",
    ),
})

const ResolveResultsSchema = z
  .array(ResolveResultSchema)
  .describe("One entry per requested element, in request order")

/** Structural and vocabulary issue codes reported by validate_memory. */
export const VALIDATION_ISSUE_CODES = [
  "invalid_entity_type",
  "invalid_relation_type",
  "missing_relation_endpoint",
  "duplicate_observation",
  "dangling_alias",
  "conflict",
  "missing_blob",
] as const

export const TOOL_SCHEMAS = {
  create_entities: {
    inputSchema: z.object({
      entities: z
        .array(EntitySchema)
        .describe("The entities to create, each with its name, type and observations"),
    }),
    outputSchema: z.object({
      entities: z.array(EntitySchema).describe("The entities actually created"),
      skipped: z
        .array(z.string())
        .optional()
        .describe(
          "Requested names not created because they already existed or repeated in the call",
        ),
    }),
  },
  create_relations: {
    inputSchema: z.object({
      relations: z
        .array(RelationSchema)
        .describe("The relations to create, each with its from, to and relationType"),
    }),
    outputSchema: z.object({
      relations: z.array(RelationSchema).describe("The relations actually added"),
      skipped: z
        .array(RelationSchema)
        .optional()
        .describe("Requested relations not added because they already existed or repeated"),
    }),
  },
  add_observations: {
    inputSchema: z.object({
      observations: z
        .array(
          z.object({
            entityName: z.string().describe("The name of the entity to add the observations to"),
            contents: z.array(z.string()).describe("An array of observation contents to add"),
          }),
        )
        .describe("One entry per entity: the entity name and the contents to add"),
    }),
    outputSchema: z.object({
      results: z
        .array(
          z.object({
            entityName: z.string().describe("The entity named in the request"),
            addedObservations: z
              .array(z.string())
              .describe("Observation contents actually added (absent ones and duplicates skipped)"),
          }),
        )
        .describe("One entry per requested entity, in request order"),
    }),
  },
  update_entities: {
    inputSchema: z.object({
      entities: z
        .array(
          z.object({
            name: z.string().describe("The current name of the entity to update"),
            newName: z
              .string()
              .optional()
              .describe("The new name to rename the entity to; omit to keep the current name"),
            entityType: z
              .string()
              .optional()
              .describe("The new entity type; omit to keep the current type"),
            version: z
              .string()
              .optional()
              .describe("Graph-version precondition: the entity's version from a previous read"),
          }),
        )
        .describe("One entry per entity: the current name, and the new name and/or type"),
      dryRun: WriteDryRunSchema,
      idempotencyKey: IdempotencyKeySchema,
      batch: BatchSchema,
    }),
    outputSchema: z.object({
      results: z
        .array(
          z.object({
            name: z.string().describe("The current name supplied in the request"),
            renamedTo: z
              .string()
              .optional()
              .describe("The new name, present only when the entity was renamed"),
            entityType: z
              .string()
              .optional()
              .describe("The resulting entity type, present when the update succeeded"),
            updated: z
              .boolean()
              .describe("True when accepted; false when reported with a reason and left unchanged"),
            reason: z
              .string()
              .optional()
              .describe("Why the entity was not updated (missing name or existing target name)"),
          }),
        )
        .describe("One entry per requested entity, in request order"),
    }),
  },
  update_observations: {
    inputSchema: z.object({
      updates: z
        .array(
          z.object({
            entityName: z.string().describe("The name of the entity holding the observation"),
            oldContent: z.string().describe("The observation content to replace"),
            newContent: z.string().describe("The content to replace it with"),
            version: z
              .string()
              .optional()
              .describe("Graph-version precondition: the observation's version"),
          }),
        )
        .describe(
          "One entry per replacement: the entity, the content to replace and the new content",
        ),
      dryRun: WriteDryRunSchema,
      idempotencyKey: IdempotencyKeySchema,
      batch: BatchSchema,
    }),
    outputSchema: z.object({
      results: z
        .array(
          z.object({
            entityName: z.string().describe("The entity named in the replacement"),
            oldContent: z.string().describe("The content that was to be replaced"),
            newContent: z.string().describe("The replacement content"),
            updated: z
              .boolean()
              .describe("True when accepted; false when reported with a reason and left unchanged"),
            reason: z
              .string()
              .optional()
              .describe("Why the replacement was not applied (missing entity or content)"),
          }),
        )
        .describe("One entry per requested replacement, in request order"),
    }),
  },
  update_relations: {
    inputSchema: z.object({
      relations: z
        .array(
          z.object({
            from: z.string().describe("The name of the entity where the relation starts"),
            to: z.string().describe("The name of the entity where the relation ends"),
            relationType: z.string().describe("The type of the relation"),
            newFrom: z
              .string()
              .optional()
              .describe("The new start entity; omit to keep the current one"),
            newTo: z
              .string()
              .optional()
              .describe("The new end entity; omit to keep the current one"),
            newRelationType: z
              .string()
              .optional()
              .describe("The new relation type; omit to keep the current one"),
            version: z
              .string()
              .optional()
              .describe("Graph-version precondition: the relation's version"),
          }),
        )
        .describe("One entry per relation: its current from/to/relationType and the new values"),
      dryRun: WriteDryRunSchema,
      idempotencyKey: IdempotencyKeySchema,
      batch: BatchSchema,
    }),
    outputSchema: z.object({
      results: z
        .array(
          z.object({
            from: z.string().describe("The relation's starting entity (current value)"),
            to: z.string().describe("The relation's ending entity (current value)"),
            relationType: z.string().describe("The relation's current type"),
            updated: z
              .boolean()
              .describe("True when accepted; false when reported with a reason and left unchanged"),
            reason: z
              .string()
              .optional()
              .describe("Why the relation was not updated (missing relation or endpoint)"),
          }),
        )
        .describe("One entry per requested relation, in request order"),
    }),
  },
  merge_entities: {
    inputSchema: z.object({
      merges: z
        .array(
          z.object({
            from: z.string().describe("The name of the entity to merge in and delete"),
            into: z.string().describe("The name of the entity it is merged into"),
            fromVersion: z
              .string()
              .optional()
              .describe("Graph-version precondition for the source"),
            intoVersion: z
              .string()
              .optional()
              .describe("Graph-version precondition for the target"),
          }),
        )
        .describe(
          "One entry per merge: the entity to absorb and delete, and the entity it merges into",
        ),
      dryRun: WriteDryRunSchema,
      idempotencyKey: IdempotencyKeySchema,
      batch: BatchSchema,
    }),
    outputSchema: z.object({
      results: z
        .array(
          z.object({
            from: z.string().describe("The entity absorbed and deleted"),
            into: z.string().describe("The target entity that keeps its name"),
            merged: z
              .boolean()
              .describe("True when the merge is applicable; false when refused with a reason"),
            reason: z
              .string()
              .optional()
              .describe("Why the merge was refused (same entity or a missing endpoint)"),
            observationsJoined: z
              .number()
              .int()
              .optional()
              .describe(
                "Observations the target gains; present on an applicable merge, dry run included",
              ),
            relationsRepointed: z
              .number()
              .int()
              .optional()
              .describe(
                "Relations repointed to the target; present on an applicable merge, dry run included",
              ),
            removedName: z
              .string()
              .optional()
              .describe("The name that disappears; present on an applicable merge"),
            applied: z
              .boolean()
              .optional()
              .describe("False for a dry run and for refused entries; true when written"),
          }),
        )
        .describe("One entry per requested merge, in request order"),
    }),
  },
  delete_entities: {
    inputSchema: z.object({
      entityNames: z.array(z.string()).describe("An array of entity names to delete"),
    }),
    outputSchema: SuccessResultSchema,
  },
  delete_observations: {
    inputSchema: z.object({
      deletions: z
        .array(
          z.object({
            entityName: z.string().describe("The name of the entity containing the observations"),
            observations: z.array(z.string()).describe("An array of observations to delete"),
          }),
        )
        .describe("One entry per entity: the entity name and the contents to delete"),
    }),
    outputSchema: SuccessResultSchema,
  },
  delete_relations: {
    inputSchema: z.object({
      relations: z.array(RelationSchema).describe("An array of relations to delete"),
    }),
    outputSchema: SuccessResultSchema,
  },
  read_graph: {
    inputSchema: z.object({
      entityTypes: EntityTypesSchema,
      observationLimit: ObservationLimitSchema,
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("The most entities to return; omit for all of them"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("How many entities to skip before the page; omit for none"),
    }),
    outputSchema: ReadGraphSchema,
  },
  search_nodes: {
    inputSchema: z.object({
      query: z
        .string()
        .max(2048)
        .describe("The search query to match against entity names, types, and observation content"),
      entityType: z
        .string()
        .optional()
        .describe("Only entities of this exact type; omit to match every type"),
      observationLimit: ObservationLimitSchema,
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("The most entities to return; omit for all of them"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("How many matches to skip before the page; omit for none"),
    }),
    outputSchema: ReadGraphSchema,
  },
  open_nodes: {
    inputSchema: z.object({
      names: z.array(z.string()).describe("An array of entity names to retrieve"),
      observationLimit: ObservationLimitSchema,
    }),
    outputSchema: ReadGraphSchema,
  },
  read_conflicts: {
    inputSchema: z.object({}),
    outputSchema: z.object({
      conflicts: z
        .array(
          z.object({
            element: z.string().describe("The contested entity, observation or relation label"),
            authors: z
              .array(
                z.object({
                  node: z.string().describe("The authoring node id"),
                  ts: z.string().describe("Timestamp of that author's latest operation"),
                  value: z.string().describe("What the author left (content, type or '(deleted)')"),
                }),
              )
              .describe("One entry per author that wrote the element"),
            operations: z
              .number()
              .int()
              .describe("Total operations in the element's contested group"),
          }),
        )
        .describe("Elements written by more than one author"),
      idempotencyConflicts: z
        .array(
          z.object({
            key: z.string().describe("The shared idempotency key"),
            actor: z.string().describe("Actor identity the key is scoped to"),
            scope: z.string().describe("Scope the key is scoped to"),
            canonical: z
              .object({
                node: z.string().describe("Node of the winning transaction"),
                txId: z.string().describe("Winning transaction id"),
                requestHash: z.string().describe("Request payload hash of the winner"),
                opId: z.string().describe("First operation id of the winning transaction"),
              })
              .describe("The canonical record that won"),
            losing: z
              .array(
                z.object({
                  node: z.string().describe("Node of a losing transaction"),
                  txId: z.string().describe("Losing transaction id"),
                  requestHash: z.string().describe("Request payload hash of the loser"),
                  opIds: z.array(z.string()).describe("Operation ids of the losing transaction"),
                }),
              )
              .describe("Concurrent transactions that lost to the canonical record"),
          }),
        )
        .optional()
        .describe("Same-key concurrent writes from different nodes; absent when none"),
    }),
  },
  read_changes: {
    inputSchema: z.object({
      since: IsoTimestampSchema.optional().describe(
        "The ISO-8601 moment to read after; omit it for the last five minutes, or pass the moment a previous call returned to continue where that call stopped",
      ),
      until: IsoTimestampSchema.optional().describe(
        "The ISO-8601 upper edge of an explicit window; with both since and until, the window is the HLC-physical half-open (since, until] with no five-minute overlap and the response reports the exact normalized cursors; with until alone, since defaults to five minutes before until",
      ),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("The most entities to return; omit for all of them"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("How many entities to skip before the page; omit for none"),
    }),
    outputSchema: KnowledgeGraphSchema.extend({
      since: z.string().describe("Normalized lower edge of the window used"),
      until: z.string().describe("Normalized upper edge / continuation cursor"),
      deleted: z
        .array(z.string())
        .describe("Names deleted in the window that the current fold no longer holds"),
    }),
  },
  find_nodes: {
    inputSchema: z.object({
      query: z
        .string()
        .max(2048)
        .optional()
        .describe("The words to look for; omit when filters alone select entities"),
      entityType: z
        .string()
        .optional()
        .describe("Keep only entities of exactly this type; omit to match every type"),
      key: z
        .string()
        .optional()
        .describe("Keep entities that hold an observation of this key (key or key: value)"),
      value: z
        .string()
        .optional()
        .describe("With key, the key's current value; without key, the exact observation content"),
      relatedTo: z.string().optional().describe("Keep entities related to this entity name"),
      relationType: z
        .string()
        .optional()
        .describe("With relatedTo, keep only relations of this type"),
      updatedSince: z
        .string()
        .optional()
        .describe(
          "Keep entities touched by any operation (metadata included) since this ISO-8601 moment",
        ),
      sort: z
        .enum(["relevance", "recent"])
        .optional()
        .describe("Order results by relevance (default) or by newest touching operation first"),
      depth: z
        .number()
        .int()
        .min(0)
        .max(5)
        .optional()
        .describe("Include graph neighbours up to this many hops of a strong match (default 0)"),
      includeExpired: z
        .boolean()
        .optional()
        .describe("Whether expired observations are shown (default true)"),
      resolveAliases: z
        .boolean()
        .optional()
        .describe("Resolve canonical aliases in the query and filters (default off)"),
      asOf: z.string().optional().describe("Search the graph as it stood at this ISO-8601 cut"),
      includeDeleted: z
        .boolean()
        .optional()
        .describe("Also match deleted or replaced history retained in the log"),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("The most entities to return; omit for all of them"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("How many ranked results to skip before the page; omit for none"),
      observationLimit: ObservationLimitSchema,
      snippets: z
        .boolean()
        .optional()
        .describe(
          "Add a `snippets` map per entity from each returned observation to a short excerpt around its first query match",
        ),
    }),
    outputSchema: z.object({
      entities: z
        .array(
          EntitySchema.extend({
            observationCount: z
              .number()
              .int()
              .min(0)
              .optional()
              .describe(
                "Total matching observations before observationLimit; present only when observationLimit was given",
              ),
            snippets: z
              .record(z.string(), z.string())
              .optional()
              .describe(
                "Excerpts around the first query match, keyed by returned observation content",
              ),
            state: z
              .string()
              .optional()
              .describe("Historical search only: 'current', 'historical' or 'deleted'"),
            version: z.string().optional().describe("Current graph version of the entity"),
            node: z
              .string()
              .optional()
              .describe("Historical search only: node of the newest touching operation"),
            ts: z
              .string()
              .optional()
              .describe("Historical search only: timestamp of the newest touching operation"),
            actor: z
              .unknown()
              .optional()
              .describe("Historical search only: actor of the newest touching operation"),
            updatedAt: z.string().optional().describe("Timestamp of the newest touching operation"),
            changedBy: z
              .string()
              .optional()
              .describe("Node that authored the newest touching operation"),
          }),
        )
        .describe("Matching entities, in ranked order for the page returned"),
      relations: z.array(RelationSchema).describe("Every relation touching a returned entity"),
      count: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Total matches before limit/offset paging"),
      truncated: z
        .boolean()
        .optional()
        .describe("True when a work budget truncated the result set"),
      historicalLimit: z
        .string()
        .optional()
        .describe("Present for historical searches: which retained-log view was searched"),
      scores: z
        .record(
          z.string(),
          z.object({
            bm25: z.number().optional().describe("BM25 component (0 when no query text)"),
            fuzzy: z
              .number()
              .optional()
              .describe("Trigram fallback component when BM25 found nothing"),
            proximity: z.number().optional().describe("Graph-proximity boost component"),
          }),
        )
        .optional()
        .describe("Per-entity score components keyed by entity name"),
      scoring: z
        .object({
          bm25: z.boolean().describe("True when BM25 scoring ran"),
          fuzzy: z
            .boolean()
            .optional()
            .describe("True when the bounded trigram fallback scored the results"),
          proximity: z.boolean().describe("True when graph proximity was applied"),
        })
        .optional()
        .describe("Which scoring components were active for this search"),
    }),
  },
  expand_nodes: {
    inputSchema: z.object({
      names: z.array(z.string()).describe("The entities to start from"),
      depth: z
        .number()
        .int()
        .min(1)
        .max(5)
        .optional()
        .describe("How many hops to walk, 1 by default and at most 5"),
      limit: z
        .number()
        .int()
        .min(1)
        .optional()
        .describe("The most entities to return, 200 by default"),
      resolveAliases: z
        .boolean()
        .optional()
        .describe("Resolve canonical aliases in the starting names (default off)"),
      relationTypes: z
        .array(z.string())
        .optional()
        .describe("Only traverse and return relations of these types; omit for every type"),
    }),
    outputSchema: z.object({
      entities: z
        .array(
          EntitySchema.extend({
            version: z.string().optional().describe("Current graph version of the entity"),
          }),
        )
        .describe(
          "Every entity within depth hops, in name order; when limit binds, the farthest frontier is left out",
        ),
      relations: z.array(RelationSchema).describe("Every relation touching a returned entity"),
      truncated: z
        .boolean()
        .describe("True when limit stopped the walk and the farthest entities were left out"),
    }),
  },
  resolve_conflict: {
    inputSchema: z.object({
      elements: ResolveElementsSchema,
      dryRun: WriteDryRunSchema,
      idempotencyKey: IdempotencyKeySchema,
      batch: BatchSchema,
    }),
    outputSchema: z.object({
      results: ResolveResultsSchema,
    }),
  },
  decide_memory: {
    inputSchema: z.object({
      elements: ResolveElementsSchema,
      dryRun: WriteDryRunSchema,
      idempotencyKey: IdempotencyKeySchema,
    }),
    outputSchema: z.object({
      results: ResolveResultsSchema,
      dryRun: z.boolean().optional().describe("Present and true for a dry run"),
    }),
  },
  import_graph: {
    inputSchema: z.object({
      source: z
        .union([KnowledgeGraphSchema, z.record(z.string(), z.unknown())])
        .describe(
          "A plain knowledge graph ({ entities, relations }) or a versioned snapshot produced by export_graph",
        ),
      dryRun: WriteDryRunSchema,
      idempotencyKey: IdempotencyKeySchema,
    }),
    outputSchema: z.object({
      mode: z
        .enum(["graph", "snapshot"])
        .describe("Whether the source was a plain graph or a versioned snapshot"),
      entitiesCreated: z.number().int().min(0).describe("New entities added to the graph"),
      observationsAdded: z.number().int().min(0).describe("New observations added to entities"),
      relationsCreated: z.number().int().min(0).describe("New relations added to the graph"),
      metadataReplayed: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("Snapshot mode only: metadata records replayed"),
      skippedRelations: z
        .object({
          missingEndpoint: z
            .number()
            .int()
            .min(0)
            .describe("Relations skipped because an endpoint was not present"),
          existing: z
            .number()
            .int()
            .min(0)
            .describe("Relations skipped because they were already present or repeated"),
        })
        .optional()
        .describe("Graph mode only: relations that were not added, by reason"),
      missingBlobs: z
        .array(z.string())
        .optional()
        .describe("Snapshot mode only: attachment blob hashes missing from this store"),
      skipped: z
        .array(z.string())
        .optional()
        .describe("Snapshot mode only: entries skipped while replaying the snapshot"),
    }),
  },
  export_graph: {
    inputSchema: z.object({}),
    outputSchema: z.object({
      format: z.string().describe("Snapshot format identifier, noonien-snapshot"),
      formatVersion: z.number().int().min(1).describe("Snapshot format version"),
      exportedAt: z.string().describe("ISO-8601 instant the snapshot was built"),
      node: z.string().optional().describe("Node that produced the snapshot, when known"),
      scope: z.string().optional().describe("Scope the snapshot was built from"),
      graph: KnowledgeGraphSchema.describe("The folded graph at export time"),
      metadata: z
        .record(z.string(), z.unknown())
        .describe("Replicated metadata side maps included in the snapshot"),
      blobHashes: z
        .array(z.string())
        .optional()
        .describe("Attachment blob hashes referenced by the graph"),
      foldDigest: z.string().optional().describe("Normalized logical fold digest"),
    }),
  },
  validate_memory: {
    inputSchema: z.object({
      allowedEntityTypes: z
        .array(z.string())
        .min(1)
        .optional()
        .describe(
          "Optional allowlist: entities whose entityType is not listed are reported as invalid_entity_type",
        ),
      allowedRelationTypes: z
        .array(z.string())
        .min(1)
        .optional()
        .describe(
          "Optional allowlist: relations whose relationType is not listed are reported as invalid_relation_type",
        ),
    }),
    outputSchema: z.object({
      valid: z.boolean().describe("True when no issues were found"),
      issues: z
        .array(
          z.object({
            code: z.enum(VALIDATION_ISSUE_CODES).describe("Issue category"),
            element: z.string().describe("Entity, relation, alias or blob hash the issue is about"),
            message: z.string().describe("What is wrong with the element"),
          }),
        )
        .describe("All detected issues, in check order"),
      counts: z
        .object({
          entities: z.number().int().min(0).describe("Entities in the folded graph"),
          observations: z.number().int().min(0).describe("Observations across all entities"),
          relations: z.number().int().min(0).describe("Relations in the folded graph"),
        })
        .describe("Folded graph counts used for validation"),
    }),
  },
  read_history: {
    inputSchema: z.object({
      entityNames: z
        .array(z.string())
        .optional()
        .describe(
          "The entities to trace; a relation counts under both of its endpoints; omit with content or key to trace across all entities",
        ),
      content: z
        .string()
        .optional()
        .describe("Only operations on observations with exactly this content"),
      key: z
        .string()
        .optional()
        .describe("Only operations on observations whose key token (text before ': ') is this"),
      since: IsoTimestampSchema.optional().describe(
        "Only operations at or after this ISO-8601 moment (HLC-physical)",
      ),
      until: IsoTimestampSchema.optional().describe(
        "Only operations at or before this ISO-8601 moment (HLC-physical)",
      ),
      limit: z
        .number()
        .int()
        .min(1)
        .max(500)
        .optional()
        .describe("The most operations to return, 50 by default and at most 500"),
      offset: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("How many operations to skip before the page; omit for none"),
      session: z.string().optional().describe("Only operations authored in this operation session"),
    }),
    outputSchema: z.object({
      entries: z
        .array(
          z.object({
            entityName: z.string().describe("The matched entity name"),
            ts: z.string().describe("Operation timestamp"),
            node: z.string().describe("Node that authored the operation"),
            kind: z.string().describe("Operation type"),
            detail: z.string().describe("What the operation wrote, as one readable line"),
            actor: z
              .object({
                kind: z.enum(["http", "stdio", "cli"]).describe("Actor kind"),
                subject: z.string().optional().describe("Authenticated subject, when known"),
                client: z
                  .object({
                    name: z.string().describe("Client name"),
                    version: z.string().describe("Client version"),
                  })
                  .optional()
                  .describe("Advisory stdio client info, when supplied"),
                transport: z.string().optional().describe("Transport or host label"),
                advisory: z
                  .boolean()
                  .optional()
                  .describe("True when the actor is self-declared (stdio), not authenticated"),
              })
              .optional()
              .describe("Authoring actor recorded on the operation"),
            session: z.string().optional().describe("Operation session id, when stamped"),
          }),
        )
        .describe("Matching operations, newest first"),
    }),
  },
  set_observations: {
    inputSchema: z.object({
      entries: z
        .array(
          z.object({
            entityName: z.string().describe("The entity that holds the fact"),
            key: z
              .string()
              .describe("The name of the fact, matched at the start of an observation"),
            value: z.string().describe("What the fact is now"),
            source: z
              .string()
              .optional()
              .describe("Optional declared origin of the fact (a URL or the name it came from)"),
            expiresAt: IsoTimestampSchema.optional().describe(
              "Optional TTL instant: expired facts are flagged, not deleted by default",
            ),
            confirm: z
              .boolean()
              .optional()
              .describe("Confirm an unchanged value without rewriting it (records freshness)"),
            version: z
              .string()
              .optional()
              .describe("Graph-version precondition: the newest version of this key"),
          }),
        )
        .describe("One entry per fact"),
      dryRun: WriteDryRunSchema,
      idempotencyKey: IdempotencyKeySchema,
      batch: BatchSchema,
    }),
    outputSchema: z.object({
      results: z
        .array(
          z.object({
            entityName: z.string().describe("The entity holding the fact"),
            key: z.string().describe("The fact key"),
            content: z.string().describe("The written 'key: value' content"),
            action: z
              .enum(["added", "replaced", "unchanged"])
              .describe("Whether the key was new, its value changed, or it already held this one"),
            confirmed: z
              .boolean()
              .optional()
              .describe("True when an unchanged value was confirmed"),
            metadataUpdated: z
              .boolean()
              .optional()
              .describe("True when metadata was written for an unchanged value"),
          }),
        )
        .describe("One entry per requested fact, in request order"),
    }),
  },
  attach_blob: {
    inputSchema: z.object({
      entityName: z.string().describe("The entity holding the observation"),
      content: z.string().describe("The exact observation content to attach to"),
      data: z.string().optional().describe("Base64 contents to store"),
      hash: BlobHashSchema.optional().describe("Hash of an already stored blob"),
      mime: z.string().optional().describe("MIME type (required with data)"),
      name: z.string().optional().describe("Optional display name"),
      dryRun: WriteDryRunSchema,
      idempotencyKey: IdempotencyKeySchema,
      batch: BatchSchema,
    }),
    outputSchema: z.object({
      hash: z.string().describe("Content-addressed SHA-256 hash of the blob"),
      mime: z.string().describe("MIME type stored for the blob"),
      size: z.number().int().min(0).describe("Blob size in bytes"),
      name: z.string().optional().describe("Optional display name"),
    }),
  },
  delete_blob: {
    inputSchema: z.object({
      hash: BlobHashSchema.describe("Content-addressed SHA-256 hash of the blob to delete"),
      entityName: z
        .string()
        .optional()
        .describe(
          "Optional entity whose attachment to this blob should be removed; give it with content to detach only that link",
        ),
      content: z
        .string()
        .optional()
        .describe(
          "Observation content whose attachment to this blob should be removed; required with entityName",
        ),
      dryRun: WriteDryRunSchema,
      idempotencyKey: IdempotencyKeySchema,
      batch: BatchSchema,
    }),
    outputSchema: z.object({
      hash: z.string().describe("SHA-256 hash of the targeted blob"),
      detached: z
        .array(
          z.object({
            entityName: z.string().describe("Entity whose observation attachment was removed"),
            content: z.string().describe("Observation content whose attachment was removed"),
          }),
        )
        .describe("Attachment links removed from the graph metadata"),
      remainingReferences: z
        .number()
        .int()
        .min(0)
        .describe("Visible attachment links still referencing this hash after the call"),
      blobDeleted: z
        .boolean()
        .describe(
          "True when stored blob bytes were deleted by this call; false when still referenced, already absent, or dryRun",
        ),
    }),
  },
} as const

export function toolSchemaFor(name: string): {
  readonly inputSchema: unknown
  readonly outputSchema: unknown
} {
  const schema = (TOOL_SCHEMAS as Record<string, unknown>)[name]
  if (schema === undefined) {
    throw new Error(`no schema registered for tool ${JSON.stringify(name)}`)
  }
  return schema as { readonly inputSchema: unknown; readonly outputSchema: unknown }
}
