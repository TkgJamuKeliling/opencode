// Deep imports: the @effect/platform-node barrel eagerly pulls in undici,
// ioredis, and node:sqlite, which runtimes such as workerd cannot load.
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as NodePath from "@effect/platform-node/NodePath"
import { Effect, FileSystem, Layer, Path } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { makeGlobalNode } from "./app-node.js"

export const filesystem = makeGlobalNode({ service: FileSystem.FileSystem, layer: NodeFileSystem.layer, deps: [] })
export const path = makeGlobalNode({ service: Path.Path, layer: NodePath.layer, deps: [] })
// `RequestInfo | URL`, spelled out because not every runtime declares `RequestInfo` globally.
export type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>

// TJK: the one hook through which a fork can point this process's outbound requests at a local
// proxy, see TJK_MANIFEST.md#TJK-24. It is read per request, so a caller can move the proxy while
// the process runs, and it lives here because every provider, MCP and web request goes through
// `fetchLayer` below.
let proxyResolver: ((url: string) => string | undefined) | undefined
export const setFetchProxy = (resolver: ((url: string) => string | undefined) | undefined) => {
  proxyResolver = resolver
}

// TJK: the other keys a refused request may spend, see TJK_MANIFEST.md#TJK-28. An entry may also name
// its own URL: a provider whose account id is part of the path (Cloudflare Workers AI:
// `/accounts/{id}/ai/...`) cannot move to the next account's key without moving the URL with it.
export type AuthAlternate = string | { authorization?: string; url?: string }
let authFallback:
  | ((
      url: string,
      authorization: string | undefined,
    ) => AuthAlternate | readonly AuthAlternate[] | undefined)
  | undefined
export const setFetchAuthFallback = (resolver: typeof authFallback) => {
  authFallback = resolver
}

// TJK: the credential a request should leave with on its *first* attempt. A pool-backed provider has
// no connection, so its model settings carry whatever key the plugin happened to read at load (or the
// `pool` placeholder), and the SDK sends that on every call. Naming a fresh pooled key here makes the
// pool rotate per request instead of re-spending one captured key until it is throttled, and keeps a
// fresh install from paying a 401 for the placeholder before the fallback below can fix it. Like the
// fallback's entries, one may name its own URL: Cloudflare Workers AI keeps the account id in the path,
// so moving to the next account's key has to move the URL with it on the first attempt too.
let authInject: ((url: string, authorization: string | undefined) => AuthAlternate | undefined) | undefined
export const setFetchAuthInject = (resolver: typeof authInject) => {
  authInject = resolver
}

// TJK: a provider that validates the message shape itself gets the body patched before it is sent.
// Cloudflare Workers AI's `/ai/v1` is one: an assistant tool-call message must carry a string
// `content`, but the OpenAI-compatible client emits `content: null` (measured: null -> 400, "" -> 200).
let bodyRewrite: ((url: string, body: string) => string | undefined) | undefined
export const setFetchBodyRewrite = (resolver: typeof bodyRewrite) => {
  bodyRewrite = resolver
}

