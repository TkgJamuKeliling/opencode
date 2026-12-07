import { describe, expect, test } from "bun:test"
import {
  AIError,
  HttpContext,
  ProviderInternalError,
  QuotaExceededError,
  RateLimitError,
  TransportError,
} from "@opencode/ai/effect"
import { ModelRetry } from "@opencode/core/model-retry"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { Provider } from "@opencode/core/provider"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { SessionMessage } from "@opencode/core/session/message"
import type { Bus } from "@opencode/core/bus"
import { TuiEvent } from "@opencode/schema/tui-event"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { Clock, Duration, Effect, Fiber } from "effect"
import { TestClock } from "effect/testing"
import { it } from "./lib/effect"

const timeout = new AIError({
  reason: new TransportError({ message: "Timed out", transport: "http", operation: "request", code: "Timeout" }),
})
const internal = new AIError({ reason: new ProviderInternalError({ message: "internal" }) })
const dnsFailure = new AIError({
  reason: new TransportError({
    message: "getaddrinfo ENOTFOUND opencode.ai",
    transport: "http",
    operation: "request",
    code: "ENOTFOUND",
    url: "https://opencode.ai/zen/v1/responses",
  }),
})
const refused = new AIError({
  reason: new TransportError({
    message: "Unable to connect",
    transport: "http",
    operation: "request",
    code: "ECONNREFUSED",
  }),
})

const freeLimit = (status?: number) =>
  new AIError({
    reason: new QuotaExceededError({
      message: "Free usage limit reached.",
      body: JSON.stringify({
        type: "error",
        error: { type: "FreeUsageLimitError", message: "Rate limit exceeded. Please try again later." },
      }),
      ...(status === undefined
        ? {}
        : {
            http: new HttpContext({
              url: "https://opencode.ai/inference/openai/v1/chat/completions",
              status,
              headers: {},
            }),
          }),
    }),
  })

// A refusal the lane answers with a warp hop: the body names a window for the network already left.
const networkRefused = (retryAfterMs?: number) =>
  new AIError({
    reason: new RateLimitError({
      message: "Rate limited",
      body: JSON.stringify({ error: { code: "rate_limit_exceeded", message: "rate limit exceeded, try again in 1 hour" } }),
      retryAfterMs,
    }),
  })

const input = (cause: AIError) => ({
  cause,
  error: toSessionError(cause),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("provider") }),
  hook: () => Effect.void,
  retry: cause.isRetryable,
})

// Decisions for `count` consecutive failures of the same cause within one step.
const decisions = (cause: AIError, count: number) =>
  Effect.gen(function* () {
    const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
    const results: boolean[] = []
    for (let i = 0; i < count; i++) results.push((yield* policy(input(cause))).retry)
    return results
  })

describe("SessionRunnerRetry.policy", () => {
  it.effect("stops retrying transport timeouts after three attempts", () =>
    Effect.gen(function* () {
      expect(yield* decisions(timeout, 4)).toEqual([true, true, true, false])
    }),
  )

  it.effect("keeps the general allowance for other transient failures", () =>
    Effect.gen(function* () {
      expect(yield* decisions(internal, 11)).toEqual([...Array(10).fill(true), false])
    }),
  )

  it.effect("keeps retrying an unreachable host for an hour with gaps of at most 30 seconds", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      const started = yield* Clock.currentTimeMillis
      const delays: number[] = []
      while (true) {
        const decision = yield* policy(input(dnsFailure))
        if (!decision.retry) break
        delays.push(decision.delay)
        yield* TestClock.adjust(Duration.millis(decision.delay))
      }
      const waited = (yield* Clock.currentTimeMillis) - started
      expect(delays.length).toBeGreaterThan(100)
      expect(Math.max(...delays)).toBeLessThanOrEqual(30_000)
      expect(waited).toBeGreaterThanOrEqual(Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW))
      expect(waited).toBeLessThanOrEqual(Duration.toMillis(ModelRetry.UNREACHABLE_WINDOW) + 30_000)
    }),
  )

  it.effect("keeps a refused connection on the general allowance", () =>
    Effect.gen(function* () {
      expect(ModelRetry.isUnreachable(refused)).toBe(false)
      expect(yield* decisions(refused, 11)).toEqual([...Array(10).fill(true), false])
    }),
  )

  it.effect("doesn't spend the general allowance on an unreachable host", () =>
    Effect.gen(function* () {
      const policy = yield* SessionRunnerRetry.policy(SessionSchema.ID.make("ses_retry"))
      for (let i = 0; i < 20; i++) expect((yield* policy(input(dnsFailure))).retry).toBe(true)
      const results: boolean[] = []
      for (let i = 0; i < 11; i++) results.push((yield* policy(input(internal))).retry)
      expect(results).toEqual([...Array(10).fill(true), false])
    }),
  )
})

