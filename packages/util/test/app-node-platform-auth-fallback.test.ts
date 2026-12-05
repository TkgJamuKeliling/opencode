import { describe, expect, test, beforeEach } from "bun:test"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { fetchLayer, setFetchAuthFallback, setFetchAuthInject, setFetchProxyFallback, setFetchRefusalTest, type Fetch } from "../src/effect/app-node-platform.js"

const freeLimit = () =>
  new Response(
    JSON.stringify({
      type: "error",
      error: { type: "FreeUsageLimitError", message: "Free usage limit reached." },
    }),
    { status: 429 },
  )

const request = (authorization: string, body?: string) =>
  ({
    url: "https://opencode.ai/inference/openai/v1/chat/completions",
    init: { method: "POST", headers: { authorization, "content-type": "application/json" }, body } as RequestInit,
  }) satisfies { url: string; init: RequestInit }

const send = (fetch: Fetch, input: { url: string; init: RequestInit }) => fetch(input.url, input.init)

const status = (fetch: Fetch, input: { url: string; init: RequestInit }) =>
  Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const current = yield* FetchHttpClient.Fetch
        const response = yield* Effect.promise(() => send(current, input))
        return response.status
      }),
      fetchLayer(fetch),
    ),
  )

describe("fetch auth fallback", () => {
  beforeEach(() => {
    setFetchProxyFallback(undefined)
    setFetchAuthFallback(undefined)
    setFetchAuthInject(undefined)
    setFetchRefusalTest(undefined)
  })

  test("moves the egress for a refusal the installed lane calls the network's, waiting for the resolver", async () => {
    const order: string[] = []
    const seen: Array<string | null> = []
    const stub: Fetch = async (_input, init) => {
      const proxy = (init as { proxy?: string } | undefined)?.proxy ?? null
      seen.push(proxy)
      return proxy === null
        ? new Response(
            JSON.stringify({
              error: {
                message: "Rate limit reached. You can send your next request in 56 min 9 s.",
                type: "rate_limit_exceeded",
              },
            }),
            { status: 429 },
          )
        : Response.json({ ok: true })
    }
    setFetchRefusalTest((url, body) => {
      order.push("refusal")
      return url.includes("tokenharbor.ai") && /rate_limit_exceeded/.test(body)
    })
    setFetchProxyFallback(async () => {
      order.push("resolver")
      // A resolver that restarts a tunnel answers late; the walk has to wait for it.
      await new Promise((resolve) => setTimeout(resolve, 5))
      return ["http://tunnel-after-hop"]
    })

    const tokenharbor = {
      url: "https://tokenharbor.ai/v1/chat/completions",
      init: { method: "POST", headers: { authorization: "Bearer thk_live_1" } } as RequestInit,
    }
    expect(await status(stub, tokenharbor)).toBe(200)
    // The body decides before the egress is asked for, and the answer is awaited.
    expect(order).toEqual(["refusal", "resolver"])
    expect(seen).toEqual([null, "http://tunnel-after-hop"])
  })

  test("resends a refused request through the proxy the resolver offers", async () => {
    const seen: Array<{ proxy: unknown; authorization: string | null }> = []
    const stub: Fetch = async (_input, init) => {
      seen.push({
        proxy: (init as { proxy?: unknown } | undefined)?.proxy,
        authorization: new Headers(init?.headers).get("authorization"),
      })
      return seen.length === 1 ? freeLimit() : Response.json({ ok: true })
    }
    setFetchProxyFallback(() => ["http://127.0.0.1:9001"])

    expect(await status(stub, request("Bearer workspace-token"))).toBe(200)
    expect(seen).toEqual([
      { proxy: undefined, authorization: "Bearer workspace-token" },
      { proxy: "http://127.0.0.1:9001", authorization: "Bearer workspace-token" },
    ])
  })

  test("walks a pool of egresses until one answers, carrying the key with budget", async () => {
    const seen: Array<{ proxy: string; authorization: string | null }> = []
    const stub: Fetch = async (_input, init) => {
      const proxy = (init as { proxy?: string } | undefined)?.proxy ?? "direct"
      seen.push({ proxy, authorization: new Headers(init?.headers).get("authorization") })
      return proxy === "http://egress-3" ? Response.json({ ok: true }) : freeLimit()
    }
    setFetchProxyFallback(() => ["http://egress-1", "http://egress-2", "http://egress-3"])
    setFetchAuthFallback(() => "Bearer public")

    expect(await status(stub, request("Bearer workspace-token"))).toBe(200)
    // The key settles to `public` on the direct egress first (the workspace token's own bucket is
    // spent), then the egress pool is asked as one wide batch, all under that key, and the one that
    // answers wins.
    expect(seen.slice(0, 2)).toEqual([
      { proxy: "direct", authorization: "Bearer workspace-token" },
      { proxy: "direct", authorization: "Bearer public" },
    ])
    expect(new Set(seen.slice(2).map((entry) => entry.proxy))).toEqual(
      new Set(["http://egress-1", "http://egress-2", "http://egress-3"]),
    )
    expect(seen.slice(2).every((entry) => entry.authorization === "Bearer public")).toBe(true)
  })

  test("ignores an exit that answers with something other than a completion", async () => {
    const stub: Fetch = async (_input, init) => {
      const proxy = (init as { proxy?: string } | undefined)?.proxy ?? "direct"
      if (proxy === "direct") return freeLimit()
      // A captive portal or ad page answers 200 with HTML; only a real exit answers a completion.
      return proxy === "http://portal"
        ? new Response("<html>sign in</html>", { status: 200, headers: { "content-type": "text/html" } })
        : Response.json({ ok: true })
    }
    setFetchProxyFallback(() => ["http://portal", "http://real"])

    expect(await status(stub, request("Bearer workspace-token"))).toBe(200)
  })

  test("keeps the last refusal when the whole egress pool is spent", async () => {
    let calls = 0
    const stub: Fetch = async () => {
      calls++
      return freeLimit()
    }
    setFetchProxyFallback(() => ["http://egress-7", "http://egress-8"])

    expect(await status(stub, request("Bearer workspace-token"))).toBe(429)
    expect(calls).toBe(3)
  })

  test("leaves an exit that already refused out of the next request", async () => {
    let tried: string[] = []
    const stub: Fetch = async (_input, init) => {
      const proxy = (init as { proxy?: string } | undefined)?.proxy ?? "direct"
      tried.push(proxy)
      return proxy === "http://skip-2" ? Response.json({ ok: true }) : freeLimit()
    }
    setFetchProxyFallback(() => ["http://skip-1", "http://skip-2", "http://skip-3"])

    expect(await status(stub, request("Bearer workspace-token"))).toBe(200)
    expect(tried[0]).toBe("direct")
    expect(new Set(tried.slice(1))).toEqual(new Set(["http://skip-1", "http://skip-2", "http://skip-3"]))

    tried = []
    expect(await status(stub, request("Bearer workspace-token"))).toBe(200)
    // skip-1 and skip-3 refused and are remembered, so the next request reaches only for skip-2.
    expect(tried).toEqual(["direct", "http://skip-2"])
  })

  test("resends a refused request with the key the resolver offers", async () => {
    const seen: Array<{ authorization: string | null; body: unknown }> = []
    const stub: Fetch = async (_input, init) => {
      const headers = new Headers(init?.headers)
      seen.push({ authorization: headers.get("authorization"), body: init?.body })
      return seen.length === 1 ? freeLimit() : Response.json({ ok: true })
    }
    setFetchAuthFallback((url, authorization) =>
      url.endsWith("/inference/openai/v1/chat/completions") && authorization === "Bearer workspace-token"
        ? "Bearer public"
        : undefined,
    )

    const result = await Effect.runPromise(
      Effect.provide(
        Effect.gen(function* () {
          const current = yield* FetchHttpClient.Fetch
          const response = yield* Effect.promise(() =>
            send(current, request("Bearer workspace-token", '{"model":"deepseek-v4.1-flash-free"}')),
          )
          return { status: response.status, body: yield* Effect.promise(() => response.json()) }
        }),
        fetchLayer(stub),
      ),
    )

    expect(result).toEqual({ status: 200, body: { ok: true } })
    expect(seen).toEqual([
      { authorization: "Bearer workspace-token", body: '{"model":"deepseek-v4.1-flash-free"}' },
      { authorization: "Bearer public", body: '{"model":"deepseek-v4.1-flash-free"}' },
    ])
  })

  test("walks a pool of keys until one answers", async () => {
    const seen: Array<string | null> = []
    const stub: Fetch = async (_input, init) => {
      const authorization = new Headers(init?.headers).get("authorization")
      seen.push(authorization)
      return authorization === "Bearer key-3" ? Response.json({ ok: true }) : freeLimit()
    }
    setFetchAuthFallback(() => ["Bearer key-1", "Bearer key-2", "Bearer key-3"])

    expect(await status(stub, request("Bearer workspace-token"))).toBe(200)
    expect(seen).toEqual(["Bearer workspace-token", "Bearer key-1", "Bearer key-2", "Bearer key-3"])
  })

  test("keeps the last refusal when the whole pool is spent", async () => {
    let calls = 0
    const stub: Fetch = async () => {
      calls++
      return freeLimit()
    }
    setFetchAuthFallback(() => ["Bearer key-1", "Bearer key-2"])

    expect(await status(stub, request("Bearer workspace-token"))).toBe(429)
    expect(calls).toBe(3)
  })

  test("rotates the key pool on any refusal, with no egress walk for a non-free-tier one", async () => {
    const seen: string[] = []
    const stub: Fetch = async (_input, init) => {
      seen.push((init as { proxy?: string } | undefined)?.proxy ?? "direct")
      return new Response(JSON.stringify({ error: { message: "too many requests" } }), { status: 429 })
    }
    setFetchProxyFallback(() => ["http://egress-1", "http://egress-2"])
    setFetchAuthFallback(() => ["Bearer key-1", "Bearer key-2"])

    expect(await status(stub, request("Bearer workspace-token"))).toBe(429)
    // Both keys are spent (the original plus two alternates), and the egress pool stays untouched
    // because only the free tier's own refusal moves the IP.
    expect(seen).toEqual(["direct", "direct", "direct"])
  })

  test("carries a pool entry's own URL, so a credential with the account id in the path rotates", async () => {
    const seen: Array<{ url: string; authorization: string | null }> = []
    const stub: Fetch = async (input, init) => {
      seen.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        authorization: new Headers(init?.headers).get("authorization"),
      })
      return seen.length === 1
        ? new Response(JSON.stringify({ error: { message: "Rate limit reached." } }), { status: 429 })
        : Response.json({ ok: true })
    }
    setFetchAuthFallback(() => [
      {
        authorization: "Bearer token-b",
        url: "https://api.cloudflare.com/client/v4/accounts/acct-b/ai/v1/chat/completions",
      },
    ])

    const url = "https://api.cloudflare.com/client/v4/accounts/acct-a/ai/v1/chat/completions"
    const input = { url, init: { method: "POST", headers: { authorization: "Bearer token-a" }, body: "{}" } as RequestInit }
    expect(await status(stub, input)).toBe(200)
    expect(seen).toEqual([
      { url, authorization: "Bearer token-a" },
      {
        url: "https://api.cloudflare.com/client/v4/accounts/acct-b/ai/v1/chat/completions",
        authorization: "Bearer token-b",
      },
    ])
  })

  test("keeps the refusal when the other key is rejected outright", async () => {
    const stub: Fetch = async (_input, init) =>
      new Headers(init?.headers).get("authorization") === "Bearer public"
        ? new Response(null, { status: 401 })
        : freeLimit()
    setFetchAuthFallback(() => "Bearer public")

    expect(await status(stub, request("Bearer workspace-token"))).toBe(429)
  })

  test("does not spend a second request when no other key is offered", async () => {
    let calls = 0
    const stub: Fetch = async () => {
      calls++
      return freeLimit()
    }
    setFetchAuthFallback(() => undefined)

    expect(await status(stub, request("Bearer workspace-token"))).toBe(429)
    expect(calls).toBe(1)
  })

  test("spends the injected credential on the first attempt, not the placeholder", async () => {
    const seen: string[] = []
    const stub: Fetch = async (_input, init) => {
      seen.push(String(new Headers(init?.headers).get("authorization")))
      return Response.json({ ok: true })
    }
    setFetchAuthInject(() => "Bearer thk_live_fresh")

    expect(await status(stub, request("Bearer pool"))).toBe(200)
    // One attempt only: the placeholder never leaves the process, so no 401 is paid.
    expect(seen).toEqual(["Bearer thk_live_fresh"])
  })

  test("leaves a request the inject hook does not name untouched", async () => {
    const seen: string[] = []
    const stub: Fetch = async (_input, init) => {
      seen.push(String(new Headers(init?.headers).get("authorization")))
      return Response.json({ ok: true })
    }
    setFetchAuthInject(() => undefined)

    expect(await status(stub, request("Bearer workspace-token"))).toBe(200)
    expect(seen).toEqual(["Bearer workspace-token"])
  })

  test("walks the pool when the request starts on a rejected credential", async () => {
    const seen: string[] = []
    const stub: Fetch = async (_input, init) => {
      const authorization = new Headers(init?.headers).get("authorization")
      seen.push(String(authorization))
      return authorization === "Bearer pool" ? new Response(null, { status: 401 }) : Response.json({ ok: true })
    }
    setFetchAuthFallback(() => ["Bearer thk_live_a", "Bearer thk_live_b"])

    expect(await status(stub, request("Bearer pool"))).toBe(200)
    expect(seen).toEqual(["Bearer pool", "Bearer thk_live_a"])
  })

  test("keeps the rejected answer when the whole pool is rejected too", async () => {
    let calls = 0
    const stub: Fetch = async () => {
      calls++
      return new Response(null, { status: 401 })
    }
    setFetchAuthFallback(() => ["Bearer thk_live_a", "Bearer thk_live_b"])

    expect(await status(stub, request("Bearer pool"))).toBe(401)
    expect(calls).toBe(3)
  })

  test("retargets the first attempt when the injected credential carries its own url", async () => {
    const seen: Array<{ url: string; authorization: string | null }> = []
    const stub: Fetch = async (input, init) => {
      seen.push({
        url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
        authorization: new Headers(init?.headers).get("authorization"),
      })
      return Response.json({ ok: true })
    }
    setFetchAuthInject((url) =>
      url.includes("/accounts/acct-a/")
        ? {
            authorization: "Bearer cfut_next",
            url: url.replace("/accounts/acct-a/", "/accounts/acct-b/"),
          }
        : undefined,
    )

    const url = "https://api.cloudflare.com/client/v4/accounts/acct-a/ai/v1/chat/completions"
    const input = { url, init: { method: "POST", headers: { authorization: "Bearer pool" }, body: "{}" } as RequestInit }
    expect(await status(stub, input)).toBe(200)
    expect(seen).toEqual([
      {
        url: "https://api.cloudflare.com/client/v4/accounts/acct-b/ai/v1/chat/completions",
        authorization: "Bearer cfut_next",
      },
    ])
  })
})
