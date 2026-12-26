// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { withAuthoringContext } from "../src/actor.js"
import { compactShard, importFile, pullCorruptReplicas, runCli } from "../src/cli.js"
import { PeerKnowledge, peersPath } from "../src/gossip/knowledge.js"
import { foldOperations } from "../src/graph/fold.js"
import { MemoryGraph } from "../src/graph/graph.js"
import { loadSealingKey, SealedBackend } from "../src/sealing.js"
import { ShardLog } from "../src/store/log.js"
import { FileBackend } from "../src/sync/file.js"
import { MemoryBackend } from "../src/sync/memory.js"
import { shardTypes } from "./support/gossip.js"
import { createTempDirectory } from "./support/tmp.js"

const directories: string[] = []

async function tempDirectory(): Promise<string> {
  const directory = await createTempDirectory("noonien-compact-")
  directories.push(directory)
  return directory
}

function env(directory: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { NOONIEN_DIR: directory, NOONIEN_NODE_ID: "n1", NOONIEN_CONFIG_FILE: "", ...extra }
}

async function runCliCaptured(args: string[], patch: NodeJS.ProcessEnv): Promise<string> {
  const previous = new Map(Object.keys(patch).map((key) => [key, process.env[key]]))
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }
  const chunks: string[] = []
  const original = process.stdout.write.bind(process.stdout)
  process.stdout.write = ((chunk: string | Uint8Array) => {
    chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
    return true
  }) as typeof process.stdout.write
  try {
    await runCli(args)
  } finally {
    process.stdout.write = original
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
  return chunks.join("")
}

async function runDoctorJson(directory: string): Promise<{ output: string; exitCode: number }> {
  const previous = process.exitCode
  process.exitCode = 0
  try {
    const output = await runCliCaptured(["doctor", "--json"], env(directory))
    return { output, exitCode: typeof process.exitCode === "number" ? process.exitCode : 0 }
  } finally {
    process.exitCode = previous
  }
}

/** Author a create then a delete of E into this node's shard. */
async function author(directory: string): Promise<void> {
  const log = new ShardLog(new FileBackend(directory), "n1")
  await log.append([{ type: "entity.create", name: "E", entityType: "t" }])
  await log.append([{ type: "entity.delete", name: "E" }])
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  )
})

