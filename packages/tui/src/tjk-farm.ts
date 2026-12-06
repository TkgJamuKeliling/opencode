// TJK: the account farm. Fills the credential pool the lane rotates over, by driving the headless
// registrar (`bulk-key-harvester`) — no Python, Node + Playwright only. It fills the two free backends
// this CLI uses and nothing else; the pool file is the only store, no other app's database is read.
//
//   pool:  thk <key>                       TokenHarbor      (`thk_live_...`)
//          cf  <accountId> <token>         Cloudflare       (`cfut_...`)
//   child: bash ~/.opencode-registrar/run.sh --provider <name> --bulk <n> --now
//
// One child per provider runs the whole batch itself (`--bulk` is how many accounts, and the registrar
// waits out the site's hourly cap instead of giving up), so the child is the supervisor: detached, it
// keeps farming after this TUI exits. A pid file per provider records it, so a later launch picks that
// work back up instead of starting a second farmer on the same provider. `syncPool` folds the
// registrar's API-Keys-*.txt into the pool, so accounts made while nothing was watching still arrive.
import { spawn } from "node:child_process"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

declare const OPENCODE_CHANNEL: string

// TJK: pool and farm output are shared by every shipping channel, matching the lane. `tjk-pool.txt`
// and `harvest/` are the one set; only the dev/test channels (`local`, `dev`) get
// `tjk-<channel>-pool.txt` and `tjk-<channel>-harvest/`, so a test build never spends, truncates, or
// mixes a real install's keys.
const CHANNEL = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "tjk"
const ISOLATED = CHANNEL === "local" || CHANNEL === "dev"

export type FarmState = {
  ready: boolean
  count: number
  goal: number
  error?: string
  /**
   * This machine cannot make the *first* account (no Node, no supported browser, or no registrar it can
   * fetch) and the pool holds no TokenHarbor key yet. The gate keeps its screen and shows the reason
   * instead of opening a chat whose model has no key behind it.
   */
  blocked?: boolean
  done: boolean
}
export type FarmOptions = {
  min?: number
  goal?: number
  onState?: (state: FarmState) => void
  stopped?: () => boolean
  node?: string
  browser?: string
  script?: string
  launcher?: string
  /** Fetches the registrar's launcher into its home when the machine has none; the build's own release by default. */
  downloadLauncher?: (target: string) => Promise<boolean>
  /** How long the supervisor waits between pool syncs, in milliseconds. */
  delayMs?: number
  /**
   * How long a provider rests after `maxFails` runs in a row that add nothing, before it is tried again,
   * in milliseconds. It is a rest, not a stop: the provider gets a fresh budget each time, so a machine
   * left running keeps working toward the goal instead of abandoning a provider that is only waiting out
   * a mailbox service that is throttled.
   */
  retryDelayMs?: number
  /** Runs of one provider that produce no account before it is left alone, in a row. */
  maxFails?: number
  /** Which providers to farm; defaults to every one of them. */
  providers?: readonly string[]
}

const DEFAULT_GOAL = 1000

