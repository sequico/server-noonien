// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { isRecord } from "./canonical.js"
import {
  CLIENTS,
  type ClientDefinition,
  clientById,
  clientSnippet,
  ensureEntryContainer,
  entryContainer,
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

function assertSetupTransport(transport: string | undefined): void {
  if (transport !== undefined && transport !== "stdio") {
    throw new Error(
      `setup transport ${JSON.stringify(transport)} is not available yet; only stdio is supported`,
    )
  }
}

async function resolveSetupClient(
  options: SetupOptions,
  env: NodeJS.ProcessEnv,
): Promise<ClientDefinition | undefined> {
  if (options.client === undefined) {
    return detectClient(env)
  }
  const selected = clientById(options.client)
  if (selected === undefined) {
    throw new Error(
      `unknown client ${JSON.stringify(options.client)}; supported: ${CLIENTS.map((client) => client.id).join(", ")}`,
    )
  }
  return selected
}

async function readClientConfig(
  path: string,
): Promise<{ readonly original: string; readonly exists: boolean }> {
  try {
    const original = await readFile(path, "utf8")
    return { original, exists: true }
  } catch (error) {
    if (isNotFound(error)) {
      return { original: "", exists: false }
    }
    throw error
  }
}

function parseClientConfig(path: string, original: string): Record<string, unknown> {
  try {
    const raw: unknown = original.trim() === "" ? {} : JSON.parse(original)
    if (!isRecord(raw)) {
      throw new Error("expected a JSON object")
    }
    return raw
  } catch (error) {
    throw new Error(
      `cannot parse ${path}: ${describe(error)}; ` +
        "use `noonien setup --print` and edit it by hand",
    )
  }
}

function mergeServerEntry(
  parsed: Record<string, unknown>,
  selected: ClientDefinition,
  path: string,
  force: boolean,
): void {
  const container = ensureEntryContainer(parsed, selected.shape)
  if (container[SERVER_ENTRY_NAME] !== undefined && !force) {
    throw new Error(
      `${selected.name} already has a "${SERVER_ENTRY_NAME}" entry in ${path}; pass --force to overwrite it`,
    )
  }
  const entry = selected.snippet(SERVER_ENTRY_NAME)
  const written = (entryContainer(entry, selected.shape) ?? {}) as Record<string, unknown>
  container[SERVER_ENTRY_NAME] = written[SERVER_ENTRY_NAME]
}

async function writeClientConfig(
  path: string,
  original: string,
  after: string,
  exists: boolean,
): Promise<void> {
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

/** Run `noonien setup`. */
export async function runSetup(
  options: SetupOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  assertSetupTransport(options.transport)
  const selected = await resolveSetupClient(options, env)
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
  const { original, exists } = await readClientConfig(path)
  const parsed = parseClientConfig(path, original)
  mergeServerEntry(parsed, selected, path, options.force)
  const after = `${JSON.stringify(parsed, null, 2)}\n`
  if (options.dryRun) {
    process.stdout.write(`would write ${path}\n`)
    printDiff(original, after)
    return
  }
  await writeClientConfig(path, original, after, exists)
}