describe("noonien doctor", () => {
  it("reports a malformed line, a torn final line and an orphan relation", async () => {
    const directory = await tempDirectory()
    const log = new ShardLog(new FileBackend(directory), "n1")
    await log.append([{ type: "entity.create", name: "E", entityType: "t" }])
    await log.append([{ type: "relation.add", from: "E", to: "Ghost", relationType: "knows" }])
    const backend = new FileBackend(directory)
    await backend.append("n1.jsonl", "not json\n")
    const clean = await log.inspect()
    expect(clean.parseErrors).toBe(1)
    expect(clean.tornLines).toBe(0)
    expect(clean.orphanRelations).toEqual(['relation "E" -> "Ghost" : knows'])

    // A relation that was added and then properly deleted is not an orphan, even when its
    // endpoint has gone since: only an add that still wins can name something missing.
    await log.append([{ type: "entity.create", name: "Gone", entityType: "t" }])
    await log.append([{ type: "relation.add", from: "Gone", to: "E", relationType: "knows" }])
    await log.append([{ type: "relation.delete", from: "Gone", to: "E", relationType: "knows" }])
    await log.append([{ type: "entity.delete", name: "Gone" }])
    expect((await log.inspect()).orphanRelations).toEqual(['relation "E" -> "Ghost" : knows'])

    await backend.append("n1.jsonl", '{"v":1}')
    expect((await log.inspect()).tornLines).toBe(1)
  })

  it("exits 1 for parse errors, torn lines, orphan relations, incomplete transactions and idempotency conflicts", async () => {
    const parseDirectory = await tempDirectory()
    await new FileBackend(parseDirectory).append("n1.jsonl", "not json\n")

    const tornDirectory = await tempDirectory()
    const tornLog = new ShardLog(new FileBackend(tornDirectory), "n1")
    await tornLog.append([{ type: "entity.create", name: "E", entityType: "t" }])
    const tornShard = join(tornDirectory, "n1.jsonl")
    await writeFile(tornShard, (await readFile(tornShard, "utf8")).trimEnd(), "utf8")

    const orphanDirectory = await tempDirectory()
    const orphanLog = new ShardLog(new FileBackend(orphanDirectory), "n1")
    await orphanLog.append([
      { type: "entity.create", name: "E", entityType: "t" },
      { type: "relation.add", from: "E", to: "Ghost", relationType: "knows" },
    ])

    const incompleteDirectory = await tempDirectory()
    const incompleteGraph = new MemoryGraph(
      new ShardLog(new FileBackend(incompleteDirectory), "n1"),
    )
    await incompleteGraph.createEntities([
      { name: "Pair", entityType: "t", observations: ["fact"] },
    ])
    const incompleteShard = join(incompleteDirectory, "n1.jsonl")
    const incompleteLines = (await readFile(incompleteShard, "utf8"))
      .split("\n")
      .filter((line) => line !== "")
    expect(incompleteLines).toHaveLength(2)
    await writeFile(incompleteShard, `${incompleteLines[0]}\n`, "utf8")

    const conflictDirectory = await tempDirectory()
    const conflictOther = await tempDirectory()
    const one = new MemoryGraph(new ShardLog(new FileBackend(conflictDirectory), "n1"))
    const two = new MemoryGraph(new ShardLog(new FileBackend(conflictOther), "n2"))
    await one.createEntities([{ name: "Linus", entityType: "person", observations: [] }], {
      idempotencyKey: "shared-key",
      request: { node: "n1" },
    })
    await two.createEntities([{ name: "Grace", entityType: "person", observations: [] }], {
      idempotencyKey: "shared-key",
      request: { node: "n2" },
    })
    await writeFile(
      join(conflictDirectory, "n2.jsonl"),
      await readFile(join(conflictOther, "n2.jsonl"), "utf8"),
      "utf8",
    )

    const cases = [
      { directory: parseDirectory, key: "parseErrors" },
      { directory: tornDirectory, key: "tornLines" },
      { directory: orphanDirectory, key: "orphanRelations" },
      { directory: incompleteDirectory, key: "incompleteTransactions" },
      { directory: conflictDirectory, key: "idempotencyConflicts" },
    ] as const
    for (const entry of cases) {
      const { output, exitCode } = await runDoctorJson(entry.directory)
      expect(exitCode, entry.key).toBe(1)
      const report = JSON.parse(output) as Record<string, unknown>
      const value = report[entry.key]
      const count = typeof value === "number" ? value : (value as unknown[]).length
      expect(count, entry.key).toBeGreaterThan(0)
    }
  })

  it("exits 0 for unmoved shards, hygiene findings and warnings when no fatal finding is present", async () => {
    const unmovedDirectory = await tempDirectory()
    const unmovedLog = new ShardLog(new FileBackend(unmovedDirectory), "n1")
    await unmovedLog.append([{ type: "entity.create", name: "E", entityType: "t" }])
    const old = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
    await utimes(join(unmovedDirectory, "n1.jsonl"), old, old)
    const unmoved = await runDoctorJson(unmovedDirectory)
    expect(unmoved.exitCode).toBe(0)
    expect((JSON.parse(unmoved.output) as { unmovedShards: unknown[] }).unmovedShards).toHaveLength(
      1,
    )

    const hygieneDirectory = await tempDirectory()
    const hygieneGraph = new MemoryGraph(new ShardLog(new FileBackend(hygieneDirectory), "n1"))
    await hygieneGraph.createEntities([
      { name: "Ada", entityType: "person", observations: ["bad\u202e: visible"] },
    ])
    const hygiene = await runDoctorJson(hygieneDirectory)
    expect(hygiene.exitCode).toBe(0)
    const hygieneReport = JSON.parse(hygiene.output) as { hygiene: number; warnings: string[] }
    expect(hygieneReport.hygiene).toBe(1)
    expect(hygieneReport.warnings.some((warning) => warning.startsWith("hygiene:"))).toBe(true)

    const warningDirectory = await tempDirectory()
    await new FileBackend(warningDirectory).putObject(
      "config/quotas.json",
      JSON.stringify({ maxEntities: 1 }),
      undefined,
    )
    const warningGraph = new MemoryGraph(new ShardLog(new FileBackend(warningDirectory), "n1"))
    await warningGraph.createEntities([{ name: "Ada", entityType: "person", observations: [] }])
    const warning = await runDoctorJson(warningDirectory)
    expect(warning.exitCode).toBe(0)
    const warningReport = JSON.parse(warning.output) as { warnings: string[] }
    expect(warningReport.warnings).toContain("entities is at its limit 1")
  })

  it("does not materialize a checkpoint while diagnosing a store", async () => {
    const directory = await tempDirectory()
    const log = new ShardLog(new FileBackend(directory), "n1")
    await log.append([{ type: "entity.create", name: "Ada", entityType: "person" }])
    await runCliCaptured(["doctor"], env(directory, { NOONIEN_CONFIG_FILE: "" }))
    expect(await new FileBackend(directory).getObject("state/n1/checkpoint.json")).toBeUndefined()
  })

  it("does not materialize a checkpoint on read-only stats and status health", async () => {
    for (const args of [
      ["stats", "--health", "--json"],
      ["status", "--json"],
    ]) {
      const directory = await tempDirectory()
      const log = new ShardLog(new FileBackend(directory), "n1")
      await log.append([{ type: "entity.create", name: "Ada", entityType: "person" }])
      await runCliCaptured(args, env(directory, { NOONIEN_CONFIG_FILE: "" }))
      expect(await new FileBackend(directory).getObject("state/n1/checkpoint.json")).toBeUndefined()
    }
  })
})

