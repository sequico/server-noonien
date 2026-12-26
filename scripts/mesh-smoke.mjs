// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

/**
 * F20 mesh smoke/soak: two real daemon processes on separate stores converge over loopback.
 * Separate from the local gate (`npm run test:mesh`); expects a built dist.
 * `MESH_ITERATIONS` repeats the seeded scenarios (PR smoke uses 1, nightly soak 5);
 * `MESH_SEED` seeds the deterministic port search.
 */
// biome-ignore-all lint/style/useNamingConvention: environment variable keys are literal names
import { spawn } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const root = fileURLToPath(new URL("..", import.meta.url))
const bin = join(root, "dist", "gossip.js")
const cli = join(root, "dist", "noonien.js")
const iterations = Math.max(1, Number(process.env.MESH_ITERATIONS ?? "1"))
const seed = Number(process.env.MESH_SEED ?? "20261224")
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) =>
      !key.startsWith("NOONIEN_") && !key.startsWith("NOONIEND_") && key !== "MEMORY_FILE_PATH",
  ),
)

let rngState = Number.isFinite(seed) ? seed >>> 0 : 1
function nextRandom() {
  rngState = (Math.imul(rngState, 1664525) + 1013904223) >>> 0
  return rngState / 4294967296
}

const usedPorts = new Set()

function portIsFree(port) {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.unref()
    probe.once("error", () => resolve(false))
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)))
  })
}

// Keep the deterministic range below Linux's ephemeral ports (32768-60999), and
// reserve the pair for the iteration so a previous daemon cannot still own it.
async function allocatePorts() {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const portA = 20000 + Math.floor(nextRandom() * 9998)
    const portB = portA + 1
    if (usedPorts.has(portA) || usedPorts.has(portB)) {
      continue
    }
    if ((await portIsFree(portA)) && (await portIsFree(portB))) {
      usedPorts.add(portA)
      usedPorts.add(portB)
      return { portA, portB }
    }
  }
  throw new Error("could not find two free loopback ports")
}

function spawnDaemon(nodeId, directory, listen, peers) {
  const child = spawn(process.execPath, [bin], {
    env: {
      ...cleanEnv,
      NOONIEN_CONFIG_FILE: "",
      NOONIEN_BACKEND: "file",
      NOONIEN_DIR: directory,
      NOONIEN_NODE_ID: nodeId,
      XDG_CONFIG_HOME: join(directory, ".config"),
      NOONIEND_LISTEN: listen,
      NOONIEND_ADVERTISE: listen,
      NOONIEND_INTERVAL: "1",
      NOONIEND_PUSH: "true",
      NOONIEND_DISCOVER_INTERVAL: "0",
      NOONIEND_LOCAL_STATUS: "off",
      ...(peers === undefined ? {} : { NOONIEND_PEERS: peers }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stderr = ""
  let exitInfo
  let spawnError
  child.stdout.resume()
  child.stderr.on("data", (chunk) => {
    stderr = `${stderr}${chunk}`.slice(-8000)
  })
  const exited = new Promise((resolve) => {
    child.once("exit", (code, signal) => {
      exitInfo = { code, signal }
      resolve(exitInfo)
    })
  })
  child.once("error", (error) => {
    spawnError = error
  })
  return {
    child,
    nodeId,
    directory,
    port: Number(listen.slice(listen.lastIndexOf(":") + 1)),
    exited,
    stderr: () => stderr.trim(),
    get exitInfo() {
      return exitInfo
    },
    get spawnError() {
      return spawnError
    },
  }
}

async function waitForDaemon(daemon, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (daemon.spawnError !== undefined) {
      throw new Error(`${daemon.nodeId} could not start: ${daemon.spawnError.message}`)
    }
    if (daemon.exitInfo !== undefined) {
      throw new Error(
        `${daemon.nodeId} exited before ready (code ${daemon.exitInfo.code}, signal ` +
          `${daemon.exitInfo.signal}): ${daemon.stderr() || "(no stderr)"}`,
      )
    }
    try {
      const response = await fetch(`http://127.0.0.1:${daemon.port}/info`, {
        signal: AbortSignal.timeout(1000),
      })
      if (response.ok) {
        const info = await response.json()
        if (info?.node === daemon.nodeId) {
          return
        }
      }
    } catch {
      // Not listening yet.
    }
    await wait(100)
  }
  throw new Error(
    `${daemon.nodeId} did not answer /info on 127.0.0.1:${daemon.port}: ` +
      `${daemon.stderr() || "(no stderr)"}`,
  )
}

async function stopDaemon(daemon) {
  if (daemon === undefined || daemon.spawnError !== undefined || daemon.exitInfo !== undefined) {
    return
  }
  daemon.child.kill("SIGTERM")
  const graceful = await Promise.race([
    daemon.exited.then(() => true),
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), 2000)
      timer.unref()
    }),
  ])
  if (!graceful && daemon.exitInfo === undefined) {
    daemon.child.kill("SIGKILL")
    await Promise.race([
      daemon.exited,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000)
        timer.unref()
      }),
    ])
  }
}