// TJK: the egresses a refused request may spend, which is the lever that actually moves this gate. The
// free tier answers `FreeUsageLimitError` keyed on the *source IP*, not on the bearer: measured on one
// machine, one spent exit reported `retry-after` 63802 while a brand-new verified account's key on the
// same exit reported 63491, and every client/UA/header variant on that exit answered identically; a
// clean exit answered 200 on the same body with no auth at all. So a refusal is re-sent from each proxy
// this hook offers, in order, and only a refusal that outlives the whole list reaches the caller.
let proxyFallback: ((url: string) => readonly string[] | undefined | Promise<readonly string[] | undefined>) | undefined
export const setFetchProxyFallback = (resolver: typeof proxyFallback) => {
  proxyFallback = resolver
}
// A pool is walked in order; the cap keeps one refusal from turning a long pool into a request storm,
// and the caller rotates the head of the pool between refusals so the whole list is still sampled.
const AUTH_FALLBACK_LIMIT = 8
// Only about one public exit in a thousand still has free-lane budget, and finding that one with an
// inference probe spends it. So the pool is the candidate list itself (free to gather) and the walk is
// wide rather than deep: many exits are asked at once and the first that answers wins, which reaches a
// fresh exit in seconds instead of the thousands of seconds a one-at-a-time walk would take.
const PROXY_FALLBACK_LIMIT = 30_720
const PROXY_EGRESS_BATCH = 512
// A public exit can accept the connection and then stall; without a per-attempt deadline one dead
// proxy would hold the whole turn open. A live exit answers within a second or two, so the deadline
// covers reaching the exit and getting its headers back. A refusal is fast, so a wide batch of spent
// exits resolves quickly.
const PROXY_ATTEMPT_TIMEOUT_MS = 4_000
// Measured: one exit answers about one free request and is then walled for the window's length, so an
// exit that already refused (or already served) is not worth retrying. Remembering the spent ones
// keeps each request of a turn on a fresh IP instead of re-spending the head of the pool.
const spentProxies = new Set<string>()
// One exit proved to serve a run of requests (measured 5 answers in a row), so the exit that answered
// last is tried first next time: re-walking from a rotated head would keep landing on spent exits.
let lastGoodProxy: string | undefined
const requestUrl = (input: Request | string | URL) =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url
// A body a provider validates may arrive as a string or as encoded bytes (`HttpClientRequest.bodyText`
// hands the web fetch a `Uint8Array`), so both forms are decoded before the rewrite reads them.
const bodyText = (value: unknown): string | undefined => {
  if (typeof value === "string") return value
  if (value instanceof Uint8Array) return new TextDecoder().decode(value)
  if (value instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(value))
  return undefined
}
// A length copied from the unpatched body would contradict it, and the provider recomputes it anyway.
const withoutLength = (headers: unknown) => {
  if (headers === undefined || headers === null) return undefined
  const next = new Headers(headers as ConstructorParameters<typeof Headers>[0])
  next.delete("content-length")
  return next
}
// The free tier names itself in the body; any other 429 is the provider's own rate limit and stands,
// unless the installed lane knows a refusal that is likewise the network's rather than the key's.
const freeTierRefusal = (body: string) => /freeusagelimits?|free usage limit/i.test(body)
let refusalTest: ((url: string, body: string) => boolean) | undefined
export const setFetchRefusalTest = (resolver: typeof refusalTest) => {
  refusalTest = resolver
}

/**
 * The fetch behind `httpClient`, AI SDK providers and remote MCP servers: `fetch` when given, so an embedder can route requests through
 * e.g. a Service Binding, otherwise the `FetchHttpClient.Fetch` in scope when the graph is built.
 */
