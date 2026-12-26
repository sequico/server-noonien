# Scopes and deployment

## At a glance

- A **scope** is a partition of the mesh chosen by deployment (the `scope`
  setting), never by a tool parameter.
- `default` keeps shards at the store root; a named scope lives under
  `scopes/<name>/` with its own shards, state, config, blobs, quarantine and
  daemon knowledge.
- **Non-default scopes require mTLS** and a certificate URI SAN grant
  (`urn:noonien:scope:<name>` or `noonien://scope/<name>`). URI grants are an
  exact allowlist: a certificate with no URI grant serves `default` only, while
  one with any URI grant serves only the listed scopes, so list `default` too
  when it is also needed. Plain HTTP serves only `default`, and a daemon
  configured with a non-default scope refuses to start unless mTLS is enabled on
  both ends (`daemon.tls.cert`/`key` and `requireClient` true, the default).
- A daemon serves the scopes listed in `daemon.scopes`; every route except
  `/info` accepts `?scope=<name>` (malformed `400`, ungranted/unserved `403`).
- `keyFile` seals the whole store at rest with AES-256-GCM; sealed data
  is authenticated against its key and location, a wrong key or swapped value
  fails loudly and plaintext is refused (legacy v1 sealed records still decrypt).
  `noonien reseal` seals a plaintext store or rotates it.

Every environment variable shown in this guide is a first-start migration input
for the matching `config.json` field (`scope`, `dir`, `nodeId`, `keyFile`,
`daemon.scopes`, `daemon.tls.*`, `daemon.tailscale`, `daemon.peers`); once
`config.json` exists, edit those fields instead (see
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
noonien upgrade           # exclusive lock: creates scopes/team/ (stop running services first)

# config.json is the single runtime source; start both services.
server-noonien
nooniend
```

The node certificate carries a SAN for the address peers dial and URI grants for
both `default` and `team` (`URI:urn:noonien:scope:default,URI:urn:noonien:scope:team`);
URI grants are an exact allowlist, so a node that serves `default` must list it
alongside any non-default grant.

## Scope behavior

A scope is a partition of the mesh selected by deployment (`scope` setting), never by a tool
parameter. The default scope keeps the v1 store layout at the root; a non-default scope lives under
`scopes/<name>/`.

- Each scope has its own shards, one-off shards (`<node>-import`, `<node>-restore`, `<node>-daemon`),
  daemon knowledge, digest, watermark and collection gate.
- Scopes require mTLS for replication: certificate URI SAN grants
  (`urn:noonien:scope:<name>` or `noonien://scope/<name>`) are the exact set of
  scopes the certificate may access — with no URI grant the certificate serves
  `default` only, while any URI grant serves only the listed scopes (`default`
  included only when listed). Plain HTTP serves only `default`, and configuring a
  non-default daemon scope without mTLS fails at startup.
- `daemon.scopes` lists the scopes a daemon serves and replicates. The daemon advertises the
  additive capabilities `digest`, `v2`, `scopes`, `coverage`, `sync-view`, `snapshots` and `blobs`;
  every route except `/info` takes an optional `?scope=<name>` parameter (malformed `400`, ungranted
  or unserved `403`, each naming the scope).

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

## Upgrade and encryption

`noonien upgrade [--check]` validates the layout and creates the scope container when configured;
without `--check` it refuses a live writer via the exclusive store lock on `file` (stop the MCP
server and `nooniend` first) and writes the default structured configuration file when none exists;
no shard moves are needed and existing markers are preserved (see
[`configuration.md`](configuration.md)).

`keyFile` enables AES-256-GCM sealing at rest for shards and objects (including checkpoints,
state, config, blobs, quarantine and the daemon's `.nooniend-peers.json`). Authenticated context
binds ciphertext to the key, its location and its scope, so moving sealed data between scopes is
refused. The key comes from that
file (base64, hex or 32 raw bytes) or from the OS keyring with `keyFile: "keyring:<name>"`
(resolved through `secret-tool` under service `noonien`, account `<name>`, or the matching
`keyring` setting entry). A wrong key fails loudly and never falls back to
plaintext. A sealed shared area requires every writer to be v2; a node-local sealed store behind
`nooniend` remains compatible with v1 peers because the v2 daemon transfers ordinary operations over
mTLS. `noonien reseal --new-key-file <path>` seals a plaintext store or rotates keys under the
exclusive lock on the `file` backend (including daemon peer-knowledge files); stop the MCP server
and `nooniend` before running it, then start them again afterwards. For a fresh install, the first
v2 invocation migrates `NOONIEN_KEY_FILE` into the `keyFile` setting; on an existing v2 install
edit `keyFile` in `config.json` instead. To seal a plaintext store, pass the configured key path;
to rotate, pass a new key file and put that key at the configured `keyFile` path (or edit
`config.json`) before restarting. Distribute the new key to every node before writers resume.

```sh
# Fresh install: first v2 invocation migrates keyFile into config.json
export NOONIEN_KEY_FILE=/etc/noonien/key          # base64, hex or 32 raw bytes
noonien upgrade --check

# Stop server-noonien and nooniend before the file-backend exclusive-lock reseal
noonien reseal --new-key-file /etc/noonien/key    # seal a plaintext store with this key
# For rotation pass /etc/noonien/key.new, then replace the configured key file before restarting

# Start the sealed store afterwards
server-noonien
```

## Certificates and upgrade

Each peer's certificate CN is its node id and must be a safe node id; the daemon refuses to start
with a certificate whose CN is not. Scope grants come from URI SANs
(`urn:noonien:scope:<name>` or `noonien://scope/<name>`). They are an exact allowlist: with no URI
grant the certificate serves `default` only; with any URI grant it serves only the listed scopes,
so include `URI:urn:noonien:scope:default` whenever `default` is also needed. The certificate also
needs a SAN matching the address peers dial. TLS 1.2 is the minimum unless
`daemon.tls.minVersion` is `TLSv1.3`; `daemon.tls.ciphers` and the HTTP equivalents are validated
at load. A certificate expiring within
30 days logs a warning and the `noonien_gossip_cert_expiry_seconds` gauge reports the remaining time.

`noonien upgrade` is idempotent: it validates safe shard names (including one-off shards),
state/config/blob/quarantine objects and scope containers, creates the `scopes/` container when a
non-default scope is configured, and (without `--check`) refuses while a shared store lock is held
(`file` backend) or a live writer exists.
No marker or derived file is dropped, so a v1 store upgraded in place keeps its checkpoint, import
marker and export marker. A legacy directory needs no shard move because the default scope
remains at the store root.
