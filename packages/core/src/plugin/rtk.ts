export * as RTKPlugin from "./rtk.js"

import { define } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect } from "effect"
import { Config } from "../config.js"
import { compressToolOutput } from "../rtk/index.js"
import { normalizeContent } from "../tool/runtime.js"

// RTK: a captured command's output runs through the compression pipeline before it enters the
// transcript, and the "run commands through rtk" instruction can be offered when asked. Both are off by
// default; the settings dialog turns them on.

const INSTRUCTION = [
  "# RTK",
  "Run shell commands through rtk so their output stays token-optimized: prefer `rtk <command>` (rtk git status, rtk ls, rtk grep, ...) over the bare command.",
  "rtk passes anything it does not filter through unchanged.",
  "If a condensed result looks truncated or wrong, re-run that command as `rtk bypass <command>`.",
].join("\n")

export const Plugins = [
  define({
    id: "opencode.rtk",
    effect: Effect.fn("RTKPlugin")(function* (ctx) {
      const config = yield* Config.Service

      const instruction = (event: SessionHooks["context"]) =>
        Effect.gen(function* () {
          if (!(Config.latest(yield* config.entries(), "rtk_instruction") ?? false)) return
          const system = event.system[0]
          if (!system) return
          event.system[0] = { ...system, text: system.text + "\n\n" + INSTRUCTION }
        }).pipe(Effect.catch(() => Effect.void))

      yield* ctx.session.hook("context", instruction)
      yield* ctx.session.hook("compaction", instruction)
      yield* ctx.session.hook("generate", instruction)

      yield* ctx.tool.hook("execute.after", (event) =>
        Effect.gen(function* () {
          if (event.status !== "completed") return
          if (!(Config.latest(yield* config.entries(), "rtk_compress") ?? false)) return
          event.result = {
            ...event.result,
            content: normalizeContent(event.result.content, event.result.output).map((part) =>
              part.type === "text" ? { ...part, text: compressToolOutput(part.text, event.tool) } : part,
            ),
          }
        }).pipe(Effect.catch(() => Effect.void)),
      )
    }),
  }),
]