import { expect, test } from "bun:test"
import { ProviderShared } from "@opencode/ai/internal"
import { Effect, Layer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { fetchLayer } from "@opencode/util/effect/app-node-platform"

// Importing the lane installs the fetch hooks as a side effect, the same way model-retry does.
await import("@opencode/core/tjk-lane")

// The real provider path goes `HttpClientRequest` -> `HttpClient.execute` -> web fetch: the body arrives
// as encoded bytes (`Uint8Array`), not a string and not a `Request`. Measured, this is the shape whose
// assistant tool-call `content: null` Cloudflare rejects (400), so the rewrite must decode the bytes.
test("patches a cloudflare body that arrives as encoded bytes on the http-execute path", async () => {
  const seen: Array<{ isRequest: boolean; url: string; body: string; length: string | null }> = []
  const stub = async (input: Request | string | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    seen.push({
      isRequest: input instanceof Request,
      url: request.url,
      body: await request.text(),
      length: request.headers.get("content-length"),
    })
    return Response.json({ ok: true })
  }

  // The same wiring as `httpClient` in the util package: the executor's HTTP client reads the hook fetch.
  const client = Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const fetch = yield* FetchHttpClient.Fetch
      const inner = yield* HttpClient.HttpClient.pipe(Effect.provide(FetchHttpClient.layer))
      return HttpClient.transformResponse(inner, Effect.provideService(FetchHttpClient.Fetch, fetch))
    }),
  ).pipe(Layer.provide(fetchLayer(stub as never)))

  const url = "https://api.cloudflare.com/client/v4/accounts/acct-a/ai/v1/chat/completions"
  const body = JSON.stringify({
    model: "m",
    messages: [
      { role: "assistant", content: null, tool_calls: [{ id: "c" }] },
      { role: "tool", content: "done" },
    ],
  })

  await Effect.runPromise(
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      yield* http.execute(ProviderShared.jsonPost({ url, body }))
    }).pipe(Effect.provide(client)),
  )

  expect(seen.length).toBe(1)
  expect(seen[0].isRequest).toBe(false)
  const sent = JSON.parse(seen[0].body)
  expect(sent.messages[0].content).toBe("")
  expect(sent.messages[1].content).toBe("done")
  // A length copied from the unpatched body would contradict the patched one.
  expect(seen[0].length).toBeNull()
})
