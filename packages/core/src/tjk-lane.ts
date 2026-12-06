export * as TJKLane from "./tjk-lane.js"

import {
  setFetchAuthFallback,
  setFetchAuthInject,
  setFetchBodyRewrite,
  setFetchProxyFallback,
  setFetchRefusalTest,
} from "@opencode/util/effect/app-node-platform"
import { readFileSync, statSync } from "node:fs"
import { TJKWarp } from "./tjk-warp.js"

declare const OPENCODE_CHANNEL: string

// TJK: the dev/test channels (`local`, `dev`) get their own credential pool so they never spend or
// truncate a real install's keys. Every shipping channel (`tjk`, `hop`, ...) shares the one
// `tjk-pool.txt`, so a second binary built from this fork uses the same farmed accounts.
const CHANNEL = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "tjk"
const ISOLATED = CHANNEL === "local" || CHANNEL === "dev"

// TJK: the free tier's refusal has two independent causes, and the CLI can only fix both together,
// see TJK_MANIFEST.md#TJK-28.
//
//   $ # one fresh exit, one instant, same body:
//   $ #   no key            -> 200 200
//   $ #   Bearer public     -> 200 200
//   $ #   connect workspace -> 429 429
//
// So the connected workspace token has a bucket of its own that is already spent, while the anonymous
// key is fine on a fresh IP; and the source IP has a bucket of its own that this machine's is spent
// on. The egress pool below moves the IP, and the anonymous key replaces the workspace token.
const PUBLIC = "Bearer public"
const INFERENCE = /^https:\/\/opencode\.ai\/inference\//

// One entry per line (`http://host:port`), blank lines and `#` comments skipped. The path moves with
// OPENCODE_TJK_PROXIES and the file is re-read when its mtime changes, so a farm can append while the
// CLI runs. The path is resolved per read, not at import: a test that points the variable at its own
// file still gets it when another module loaded the lane first.
const proxyPath = () => process.env.OPENCODE_TJK_PROXIES ?? `${process.env.HOME ?? ""}/.config/opencode/tjk-proxies.txt`

