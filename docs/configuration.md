# Configuration reference

## At a glance

- **One structured JSON file is the single runtime settings source** (`$NOONIEN_CONFIG_FILE`,
  otherwise `$XDG_CONFIG_HOME/noonien/config.json`, falling back to
  `~/.config/noonien/config.json`). It carries the `version: 2` format marker and groups every
  setting into core identity/storage/profile fields and the `limits`, `blobs`, `auth`, `http`,
  `keyring`, `s3` and `daemon` sections.
- **Precedence**: CLI operation flags > JSON settings > defaults. v1 setting environment variables
  are not read as runtime values or aliases.
- **Seamless automatic v1 migration**: every v2 entry point (stdio server, HTTP server, daemon,
  one-shot CLI) detects an unversioned v1 config file and/or recognised v1 environment variables,
  merges them with v1 precedence (`env > file > defaults`), writes the canonical v2 JSON atomically
  with mode `0600`, and continues. An existing unversioned v1 config file is backed up as
  `config.json.v1.bak`; an environment-only migration creates the v2 file without a backup. Once
  the v2 JSON exists, v1 environment variables are ignored and `status`/`doctor` report a named
  migration hint.
- **Unknown fields and wrong types fail at load** with the field path; a file
  holding `auth.token` or `keyring` must be mode `0600`.
- **Reload without restart**: `SIGHUP` or `POST /admin/reload` reapplies profile,
  limits/hygiene, HTTP auth/origin policy and runtime policy from the JSON file. Storage,
  identity, compaction/collection (`compactAfter`, `compactBytes`, `gc`), TLS and `keyFile` need
  a restart; `daemon.*` belongs to `nooniend`, which has no reload.
- **Old environment names are migration inputs only** and are listed in
  [`configuration-env.md`](configuration-env.md).

```sh
# Validate the JSON settings by starting with an explicit file
NOONIEN_CONFIG_FILE=~/.config/noonien/config.json noonien status --json
```

## Configuration file location

Settings live in one structured JSON file:

- `$NOONIEN_CONFIG_FILE` when set (an explicit empty value disables the file; a leading `~` is
  expanded);
- otherwise `$XDG_CONFIG_HOME/noonien/config.json`, falling back to
  `~/.config/noonien/config.json`.

Every field is optional and falls back to its default; the `version: 2` marker is written by
migration and by `noonien upgrade`. The file is validated at load: an unknown field or a wrong
value type fails with the field path instead of being ignored. A file that carries
`auth.token` or `keyring` values must be mode `0600`. CLI operation flags override the JSON settings; v1 environment variables are
migration inputs only and are ignored at runtime once the v2 JSON exists (see
[`configuration-env.md`](configuration-env.md)).

`noonien upgrade` writes a starter `config.json` (mode `0600`) at the default path when none
exists; `noonien upgrade --check` reports without creating scope containers or a starter config
(the one-time automatic v1 settings migration still writes the config file on first start), and an
explicit `NOONIEN_CONFIG_FILE` path must already exist. A running server reads the file at startup;
one-shot CLI commands read it on each invocation. To apply a changed file to a running server
without restarting, send `SIGHUP` (stdio and Streamable HTTP) or `POST /admin/reload` (Streamable
HTTP, `memory:admin` scope). The reload re-reads the JSON file and applies the non-bind subset:

- **Tool profile** — `profile` and `tools` (existing sessions get
  `notifications/tools/list_changed`);
- **Limits and hygiene** — every `limits.*` field and `hygiene`, including rate/concurrency limits
  and `toolInputElements`;
- **HTTP policy** — `auth.*` (mode, bearer token or token file), `http.allowedOrigins`,
  `http.behindProxy` and `http.allowInsecure` (with the same non-loopback TLS/proxy safety check);
- **Runtime policy** — blob limits and retention are read from the refreshed settings on their
  next use.

Bind and identity settings still require a restart: `dir`, `nodeId`, `scope`, `backend`, `s3`,
`compactAfter`, `compactBytes`, `gc`, `http.host`/`port`, TLS certificates and minimum/cipher
policy, and `keyFile`. A reload that changes one of these settings is refused with a validation
error naming the JSON field and keeps the previous settings in force. `daemon.*` belongs to
`nooniend`, which has no reload; restart it after changing its configuration.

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
- `memoryFilePath` — official-server memory file auto-imported on first start.
- `compactAfter` (`1000`) — online maintenance after this many appended operations (`0` off).
- `compactBytes` (`8388608`) — online maintenance after this many appended bytes (`0` off).
- `gc` (`false`) — declare this node the sole writer of a daemon-less directory; collection is
  refused where a daemon owns the directory or another node's shard contradicts the promise.