describe("noonien export", () => {
  it("refuses a --keep that is not a whole number", async () => {
    await expect(runCli(["export", "--out", "/nonexistent", "--keep", "abc"])).rejects.toThrow(
      '--keep must be a non-negative whole number, got "abc"',
    )
  })
})

describe("noonien status", () => {
  it("ignores purged operations when reporting entity reachability", async () => {
    const directory = await tempDirectory()
    const graph = new MemoryGraph(new ShardLog(new FileBackend(directory), "n1"))
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["secret: value"] },
    ])
    const ops = await graph.readOperations()
    const created = ops.find((op) => op.type === "entity.create")
    const added = ops.find((op) => op.type === "observation.add")
    expect(created).toBeDefined()
    expect(added).toBeDefined()
    await graph.appendDrafts([
      {
        type: "purge.marker",
        markerId: "purge-secret",
        targets: { opIds: [added?.id ?? ""], digests: [] },
        createdAt: new Date().toISOString(),
      },
    ])
    const keys = ["NOONIEN_DIR", "NOONIEN_CONFIG_FILE", "NOONIEN_NODE_ID", "NOONIEN_BACKEND"]
    const previous = new Map(keys.map((key) => [key, process.env[key]]))
    process.env["NOONIEN_DIR"] = directory
    process.env["NOONIEN_CONFIG_FILE"] = ""
    process.env["NOONIEN_NODE_ID"] = "n1"
    process.env["NOONIEN_BACKEND"] = "file"
    const chunks: string[] = []
    const original = process.stdout.write.bind(process.stdout)
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"))
      return true
    }) as typeof process.stdout.write
    try {
      await runCli(["status", "--entity", "Ada", "--json"])
    } finally {
      process.stdout.write = original
      for (const [key, value] of previous) {
        if (value === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = value
        }
      }
    }
    const payload = JSON.parse(chunks.join("")) as {
      reachability: { operation: { id: string } }
    }
    expect(payload.reachability.operation.id).toBe(created?.id)
  })
})

describe("noonien revert", () => {
  it("stamps session revert operations outside the selected target session", async () => {
    const directory = await tempDirectory()
    const graph = new MemoryGraph(new ShardLog(new FileBackend(directory), "n1"))
    await withAuthoringContext({ session: "source-s" }, () =>
      graph.createEntities([{ name: "Ada", entityType: "person", observations: [] }]),
    )
    const output = await runCliCaptured(["revert", "--session", "source-s", "--apply", "--json"], {
      NOONIEN_DIR: directory,
      NOONIEN_CONFIG_FILE: "",
      NOONIEN_NODE_ID: "n1",
      NOONIEN_BACKEND: "file",
    })
    expect(JSON.parse(output)).toMatchObject({ applied: true })
    const ops = await new ShardLog(new FileBackend(directory), "n1").read()
    const inverse = ops.filter((operation) => operation.session !== "source-s")
    expect(inverse.length).toBeGreaterThan(0)
    expect(inverse.every((operation) => typeof operation.session === "string")).toBe(true)
  })

  it("refuses combining --entity/--to with --session and --node without --session", async () => {
    const directory = await tempDirectory()
    const cliEnv = env(directory)
    await expect(
      runCliCaptured(
        ["revert", "--entity", "Ada", "--to", "2026-01-01T00:00:00.000Z", "--session", "s"],
        cliEnv,
      ),
    ).rejects.toThrow(/either --entity\/--to or --session/)
    await expect(
      runCliCaptured(
        ["revert", "--entity", "Ada", "--to", "2026-01-01T00:00:00.000Z", "--node", "n1"],
        cliEnv,
      ),
    ).rejects.toThrow(/--node requires --session/)
  })

  it("recognizes an operation version id as a version rather than an ISO cut", async () => {
    const directory = await tempDirectory()
    const graph = new MemoryGraph(new ShardLog(new FileBackend(directory), "n1"))
    await graph.createEntities([
      { name: "Ada", entityType: "person", observations: ["role: analyst"] },
    ])
    const version = (await graph.graphVersions()).entities.get("Ada")
    expect(version).toBeDefined()
    await graph.addObservations([{ entityName: "Ada", contents: ["later: remove"] }])
    const output = await runCliCaptured(
      ["revert", "--entity", "Ada", "--to", version ?? "", "--apply", "--json"],
      {
        NOONIEN_DIR: directory,
        NOONIEN_CONFIG_FILE: "",
        NOONIEN_NODE_ID: "n1",
        NOONIEN_BACKEND: "file",
      },
    )
    expect(JSON.parse(output)).toMatchObject({ applied: true })
    expect((await graph.readGraph()).entities[0]?.observations).toEqual(["role: analyst"])
  })
})

