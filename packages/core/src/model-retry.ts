export * as ModelRetry from "./model-retry.js"

import { AIError } from "@opencode/ai/effect"
import { Clock, Duration, Effect, Pull, Schedule } from "effect"
// Registers the second key the fetch layer falls back to on a free-tier refusal, and carries the
// network-refusal test the retry policy reuses below.
import { networkRefusal } from "./tjk-lane.js"

interface Input {
  readonly cause: AIError
  readonly retry: boolean
}

/** Bound provider-requested delays so a hostile or buggy retry-after cannot stall a call for hours. */
const RETRY_AFTER_MAX = Duration.toMillis("2 minutes")

// A network-scoped refusal (the kind tjk-lane answers with a warp hop) names a window for the
// network this request already left. Waiting it out is pointless, and on a walled network it would
// stall a call for the provider's window: the retry hops to a fresh egress instead.
const networkScoped = (cause: AIError) =>
  cause.reason._tag === "RateLimit" && networkRefusal(`${cause.reason.body ?? ""}\n${cause.reason.message}`)

const retryAfter = (input: Input) => {
  const reason = input.cause.reason
  if (reason._tag === "RateLimit" || reason._tag === "ProviderInternal") {
    if (networkScoped(input.cause)) return undefined
    return reason.retryAfterMs === undefined ? undefined : Math.min(reason.retryAfterMs, RETRY_AFTER_MAX)
  }
  return undefined
}

// Exponential from 2s capped at 10s per gap, for 10 retries: 2, 4, 8, then 10 × 7, about 84s of
// waiting when every attempt fails (67–101s with jitter). `min` takes the faster schedule, so the
// cap applies per gap; `max` with `recurs` bounds the count.
const schedule = Schedule.max([
  Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced("10 seconds")]),
  Schedule.recurs(10),
]).pipe(
  Schedule.jittered,
  Schedule.setInputType<Input>(),
  Schedule.modifyDelay(({ input, duration: delay }) => {
    const minimum = retryAfter(input)
    const duration = minimum === undefined ? delay : Duration.max(delay, Duration.millis(minimum))
    return Effect.succeed(Duration.millis(Math.ceil(Duration.toMillis(duration))))
  }),
)

// This machine has no network path to the provider: the host name didn't resolve, or there is no route or interface.
// While that lasts every attempt fails before reaching the provider, and the outage behind it (a router restart, a
// dropped VPN, a laptop between networks) usually outlasts the general allowance, so these retry on their own budget:
// exponential from 2s capped at 30s per gap, for up to an hour after the first one. A refused connection is left out:
// something answered, so it is the server's state.
const UNREACHABLE_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"])
export const UNREACHABLE_WINDOW = Duration.hours(1)
const UNREACHABLE_GAP_MAX = 30_000

/** Whether the failure says this machine has no network path to the provider's host. */
export const isUnreachable = (error: AIError) =>
  error.reason._tag === "Transport" && error.reason.code !== undefined && UNREACHABLE_CODES.has(error.reason.code)

const unreachableSchedule = Schedule.max([
  Schedule.min([Schedule.exponential("2 seconds"), Schedule.spaced(Duration.millis(UNREACHABLE_GAP_MAX))]),
  Schedule.during(UNREACHABLE_WINDOW),
]).pipe(
  Schedule.jittered,
  Schedule.setInputType<Input>(),
  // Jitter scales the capped gap by up to 1.2, so cap it again after.
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.millis(Math.min(Math.ceil(Duration.toMillis(duration)), UNREACHABLE_GAP_MAX))),
  ),
)

// A timed-out attempt already waited minutes before failing, so the general allowance would let a
// dead provider hold a call for most of an hour. Cap those attempts well below it.
const MAX_TIMEOUT_RETRIES = 3

// TJK: the free tier refuses with 429 `FreeUsageLimitError` carrying a `retry-after` near nineteen
// hours, and neither that number nor the network behind the request is what the tier enforces.
// Measured 2026-11-24 from one key on one egress: refused at 11:52, that same key answered 200 at
// 12:01; 36 requests at one per three seconds all passed; 48 at once gave 33 passes and 15 refusals
// under the same nineteen-hour countdown. So the refusal is a short window on how fast calls arrive
// rather than a spent day, and the countdown names the reset, not the wait.
// Moving the network does not shorten it: five fresh WARP exits refused both keys while this
// machine's own egress answered 200 on the identical body, so a hop lands somewhere no better and
// costs the minutes it takes to dial. The call therefore waits the window out on its own, while the
// fetch layer swaps the anonymous and workspace keys underneath it. See TJK_MANIFEST.md#TJK-28
const FREE_LIMIT_RETRIES = 10
const FREE_LIMIT_GAP_MAX = 20_000
let blockedNotified = false

// Exponential from 2s capped at 20s: about two minutes of waiting across the nine retries.
const freeLimitDelay = (attempt: number) =>
  Math.ceil(Math.min(FREE_LIMIT_GAP_MAX, 2_000 * 2 ** (attempt - 1)) * (0.8 + Math.random() * 0.4))