describe("ModelRetry.policy free limit", () => {
  it.effect("keeps a call alive across the refusal and returns its result", () =>
    Effect.gen(function* () {
      let calls = 0
      const fiber = yield* Effect.forkChild(
        ModelRetry.retry(
          Effect.suspend(() => {
            calls++
            return calls < 3 ? Effect.fail(freeLimit(429)) : Effect.succeed("ok")
          }),
        ),
        { startImmediately: true },
      )
      // The two refusals cost 4s then 8s of waiting, and the caller never sees either.
      yield* TestClock.adjust("30 seconds")
      expect(yield* Fiber.join(fiber)).toBe("ok")
      expect(calls).toBe(3)
    }),
  )

  it.effect("waits the refusal out on its own window instead of moving the network", () =>
    Effect.gen(function* () {
      const policy = yield* ModelRetry.policy()
      // A 429 got as far as the provider's own quota check, so repeating the call cannot duplicate
      // work. Nine retries with gaps from 2s to 20s, then the provider's error surfaces.
      const results: boolean[] = []
      const delays: number[] = []
      for (let i = 0; i < 10; i++) {
        const decision = yield* policy({ cause: freeLimit(429), retry: false })
        results.push(decision?.retry ?? false)
        if (decision) delays.push(decision.delay)
      }
      expect(results).toEqual([...Array(9).fill(true), false])
      expect(Math.max(...delays)).toBeLessThanOrEqual(24_000)
      // 4+8+16 and six 20s with up to 20% jitter: under three minutes of waiting, then the error surfaces.
      expect(delays.reduce((total, delay) => total + delay, 0)).toBeLessThanOrEqual(180_000)
    }),
  )

  it.effect("doesn't move the network for a quota failure that may already have run", () =>
    Effect.gen(function* () {
      const policy = yield* ModelRetry.policy()
      // No HTTP context at all: the caller could not prove the provider rejected before running.
      expect(yield* policy({ cause: freeLimit(), retry: false })).toBeUndefined()
      // A 5xx is the provider's own failure; repeating it could duplicate a request that was run.
      expect(yield* policy({ cause: freeLimit(500), retry: false })).toBeUndefined()
    }),
  )

  it.effect("marks the free-limit refusals so the runner can say why it is waiting", () =>
    Effect.gen(function* () {
      const policy = yield* ModelRetry.policy()
      const first = yield* policy({ cause: freeLimit(429), retry: false })
      expect(first).toMatchObject({ retry: true, reason: "free-limit" })
      // Every retry of the same call stays marked, not only the first one.
      const second = yield* policy({ cause: freeLimit(429), retry: false })
      expect(second).toMatchObject({ retry: true, reason: "free-limit" })
      // A refusal the caller may already have run is not retried at all, so it carries nothing.
      expect(yield* policy({ cause: freeLimit(), retry: false })).toBeUndefined()
    }),
  )

  it.effect("marks a network-scoped refusal so the runner can say it is hopping", () =>
    Effect.gen(function* () {
      const policy = yield* ModelRetry.policy()
      const decision = yield* policy({ cause: networkRefused(3_600_000), retry: true })
      expect(decision).toMatchObject({ retry: true, reason: "network" })
      // An hour of retry-after is ignored: a hop answers the refusal, so the small schedule stands.
      expect(decision!.delay).toBeLessThan(60_000)
    }),
  )
})

