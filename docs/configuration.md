# Configuration reference

## At a glance

- **The settings file (config.json) is the single runtime settings source**
  (`$NOONIEN_CONFIG_FILE`, otherwise `$XDG_CONFIG_HOME/noonien/config.json`, falling back to
  `~/.config/noonien/config.json`). It carries the `version: 2` format marker and groups every
  setting into core identity/storage/profile fields and the `limits`, `blobs`, `auth`, `http`,
  `keyring`, `s3` and `daemon` sections. `server-noonien --config <path>` is equivalent to setting
  `NOONIEN_CONFIG_FILE` for that process.
- **Precedence**: CLI operation flags > settings file (config.json) > defaults. v1 setting
  environment variables are not read as runtime values or aliases once a v2 settings file exists.
- **Seamless automatic v1 migration**: every v2 entry point (stdio server, HTTP server, daemon,
  one-shot CLI) detects an unversioned v1 config file and/or recognised v1 environment variables,
  merges them with v1 precedence (`env > file > defaults`), writes the canonical v2 JSON atomically
  with mode `0600`, and continues. An existing unversioned v1 config file is backed up as
  `config.json.v1.bak`; an environment-only migration creates the v2 file without a backup. Once
  the v2 JSON exists, v1 environment variables are ignored and `status`/`doctor` report a named
  migration hint.
- **`NOONIEN_CONFIG_FILE=""`** (explicit empty value) disables the settings file: no v2 file is
  read or created, recognised legacy `NOONIEN_*` environment variables resolve at runtime with v1
  precedence, and the migration hint is suppressed. An explicit non-empty `NOONIEN_CONFIG_FILE`
  path that does not exist fails migration/startup (`configuration file ... does not exist`); an
  environment-only migration cannot create it.
- **Unknown fields and wrong types fail at load** with the field path; a settings file (config.json)
  holding `auth.token` or `keyring` values must be mode `0600`.
- **Reload without restart**: `SIGHUP` or `POST /admin/reload` reapplies profile, limits/hygiene,
  HTTP auth/origin policy and runtime policy from the settings file (config.json). Restart-only
  fields (`backend`, `dir`, `nodeId`, `scope`, `s3`, `compactAfter`, `compactBytes`, `gc`,
  `keyFile`, `http.host`/`port` and TLS) are rejected atomically; `daemon.*` is read only by
  `nooniend`, which has no reload.
- **Old environment names are migration inputs only** and are listed in
  [`configuration-env.md`](configuration-env.md).

```sh
# Validate the settings by starting with an explicit file
NOONIEN_CONFIG_FILE=~/.config/noonien/config.json noonien status --json

# Equivalent explicit file for server-noonien
server-noonien --config ~/.config/noonien/config.json
```

## Configuration file location

Settings live in one structured JSON file:

- `$NOONIEN_CONFIG_FILE` when set (an explicit empty value disables the file; a leading `~` is
  expanded);
- otherwise `$XDG_CONFIG_HOME/noonien/config.json`, falling back to
  `~/.config/noonien/config.json`.

`server-noonien --config <path>` sets the same `NOONIEN_CONFIG_FILE` value for that process.

Every field is optional and falls back to its default; the `version: 2` marker is written by
migration and by `noonien upgrade`. The file is validated at load: an unknown field or a wrong
value type fails with the field path instead of being ignored. A settings file (config.json) that
carries `auth.token` or `keyring` values must be mode `0600`. CLI operation flags override the
settings file (config.json); v1 environment variables are migration inputs only and are ignored at
runtime once the v2 JSON exists (see [`configuration-env.md`](configuration-env.md)).

When the file is disabled by an explicit empty `NOONIEN_CONFIG_FILE`, no file is read or created
and the recognised legacy `NOONIEN_*` variables apply at runtime with v1 precedence; no migration
hint is reported. An explicit non-empty `NOONIEN_CONFIG_FILE` path that does not exist fails
startup and migration with `configuration file <path> does not exist`; an environment-only
migration cannot create an explicitly named missing path.

`noonien upgrade` writes a starter settings file (config.json, mode `0600`) at the effective
configuration path when none exists (the resolved settings-file path, not an assumed default);
`noonien upgrade --check` reports without creating scope containers or a starter config (the
one-time automatic v1 settings migration still writes the config file on first start), and an
explicit `NOONIEN_CONFIG_FILE` path must already exist. `noonien upgrade` takes an exclusive store
lock only on the `file` backend; on `s3` and `memory` there is no lock or live-writer detection, so
stop writers (`server-noonien` and `nooniend`) manually before running it. `noonien doctor` does
not modify authored shards or configuration during the check, but may refresh the derived
checkpoint.