let pool: string[] = []
let stamp = -1
const proxies = () => {
  try {
    const mtime = statSync(proxyPath()).mtimeMs
    if (mtime !== stamp) {
      stamp = mtime
      pool = readFileSync(proxyPath(), "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
    }
  } catch {
    pool = []
  }
  return pool
}

// The workspace key, remembered from any request that carried one, so the way back to it is offered
// when the anonymous lane is the one that runs out.
let account: string | undefined
// Advanced once per refusal, so the walk reaches for a fresh head of the pool instead of re-spending
// the same exit across the retries of one turn.
let cursor = 0
// Said once per process, not once per request.
let emptyPoolWarned = false

// TJK: the same free models 9router reaches, without 9router in the middle. Each upstream gives every
// credential its own small budget (TokenHarbor measured: about two requests per key, then a ~34 s
// cooldown before that key answers again), so the lever is a pool of credentials, not one key. A
// refusal moves to the next credential instead of waiting out the cooldown; with the farmed pools
// (hundreds of accounts) a turn keeps flowing where a single key would stall after two calls.
//
//   thk <key>                 TokenHarbor         (`thk_live_...`)
//   bl  <key>                 BazaarLink          (`sk-bl-...`)
//   cf  <accountId> <token>   Cloudflare Workers  (`cfut_...`)
const poolPath = () =>
  process.env.OPENCODE_TJK_POOL ??
  `${process.env.HOME ?? ""}/.config/opencode/${ISOLATED ? `tjk-${CHANNEL}-pool` : "tjk-pool"}.txt`
type Credentials = {
  tokenharbor: string[]
  bazaarlink: string[]
  cloudflare: Array<{ accountId: string; token: string }>
}
let credentials: Credentials = { tokenharbor: [], bazaarlink: [], cloudflare: [] }
let poolStamp = -1
const pooled = () => {
  try {
    const mtime = statSync(poolPath()).mtimeMs
    if (mtime !== poolStamp) {
      poolStamp = mtime
      const next: Credentials = { tokenharbor: [], bazaarlink: [], cloudflare: [] }
      for (const line of readFileSync(poolPath(), "utf8").split("\n")) {
        const parts = line.trim().split(/\s+/)
        if (parts[0] === "thk" && parts[1]) next.tokenharbor.push(parts[1])
        else if (parts[0] === "bl" && parts[1]) next.bazaarlink.push(parts[1])
        else if (parts[0] === "cf" && parts[1] && parts[2]) next.cloudflare.push({ accountId: parts[1], token: parts[2] })
      }
      credentials = next
    }
  } catch {
    credentials = { tokenharbor: [], bazaarlink: [], cloudflare: [] }
  }
  return credentials
}

const TOKENHARBOR = /^https:\/\/tokenharbor\.ai\//
const BAZAARLINK = /^https:\/\/bazaarlink\.ai\//
// Cloudflare's account id sits in the path, so a credential can only be spent by moving the URL too.
const CLOUDFLARE = /^(https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/)([^/]+)(\/ai\/)/
// One walk per lane: spending a TokenHarbor key must not move the Cloudflare one (and the other
// way round), or a busy lane would starve the other's rotation of its next credential.
const cursors = { thk: 0, bl: 0, cf: 0 }
type Lane = keyof typeof cursors
const rotated = <T>(lane: Lane, list: T[]): T[] => {
  if (list.length === 0) return list
  const start = cursors[lane]++ % list.length
  return [...list.slice(start), ...list.slice(0, start)]
}

// TJK: rotate TokenHarbor accounts round-robin, one per request, the way 9router does. Each key has a
// small budget (measured: about two requests) and then names a cooldown, and a key that just refused
// goes quiet for its own cooldown so the walk never re-spends it. A pool of hundreds outlasts that
// cooldown several times over, so the lane keeps a fresh account in hand instead of leaning on one.
// This is the lever TokenHarbor's own refusal answers to: it keys the wall to the account, not the
// address ("many free accounts are sharing this network address"), so rotating the key clears it and a
// tunnel hop would only spend minutes to arrive somewhere no better - see the shared-address note below.
const THK_COOLDOWN_MS = 45_000
const thkCooldown = new Map<string, number>()
let thkCursor = 0
const thkHead = () => {
  const keys = pooled().tokenharbor
  const length = keys.length
  if (length === 0) return undefined
  const now = Date.now()
  for (let step = 0; step < length; step++) {
    const key = keys[(thkCursor + step) % length]
    if ((thkCooldown.get(key) ?? 0) <= now) {
      thkCursor = (thkCursor + step + 1) % length
      return key
    }
  }
  // Every key is still cooling: spend the next one anyway rather than leave the request keyless.
  const key = keys[thkCursor % length]
  thkCursor = (thkCursor + 1) % length
  return key
}

// TJK: the credential the first attempt leaves with. A pool-backed provider has no connection, so its
// model settings carry whatever key the plugin read at load (or its `pool` placeholder) - one static
// header for every call, which re-spends one key until it throttles and never truly rotates. Naming the
// next pooled key here rotates one account per request, and the refusal walk below skips the ones
// already cooling. Cloudflare keeps the account id in the path, so its entry names the URL with the
// key: an account can only be spent by moving the URL too.
setFetchAuthInject((url) => {
  if (TOKENHARBOR.test(url)) {
    const key = thkHead()
    return key === undefined ? undefined : `Bearer ${key}`
  }
  if (BAZAARLINK.test(url)) {
    const keys = pooled().bazaarlink
    return keys.length === 0 ? undefined : `Bearer ${rotated("bl", keys)[0]}`
  }
  if (CLOUDFLARE.test(url)) {
    const keys = pooled().cloudflare
    if (keys.length === 0) return undefined
    const { accountId, token } = rotated("cf", keys)[0]
    return { authorization: `Bearer ${token}`, url: url.replace(CLOUDFLARE, `$1${accountId}$3`) }
  }
  return undefined
})

// Cloudflare's endpoint validates each message itself: an assistant tool-call message must carry a
// string `content`, but the OpenAI-compatible client sends `null` (measured: null -> 400, "" -> 200).
// Text parts of a multipart message are joined for the same reason.
setFetchBodyRewrite((url, body) => {
  if (!CLOUDFLARE.test(url)) return undefined
  let json: { messages?: Array<{ content?: unknown }> }
  try {
    json = JSON.parse(body)
  } catch {
    return undefined
  }
  if (!Array.isArray(json.messages)) return undefined
  let changed = false
  for (const message of json.messages) {
    if (message.content === null) {
      message.content = ""
      changed = true
    } else if (Array.isArray(message.content)) {
      message.content = message.content
        .map((part) =>
          typeof part === "string" ? part : typeof (part as { text?: unknown })?.text === "string" ? (part as { text: string }).text : "",
        )
        .join("")
      changed = true
    }
  }
  return changed ? JSON.stringify(json) : undefined
})

setFetchProxyFallback(async (url) => {
  const aggregator = TOKENHARBOR.test(url) || BAZAARLINK.test(url)
  if (!INFERENCE.test(url) && !aggregator) return undefined
  // An aggregator answers only a completion, and a public exit hands back pages, so the one egress
  // worth offering is the tunnel. The lane's refusal test only asks for the tunnel when the refusal
  // was the network's, and this is where the hop is waited for: the retry that follows leaves on the
  // new network inside the same call, so a walled network never surfaces to the user.
  if (aggregator) {
    await TJKWarp.rotate(AbortSignal.timeout(HOP_AWAIT_MS)).catch(() => undefined)
    const tunnel = TJKWarp.proxy()
    return tunnel === undefined ? [] : [tunnel]
  }
  // The Console's free tier is not hopped to a fresh network. Measured on this machine, fresh WARP
  // exits were refused while its own egress answered 200 on the identical body, so a hop only spends
  // the minutes it takes to dial on a refusal the retry window clears anyway (see
  // model-retry's FREE_LIMIT_RETRIES). The key swap above is the lever here; this path only offers an
  // egress pool an operator appended to OPENCODE_TJK_PROXIES, and opencode.ai is no longer a tunnel
  // host in tjk-warp, so a retry leaves on the computer's own connection by default.
  const list = proxies()
  const start = list.length > 0 ? cursor++ % list.length : 0
  return [...list.slice(start), ...list.slice(0, start)]
})

// Long enough for a hop that has to restart the tunnel, short enough that one dead exit does not hold
// a whole turn: the retry layer still has its own attempt if this one times out.
const HOP_AWAIT_MS = 20_000

// TokenHarbor and BazaarLink count the source network as well as the key. A key that has spent its
// two requests names about half a minute; a network the free lane has walled names minutes or hours.
// Only the second is worth another address - the key pool already covers the first - and moving on a
// short window would spend a tunnel hop for a cooldown that was about to end anyway.
const NETWORK_WINDOW = /(?:\d+\s*(?:m(?:in(?:ute)?s?)?|h(?:our)?s?))(?:\s*\d+\s*s)?/i
// The shared-address refusal ("many free accounts are sharing this network address") is the key's own,
// not the network's: measured 2026-12-05, another pooled key answers 200 from the same address at the
// same instant, and a fresh egress does not clear it. Rotating the key is what clears it, so the key
// pool handles it and it never spends a tunnel hop that would land somewhere no better.
export const networkRefusal = (body: string) =>
  /rate_limit_exceeded/i.test(body) && /(?:next request|try again)\s+in/i.test(body) && NETWORK_WINDOW.test(body)

setFetchRefusalTest((url, body) => {
  if (!TOKENHARBOR.test(url) && !BAZAARLINK.test(url)) return false
  return networkRefusal(body)
})

// The first hop of a session pays for a device registration and the helper binary; warming both now
// moves that cost off the request that runs into the limit. Nothing is routed until a hop chooses a
// network, so the computer's own connection still serves the requests while it has budget.
if (process.env.NODE_ENV !== "test" && process.env.OPENCODE_WARP_PREPARE !== "0" && pooled().tokenharbor.length > 0)
  void TJKWarp.prepare(AbortSignal.timeout(60_000)).catch(() => undefined)

setFetchAuthFallback((url, authorization) => {
  const poolNow = pooled()
  if (TOKENHARBOR.test(url)) {
    // A pool that was emptied (a truncated file, or a fresh machine) makes every request leave with
    // the provider's own placeholder key, and the 401 that comes back reads like the farm produced
    // dead credentials. It is not: the pool just needs folding back in, so say so once.
    if (poolNow.tokenharbor.length === 0 && !emptyPoolWarned) {
      emptyPoolWarned = true
      console.error("tjk-lane: the TokenHarbor pool is empty; run `bun run tjk/sync-pool.ts` to fold the farm's keys back in")
    }
    // The key this request left with is refused: its short budget is spent, so it goes quiet for its own
    // cooldown and the alternates lead with the keys that are ready, the cooling ones trailing.
    const refusedKey =
      authorization !== undefined && authorization.startsWith("Bearer ") ? authorization.slice("Bearer ".length) : undefined
    if (refusedKey !== undefined && refusedKey.length > 0) thkCooldown.set(refusedKey, Date.now() + THK_COOLDOWN_MS)
    const now = Date.now()
    const thkKeys = poolNow.tokenharbor
    const start = thkKeys.length === 0 ? 0 : thkCursor % thkKeys.length
    const ordered = thkKeys.length === 0 ? [] : [...thkKeys.slice(start), ...thkKeys.slice(0, start)]
    return [
      ...ordered.filter((key) => (thkCooldown.get(key) ?? 0) <= now),
      ...ordered.filter((key) => (thkCooldown.get(key) ?? 0) > now),
    ].map((key) => `Bearer ${key}`)
  }
  if (BAZAARLINK.test(url)) return rotated("bl", poolNow.bazaarlink).map((key) => `Bearer ${key}`)
  if (CLOUDFLARE.test(url)) {
    const keys = rotated("cf", poolNow.cloudflare)
    if (keys.length === 0) return undefined
    return keys.map(({ accountId, token }) => ({
      authorization: `Bearer ${token}`,
      url: url.replace(CLOUDFLARE, `$1${accountId}$3`),
    }))
  }
  if (!INFERENCE.test(url)) return undefined
  if (authorization !== undefined && authorization !== PUBLIC) account = authorization
  // Always the other fixed lane, the anonymous key first when the caller is the workspace one: it is
  // the half measured to answer once the egress is fresh.
  return authorization === PUBLIC ? account : PUBLIC
})
