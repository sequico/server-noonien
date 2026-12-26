// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3"
import type { AwsS3Config, S3ListEntry, S3Operations } from "./s3.js"

/**
 * True when a lookup failed because the object is not there — never because the
 * store is broken. A bare 404 can also be `NoSuchBucket` (a misconfigured store),
 * which must not be mistaken for an absent shard: an append under `IfNoneMatch: "*"`
 * would otherwise restart every shard from zero.
 */
export function isS3NotFound(error: unknown): boolean {
  const name = (error as { name?: unknown }).name
  const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode
  return name === "NoSuchKey" || name === "NotFound" || (status === 404 && name !== "NoSuchBucket")
}

function isPreconditionFailed(error: unknown): boolean {
  const name = (error as { name?: unknown }).name
  const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode
  return name === "PreconditionFailed" || name === "ConditionalRequestConflict" || status === 412
}

/**
 * The version token a conditional write must present. S3 always returns a
 * single-part ETag on a successful GET/HEAD; a missing one means the object changed
 * under us, and a multipart ETag (`"<md5>-<n>"`) is not a valid `If-Match` token, so
 * both fail loudly rather than guarding a write with a token that can never match.
 */
export function requireEtag(key: string, etag: string | undefined): string {
  if (etag === undefined || etag === "") {
    throw new Error(`object ${key} has no ETag; conditional writes need a version token`)
  }
  if (etag.includes("-")) {
    throw new Error(`object ${key} has a multipart ETag; conditional writes are unsupported`)
  }
  return etag
}

interface S3ListedObject {
  readonly Key?: string | undefined
  readonly ETag?: string | undefined
  readonly Size?: number | undefined
  readonly LastModified?: Date | undefined
}

interface S3ResponseBody {
  transformToByteArray?: () => Promise<Uint8Array>
  transformToString?: () => Promise<string>
}

function lastModifiedField(date: Date | undefined): { readonly modifiedAt?: number } {
  if (date === undefined) {
    return {}
  }
  return { modifiedAt: date.getTime() }
}

function toListEntry(object: S3ListedObject): S3ListEntry | undefined {
  if (object.Key === undefined) {
    return undefined
  }
  return {
    key: object.Key,
    version: object.ETag ?? "",
    size: object.Size ?? 0,
    ...lastModifiedField(object.LastModified),
  }
}

async function readS3Body(body: S3ResponseBody | undefined): Promise<string | Uint8Array> {
  if (body === undefined) {
    return ""
  }
  if (typeof body.transformToByteArray === "function") {
    return new Uint8Array(await body.transformToByteArray())
  }
  if (typeof body.transformToString === "function") {
    return await body.transformToString()
  }
  return ""
}

/**
 * Adapt an AWS S3 client to the shard store's object operations. This module is
 * loaded lazily by {@link S3Backend}, so the SDK is only required when the S3
 * backend is actually selected.
 */
export function createAwsS3Operations(config: AwsS3Config): S3Operations {
  const client = new S3Client({
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    ...(config.endpoint === undefined ? {} : { endpoint: config.endpoint }),
  })
  const listEntries = async (prefix: string): Promise<S3ListEntry[]> => {
    const entries: S3ListEntry[] = []
    let token: string | undefined
    do {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: config.bucket,
          Prefix: prefix,
          ContinuationToken: token,
        }),
      )
      for (const object of page.Contents ?? []) {
        const entry = toListEntry(object)
        if (entry !== undefined) {
          entries.push(entry)
        }
      }
      token = page.NextContinuationToken
    } while (token !== undefined)
    return entries
  }
  return {
    async list(prefix: string): Promise<string[]> {
      return (await listEntries(prefix)).map((entry) => entry.key)
    },
    listEntries,

    async getVersioned(key: string) {
      try {
        const object = await client.send(new GetObjectCommand({ Bucket: config.bucket, Key: key }))
        const content = await readS3Body(object.Body as S3ResponseBody | undefined)
        // The raw token, like `head`: reading a shard must not depend on the token being
        // usable in a conditional write. The write path refuses an unusable one.
        return {
          content,
          version: object.ETag ?? "",
          ...lastModifiedField(object.LastModified),
        }
      } catch (error) {
        if (isS3NotFound(error)) {
          return undefined
        }
        throw error
      }
    },

    async head(key: string) {
      try {
        const object = await client.send(new HeadObjectCommand({ Bucket: config.bucket, Key: key }))
        // The raw token, whatever it is: a stamp is a *read* fact, and refusing to
        // answer it over a multipart ETag would fail every read of the shard — the
        // store itself rejects a conditional write carrying such a token, which is
        // where the refusal belongs.
        return {
          version: object.ETag ?? "",
          size: object.ContentLength ?? 0,
          ...lastModifiedField(object.LastModified),
        }
      } catch (error) {
        if (isS3NotFound(error)) {
          return undefined
        }
        throw error
      }
    },

    async putConditional(key: string, content: string | Uint8Array, version: string | undefined) {
      try {
        const etag = version === undefined ? undefined : requireEtag(key, version)
        await client.send(
          new PutObjectCommand({
            Bucket: config.bucket,
            Key: key,
            Body: content,
            ...(etag === undefined ? { IfNoneMatch: "*" } : { IfMatch: etag }),
          }),
        )
        return true
      } catch (error) {
        if (isPreconditionFailed(error)) {
          return false
        }
        throw error
      }
    },

    async delete(key: string, version?: string) {
      try {
        const input: Record<string, unknown> = { Bucket: config.bucket, Key: key }
        if (version !== undefined) {
          input["IfMatch"] = requireEtag(key, version)
        }
        await client.send(new DeleteObjectCommand(input as never))
        return true
      } catch (error) {
        if (isPreconditionFailed(error)) {
          return false
        }
        throw error
      }
    },
  }
}
