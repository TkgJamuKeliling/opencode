import { Effect, Schedule, Scope } from "effect"
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { poolFile } from "./tjk-model-refresh.js"

declare const OPENCODE_CHANNEL: string

const CHANNEL = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "tjk"
const ISOLATED = CHANNEL === "local" || CHANNEL === "dev"

// TJK: the registrar's own dump of the accounts it created, per channel. It carries the same tokens as
// the pool in the form `email|cfut_...|accountId`, so a dead account has to leave both files or the
// next `syncPool` folds it straight back in.
export const harvestFile = () =>
  join(
    process.env.TJK_FARM_OUT ??
      join(homedir(), ".config", "opencode", ISOLATED ? `tjk-${CHANNEL}-harvest` : "harvest"),
    "API-Keys-CloudFlare.txt",
  )

// The `cf` credentials in the pool (`cf <accountId> <token>`) and in the registrar's dump
// (`email|<token>|<accountId>`), as (accountId, token) pairs. Tokens are unique per account, so the
// caller keys its dead set on the token and one filter covers both files.
export const cloudflareCredentials = (text: string) =>
  text
    .split("\n")
    .flatMap((line) => {
      const parts = line.trim().split(/\s+/)
      if (parts[0] === "cf" && parts[1] !== undefined && parts[2] !== undefined)
        return [{ accountId: parts[1], token: parts[2] }]
      const dumped = /\|(cfut_[A-Za-z0-9_-]+)\|([A-Za-z0-9_-]+)\s*$/.exec(line.trim())
      return dumped === null ? [] : [{ accountId: dumped[2], token: dumped[1] }]
    })

// The same two files with every line whose token is known dead removed. Blank lines and every other
// credential pass through unchanged.
export const withoutDeadTokens = (text: string, dead: ReadonlySet<string>) =>
  text
    .split("\n")
    .filter((line) => {
      const parts = line.trim().split(/\s+/)
      if (parts[0] === "cf" && parts[2] !== undefined) return !dead.has(parts[2])
      const dumped = /\|(cfut_[A-Za-z0-9_-]+)\|/.exec(line)
      return dumped === null || !dead.has(dumped[1])
    })
    .join("\n")

const VERIFY_MODEL = "@cf/qwen/qwen3.8-27b"
const VERIFY_TIMEOUT_MS = 20_000

// Whether Workers AI still answers for this account. Cloudflare deactivates a farmed account within
// hours while its token still verifies as `active`, so the only honest test is a real call: an auth
// refusal is the account being gone (see the 9109 "User was deactivated" on the account API). Anything
// else - a quota 429, a 5xx, a slow answer, an offline machine - is not a reason to throw a credential
// away.
export const answers = async (accountId: string, token: string) => {
  try {
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1/chat/completions`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ model: VERIFY_MODEL, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
        signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
      },
    )
    return response.status !== 401 && response.status !== 403
  } catch {
    return true
  }
}

const tryRead = (path: string) => {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

const writeAtomic = (path: string, text: string) => {
  try {
    const temporary = `${path}.tjk-health`
    writeFileSync(temporary, text)
    renameSync(temporary, path)
  } catch {}
}

// Verifies every pooled and dumped Cloudflare credential and drops the deactivated ones from both
// files. Returns whether anything changed, so the caller reloads the model list (the provider hides -
// or stops hiding - its models from the pool it reads).
export const sweepCloudflare = async () => {
  const dead = new Set<string>()
  const seen = new Set<string>()
  for (const path of [poolFile(), harvestFile()]) {
    const text = tryRead(path)
    if (text === undefined) continue
    for (const { accountId, token } of cloudflareCredentials(text)) {
      if (seen.has(token)) continue
      seen.add(token)
      if (!(await answers(accountId, token))) dead.add(token)
    }
  }
  if (dead.size === 0) return false
  // Re-read right before writing: the farm appends while this runs, and a fresh read loses less than the
  // snapshot the checks were made from.
  for (const path of [poolFile(), harvestFile()]) {
    const fresh = tryRead(path)
    if (fresh !== undefined) writeAtomic(path, withoutDeadTokens(fresh, dead))
  }
  return true
}

const DEFAULT_HEALTH_MS = 180_000
const MIN_HEALTH_MS = 10_000

const healthInterval = () => {
  const value = Number(process.env.OPENCODE_TJK_CF_HEALTH_MS ?? DEFAULT_HEALTH_MS)
  return Number.isFinite(value) && value >= MIN_HEALTH_MS ? Math.floor(value) : DEFAULT_HEALTH_MS
}

// Runs the sweep once at startup and then on an interval, reloading the provider whenever it prunes, so
// a pool of deactivated accounts stops offering Cloudflare models instead of answering every request
// with "Authentication error". Opt out with OPENCODE_TJK_CF_HEALTH=0.
export const startCfHealth = <R>(input: {
  readonly reload: Effect.Effect<void, never, R>
}): Effect.Effect<void, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    if (process.env.NODE_ENV === "test" || process.env.OPENCODE_TJK_CF_HEALTH === "0") return
    yield* Effect.promise(sweepCloudflare).pipe(
      Effect.flatMap((changed) => (changed ? input.reload : Effect.void)),
      Effect.repeat(Schedule.spaced(healthInterval())),
      Effect.forkScoped,
    )
  })