A running server reads the settings file (config.json) at startup; one-shot CLI commands read it
on each invocation. To apply a changed file to a running server without restarting, send `SIGHUP`
(stdio and Streamable HTTP) or `POST /admin/reload` (Streamable HTTP, `memory:admin` scope, returns
`200` with a report or `400` with `{ "error": ... }`). A refused reload leaves the previous settings
in force atomically: `SIGHUP` logs `config reload failed: ...` to stderr and keeps the old settings;
`POST /admin/reload` answers `400` and keeps the old settings. The reload re-reads the settings file
(config.json) and applies the non-bind subset:

- **Tool profile** — `profile` and `tools` (existing legacy sessions get
  `notifications/tools/list_changed` and refreshed tools);
- **Limits and hygiene** — every `limits.*` field and `hygiene`, including rate/concurrency limits
  and `toolInputElements`; existing legacy sessions refresh their profile, limits and scopes, and
  new calls observe the new limits;
- **HTTP policy** — `auth.*` (mode, bearer token or token file), `http.allowedOrigins`,
  `http.behindProxy` and `http.allowInsecure` (with the same non-loopback TLS/proxy safety check).
  Switching `auth.mode` between `off` and `bearer` changes the legacy session subject (anonymous
  versus token subject) and closes legacy sessions whose subject no longer exists;
- **Runtime policy** — `retention` and blob `maxBytes`/`mime` are read from the refreshed settings
  on their next use; `blobs.graceMs` is consumed by blob collection, not by the live server.

Restart-only settings are rejected atomically naming the JSON field: `backend`, `dir`, `nodeId`,
`scope`, `s3`, `compactAfter`, `compactBytes`, `gc` (collection), `keyFile`, `http.host`,
`http.port` and TLS certificates/minimum/cipher policy. `daemon.*` belongs only to `nooniend`, which
reads it at startup and has no reload; the HTTP server reload ignores `daemon.*` changes, so
restart `nooniend` after changing them. `memoryFilePath` auto-import applies only on first start of
the MCP server transports (stdio and Streamable HTTP), not to other CLI commands or on reload.

## Configuration file

```json
{
  "version": 2,
  "nodeId": "node1",
  "dir": "~/.noonien",
  "scope": "default",
  "backend": "file",
  "compactAfter": 1000,
  "gc": false,
  "profile": "full",
  "limits": { "batch": 10000, "payloadBytes": 4194304 },
  "s3": { "bucket": "my-bucket", "prefix": "noonien/", "region": "us-east-1" },
  "auth": { "mode": "bearer", "tokensFile": "~/.config/noonien/tokens.json" },
  "http": {
    "host": "127.0.0.1",
    "port": 3001,
    "allowedOrigins": ["https://app.example"],
    "tls": { "cert": "/etc/noonien/tls.crt", "key": "/etc/noonien/tls.key" }
  },
  "blobs": { "maxBytes": 10485760, "mime": ["image/png", "application/pdf"] },
  "keyring": { "sealing": "..." },
  "daemon": {
    "listen": "0.0.0.0:49778",
    "peers": ["node1:49778", "node2:49778"],
    "gc": true,
    "scopes": ["default", "team"],
    "tls": { "cert": "/etc/noonien/daemon.crt", "key": "/etc/noonien/daemon.key" }
  }
}
```

### Core fields

- `nodeId` (hostname) — single-writer shard identity of this node.
- `dir` (`~/.noonien`) — store directory (`file`/`memory` default).
- `scope` (`default`) — scope this process works in.
- `backend` (`file`) — `file`, `memory` or `s3`.
- `memoryFilePath` — official-server memory file auto-imported once on first start by the MCP
  server transports (stdio and Streamable HTTP), not by other CLI commands.
- `compactAfter` (`1000`) — online maintenance after this many appended operations (`0` off).
- `compactBytes` (`8388608`) — online maintenance after this many appended bytes (`0` off).
- `gc` (`false`) — declare this node the sole writer of a daemon-less directory; collection is
  refused where a daemon owns the directory or another node's shard contradicts the promise.
- `keyFile` — key file path (base64/hex/raw) or `keyring:<name>`; not a `file:<path>` reference.
  Unset keeps plaintext. Key file permissions are not enforced; use mode `0600` or the keyring
  (see [`scopes.md`](scopes.md)).
- `retention` — `enforce` purges expired TTL facts during maintenance; default flags them.
- `hygiene` (`permissive`) — `strict` refuses control/bidi/invisible characters; `permissive` stores
  and flags them.
