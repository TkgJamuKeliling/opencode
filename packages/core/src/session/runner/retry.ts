export * as SessionRunnerRetry from "./retry.js"

import { AIError } from "@opencode/ai/effect"
import { Agent } from "@opencode/schema/agent"
import { Model } from "@opencode/schema/model"
import { SessionError } from "@opencode/schema/session-error"
import { Clock, Duration, Effect } from "effect"
import { Bus } from "../../bus.js"
import { ModelRetry } from "../../model-retry.js"
import type { PluginHooks } from "../../plugin/hooks.js"
import { TuiEvent } from "@opencode/schema/tui-event"
import { SessionEvent } from "../event.js"
import { SessionMessage } from "../message.js"
import { SessionSchema } from "../schema.js"

interface Input {
  readonly cause: AIError
  readonly error: SessionError.Error
  readonly agent: Agent.ID
  readonly model: Model.Ref
  readonly hook: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  readonly retry: boolean
}

export interface Decision {
  readonly retry: true
  readonly attempt: number
  readonly delay: number
  /** Why the call is being repeated, when the caller should say so out loud. */
  readonly reason?: "free-limit" | "network"
}

export const policy = (sessionID: SessionSchema.ID, onBlocked?: ModelRetry.BlockedObserver) =>
  Effect.gen(function* () {
    const decide = yield* ModelRetry.policy(onBlocked)
    return (input: Input) =>
      Effect.gen(function* () {
        const next = yield* decide(input)
        if (!next) return { retry: false as const }
        const event: PluginHooks.Domains["session"]["retry"] = {
          sessionID,
          agent: input.agent,
          model: input.model,
          error: input.error,
          attempt: next.attempt,
          decision: next.retry ? { retry: true, delay: next.delay } : { retry: false },
        }
        yield* input.hook(event)
        if (!event.decision.retry) return event.decision
        const normalized =
          Number.isFinite(event.decision.delay) && event.decision.delay >= 0
            ? Math.ceil(event.decision.delay)
            : next.delay
        return {
          retry: true as const,
          attempt: next.attempt,
          delay: normalized,
          ...(next.reason === undefined ? {} : { reason: next.reason }),
        }
      })
  })

export const make = (bus: Bus.Interface, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const decide = yield* policy(
      sessionID,
      () =>
        bus
          .publish(TuiEvent.ToastShow, {
            title: "Network",
            message:
              "The free tier is rate-limiting this key. Waited about two minutes; the provider's quota error will be shown.",
            variant: "warning",
            duration: 10_000,
          })
          .pipe(Effect.asVoid),
    )
    const wait = (input: {
      readonly decision: Decision
      readonly assistantMessageID: SessionMessage.ID
      readonly error: SessionError.Error
    }) =>
      Effect.gen(function* () {
        const scheduled = yield* Clock.currentTimeMillis
        yield* bus.publish(SessionEvent.RetryScheduled, {
          sessionID,
          assistantMessageID: input.assistantMessageID,
          attempt: input.decision.attempt,
          at: scheduled + input.decision.delay,
          error: input.error,
        })
        const remaining = Math.max(0, scheduled + input.decision.delay - (yield* Clock.currentTimeMillis))
        // A free-tier refusal is silent otherwise: the step retries behind the prompt for up to two
        // minutes and the provider's own message only appears after the allowance is spent. Say it now,
        // in the same footer notice the hop uses, and let the retry start clear it.
        if (input.decision.reason === "free-limit")
          yield* bus
            .publish(TuiEvent.ToastShow, {
              title: "Free tier",
              message: "Free usage limit reached — retrying. Switch models if it keeps failing.",
              variant: "warning",
              duration: Math.max(1, Math.ceil(input.decision.delay) + 1_000),
              placement: "footer",
            })
            .pipe(Effect.asVoid)
        // A network refusal is answered by a hop, and the hop runs inside the next attempt, so this
        // notice covers it too rather than only the short scheduled gap before it.
        const hop = input.decision.reason === "network"
        if (hop)
          yield* bus
            .publish(TuiEvent.ToastShow, {
              title: "Network",
              message: "Rotating network — retrying on a fresh connection.",
              variant: "warning",
              duration: Math.max(1, Math.ceil(input.decision.delay) + 20_000),
              placement: "footer",
            })
            .pipe(Effect.asVoid)
        const clear = bus.publish(TuiEvent.ToastDismiss, {}).pipe(Effect.asVoid)
        // An interrupt (Esc) cuts this wait short and never reaches the line below, which used to leave
        // the notice sitting above an idle prompt. Clear it on the way out, however the wait ends.
        yield* Effect.sleep(Duration.millis(remaining)).pipe(Effect.onInterrupt(() => clear))
        // The warning only explains the pause. The retry starts now, so a notice from a failed hop
        // must not sit above the prompt while the request is already running again. A hop notice is
        // the exception: the hop is what the retry is about to run, so it is left to expire.
        if (!hop) yield* clear
      })
    return { decide, wait }
  })