describe("SessionRunnerRetry.make", () => {
  it.effect("announces a free-tier refusal in the footer instead of waiting silently", () =>
    Effect.gen(function* () {
      const events: Array<{ type: string; data: Record<string, unknown> }> = []
      const bus = {
        publish: (definition: { readonly type: string }, data: Record<string, unknown>) =>
          Effect.sync(() => {
            events.push({ type: definition.type, data })
          }),
      } as unknown as Bus.Interface
      const retry = yield* SessionRunnerRetry.make(bus, SessionSchema.ID.make("ses_retry"))
      const decision = yield* retry.decide(input(freeLimit(429)))
      if (!decision.retry) throw new Error("expected the free limit to be retried")
      expect(decision.reason).toBe("free-limit")
      const fiber = yield* Effect.forkChild(
        retry.wait({
          decision,
          error: toSessionError(freeLimit(429)),
          assistantMessageID: SessionMessage.ID.make("msg_retry"),
        }),
        { startImmediately: true },
      )
      yield* TestClock.adjust(Duration.millis(decision.delay + 10))
      yield* Fiber.join(fiber)
      const notice = events.find((event) => event.type === TuiEvent.ToastShow.type)
      expect(notice?.data["placement"]).toBe("footer")
      expect(notice?.data["message"]).toContain("Free usage limit reached")
      // The retry starts on a clean prompt: the notice does not outlive the wait.
      expect(events.at(-1)?.type).toBe(TuiEvent.ToastDismiss.type)
    }),
  )

  it.effect("announces a network hop in the footer and leaves the notice to expire past it", () =>
    Effect.gen(function* () {
      const events: Array<{ type: string; data: Record<string, unknown> }> = []
      const bus = {
        publish: (definition: { readonly type: string }, data: Record<string, unknown>) =>
          Effect.sync(() => {
            events.push({ type: definition.type, data })
          }),
      } as unknown as Bus.Interface
      const retry = yield* SessionRunnerRetry.make(bus, SessionSchema.ID.make("ses_retry"))
      const decision = yield* retry.decide(input(networkRefused(3_600_000)))
      if (!decision.retry) throw new Error("expected the network refusal to be retried")
      expect(decision.reason).toBe("network")
      const fiber = yield* Effect.forkChild(
        retry.wait({
          decision,
          error: toSessionError(networkRefused(3_600_000)),
          assistantMessageID: SessionMessage.ID.make("msg_retry"),
        }),
        { startImmediately: true },
      )
      yield* TestClock.adjust(Duration.millis(decision.delay + 10))
      yield* Fiber.join(fiber)
      const notice = events.find((event) => event.type === TuiEvent.ToastShow.type)
      expect(notice?.data["placement"]).toBe("footer")
      expect(notice?.data["message"]).toContain("Rotating network")
      // The hop runs inside the next attempt, so the notice is not cleared when the wait ends.
      expect(events.at(-1)?.type).toBe(TuiEvent.ToastShow.type)
    }),
  )

  it.effect("clears the notice when the wait is interrupted", () =>
    Effect.gen(function* () {
      const events: Array<{ type: string; data: Record<string, unknown> }> = []
      const bus = {
        publish: (definition: { readonly type: string }, data: Record<string, unknown>) =>
          Effect.sync(() => {
            events.push({ type: definition.type, data })
          }),
      } as unknown as Bus.Interface
      const retry = yield* SessionRunnerRetry.make(bus, SessionSchema.ID.make("ses_retry"))
      const decision = yield* retry.decide(input(freeLimit(429)))
      if (!decision.retry) throw new Error("expected the free limit to be retried")
      const fiber = yield* Effect.forkChild(
        retry.wait({
          decision,
          error: toSessionError(freeLimit(429)),
          assistantMessageID: SessionMessage.ID.make("msg_retry"),
        }),
        { startImmediately: true },
      )
      // Esc while the notice is up: the sleep never finishes, so only an interrupt-time cleanup can
      // take the notice down.
      yield* TestClock.adjust(Duration.millis(Math.max(1, decision.delay - 500)))
      yield* Fiber.interrupt(fiber)
      expect(events.some((event) => event.type === TuiEvent.ToastShow.type)).toBe(true)
      expect(events.at(-1)?.type).toBe(TuiEvent.ToastDismiss.type)
    }),
  )
})
describe("ModelRetry.retryOneShot", () => {
  it.effect("doesn't replay a call whose response was cut off by the network going down", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new TransportError({
          message: "Network is down",
          transport: "http",
          operation: "read",
          code: "ENETDOWN",
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )

  it.effect("doesn't replay a call cut off after a successful response that said to retry", () =>
    Effect.gen(function* () {
      let calls = 0
      const cutOff = new AIError({
        reason: new TransportError({
          message: "Connection lost while reading the response: ECONNRESET",
          transport: "http",
          operation: "read",
          code: "ECONNRESET",
          http: new HttpContext({ url: "https://example.com", status: 200, headers: { "x-should-retry": "true" } }),
        }),
      })
      yield* ModelRetry.retryOneShot(Effect.suspend(() => (calls++, Effect.fail(cutOff)))).pipe(Effect.flip)
      expect(calls).toBe(1)
    }),
  )
})

describe("toSessionError", () => {
  test("names the network when the provider's host can't be reached", () => {
    expect(toSessionError(dnsFailure)).toEqual({
      type: "provider.transport",
      message: "Can't reach opencode.ai. Check the network connection. (getaddrinfo ENOTFOUND opencode.ai)",
    })
    expect(toSessionError(refused)).toEqual({ type: "provider.transport", message: "Unable to connect" })
  })
})
