import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { countKeys, farm, launcherPath, poolTotal, registrarHome, replacementModel, shouldPickDefaultModel, staleModelReplacement, syncPool, type FarmState } from "../src/tjk-farm"

// The farm drives the registrar as a detached child and folds its credential files into the pool. The
// tests point it at a stub that writes the same API-Keys-<Provider>.txt lines the real one does, so the
// supervisor loop, the pool sync, the per-provider environment and the gate condition are covered
// without a browser or a network.
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "tjk-farm-"))
  process.env.OPENCODE_TJK_POOL = join(dir, "tjk-pool.txt")
  process.env.TJK_FARM_NODE = process.execPath
  process.env.TJK_FARM_OUT = dir
  // The registrar's own home holds the machine-wide per-provider lock; pointing it at the scratch
  // folder keeps a lock left by a real farmer on this machine out of the test.
  process.env.TH_HOME = dir
  process.env.TJK_FARM_LAUNCHER = join(dir, "no-launcher.sh")
  // A stub stands in for the browser as well: findBrowser reads this variable first, so the farm tests do
  // not depend on which browsers the machine running them happens to have.
  process.env.TJK_FARM_BROWSER = "stub-browser"
  process.env.STUB_DIR = dir
  delete process.env.TJK_FARM_PROVIDERS
  return dir
}

// Behaves like the registrar: one credential per run, written to the API-Keys file, shaped by --provider.
const stub = (dir: string) => {
  const file = join(dir, "stub.js")
  writeFileSync(
    file,
    `const fs = require("fs"), path = require("path")
const provider = process.argv.includes("cloudflare") ? "cloudflare" : "tokenharbor"
fs.appendFileSync(path.join(process.env.STUB_DIR, "env-" + provider), (process.env.TH_MAIL || "-") + "\\n")
const counter = path.join(process.env.STUB_DIR, provider)
const n = Number(fs.existsSync(counter) ? fs.readFileSync(counter, "utf8") : "0") + 1
fs.writeFileSync(counter, String(n))
const out = process.env.OUT
const line =
  provider === "cloudflare"
    ? "a@b.com|cfut_TOKEN" + n + "|" + "a".repeat(32) + "\\n"
    : "a@b.com|thk_live_KEY" + n + "\\n"
fs.appendFileSync(path.join(out, provider === "cloudflare" ? "API-Keys-CloudFlare.txt" : "API-Keys-TokenHarbor.txt"), line)
`,
  )
  return file
}

// Behaves like the registrar on a throttled mailbox: the first STUB_SKIP runs add nothing, a later one
// lands a key. A provider that is rested and retried - rather than abandoned - still reaches the goal.
const flaky = (dir: string, skip: number) => {
  const file = join(dir, "flaky.js")
  process.env.STUB_SKIP = String(skip)
  writeFileSync(
    file,
    [
      'const fs = require("fs"), path = require("path")',
      'const provider = process.argv.includes("cloudflare") ? "cloudflare" : "tokenharbor"',
      'const runs = path.join(process.env.STUB_DIR, "runs-" + provider)',
      'const n = Number(fs.existsSync(runs) ? fs.readFileSync(runs, "utf8") : "0") + 1',
      "fs.writeFileSync(runs, String(n))",
      'if (n <= Number(process.env.STUB_SKIP || "0")) process.exit(0)',
      "const NL = String.fromCharCode(10)",
      'const target = provider === "cloudflare" ? "API-Keys-CloudFlare.txt" : "API-Keys-TokenHarbor.txt"',
      'const line = provider === "cloudflare" ? "a@b.com|cfut_TOKEN|" + "a".repeat(32) : "a@b.com|thk_live_KEY"',
      "fs.appendFileSync(path.join(process.env.OUT, target), line + NL)",
      "",
    ].join("\n"),
  )
  return file
}

test("opens on the lane default whenever a tokenharbor account exists", () => {
  // A farmed TokenHarbor account answers the first turn, so its model stands - even against a model the
  // machine configures (a 9router entry, say).
  expect(shouldPickDefaultModel(1, 1, undefined)).toBe(true)
  expect(shouldPickDefaultModel(4, 1, "9router")).toBe(true)
  // Already on one of this lane own models: nothing to move.
  expect(shouldPickDefaultModel(4, 1, "tokenharbor")).toBe(false)
  // Never farmed a TokenHarbor account: the machine keeps whatever it chose.
  expect(shouldPickDefaultModel(0, 1, undefined)).toBe(false)
})