// The two free backends this farm fills.
type Provider = {
  id: string
  kind: string
  file: string
  toPool: (line: string) => string | undefined
  /** Extra environment for this provider's registrar run. */
  env?: Record<string, string>
}
export const PROVIDERS: Provider[] = [
  {
    id: "tokenharbor",
    kind: "thk",
    file: "API-Keys-TokenHarbor.txt",
    // SAVED lines: `email|thk_live_...`
    toPool: (line) => {
      const key = /^[^|]*\|(thk_live_[A-Za-z0-9_-]+)/.exec(line.trim())?.[1]
      return key ? `thk ${key}` : undefined
    },
    // TokenHarbor refuses the throwaway domains now (inboxkitten.com and guerrillamailblock.com both
    // answer "Please sign up with a personal or work email"), so the one service this site can use is
    // VoltMail's - and VoltMail allows a single mailbox per address every four minutes, which the two
    // providers now share rather than split. See TH_MAIL and signupOnce in the harvester.
    env: { TH_MAIL: "voltmail" },
  },
  {
    id: "cloudflare",
    kind: "cf",
    file: "API-Keys-CloudFlare.txt",
    // SAVED lines: `email|cfut_...|<accountId>`
    toPool: (line) => {
      const match = /^[^|]*\|(cfut_[A-Za-z0-9_-]+)\|([A-Za-z0-9]+)/.exec(line.trim())
      return match ? `cf ${match[2]} ${match[1]}` : undefined
    },
    // Cloudflare only counts mail from a domain it trusts, and the one it has accepted is this
    // VoltMail domain; the rest of VoltMail's domains produce accounts it never verifies. The longer
    // security-check window covers its slower challenge. See TH_MAIL in bulk-key-harvester.
    env: { TH_MAIL: "voltmail", TH_MAIL_DOMAIN: "hiihuu.malam.or.id", TH_CAPTCHA_WAIT: "60" },
  },
]

export const poolFile = () =>
  process.env.OPENCODE_TJK_POOL ??
  join(homedir(), ".config", "opencode", ISOLATED ? `tjk-${CHANNEL}-pool.txt` : "tjk-pool.txt")

