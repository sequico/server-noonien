// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import {
  CLIENTS,
  type ClientDefinition,
  clientById,
  clientSnippet,
  ensureEntryContainer,
  genericSnippet,
  SERVER_ENTRY_NAME,
} from "./clients.js"
import { describe, isNotFound } from "./errors.js"

/** Options of `noonien setup`. */
export interface SetupOptions {
  readonly client?: string | undefined
  readonly dryRun: boolean
  readonly force: boolean
  readonly print: boolean
  readonly transport: string | undefined
}

/** Detect the first supported client whose configuration file already exists. */
async function detectClient(env: NodeJS.ProcessEnv): Promise<ClientDefinition | undefined> {
  const platform = process.platform
  for (const client of CLIENTS) {
    try {
      await readFile(client.configPath(env, platform), "utf8")
      return client
    } catch (error) {
      if (!isNotFound(error)) {
        throw error
      }
    }
  }
  return undefined
}

/** A readable before/after diff of the configuration JSON. */
function printDiff(before: string, after: string): void {
  const beforeLines = before.split("\n")
  const afterLines = after.split("\n")
  const max = Math.max(beforeLines.length, afterLines.length)
  const lines: string[] = []
  for (let index = 0; index < max; index += 1) {
    const oldLine = beforeLines[index]
    const newLine = afterLines[index]
    if (oldLine === newLine) {
      lines.push(`  ${oldLine ?? ""}`)
    } else {
      if (oldLine !== undefined) {
        lines.push(`- ${oldLine}`)
      }
      if (newLine !== undefined) {
        lines.push(`+ ${newLine}`)
      }
    }
  }
  process.stdout.write(`${lines.join("\n")}\n`)
}

/** Run `noonien setup`. */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: setup detects clients, writes configs and prints snippets
export async function runSetup(
  options: SetupOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (options.transport !== undefined && options.transport !== "stdio") {
    throw new Error(
      `setup transport ${JSON.stringify(options.transport)} is not available yet; only stdio is supported`,
    )
  }
  const selected =
    options.client === undefined ? await detectClient(env) : clientById(options.client)
  if (options.client !== undefined && selected === undefined) {
    throw new Error(
      `unknown client ${JSON.stringify(options.client)}; supported: ${CLIENTS.map((client) => client.id).join(", ")}`,
    )
  }
  if (options.print) {
    process.stdout.write(selected === undefined ? genericSnippet() : clientSnippet(selected))
    return
  }
  if (selected === undefined) {
    throw new Error(
      `no supported client configuration detected (${CLIENTS.map((client) => client.id).join(", ")}); ` +
        "pass --client <id> or use --print for a snippet",
    )
  }
  const path = selected.configPath(env, process.platform)
  let original = ""
  let exists = true
  try {
    original = await readFile(path, "utf8")
  } catch (error) {
    if (isNotFound(error)) {
      exists = false
    } else {
      throw error
    }
  }
  let parsed: Record<string, unknown>
  try {
    const raw: unknown = original.trim() === "" ? {} : JSON.parse(original)
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("expected a JSON object")
    }
    parsed = raw as Record<string, unknown>
  } catch (error) {
    throw new Error(
      `cannot parse ${path}: ${describe(error)}; ` +
        "use `noonien setup --print` and edit it by hand",
    )
  }
  const container = ensureEntryContainer(parsed, selected.shape)
  if (container[SERVER_ENTRY_NAME] !== undefined && !options.force) {
    throw new Error(
      `${selected.name} already has a "${SERVER_ENTRY_NAME}" entry in ${path}; pass --force to overwrite it`,
    )
  }
  const entry = selected.snippet(SERVER_ENTRY_NAME)
  const written = (entryContainerOf(entry, selected) ?? {}) as Record<string, unknown>
  container[SERVER_ENTRY_NAME] = written[SERVER_ENTRY_NAME]
  const after = `${JSON.stringify(parsed, null, 2)}\n`
  if (options.dryRun) {
    process.stdout.write(`would write ${path}\n`)
    printDiff(original, after)
    return
  }
  await mkdir(dirname(path), { recursive: true })
  if (exists) {
    await copyFile(path, `${path}.bak`)
  }
  await writeFile(path, after)
  process.stdout.write(`${exists ? "updated" : "created"} ${path}\n`)
  if (exists) {
    printDiff(original, after)
  }
}

/** The entry map of a snippet object produced by `ClientDefinition.snippet`. */
function entryContainerOf(
  snippet: Record<string, unknown>,
  client: ClientDefinition,
): Record<string, unknown> | undefined {
  if (client.shape === "opencode") {
    const mcp = snippet["mcp"] as Record<string, unknown> | undefined
    return mcp?.["servers"] as Record<string, unknown> | undefined
  }
  return snippet[client.shape] as Record<string, unknown> | undefined
}
