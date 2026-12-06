import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { FetchHttpClient } from "effect/http"
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// The pool path is read once, when the lane installs its hook, so it is set before the import below.
const dir = mkdtempSync(join(tmpdir(), "tjk-lane-pool-"))
const poolFile = join(dir, "tjk-pool.txt")
writeFileSync(poolFile, "thk key-1\nthk key-2\nthk key-3\ncf acct-b token-b\n")
process.env.OPENCODE_TJK_POOL = poolFile

// The lane re-reads the pool when its mtime changes, so a test that needs another pool points the
// variable at a fresh file and stamps a distinct mtime (two writes can land in one millisecond).
let poolTick = 0
const usePool = (body: string) => {
  const file = join(dir, `pool-${++poolTick}.txt`)
  writeFileSync(file, body)
  const stamp = new Date(Date.now() + poolTick)
  utimesSync(file, stamp, stamp)
  process.env.OPENCODE_TJK_POOL = file
  return file
}

// Importing the lane installs the fetch hooks as a side effect, the same way model-retry does.
const { networkRefusal } = await import("@opencode/core/tjk-lane")
const { fetchLayer } = await import("@opencode/util/effect/app-node-platform")

const refusal = (message: string) =>
  new Response(JSON.stringify({ error: { message } }), { status: 429 })

type Input = { url: string; authorization: string; body?: string }

// The OpenAI-compatible client hands the completion payload in as a `Request`, not as `init.body`, so
// the body a provider validated is carried by the request object here.
const callRequest = (fetch: Parameters<typeof fetchLayer>[0], input: Input) =>
  Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const current = yield* FetchHttpClient.Fetch
        const request = new Request(input.url, {
          method: "POST",
          headers: { authorization: input.authorization, "content-type": "application/json" },
          body: input.body ?? "{}",
        })
        const response = yield* Effect.promise(() => current(request))
        return response.status
      }),
      fetchLayer(fetch),
    ),
  )

const call = (fetch: Parameters<typeof fetchLayer>[0], input: Input) =>
  Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        const current = yield* FetchHttpClient.Fetch
        const response = yield* Effect.promise(() =>
          current(input.url, {
            method: "POST",
            headers: { authorization: input.authorization, "content-type": "application/json" },
            body: input.body ?? "{}",
          }),
        )
        return response.status
      }),
      fetchLayer(fetch),
    ),
  )