describe("noonien write controls", () => {
  it("refuses a session revert with a different node under the same idempotency key", async () => {
    const directory = await tempDirectory()
    const one = new MemoryGraph(new ShardLog(new FileBackend(directory), "n1"))
    const two = new MemoryGraph(new ShardLog(new FileBackend(directory), "n2"))
    await withAuthoringContext({ session: "source-s" }, () =>
      one.createEntities([{ name: "Ada", entityType: "person", observations: [] }]),
    )
    await withAuthoringContext({ session: "source-s" }, () =>
      two.createEntities([{ name: "Bob", entityType: "person", observations: [] }]),
    )
    const cliEnv = env(directory)
    await runCliCaptured(
      [
        "revert",
        "--session",
        "source-s",
        "--node",
        "n1",
        "--apply",
        "--idempotency-key",
        "revert-node-key",
        "--json",
      ],
      cliEnv,
    )
    await expect(
      runCliCaptured(
        [
          "revert",
          "--session",
          "source-s",
          "--node",
          "n2",
          "--apply",
          "--idempotency-key",
          "revert-node-key",
          "--json",
        ],
        cliEnv,
      ),
    ).rejects.toThrow(/different request payload/)
  })

  it("refuses --idempotency-key on commands that do not support it", async () => {
    const directory = await tempDirectory()
    for (const [args, label] of [
      [["import", join(directory, "memory.jsonl")], "import"],
      [["compact"], "compact"],
      [["forget", "entity:Ada", "--apply"], "forget"],
      [["export"], "export"],
      [["blob", "gc"], "blob gc"],
      [["alias", "list"], "alias list"],
    ] as const) {
      await expect(
        runCliCaptured([...args, "--idempotency-key", "key"], env(directory)),
      ).rejects.toThrow(`--idempotency-key is not supported by ${label}`)
    }
  })

  it("refuses --transport on serve and commands that do not support it", async () => {
    const directory = await tempDirectory()
    await expect(
      runCliCaptured(["serve", "--transport", "streamable-http"], env(directory)),
    ).rejects.toThrow(/server-noonien --transport streamable-http/)
    await expect(
      runCliCaptured(["status", "--transport", "stdio"], env(directory)),
    ).rejects.toThrow("--transport is not supported by status")
  })

  it("refuses --dry-run on commands that do not support it", async () => {
    for (const command of [
      "import",
      "compact",
      "repair",
      "upgrade",
      "reseal",
      "verify-backup",
      "serve",
    ]) {
      await expect(runCli([command, "--dry-run"])).rejects.toThrow(
        `--dry-run is not supported by ${command}`,
      )
    }
  })

  it("refuses a changed snapshot under the same restore idempotency key", async () => {
    const source = await tempDirectory()
    const changedSource = await tempDirectory()
    const target = await tempDirectory()
    const sourceGraph = new MemoryGraph(new ShardLog(new FileBackend(source), "src"))
    await sourceGraph.createEntities([
      { name: "Ada", entityType: "person", observations: ["first: value"] },
    ])
    const file = join(source, "snapshot.json")
    await writeFile(file, JSON.stringify(await sourceGraph.snapshot()))
    await runCliCaptured(["restore", file, "--idempotency-key", "restore-key"], env(target))
    const changed = new MemoryGraph(new ShardLog(new FileBackend(changedSource), "other"))
    await changed.createEntities([
      { name: "Grace", entityType: "person", observations: ["second: value"] },
    ])
    await writeFile(file, JSON.stringify(await changed.snapshot()))
    await expect(
      runCliCaptured(["restore", file, "--idempotency-key", "restore-key"], env(target)),
    ).rejects.toThrow(/different request payload/)
  })

  it("refuses --dry-run on read-only blob and alias subcommands without writing", async () => {
    const directory = await tempDirectory()
    const graph = new MemoryGraph(new ShardLog(new FileBackend(directory), "n1"))
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(new TextEncoder().encode("bytes"), "text/plain", "x.txt")
    const out = join(directory, "out.bin")
    for (const entry of [
      {
        args: ["blob", "get", blob.hash, "--out", out, "--dry-run"],
        message: "--dry-run is not supported by blob get",
      },
      { args: ["blob", "list", "--dry-run"], message: "--dry-run is not supported by blob list" },
      { args: ["alias", "list", "--dry-run"], message: "--dry-run is not supported by alias list" },
    ]) {
      await expect(runCliCaptured(entry.args, env(directory))).rejects.toThrow(entry.message)
    }
    await expect(readFile(out)).rejects.toThrow()
  })

  it("refuses an incomplete daemon TLS pair when re-pulling replicas", async () => {
    const directory = await tempDirectory()
    await writeFile(join(directory, "peer.jsonl"), "corrupt line\n")
    await expect(
      pullCorruptReplicas(env(directory, { NOONIEND_TLS_CERT: join(directory, "cert.pem") })),
    ).rejects.toThrow(/both daemon\.tls\.cert and daemon\.tls\.key/)
  })

  it("validates the daemon TLS policy when re-pulling replicas", async () => {
    const directory = await tempDirectory()
    await writeFile(join(directory, "peer.jsonl"), "corrupt line\n")
    await expect(
      pullCorruptReplicas(env(directory, { NOONIEND_TLS_MIN_VERSION: "TLSv1.1" })),
    ).rejects.toThrow(/daemon\.tls\.minVersion must be TLSv1\.2 or TLSv1\.3/)
  })

  it("refuses --apply together with --dry-run before writing", async () => {
    const directory = await tempDirectory()
    const log = new ShardLog(new FileBackend(directory), "n1")
    await log.append([{ type: "entity.create", name: "Ada", entityType: "person" }])
    await expect(
      runCliCaptured(["forget", "entity:Ada", "--apply", "--dry-run"], env(directory)),
    ).rejects.toThrow(/mutually exclusive/)
    expect(await new FileBackend(directory).read("n1-daemon.jsonl")).toBeUndefined()
  })
})

