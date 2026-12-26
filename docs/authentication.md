# Authentication and tool profiles

Secure the HTTP transport and limit what an agent can do. Stdio needs no HTTP
auth: the MCP client already runs the process under the local user account.

## At a glance

| Need                            | Setting                                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------------------- |
| No auth on loopback (default)   | `auth.mode: "off"`, default bind `127.0.0.1:3001`                                            |
| One operator token              | `auth.mode: "bearer"`, `auth.token: "<token>"`                                               |
| Multiple tokens, scopes, expiry | `auth.mode: "bearer"`, `auth.tokensFile: "~/.config/noonien/tokens.json"`                    |
| Read-only deployment            | `profile: "read-only"`                                                                       |
| Exact tool list                 | `profile: "custom"`, `tools: ["read_graph", "noonien_find"]`                                 |
| Apply a changed config file     | `SIGHUP` or `POST /admin/reload` with `memory:admin`                                         |

These are fields of the single v2 JSON settings file (`config.json`; see
[Configuration](configuration.md)). The v1 `NOONIEN_*` environment variables with
the same meaning are migration inputs only: on the first v2 start they are written
into the JSON settings file and ignored afterwards. On an existing v2 install, set
the JSON fields or use `server-noonien --profile/--tools`.

- **Scopes authorize, profiles expose.** Effective tools are
  `tools(profile) ∩ tools(token.scopes)`.
- **Three scopes**: `memory:read` (read tools, resources, metrics), `memory:write`
  (write tools), `memory:admin` (admin routes).
- **Non-loopback safety**: authenticated plain HTTP is refused off loopback
  unless `http.behindProxy: true`; `http.allowInsecure: true` is only an explicit
  opt-out for `auth.mode: "off"`.

```json
{
  "version": 2,
  "auth": { "mode": "bearer", "token": "<ADMIN_TOKEN>" },
  "http": {
    "host": "0.0.0.0",
    "port": 3001,
    "tls": { "cert": "/etc/noonien/http.crt", "key": "/etc/noonien/http.key" }
  }
}
```

```sh
# Minimal bearer-authenticated HTTPS server
server-noonien --transport streamable-http

# Read-only MCP server over stdio
server-noonien --profile read-only
```

## Transports and auth

`server-noonien --transport streamable-http` serves `/mcp` on `127.0.0.1:3001` by default. It
serves both protocol eras: the legacy era through per-session Streamable HTTP transports and the
modern era (protocol revision `2026-07-28`) through the SDK handler. Foreign browser origins are
refused with `403`; no CORS headers are sent. Every request must carry a `Host` naming the bound
host or an allowed-origin hostname (`403` otherwise), so a DNS-rebinding page cannot reach the port
through a foreign name; request bodies larger than the configured payload limit are answered `413`.

| `auth.mode`     | Behaviour                                                                                                                     |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `off` (default) | No authentication; non-loopback binds are refused unless `http.allowInsecure: true`.                                          |
| `bearer`        | Static bearer tokens from `auth.token` and/or `auth.tokensFile`; calls need `Authorization: Bearer <token>`.                  |

An authenticated server (`bearer`) refuses a non-loopback bind over plain HTTP: configure TLS
(`http.tls.cert`/`http.tls.key`, and optionally `http.tls.ca`, `http.tls.minVersion`,
`http.tls.ciphers`) or declare a trusted TLS-terminating proxy with `http.behindProxy: true` while
keeping the origin port private. `http.allowInsecure: true` is the explicit opt-out only for
`auth.mode: "off"`.

### Static bearer tokens

- `auth.token` is one convenience token with subject `operator` and all three scopes. Put a
  scoped token in `auth.tokensFile` for anything beyond a single operator token.
- `auth.tokensFile` points to a JSON array (or `{ "tokens": [...] }`) whose entries carry `id`,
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
- `auth.token` and `keyring` values in `config.json` mark the file as secret-bearing: it must also
  be mode `0600` or loading refuses it.

Token scopes: `memory:read` (tools that read, resources, metrics), `memory:write` (tools that
write) and `memory:admin` (profile reload and admin routes). The actor recorded on operations is
the authenticated subject; stdio `clientInfo` is advisory.

An open legacy session is bound to the authenticated subject that created it: a request authenticated
as a different subject is refused with `403`. It refreshes its exposed tool profile and
resource-access permission (listing, reads and subscriptions) from the current request's token on
every request, and on `SIGHUP`/`POST /admin/reload` from its token while that token still verifies
or otherwise from its subject's active tokens. Revoking or narrowing a token therefore applies to
an existing session too, while rotating a subject's token keeps the session bound to that subject. A
session whose subject has no active token left is left without scopes and subscriptions until a
valid token for that subject authenticates again. The server keeps at most 256 legacy sessions,
evicting the oldest session first (its transport is closed and its subscriptions cleared).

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
override them on `server-noonien`, and the v1 environment variables with the same meaning are
migration inputs only. `POST /admin/reload` (`memory:admin`) or `SIGHUP` re-reads the
configuration file and reapplies the reloadable subset — profile, limits and hygiene, HTTP
auth/origin policy and runtime policy — emitting `notifications/tools/list_changed` to open
sessions, as described in [`configuration.md`](configuration.md). A surviving deprecated flat
extension name (a 1.x name or the pre-grouping 2.0 `attach_blob` alias) in a custom profile
resolves to its grouped tool (`find_nodes` → `noonien_find`, `update_entities` → `noonien_edit`).
Deprecated alias calls are never listed and obey the same read/write classification as their
group.
