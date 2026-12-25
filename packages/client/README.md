# `@sequico/noonien-htclient`

Typed client SDK for [`server-noonien`](https://github.com/sequico/server-noonien), covering the MCP
Streamable HTTP endpoint and in-process Node administration. The package lives in
[`packages/client`](https://github.com/sequico/server-noonien/tree/main/packages/client) and is
built by the repository's root `npm run build`.

## Install

```sh
npm install @sequico/noonien-htclient
```

`inProcessClient` and HTTP calls against `server-noonien` need the server package in the same
project (`server-noonien >= 2.0.0`).

## Usage

```ts
import { inProcessClient, NoonienHttpClient } from "@sequico/noonien-htclient"

const client = new NoonienHttpClient({
  url: "http://127.0.0.1:3001",
  token: process.env.NOONIEN_TOKEN,
})
await client.initialize()
const graph = await client.readGraph()

const admin = await inProcessClient()
const status = await admin.status()
```

- `NoonienHttpClient` speaks JSON-RPC to `/mcp`, keeps `mcp-session-id`, and accepts JSON or SSE
  replies.
- `inProcessClient(env?)` loads the core lazily for administrative operations that are not MCP
  tools: `export`, `restore`, `verifyBackup`, `repair`, `review`, `audit`,
  `status`, `quota` and `forget`.

Compatibility: `peerDependencies` requires `server-noonien >= 2.0.0`. Full API documentation:
[Standalone client SDK](https://github.com/sequico/server-noonien/blob/main/docs/extensions.md#standalone-client-sdk).

License: MPL-2.0.
