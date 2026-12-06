import { Effect, Stream } from "effect"
import { define } from "@opencode/plugin/effect/plugin"
import { Money } from "@opencode/schema/money"
import type { ConfigCombo } from "@opencode/schema/config/combo"
import { Combo } from "../../combo.js"
import { Config } from "../../config.js"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"

// TJK: a combo is a virtual provider whose id is `combo` and whose one model per combo is named after it.
// The runner intercepts a combo before any request reaches `settings.baseURL` (see the combo branch in
// session/runner/llm.ts), so the endpoint below only has to make the provider resolvable.

const ID = Provider.ID.make("combo")
const PACKAGE = "@opencode/ai/providers/openai-compatible"
const DEFAULT_LIMIT = { context: 200_000, output: 32_000 }
const DEFAULT_CAPABILITIES = { tools: true, input: ["text"] as const, output: ["text"] as const }

const zeroCost = [
  {
    input: Money.USDPerMillionTokens.zero,
    output: Money.USDPerMillionTokens.zero,
    cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
  },
]

const spec = (combo: ConfigCombo.Info, members: readonly Model.Info[]): Model.Info => ({
  ...Model.Info.default(ID, Model.ID.make(combo.name)),
  name: combo.name,
  // A zero price is what puts a combo in the free picker when every member is free too. A combo with a paid
  // member keeps this price and the free picker leaves it out, matching how a paid model is hidden there.
  cost: zeroCost,
  limit: members.length === 0 ? DEFAULT_LIMIT : Combo.aggregateLimit(members),
  capabilities: members.length === 0 ? DEFAULT_CAPABILITIES : Combo.aggregateCapabilities(members),
})

export const ComboProviderPlugin = define({
  id: "opencode.provider.combo",
  effect: Effect.fn(function* (ctx) {
    const config = yield* Config.Service
    // The transform is synchronous, so it publishes this snapshot and the refresh below keeps it current.
    const published: { models: readonly Model.Info[] } = { models: [] }
    const read = Effect.gen(function* () {
      const models = yield* Model.Service
      const combos = Combo.definitions(yield* config.entries())
      published.models = yield* Effect.forEach(combos, (combo) =>
        Effect.gen(function* () {
          const found = (yield* Effect.forEach(Combo.refs(combo), (ref) => models.get(ref.providerID, ref.id))).filter(
            (member): member is Model.Info => member !== undefined,
          )
          return spec(combo, found)
        }),
      )
    })
    yield* read

    yield* ctx.provider.transform((providers) => {
      const models = published.models
      // No combo means no model to offer, so the provider is registered but held out of the picker.
      const info = {
        id: ID,
        name: "Combo",
        activation: models.length === 0 ? ("disabled" as const) : ("enabled" as const),
        package: PACKAGE,
        settings: { baseURL: "http://127.0.0.1:0", apiKey: "combo" },
      }
      const existing = providers.get(ID)
      if (!existing) {
        providers.add({ info, models })
        return
      }
      providers.update(ID, (provider) => {
        provider.name = info.name
        provider.activation = info.activation
        provider.package = info.package
        provider.settings = info.settings
      })
      providers.models.set(ID, models)
    })

    // A combo edited in config shows up in the picker without a restart.
    yield* config.changes().pipe(
      Stream.runForEach(() => read.pipe(Effect.andThen(ctx.provider.reload()))),
      Effect.forkScoped({ startImmediately: false }),
    )
  }),
})