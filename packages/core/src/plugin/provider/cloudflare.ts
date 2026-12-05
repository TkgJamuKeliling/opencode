import { Effect } from "effect"
import { readFileSync } from "node:fs"
import { define } from "@opencode/plugin/effect/plugin"
import { Money } from "@opencode/schema/money"
import { Model } from "../../model.js"
import { ModelsDev } from "../../models-dev.js"
import { Provider } from "../../provider.js"
import { startCfHealth } from "./tjk-cf-health.js"
import { poolFile, startRefresh } from "./tjk-model-refresh.js"

// TJK: the Cloudflare lane. Workers AI keeps the account id in the request path, so a provider can only
// name one account endpoint. The lane (tjk-lane) rewrites the account id and the bearer of every request
// from the `cf` credential pool, so the base URL below only makes the provider reachable - a pool of
// farmed accounts is what keeps the models answering, because "free" here is a daily quota per account
// rather than a price.
const ID = Provider.ID.make("cloudflare")
const PACKAGE = "@opencode/ai/providers/openai-compatible"
// The catalogue entry these models come from: Cloudflare own provider carries their context and output
// limits. This lane copies those and prices them at zero, which is what puts them in the free picker.
const CATALOG = Provider.ID.make("cloudflare-workers-ai")

// Exactly two models, both inside the Workers AI free plan. Everything else Cloudflare publishes is
// either priced (so the free picker leaves it out) or needs the paid plan.
const OFFERED = [
  { id: Model.ID.make("@cf/qwen/qwen3.8-27b"), name: "CF-Qwen3.8-27B" },
  { id: Model.ID.make("@cf/google/gemma-4-26b-a4b-it"), name: "CF-Gemma-4-26B-A4B" },
]

const workersEndpoint = (accountId: string) =>
  `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/v1`

// The `cf` lines of the pool: `<accountId> <token>`, one per farmed Cloudflare account.
const pooledCloudflare = () => {
  try {
    return readFileSync(poolFile(), "utf8")
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .flatMap((parts) =>
        parts[0] === "cf" && parts[1] !== undefined && parts[2] !== undefined
          ? [{ accountId: parts[1], token: parts[2] }]
          : [],
      )
  } catch {
    return []
  }
}

const limitsOf = (catalog: readonly ModelsDev.Snapshot[]) =>
  new Map(
    (catalog.find((entry) => entry.info.id === CATALOG)?.models ?? []).map((model) => [model.id, model.limit]),
  )

const spec = (offered: (typeof OFFERED)[number], limit: Model.Info["limit"] | undefined): Model.Info => ({
  ...Model.Info.default(ID, offered.id),
  name: offered.name,
  // A zero price is what makes the free picker list it (see isFreeModel); the numbers Cloudflare publishes
  // for the same id are priced, so only its context and output windows are copied here.
  cost: [
    {
      input: Money.USDPerMillionTokens.zero,
      output: Money.USDPerMillionTokens.zero,
      cache: { read: Money.USDPerMillionTokens.zero, write: Money.USDPerMillionTokens.zero },
    },
  ],
  limit: limit ?? { context: 200_000, output: 32_000 },
})

export const CloudflareLanePlugin = define({
  id: "opencode.provider.cloudflare-lane",
  effect: Effect.fn(function* (ctx) {
    // What the transform publishes: the transform is synchronous, so it reads this snapshot rather than
    // the catalogue or the pool file, and the refresh below keeps it current.
    const published: { accountId?: string; models: readonly Model.Info[] } = { models: [] }
    const read = Effect.gen(function* () {
      const modelsDev = yield* ModelsDev.Service
      const accountId = pooledCloudflare()[0]?.accountId
      const catalog = yield* modelsDev.get()
      published.accountId = accountId
      published.models =
        accountId === undefined ? [] : OFFERED.map((offered) => spec(offered, limitsOf(catalog).get(offered.id)))
    })
    yield* read

    yield* ctx.provider.transform((providers) => {
      const models = published.models
      const accountId = published.accountId
      // With no pooled account there is no endpoint to reach and no model to offer, so the provider is
      // registered but held out of the picker instead of pointing at nothing.
      const info = {
        id: ID,
        name: "Cloudflare",
        activation: accountId === undefined ? ("disabled" as const) : ("enabled" as const),
        package: PACKAGE,
        settings:
          accountId === undefined
            ? { apiKey: "pool" }
            : { baseURL: workersEndpoint(accountId), apiKey: "pool" },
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

    yield* startRefresh({ refresh: read, reload: ctx.provider.reload() })

    // The pool can hold accounts Cloudflare has since deactivated (its token still verifies as active,
    // but the account API answers 9109 and Workers AI refuses). Sweep them so the published models follow
    // the pool: a dead key is dropped, and a pool emptied of them stops offering Cloudflare at all.
    yield* startCfHealth({ reload: read.pipe(Effect.andThen(ctx.provider.reload())) })
  }),
})
