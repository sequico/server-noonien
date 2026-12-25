// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it } from "vitest"
import {
  buildShardSnapshot,
  headerValue,
  SNAPSHOT_FORMAT,
  SNAPSHOT_FORMAT_VERSION,
  snapshotHeaders,
  snapshotManifestFromHeaders,
} from "../../src/gossip/snapshot.js"
import { materialize } from "../support/operations.js"

describe("versioned content-addressed shard snapshots", () => {
  const ops = materialize(
    [
      { type: "entity.create", name: "Ada", entityType: "person" },
      { type: "observation.add", entityName: "Ada", content: "role: analyst" },
    ],
    "src",
  )

  it("builds a manifest whose address is its compressed content digest", async () => {
    const artifact = await buildShardSnapshot({
      scope: "team",
      node: "src",
      generation: 2,
      maxSeq: 1,
      ops,
    })
    const { manifest } = artifact
    expect(manifest).toMatchObject({
      format: SNAPSHOT_FORMAT,
      version: SNAPSHOT_FORMAT_VERSION,
      scope: "team",
      node: "src",
      generation: 2,
      maxSeq: 1,
      sequenceCount: 2,
      bytes: artifact.body.byteLength,
      compressedBytes: artifact.compressed.byteLength,
      compressedSha256: manifest.address,
    })
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(manifest.address).toMatch(/^[0-9a-f]{64}$/)
    expect(artifact.body.toString("utf8")).toContain('"role: analyst"')
  })

  it("round-trips its manifest headers and refuses a wrong format or address", async () => {
    const artifact = await buildShardSnapshot({
      scope: "default",
      node: "src",
      generation: 0,
      maxSeq: 1,
      ops,
    })
    const headers = snapshotHeaders(artifact.manifest)
    expect(headerValue(headers, "x-noonien-snapshot-format")).toBe(SNAPSHOT_FORMAT)
    expect(headerValue(headers, "x-noonien-snapshot-address")).toBe(artifact.manifest.address)
    const expected = {
      node: "src",
      scope: "default",
      generation: 0,
      maxSeq: 1,
      opsCount: 2,
      bytes: artifact.body.byteLength,
      sha256: artifact.manifest.sha256,
      compressedBytes: artifact.compressed.byteLength,
      compressedSha256: artifact.manifest.compressedSha256,
    }
    expect(snapshotManifestFromHeaders(headers, expected)).toEqual(artifact.manifest)
    expect(snapshotManifestFromHeaders({}, expected)).toBeUndefined()
    expect(() =>
      snapshotManifestFromHeaders({ ...headers, "x-noonien-snapshot-format": "other" }, expected),
    ).toThrow(/unknown snapshot format/)
    expect(() =>
      snapshotManifestFromHeaders({ ...headers, "x-noonien-snapshot-version": "9" }, expected),
    ).toThrow(/unsupported snapshot format version/)
    expect(() =>
      snapshotManifestFromHeaders(
        { ...headers, "x-noonien-snapshot-address": "0".repeat(64) },
        expected,
      ),
    ).toThrow(/content address/)
    for (const [name, header, message] of [
      ["x-noonien-node", "other", /node header/],
      ["x-noonien-generation", "9", /generation header/],
      ["x-noonien-max-seq", "9", /max sequence header/],
      ["x-noonien-length", "99", /length header/],
      ["x-noonien-sha256", "0".repeat(64), /checksum header/],
      ["x-noonien-compressed-sha256", "0".repeat(64), /compressed checksum header/],
    ] as const) {
      expect(() => snapshotManifestFromHeaders({ ...headers, [name]: header }, expected)).toThrow(
        message,
      )
    }
  })
})