describe("noonien forget", () => {
  it("stamps purge operations with the CLI session", async () => {
    const directory = await tempDirectory()
    await new ShardLog(new FileBackend(directory), "n1").append([
      { type: "entity.create", name: "Ada", entityType: "person" },
    ])
    await runCliCaptured(["forget", "entity:Ada", "--apply", "--session", "forget-s", "--json"], {
      NOONIEN_DIR: directory,
      NOONIEN_CONFIG_FILE: "",
      NOONIEN_NODE_ID: "n1",
      NOONIEN_BACKEND: "file",
    })
    const daemonOps = await new ShardLog(new FileBackend(directory), "n1-daemon").read()
    expect(
      daemonOps.some(
        (operation) => operation.type === "purge.marker" && operation.session === "forget-s",
      ),
    ).toBe(true)
    expect(
      daemonOps.some(
        (operation) => operation.type === "purge.ack" && operation.session === "forget-s",
      ),
    ).toBe(true)
  })
})

describe("noonien repair", () => {
  it("stamps the repair compaction metadata with the CLI actor and session", async () => {
    const directory = await tempDirectory()
    await writeFile(join(directory, "n1.jsonl"), "not json\n", "utf8")
    await runCliCaptured(["repair", "--session", "repair-s", "--json"], env(directory))
    const ops = await new ShardLog(new FileBackend(directory), "n1").read()
    const compact = ops.find((operation) => operation.type === "shard.compact")
    expect(compact?.actor?.kind).toBe("cli")
    expect(compact?.session).toBe("repair-s")
  })
})