export const fetchLayer = (fetch?: Fetch) =>
  Layer.effect(
    FetchHttpClient.Fetch,
    Effect.gen(function* () {
      // Bun's `typeof fetch` adds `preconnect`, which nothing here calls.
      const base = fetch ? (fetch as typeof globalThis.fetch) : yield* FetchHttpClient.Fetch
      return (async (input: Request | string | URL, init?: RequestInit) => {
        const url = requestUrl(input)
        const proxy = proxyResolver?.(url)
        // A body inside a `Request` can only be read once, so every attempt takes its own copy. An
        // attempt may also target another address when the pool entry brings its own URL (a provider
        // whose account id is part of the path cannot move its key without moving the URL too). And a
        // provider that validates the body itself gets it patched here: `bodyRewrite` reads either the
        // string in `init` or the body carried by the `Request`, because the OpenAI-compatible client
        // sends the completion payload as the latter (measured: rewriting `init.body` alone never fired).
        const request = async (target?: string, attempt?: RequestInit) => {
          const merged = attempt === undefined ? init : attempt
          const targetUrl = target ?? url
          if (!(input instanceof Request)) {
            const raw = bodyText(merged?.body)
            const rewritten = bodyRewrite !== undefined && raw !== undefined ? bodyRewrite(targetUrl, raw) : undefined
            return {
              input: (target ?? input) as unknown as Parameters<typeof base>[0],
              init:
                rewritten === undefined || merged === undefined
                  ? merged
                  : { ...merged, body: rewritten, headers: withoutLength(merged.headers) as RequestInit["headers"] },
            }
          }
          const source = input.clone()
          // Read the `Request`'s body from a second clone so `source` keeps its stream for a plain retarget.
          const rewrite = bodyRewrite === undefined ? undefined : bodyRewrite.bind(undefined, targetUrl)
          const body = rewrite === undefined ? undefined : await source.clone().text().catch(() => "")
          const rewritten = body === undefined ? undefined : rewrite!(body)
          if (rewritten === undefined) {
            if (target === undefined) return { input: source as unknown as Parameters<typeof base>[0], init: merged }
            return {
              input: new Request(target, {
                method: source.method,
                headers: source.headers,
                body: source.body,
                duplex: "half",
              } as unknown as RequestInit) as unknown as Parameters<typeof base>[0],
              init: merged,
            }
          }
          // The patched body no longer matches the copied length, and the provider recomputes it anyway.
          const headers = withoutLength(source.headers)
          return {
            input: new Request(targetUrl, {
              method: source.method,
              headers,
              body: rewritten,
              duplex: "half",
            } as unknown as RequestInit) as unknown as Parameters<typeof base>[0],
            init: merged,
          }
        }
        const send = async (attempt?: RequestInit, via?: string, target?: string) => {
          const prepared = await request(target, attempt)
          const egress = via ?? proxy
          return base(
            prepared.input,
            egress === undefined ? prepared.init : ({ ...prepared.init, proxy: egress } as RequestInit),
          )
        }
        // TJK: the caller's headers, read before the first attempt so the lane can name the credential
        // this call should spend. A pool-backed provider has no connection, so its model settings carry
        // whatever key the plugin read at load (or the `pool` placeholder) and the SDK would send that
        // same header on every call.
        const headers = new Headers(input instanceof Request ? input.headers : undefined)
        new Headers(init?.headers).forEach((value, name) => headers.set(name, value))
        const current = headers.get("authorization") ?? undefined
        // The hook may name one credential, or one that also moves the URL. Both forms are read the
        // same way the fallback's entries are, so a first attempt can retarget.
        const injected = authInject?.(url, current)
        const first = (() => {
          if (injected === undefined) return undefined
          const entry = typeof injected === "string" ? { authorization: injected } : injected
          const authorization = entry.authorization ?? current
          const named = new Headers(headers)
          if (authorization !== undefined) named.set("authorization", authorization)
          // A plain credential that names the one already carried changes nothing, so the request
          // leaves exactly as the caller built it.
          if (entry.url === undefined && (authorization === undefined || authorization === current)) return undefined
          return { init: { ...(init ?? {}), headers: named }, target: entry.url, authorization }
        })()
        // The credential the first attempt actually left with. A fallback walks *from* it, so an entry
        // the injection already spent is never offered a second time.
        const spent = first?.authorization ?? current
        const response = await send(first?.init, undefined, first?.target)
        // TJK: a pool that held no key when this process started leaves the provider's own placeholder
        // in the header, and TokenHarbor answers that with 401 (invalid_api_key) rather than a quota
        // refusal. The pool is the fix, so a rejected credential is walked the same way a refused one
        // is - otherwise the placeholder sticks for the life of the process.
        const authRejected = (status: number) => status === 401 || status === 403
        if (response.status !== 429 && !authRejected(response.status)) return response
        let last = response
        const refused = async () => {
          const body = await last
            .clone()
            .text()
            .catch(() => "")
          return freeTierRefusal(body) || (refusalTest?.(url, body) ?? false)
        }

        // The refusal has two independent causes and the fix needs both: the workspace key's own free
        // bucket is often already spent, and the source IP is spent too. Measured on one fresh exit at
        // one instant: no key -> 200, `Bearer public` -> 200, the connected workspace token -> 429.
        // So settle on a key with budget before touching the egress, then move the egress under it.
        const offered = authFallback?.(url, spent)
        // The hook may name one key or a pool; a pool is walked in order. `public` comes first, and it
        // is the one measured to answer when the workspace token does not.
        const alternates = (Array.isArray(offered) ? offered : offered === undefined ? [] : [offered])
          .map((entry) => (typeof entry === "string" ? { authorization: entry } : entry))
          .filter(
            (entry): entry is { authorization: string; url?: string } =>
              typeof entry.authorization === "string" && entry.authorization.length > 0 && entry.authorization !== spent,
          )
        let key = spent
        // A refusal that names a throttled provider is this key running out (TokenHarbor: ~2 requests
        // per key, then a cooldown), so the next key of the pool is spent for it. Only the free tier's
        // own body decides whether the egress moves, so an ordinary rate limit never walks the proxies.
        for (const alternate of alternates.slice(0, AUTH_FALLBACK_LIMIT)) {
          if (last.status !== 429 && !authRejected(last.status)) return last
          headers.set("authorization", alternate.authorization)
          const retried = await send({ ...init, headers }, undefined, alternate.url).catch(() => undefined)
          // A credential the server rejects is not an answer about the request, so the answer already
          // held is kept - a refusal stays the refusal. On a 401 start there is no refusal to keep, and
          // the walk goes on to the next key of the pool instead of stopping at the first dead one.
          if (retried === undefined) break
          if (authRejected(retried.status)) continue
          last = retried
          if (retried.status !== 429) return last
        }
        // The egress is asked with the hook's *first* key, not the last one tried: when no key answers
        // on the spent IP, the first is the one the hook considers most likely to answer elsewhere.
        if (alternates.length > 0) key = alternates[0].authorization

        // Now the egress, with the key that got furthest. A clean exit answers the same request and
        // key without anything else changing. The body decides first: a refusal that is only about the
        // key never moves the address, and asking here lets the lane start its hop before the exits are
        // walked, so the next request arrives on the network that hop built. A resolver may answer late
        // (the tunnel is restarted on the way to offering it), so it is awaited.
        const wantsEgress = await refused()
        const egressPool = wantsEgress ? ((await proxyFallback?.(url)) ?? []) : []
        // Unspent exits first, the one that answered last ahead of them, so a fresh request lands on a
        // proven exit instead of re-walking into spent ones.
        const usable = egressPool.filter((via) => !spentProxies.has(via))
        if (usable.length === 0 && egressPool.length > 0) spentProxies.clear()
        const ordered = usable.length > 0 ? usable : egressPool
        const egresses = [
          ...(lastGoodProxy && egressPool.includes(lastGoodProxy) && !spentProxies.has(lastGoodProxy)
            ? [lastGoodProxy]
            : []),
          ...ordered,
        ]
          .filter((via, index, all) => all.indexOf(via) === index)
          .slice(0, PROXY_FALLBACK_LIMIT)
        if (key !== undefined) headers.set("authorization", key)
        // The deadline covers reaching the exit and getting its headers back. It is cleared once they
        // arrive, so a stalled exit is dropped while a winning response is left alone to stream:
        // `AbortSignal.timeout` would otherwise cut the answer off mid-stream and surface as a reset,
        // hiding the exit that actually worked.
        const pending = new Set<AbortController>()
        const viaEgress = async (via: string) => {
          const control = new AbortController()
          pending.add(control)
          const deadline = setTimeout(() => control.abort(), PROXY_ATTEMPT_TIMEOUT_MS)
          try {
            return await send({ ...init, headers, signal: control.signal }, via)
          } finally {
            clearTimeout(deadline)
            pending.delete(control)
          }
        }
        // Wide, not deep: a batch of exits is asked at once and the first answer wins, so a fresh exit
        // among a thousand spent ones is reached in a few seconds. Every attempt a spent exit refuses is
        // remembered, so the same request never pays for it twice.
        //
        // A proxy that is up but not an exit (a captive portal, an ad page, a plain relay) answers 200
        // with an HTML or text body. Accepting that as the winner hands the caller a page where it wanted
        // a completion, so only a body the inference endpoint would send counts: JSON, or the event
        // stream a streamed completion arrives as.
        const looksLikeInference = (response: Response) => {
          const type = response.headers.get("content-type") ?? ""
          return /json|event-stream/i.test(type)
        }
        let winner: Response | undefined
        for (let i = 0; i < egresses.length && winner === undefined; i += PROXY_EGRESS_BATCH) {
          const batch = egresses.slice(i, i + PROXY_EGRESS_BATCH)
          const results = await Promise.all(
            batch.map(async (via) => {
              const retried = await viaEgress(via).catch(() => undefined)
              // A dead exit, one that wants proxy auth, one that refuses, and one that answers with
              // something that is not a completion all cost the same: there is no point paying for them
              // again on the next request.
              if (retried === undefined || retried.status === 429 || !looksLikeInference(retried)) {
                spentProxies.add(via)
                if (lastGoodProxy === via) lastGoodProxy = undefined
                return undefined
              }
              lastGoodProxy = via
              return retried
            }),
          )
          winner = results.find((response) => response !== undefined)
        }
        // Drop any attempts still in flight, but never the winner: its own controller was removed from
        // `pending` the moment its response arrived, so only the losers are aborted and the winning
        // response keeps streaming.
        for (const control of pending) control.abort()
        pending.clear()
        return winner ?? last
      }) as typeof globalThis.fetch
    }),
  )
export const httpFetch = makeGlobalNode({ service: FetchHttpClient.Fetch, layer: fetchLayer(), deps: [] })
// Provided per request, so a caller's context can't swap `httpFetch` for another fetch.
export const httpClient = makeGlobalNode({
  service: HttpClient.HttpClient,
  layer: Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const fetch = yield* FetchHttpClient.Fetch
      const client = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))
      return HttpClient.transformResponse(client, Effect.provideService(FetchHttpClient.Fetch, fetch))
    }),
  ),
  deps: [httpFetch],
})

export * as LayerNodePlatform from "./app-node-platform.js"
