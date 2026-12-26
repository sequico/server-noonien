# `@sequico/noonien-htclient`

Typed client SDK for [`server-noonien`](https://github.com/sequico/server-noonien), covering the MCP
Streamable HTTP endpoint and in-process Node administration. It is an optional add-on for
applications that drive the server through code; the server itself does not depend on it. The
package lives in
[`packages/client`](https://github.com/sequico/server-noonien/tree/main/packages/client) and is
built by the repository's root `npm run build`.

## Install

```sh
npm install @sequico/noonien-htclient
```

`packages/client/package.json` declares `peerDependencies` on `server-noonien >= 2.0.0`.
`inProcessClient` imports the core from an installed `server-noonien` (or from the repository source
in development), so it needs `server-noonien >= 2.0.0` in the same project.
`NoonienHttpClient` only talks to a running Streamable HTTP endpoint over `fetch`; it does not
import the core. Node.js `>= 24` is required.

## Usage

```ts
import { inProcessClient, NoonienHttpClient } from "@sequico/noonien-htclient"

const client = new NoonienHttpClient({
  url: "http://127.0.0.1:3001",
  // Application-owned environment variable; not a server setting.
  token: process.env.SERVER_TOKEN,
})
await client.initialize()
const graph = await client.readGraph()
const guide = await client.readResource<string>("memory://guide")

const result = await client.callTool("noonien_find", {
  action: "find_nodes",
  query: "redis port",
  limit: 5,
})
if (result.isError === true) {
  throw new Error("tool call failed")
}
const found = result.structuredContent

const admin = await inProcessClient()
const status = await admin.status()
```

### `NoonienHttpClient`

- Options are `{ url, token?, headers?, fetch? }`. The client appends `/mcp` when the URL does not
  already end with it, sends `Authorization: Bearer <token>` when `token` is set, accepts JSON or
  SSE replies and keeps the `mcp-session-id` response header on later requests.
- Call `initialize(client?)` once before tool or resource calls. It sends protocol version
  `"2025-06-18"` with the given client info (or the package name and version); `callTool`,
  `readResource` and the typed helpers do not initialize automatically. HTTP non-OK responses and
  JSON-RPC error envelopes throw.
- If the server restarts, a request returns HTTP `404`: the client clears its stored session id but
  still throws `Error("noonien HTTP 404: ...")`. The caller must call `initialize()` again to open a
  new session before retrying.
- `callTool<T>(name, args?)` performs `tools/call` and returns the MCP `ToolResult<T>`
  (`content`, optional `structuredContent`, optional `isError`). A tool error sets `isError: true`
  and is returned, not thrown; transport, HTTP and JSON-RPC errors throw. Check `isError` before
  trusting `structuredContent`.
- `readResource<T>(uri)` reads one resource, parses its first text content as JSON when possible
  and otherwise returns the text; missing contents throws.
- Typed helpers assume success: `readGraph()` and `openNodes()` cast `structuredContent` to
  `KnowledgeGraph`; `findNodes`, `filterNodes`, `readHistory`, `readChanges` and `readConflicts`
  return `ToolResult<...>` (inspect `isError`); `entityVersions`, `graphAsOf`, `diff`, `health` and
  `quota` return parsed resource bodies. They are available as `readGraph`, `findNodes`,
  `filterNodes`, `openNodes`, `readHistory`, `readChanges`, `readConflicts`, `entityVersions`,
  `graphAsOf`, `diff`, `health` and `quota`.

### `inProcessClient`

`inProcessClient(env?)` is Node-only and loads the core lazily from `server-noonien/dist` or the
repository source in development. `env` defaults to `process.env` and uses the same settings file
resolution as the server (`NOONIEN_CONFIG_FILE` or `config.json`; v1 environment variables are
ignored once the v2 JSON exists). It returns `graph` (the raw core graph), `env` and these
administrative methods:

```ts
const admin = await inProcessClient()
const plan = await admin.forget(["entity:Ada"]) // dry run: { dryRun: true, targets: [...] }
const applied = await admin.forget(["entity:Ada"], true) // pass true to write
const exported = await admin.export({ out: "~/noonien-backups", keep: 7, verify: true })
const checked = await admin.verifyBackup("/path/to/backup.json")
const status = await admin.status() // { health, scope, node }
```

- `export(options?)` runs under the shared store lock; `keep` defaults to `7` (`0` keeps every
  snapshot), `format` defaults to `"json"`, and `verify`, `dryRun` and `withBlobs` default to
  `false`. `verify` applies to JSON snapshots, not Markdown.
- `restore(file, { dryRun? })` restores a versioned snapshot.
- `verifyBackup(file)` returns `{ ok, verified, digest?, reason? }`. A `.md` file is refused with
  `{ ok: false, verified: false, reason: "Markdown is not a restorable snapshot" }`, and parse or
  verification failures are reported in `reason` instead of throwing.
- `forget(targets, apply?)` defaults to `apply = false` and returns the plan
  `{ dryRun: true, targets }`; pass `true` to apply verified deletion under the shared store lock.
- `review(days?)`, `repair()`, `audit({ since?, session? })` (returns the audit entries),
  `status()`, `quota()` and `export`/`restore` cover the remaining administration operations; see
  the full API documentation linked below.

Compatibility: `peerDependencies` requires `server-noonien >= 2.0.0` and `engines.node` requires
Node.js `>= 24`. Full API documentation:
[Standalone client SDK](https://github.com/sequico/server-noonien/blob/main/docs/extensions.md#standalone-client-sdk).

License: MPL-2.0.
