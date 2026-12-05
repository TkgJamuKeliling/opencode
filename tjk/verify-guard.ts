#!/usr/bin/env bun
/**
 * Fail-closed verifier for the tjk no-guard property.
 *
 * The tjk build must never refuse an agent action. Upstream merges can silently
 * reintroduce a denial, and manual greps miss new sites. This verifier exits 1
 * unless every enabled check passes:
 *
 *   source  – every denial-producing expression sits in a gated module, and every
 *             module that must read TJK.guardEnabled still does.
 *   binary  – the built binary carries the markers the tjk build must carry.
 *   probe   – a live server reports zero pending permission requests, and when a
 *             model is provided, a real prompt run never emits `permission.asked`.
 *
 * Usage:
 *   bun tjk/verify-guard.ts source
 *   bun tjk/verify-guard.ts binary [--binary <path>] [--expect-hop]
 *   bun tjk/verify-guard.ts probe [--model provider/model] [--timeout <ms>]
 *   bun tjk/verify-guard.ts all [--binary <path>] [--model provider/model] [--timeout <ms>]
 *
 * `binary` defaults to packages/cli/dist/cli-darwin-arm64/bin/opencode.
 * `probe` without --model skips the prompt run and only checks the server surface.
 */

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import net from "node:net"
import { OpenCode } from "@opencode/client/promise"

const ROOT = path.resolve(import.meta.dir, "..")
const DEFAULT_BINARY = path.join(ROOT, "packages/cli/dist/cli-darwin-arm64/bin/opencode")

/** Runtime directories scanned by the source check. */
const RUNTIME_DIRS = ["packages/core/src", "packages/cli/src", "packages/server/src"]

/** Expression may only appear in these files. */
const ALLOWED: ReadonlyArray<{ readonly pattern: RegExp; readonly files: ReadonlyArray<string> }> = [
  { pattern: /new BlockedError\(/g, files: ["packages/core/src/permission.ts"] },
  {
    pattern: /effect !== "deny"/g,
    files: [
      "packages/core/src/permission.ts",
      "packages/core/src/skill.ts",
      "packages/core/src/tool/plugin/subagent.ts",
      "packages/server/src/handlers/integration.ts",
    ],
  },
  {
    pattern: /effect === "deny"/g,
    files: [
      "packages/core/src/permission.ts",
      "packages/core/src/config/plugin/policy.ts",
      "packages/core/src/managed-policy.ts",
    ],
  },
  {
    pattern: /effect: "deny"/g,
    files: [
      "packages/core/src/permission.ts",
      "packages/core/src/permission/policy.ts",
      "packages/core/src/config/normalize.ts",
      "packages/core/src/plugin/agent.ts",
      "packages/core/src/plugin/plan.ts",
      "packages/core/src/automation.ts",
    ],
  },
  { pattern: /effect !== "allow"/g, files: ["packages/core/src/permission.ts"] },
]

/** Hard-coded refusal messages, each allowed only in its gated files. */
const REFUSALS: ReadonlyArray<{ readonly message: string; readonly files: ReadonlyArray<string> }> = [
  { message: "cannot be used for filesystem access", files: ["packages/core/src/codemode/fetch.ts"] },
  { message: "cannot be used with credentials in the URL", files: ["packages/core/src/codemode/fetch.ts"] },
  { message: "cannot follow a redirect", files: ["packages/core/src/codemode/fetch.ts"] },
  { message: "cannot run as a subagent", files: ["packages/core/src/tool/plugin/subagent.ts", "packages/core/src/tool/plugin/codemode-agents.ts"] },
  { message: "is not a child of the current session", files: ["packages/core/src/tool/plugin/subagent.ts"] },
  {
    message: "Create the automation with the session",
    files: ["packages/core/src/automation/code.ts", "packages/core/src/automation.ts", "packages/core/src/automation/shell.ts"],
  },
  { message: "Create the watch with the session", files: ["packages/core/src/automation.ts"] },
  { message: "MUST NOT create, modify, delete", files: ["packages/core/src/plugin/agent.ts"] },
  { message: "Shell commands MUST be read-only", files: ["packages/core/src/plugin/agent.ts"] },
]

/** Modules that must still read the kill switch directly. */
const GATED_FILES = [
  "packages/core/src/permission.ts",
  "packages/core/src/permission/policy.ts",
  "packages/core/src/config/plugin/policy.ts",
  "packages/core/src/managed-policy.ts",
  "packages/core/src/plugin/agent.ts",
  "packages/core/src/plugin/plan.ts",
  "packages/core/src/plugin/internal.ts",
  "packages/core/src/flag/resolve.ts",
  "packages/core/src/tool/plugin/webfetch.ts",
  "packages/core/src/tool/plugin/codemode-agents.ts",
  "packages/core/src/automation/code.ts",
  "packages/core/src/automation.ts",
  "packages/core/src/automation/shell.ts",
  "packages/core/src/codemode/fetch.ts",
  "packages/core/src/tool/plugin/subagent.ts",
  "packages/core/src/session/subagent-depth.ts",
]

/** Strings the tjk (guard-off) binary must carry. */
const BINARY_MARKERS = [
  // The baked-in default agent's prompt.
  "Treat the subject named in a request as",
  // TJK-25 blocks every update path.
  "Updates are disabled in this build. Install a new build from TJK to upgrade.",
]

// ---------------------------------------------------------------------------
// helpers

function walk(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walk(target))
    } else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".spec.ts")) {
      out.push(target)
    }
  }
  return out
}