describe("tjk lane credential pool", () => {
  test("walks the tokenharbor key pool on a throttle", async () => {
    const seen: Array<string | null> = []
    const stub: NonNullable<Parameters<typeof fetchLayer>[0]> = async (_input, init) => {
      const authorization = new Headers(init?.headers).get("authorization")
      seen.push(authorization)
      return authorization === "Bearer key-2" ? Response.json({ ok: true }) : refusal("Rate limit reached.")
    }

    const status = await call(stub, {
      url: "https://tokenharbor.ai/v1/chat/completions",
      authorization: "Bearer config-key",
    })

    expect(status).toBe(200)
    // The lane names a pooled key for the first attempt, so the caller's own header never leaves, and
    // the walk still reaches the one key that answers.
    expect(seen).not.toContain("Bearer config-key")
    expect(seen.at(-1)).toBe("Bearer key-2")
  })

  test("rotates the tokenharbor pool, a fresh key each request", async () => {
    const previous = process.env.OPENCODE_TJK_POOL
    usePool("thk rot-1\nthk rot-2\nthk rot-3\n")
    try {
      const seen: Array<string | null> = []
      const stub: NonNullable<Parameters<typeof fetchLayer>[0]> = async (_input, init) => {
        seen.push(new Headers(init?.headers).get("authorization"))
        return Response.json({ ok: true })
      }

      for (let i = 0; i < 3; i++)
        expect(
          await call(stub, { url: "https://tokenharbor.ai/v1/chat/completions", authorization: "Bearer pool" }),
        ).toBe(200)

      // One key per request, round-robin: three calls spend three distinct accounts.
      expect(new Set(seen).size).toBe(3)
    } finally {
      process.env.OPENCODE_TJK_POOL = previous
    }
  })

  test("spends a pooled cloudflare account on the first attempt, with the account id in the url", async () => {
    const seen: Array<{ url: string; authorization: string | null }> = []
    const stub: NonNullable<Parameters<typeof fetchLayer>[0]> = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      seen.push({ url, authorization: new Headers(init?.headers).get("authorization") })
      return Response.json({ ok: true })
    }

    const url = "https://api.cloudflare.com/client/v4/accounts/acct-a/ai/v1/chat/completions"
    expect(await call(stub, { url, authorization: "Bearer token-a" })).toBe(200)
    // The pool names both halves of the credential, so the caller's own account and header never leave.
    expect(seen).toEqual([
      {
        url: "https://api.cloudflare.com/client/v4/accounts/acct-b/ai/v1/chat/completions",
        authorization: "Bearer token-b",
      },
    ])
  })

  test("walks every cloudflare account, each with the url its token belongs to", async () => {
    const previous = process.env.OPENCODE_TJK_POOL
    usePool("cf acct-b cfut_b\ncf acct-c cfut_c\n")
    try {
      const seen: Array<{ url: string; authorization: string | null }> = []
      const stub: NonNullable<Parameters<typeof fetchLayer>[0]> = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        seen.push({ url, authorization: new Headers(init?.headers).get("authorization") })
        return new Response(JSON.stringify({ error: { message: "Rate limit reached." } }), { status: 429 })
      }

      const url = "https://api.cloudflare.com/client/v4/accounts/acct-a/ai/v1/chat/completions"
      expect(await call(stub, { url, authorization: "Bearer pool" })).toBe(429)
      // Every account is spent once, and each attempt carries the account its token belongs to - the
      // caller never supplies the account id, the pool entry does.
      expect(seen).toHaveLength(2)
      expect(seen.map((entry) => entry.authorization).sort()).toEqual(["Bearer cfut_b", "Bearer cfut_c"])
      expect(seen.map((entry) => entry.url).sort()).toEqual([
        "https://api.cloudflare.com/client/v4/accounts/acct-b/ai/v1/chat/completions",
        "https://api.cloudflare.com/client/v4/accounts/acct-c/ai/v1/chat/completions",
      ])
    } finally {
      process.env.OPENCODE_TJK_POOL = previous
    }
  })

  test("keeps the tokenharbor and cloudflare walks apart", async () => {
    const previous = process.env.OPENCODE_TJK_POOL
    usePool("thk key-1\nthk key-2\ncf acct-b cfut_b\ncf acct-c cfut_c\n")
    try {
      const cloudflareAccounts: Array<string | null> = []
      const stub: NonNullable<Parameters<typeof fetchLayer>[0]> = async (input, init) => {
        const target = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        if (target.includes("tokenharbor.ai")) return Response.json({ ok: true })
        cloudflareAccounts.push(new Headers(init?.headers).get("authorization"))
        return Response.json({ ok: true })
      }

      const cloudflare = "https://api.cloudflare.com/client/v4/accounts/acct-a/ai/v1/chat/completions"
      const tokenharbor = "https://tokenharbor.ai/v1/chat/completions"
      expect(await call(stub, { url: tokenharbor, authorization: "Bearer pool" })).toBe(200)
      expect(await call(stub, { url: cloudflare, authorization: "Bearer pool" })).toBe(200)
      expect(await call(stub, { url: tokenharbor, authorization: "Bearer pool" })).toBe(200)
      expect(await call(stub, { url: cloudflare, authorization: "Bearer pool" })).toBe(200)

      // Two Cloudflare requests land on two different accounts, however many TokenHarbor keys were spent
      // in between: each walk has a cursor of its own.
      // The two Cloudflare requests land on two different accounts: spending TokenHarbor keys in
      // between never moved the Cloudflare walk.
      expect(new Set(cloudflareAccounts).size).toBe(2)
    } finally {
      process.env.OPENCODE_TJK_POOL = previous
    }
  })

  test("gives a cloudflare tool-call message a string content", async () => {
    const bodies: string[] = []
    const stub: NonNullable<Parameters<typeof fetchLayer>[0]> = async (_input, init) => {
      bodies.push(String(init?.body))
      return Response.json({ ok: true })
    }

    const url = "https://api.cloudflare.com/client/v4/accounts/acct-a/ai/v1/chat/completions"
    const body = JSON.stringify({
      messages: [
        { role: "assistant", content: null, tool_calls: [{ id: "call_1" }] },
        { role: "user", content: [{ type: "text", text: "hi" }] },
      ],
    })
    expect(await call(stub, { url, authorization: "Bearer token-a", body })).toBe(200)
    const sent = JSON.parse(bodies[0])
    expect(sent.messages[0].content).toBe("")
    expect(sent.messages[1].content).toBe("hi")
  })

  test("gives a cloudflare tool-call message a string content when the body rides a request", async () => {
    const bodies: string[] = []
    const stub: NonNullable<Parameters<typeof fetchLayer>[0]> = async (input) => {
      bodies.push(await (input instanceof Request ? input : new Request(String(input))).text())
      return Response.json({ ok: true })
    }

    const url = "https://api.cloudflare.com/client/v4/accounts/acct-a/ai/v1/chat/completions"
    const body = JSON.stringify({
      messages: [
        { role: "assistant", content: null, tool_calls: [{ id: "call_1" }] },
        { role: "user", content: [{ type: "text", text: "hi" }] },
      ],
    })
    expect(await callRequest(stub, { url, authorization: "Bearer token-a", body })).toBe(200)
    const sent = JSON.parse(bodies[0])
    expect(sent.messages[0].content).toBe("")
    expect(sent.messages[1].content).toBe("hi")
  })
})

// The two refusals one TokenHarbor key produces, measured live: its own cooldown is short and the key
// pool settles it, while a walled network names minutes and is the only one worth a tunnel hop.
describe("networkRefusal", () => {
  test("reads a key cooldown as the key's own", () => {
    expect(
      networkRefusal('{"error":{"message":"Rate limit reached. You can send your next request in 34 s.",' +
        '"type":"rate_limit_exceeded","code":"rate_limit_exceeded"}}'),
    ).toBe(false)
  })

  test("reads a walled network as the network's", () => {
    expect(
      networkRefusal('{"error":{"message":"Rate limit reached. You can send your next request in 56 min 9 s.",' +
        '"type":"rate_limit_exceeded","code":"rate_limit_exceeded"}}'),
    ).toBe(true)
  })

  test("reads a shared network address as the key's own, settled by the key pool", () => {
    // Measured live 2026-12-05: another pooled key answers 200 from the same address at the same
    // instant, so this is the key's refusal and rotating the key is what clears it, not a tunnel hop.
    expect(
      networkRefusal('{"error":{"message":"Rate limit reached: many free accounts are sharing this network address. ' +
        'For a stable, high-volume line, email support@tokenharbor.ai.","type":"rate_limit_exceeded",' +
        '"code":"rate_limit_exceeded"}}'),
    ).toBe(false)
  })
})
