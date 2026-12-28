// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * F39 documentation accuracy gate: tools, resources, routes, capabilities, CLI
 * commands, environment variables, cross-references, relative links and anchors
 * agree with the code and the documentation set.
 */
import { execFileSync } from "node:child_process"
import { accessSync, readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
let failures = 0
const fail = (message) => {
  process.stderr.write(`docs-check: ${message}\n`)
  failures += 1
}

function sourceFiles(dir) {
  const files = []
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry)
    if (statSync(path).isDirectory()) {
      files.push(...sourceFiles(path))
    } else if (path.endsWith(".ts")) {
      files.push(path)
    }
  }
  return files
}

const srcFiles = sourceFiles(join(root, "src"))
const allSource = srcFiles.map((file) => readFileSync(file, "utf8")).join("\n")
const readme = readFileSync(join(root, "README.md"), "utf8")
const configDoc = readFileSync(join(root, "docs", "configuration.md"), "utf8")
const legacyEnvDoc = readFileSync(join(root, "docs", "configuration-env.md"), "utf8")
const configDocs = `${configDoc}\n${legacyEnvDoc}`
const protocolDoc = readFileSync(join(root, "docs", "protocol.md"), "utf8")

function section(markdown, startHeading, endHeading) {
  const start = markdown.indexOf(startHeading)
  const end = endHeading === undefined ? markdown.length : markdown.indexOf(endHeading, start + 1)
  return start < 0 ? "" : markdown.slice(start, end < 0 ? markdown.length : end)
}

