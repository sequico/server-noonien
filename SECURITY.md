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
gossip TCP port), the effect of running the gossip daemon without TLS (it trusts the underlay), and
the MCP client's own configuration, and the sync tool's own behaviour in a shared area (its latency,
and the conflict copies it may leave — noonien neither verifies nor retransmits).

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
  `NOONIEND_TAILSCALE=true` (off by default), with constant arguments.
- Keyring lookups run `secret-tool lookup service noonien account <name>` (`src/keyring.ts`) only
  when an operator-configured keyring entry or event secret uses `keyring:<name>`; the account name
  comes from operator configuration, never from tool input or a peer, and reaches `execFile` as a
  single argument with no shell expansion.

No tool input or peer-supplied string ever reaches a command line, so the calls carry no injection
path. The MCP server (`server-noonien`) imports neither the daemon nor the Tailscale adapter. A
static source scanner flags the `node:child_process` import itself (`MTC-SRC-002` in mcprush's
trust report for the listing): that is the capability, not a vulnerability.

## Runtime and authentication

- **Node 24 or later** is supported (`engines.node >= 24`); the development and CI baseline is Node 26.
- The stdio server and CLI are local processes under the host's operating-system permissions.
- The Streamable HTTP transport (`/mcp`, `/metrics`, `/admin/profile`, `/admin/reload`, `/blobs`,
  `/ui`) is off by default and binds loopback; exposing it requires authentication
  (`NOONIEN_AUTH=bearer|oauth|hybrid`),
  explicit allowed origins, and TLS when non-loopback. Tokens and OAuth scopes authorize
  `memory:read`, `memory:write` and `memory:admin`; tool profiles only narrow the tools the
  scopes already allow. Refused tool calls and authentication failures are logged structurally.
- The local viewer is read-only unless an explicit admin token or `memory:admin` scope is present;
  non-loopback binds require a token plus TLS or a trusted TLS-terminating proxy, reject foreign
  browser origins and send a strict CSP without CORS headers.

## Encryption at rest and TLS

- `NOONIEN_KEY_FILE` enables optional AES-256-GCM sealing of shards, checkpoints, blobs, state,
  config, quarantine objects and the daemon's `.nooniend-peers.json`, from a key file or the OS
  keyring (`keyring:<name>`, with `NOONIEN_KEYRING_<name>` override); `noonien reseal
  --new-key-file` rotates all of them under an exclusive store lock and is resumable. A wrong key
  fails loudly and never falls back to plaintext. A shared sealed area requires v2 writers on every
  node; a node-local sealed store behind `nooniend` is compatible with v1 peers because the daemon
  decrypts for transfer.
- TLS 1.2 is the minimum by default; `NOONIEND_TLS_MIN_VERSION`/`_CIPHERS` and
  `NOONIEN_HTTP_TLS_MIN_VERSION`/`_CIPHERS` are validated at load. A daemon certificate CN must be
  a safe node id. The client always verifies the peer certificate; an expiring certificate is
  reported as `noonien_gossip_cert_expiry_seconds` and a warning.

## Purge and erasure limits

`noonien forget` erases covered operations from authored shards, checkpoints, quarantine and
unreferenced blobs and records opaque digests/markers/acks; the purge view hides covered content in
every read, search, export and doctor surface even before replicas are replaced. Erasure cannot
reach copies already exported outside the store, revoked or unreachable nodes, or content delivered
to an external webhook with `payload: "content"`; completion is certified only by acknowledgements
from reachable replicas and blob-absence acks. Exported snapshot paths are reported as warnings.

## Supported versions

Only the latest release is supported with security fixes.