async function runIteration(index) {
  const dir = mkdtempSync(join(tmpdir(), `noonien-mesh-${index}-`))
  const dirA = join(dir, "node-a")
  const dirB = join(dir, "node-b")
  const { portA, portB } = await allocatePorts()
  const baseEnv = {
    ...cleanEnv,
    NOONIEN_CONFIG_FILE: "",
    NOONIEN_BACKEND: "file",
    NOONIEND_INTERVAL: "1",
    NOONIEND_PUSH: "true",
    NOONIEND_DISCOVER_INTERVAL: "0",
    NOONIEND_LOCAL_STATUS: "off",
  }
  const runCli = (args, extraEnv) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args], {
        env: { ...baseEnv, ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
      })
      let out = ""
      let err = ""
      let settled = false
      const timer = setTimeout(() => {
        if (settled) {
          return
        }
        settled = true
        child.kill("SIGKILL")
        reject(new Error(`noonien ${args.join(" ")} timed out`))
      }, 10_000)
      timer.unref()
      child.stdout.on("data", (chunk) => (out += chunk))
      child.stderr.on("data", (chunk) => (err += chunk))
      child.once("error", (error) => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        reject(error)
      })
      child.once("exit", (code) => {
        if (settled) {
          return
        }
        settled = true
        clearTimeout(timer)
        if (code === 0) {
          resolve(out)
        } else {
          reject(new Error(err || out || `noonien ${args.join(" ")} exited ${code}`))
        }
      })
    })
  const sleepUntil = async (fn, timeoutMs = 20_000) => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      if (await fn()) {
        return true
      }
      await wait(300)
    }
    return false
  }
  let a
  let b
  try {
    a = spawnDaemon("node-a", dirA, `127.0.0.1:${portA}`)
    // Wait for the seed to listen before node-b's first round: a failed first exchange
    // would mark node-a dead for the daemon's backoff window and never retry in time.
    await waitForDaemon(a)
    b = spawnDaemon("node-b", dirB, `127.0.0.1:${portB}`, `node-a@127.0.0.1:${portA}`)
    await waitForDaemon(b)
    const file = join(dir, "seed.jsonl")
    writeFileSync(
      file,
      `${JSON.stringify({ type: "entity", name: "mesh-entity", entityType: "test", observations: ["mesh: yes"] })}\n`,
    )
    await runCli(["import", file], {
      NOONIEN_DIR: dirA,
      NOONIEN_NODE_ID: "node-a",
      XDG_CONFIG_HOME: join(dirA, ".config"),
    })
    let lastStatus = "not run"
    const converged = await sleepUntil(async () => {
      if (a.exitInfo !== undefined) {
        throw new Error(
          `iteration ${index}: node-a exited early (code ${a.exitInfo.code}, signal ` +
            `${a.exitInfo.signal}): ${a.stderr() || "(no stderr)"}`,
        )
      }
      if (b.exitInfo !== undefined) {
        throw new Error(
          `iteration ${index}: node-b exited early (code ${b.exitInfo.code}, signal ` +
            `${b.exitInfo.signal}): ${b.stderr() || "(no stderr)"}`,
        )
      }
      try {
        const out = await runCli(["status", "--entity", "mesh-entity", "--json"], {
          NOONIEN_DIR: dirB,
          NOONIEN_NODE_ID: "node-b",
          XDG_CONFIG_HOME: join(dirB, ".config"),
        })
        const parsed = JSON.parse(out)
        if (
          parsed.reachability?.entity === "mesh-entity" &&
          parsed.reachability?.operation !== undefined
        ) {
          return true
        }
        lastStatus = `not present: ${out.trim().slice(0, 200)}`
      } catch (error) {
        lastStatus = `error: ${error instanceof Error ? error.message : String(error)}`
      }
      return false
    })
    if (!converged) {
      const daemonLogs = [a, b]
        .map((daemon) => `${daemon.nodeId}: ${daemon.stderr() || "(no stderr)"}`)
        .join(" | ")
      throw new Error(
        `iteration ${index}: node-b did not converge on node-a's entity ` +
          `(last status: ${lastStatus}; ${daemonLogs})`,
      )
    }
  } finally {
    await Promise.all([stopDaemon(b), stopDaemon(a)])
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

let failed = false
for (let index = 0; index < iterations; index += 1) {
  try {
    await runIteration(index)
  } catch (error) {
    process.stderr.write(`mesh-smoke: ${error instanceof Error ? error.message : String(error)}\n`)
    failed = true
    break
  }
}
if (failed) {
  process.exit(1)
}
process.stdout.write(
  `mesh-smoke: ${iterations} iteration(s), seeded ${seed}, two daemons converged over loopback\n`,
)