- `profile` (`full`) — tool profile: `full`, `read-only` or `custom`.
- `tools` — tool list for `custom` (string array).
- `log` — structured log mode (`json`): structured events are written as one JSON object per line
  to stderr only (never stdout, which carries the MCP protocol on stdio); regular diagnostic lines
  stay prefixed text.

### `s3`

- `bucket` — S3 bucket.
- `prefix` (`""`) — S3 key prefix.
- `region` (`us-east-1`) — S3 region.
- `endpoint` — custom S3-compatible endpoint.
- `forcePathStyle` (on with endpoint) — path-style S3 requests.

S3 credentials come from the standard AWS chain (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
profiles, instance roles, …); the region comes from `s3.region` (default `us-east-1`).

### `limits`

- `payloadBytes` (`4194304`) — maximum tool-call payload bytes.
- `batch` (`10000`) — maximum entries per batch.
- `observation` (`1000000`) — maximum observation length.
- `entities` (`1000000`) — soft entity count cap.
- `observations` (`10000000`) — soft observation count cap.
- `responseBytes` (`16777216`) — maximum unpaged response bytes.
- `toolInputElements` (`100000`) — maximum combined array/object elements in one tool call.
- `callsPerSecond` (`1000`) — per-subject call rate limit.
- `concurrent` (`64`) — per-subject concurrent call limit.
- `requestTimeoutMs` (`120000`) — per-request timeout in milliseconds.

Per-scope hard/soft quotas are separate from this file: they live in `config/quotas.json` and are
validated by a strict schema (unknown fields and wrong value types fail as malformed); see
[`operations.md`](operations.md).

### `blobs`

- `maxBytes` (`10485760`) — maximum blob size.
- `mime` — allowed blob MIME types (string array).
- `graceMs` (`86400000`) — blob collection grace window in milliseconds, consumed by blob
  collection (not by live server requests).

### `auth`

- `mode` (`off`) — HTTP auth mode (`off` or `bearer`); `bearer` requires a token source.
- `token` — single bearer token (subject `operator`, all three scopes). Only this setting resolves
  `file:<path>` and `keyring:<name>` references through the shared secret resolver (file references
  must be mode `0600`); any other value is literal.
- `tokensFile` — mode-`0600` JSON file (array or `{ "tokens": [...] }`) of named bearer tokens with
  `id`, `tokenHash` (SHA-256 hex), `subject`, `scopes` and optional `expiresAt`; its stat
  fingerprint is re-read when a request authenticates. Editing it to a missing, mispermissioned or
  malformed file makes bearer requests fail closed with `401` and an `auth_failure` structured log
  until fixed; replace it atomically (write a temporary file and rename) rather than in place.
- The settings file (config.json) itself must be mode `0600` when it carries `auth.token` or
  `keyring` values. `auth.tokensFile` has its own mode-`0600` enforcement; `keyFile` is separate
  and is not subject to that rule.
