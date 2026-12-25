// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * Every relative Markdown link resolves, from the directory of the file that carries it.
 * A file that moves takes its links down silently; this is what notices.
 */
import { execFileSync } from "node:child_process"
import { accessSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))

const files = execFileSync("git", ["ls-files", "*.md"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter((file) => file.trim() !== "")

function headingSlug(heading) {
  return heading
    .replace(/`/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s/g, "-")
}

const anchorCache = new Map()
function anchorsOf(file) {
  let slugs = anchorCache.get(file)
  if (slugs !== undefined) {
    return slugs
  }
  slugs = new Set()
  const counts = new Map()
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^#{1,6}\s+(.*)$/.exec(line.trim())
    if (match?.[1] === undefined) {
      continue
    }
    const base = headingSlug(match[1])
    const count = counts.get(base) ?? 0
    counts.set(base, count + 1)
    slugs.add(count === 0 ? base : `${base}-${count}`)
  }
  anchorCache.set(file, slugs)
  return slugs
}

let checked = 0
let broken = 0
for (const file of files) {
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
      checked += 1
      try {
        accessSync(targetFile)
      } catch {
        process.stderr.write(`links: ${file} -> ${target}\n`)
        broken += 1
        continue
      }
    }
    if (
      anchor !== undefined &&
      anchor !== "" &&
      targetFile.endsWith(".md") &&
      !anchorsOf(targetFile).has(anchor.toLowerCase())
    ) {
      checked += 1
      process.stderr.write(`links: ${file} -> ${target} (missing anchor)\n`)
      broken += 1
    }
  }
}

if (broken > 0) {
  process.stderr.write(`links: ${broken} broken of ${checked} links/anchors\n`)
  process.exit(1)
}
process.stdout.write(
  `links: ${checked} relative links and anchors in ${files.length} files, none broken\n`,
)
