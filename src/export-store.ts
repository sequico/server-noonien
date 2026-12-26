// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { isRecord } from "./canonical.js"
import { isIsoTimestamp } from "./iso.js"
import { readJsonObject, stateKey, writeJsonObject } from "./layout.js"
import type { SyncBackend } from "./sync/backend.js"

export interface ExportMarker {
  readonly lastExport?: {
    readonly time: string
    readonly file: string
    readonly format: string
  }
  readonly retained: readonly string[]
  readonly lastVerified?: {
    readonly time: string
    readonly file: string
    readonly digest: string | undefined
    readonly result: "ok" | "failed" | "unverified"
  }
}

/** Read this node's export marker from `state/<node>/export.json`. */
export async function readExportMarker(
  backend: SyncBackend,
  nodeId: string,
): Promise<ExportMarker | undefined> {
  let found: { readonly value: unknown } | undefined
  try {
    found = await readJsonObject<unknown>(backend, stateKey(nodeId, "export.json"))
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined
    }
    throw error
  }
  return found === undefined ? undefined : parseMarker(found.value)
}

/** Replace this node's export marker. */
export async function writeExportMarker(
  backend: SyncBackend,
  nodeId: string,
  marker: ExportMarker,
): Promise<void> {
  await writeJsonObject(backend, stateKey(nodeId, "export.json"), marker)
}

interface ParsedField<T> {
  readonly ok: boolean
  readonly value?: T | undefined
}

function parseLastExport(value: unknown): ParsedField<ExportMarker["lastExport"]> {
  if (value === undefined) {
    return { ok: true }
  }
  if (!isRecord(value)) {
    return { ok: false }
  }
  const entry = value
  if (
    typeof entry["time"] !== "string" ||
    !isIsoTimestamp(entry["time"]) ||
    typeof entry["file"] !== "string" ||
    typeof entry["format"] !== "string"
  ) {
    return { ok: false }
  }
  return {
    ok: true,
    value: { time: entry["time"], file: entry["file"], format: entry["format"] },
  }
}

function parseRetained(value: unknown): readonly string[] | null {
  if (value === undefined) {
    return []
  }
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    return null
  }
  return [...(value as string[])]
}

function parseLastVerified(value: unknown): ParsedField<ExportMarker["lastVerified"]> {
  if (value === undefined) {
    return { ok: true }
  }
  if (!isRecord(value)) {
    return { ok: false }
  }
  const entry = value
  if (
    typeof entry["time"] !== "string" ||
    !isIsoTimestamp(entry["time"]) ||
    typeof entry["file"] !== "string" ||
    (entry["result"] !== "ok" &&
      entry["result"] !== "failed" &&
      entry["result"] !== "unverified") ||
    (entry["digest"] !== undefined && typeof entry["digest"] !== "string")
  ) {
    return { ok: false }
  }
  return {
    ok: true,
    value: {
      time: entry["time"],
      file: entry["file"],
      digest: entry["digest"] as string | undefined,
      result: entry["result"] as "ok" | "failed" | "unverified",
    },
  }
}

function parseMarker(raw: unknown): ExportMarker | undefined {
  if (!isRecord(raw)) {
    return undefined
  }
  const record = raw
  const lastExport = parseLastExport(record["lastExport"])
  if (!lastExport.ok) {
    return undefined
  }
  const retained = parseRetained(record["retained"])
  if (retained === null) {
    return undefined
  }
  const lastVerified = parseLastVerified(record["lastVerified"])
  if (!lastVerified.ok) {
    return undefined
  }
  return {
    ...(lastExport.value === undefined ? {} : { lastExport: lastExport.value }),
    retained,
    ...(lastVerified.value === undefined ? {} : { lastVerified: lastVerified.value }),
  }
}

/** The scope-wide union of every node's export marker under `state/<node>/export.json`. */
export async function readAllExportMarkers(
  backend: SyncBackend,
): Promise<ReadonlyMap<string, ExportMarker>> {
  const markers = new Map<string, ExportMarker>()
  const objects = await backend.listObjects("state/")
  for (const object of objects) {
    const segments = object.key.split("/")
    if (segments.length !== 3 || segments[0] !== "state" || segments[2] !== "export.json") {
      continue
    }
    const node = segments[1]
    if (node === undefined) {
      continue
    }
    const objectRead = await backend.getObject(object.key)
    if (objectRead === undefined) {
      continue
    }
    try {
      const marker = parseMarker(JSON.parse(Buffer.from(objectRead.bytes).toString("utf8")))
      if (marker !== undefined) {
        markers.set(node, marker)
      }
    } catch {
      // A corrupt marker is ignored here.
    }
  }
  return markers
}