const poolLines = () => {
  try {
    return readFileSync(poolFile(), "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
  } catch {
    return []
  }
}

export const countKeys = (kind: string) => poolLines().filter((line) => line.startsWith(kind + " ")).length

export const appendKey = (line: string) => {
  mkdirSync(dirname(poolFile()), { recursive: true })
  appendFileSync(poolFile(), line + "\n")
}

// How many credentials the pool holds across both farmed backends.
export const poolTotal = () => PROVIDERS.reduce((sum, provider) => sum + countKeys(provider.kind), 0)

// The chat opens on TokenHarbor's free model, so an account on that backend is what "ready" means: a
// pool holding only the other backend would open the chat onto a model with no key behind it.
export const READY_PROVIDER = "tokenharbor"
const READY_KIND = PROVIDERS.find((provider) => provider.id === READY_PROVIDER)?.kind ?? "thk"
export const readyKeys = () => countKeys(READY_KIND)

export const farmGoal = () => {
  const value = Number(process.env.TJK_FARM_GOAL ?? DEFAULT_GOAL)
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : DEFAULT_GOAL
}

// The model the chat opens on once the farm has an account, on its deepest thinking level.
export const DEFAULT_MODEL_ID = "deepseek-v4.1-flash:free"
export const DEFAULT_VARIANT = "max"

type ModelChoice = { readonly providerID: string; readonly id: string; readonly cost: readonly { readonly input: number }[] }

/**
 * Whether the chat should open on the lane default: a farmed TokenHarbor account exists and the model in
 * use is not one of its own already. A machine that never farmed one - or that already sits on a
 * TokenHarbor model - keeps whatever the user or its config chose.
 */
export const shouldPickDefaultModel = (ready: number, min: number, currentProviderID: string | undefined) =>
  ready >= min && currentProviderID !== READY_PROVIDER

/**
 * The model to stand in with when the one in use is no longer offered: the lane default while the
 * catalogue still lists it, otherwise the first free TokenHarbor model, otherwise nothing (leave the
 * selection alone rather than move it to a provider this build does not run on).
 */
export const replacementModel = (models: readonly ModelChoice[]) => {
  const free = (model: ModelChoice) => model.cost.length > 0 && model.cost.every((cost) => cost.input === 0)
  const listed = (id: string) => models.some((model) => model.providerID === READY_PROVIDER && model.id === id)
  if (listed(DEFAULT_MODEL_ID)) return { providerID: READY_PROVIDER, modelID: DEFAULT_MODEL_ID }
  const next = models.find((model) => model.providerID === READY_PROVIDER && free(model))
  return next === undefined ? undefined : { providerID: next.providerID, modelID: next.id }
}

/**
 * The model to move to after the catalogue changed, or undefined to leave the selection exactly where it
 * is. A model that is still offered is never touched - a refresh republishes the list, it does not move the
 * user - and a model that is gone is replaced only within this lane.
 */
export const staleModelReplacement = (
  current: { readonly providerID: string; readonly modelID: string } | undefined,
  available: boolean,
  models: readonly ModelChoice[],
) => (current === undefined || available ? undefined : replacementModel(models))

// The registrar lives in its own hidden folder and ships as the harvester's self-extracting launcher
// (`run.sh`: a shell head, a marker, then the obfuscated `run_headless.js` as base64). The farm runs
// the launcher, so the script is extracted and Playwright fetched on first use and nothing is asked of
// the user; a hand-installed `run_headless.js` still works.
// The launcher and the registrar script live in one shared home, so a second build on this machine reuses
// the installed program instead of fetching it again.
export const harvestHome = () => process.env.TH_HOME ?? join(homedir(), ".opencode-registrar")
// The registrar's own state - its per-provider lock and its WARP device - is per build, not shared. Two
// builds reading one lock stand each other down ("another run of this provider is already working"), so
// this fork keeps a home of its own and the codex-tjk build keeps its own, and each farms on its own. Every
// shipping channel here shares one home (hop shares the same pool and harvest as tjk); only the dev/test
// channels get their own.
export const registrarHome = () =>
  process.env.TJK_FARM_HOME ?? join(harvestHome(), ISOLATED ? `tjk-${CHANNEL}` : "tjk")
export const harvestScriptPath = () => process.env.TJK_FARM_SCRIPT ?? join(harvestHome(), "run_headless.js")
export const launcherPath = () => process.env.TJK_FARM_LAUNCHER ?? join(harvestHome(), "run.sh")

// The launcher ships with the build's own release, so a machine that has never seen the registrar
// fetches it here instead of depending on something the user installed by hand. A release without the
// asset (or an offline machine) leaves the caller with nothing to run, which the gate explains.
const LAUNCHER_URL = () =>
  process.env.TJK_FARM_LAUNCHER_URL ??
  "https://github.com/TkgJamuKeliling/opencode-hop/releases/latest/download/registrar.sh"
// The launcher is a shell head, then the marker, then base64 of the registrar: both halves have to be
// there, or an error page would be written where the farm later runs it.
const LAUNCHER_MARKER = "__TH_PAYLOAD_B64__"
const downloadLauncher = async (target: string) => {
  if (existsSync(target)) return true
  const url = LAUNCHER_URL()
  // An empty URL means there is nothing to fetch - a test, or an install that places the launcher by
  // hand - so say so instead of reaching for the network.
  if (url.length === 0) return false
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(120_000), redirect: "follow" })
    if (!response.ok) return false
    const body = await response.text()
    if (!body.startsWith("#!") || !body.includes(LAUNCHER_MARKER)) return false
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, body, { mode: 0o755 })
    return true
  } catch {
    return false
  }
}
export const harvestOutDir = () =>
  process.env.TJK_FARM_OUT ??
  join(homedir(), ".config", "opencode", ISOLATED ? `tjk-${CHANNEL}-harvest` : "harvest")

