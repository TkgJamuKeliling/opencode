import { SystemPart } from "@opencode/ai/effect"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { PromptModesPlugin } from "@opencode/core/plugin/prompt-modes"
import { CAVEMAN_LEVELS, CAVEMAN_PROMPTS } from "@opencode/core/plugin/system-prompt/caveman"
import { PONYTAIL_LEVELS, PONYTAIL_PROMPTS } from "@opencode/core/plugin/system-prompt/ponytail"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Document, Info } from "@opencode/schema/config"
import { Model } from "@opencode/schema/model"
import { expect, test } from "bun:test"
import { Effect } from "effect"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

test("off carries no block and every other level has one", () => {
  for (const level of CAVEMAN_LEVELS) expect(CAVEMAN_PROMPTS[level] === undefined).toBe(level === "off")
  for (const level of PONYTAIL_LEVELS) expect(PONYTAIL_PROMPTS[level] === undefined).toBe(level === "off")
  expect(CAVEMAN_PROMPTS.ultra).toContain("ultra-terse")
  expect(CAVEMAN_PROMPTS["wenyan-ultra"]).toContain("文言文")
  expect(PONYTAIL_PROMPTS.full).toContain("ladder enforced")
})

const context = (): SessionHooks["context"] => ({
  sessionID: Session.ID.make("ses_prompt_modes"),
  agent: Agent.ID.make("build"),
  model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("test-model") }),
  system: [SystemPart.make("Base prompt")],
  messages: [],
  tools: {},
  options: {},
})

const layer = (info: ConstructorParameters<typeof Info>[0]) =>
  makePluginTestLayer(undefined, undefined, [
    Config.node.replace(Config.testLayer([new Document({ type: "document", info: new Info(info) })])),
  ])

const run = () =>
  Effect.gen(function* () {
    const hooks = yield* PluginHooks.Service
    const plugins = yield* Plugin.Service
    const pluginHost = yield* PluginHost.make(plugins, "test")
    yield* PromptModesPlugin.Plugin.effect(pluginHost)
    const event = context()
    yield* hooks.trigger("session", "context", event)
    return event.system.map((part) => part.text).join("\n")
  })

testEffect(layer({ caveman: "off", ponytail: "off" })).effect("leaves the prompt alone when both are off", () =>
  run().pipe(Effect.map((text) => expect(text).toBe("Base prompt"))),
)

testEffect(layer({ caveman: "ultra" })).effect("appends the caveman block at its level", () =>
  run().pipe(
    Effect.map((text) => {
      expect(text).toContain("Base prompt")
      expect(text).toContain("ultra-terse")
    }),
  ),
)

testEffect(layer({ ponytail: "full" })).effect("appends the ponytail block at its level", () =>
  run().pipe(Effect.map((text) => expect(text).toContain("ladder enforced"))),
)

testEffect(layer({ caveman: "lite", ponytail: "ultra" })).effect("appends both, caveman first", () =>
  run().pipe(
    Effect.map((text) => {
      expect(text.indexOf("Respond tersely")).toBeGreaterThan(0)
      expect(text.indexOf("YAGNI extremist")).toBeGreaterThan(text.indexOf("Respond tersely"))
    }),
  ),
)