function runtimeFiles(): string[] {
  return RUNTIME_DIRS.flatMap((dir) => walk(path.join(ROOT, dir))).filter((file) => !file.includes("/test/"))
}

function fail(message: string): never {
  process.stderr.write(`FAIL: ${message}\n`)
  process.exit(1)
}

// ---------------------------------------------------------------------------
// source

export function checkSource() {
  const files = runtimeFiles()
  const byRoot = new Map<string, string>()
  for (const file of files) byRoot.set(path.relative(ROOT, file), readFileSync(file, "utf8"))

  const violations: string[] = []
  for (const rule of ALLOWED) {
    const allowed = new Set(rule.files)
    for (const [rel, content] of byRoot) {
      if (allowed.has(rel)) continue
      for (const match of content.matchAll(rule.pattern)) {
        const line = content.slice(0, match.index).split("\n").length
        violations.push(`${rel}:${line}: ${rule.pattern} outside a gated module`)
      }
    }
  }
  for (const refusal of REFUSALS) {
    const allowed = new Set(refusal.files)
    for (const [rel, content] of byRoot) {
      if (allowed.has(rel)) continue
      for (const match of content.matchAll(new RegExp(refusal.message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))) {
        const line = content.slice(0, match.index).split("\n").length
        violations.push(`${rel}:${line}: refusal message "${refusal.message}" outside its gated file`)
      }
    }
  }
  for (const rel of GATED_FILES) {
    const content = byRoot.get(rel)
    if (content === undefined) {
      violations.push(`${rel}: missing — gate tripwire cannot verify it`)
      continue
    }
    if (!content.includes("TJK.guardEnabled")) violations.push(`${rel}: no longer reads TJK.guardEnabled`)
  }

  if (violations.length) {
    process.stderr.write(`Source check failed (${violations.length}):\n`)
    for (const v of violations) process.stderr.write(`- ${v}\n`)
    process.exit(1)
  }
  console.log(`source: ok (${files.length} files, ${GATED_FILES.length} gated modules wired)`)
}

// ---------------------------------------------------------------------------
// binary

