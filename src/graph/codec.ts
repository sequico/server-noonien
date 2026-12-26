// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { StringDecoder } from "node:string_decoder"
import { sha256Hex } from "../canonical.js"
import { warn } from "../diagnostics.js"
import { nonEmptyTrimmed } from "../env.js"
import type { Operation } from "./operations.js"
import { OperationSchema } from "./operations.js"

/** Serialize one operation as a single JSONL line (no trailing newline). */
export function encodeOperation(op: Operation): string {
  return JSON.stringify(op)
}

/** Serialize operations as one newline-terminated JSONL body (empty when there are none). */
export function encodeOperations(ops: readonly Operation[]): string {
  return ops.length === 0 ? "" : `${ops.map(encodeOperation).join("\n")}\n`
}

/** One rejected line with its location, excerpt and why it was rejected. */
export interface CorruptLineDetail {
  readonly line: number
  readonly excerpt: string
  readonly kind: "malformed" | "invalid"
}

/** The operations decoded from a shard, plus the lines that are corrupt. */
export interface DecodedShard {
  readonly ops: Operation[]
  /**
   * The 1-based numbers of the malformed or invalid lines that are **not** the trailing
   * partial line. A trailing line that does not parse is a torn concurrent append and is
   * safe to drop; every other skip is real corruption a rewrite must not erase, and
   * naming the lines is what makes the refusal that follows actionable.
   */
  readonly corruptedLines: readonly number[]
  /** The same corrupt lines with excerpts, used by doctor/repair diagnostics. */
  readonly corruptDetails: readonly CorruptLineDetail[]
  /** True when the file's last line has no newline (a write cut short). */
  readonly torn: boolean
}

/**
 * The corruption already reported, so the same one is said once and not on every read:
 * a peer that keeps pushing the same corrupt line would otherwise write the same
 * warning every round, for ever. Bounded, because an inbound body decides how many
 * distinct corruptions it can name.
 */
const reported = new Map<string, true>()
const MAX_REPORTED = 1024

/** One skipped line: where it is, and what it said — its text is what identifies it. */
interface Skipped {
  readonly line: number
  readonly text: string
}

/** Report skipped lines once per source and set of lines, naming them. */
function report(kind: string, source: string, skipped: readonly Skipped[]): void {
  // The line's own text is part of the identity, not only its number: the same place
  // holding different corruption is a different fact to report. Hashed rather than
  // held, because the text is as big as the body that carried it.
  const digest = sha256Hex(skipped.map((entry) => entry.text).join("\u0000"))
  const key = `${source}\u0000${kind}\u0000${digest}`
  if (reported.has(key)) {
    return
  }
  reported.set(key, true)
  if (reported.size > MAX_REPORTED) {
    const oldest = reported.keys().next().value
    if (oldest !== undefined) {
      reported.delete(oldest)
    }
  }
  const where = skipped.map((entry) => entry.line).join(", ")
  warn(
    `skipping ${skipped.length} ${kind} in ${source} ` +
      `(${skipped.length === 1 ? "line" : "lines"} ${where})`,
  )
}

interface LineState {
  readonly ops: Operation[]
  readonly malformed: Skipped[]
  readonly invalid: Skipped[]
}

/** Parse one JSONL line; return true when it was malformed (not a valid JSON value). */
function consumeLine(raw: string, line: number, state: LineState): boolean {
  const trimmed = nonEmptyTrimmed(raw)
  if (trimmed === undefined) {
    return false
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    state.malformed.push({ line, text: trimmed })
    return true
  }
  const result = OperationSchema.safeParse(parsed)
  if (result.success) {
    state.ops.push(result.data)
  } else {
    state.invalid.push({ line, text: trimmed })
  }
  return false
}

function reportSkipped(state: LineState, source: string): void {
  if (state.malformed.length > 0) {
    report("malformed line(s)", source, state.malformed)
  }
  if (state.invalid.length > 0) {
    report("invalid operation line(s)", source, state.invalid)
  }
}