// 1. Tools: src registrations vs README table.
const toolSurfaceSource = readFileSync(join(root, "src", "tool-surface.ts"), "utf8")
const groupBlock = /EXTENSION_GROUP_ACTIONS = \{([\s\S]*?)\n\} as const/.exec(
  toolSurfaceSource,
)?.[1]
const actionNames = new Set()
for (const match of toolSurfaceSource.matchAll(
  /(?:FIND_MEMORY_ACTIONS|EDIT_MEMORY_ACTIONS|LEGACY_EDIT_ACTIONS) = \[([\s\S]*?)\] as const/g,
)) {
  for (const name of (match[1] ?? "").matchAll(/"([a-z_]+)"/g)) {
    if (name[1] !== undefined) actionNames.add(name[1])
  }
}
const legacyGroupsBlock = /LEGACY_EXTENSION_GROUP_ACTIONS = \{([\s\S]*?)\n\} as const/.exec(
  toolSurfaceSource,
)?.[1]
for (const name of (legacyGroupsBlock ?? "").matchAll(/"([a-z_]+)"/g)) {
  if (name[1] !== undefined) actionNames.add(name[1])
}
const registered = new Set(
  [...allSource.matchAll(/server\.registerTool\(\s*"([a-z_]+)"/g)]
    .map((match) => match[1])
    .filter((name) => name !== undefined && !actionNames.has(name)),
)
for (const match of (groupBlock ?? "").matchAll(/^\s{2}([a-z_]+):/gm)) {
  if (match[1] !== undefined) {
    registered.add(match[1])
  }
}
const toolsSection = section(readme, "## Tools", "## Drop-in compatibility")
const documentedTools = new Set(
  [...toolsSection.matchAll(/^\| `([a-z_]+)`\s*\|/gm)].map((match) => match[1]),
)
for (const tool of registered) {
  if (!documentedTools.has(tool)) {
    fail(`registered tool ${tool} is missing from the README tools table`)
  }
}
for (const tool of documentedTools) {
  if (!registered.has(tool)) {
    fail(`README tools table lists ${tool}, which is not registered in src/`)
  }
}

// 2. Resources: every registered memory:// template appears in the README table.
const resourcesSource = readFileSync(join(root, "src", "resources.ts"), "utf8")
const resourceTemplates = new Set()
for (const match of resourcesSource.matchAll(/uriTemplate:\s*"([^"]+)"/g)) {
  if (match[1] !== undefined) {
    resourceTemplates.add(match[1])
  }
}
for (const constant of ["memory://knowledge-graph", "memory://changes"]) {
  resourceTemplates.add(constant)
  resourceTemplates.add(`${constant}{?since,until,entity,entityType,relation,node}`)
}
for (const match of resourcesSource.matchAll(/uriTemplate:\s*`([^`]+)`/g)) {
  if (match[1] !== undefined) {
    const placeholder = "$" + "{CHANGES_RESOURCE_URI}"
    const expanded = match[1].replace(placeholder, "memory://changes")
    resourceTemplates.add(expanded)
  }
}
for (const template of resourceTemplates) {
  if (!readme.includes(template.split("{")[0] ?? template)) {
    fail(`resource template ${template} is missing from the README resources table`)
  }
}

// 3. Environment variables: code (including dynamic TLS prefixes) vs configuration.md.
const settingsSource = readFileSync(join(root, "src", "settings.ts"), "utf8")
const codeVars = new Set(
  [...allSource.matchAll(/["']((?:NOONIEN|NOONIEND)_[A-Z0-9_]+|MEMORY_FILE_PATH)["']/g)]
    .map((match) => match[1])
    .filter((name) => !name.endsWith("_")),
)
for (const match of settingsSource.matchAll(/\benv:\s*"([A-Z0-9_]+)"/g)) {
  if (match[1] !== undefined) {
    codeVars.add(match[1])
  }
}
for (const match of allSource.matchAll(/tlsPolicyFromEnv\([^,]+,\s*"([A-Z0-9_]+)"\)/g)) {
  if (match[1] !== undefined) {
    codeVars.add(`${match[1]}_MIN_VERSION`)
    codeVars.add(`${match[1]}_CIPHERS`)
  }
}
const docVars = new Set(
  [...configDocs.matchAll(/`((?:NOONIEN|NOONIEND)_[A-Z0-9_]+|MEMORY_FILE_PATH)`/g)].map(
    (m) => m[1],
  ),
)
for (const name of codeVars) {
  if (!configDocs.includes(name)) {
    fail(
      `setting environment variable ${name} is read by the code but not documented in docs/configuration.md or docs/configuration-env.md`,
    )
  }
}
if (allSource.includes("NOONIEN_KEYRING_") && !configDocs.includes("NOONIEN_KEYRING_")) {
  fail(
    "dynamic keyring variable NOONIEN_KEYRING_<name> is not documented in docs/configuration.md or docs/configuration-env.md",
  )
}
for (const name of docVars) {
  if (!codeVars.has(name) && !allSource.includes(name)) {
    fail(`documentation documents ${name}, which the code does not read`)
  }
}
// README configuration variables must not drift away from the reference.
const readmeConfig = section(readme, "## Configuration", "## How it works")
const readmeVars = new Set(
  [...readmeConfig.matchAll(/`((?:NOONIEN|NOONIEND)_[A-Z0-9_]+|MEMORY_FILE_PATH)`/g)].map(
    (m) => m[1],
  ),
)
for (const name of readmeVars) {
  if (!docVars.has(name) && !configDocs.includes(name)) {
    fail(`README mentions ${name} which docs/configuration.md does not document`)
  }
}

// 4. Protocol routes and additive capabilities.
const capabilityNames = [
  ...new Set(
    [...allSource.matchAll(/export const ([A-Z0-9_]+_CAPABILITY) = "([^"]+)"/g)].map(
      (match) => match[2],
    ),
  ),
]
for (const name of capabilityNames) {
  if (name !== undefined && !protocolDoc.includes(name)) {
    fail(`protocol capability ${name} is missing from docs/protocol.md`)
  }
}
for (const route of [
  "/health",
  "/info",
  "/status",
  "/peers",
  "/shards",
  "/shards/{node}/ops",
  "/shards/digest",
  "/shards/coverage",
  "/shards/{node}/snapshot",
  "/blobs/{hash}",
  "/sync",
  "/metrics",
  "/membership",
  "/watermark",
  "/graph",
]) {
  if (!protocolDoc.includes(route)) {
    fail(`route ${route} is missing from docs/protocol.md`)
  }
}

// 5. CLI commands: each dispatcher case appears in help and README.
const cliSource = readFileSync(join(root, "src", "cli.ts"), "utf8")
const helpMatch = /const HELP = `([\s\S]*?)`\n/.exec(cliSource)
const helpText = helpMatch?.[1] ?? ""
const commands = new Set()
const handlersBlock = /const CLI_HANDLERS:[\s\S]*?\n\}\n/.exec(cliSource)?.[0] ?? ""
for (const match of handlersBlock.matchAll(/^ {2}(?:"([a-z-]+)"|([a-z-]+)):/gm)) {
  const command = match[1] ?? match[2]
  if (command !== undefined) {
    commands.add(command)
  }
}
if (commands.size === 0) {
  fail("could not parse CLI_HANDLERS from src/cli.ts")
}
for (const command of commands) {
  if (command === "help" || command === "blobs") {
    continue
  }
  if (!new RegExp(`^\\s{2}${command}\\b`, "m").test(helpText)) {
    fail(`CLI command ${command} is missing from noonien help`)
  }
  if (!readme.includes(`noonien ${command}`)) {
    fail(`CLI command ${command} is missing from the README CLI table`)
  }
}

// 6. Client ids from the single clients table appear in docs/clients.md.
const clientsDoc = readFileSync(join(root, "docs", "clients.md"), "utf8")
const clientsSource = readFileSync(join(root, "src", "clients.ts"), "utf8")
const clientIds = [...clientsSource.matchAll(/^\s*id:\s*"([a-z][a-z0-9-]*)"/gm)].map(
  (match) => match[1],
)
for (const id of clientIds) {
  if (id !== undefined && !clientsDoc.includes(id)) {
    fail(`client ${id} from the setup table is missing from docs/clients.md`)
  }
}

// 7. Relative Markdown links and anchors.
function headingSlug(heading) {
  return heading
    .replace(/`/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_\s-]/gu, "")
    .replace(/\s/g, "-")
}

