export * as PromptModesPlugin from "./prompt-modes.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { Config } from "../config.js"
import { CAVEMAN_PROMPTS } from "./system-prompt/caveman.js"
import { PONYTAIL_PROMPTS } from "./system-prompt/ponytail.js"

// Append one prompt block to the main system part. A muted mode reads undefined and changes nothing, so
// an off setting leaves the prompt byte-for-byte as it was.
const append = (event: SessionHooks["context"], text: string | undefined) => {
  if (text === undefined || text.length === 0) return
  const system = event.system[0]
  if (!system) return
  event.system[0] = { ...system, text: system.text + "\n\n" + text }
}

export const Plugin = define({
  id: "opencode.prompt.modes",
  effect: Effect.fn("PromptModesPlugin")(function* (ctx) {
    const config = yield* Config.Service
    const hook = (event: SessionHooks["context"]) =>
      Effect.gen(function* () {
        const entries = yield* config.entries()
        append(event, CAVEMAN_PROMPTS[Config.latest(entries, "caveman") ?? "off"])
        append(event, PONYTAIL_PROMPTS[Config.latest(entries, "ponytail") ?? "off"])
      }).pipe(Effect.catch(() => Effect.void))
    yield* ctx.session.hook("context", hook)
    yield* ctx.session.hook("compaction", hook)
    yield* ctx.session.hook("generate", hook)
  }),
})