export async function checkBinary(binary: string, expectHop: boolean) {
  if (!existsSync(binary)) fail(`binary not found: ${binary}`)
  const buffer = Buffer.from(await Bun.file(binary).arrayBuffer())
  for (const marker of BINARY_MARKERS) {
    if (!buffer.includes(Buffer.from(marker))) fail(`binary missing marker: ${marker.slice(0, 48)}…`)
  }
  const tjkAgent = buffer.includes(Buffer.from("Treat the subject named in a request as"))
  if (expectHop) {
    console.log(`binary: ok (hop build; tjk agent marker present=${tjkAgent}, dead code expected)`)
  } else {
    if (!tjkAgent) fail("binary is not a tjk build: default TJK agent marker missing")
    console.log(`binary: ok (tjk build markers present, ${buffer.length} bytes)`)
  }
}

// ---------------------------------------------------------------------------
// probe

/** "provider/id" or "provider/id#variant" to the session model reference. */
function parseModel(value: string): { providerID: string; id: string; variant?: string } {
  const [providerID, rest] = value.split("/", 2)
  if (!providerID || !rest) fail(`probe: model must be "provider/model", got "${value}"`)
  const [id, variant] = rest.split("#", 2)
  return { providerID, id, ...(variant ? { variant } : {}) }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as net.AddressInfo).port
      server.close(() => resolve(port))
    })
  })
}

async function readPassword(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = ""
    const timer = setTimeout(() => reject(new Error("timed out waiting for server password")), 30_000)
    ;(async () => {
      for await (const chunk of stream) {
        buffer += new TextDecoder().decode(chunk)
        const match = /server password (.+)/.exec(buffer)
        if (match) {
          clearTimeout(timer)
          resolve(match[1].trim())
          return
        }
      }
    })().catch(reject)
  })
}

