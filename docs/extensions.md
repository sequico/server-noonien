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
  token: process.env.NOONIEN_TOKEN,
})
await client.initialize()
const graph = await client.readGraph()
const found = await client.callTool("noonien_find", {
  action: "find_nodes",
  query: "redis port",
  limit: 5,
})
```

The package is built by an explicit `tsc` invocation in the main `npm run build` and has no
runtime dependency on core; its `peerDependencies` names `server-noonien >= 2.0.0`. The
package-level README is [`packages/client/README.md`](../packages/client/README.md).