/**
 * Decode JSONL text into operations. Malformed and non-operation lines are
 * skipped — a shard being written concurrently never fails a whole read — and each
 * kind of skip is reported **once per source and set of lines**, so neither a corrupt
 * appendix nor a peer repeating the same body once a round can flood stderr.
 */
export function decodeShard(text: string, source = "a shard"): DecodedShard {
  const state: LineState = { ops: [], malformed: [], invalid: [] }
  const lines = text.split("\n")
  // Only a file whose last line has no newline can end in a torn append: the split then
  // leaves no empty element after it. Every other unparsable line is finished corruption,
  // whatever its position, and a rewrite must refuse rather than erase it.
  const torn = text.length > 0 && !text.endsWith("\n")
  const tornLine = torn ? lines.length : 0
  let tornMalformed = false
  for (const [index, raw] of lines.entries()) {
    const line = index + 1
    if (consumeLine(raw, line, state) && line === tornLine) {
      tornMalformed = true
    }
  }
  reportSkipped(state, source)
  const corruptDetails: CorruptLineDetail[] = [
    ...state.malformed.map((entry) => ({ ...entry, kind: "malformed" as const })),
    ...state.invalid.map((entry) => ({ ...entry, kind: "invalid" as const })),
  ]
    .filter((entry) => !(tornMalformed && entry.line === tornLine))
    .sort((a, b) => a.line - b.line)
    .map((entry) => ({
      line: entry.line,
      excerpt: entry.text.slice(0, 120),
      kind: entry.kind,
    }))
  const corruptedLines = corruptDetails.map((entry) => entry.line)
  return {
    ops: state.ops,
    corruptedLines,
    corruptDetails,
    torn,
  }
}

/** Decode JSONL text into operations, dropping every malformed or invalid line. */
export function decodeOperations(text: string, source = "a shard"): Operation[] {
  return decodeShard(text, source).ops
}

/**
 * Close a shard whose last write was cut short: a trailing fragment that is not
 * JSON (a torn append that was never an operation) is dropped, while one that
 * parses as a complete value only gets the newline it lost. Text already ending
 * in a newline is returned unchanged.
 */
export function closeTornTailText(text: string): string {
  if (text === "" || text.endsWith("\n")) {
    return text
  }
  const cut = text.lastIndexOf("\n") + 1
  const fragment = text.slice(cut)
  try {
    JSON.parse(fragment)
    return `${text}\n`
  } catch {
    return text.slice(0, cut)
  }
}

/** Incremental JSONL operation decoder for a streamed snapshot body. */
export interface OperationStreamDecoder {
  /** Feed the next decoded-text or byte chunk; lines may split across chunks. */
  write(chunk: Uint8Array | string): void
  /** Finish decoding and report skipped lines once, returning the operations. */
  end(): Operation[]
}

/** Create a streaming decoder that never buffers the whole snapshot body. */
export function createOperationStreamDecoder(source = "a shard"): OperationStreamDecoder {
  const utf8 = new StringDecoder("utf8")
  const state: LineState = { ops: [], malformed: [], invalid: [] }
  let pending = ""
  let line = 0
  const consume = (text: string): void => {
    pending += text
    for (;;) {
      const newline = pending.indexOf("\n")
      if (newline < 0) {
        return
      }
      const raw = pending.slice(0, newline)
      pending = pending.slice(newline + 1)
      line += 1
      consumeLine(raw, line, state)
    }
  }
  return {
    write(chunk: Uint8Array | string): void {
      consume(typeof chunk === "string" ? chunk : utf8.write(chunk))
    },
    end(): Operation[] {
      const tail = utf8.end()
      if (tail !== "") {
        consume(tail)
      }
      if (pending !== "") {
        line += 1
        consumeLine(pending, line, state)
        pending = ""
      }
      reportSkipped(state, source)
      return state.ops
    },
  }
}