function anchorsOf(file) {
  const text = readFileSync(file, "utf8")
  const slugs = new Set()
  const counts = new Map()
  for (const line of text.split("\n")) {
    const match = /^#{1,6}\s+(.*)$/.exec(line.trim())
    if (match?.[1] === undefined) {
      continue
    }
    const base = headingSlug(match[1])
    const count = counts.get(base) ?? 0
    counts.set(base, count + 1)
    slugs.add(count === 0 ? base : `${base}-${count}`)
  }
  return slugs
}

const anchorCache = new Map()
function hasAnchor(file, anchor) {
  let set = anchorCache.get(file)
  if (set === undefined) {
    set = anchorsOf(file)
    anchorCache.set(file, set)
  }
  return set.has(anchor.toLowerCase())
}

const mdFiles = execFileSync("git", ["ls-files", "*.md", "*.MD"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((line) => line.trim() !== "")
for (const file of mdFiles) {
  const text = readFileSync(join(root, file), "utf8")
  for (const match of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1]
    if (target === undefined || /^[a-z][a-z0-9+.-]*:/i.test(target)) {
      continue
    }
    const [path, anchor] = target.split("#")
    const targetFile =
      path === undefined || path === "" ? join(root, file) : resolve(root, dirname(file), path)
    if (path !== undefined && path !== "") {
      try {
        accessSync(targetFile)
      } catch {
        fail(`${file} has a broken relative link: ${target}`)
        continue
      }
    }
    if (anchor !== undefined && anchor !== "" && targetFile.endsWith(".md")) {
      if (!hasAnchor(targetFile, anchor)) {
        fail(`${file} links to a missing anchor: ${target}`)
      }
    }
  }
}

if (failures > 0) {
  process.stderr.write(`docs-check: ${failures} finding(s)\n`)
  process.exit(1)
}
process.stdout.write(
  `docs-check: ${registered.size} tools, ${resourceTemplates.size} resources, ${commands.size} CLI commands, ${codeVars.size} environment variables and ${mdFiles.length} Markdown files agree\n`,
)
