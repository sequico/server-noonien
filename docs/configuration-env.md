# v1 environment migration reference

## At a glance

- Every `NOONIEN_*`, `NOONIEND_*` and `MEMORY_FILE_PATH` setting variable here — except the
  runtime pointer `NOONIEN_CONFIG_FILE` — is a **v1 migration input**: on the first v2 start (or
  `noonien upgrade`), an unversioned v1 config file and these environment values are merged with
  v1 precedence (`env > file > defaults`) and written atomically into the single v2 settings file
  (config.json) (`version: 2`, mode `0600`). When a v1 config file exists it is backed up as
  `config.json.v1.bak`; an environment-only migration creates the v2 file without a backup.
- Once the v2 settings file (config.json) exists, these environment variables are **not** read as
  runtime values or aliases; `status`/`doctor` report a named migration hint when they are still
  present. The settings file (config.json) is the single runtime settings source; field meanings,
  defaults and full precedence (CLI flags > settings file > defaults) are in
  [`configuration.md`](configuration.md).
- `NOONIEN_CONFIG_FILE=""` (explicit empty value) disables the settings file: no v2 file is read
  or created, recognised legacy `NOONIEN_*` variables resolve at runtime with v1 precedence, and
  the migration hint is suppressed. An explicit non-empty `NOONIEN_CONFIG_FILE` path that does not
  exist fails migration/startup (`configuration file ... does not exist`); an environment-only
  migration cannot create it. `server-noonien --config <path>` is equivalent to setting
  `NOONIEN_CONFIG_FILE` for that process.
- Dynamic names (`NOONIEN_KEYRING_<name>`) are **migration-only** overrides: they migrate into the
  `keyring` object as literal values and are not read as runtime environment variables once the v2
  settings file exists; edit `keyring.<name>` in the settings file instead (which overrides the OS
  keyring).
