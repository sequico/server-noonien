# Scopes and deployment

## At a glance

- A **scope** is a partition of the mesh chosen by deployment (the `scope`
  setting), never by a tool parameter.
- `default` keeps shards at the store root; a named scope lives under
  `scopes/<name>/` with its own shards, state, config, blobs, quarantine and
  daemon knowledge.
- `nooniend` replicates a shard directory: it requires `backend: "file"` and
  refuses `memory` and `s3`.
- Non-default scopes require mTLS and certificate URI SAN grants; the exact
  allowlist and connection rules are in
  [TLS certificates, mTLS and scopes](#tls-certificates-mtls-and-scopes).
- `keyFile` seals the whole store at rest with AES-256-GCM; see
  [Sealing at rest](#sealing-at-rest) for key sources, legacy records and the
  `reseal` procedure.
- [`noonien upgrade`](#upgrade) validates the layout, creates the configured
  scope container and writes the starter settings file (config.json) when
  missing.

Every environment variable shown in this guide is a first-start migration input
for the matching `config.json` field (`scope`, `dir`, `nodeId`, `keyFile`,
`daemon.scopes`, `daemon.tls.*`, `daemon.tailscale`, `daemon.peers`); once the
settings file (config.json) exists, edit those fields instead and use
`server-noonien --config <path>` where an explicit file is needed (see
[Configuration](configuration.md)).

```sh
# Client/server in the "team" scope, daemon serving both scopes over mTLS.
# On a fresh install (before any first v2 start) the first v2 invocation
# migrates these settings into config.json; the following upgrade creates the
# scope layout.
export NOONIEN_SCOPE=team NOONIEN_DIR=/srv/noonien NOONIEN_NODE_ID=node1
export NOONIEND_SCOPES=default,team
export NOONIEND_TAILSCALE=true   # or NOONIEND_PEERS=... for a static seed
export NOONIEND_TLS_CERT=/etc/noonien/daemon.crt
export NOONIEND_TLS_KEY=/etc/noonien/daemon.key
export NOONIEND_TLS_CA=/etc/noonien/ca.crt
noonien upgrade --check   # first v2 invocation migrates the settings; validates the layout
noonien upgrade           # exclusive lock on the file backend: creates scopes/team/ (stop running services first)

# The settings file (config.json) is the single runtime source; start both services.
server-noonien
nooniend
```

The node certificate carries a SAN for the address peers dial and URI grants for
both `default` and `team` (`URI:urn:noonien:scope:default,URI:urn:noonien:scope:team`);
see [TLS certificates, mTLS and scopes](#tls-certificates-mtls-and-scopes) for the
exact allowlist rule.

## Scope behavior

The default scope keeps the v1 store layout at the root; a non-default scope
lives under `scopes/<name>/`.

- Each scope has its own shards, one-off shards (`<node>-import`, `<node>-restore`, `<node>-daemon`),
  daemon knowledge, digest, watermark and collection gate.
- `daemon.scopes` lists the scopes a daemon serves and replicates. The daemon advertises the
  additive capabilities `digest`, `v2`, `scopes`, `coverage`, `sync-view`, `snapshots` and `blobs`;
  every route except `/info` takes an optional `?scope=<name>` parameter (malformed `400`, ungranted
  or unserved `403`, each naming the scope; an absent parameter means `default` and is validated
  the same way on every route except `/info`).

## Store layout

```
<scope dir>/
  <node>.jsonl                 shards
  <node>-import.jsonl          adoption/import shard
  <node>-restore.jsonl         snapshot restore shard
  <node>-daemon.jsonl          live purge/acknowledgement metadata shard (server, CLI and daemon)
  state/<node>/                checkpoints, export/import markers
  config/                      quotas.json
  blobs/<sha256>               content-addressed attachments
  blobs/meta/<sha256>.json     MIME/name sidecar
  quarantine/                  repaired corrupt lines
  .nooniend-peers.json         daemon peer knowledge (file backend; sealed when keyFile is set)
```

`<scope dir>` is the store root for `default`, `scopes/<name>/` otherwise; on `s3` the keys sit
under the configured prefix and the same layout.

## TLS certificates, mTLS and scopes

- **mTLS for non-default scopes**: a daemon configured with any non-default scope in
  `daemon.scopes` refuses to start unless mTLS is enabled on its listener (`daemon.tls.cert` and
  `daemon.tls.key`, with `daemon.tls.requireClient` true, the default). Plain HTTP serves only the
  `default` scope.
- **Certificate scope grants**: scope access comes from the client certificate's URI SAN entries
  in the form `urn:noonien:scope:<name>` or `noonien://scope/<name>`. Grants are an **exact
  allowlist**: a certificate with no URI grant serves `default` only, while a certificate with any
  URI grant serves only the listed scopes, so list `default` alongside any non-default grant when
  it is also needed.
- **Certificate identity**: each certificate's CN is its node id. The daemon's own certificate CN
  must be a safe node id at startup; a peer client certificate CN is checked only when
  `daemon.tls.requireClient` is true. The certificate also needs a SAN matching the address peers
  dial. TLS 1.2 is the minimum unless `daemon.tls.minVersion` is `TLSv1.3`; `daemon.tls.ciphers`
  and the HTTP equivalents are validated at load. A certificate expiring within 30 days logs a
  warning and the `noonien_gossip_cert_expiry_seconds` gauge reports the remaining time.
- **`daemon.tls.requireClient: false`** enables TLS encryption without authenticating peers:
  any client can push any node's shard, `daemon.revoked` and `daemon.departed` have no effect (they
  require an mTLS identity), and the peer client-certificate CN safety check applies only when
  `requireClient` is true. Non-default scopes still require mTLS and refuse to start without it.
  The daemon logs the warning: `daemon.tls.requireClient false: TLS encrypts but does not authenticate — any client can push any node's shard, and daemon.revoked / daemon.departed cannot take effect`.

## Sealing at rest

`keyFile` enables AES-256-GCM sealing at rest for shards and objects (including checkpoints,
state, config, blobs, quarantine and the daemon's `.nooniend-peers.json`). Authenticated context
binds ciphertext to the key, its location and its scope, so moving sealed data between scopes is
refused. A wrong key or swapped value fails loudly and plaintext is refused while `keyFile` is set.

- **Key source**: `keyFile` accepts a key file path or `keyring:<name>` (not `file:<path>`). The
  key ring is read through `secret-tool` with service `noonien` and account `<name>`, with a
  literal `keyring.<name>` entry in the settings file (config.json) taking precedence over
  `secret-tool` (`keyring.<name>` values are literal overrides, not references). The key file may
  hold base64, hex or 32 raw bytes.
- **Key file permissions are not enforced**: any readable key file is accepted; protect it with
  mode `0600` (owner-only) or store the key in the keyring instead.
- **Key material**: material that does not decode to a 32-byte base64/hex/raw key is not rejected;
  it is hashed with SHA-256 to 32 bytes and used as the sealing key. Data sealed with that derived
  key later fails as a wrong key if the configuration is switched to a differently provisioned key,
  so use exactly 32 supported bytes per key file.
- **Legacy v1 records**: current v2 records authenticate the key id, location and scope, while
  legacy v1 records use a key-id-only AAD and still decrypt (they are not bound to location/scope);
  a subsequent `noonien reseal` rewrites them as v2. A sealed shared area requires every writer to
  be v2; a node-local sealed store behind `nooniend` remains compatible with v1 peers because the
  daemon decrypts local sealed data to ordinary operations and transfers them over TLS/mTLS.
- **Reseal**: `noonien reseal --new-key-file <path>` seals a plaintext store or rotates keys
  (including daemon peer-knowledge files). It requires `keyFile` in the settings file (config.json);
  to seal a plaintext store, set `keyFile` to the key path and pass the same path. To rotate, pass a
  new key file and put that key at the configured `keyFile` path (or edit `keyFile`) before
  restarting. Distribute the new key to every node before writers resume. It holds an exclusive
  lock only on the `file` backend; on `s3` and `memory` there is no lock or live-writer detection,
  so stop `server-noonien` and `nooniend` manually before running it.

```sh
# Fresh install: first v2 invocation migrates keyFile into the settings file (config.json)
export NOONIEN_KEY_FILE=/etc/noonien/key          # base64, hex or 32 raw bytes
noonien upgrade --check

# Stop server-noonien and nooniend before the file-backend exclusive-lock reseal
noonien reseal --new-key-file /etc/noonien/key    # seal a plaintext store with this key
# For rotation pass /etc/noonien/key.new, then replace the configured key file before restarting

# Start the sealed store afterwards (chmod 600 the key file, or use keyFile: "keyring:<name>")
server-noonien
```

## Upgrade

`noonien upgrade [--check]` validates the layout for the configured `scope` and creates the
non-default scope container when one is configured. It is idempotent: it checks safe shard names
(including one-off shards) and state/config/blob/quarantine objects, creates `scopes/<name>/` on
`file` (on `s3`, writes the sealed-or-plain `.keep` marker under the scoped prefix; `memory` has
no container), and validates the layout so a v1 store upgraded in place needs no shard move
because the default scope stays at the root. Existing markers and derived files are never dropped,
so checkpoints, import markers and export markers survive.

Without `--check` it also writes a starter settings file (config.json, mode `0600`) when none
exists at the effective configuration path. `--check` reports without writing store data, scope
containers or a starter config (the one-time automatic v1 settings migration still writes the
config file once), and an explicit `NOONIEN_CONFIG_FILE` path must already exist.

On the `file` backend, `noonien upgrade` (without `--check`) acquires the exclusive store lock and
refuses while another process holds the shared lock — stop `server-noonien` and `nooniend` first.
On `s3` and `memory` there is no lock or live-writer detection: stop writers manually before
running it. Containers for other scopes listed in `daemon.scopes` are not created by `upgrade`;
configure and mount them per scope. `noonien doctor` does not modify authored shards or
configuration during the check, but may refresh the derived checkpoint.

See [`configuration.md`](configuration.md), [`authentication.md`](authentication.md) and
[`operations.md`](operations.md) for the settings fields, HTTP/daemon authentication and
maintenance procedures.
