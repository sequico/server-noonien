// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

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

// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: marker parsing validates every export field and timestamp
function parseMarker(raw: unknown): ExportMarker | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined
  }
  const record = raw as Record<string, unknown>
  let lastExport: ExportMarker["lastExport"]
  if (record["lastExport"] !== undefined) {
    const value = record["lastExport"]
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return undefined
    }
    const entry = value as Record<string, unknown>
    if (
      typeof entry["time"] !== "string" ||
      !isIsoTimestamp(entry["time"]) ||
      typeof entry["file"] !== "string" ||
      typeof entry["format"] !== "string"
    ) {
      return undefined
    }
    lastExport = { time: entry["time"], file: entry["file"], format: entry["format"] }
  }
  let retained: readonly string[] = []
  if (record["retained"] !== undefined) {
    const value = record["retained"]
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      return undefined
    }
    retained = [...(value as string[])]
  }
  let lastVerified: ExportMarker["lastVerified"]
  if (record["lastVerified"] !== undefined) {
    const value = record["lastVerified"]
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return undefined
    }
    const entry = value as Record<string, unknown>
    if (
      typeof entry["time"] !== "string" ||
      !isIsoTimestamp(entry["time"]) ||
      typeof entry["file"] !== "string" ||
      (entry["result"] !== "ok" &&
        entry["result"] !== "failed" &&
        entry["result"] !== "unverified") ||
      (entry["digest"] !== undefined && typeof entry["digest"] !== "string")
    ) {
      return undefined
    }
    lastVerified = {
      time: entry["time"],
      file: entry["file"],
      digest: entry["digest"] as string | undefined,
      result: entry["result"] as "ok" | "failed" | "unverified",
    }
  }
  return {
    ...(lastExport === undefined ? {} : { lastExport }),
    retained,
    ...(lastVerified === undefined ? {} : { lastVerified }),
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