- The shared/server table and the daemon table below list v1 defaults and meaning; boolean variables
  accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off` (case-insensitive), and
  `MEMORY_FILE_PATH` selects the official `server-memory` file auto-imported on first start by the
  MCP server transports (stdio and Streamable HTTP) and migrates into `memoryFilePath`; it is
  ignored once the v2 JSON exists.

```sh
# A v1 environment-only deployment migrates itself into config.json on first start
NOONIEN_DIR=~/.noonien NOONIEN_NODE_ID=node1 \
NOONIEN_BACKEND=file NOONIEN_PROFILE=full \
server-noonien
```

## Runtime file pointer

`NOONIEN_CONFIG_FILE` selects the settings file (an explicit empty value disables the file) and is
the only runtime configuration variable. It is honoured in v2 as well and is not migrated into the
JSON file. `server-noonien --config <path>` is equivalent. See
[`configuration.md`](configuration.md) for the effective path resolution and the disabled-file and
missing-path behaviour.

## Shared and server variables

| Variable                                         | Default          | Meaning                                                                                                                      |
| ------------------------------------------------ | ---------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `NOONIEN_NODE_ID`                                | hostname         | Single-writer shard identity of this node.                                                                                   |
| `NOONIEN_DIR`                                    | `~/.noonien`     | Store directory (`file`/`memory` default).                                                                                   |
| `NOONIEN_SCOPE`                                  | `default`        | Scope this process works in.                                                                                                 |
| `NOONIEN_BACKEND`                                | `file`           | `file`, `memory` or `s3`.                                                                                                    |
| `NOONIEN_S3_BUCKET`                              | —                | S3 bucket.                                                                                                                   |
| `NOONIEN_S3_PREFIX`                              | `""`             | S3 key prefix.                                                                                                               |
| `NOONIEN_S3_REGION`                              | `us-east-1`      | S3 region.                                                                                                                   |
| `NOONIEN_S3_ENDPOINT`                            | —                | Custom S3-compatible endpoint.                                                                                               |
| `NOONIEN_S3_FORCE_PATH_STYLE`                    | on with endpoint | Path-style S3 requests.                                                                                                      |
| `NOONIEN_COMPACT_AFTER`                          | `1000`           | Online maintenance after this many appended operations (`0` off).                                                            |
| `NOONIEN_COMPACT_BYTES`                          | `8388608`        | Online maintenance after this many appended bytes (`0` off).                                                                 |
| `NOONIEN_GC`                                     | off              | Declare this node the sole writer of a daemon-less directory.                                                                |
| `NOONIEN_KEY_FILE`                               | —                | Key file path (base64/hex/raw) or `keyring:<name>` (not `file:<path>`); unset keeps plaintext.                               |
| `NOONIEN_KEYRING_<name>`                         | —                | Migration-only literal override for keyring entry `<name>`; becomes `keyring.<name>` in the settings file.                   |
| `NOONIEN_RETENTION`                              | —                | `enforce` purges expired TTL facts during maintenance.                                                                       |
| `NOONIEN_HYGIENE`                                | permissive       | `strict` refuses control/bidi/invisible characters; permissive stores and flags them.                                        |
| `NOONIEN_PROFILE`                                | `full`           | Tool profile: `full`, `read-only` or `custom`.                                                                               |
| `NOONIEN_TOOLS`                                  | —                | Comma-separated tool list for `custom`.                                                                                      |
| `NOONIEN_AUTH`                                   | off              | HTTP auth mode (`off` or `bearer`).                                                                                          |
| `NOONIEN_AUTH_TOKEN`                             | —                | Single bearer token for HTTP auth (subject `operator`, all scopes); migrates into `auth.token`.                              |
| `NOONIEN_AUTH_TOKENS_FILE`                       | —                | Mode-`0600` file of named bearer tokens, subjects, scopes and optional expiries (re-read per auth).                          |
| `NOONIEN_HTTP_HOST`                              | `127.0.0.1`      | Streamable HTTP bind host.                                                                                                   |
| `NOONIEN_HTTP_PORT`                              | `3001`           | Streamable HTTP port.                                                                                                        |
| `NOONIEN_HTTP_TLS_CERT` / `NOONIEN_HTTP_TLS_KEY` | —                | TLS certificate and key for Streamable HTTP.                                                                                 |
| `NOONIEN_HTTP_TLS_CA`                            | —                | CA bundle for Streamable HTTP TLS.                                                                                           |
| `NOONIEN_HTTP_TLS_MIN_VERSION`                   | `TLSv1.2`        | Minimum TLS version for Streamable HTTP (`TLSv1.2` or `TLSv1.3`).                                                            |
| `NOONIEN_HTTP_TLS_CIPHERS`                       | —                | Colon-separated TLS cipher list for Streamable HTTP, validated against Node's ciphers.                                       |
| `NOONIEN_HTTP_ALLOWED_ORIGINS`                   | —                | Extra allowed browser origins (comma separated; exact HTTP(S) origins, no paths or wildcards).                               |
| `NOONIEN_HTTP_ALLOW_INSECURE`                    | off              | Allow non-loopback plain HTTP with auth off; exposes every tool, data, metrics and admin reload (never on a shared network). |
| `NOONIEN_HTTP_BEHIND_PROXY`                      | off              | Allow non-loopback plain HTTP behind a trusted TLS-terminating proxy; bearer tokens cross to the origin in plain HTTP.       |
| `NOONIEN_LOG`                                    | —                | Structured log mode (`json`): structured event JSON lines written to stderr only.                                            |
| `NOONIEN_LIMIT_PAYLOAD_BYTES`                    | `4194304`        | Maximum tool-call payload bytes.                                                                                             |
| `NOONIEN_LIMIT_BATCH`                            | `10000`          | Maximum entries per batch.                                                                                                   |
| `NOONIEN_LIMIT_OBSERVATION`                      | `1000000`        | Maximum observation length.                                                                                                  |
| `NOONIEN_LIMIT_ENTITIES`                         | `1000000`        | Soft entity count cap.                                                                                                       |
| `NOONIEN_LIMIT_OBSERVATIONS`                     | `10000000`       | Soft observation count cap.                                                                                                  |
| `NOONIEN_LIMIT_RESPONSE_BYTES`                   | `16777216`       | Maximum unpaged response bytes.                                                                                              |
| `NOONIEN_LIMIT_TOOL_INPUT_ELEMENTS`              | `100000`         | Maximum combined array/object elements in one tool call payload.                                                             |
| `NOONIEN_LIMIT_CALLS_PER_SECOND`                 | `1000`           | Per-subject call rate limit.                                                                                                 |
| `NOONIEN_LIMIT_CONCURRENT`                       | `64`             | Per-subject concurrent call limit.                                                                                           |
| `NOONIEN_REQUEST_TIMEOUT_MS`                     | `120000`         | Per-request timeout.                                                                                                         |
| `NOONIEN_BLOB_MAX_BYTES`                         | `10485760`       | Maximum blob size.                                                                                                           |
| `NOONIEN_BLOB_MIME`                              | —                | Comma-separated allowed blob MIME types.                                                                                     |
| `NOONIEN_BLOB_GRACE`                             | `86400000`       | Blob collection grace window in milliseconds (collection only).                                                              |
| `MEMORY_FILE_PATH`                               | —                | Official-server memory file auto-imported on first start by the MCP server transports.                                       |

## Daemon variables

`nooniend` requires `backend: "file"` and refuses `memory` and `s3`. Field meanings and TLS/mTLS
requirements are in [`configuration.md`](configuration.md) and [`scopes.md`](scopes.md).

| Variable                                 | Default                  | Meaning                                                                                         |
| ---------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------- |
| `NOONIEND_LISTEN`                        | `0.0.0.0:49778`          | Gossip listen address.                                                                          |
| `NOONIEND_ADVERTISE`                     | derived                  | Advertised host:port.                                                                           |
| `NOONIEND_PEERS`                         | —                        | Static seed list.                                                                               |
| `NOONIEND_DNS_SRV`                       | —                        | DNS SRV discovery domain.                                                                       |
| `NOONIEND_TAILSCALE`                     | off                      | Discover seeds from `tailscale status`.                                                         |
| `NOONIEND_DISCOVER_INTERVAL`             | `300`                    | Discovery refresh seconds.                                                                      |
| `NOONIEND_INTERVAL`                      | `30`                     | Anti-entropy interval seconds.                                                                  |
| `NOONIEND_PUSH`                          | on                       | Reconcile on local shard change.                                                                |
| `NOONIEND_FANOUT`                        | `0`                      | Peers sampled per round (0 = all).                                                              |
| `NOONIEND_DIGEST_MIN_SHARDS`             | `32`                     | Digest threshold.                                                                               |
| `NOONIEND_CHANNELS`                      | off                      | Separate membership channel.                                                                    |
| `NOONIEND_RELAY`                         | —                        | Relay/super-peer node ids.                                                                      |
| `NOONIEND_GC`                            | on                       | Collect tombstones under the safety gate.                                                       |
| `NOONIEND_FORGET_AFTER`                  | `15552000`               | Retirement window in seconds.                                                                   |
| `NOONIEND_SUSPECT_AFTER`                 | `3`                      | Failures before suspect.                                                                        |
| `NOONIEND_DEAD_AFTER`                    | `6`                      | Failures before dead.                                                                           |
| `NOONIEND_DEAD_RETRY`                    | `300`                    | Seconds before retrying a dead peer.                                                            |
| `NOONIEND_MEMBERSHIP_TTL`                | `604800`                 | Seconds before forgetting a dead peer.                                                          |
| `NOONIEND_HOOK_URL`                      | —                        | Watermark callback URL.                                                                         |
| `NOONIEND_REVOKED`                       | —                        | Revoked node ids (effective only with mTLS identity).                                           |
| `NOONIEND_DEPARTED`                      | —                        | Departed node ids (effective only with mTLS identity).                                          |
| `NOONIEND_SCOPES`                        | current scope            | Scopes this daemon serves and replicates (non-default requires mTLS).                           |
| `NOONIEND_TLS_CERT` / `NOONIEND_TLS_KEY` | —                        | Daemon TLS certificate and key.                                                                 |
| `NOONIEND_TLS_CA`                        | —                        | Daemon CA bundle.                                                                               |
| `NOONIEND_TLS_REQUIRE_CLIENT`            | on                       | Require client certificates (mTLS); false encrypts only — any client can push any node's shard. |
| `NOONIEND_TLS_MIN_VERSION`               | `TLSv1.2`                | Minimum TLS version (`TLSv1.2` or `TLSv1.3`).                                                   |
| `NOONIEND_TLS_CIPHERS`                   | —                        | Colon-separated cipher list, validated at load.                                                 |
| `NOONIEND_LOCAL_LISTEN`                  | `127.0.0.1:0`            | Loopback-only `/sync` listener.                                                                 |
| `NOONIEND_LOCAL_STATUS`                  | on                       | `off` disables the local `/sync` listener.                                                      |
| `NOONIEND_LOCAL_STATE_FILE`              | derived                  | Runtime file with the local listener URL and token (a leading `~` expands).                     |
| `NOONIEND_LOCAL_STATE_DIR`               | XDG runtime or state dir | Base directory for the runtime file (a leading `~` expands).                                    |
