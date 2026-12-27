# Authentication and tool profiles

Secure the HTTP transport and limit what an agent can do. Stdio needs no HTTP auth: the MCP
client already runs the process under the local user account.

## At a glance

| Need                            | Setting                                                                   |
| ------------------------------- | ------------------------------------------------------------------------- |
| No auth on loopback (default)   | `auth.mode: "off"`, default bind `127.0.0.1:3001`                         |
| One operator token              | `auth.mode: "bearer"`, `auth.token: "<token>"`                            |
| Multiple tokens, scopes, expiry | `auth.mode: "bearer"`, `auth.tokensFile: "~/.config/noonien/tokens.json"` |
| Read-only deployment            | `profile: "read-only"`                                                    |
| Exact tool list                 | `profile: "custom"`, `tools: ["read_graph", "find_memory"]`               |
| Apply a changed config file     | `SIGHUP` or `POST /admin/reload` with `memory:admin`                      |

These are fields of the single v2 settings file (config.json); see
[Configuration](configuration.md) for the file location, full precedence and reloadable subset.
`server-noonien --config <path>`, `--profile` and `--tools` override the file for that process.
The v1 `NOONIEN_*` environment variables are migration inputs only: on the first v2 start they are
written into the settings file (config.json) and ignored afterwards.

**Scopes authorize, profiles expose**: effective tools are
`tools(profile) ∩ tools(token.scopes)`. The three scopes are `memory:read` (read tools, resources,
metrics), `memory:write` (write tools) and `memory:admin` (admin routes and profile reload).

## Transports, auth and exposure

`server-noonien --transport streamable-http` serves `/mcp` on `127.0.0.1:3001` by default. It
serves both protocol eras: the legacy era through per-session Streamable HTTP transports and the
modern era (protocol revision `2026-07-28`) through the SDK handler. Foreign browser origins are
refused with `403`; no CORS headers are sent. Request bodies larger than the configured payload
limit are answered `413`.

**Host header**: every request must carry a `Host` matching the bound host or an allowed-origin
hostname; an absent or invalid `Host` is refused with `403`. A wildcard bind (`0.0.0.0`/`::`)
accepts only IPv4 or bracketed IPv6 literal hosts, never arbitrary DNS names; a loopback bind
(`127.0.0.1`, `localhost`, `::1`) also accepts `localhost`, `127.0.0.1` and `::1`/`[::1]`, and
`http.allowedOrigins` adds its hostnames. This prevents a DNS-rebinding page from reaching the
port through a foreign name.

| `auth.mode`     | Behaviour                                                                                                               |
| --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `off` (default) | No authentication; loopback trusts any local process; non-loopback binds are refused unless `http.allowInsecure: true`. |
| `bearer`        | Static bearer tokens from `auth.token` and/or `auth.tokensFile`; calls need `Authorization: Bearer <token>`.            |

Exact exposure and transport rules:

- **`auth.mode: off` on loopback** trusts local processes that can reach the loopback port: the
  caller gets the anonymous subject with all three scopes (`memory:read`, `memory:write`,
  `memory:admin`), so every tool allowed by the profile, all graph data and memory resources,
  `/metrics` and `POST /admin/reload` are reachable without credentials. The Host and origin checks
  do not authenticate local processes.
- **`auth.mode: off` with `http.allowInsecure: true` on a non-loopback host** exposes all tools,
  graph data, memory resources, read/write/admin routes, `/metrics` and `POST /admin/reload`
  without authentication to anyone who can reach the port. Never use it on a shared network.
- **`auth.mode: bearer`** refuses a non-loopback plain HTTP bind unless `http.tls.cert`/`http.tls.key`
  (with optional `http.tls.ca`, `http.tls.minVersion`, `http.tls.ciphers`) configure TLS or
  `http.behindProxy: true` declares a TLS-terminating proxy. `http.allowInsecure` does not relax
  bearer mode.
- **`http.behindProxy: true`** makes the origin accept bearer-authenticated plain HTTP: tokens sent
  by clients over the proxy's TLS are forwarded from proxy to origin over plain HTTP, and the
  proxy's identity is not verified. Keep the origin port on a private segment or firewall so only
  the proxy can reach it.
