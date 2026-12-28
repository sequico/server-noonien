// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * Keep the public documentation snapshot coherent across every distribution
 * surface: the npm package README and metadata, the MCP Registry descriptor,
 * the MCPB manifest and the GitHub-hosted docs linked from npm.
 *
 * `--sync` writes the metadata fields from docs/publication.json; `--check`
 * (the default) verifies them and reports drift without modifying the tree.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const sync = process.argv.includes("--sync")
const failures = []

function fail(message) {
  failures.push(message)
}

function readJson(relative) {
  return JSON.parse(readFileSync(join(root, relative), "utf8"))
}

function writeJson(relative, value) {
  writeFileSync(join(root, relative), `${JSON.stringify(value, null, 2)}\n`)
}

function ensure(condition, message) {
  if (!condition) {
    fail(message)
  }
}

const publication = readJson("docs/publication.json")
const readme = readFileSync(join(root, "README.md"), "utf8")

// The npm README is the single file npm renders on npmjs. Every file link must be
// absolute so it works away from GitHub's repository tree; anchors are fine.
const links = []
for (const match of readme.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
  links.push(match[1])
}
for (const match of readme.matchAll(/(?:href|src)="([^"]+)"/g)) {
  links.push(match[1])
}
for (const raw of links) {
  const target = (raw ?? "").trim().replace(/^<|>$/g, "")
  if (
    target === "" ||
    target.startsWith("#") ||
    target.startsWith("http://") ||
    target.startsWith("https://") ||
    target.startsWith("mailto:")
  ) {
    continue
  }
  fail(`README.md has a relative link that breaks on npmjs: ${target}`)
}

// Documentation and asset links in README.md point at main; verify each one resolves
// in this tree so the published npm copy cannot link to a missing path.
for (const raw of links) {
  const target = (raw ?? "").trim().replace(/^<|>$/g, "")
  const patterns = [
    /^https:\/\/github\.com\/sequico\/server-noonien\/blob\/main\/([^#?]+)/,
    /^https:\/\/raw\.githubusercontent\.com\/sequico\/server-noonien\/main\/([^#?]+)/,
    /^https:\/\/github\.com\/sequico\/server-noonien\/tree\/main\/([^#?]+)/,
  ]
  for (const pattern of patterns) {
    const matched = pattern.exec(target)
    if (matched?.[1] === undefined) continue
    const relative = decodeURIComponent(matched[1]).replace(/\/$/, "")
    if (!existsSync(join(root, relative))) {
      fail(`README.md links to a missing repository path: ${target}`)
    }
  }
}

const pkg = readJson("package.json")
const server = readJson("server.json")
const mcpb = readJson("mcpb/manifest.json")

ensure(
  publication.description.length <= 100,
  "docs/publication.json description exceeds the MCP Registry 100-character limit",
)

if (sync) {
  pkg.description = publication.description
  pkg.keywords = publication.keywords
  server.title = publication.name
  server.description = publication.description
  server.websiteUrl = publication.links.repository
  mcpb.description = publication.description
  mcpb.long_description = publication.longDescription
  mcpb.homepage = publication.links.repository
  mcpb.support = publication.links.issues
  mcpb.keywords = publication.keywords
  writeJson("package.json", pkg)
  writeJson("server.json", server)
  writeJson("mcpb/manifest.json", mcpb)
  process.stdout.write(
    "public-docs: synchronized package.json, server.json and mcpb/manifest.json\n",
  )
} else {
  ensure(
    readme.includes(`**${publication.tagline}**`),
    "README.md tagline is stale; update README.md and docs/publication.json",
  )
  ensure(
    readme.includes("## Why the name `noonien`?"),
    "README.md must keep the permanent Why the name noonien? section",
  )
  ensure(
    pkg.description === publication.description,
    "package.json description is stale; run npm run docs:sync",
  )
  ensure(
    JSON.stringify(pkg.keywords) === JSON.stringify(publication.keywords),
    "package.json keywords are stale; run npm run docs:sync",
  )
  ensure(server.title === publication.name, "server.json title is stale; run npm run docs:sync")
  ensure(
    server.description === publication.description,
    "server.json description is stale; run npm run docs:sync",
  )
  ensure(
    server.websiteUrl === publication.links.repository,
    "server.json websiteUrl is stale; run npm run docs:sync",
  )
  ensure(
    mcpb.description === publication.description,
    "mcpb/manifest.json description is stale; run npm run docs:sync",
  )
  ensure(
    mcpb.long_description === publication.longDescription,
    "mcpb/manifest.json long_description is stale; run npm run docs:sync",
  )
  ensure(
    mcpb.homepage === publication.links.repository,
    "mcpb/manifest.json homepage is stale; run npm run docs:sync",
  )
  ensure(
    mcpb.support === publication.links.issues,
    "mcpb/manifest.json support is stale; run npm run docs:sync",
  )
  ensure(
    JSON.stringify(mcpb.keywords) === JSON.stringify(publication.keywords),
    "mcpb/manifest.json keywords are stale; run npm run docs:sync",
  )
  if (failures.length > 0) {
    for (const failure of failures) process.stderr.write(`public-docs: ${failure}\n`)
    process.exit(1)
  }
  process.stdout.write(
    "public-docs: README links are npm-safe and package, MCP Registry and MCPB metadata agree\n",
  )
}