describe("noonien blob gc", () => {
  it("refuses file collection in a daemon-owned or peer-contradicted directory", async () => {
    const directory = await tempDirectory()
    const graph = new MemoryGraph(new ShardLog(new FileBackend(directory), "n1"))
    const store = graph.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(new TextEncoder().encode("orphan"), "text/plain", "x.txt")
    const gcEnv = env(directory, { NOONIEN_GC: "true", NOONIEN_BLOB_GRACE: "0" })
    await writeFile(join(directory, ".nooniend-peers.json"), "{}")
    await expect(runCliCaptured(["blob", "gc"], gcEnv)).rejects.toThrow(/daemon/)
    expect(await store.get(blob.hash)).toBeDefined()
    await rm(join(directory, ".nooniend-peers.json"))
    await writeFile(join(directory, "peer.jsonl"), "")
    await expect(runCliCaptured(["blob", "gc"], gcEnv)).rejects.toThrow(/another node's shard/)
    expect(await store.get(blob.hash)).toBeDefined()
  })
})

describe("noonien compact", () => {
  it("stamps the compaction marker with the CLI actor and session", async () => {
    const directory = await tempDirectory()
    await author(directory)
    await runCliCaptured(["compact"], env(directory, { NOONIEN_CONFIG_FILE: "" }))
    const ops = await new ShardLog(new FileBackend(directory), "n1").read()
    const compact = ops.find((operation) => operation.type === "shard.compact")
    expect(compact?.actor?.kind).toBe("cli")
    expect(typeof compact?.session).toBe("string")
  })

  it("prunes only by default: deleting tombstones without a daemon is the operator's call", async () => {
    const directory = await tempDirectory()
    await author(directory)
    const { result, reason } = await compactShard(env(directory))
    // The directory cannot prove it is written by this node alone, so the tombstone is
    // kept and the reason says how to declare it.
    expect(result).toEqual({ before: 2, after: 2, frozen: 0 })
    expect(reason).toMatch(/gc: true/)
    expect(await shardTypes(directory, "n1")).toEqual(["entity.delete", "shard.compact"])
  })

  it("physically deletes where NOONIEN_GC declares the directory this node's own", async () => {
    const directory = await tempDirectory()
    await author(directory)
    const { result, reason } = await compactShard(env(directory, { NOONIEN_GC: "true" }))
    expect(result).toEqual({ before: 2, after: 1, frozen: 0 })
    expect(reason).toBeUndefined()
    expect(await shardTypes(directory, "n1")).toEqual(["shard.compact"])
  })

  it("keeps the evidence where a daemon owns the directory", async () => {
    const directory = await tempDirectory()
    await author(directory)
    await writeFile(join(directory, ".nooniend-peers.json"), "{}")
    const { result, reason } = await compactShard(env(directory, { NOONIEN_GC: "true" }))
    // The daemon holds the peer knowledge and collects, so it is the only writer allowed to
    // prune: here nothing is dropped — the shadowed create is the evidence its gate reads.
    expect(result).toEqual({ before: 2, after: 2, frozen: 1 })
    expect(reason).toMatch(/daemon/)
    expect(await shardTypes(directory, "n1")).toEqual(["entity.create", "entity.delete"])
  })

  it("refuses to collect when the promise is contradicted by a peer's shard", async () => {
    // The server refuses in exactly the same place: running `compact` on a synced folder
    // must not delete what the server would keep.
    const directory = await tempDirectory()
    await author(directory)
    await new FileBackend(directory).append("other.jsonl", "")
    const { result, reason } = await compactShard(env(directory, { NOONIEN_GC: "true" }))
    expect(result).toEqual({ before: 2, after: 2, frozen: 0 })
    expect(reason).toMatch(/other\.jsonl/)
    expect(await shardTypes(directory, "n1")).toEqual(["entity.delete", "shard.compact"])
  })
})

describe("noonien upgrade", () => {
  it("migrates legacy settings on upgrade --check without creating the scope layout", async () => {
    const configHome = await tempDirectory()
    const directory = await tempDirectory()
    await runCliCaptured(["upgrade", "--check"], {
      XDG_CONFIG_HOME: configHome,
      NOONIEN_CONFIG_FILE: undefined,
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: "n1",
      NOONIEN_SCOPE: "team",
    })
    const configPath = join(configHome, "noonien", "config.json")
    expect(JSON.parse(await readFile(configPath, "utf8"))).toMatchObject({
      version: 2,
      dir: directory,
      nodeId: "n1",
      scope: "team",
    })
    await expect(stat(join(directory, "scopes", "team"))).rejects.toMatchObject({ code: "ENOENT" })
  })
})

describe("noonien reseal", () => {
  it("seals plaintext shards, objects and peer knowledge using keyFile from config.json", async () => {
    const directory = await tempDirectory()
    const configDirectory = await tempDirectory()
    const keyPath = join(configDirectory, "key")
    await writeFile(keyPath, `${"c".repeat(64)}\n`)
    const configPath = join(configDirectory, "config.json")
    await writeFile(
      configPath,
      JSON.stringify({
        version: 2,
        dir: directory,
        nodeId: "n1",
        backend: "file",
        keyFile: keyPath,
      }),
      { encoding: "utf8", mode: 0o600 },
    )
    const log = new ShardLog(new FileBackend(directory), "n1")
    await log.append([{ type: "entity.create", name: "Ada", entityType: "person" }])
    const backend = new FileBackend(directory)
    await backend.putObject("config/quotas.json", JSON.stringify({ maxEntities: 5 }), undefined)
    await backend.putObject("state/n1/export.json", JSON.stringify({ retained: [] }), undefined)
    await writeFile(
      peersPath(directory),
      JSON.stringify({ "peer-a": { lastSeen: 10, shards: { "peer-a": 2 } } }),
      "utf8",
    )
    const scopeDirectory = join(directory, "scopes", "alpha")
    await mkdir(scopeDirectory, { recursive: true })
    await writeFile(
      peersPath(scopeDirectory),
      JSON.stringify({ "peer-b": { lastSeen: 20, shards: { "peer-b": 3 } } }),
      "utf8",
    )
    const output = await runCliCaptured(["reseal", "--new-key-file", keyPath], {
      NOONIEN_CONFIG_FILE: configPath,
      NOONIEN_DIR: undefined,
      NOONIEN_NODE_ID: undefined,
      NOONIEN_BACKEND: undefined,
      NOONIEN_KEY_FILE: undefined,
    })
    expect(output).toContain("resealed 1 shard(s)")
    expect(output).toContain("2 object(s)")
    expect(output).toContain("2 peer knowledge file(s)")
    const key = loadSealingKey(keyPath)
    const sealedLog = new ShardLog(new SealedBackend(new FileBackend(directory), key), "n1")
    expect((await sealedLog.read()).map((entry) => entry.type)).toEqual(["entity.create"])
    const sealed = new SealedBackend(new FileBackend(directory), key)
    expect(
      JSON.parse(
        Buffer.from((await sealed.getObject("config/quotas.json"))?.bytes ?? []).toString("utf8"),
      ),
    ).toEqual({ maxEntities: 5 })
    expect(
      JSON.parse(
        Buffer.from((await sealed.getObject("state/n1/export.json"))?.bytes ?? []).toString("utf8"),
      ),
    ).toEqual({ retained: [] })
    expect((await PeerKnowledge.load(peersPath(directory), key)).nodes()).toEqual(["peer-a"])
    expect((await PeerKnowledge.load(peersPath(scopeDirectory), key)).nodes()).toEqual(["peer-b"])
    expect(await readFile(peersPath(directory), "utf8")).toContain("NOONIEN-SEALED-OBJECT-1")
  })

  it("reseals every scope together under the new key", async () => {
    const directory = await tempDirectory()
    const oldKeyPath = join(directory, "old.key")
    const newKeyPath = join(directory, "new.key")
    await writeFile(oldKeyPath, `${"a".repeat(64)}\n`)
    await writeFile(newKeyPath, `${"b".repeat(64)}\n`)
    const oldKey = loadSealingKey(oldKeyPath)
    const newKey = loadSealingKey(newKeyPath)
    const scopeDirectory = join(directory, "scopes", "alpha")
    await mkdir(scopeDirectory, { recursive: true })
    for (const target of [directory, scopeDirectory]) {
      const log = new ShardLog(
        new SealedBackend(new FileBackend(target), oldKey, {
          scope: target === scopeDirectory ? "alpha" : "default",
        }),
        "n1",
      )
      await log.append([{ type: "entity.create", name: "Ada", entityType: "person" }])
    }
    const output = await runCliCaptured(["reseal", "--new-key-file", newKeyPath], {
      NOONIEN_DIR: directory,
      NOONIEN_CONFIG_FILE: "",
      NOONIEN_NODE_ID: "n1",
      NOONIEN_BACKEND: "file",
      NOONIEN_KEY_FILE: oldKeyPath,
    })
    expect(output).toContain("resealed 2 shard(s)")
    for (const target of [directory, scopeDirectory]) {
      const scope = target === scopeDirectory ? "alpha" : "default"
      const log = new ShardLog(new SealedBackend(new FileBackend(target), newKey, { scope }), "n1")
      expect((await log.read()).map((entry) => entry.type)).toEqual(["entity.create"])
      await expect(
        new ShardLog(new SealedBackend(new FileBackend(target), oldKey, { scope }), "n1").read(),
      ).rejects.toThrow(/wrong key/)
    }
  })
})

describe("noonien import", () => {
  const RECORD = `${JSON.stringify({
    type: "entity",
    name: "Ada",
    entityType: "person",
    observations: ["math"],
  })}\n`

  it("reports existing and missing-endpoint relations separately", async () => {
    const directory = await tempDirectory()
    const file = join(directory, "relations.jsonl")
    const lines = [
      RECORD.trim(),
      JSON.stringify({ type: "relation", from: "Ada", to: "Ada", relationType: "self" }),
      JSON.stringify({ type: "relation", from: "Ada", to: "Ghost", relationType: "misses" }),
    ].join("\n")
    await writeFile(file, lines)
    const first = await runCliCaptured(["import", file], env(directory))
    expect(first).toContain("Skipped 1 relation(s) with a missing endpoint.")
    expect(first).not.toContain("already present or repeated")
    const existingFile = join(directory, "existing.jsonl")
    await writeFile(
      existingFile,
      [
        RECORD.trim(),
        JSON.stringify({ type: "relation", from: "Ada", to: "Ada", relationType: "self" }),
      ].join("\n"),
    )
    const second = await runCliCaptured(["import", existingFile], env(directory))
    expect(second).not.toContain("missing endpoint")
    expect(second).toContain("Skipped 1 relation(s) already present or repeated.")
  })

  /** Import one entity with one observation, and return the file imported. */
  async function importAda(directory: string): Promise<string> {
    const file = join(directory, "memory.jsonl")
    await writeFile(file, RECORD)
    await importFile(file, env(directory))
    return file
  }

  /**
   * Delete the imported observation from the local node, after reading the directory.
   *
   * The read is what makes "later" true: two independent clocks that stamp in the same
   * millisecond both start their counters at zero, so a delete written without having seen
   * the import's HLC can order *before* the add it means to shadow — and the prune then finds
   * nothing to drop.
   */
  async function deleteImported(directory: string): Promise<void> {
    const log = new ShardLog(new FileBackend(directory), "n1")
    await log.read()
    await log.append([{ type: "observation.delete", entityName: "Ada", content: "math" }])
  }

  it("keeps snapshot blobs in the graph's own blob store on the memory backend", async () => {
    const source = new MemoryGraph(new ShardLog(new MemoryBackend(), "src"))
    await source.createEntities([
      { name: "Ada", entityType: "person", observations: ["doc: report"] },
    ])
    const store = source.blobStore()
    if (store === undefined) {
      throw new Error("expected a blob store")
    }
    const blob = await store.put(new TextEncoder().encode("memory blob"), "text/plain", "note.txt")
    await source.attachBlob({
      entityName: "Ada",
      content: "doc: report",
      hash: blob.hash,
      mime: blob.mime,
      name: "note.txt",
    })
    const snapshot = await source.snapshot({
      blobs: [
        {
          hash: blob.hash,
          mime: blob.mime,
          name: "note.txt",
          data: Buffer.from("memory blob").toString("base64"),
        },
      ],
    })
    const directory = await tempDirectory()
    const file = join(directory, "snapshot.json")
    await writeFile(file, JSON.stringify(snapshot))
    const restore = vi.spyOn(MemoryGraph.prototype, "restoreSnapshot")
    let imported: MemoryGraph | undefined
    try {
      await importFile(file, env(directory, { NOONIEN_BACKEND: "memory" }))
      imported = restore.mock.instances[0] as unknown as MemoryGraph | undefined
    } finally {
      restore.mockRestore()
    }
    expect(imported).toBeDefined()
    const stored = await imported?.blobStore()?.get(blob.hash)
    expect(Buffer.from(stored?.bytes ?? []).toString("utf8")).toBe("memory blob")
  })

  it("prunes the import shard on the way out", async () => {
    const directory = await tempDirectory()
    const file = await importAda(directory)
    // A fresh import has nothing shadowed to drop, so both adds are there.
    expect(await shardTypes(directory, "n1-import")).toEqual(["entity.create", "observation.add"])

    // A later deletion shadows the imported observation; the next import prunes it.
    await deleteImported(directory)
    await importFile(file, env(directory))
    expect(await shardTypes(directory, "n1-import")).toEqual(["entity.create", "shard.compact"])
  })

  it("is pruned by compact too, which then leaves it untouched", async () => {
    const directory = await tempDirectory()
    await importAda(directory)
    await deleteImported(directory)

    const first = await compactShard(env(directory))
    expect(first.imports.map(({ shard }) => shard)).toEqual(["n1-import.jsonl"])
    expect(first.imports[0]?.result).toEqual({ before: 2, after: 2, dropped: 1 })
    expect(await shardTypes(directory, "n1-import")).toEqual(["entity.create", "shard.compact"])

    // A second pass finds nothing to drop: the file is untouched, so there is no rewrite
    // and no generation churn (which would make every peer re-pull the shard).
    const pruned = await readFile(join(directory, "n1-import.jsonl"), "utf8")
    const second = await compactShard(env(directory))
    expect(second.imports[0]?.result).toEqual({ before: 2, after: 2, dropped: 0 })
    expect(await readFile(join(directory, "n1-import.jsonl"), "utf8")).toBe(pruned)
  })

  it("prunes a peer's import shard too, which this host only replicates", async () => {
    const directory = await tempDirectory()
    // A peer's import reaches this host only as a replica, and its author has no process
    // here to maintain it: without this the add stays contested for ever.
    const peer = new ShardLog(new FileBackend(directory), "n0-import")
    await peer.append([{ type: "entity.create", name: "Ada", entityType: "person" }])
    await peer.append([{ type: "observation.add", entityName: "Ada", content: "math" }])
    // A later deletion by this node shadows the imported observation.
    await deleteImported(directory)
    const before = foldOperations(await new ShardLog(new FileBackend(directory), "n1").read())

    const { imports } = await compactShard(env(directory))
    expect(imports.map(({ shard, result }) => [shard, result.dropped])).toEqual([
      ["n0-import.jsonl", 1],
    ])
    expect(await shardTypes(directory, "n0-import")).toEqual(["entity.create", "shard.compact"])
    // What the whole pass promises: the operations go, the graph does not move.
    expect(foldOperations(await new ShardLog(new FileBackend(directory), "n1").read())).toEqual(
      before,
    )
  })
})
