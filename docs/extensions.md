# Extensions and SDK

Build on the standalone typed client SDK for `server-noonien`. The storage backends are built in
(`file`, `s3`, `memory`) and search runs in-process with BM25, fuzzy fallback, filters and proximity.

## At a glance

| Extension point | Configuration                                              | Contract entry                         | Used by                                    |
| --------------- | ---------------------------------------------------------- | -------------------------------------- | ------------------------------------------ |
| Client SDK      | Standalone `@sequico/noonien-htclient` (`packages/client`) | `NoonienHttpClient`, `inProcessClient` | Applications driving MCP or administration |

## Standalone client SDK

The standalone `@sequico/noonien-htclient` package under `packages/client` lives outside the core
dependency graph and is published on npm under the `@sequico` scope:

```sh
npm install @sequico/noonien-htclient
```

- **`NoonienHttpClient`** — small typed JSON-RPC client for the Streamable HTTP
  endpoint (`/mcp`). Options `{ url, token?, headers?, fetch? }`; appends `/mcp`
  when omitted, keeps `mcp-session-id`, accepts JSON or SSE replies and sends
  `Authorization: Bearer <token>` when `token` is set. Methods: `initialize`,
  `callTool`, `readResource`, `readGraph`, `findNodes`, `filterNodes`,
  `openNodes`, `readHistory`, `readChanges`, `readConflicts`, `entityVersions`,
  `graphAsOf`, `diff`, `health`, `quota`.
- **`inProcessClient(env?)`** — Node-only handle for administrative operations
  that are not MCP tools: `export`, `restore`, `verifyBackup`, `repair`, `review`,
  `audit`, `status`, `quota`, `forget`.
  It loads the core lazily (from `dist/` or source in development).

```ts
import { NoonienHttpClient } from "@sequico/noonien-htclient"

const client = new NoonienHttpClient({
  url: "http://127.0.0.1:3001",
  token: process.env.SERVER_TOKEN,
})
await client.initialize()
const graph = await client.readGraph()
const found = await client.findNodes("redis port", { limit: 5 })
if (found.isError === true) {
  throw new Error(found.content[0]?.text ?? "find_nodes failed")
}
const rows = found.structuredContent?.entities ?? []
const direct = await client.callTool("noonien_find", {
  action: "find_nodes",
  query: "redis port",
  limit: 5,
})
```

### HTTP client behavior

- **Call `initialize()` first.** It opens the MCP session and sends
  `protocolVersion: "2025-06-18"`, empty capabilities and default client info
  `{ name: "@sequico/noonien-htclient", version }`; callers may pass their own
  `{ name, version }`.
- **`callTool(name, args?)` never throws on a tool failure.** It resolves to a
  `ToolResult<T>` (`{ content, structuredContent?, isError? }`), including when
  `isError: true`; inspect `isError` and `structuredContent`, or the text in
  `content`. It throws only on an HTTP error, a JSON-RPC error or a missing
  JSON-RPC result.
- **Typed helpers assume success.** `readGraph()` and `openNodes(names)` return
  `structuredContent` cast to `KnowledgeGraph` without checking `isError`;
  `findNodes(query, options?)` and `filterNodes(options)` both call
  `noonien_find` action `find_nodes` (the former adds the query text, the latter
  is filter-only) and return `ToolResult<SearchResult>`. `readHistory(entityNames?,
  options?)`, `readChanges(options)`, `readConflicts()` and `callTool` return
  raw `ToolResult` values, so check `isError` before using `structuredContent`.
  `entityVersions(name, { limit?, offset? })`, `graphAsOf(asOf)`, `diff(from, to?)`,
  `health()` and `quota()` read resources and return parsed results.
- **Stale session handling.** A non-2xx response throws
  `Error("noonien HTTP <status>: ...")`. On `404` when a session id was stored,
  the client clears its stored `mcp-session-id` before throwing, so the caller
  must call `initialize()` again rather than replaying the stale id.
- **`readResource(uri)` result parsing.** Reads `contents[0]`: when it has `text`,
  JSON bodies are parsed and returned as values and non-JSON text (such as
  `memory://guide`) is returned as a string; when it has no `text` (such as a
  `memory://blobs/{hash}` resource), the content object itself (`{ uri, mimeType,
  blob }`, with base64 `blob`) is returned.

### In-process client

`inProcessClient(env = process.env)` is Node-only. It lazily loads the core package
and exposes `graph` (the raw `MemoryGraph`), `env` and the administrative methods:

- `export(options?)` runs under the shared store lock. Options: `out?`, `keep?`
  (default `7` backups kept), `format?: "json" | "md"` (default `"json"`),
  `verify?`, `withBlobs?`, `dryRun?`. It returns the export result.
- `restore(file, options?: { dryRun?: boolean })` restores a snapshot file.
- `verifyBackup(file)` returns `{ ok, verified, digest?, reason? }`. A `.md` file
  returns `{ ok: false, verified: false, reason: "Markdown is not a restorable
  snapshot" }`; unreadable, malformed or failing snapshots also return
  `ok: false, verified: false` with a `reason`.
- `forget(targets, apply = false)` returns a plan by default
  (`{ dryRun: true, targets: parsed }`) without deleting anything; `apply: true`
  runs the purge under the shared store lock. Targets use `entity:<name>`,
  `observation:<entity>:<content>`, `key:<entity>:<key>`,
  `relation:<from>|<to>|<type>` or `content:<text>`.
- `repair()` repairs shards; `review(days?)` returns `{ days, items }`;
  `audit({ since?, session? })` returns the audit entries newest first;
  `status()` returns `{ health, scope, node }`; `quota()` returns the quota usage.

```ts
import { inProcessClient } from "@sequico/noonien-htclient"

const admin = await inProcessClient()
const status = await admin.status()
const exported = await admin.export({ out: "/var/backups/noonien", verify: true })
const backup = await admin.verifyBackup("/var/backups/noonien/latest.json")
const plan = await admin.forget(["entity:Ada"]) // default: plan only
await admin.forget(["entity:Ada"], true) // apply the purge
```

The standalone package has no runtime dependencies of its own; its
`peerDependencies` names `server-noonien >= 2.0.0` for HTTP calls and
`inProcessClient`. The core package's `s3` backend uses the optional
`@aws-sdk/client-s3` dependency, loaded lazily only when that backend is selected.
The package is built by an explicit `tsc` invocation in the main `npm run build`.
The package-level README is [`packages/client/README.md`](../packages/client/README.md).