// The Console refusal arrives as a typed 429 whose body is
// `{"error":{"type":"FreeUsageLimitError",...}}`; `provider-error.ts` maps that type into
// `QuotaExceeded` (see `QUOTA_CODES`). Matching the text rather than one exact spelling also
// covers the human message ("Free usage limit reached.") that reaches `reason.message`.
const freeLimit = (error: AIError) => {
  if (error.reason._tag !== "QuotaExceeded") return false
  const text = `${error.reason.body ?? ""}\n${error.reason.message ?? ""}`.toLowerCase()
  return text.includes("freeusagelimit") || text.includes("free usage limit")
}

// A quota refusal is safe to repeat only when the provider answered before it ran the request.
// The free-limit error is a 429 (OpenCode Zen may use 402); anything else is treated as unsafe.
const preDelivery = (error: AIError) =>
  error.reason._tag === "QuotaExceeded" &&
  (error.reason.http?.status === 429 || error.reason.http?.status === 402)

/** Called when the free-limit window is spent and the provider's error is about to surface. */
export type BlockedObserver = () => Effect.Effect<void>

export const policy = (onBlocked?: BlockedObserver) =>
  Effect.gen(function* () {
    const step = yield* Schedule.toStep(schedule)
    const unreachable = yield* Schedule.toStep(unreachableSchedule)
    let attempt = 1
    let timeouts = 0
    return (input: Input) =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        if (freeLimit(input.cause)) {
          // The retry repeats a call the provider may already have run, so only a pre-delivery
          // refusal is allowed here; a 5xx or a cut stream keeps the general allowance instead.
          if (!input.retry && !preDelivery(input.cause)) return undefined
          if (attempt >= FREE_LIMIT_RETRIES) {
            if (!blockedNotified && onBlocked) {
              blockedNotified = true
              yield* onBlocked()
            }
            return undefined
          }
          attempt++
          blockedNotified = false
          return { attempt, delay: freeLimitDelay(attempt), retry: true, reason: "free-limit" as const }
        }
        // Unreachable failures don't spend the general allowance, so a flaky link that also drops streams keeps it.
        const next = yield* (input.retry && isUnreachable(input.cause) ? unreachable : step)(now, input).pipe(
          Pull.catchDone(() => Effect.succeed(undefined)),
        )
        if (!next) return undefined
        const [, duration] = next
        attempt++
        if (input.cause.reason._tag === "Transport" && input.cause.reason.code === "Timeout") timeouts++
        return {
          attempt,
          delay: Math.ceil(Duration.toMillis(duration)),
          retry: input.retry && timeouts <= MAX_TIMEOUT_RETRIES,
          // A hop is about to move the egress, so the pause is worth naming.
          ...(networkScoped(input.cause) ? { reason: "network" as const } : {}),
        }
      })
  })

/** Retry a buffered model call from scratch; failed attempts never contribute to its returned output. */
export const retry = <A, R>(effect: Effect.Effect<A, AIError, R>) =>
  Effect.gen(function* () {
    const decide = yield* policy()
    while (true) {
      const result = yield* Effect.result(effect)
      if (result._tag === "Success") return result.success
      const decision = yield* decide({ cause: result.failure, retry: result.failure.isRetryable })
      if (!decision?.retry) return yield* result.failure
      yield* Effect.sleep(Duration.millis(decision.delay))
    }
  })

// One-shot generations (stateless text, images, decisions) can be billed per attempt, so they retry only failures
// the provider never ran, a few times, with the same backoff and retry-after handling.
const ONE_SHOT_RETRIES = 3
// Only codes that fail before a connection exists: a dropped interface or route can also fail a response already being read.
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"])

const notRun = (error: AIError) => {
  // v2.4.3 already honours the provider's x-should-retry header through retryHint (and only for a failed
  // response, so a dropped stream on a 200 says nothing). The older fork's raw header read is obsolete
  // here and would replay a call that already ran; it is deliberately not ported.
  if (error.retryHint !== undefined) return error.retryHint
  const reason = error.reason
  if (reason._tag === "RateLimit") return true
  if (reason._tag === "ProviderInternal") return reason.http?.status === 503 || reason.http?.status === 529
  if (reason._tag === "Transport")
    return reason.delivery === "not-sent" || (reason.code !== undefined && NOT_SENT_CODES.has(reason.code))
  return false
}

/** Retry a one-shot call only when the provider clearly didn't run it: rate limits, overload, unreachable hosts. */
export const retryOneShot = <A, R>(effect: Effect.Effect<A, AIError, R>) =>
  Effect.gen(function* () {
    const decide = yield* policy()
    let retries = 0
    while (true) {
      const result = yield* Effect.result(effect)
      if (result._tag === "Success") return result.success
      const decision = yield* decide({ cause: result.failure, retry: notRun(result.failure) })
      if (!decision?.retry || retries++ >= ONE_SHOT_RETRIES) return yield* result.failure
      yield* Effect.sleep(Duration.millis(decision.delay))
    }
  })
