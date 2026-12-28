# Security Policy

## Reporting a vulnerability

Please **do not open a public issue** for a security problem. Report it privately to
**info@sequi.company**, or use GitHub's [private vulnerability
reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
on this repository.

Include what you did, what you expected, what happened, and enough detail to reproduce it (version,
environment, a minimal example). We will acknowledge the report as soon as possible and keep you
informed while we work on a fix.

## Scope

server-noonien is a local MCP server that reads and writes JSONL shards through a pluggable sync
backend (a directory or an S3-compatible object store), plus the optional `nooniend` daemon, a
network service that replicates those shards between nodes over HTTP (TLS/mTLS optional). In scope:
a way to make the server or daemon read or write outside its shard directory, execute unintended
code, lose or corrupt shard data, or accept replication from an unauthorised peer.

Out of scope: the underlay network and its credentials (a VPN, a shared mount, an object store, the
daemon's replication port); the effect of running `nooniend` without TLS, since it trusts the
underlay; the MCP client's own configuration; and the sync tool's behaviour in a shared area (its
latency and any conflict copies it leaves — noonien neither verifies nor retransmits them).

Three assumptions the collection gate makes explicit, and does not defend against:

- **A member is benign.** A client certificate proves _which_ member is talking to the daemon, not
  that its reports are true. The gate takes a member's advertised frontier (`/shards`) and the peer
  set it gossips at face value; a member that understates its frontier, or hides a peer from the
  gossip, can cause a deletion to be collected while an operation that should beat it still exists.
- **The mesh is the only path.** A node that has left must not keep receiving operations by another
  route (a shared `file`/`s3` area pointed at the same directory, a backup restore, a second mesh).
  A node bridging two meshes must belong to both, or be departed.
- **Coincident independent naming (the gate's causal scope).** The guarantee is _no causal revival_:
  a tombstone is kept while any replica that had **folded** the element could re-deliver a competing
  operation — a delete needs the element, an add needs only the identities it depends on (nothing
  for an entity, the entity for an observation, both endpoints for a relation). A member that never
  folded an element can still mint a coincident one and, if it is older than a tombstone already
  collected, survive the merge; the fold decides it as a concurrent genesis, not a revival of the
  deleted data. Where a name must never be independently minted for the same logical entity, keep
  the element covered by a retained threshold or depart the peer.

## Process execution

The package spawns external processes only through `execFile`, never a shell:

- `nooniend` runs `tailscale status --json` in `src/gossip/bootstrap.ts` when the operator sets
  `daemon.tailscale: true` (off by default), with constant arguments.
- Keyring lookups run `secret-tool lookup service noonien account <name>` (`src/keyring.ts`) only
  when an operator-configured keyring entry uses `keyring:<name>`; the account name
  comes from operator configuration, never from tool input or a peer, and reaches `execFile` as a
  single argument with no shell expansion.

No tool input or peer-supplied string ever reaches a command line, so the calls carry no injection
path. The MCP server (`server-noonien`) imports neither the daemon nor the Tailscale adapter. A
static scanner may flag the `node:child_process` import itself; that is the capability, not a
vulnerability.

## Runtime and authentication

- **Node 24 or later** is supported (`engines.node >= 24`).
- The stdio server and CLI are local processes under the host's operating-system permissions.
- The Streamable HTTP transport (`/mcp`, `/metrics`, `/admin/reload`) is off by default: when
  enabled with `auth.mode = "off"`, it binds `127.0.0.1:3001` only. A non-loopback bind with
  `auth.mode = "off"` is refused unless `http.allowInsecure: true` is set; that flag exposes every
  route without authentication and is intended only for trusted private networks. With
  `auth.mode = "bearer"`, a non-loopback bind requires TLS (`http.tls`) or `http.behindProxy: true`
  behind a trusted TLS-terminating proxy; `http.allowInsecure` does not relax bearer mode. List
  extra browser or alternate-host origins in `http.allowedOrigins` when they are used. Bearer
  tokens authorize `memory:read`, `memory:write` and `memory:admin`; tool profiles only narrow the
  tools the scopes already allow. Refused tool calls and authentication failures are logged
  structurally. Foreign browser origins and foreign Host headers are refused, and no CORS headers
  are sent.

## Encryption at rest and TLS

- `keyFile` enables optional AES-256-GCM sealing of shards, checkpoints, blobs, state, config,
  quarantine objects and the daemon's `.nooniend-peers.json`, from a key file or the OS keyring
  (`keyring:<name>`, with a `keyring` setting override); `noonien reseal --new-key-file` seals a
  plaintext store (set `keyFile` to that key and pass the same path) or rotates all of them under
  an exclusive store lock on the `file` backend and is resumable; after rotation put the new key at
  the configured `keyFile` path or edit `keyFile` before restarting. A wrong key
  fails loudly and never falls back to plaintext. A shared sealed area requires v2 writers on every
  node; a node-local sealed store behind `nooniend` is compatible with v1 peers because the daemon
  decrypts for transfer.
- TLS 1.2 is the minimum by default; `daemon.tls.minVersion`/`ciphers` and
  `http.tls.minVersion`/`ciphers` are validated at load. A daemon certificate CN must be
  a safe node id. The client always verifies the peer certificate; an expiring certificate is
  reported as `noonien_gossip_cert_expiry_seconds` and a warning.

## Purge and erasure limits

- `noonien forget` erases covered operations from authored shards, checkpoints and quarantine and
  records opaque digests, markers and acks. `--apply` also removes unreferenced blobs where local
  collection is permitted (`memory`, `s3`, a daemon-less `file` store with `gc: true` and no other
  node's shard, or the daemon's gated collection after `blobs.graceMs` in a daemon-owned directory);
  a daemon-less `file` store with `gc: false` keeps them until collection is allowed.
- Applying a pending purge marker or enforced retention erases any attachment blobs the node still
  holds for the purged operations immediately when no remaining operation references them,
  regardless of that gate and grace window.
- The purge view hides covered content in every read, search, export and doctor surface even before
  replicas are replaced.
- Erasure cannot reach copies already exported outside the store, or revoked or unreachable nodes;
  completion is certified only by acknowledgements from reachable replicas and the blob-absence acks
  recorded for collected blobs. `noonien forget` reports a warning for each path recorded by an
  export marker, because a snapshot exported outside the store may still contain purged content.

## Supported versions

Only the latest release is supported with security fixes.
