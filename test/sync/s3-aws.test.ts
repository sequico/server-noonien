// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { describe, expect, it, vi } from "vitest"
import { createAwsS3Operations, isS3NotFound, requireEtag } from "../../src/sync/s3-aws.js"

const { send } = vi.hoisted(() => ({ send: vi.fn() }))

vi.mock("@aws-sdk/client-s3", () => {
  class Command {
    readonly input: unknown
    constructor(input: unknown) {
      this.input = input
    }
  }
  return {
    GetObjectCommand: class extends Command {},
    HeadObjectCommand: class extends Command {},
    ListObjectsV2Command: class extends Command {},
    PutObjectCommand: class extends Command {},
    S3Client: class {
      send = send
    },
  }
})

/** The shape the AWS SDK reports a failed request with. */
function failure(name: string, httpStatusCode: number): unknown {
  return { name, $metadata: { httpStatusCode } }
}

describe("isS3NotFound", () => {
  it("reads a missing object as absent", () => {
    expect(isS3NotFound(failure("NoSuchKey", 404))).toBe(true)
    expect(isS3NotFound(failure("NotFound", 404))).toBe(true)
    expect(isS3NotFound(failure("SomethingNew", 404))).toBe(true)
  })

  it("never reads a broken store as an absent shard", () => {
    // An append under `IfNoneMatch: "*"` on a bucket that does not exist would
    // restart every shard from zero, so a bare 404 that names the bucket is a
    // configuration error, not a missing object.
    expect(isS3NotFound(failure("NoSuchBucket", 404))).toBe(false)
    expect(isS3NotFound(failure("AccessDenied", 403))).toBe(false)
    expect(isS3NotFound(failure("InternalError", 500))).toBe(false)
    expect(isS3NotFound(new Error("network down"))).toBe(false)
  })
})

describe("requireEtag", () => {
  it("passes a single-part ETag through as the version token", () => {
    expect(requireEtag("n1.jsonl", '"d41d8cd98f00b204e9800998ecf8427e"')).toBe(
      '"d41d8cd98f00b204e9800998ecf8427e"',
    )
  })

  it("refuses a token no conditional write could present", () => {
    expect(() => requireEtag("n1.jsonl", undefined)).toThrow(/no ETag/)
    expect(() => requireEtag("n1.jsonl", "")).toThrow(/no ETag/)
    expect(() => requireEtag("n1.jsonl", '"d41d8cd98f00b204e9800998ecf8427e-3"')).toThrow(
      /multipart/,
    )
  })
})

describe("createAwsS3Operations", () => {
  const settings = {
    bucket: "b",
    region: "us-east-1",
    endpoint: undefined,
    forcePathStyle: false,
  }

  it("reads and stats a multipart ETag normally, refusing only the conditional write", async () => {
    const operations = createAwsS3Operations(settings)
    send.mockResolvedValueOnce({
      Body: { transformToString: async () => "a\n" },
      ETag: '"d41d8cd98f00b204e9800998ecf8427e-3"',
    })
    expect(await operations.getVersioned("noonien/n1.jsonl")).toEqual({
      content: "a\n",
      version: '"d41d8cd98f00b204e9800998ecf8427e-3"',
    })
    send.mockResolvedValueOnce({})
    await expect(operations.putConditional("noonien/n1.jsonl", "b\n", '"x-3"')).rejects.toThrow(
      /multipart/,
    )
  })

  it("refuses a conditional write against a missing ETag", async () => {
    const operations = createAwsS3Operations(settings)
    send.mockResolvedValueOnce({ Body: { transformToString: async () => "a\n" } })
    expect(await operations.getVersioned("noonien/n1.jsonl")).toEqual({
      content: "a\n",
      version: "",
    })
    send.mockResolvedValueOnce({})
    await expect(operations.putConditional("noonien/n1.jsonl", "b\n", "")).rejects.toThrow(
      /no ETag/,
    )
  })
})