const choice = (id: string, input: number) => ({ providerID: "tokenharbor", id, name: id, cost: [{ input }] })

test("stands in with the lane default after the model in use disappears", () => {
  // The default is still offered: it stands in for whatever was dropped.
  expect(replacementModel([choice("deepseek-v4.1-flash:free", 0), choice("mimo-v2.5:free", 0)])).toEqual({
    providerID: "tokenharbor",
    modelID: "deepseek-v4.1-flash:free",
  })
  // The default gone too: the first free model of this lane stands in.
  expect(replacementModel([choice("gpt-oss-120b", 3), choice("mimo-v2.5:free", 0)])).toEqual({
    providerID: "tokenharbor",
    modelID: "mimo-v2.5:free",
  })
  // Nothing of this lane left: the selection is left alone rather than moved to another provider.
  expect(
    replacementModel([{ providerID: "opencode", id: "gpt-oss", cost: [{ input: 0 }] }]),
  ).toBeUndefined()
})

test("leaves a model that is still offered exactly where it is", () => {
  const models = [choice("deepseek-v4.1-flash:free", 0), choice("mimo-v2.5:free", 0)]
  const current = { providerID: "tokenharbor", modelID: "mimo-v2.5:free" }
  // A refresh republishes the list; a model the catalogue still serves is never moved.
  expect(staleModelReplacement(current, true, models)).toBeUndefined()
  expect(staleModelReplacement(current, false, models)).toEqual({
    providerID: "tokenharbor",
    modelID: "deepseek-v4.1-flash:free",
  })
  expect(staleModelReplacement(undefined, false, models)).toBeUndefined()
})

test("farms TokenHarbor and Cloudflare and appends both to the pool", async () => {
  const dir = scratch()
  process.env.TJK_FARM_SCRIPT = stub(dir)

  const states: FarmState[] = []
  await farm({ min: 1, goal: 1, delayMs: 5, onState: (state) => states.push(state) })

  const pool = readFileSync(process.env.OPENCODE_TJK_POOL!, "utf8")
  expect(pool).toContain("thk thk_live_KEY1")
  expect(pool).toContain("cf " + "a".repeat(32) + " cfut_TOKEN1")
  expect(countKeys("thk")).toBe(1)
  expect(countKeys("cf")).toBe(1)
  expect(states[0].ready).toBe(false)
  expect(states.at(-1)?.ready).toBe(true)
  expect(states.at(-1)?.done).toBe(true)
})

test("ignores a registrar lock another build holds for a different harvest folder", async () => {
  const dir = scratch()
  process.env.TJK_FARM_SCRIPT = stub(dir)
  // The shared registrar home holds one lock per provider, but the lock names the harvest folder its run
  // writes to. Another build (codex-tjk) holding it for its own folder is a different farm: reading it as
  // 'already farming' would leave this build farming nothing. Only a lock that names THIS folder counts.
  mkdirSync(registrarHome(), { recursive: true })
  writeFileSync(
    join(registrarHome(), "farm-tokenharbor.lock"),
    JSON.stringify({ pid: process.pid, out: join(dir, "another-harvest") }),
  )

  await farm({ min: 1, goal: 1, delayMs: 5 })

  // The registrar still ran here, so a fresh account landed in this build own pool.
  expect(countKeys("thk")).toBe(1)
})

test("reads a lock naming this harvest folder as this build already farming", async () => {
  const dir = scratch()
  process.env.TJK_FARM_SCRIPT = stub(dir)
  mkdirSync(registrarHome(), { recursive: true })
  writeFileSync(join(registrarHome(), "farm-tokenharbor.lock"), JSON.stringify({ pid: process.pid, out: dir }))

  const states: FarmState[] = []
  await farm({ min: 1, goal: 1, delayMs: 5, onState: (state) => states.push(state), stopped: () => states.length > 2 })

  // A live lock for this folder means a farmer already covers this provider, so no second one starts.
  expect(existsSync(join(dir, "tokenharbor"))).toBe(false)
})