- `keyFile` — key file (base64/hex/raw) or `keyring:<name>`; unset keeps plaintext.
- `retention` — `enforce` purges expired TTL facts during maintenance.
- `hygiene` (`permissive`) — `strict` refuses control/bidi/invisible characters; `permissive` stores
  and flags them.
- `profile` (`full`) — tool profile: `full`, `read-only` or `custom`.
- `tools` — tool list for `custom` (string array).
- `log` — structured log mode (`json`).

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

### `blobs`

- `maxBytes` (`10485760`) — maximum blob size.
- `mime` — allowed blob MIME types (string array).
- `graceMs` (`86400000`) — blob collection grace window in milliseconds.

### `auth`

- `mode` (`off`) — HTTP auth mode (`off` or `bearer`); `bearer` requires a token source.
- `token` — single bearer token (subject `operator`, all three scopes).
- `tokensFile` — mode-`0600` JSON file of named bearer tokens with subjects, scopes and optional
  expiries; re-read when its stat fingerprint changes.
- `auth.token` and `keyring` values require the configuration file itself to be mode `0600`.
  Secret values may also reference a mode-`0600` file with `file:<path>` or the keyring with
  `keyring:<name>` through the shared secret resolver.

### `http`

- `host` (`127.0.0.1`) — Streamable HTTP bind host.
- `port` (`3001`) — Streamable HTTP port.
- `allowedOrigins` — extra allowed browser origins (string array of exact HTTP(S) origins, without
  credentials, paths or wildcards).
- `allowInsecure` (`false`) — allow non-loopback plain HTTP without authentication (not recommended;
  authenticated modes require TLS or `behindProxy`).
- `behindProxy` (`false`) — allow non-loopback plain HTTP behind a trusted TLS-terminating proxy.
- `tls.cert` / `tls.key` / `tls.ca` — certificate, key and CA bundle for Streamable HTTP.
- `tls.minVersion` (`TLSv1.2`) — minimum TLS version (`TLSv1.2` or `TLSv1.3`).
- `tls.ciphers` — colon-separated TLS cipher list, validated against Node's ciphers.

### `keyring`

- `keyring` — object mapping a keyring entry name to its override secret.

### `daemon`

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
- `revoked` / `departed` — revoked and departed node ids (string arrays).
- `scopes` (current scope) — scopes this daemon serves and replicates (string array); any
  non-default scope requires mTLS (`tls.cert`/`key` with `tls.requireClient` true) at startup.
- `tls.cert` / `tls.key` / `tls.ca` — daemon TLS certificate, key and CA bundle.
- `tls.requireClient` (`true`) — require client certificates (mTLS).
- `tls.minVersion` (`TLSv1.2`) / `tls.ciphers` — TLS policy, validated at load.
- `local.listen` (`127.0.0.1:0`) — loopback-only `/sync` listener.
- `local.status` (`true`) — enable the local `/sync` listener.
- `local.stateFile` (derived) / `local.stateDir` — runtime file with the local listener URL and
  token, and its base directory (a leading `~` expands).

## Environment variables and v1 migration

The only runtime environment pointer is `NOONIEN_CONFIG_FILE` (the settings-file path; an explicit
empty value disables the file and keeps an explicit in-memory test environment). Every
v1 setting variable in [`configuration-env.md`](configuration-env.md) — `NOONIEN_*`, `NOONIEND_*`
and `MEMORY_FILE_PATH` — is a **migration input** for the automatic first-start migration, not a
runtime alias: `MEMORY_FILE_PATH` migrates into `memoryFilePath`, and after the v2 JSON exists they
are ignored and reported by `status`/`doctor`.

v1 settings migration happens automatically at startup. Non-setting process variables (`HOME`,
`XDG_CONFIG_HOME`, S3 credential chain, `USER`, `HOSTNAME`, ...) keep their normal meaning.

```sh
# v2 settings live in config.json
NOONIEN_CONFIG_FILE=~/.config/noonien/config.json noonien status --json

# A v1 deployment with env vars migrates itself on the next start:
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 server-noonien
```