- **TLS and mTLS**: HTTP bearer tokens travel only on TLS unless `behindProxy` is set. The
  replication daemon authenticates peers only with mTLS (`daemon.tls.cert`/`key`/`ca` and
  `daemon.tls.requireClient: true`); a non-default daemon scope requires mTLS at startup, and
  `requireClient: false` encrypts without authenticating (any client can push any node's shard and
  `revoked`/`departed` have no effect). Scope certificate grants and mTLS details are in
  [`scopes.md`](scopes.md).

## Static bearer tokens

- `auth.token` is one convenience token with subject `operator` and all three scopes. It resolves
  `file:<path>` (mode-`0600` file, trimmed contents) and `keyring:<name>` references through the
  shared secret resolver; any other value is literal. Put a scoped token in `auth.tokensFile` for
  anything beyond a single operator token.
- `auth.tokensFile` points to a JSON array (or `{ "tokens": [...] }`) whose entries carry `id`,
  `tokenHash` (SHA-256 hex of the raw token, e.g. from `printf '%s' "$TOKEN" | sha256sum`),
  `subject`, `scopes` and optional `expiresAt`. The file must be mode `0600`; its stat fingerprint
  is checked when a request authenticates, so editing it (adding or revoking a token) takes effect
  without a restart or explicit reload. Example:

  ```json
  {
    "tokens": [
      {
        "id": "reader",
        "tokenHash": "<sha256 hex of the raw bearer token>",
        "subject": "dashboard",
        "scopes": ["memory:read"],
        "expiresAt": "2026-12-31T00:00:00.000Z"
      }
    ]
  }
  ```

  If the file is edited to be missing, mispermissioned or malformed, bearer requests fail closed
  with `401` and an `auth_failure` structured log entry until it is fixed; replace the file
  atomically (write a temporary file and rename). A missing or malformed file at startup fails the
  server load, and at reload refuses the reload with the previous settings kept.
- `auth.token` and non-empty `keyring` values in the settings file (config.json) mark the file as
  secret-bearing: it must also be mode `0600` or loading refuses it. `keyFile` is separate and is
  not subject to the `tokensFile` or settings-file permission rule.

The actor recorded on operations is the authenticated subject; stdio `clientInfo` is advisory.

## Sessions and reload

An open legacy session is bound to the authenticated subject that created it: a request
authenticated as a different subject is refused with `403`. It refreshes its exposed tool profile
and resource-access permission (listing, reads and subscriptions) from the current request's token
on every request, and on `SIGHUP`/`POST /admin/reload` from its token while that token still
verifies or otherwise from its subject's active tokens (the union of that subject's active token
scopes). Revoking or narrowing a token therefore applies to an existing session too, while rotating
a subject's token keeps the session bound to that subject. A session whose subject has no active
token left is left without scopes and subscriptions until a valid token for that subject
authenticates again. A reload that switches `auth.mode` between `off` and `bearer` changes the
effective legacy-session subject (anonymous versus token subject): sessions whose subject no longer
exists are closed and their subscriptions cleared, and kept sessions re-resolve their scopes from
the active tokens. The server keeps at most 256 legacy sessions, evicting the oldest session first
(its transport is closed and its subscriptions cleared).

`POST /admin/reload` requires `memory:admin`; a refused reload answers `400` with
`{ "error": ... }` and keeps the previous settings. `SIGHUP` logs `config reload failed: ...` and
keeps the previous settings. The full reloadable and restart-only field list is in
[`configuration.md`](configuration.md).

## Tool profiles

A profile selects which tools the server exposes; scopes authorize them (see the scope summary
above).

- `full` (default): every registered tool.
- `read-only`: read tools, resources and subscriptions; every write tool is absent from
  `tools/list` and refused on `tools/call`.
- `custom`: the names in the `tools` setting (array).

```json
{ "profile": "custom", "tools": ["read_graph", "search_nodes", "find_memory"] }
```

The `profile` and `tools` settings choose the deployment profile; `--profile` and `--tools`
override them on `server-noonien`, and the v1 environment variables with the same meaning are
migration inputs only. A reload emits `notifications/tools/list_changed` to open sessions as
described in [`configuration.md`](configuration.md). A deprecated extension name (a grouped
`noonien_*` name or a flat 1.x/2.0 alias) in a custom profile resolves to its listed tool
(`noonien_find`/`find_nodes` → `find_memory`, `noonien_edit`/`update_observations` → `edit_memory`,
`noonien_decide`/`resolve_conflict` → `decide_memory`). Deprecated alias calls are never listed and
obey the same read/write classification as their canonical tool.