test("makes accounts one at a time until the goal, per provider", async () => {
  const dir = scratch()
  process.env.TJK_FARM_SCRIPT = stub(dir)

  await farm({ min: 1, goal: 3, delayMs: 5 })

  expect(countKeys("thk")).toBe(3)
  expect(countKeys("cf")).toBe(3)
  expect(poolTotal()).toBe(6)
  expect(readFileSync(join(dir, "tokenharbor"), "utf8")).toBe("3")
  expect(readFileSync(join(dir, "cloudflare"), "utf8")).toBe("3")
})

test("rests and retries a throttled provider instead of giving up", async () => {
  const dir = scratch()
  process.env.TJK_FARM_SCRIPT = flaky(dir, 2)

  // The first two runs add nothing, so they cross maxFails: the farm rests the provider and tries again,
  // rather than stopping for good. The third run lands a key, so it reaches the goal.
  const deadline = Date.now() + 8000
  await farm({ min: 1, goal: 1, delayMs: 10, maxFails: 1, retryDelayMs: 5, providers: ["tokenharbor"], stopped: () => Date.now() > deadline })

  expect(countKeys("thk")).toBe(1)
})

test("asks Cloudflare for a mailbox domain it accepts, and TokenHarbor for any", async () => {
  const dir = scratch()
  process.env.TJK_FARM_SCRIPT = stub(dir)

  await farm({ min: 1, goal: 1, delayMs: 5 })

  expect(readFileSync(join(dir, "env-cloudflare"), "utf8").trim()).toBe("voltmail")
  // TokenHarbor takes any service, so it stays off the one Cloudflare needs exclusively.
  expect(readFileSync(join(dir, "env-tokenharbor"), "utf8").trim()).toBe("voltmail")
})

test("says why instead of opening a chat when there is no registrar to run", async () => {
  scratch()
  process.env.TJK_FARM_SCRIPT = "/nonexistent/run_headless.js"
  process.env.TJK_FARM_LAUNCHER_URL = ""

  const states: FarmState[] = []
  await farm({ onState: (state) => states.push(state), downloadLauncher: async () => false })

  expect(states.at(-1)?.done).toBe(true)
  expect(states.at(-1)?.ready).toBe(false)
  // The gate keeps this screen and shows the reason instead of opening a chat whose model has no key.
  expect(states.at(-1)?.blocked).toBe(true)
  expect(states.at(-1)?.error).toBeTruthy()
})

test("keeps the gate with a notice when the machine has no browser", async () => {
  const dir = scratch()
  process.env.TJK_FARM_BROWSER = ""
  process.env.TJK_FARM_SCRIPT = stub(dir)

  const states: FarmState[] = []
  await farm({ min: 1, onState: (state) => states.push(state) })

  expect(states.at(-1)?.done).toBe(true)
  expect(states.at(-1)?.ready).toBe(false)
  expect(states.at(-1)?.blocked).toBe(true)
  expect(states.at(-1)?.error).toContain("Chrome")
  // Nothing was started: no registrar ran on a machine that cannot drive a browser.
  expect(existsSync(join(dir, "tokenharbor"))).toBe(false)
})

test("opens the chat on a browserless machine once a tokenharbor key exists", async () => {
  scratch()
  process.env.TJK_FARM_BROWSER = ""
  process.env.TJK_FARM_LAUNCHER_URL = ""
  writeFileSync(process.env.OPENCODE_TJK_POOL!, "thk thk_live_ALREADY\n")

  const states: FarmState[] = []
  await farm({
    min: 1,
    goal: 1,
    delayMs: 5,
    onState: (state) => states.push(state),
    // Nothing on this machine can spawn a registrar, so the loop is cut short instead of spinning.
    stopped: () => states.length > 2,
    downloadLauncher: async () => false,
  })

  // A pool that already holds an account opens the chat: only the *first* account needs a browser.
  expect(states.at(-1)?.ready).toBe(true)
  expect(states.at(-1)?.blocked).toBeFalsy()
})