- `keyring` values: see [`keyring`](#keyring).

### `http`

- `host` (`127.0.0.1`) — Streamable HTTP bind host.
- `port` (`3001`) — Streamable HTTP port.
- `allowedOrigins` — extra allowed browser origins (string array of exact HTTP(S) origins, without
  credentials, paths or wildcards).
- `allowInsecure` (`false`) — allow a non-loopback plain HTTP bind with `auth.mode: off`. This
  exposes every tool, all graph/data and memory resources, `memory:read`/`memory:write`/`memory:admin`
  routes, `/metrics` and `POST /admin/reload` without authentication; never use it on a shared
  network. It does not relax `auth.mode: bearer`, which requires TLS or `http.behindProxy`.
- `behindProxy` (`false`) — allow non-loopback plain HTTP with bearer auth behind a trusted
  TLS-terminating proxy. Bearer tokens travel between proxy and origin over plain HTTP and the
  proxy's identity is not verified; restrict the origin port with a firewall or private segment so
  only the proxy can reach it.
- Host header: every request must carry a `Host` matching the bound host (a wildcard bind accepts
  only IPv4 or bracketed IPv6 literal hosts; a loopback bind also accepts `localhost`, `127.0.0.1`
  and `::1`/`[::1]`) or an allowed-origin hostname; an absent or mismatched `Host` is refused with
  `403`.
- `tls.cert` / `tls.key` / `tls.ca` — certificate, key and CA bundle for Streamable HTTP.
- `tls.minVersion` (`TLSv1.2`) — minimum TLS version (`TLSv1.2` or `TLSv1.3`).
- `tls.ciphers` — colon-separated TLS cipher list, validated against Node's ciphers.

### `keyring`

- `keyring` — object mapping a keyring entry name to its literal override secret (`keyring.<name>`
  wins over the OS keyring). Values are literal strings, not `file:`/`keyring:` references; they
  override `secret-tool lookup service noonien account <name>` for any `keyring:<name>` reference
  (`auth.token`, `keyFile`).

### `daemon`

`nooniend` requires `backend: "file"` and refuses `backend: "memory"` or `"s3"`. The daemon reads
this section at startup and has no reload.

- `listen` (`0.0.0.0:49778`) — gossip listen address.
- `advertise` (derived) — advertised host:port.
- `peers` — static seed list (string or string array).
- `dnsSrv` — DNS SRV discovery domain.
- `tailscale` (`false`) — discover seeds from `tailscale status`.
- `discoverInterval` (`300`) — discovery refresh seconds.
- `interval` (`30`) — anti-entropy interval seconds.
- `push` (`true`) — reconcile on local shard change.
- `fanout` (`0`) — peers sampled per round (`0` = all); a cap excludes `gc`, so the daemon refuses
  the combination.
- `digestMinShards` (`32`) — digest threshold.
- `channels` (`false`) — separate membership channel.
- `relay` — relay/super-peer node ids (string array).
- `gc` (`true`) — collect tombstones under the safety gate.
- `forgetAfter` (`15552000`) — retirement window in seconds.
- `suspectAfter` (`3`) / `deadAfter` (`6`) — failed exchanges before suspect/dead.
- `deadRetry` (`300`) — seconds before retrying a dead peer.
- `membershipTtl` (`604800`) — seconds before forgetting a dead peer.
- `hookUrl` — watermark callback URL.
- `revoked` / `departed` — revoked and departed node ids (string arrays); both require an mTLS
  identity to take effect.
- `scopes` (current scope) — scopes this daemon serves and replicates (string array); any
  non-default scope requires mTLS (`tls.cert`/`key` with `tls.requireClient` true) at startup.
- `tls.cert` / `tls.key` / `tls.ca` — daemon TLS certificate, key and CA bundle. The daemon's own
  certificate CN must be a safe node id at startup.
- `tls.requireClient` (`true`) — require client certificates (mTLS). With `false` TLS encrypts but
  does not authenticate: any client can push any node's shard, `daemon.revoked`/`daemon.departed`
  have no effect, and the peer client-certificate CN safety check applies only when `requireClient`
  is true. Non-default `daemon.scopes` still require mTLS (`requireClient` true) and the daemon
  refuses to start otherwise.
- `tls.minVersion` (`TLSv1.2`) / `tls.ciphers` — TLS policy, validated at load.
- `local.listen` (`127.0.0.1:0`) — loopback-only `/sync` listener.
- `local.status` (`true`) — enable the local `/sync` listener.
- `local.stateFile` (derived) / `local.stateDir` — runtime file with the local listener URL and
  token, and its base directory (a leading `~` expands).

## Environment variables and v1 migration

The only runtime environment pointer is `NOONIEN_CONFIG_FILE` (the settings-file path;
`server-noonien --config <path>` is its CLI equivalent). An explicit empty value (`""`) disables
the settings file: no v2 file is read or created, recognised legacy `NOONIEN_*` variables resolve
at runtime with v1 precedence, and the migration hint is suppressed. An explicit non-empty path
that does not exist fails migration/startup; an environment-only migration cannot create it and
writes only when the effective path is the default derived path.

Every v1 setting variable in [`configuration-env.md`](configuration-env.md) — `NOONIEN_*`,
`NOONIEND_*` and `MEMORY_FILE_PATH` — is a **migration input** for the automatic first-start
migration, not a runtime alias: `MEMORY_FILE_PATH` migrates into `memoryFilePath`, and after the v2
settings file (config.json) exists they are ignored and reported by `status`/`doctor`. The dynamic
`NOONIEN_KEYRING_<name>` variables are likewise migration-only and become literal `keyring.<name>`
entries; they are not read as runtime overrides once the v2 file exists.

v1 settings migration happens automatically at startup. Non-setting process variables (`HOME`,
`XDG_CONFIG_HOME`, S3 credential chain, `USER`, `HOSTNAME`, ...) keep their normal meaning.

```sh
# v2 settings live in config.json
NOONIEN_CONFIG_FILE=~/.config/noonien/config.json noonien status --json

# A v1 deployment with env vars migrates itself on the next start:
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 server-noonien
```