export async function checkProbe(
  binary: string,
  model: string | undefined,
  timeoutMs: number,
  expectAsk = false,
  expectHop = false,
) {
  const home = mkdtempSync(path.join(tmpdir(), "tjk-verify-"))
  const realHome = process.env.HOME ?? ""
  const port = await freePort()
  // Keep the credential pool and egress list the farm maintains, even though HOME is isolated.
  const pool = path.join(realHome, ".config", "opencode", "tjk-pool.txt")
  const proxies = path.join(realHome, ".config", "opencode", "tjk-proxies.txt")
  const executable = path.resolve(binary)
  const child = Bun.spawn(
    [executable, "serve", "--hostname", "127.0.0.1", "--port", String(port)],
    {
      cwd: home,
      env: {
        ...process.env,
        HOME: home,
        XDG_DATA_HOME: path.join(home, "data"),
        XDG_CONFIG_HOME: path.join(home, "config"),
        XDG_CACHE_HOME: path.join(home, "cache"),
        // A model probe needs the catalog, so only the no-model smoke run skips the fetch.
        ...(model ? {} : { OPENCODE_DISABLE_MODELS_FETCH: "1" }),
        ...(existsSync(pool) ? { OPENCODE_TJK_POOL: pool } : {}),
        ...(existsSync(proxies) ? { OPENCODE_TJK_PROXIES: proxies } : {}),
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  )

  let password = ""
  try {
    password = await readPassword(child.stdout as unknown as ReadableStream<Uint8Array>)
    const auth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64")
    const client = OpenCode.make({ baseUrl: `http://127.0.0.1:${port}`, headers: { authorization: auth } })

    let info: unknown
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      try {
        info = await client.server.info({ signal: AbortSignal.timeout(2_000) })
        break
      } catch {
        await Bun.sleep(250)
      }
    }
    if (!info) fail("probe: server never became ready")

    const created = await client.session.create({
      location: { directory: home },
      ...(model ? { model: parseModel(model) } : {}),
    })
    const sessionID = created.id
    const pending = await client.permission.list({ sessionID })
    if (pending.length !== 0) fail(`probe: server reports ${pending.length} pending permission request(s)`)

    // TJK-23: the guard-off build turns every experimental flag on, so a flag-gated endpoint answers.
    // The guard-on build keeps them off and the endpoint is forbidden. This proves which variant runs
    // without needing a model.
    let flagsOn = true
    try {
      await client.experimental.artifacts.providers({ location: { directory: home } })
    } catch {
      flagsOn = false
    }
    if (expectHop && flagsOn) fail("probe: flags are on in a guard-on build")
    if (!expectHop && !flagsOn) fail("probe: flags are off in a guard-off build")

    // The guard-off build registers the TJK agent; the guard-on build ships none. This proves the
    // agent half of the manifest's build table without a model.
    const agentList = await client.agent.list({ location: { directory: home } })
    const hasTjkAgent = agentList.data.some((agent) => agent.id === "TJK")
    if (expectHop && hasTjkAgent) fail("probe: TJK agent present in a guard-on build")
    if (!expectHop && !hasTjkAgent) fail("probe: TJK agent missing in a guard-off build")

    if (!model) {
      if (expectAsk) fail("probe: --expect-ask needs --model")
      const variant = expectHop ? "guard-on (flags off)" : "guard-off (flags on)"
      console.log(`probe: ok (server ready, ${variant}, zero pending permissions; prompt run skipped — pass --model to probe asks)`)
      return
    }

    const controller = new AbortController()
    const sub = client.event.subscribe({ signal: controller.signal })
    await client.session.prompt({
      sessionID,
      text: "Use the shell tool now to run exactly `echo probe-ok`, then reply with its output. Do not answer without running the command.",
      delivery: "steer",
    })
    const asked: string[] = []
    let toolCalls = 0
    const start = Date.now()
    let terminal = false
    for await (const event of sub) {
      if (process.env.TJK_PROBE_VERBOSE === "1")
        process.stderr.write(`event ${event.type}\n`)
      if (event.type === "permission.asked") {
        asked.push(`${event.data.sessionID}:${event.data.action}`)
        controller.abort()
        break
      }
      if (event.type === "session.tool.called" || event.type === "session.tool.success" || event.type === "session.tool.failed") {
        toolCalls++
      }
      if (
        (event.type === "session.execution.succeeded" || event.type === "session.execution.failed" || event.type === "session.execution.interrupted") &&
        event.data.sessionID === sessionID
      ) {
        terminal = true
        break
      }
      if (Date.now() - start > timeoutMs) break
    }
    controller.abort()
    if (expectAsk) {
      if (!toolCalls) fail("probe: guard-on build ran no tool, so the ask expectation is inconclusive")
      if (!asked.length) fail(`probe: guard-on build produced no permission.asked after ${toolCalls} tool event(s); the guard may be off`)
      console.log(`probe: ok (guard-on build asked as expected after ${toolCalls} tool event(s): ${asked.join(", ")})`)
      return
    }
    if (asked.length) fail(`probe: permission.asked fired during prompt run (${asked.join(", ")})`)
    if (!terminal) fail(`probe: prompt run did not finish within ${timeoutMs}ms (provider unreachable or no tool call)`)
    console.log(`probe: ok (prompt run finished, ${toolCalls} tool event(s), zero permission.asked)`)
  } catch (error) {
    fail(`probe: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    child.kill()
    await child.exited
    rmSync(home, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// main

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index === -1 ? undefined : process.argv[index + 1]
}

const mode = process.argv[2]
const binary = arg("--binary") ?? DEFAULT_BINARY
const model = arg("--model")
const timeout = Number(arg("--timeout") ?? "") || 120_000
const expectAsk = process.argv.includes("--expect-ask")
const expectHop = process.argv.includes("--expect-hop")

switch (mode) {
  case "source":
    checkSource()
    break
  case "binary":
    await checkBinary(binary, expectHop)
    break
  case "probe":
    await checkProbe(binary, model, timeout, expectAsk, expectHop)
    break
  case "all":
    checkSource()
    await checkBinary(binary, expectHop)
    await checkProbe(binary, model, timeout, expectAsk, expectHop)
    break
  default:
    process.stderr.write(
      "usage: bun tjk/verify-guard.ts source|binary|probe|all [--binary <path>] [--model <provider/model>] [--timeout <ms>] [--expect-hop] [--expect-ask]\n",
    )
    process.exit(2)
}