test("fetches the launcher when the machine has no registrar yet", async () => {
  const dir = scratch()
  stub(dir)
  process.env.TJK_FARM_SCRIPT = "/nonexistent/run_headless.js"
  const states: FarmState[] = []
  const fetched: string[] = []
  await farm({
    min: 1,
    goal: 1,
    delayMs: 5,
    onState: (state) => states.push(state),
    downloadLauncher: async (target) => {
      fetched.push(target)
      writeFileSync(target, '#!/usr/bin/env bash\nexec "$TJK_FARM_NODE" "$STUB_DIR/stub.js" "$@"\n', { mode: 0o755 })
      return true
    },
  })

  expect(fetched).toEqual([launcherPath()])
  expect(states.at(-1)?.ready).toBe(true)
})

test("runs the registrar through its launcher when one is present", async () => {
  const dir = scratch()
  stub(dir)
  process.env.TJK_FARM_LAUNCHER = join(dir, "launcher.sh")
  writeFileSync(process.env.TJK_FARM_LAUNCHER, '#!/usr/bin/env bash\nexec "$TJK_FARM_NODE" "$STUB_DIR/stub.js" "$@"\n')

  const states: FarmState[] = []
  await farm({ min: 1, goal: 1, delayMs: 5, onState: (state) => states.push(state) })

  expect(states.at(-1)?.ready).toBe(true)
  expect(countKeys("thk")).toBe(1)
  expect(countKeys("cf")).toBe(1)
})

test("skips a provider already at goal and still farms the other", async () => {
  const dir = scratch()
  writeFileSync(process.env.OPENCODE_TJK_POOL!, "thk thk_live_ALREADY\n")
  process.env.TJK_FARM_SCRIPT = stub(dir)

  const states: FarmState[] = []
  await farm({ min: 1, goal: 1, delayMs: 5, onState: (state) => states.push(state) })

  expect(states[0].ready).toBe(true)
  expect(countKeys("thk")).toBe(1)
  expect(countKeys("cf")).toBe(1)
})

test("adopts a run that is already going instead of starting a second one", async () => {
  const dir = scratch()
  process.env.TJK_FARM_SCRIPT = stub(dir)
  // A live pid in the slot is what a previous launch leaves behind; this launch must not double it.
  writeFileSync(join(dir, "farm-tokenharbor.pid"), String(process.pid))

  const deadline = Date.now() + 200
  await farm({ min: 1, goal: 1, delayMs: 10, providers: ["tokenharbor"], stopped: () => Date.now() > deadline })

  expect(() => readFileSync(join(dir, "tokenharbor"), "utf8")).toThrow()
})


test("replaces a farmer whose run log stopped growing", async () => {
  const dir = scratch()
  process.env.TJK_FARM_SCRIPT = stub(dir)
  // What a closed lid leaves behind: the node process is still there, its browser and tunnel are gone,
  // and its run log has not been touched since. Liveness alone must not hold that slot forever.
  const stuck = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "ignore", "ignore"],
  })
  mkdirSync(join(dir, "runs"), { recursive: true })
  const log = join(dir, "runs", `run-2026-01-01-00-00-${stuck.pid}.log`)
  writeFileSync(log, "TRY 1 signup ok\n")
  const anHourAgo = new Date(Date.now() - 60 * 60_000)
  utimesSync(log, anHourAgo, anHourAgo)
  writeFileSync(join(dir, "farm-tokenharbor.pid"), String(stuck.pid))

  await farm({ min: 1, goal: 1, delayMs: 5, providers: ["tokenharbor"] })

  expect(countKeys("thk")).toBe(1)
  expect(await Promise.race([stuck.exited.then(() => "gone"), Bun.sleep(3000).then(() => "still there")])).toBe("gone")
})

test("farms only the providers it is given", async () => {
  const dir = scratch()
  process.env.TJK_FARM_SCRIPT = stub(dir)

  await farm({ min: 1, goal: 1, delayMs: 5, providers: ["tokenharbor"] })

  expect(countKeys("thk")).toBe(1)
  expect(countKeys("cf")).toBe(0)
})

test("folds credentials saved while no farm was running into the pool", () => {
  const dir = scratch()
  writeFileSync(join(dir, "API-Keys-TokenHarbor.txt"), "a@b.com|thk_live_LATE\n")
  writeFileSync(join(dir, "API-Keys-CloudFlare.txt"), "a@b.com|cfut_LATE|" + "b".repeat(32) + "\n")

  expect(syncPool()).toBe(2)
  expect(countKeys("thk")).toBe(1)
  expect(countKeys("cf")).toBe(1)
  expect(syncPool()).toBe(0)
})