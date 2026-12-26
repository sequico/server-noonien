# Authentication and tool profiles

Secure the HTTP transport and limit what an agent can do. Stdio needs no HTTP
auth: the MCP client already runs the process under the local user account.

## At a glance

| Need                            | Setting                                                                      |
| ------------------------------- | ---------------------------------------------------------------------------- |
| No auth on loopback (default)   | `NOONIEN_AUTH=off`, default bind `127.0.0.1:3001`                            |
| One operator token              | `NOONIEN_AUTH=bearer NOONIEN_AUTH_TOKEN=<token>`                             |
| Multiple tokens, scopes, expiry | `NOONIEN_AUTH=bearer NOONIEN_AUTH_TOKENS_FILE=~/.config/noonien/tokens.json` |
| Read-only deployment            | `NOONIEN_PROFILE=read-only`                                                  |
| Exact tool list                 | `NOONIEN_PROFILE=custom NOONIEN_TOOLS=read_graph,noonien_find`               |
| Apply a changed config file     | `SIGHUP` or `POST /admin/reload` with `memory:admin`                         |

The v1 environment names in the table are migration inputs only: on the first v2
start they are written to the JSON settings file (`auth.*`, `profile`, `tools`,
`http.*`) and ignored afterwards. On an existing v2 install, set the matching
JSON fields or use `server-noonien --profile/--tools`.

- **Scopes authorize, profiles expose.** Effective tools are
  `tools(profile) ∩ tools(token.scopes)`.
- **Three scopes**: `memory:read` (read tools, resources, metrics), `memory:write`
  (write tools), `memory:admin` (admin routes).
- **Non-loopback safety**: authenticated plain HTTP is refused off loopback
  unless `NOONIEN_HTTP_BEHIND_PROXY=true`; `NOONIEN_HTTP_ALLOW_INSECURE=true` is
  only an explicit opt-out for `auth=off`.

```sh
# Minimal bearer-authenticated HTTPS server
NOONIEN_AUTH=bearer NOONIEN_AUTH_TOKEN="$ADMIN_TOKEN" \
NOONIEN_HTTP_TLS_CERT=/etc/noonien/http.crt NOONIEN_HTTP_TLS_KEY=/etc/noonien/http.key \
server-noonien --transport streamable-http

# Read-only MCP server over stdio
NOONIEN_PROFILE=read-only server-noonien
```

## Transports and auth

`server-noonien --transport streamable-http` serves `/mcp` on `127.0.0.1:3001` by default. It
serves both protocol eras: the legacy era through per-session Streamable HTTP transports and the
modern era (protocol revision `2026-07-28`) through the SDK handler. Foreign browser origins are
refused with `403`; no CORS headers are sent. Every request must carry a `Host` naming the bound
host or an allowed-origin hostname (`403` otherwise), so a DNS-rebinding page cannot reach the port
through a foreign name; request bodies larger than the configured payload limit are answered `413`.

| `NOONIEN_AUTH`  | Behaviour                                                                                                                     |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `off` (default) | No authentication; non-loopback binds are refused unless `NOONIEN_HTTP_ALLOW_INSECURE=true`.                                  |
| `bearer`        | Static bearer tokens from `NOONIEN_AUTH_TOKEN` and/or `NOONIEN_AUTH_TOKENS_FILE`; calls need `Authorization: Bearer <token>`. |

An authenticated server (`bearer`) refuses a non-loopback bind over plain HTTP: configure TLS
(`NOONIEN_HTTP_TLS_CERT`/`NOONIEN_HTTP_TLS_KEY`) or declare a trusted TLS-terminating proxy with
`NOONIEN_HTTP_BEHIND_PROXY=true` while keeping the origin port private.
`NOONIEN_HTTP_ALLOW_INSECURE=true` is the explicit opt-out only for `auth=off`.

### Static bearer tokens

- `NOONIEN_AUTH_TOKEN` is one convenience token with subject `operator` and all three scopes. Put a
  scoped token in `NOONIEN_AUTH_TOKENS_FILE` for anything beyond a single operator token.
- `NOONIEN_AUTH_TOKENS_FILE` is a JSON array (or `{ "tokens": [...] }`) whose entries carry `id`,
  `tokenHash` (SHA-256 hex of the raw token), `subject`, `scopes` and optional `expiresAt`. The
  file must be mode `0600`. Its stat fingerprint is checked when a request authenticates, so
  editing it (adding or revoking a token) takes effect without a restart or explicit reload.
  Example entry:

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

  Generate the hash with `printf '%s' "$TOKEN" | sha256sum` and keep the raw token in the client.
- `auth.token` (`NOONIEN_AUTH_TOKEN`) and `keyring` values in `config.json` mark the file as
  secret-bearing: it must also be mode `0600` or loading refuses it.

Token scopes: `memory:read` (tools that read, resources, metrics), `memory:write` (tools that
write) and `memory:admin` (profile reload and admin routes). The actor recorded on operations is
the authenticated subject; stdio `clientInfo` is advisory.

An open legacy session is bound to the authenticated subject that created it: a request authenticated
as a different subject is refused with `403`. It refreshes its exposed tool profile and
resource-access permission (listing, reads and subscriptions) from the current request's token on
every request and on `SIGHUP`/`POST /admin/reload`; revoking or narrowing a token therefore applies
to an existing session too. The server keeps at most 256 legacy sessions, evicting the oldest
session first (its transport is closed and its subscriptions cleared).

## Tool profiles

A profile selects which tools the server exposes; scopes authorize. The effective tools are
`tools(profile) ∩ tools(token.scopes)`.

- `full` (default): every registered tool.
- `read-only`: read tools, resources and subscriptions; every write tool is absent from
  `tools/list` and refused on `tools/call`.
- `custom`: the names in the `tools` setting (array).

```json
{ "profile": "custom", "tools": ["read_graph", "search_nodes", "noonien_find"] }
```

The `profile` and `tools` JSON settings choose the deployment profile; `--profile` and `--tools`
override them on `server-noonien`, and the v1 `NOONIEN_PROFILE`/`NOONIEN_TOOLS` variables are
migration inputs only. `POST /admin/reload` (`memory:admin`) or `SIGHUP` re-reads the
configuration file and reapplies the reloadable subset — profile, limits and hygiene, HTTP
auth/origin policy and runtime policy — emitting `notifications/tools/list_changed` to open
sessions, as described in [`configuration.md`](configuration.md). A deprecated 1.x extension name
in a custom profile resolves to its grouped tool (`find_nodes` → `noonien_find`,
`update_entities` → `noonien_edit`). Deprecated alias calls are never listed and obey the same
read/write classification as their group.
