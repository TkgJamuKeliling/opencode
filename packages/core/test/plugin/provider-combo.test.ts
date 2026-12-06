import { describe, expect } from "bun:test"
import { Effect, Schema } from "effect"
import { Config } from "@opencode/core/config"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { ComboProviderPlugin } from "@opencode/core/plugin/provider/combo"
import { Provider } from "@opencode/core/provider"
import { Document, Info } from "@opencode/schema/config"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const providerID = Provider.ID.make("combo")
const DUO = Model.ID.make("duo")

// Decode the combo config as a config file does, so string members like "fake/one" are accepted.
const withCombos = (...combos: ReadonlyArray<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const config = yield* Config.Test
    yield* config.setEntries([new Document({ type: "document", info: Schema.decodeUnknownSync(Info)({ combo: combos }) })])
  })

const addPlugin = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* ComboProviderPlugin.effect(host)
})

const required = <T,>(value: T | undefined): T => {
  if (value === undefined) throw new Error("Expected value")
  return value
}

describe("ComboProviderPlugin", () => {
  it.effect("holds the provider back while no combo is defined", () =>
    Effect.gen(function* () {
      const providers = yield* Provider.Service
      const models = yield* Model.Service
      yield* addPlugin()

      expect(required(yield* providers.get(providerID)).activation).toBe("disabled")
      expect(yield* models.get(providerID, DUO)).toBeUndefined()
    }),
  )

  it.effect("publishes one zero-priced model per combo", () =>
    Effect.gen(function* () {
      const providers = yield* Provider.Service
      const models = yield* Model.Service
      yield* withCombos({ name: "duo", models: ["fake/one", "fake/two"] })
      yield* addPlugin()

      expect(required(yield* providers.get(providerID)).activation).toBe("enabled")
      const duo = required(yield* models.get(providerID, DUO))
      expect(duo.name).toBe("duo")
      // The free picker lists a model only when its cost is non-empty and zero everywhere.
      expect(duo.cost.length).toBeGreaterThan(0)
      expect(duo.cost.every((cost) => cost.input === 0 && cost.output === 0)).toBe(true)
    }),
  )
})