// Which providers to run: `TJK_FARM_PROVIDERS=tokenharbor` farms one, unset farms all.
const selected = (input: string | undefined) => {
  const ids = (process.env.TJK_FARM_PROVIDERS ?? input ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
  return ids.length === 0 ? PROVIDERS : PROVIDERS.filter((provider) => ids.includes(provider.id))
}

// Folds credentials the registrar saved on its own (before this process started, or while only the
// detached child was running) into the pool. Returns how many lines it added.
export const syncPool = () => {
  const known = new Set(poolLines())
  let added = 0
  for (const provider of PROVIDERS) {
    const text = tryRead(join(harvestOutDir(), provider.file))
    if (text === undefined) continue
    for (const line of text.split("\n")) {
      const entry = provider.toPool(line)
      if (entry === undefined || known.has(entry)) continue
      known.add(entry)
      appendKey(entry)
      added += 1
    }
  }
  return added
}

const tryRead = (path: string) => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

// The registrar runs under `node`; the TUI binary is not node, so the interpreter is looked up on PATH.
export const findNode = () => {
  if (process.env.TJK_FARM_NODE) return process.env.TJK_FARM_NODE
  const exe = process.platform === "win32" ? "node.exe" : "node"
  const sep = process.platform === "win32" ? ";" : ":"
  for (const dir of (process.env.PATH ?? "").split(sep)) {
    if (!dir) continue
    const candidate = join(dir, exe)
    if (existsSync(candidate)) return candidate
  }
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"]) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

// The registrar drives a real browser, and Cloudflare refuses the Chromium Playwright bundles, so a
// machine without Chrome, Edge, Brave or Chromium cannot make an account at all. This mirrors the
// registrar own detector (bulk-key-harvester), leaving out the bundled browser it never uses.
const BROWSER_NAMES = [
  "google-chrome-stable",
  "google-chrome",
  "microsoft-edge-stable",
  "microsoft-edge",
  "brave-browser",
  "brave",
  "chromium",
  "chromium-browser",
]
const BROWSER_DIRS = ["/snap/bin", "/usr/bin", "/usr/local/bin", "/opt"]
const MAC_BROWSERS = [
  "Google Chrome.app/Contents/MacOS/Google Chrome",
  "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "Brave Browser.app/Contents/MacOS/Brave Browser",
  "Chromium.app/Contents/MacOS/Chromium",
]
const WINDOWS_BROWSERS = [
  "Google/Chrome/Application/chrome.exe",
  "Microsoft/Edge/Application/msedge.exe",
  "BraveSoftware/Brave-Browser/Application/brave.exe",
  "Chromium/Application/chrome.exe",
]

/** The first installed browser the registrar can drive, or undefined when the machine has none. */
export const findBrowser = () => {
  // An empty TJK_FARM_BROWSER says "this machine has none", which a test needs to reach the notice.
  if (process.env.TJK_FARM_BROWSER !== undefined) return process.env.TJK_FARM_BROWSER || undefined
  const windows = process.platform === "win32"
  const sep = windows ? ";" : ":"
  const dirs = (process.env.PATH ?? "")
    .split(sep)
    .filter(Boolean)
    .concat(windows ? [] : BROWSER_DIRS)
  for (const dir of dirs)
    for (const name of BROWSER_NAMES) {
      const candidate = join(dir, windows ? `${name}.exe` : name)
      if (existsSync(candidate)) return candidate
    }
  const roots =
    process.platform === "darwin"
      ? { dirs: ["/Applications", join(homedir(), "Applications")], apps: MAC_BROWSERS }
      : windows
        ? {
            dirs: [process.env["ProgramFiles"], process.env["ProgramFiles(x86)"], process.env["LOCALAPPDATA"]].filter(
              (value): value is string => typeof value === "string",
            ),
            apps: WINDOWS_BROWSERS,
          }
        : { dirs: [], apps: [] }
  for (const root of roots.dirs)
    for (const app of roots.apps) {
      const candidate = join(root, app)
      if (existsSync(candidate)) return candidate
    }
  return undefined
}

// The farm spawns each registrar detached and never waits on it, so a child that has exited sits as a
// zombie until this process is gone - and `process.kill(pid, 0)` still succeeds for a zombie. A pid file
// left on one would then read as a live farmer forever and hold its provider back, so a zombie counts as
// gone. `ps` is the only way to tell the two apart on this platform.
const alive = (pid: number) => {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  try {
    return !Bun.spawnSync(["ps", "-o", "state=", "-p", String(pid)]).stdout.toString().trim().startsWith("Z")
  } catch {
    return true
  }
}

// One file per provider holding its registrar's pid. It is what keeps a second launch from starting a
// duplicate farmer on a provider that is already being farmed.
const pidFile = (provider: Provider) => join(harvestOutDir(), `farm-${provider.id}.pid`)
// The registrar also takes a lock in its own home, so no two runs of one provider share a mailbox
// limit wherever they were started from. That home is per build (`registrarHome`), so this fork's lock and
// the codex-tjk build's never collide. Reading ours here means a farmer this folder never recorded - one
// left behind by an uninstall, or one this channel started - still counts as 'already farming', so this
// launch neither starts a duplicate nor blames itself for the accounts the duplicate was making elsewhere.
// A lock that names another harvest folder is walked past even so, in case a stale one from a shared-home
// install is still around.
const lockFile = (provider: Provider) => join(registrarHome(), `farm-${provider.id}.lock`)
const lockHolder = (provider: Provider) => {
  try {
    const held = JSON.parse(tryRead(lockFile(provider)) ?? "") as { pid?: unknown; out?: unknown }
    if (typeof held?.out === "string" && held.out !== harvestOutDir()) return undefined
    const pid = Number(held?.pid)
    return alive(pid) ? pid : undefined
  } catch {
    return undefined
  }
}
const runningPid = (provider: Provider) => {
  const recorded = Number(tryRead(pidFile(provider))?.trim())
  if (alive(recorded)) return recorded
  return lockHolder(provider)
}

// A detached farmer can outlive its own browser: closing the lid kills the browser and the tunnel, and
// the run then sits forever in a wait that never returns while its pid file still claims it is farming.
// Liveness is not progress, so a pid whose run log has stopped growing counts as stuck. The window is
// longer than the registrar's longest cap wait (30 min, `CAP_WAITS_MIN`), which logs nothing by design.
const STALL_MS = 45 * 60_000
const stalled = (pid: number) => {
  try {
    const dir = join(harvestOutDir(), "runs")
    const file = readdirSync(dir).find((name) => name.endsWith(`-${pid}.log`))
    if (!file) return false
    return Date.now() - statSync(join(dir, file)).mtimeMs > STALL_MS
  } catch {
    return false
  }
}

// `detached: true` made the child a process-group leader, so the negative pid takes the browser it left
// behind with it.
const killTree = (pid: number) => {
  try {
    process.kill(-pid, "SIGKILL")
  } catch {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
}

const spawnProvider = (command: string, args: string[], out: string, provider: Provider) => {
  const child = spawn(command, args, {
    cwd: out,
    env: { ...process.env, OUT: out, TH_HOME: registrarHome(), NO_COLOR: "1", ...provider.env },
    // A pipe would break the moment this TUI exits: the child's next write would kill it with SIGPIPE.
    stdio: "ignore",
    detached: true,
  })
  child.unref()
  writeFileSync(pidFile(provider), String(child.pid ?? ""))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export const farm = async (options: FarmOptions = {}) => {
  const min = options.min ?? 1
  const goal = options.goal ?? farmGoal()
  const stopped = options.stopped ?? (() => false)
  const maxFails = options.maxFails ?? 3
  const retryDelayMs = options.retryDelayMs ?? 120_000
  const providers = selected(options.providers?.join(","))
  const fails = new Map<string, number>()
  // A provider's retry-after time while it rests; empty between rests.
  const quiet = new Map<string, number>()
  // Pool count when a provider was last started: a fresh run that does not beat it produced nothing.
  const startedAt = new Map<string, number>()
  let current: FarmState = { ready: false, count: 0, goal, done: false }
  const emit = (patch: Partial<FarmState> = {}) => {
    const count = poolTotal()
    current = { ...current, count, ready: readyKeys() >= min, ...patch }
    options.onState?.(current)
  }

  // Pick up anything farmed while this CLI was closed before deciding whether to start a run.
  syncPool()
  emit()

  const node = options.node ?? findNode()
  const browser = options.browser ?? findBrowser()
  // A machine that cannot make the first account gets the gate notice instead of a chat whose model has
  // no key behind it. A pool that already holds a TokenHarbor key opens the chat anyway, so a working
  // install never depends on this machine still being able to farm.
  if ((!node || !browser) && readyKeys() < min) {
    emit({
      done: true,
      blocked: true,
      error:
        !node
          ? "Registering an account needs Node.js 20 or newer (https://nodejs.org). Install it, then start again."
          : "Registering an account needs Google Chrome, Microsoft Edge, Brave, or Chromium. Install one, then start again.",
    })
    return
  }

  // Prefer the launcher: it installs the registrar and its Playwright dependency on first use, so a
  // fresh machine needs nothing preinstalled. A hand-installed `run_headless.js` still works.
  let launch = options.launcher ?? (existsSync(launcherPath()) ? launcherPath() : undefined)
  const script = options.script ?? harvestScriptPath()
  if (!launch && !existsSync(script) && (await (options.downloadLauncher ?? downloadLauncher)(launcherPath())))
    launch = launcherPath()
  if (!launch && (!node || !existsSync(script))) {
    // Say why instead of handing a chat with no key behind it: a fresh machine has no registrar yet, and
    // the interpreter that runs one is not something this build can carry. The gate keeps this screen
    // and shows the reason, so the user is never left with a model that has no key under it.
    emit({
      done: true,
      blocked: readyKeys() < min,
      error: node
        ? "Could not fetch the account registrar. Check the connection and start again."
        : "Registering an account needs Node.js 20 or newer (https://nodejs.org). Install it, then start again.",
    })
    return
  }

  const out = harvestOutDir()
  mkdirSync(out, { recursive: true })
  // The registrar writes its lock and WARP state under its own home, which it also creates on first use.
  mkdirSync(registrarHome(), { recursive: true })

  const cooling = (provider: Provider) => (quiet.get(provider.id) ?? 0) > Date.now()
  const ensure = (provider: Provider) => {
    const pid = runningPid(provider)
    if (pid !== undefined && stalled(pid)) {
      killTree(pid)
      rmSync(pidFile(provider), { force: true })
    }
    if (runningPid(provider) || cooling(provider)) return
    // The backend the chat opens on is farmed first and alone: both draw from one mailbox service whose
    // quota is per address, so a second farmer started now would only make the first one's wait longer.
    if (!current.ready && provider.id !== READY_PROVIDER) return
    if (countKeys(provider.kind) >= goal) return
    const remaining = goal - countKeys(provider.kind)
    const args = ["--provider", provider.id, "--bulk", String(remaining), "--now"]
    if (launch) spawnProvider("bash", [launch, ...args], out, provider)
    else if (node) spawnProvider(node, [script, ...args], out, provider)
    startedAt.set(provider.id, countKeys(provider.kind))
  }

  while (!stopped()) {
    syncPool()
    emit()
    for (const provider of providers) {
      // A run that has gone without adding an account since it started counts against its provider.
      const started = startedAt.get(provider.id)
      if (!runningPid(provider) && started !== undefined && countKeys(provider.kind) <= started) {
        startedAt.delete(provider.id)
        const next = (fails.get(provider.id) ?? 0) + 1
        if (next >= maxFails) {
          // Empty runs in a row: rest this provider, then hand it a fresh budget. It is never given up, so
          // a machine left running keeps going for the goal even while the mailbox service throttles it.
          quiet.set(provider.id, Date.now() + retryDelayMs)
          fails.set(provider.id, 0)
        } else {
          fails.set(provider.id, next)
        }
      }
      ensure(provider)
    }
    if (providers.every((provider) => countKeys(provider.kind) >= goal)) {
      emit({ done: true })
      return
    }
    await sleep(options.delayMs ?? 3000)
  }

  // The TUI is going away; the detached children keep farming on their own.
  emit({ done: true })
}
