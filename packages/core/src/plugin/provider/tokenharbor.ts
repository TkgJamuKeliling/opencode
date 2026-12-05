import { readFileSync } from "node:fs"
import { Effect, Schema } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { define } from "@opencode/plugin/effect/plugin"
import { Integration } from "@opencode/schema/integration"
import { Model } from "../../model.js"
import { Provider } from "../../provider.js"
import { poolFile, startRefresh } from "./tjk-model-refresh.js"

// TJK: TokenHarbor is the upstream the farmed credentials belong to. The shared catalog carries an
// entry for it, but on `auto` activation behind an integration, which is invisible until a key is
// connected by hand - so this plugin publishes the provider itself, enabled, off the pool. It also
// publishes the free models so the model picker and `provider.connect` list them.
// The catalogue is read live from the provider — the `:free` set rotates, so a hardcoded list would go
// stale — and only what the provider itself marks as free is published. No key is required to run:
// tjk-lane swaps a pooled one into every request to tokenharbor.ai, so the value here only marks the
// provider usable, and the same pool is used to read the catalogue.
const ID = Provider.ID.make("tokenharbor")
const BASE_URL = "https://tokenharbor.ai/v1"
const CATALOG_URL = `${BASE_URL}/models`

// Thinking levels every free model on this gateway serves. TokenHarbor forwards bodies verbatim, so
// these follow the DeepSeek wire its `:free` ids are served by (bulk-key-harvester's sibling 9router
// gates the same ids to low/high/max and sends `thinking` alongside `reasoning_effort`).
const EFFORTS = ["low", "high", "max"] as const

// Reply limits per model family. TokenHarbor publishes context but no output limit, and these are the
// figures the same upstream ids carry in 9router's verified capability table.
const OUTPUT_LIMITS: readonly [RegExp, number][] = [
  [/deepseek-v4/i, 128_000],
  [/mimo/i, 131_072],
]
const DEFAULT_OUTPUT_LIMIT = 32_000

const RemoteModel = Schema.Struct({
  id: Schema.String,
  label: Schema.String.pipe(Schema.optional),
  context_length: Schema.NullOr(Schema.Int).pipe(Schema.optional),
  covered_by_plans: Schema.Array(Schema.String).pipe(Schema.optional),
})
const Catalog = Schema.Struct({ data: Schema.Array(RemoteModel) })

// Offline fallback only, for a first run without a reachable catalogue: the free ids seen last.
const SEED = ["deepseek-v4.1-flash:free", "deepseek-v4-flash:free", "mimo-v2.6-flash:free", "mimo-v2.5:free"]

// Every farmed TokenHarbor key, so the catalogue can still be read while one is rate limited.
const pooledKeys = () => {
  try {
    return readFileSync(poolFile(), "utf8")
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .flatMap((parts) => (parts[0] === "thk" && parts[1] !== undefined ? [parts[1]] : []))
  } catch {
    return []
  }
}

const freeModels = (data: readonly (typeof RemoteModel.Type)[]) =>
  data.filter((model) => (model.covered_by_plans ?? []).length === 0)

function spec(model: typeof RemoteModel.Type) {
  const output = OUTPUT_LIMITS.find(([pattern]) => pattern.test(model.id))?.[1] ?? DEFAULT_OUTPUT_LIMIT
  return {
    ...Model.Info.default(ID, Model.ID.make(model.id)),
    // The picker lists every free model on the gateway together, and their names alone do not say which
    // ones come from here, so the label carries its own prefix.
    name: `TH-${model.label ?? model.id}`,
    limit: { context: model.context_length ?? 200_000, output },
    variants: EFFORTS.map((effort) => ({
      id: Model.VariantID.make(effort),
      settings: { reasoningEffort: effort },
      body: { thinking: { type: "enabled" } },
    })),
  }
}

const readCatalog = Effect.fn("tokenharbor.catalog")(function* (keys: readonly string[]) {
  const http = HttpClient.filterStatusOk(yield* HttpClient.HttpClient)
  return yield* Effect.forEach(
    keys.slice(0, 3),
    (key) =>
      http
        .execute(HttpClientRequest.get(CATALOG_URL).pipe(HttpClientRequest.acceptJson, HttpClientRequest.bearerToken(key)))
        .pipe(Effect.flatMap(HttpClientResponse.schemaBodyJson(Catalog)), Effect.timeout("20 seconds")),
    { concurrency: 1 },
  ).pipe(
    Effect.map((pages) => freeModels(pages.flatMap((page) => page.data))),
    Effect.orElseSucceed(() => []),
  )
})

export const TokenharborPlugin = define({
  id: "opencode.provider.tokenharbor",
  effect: Effect.fn(function* (ctx) {
    // What the transform publishes: the transform is synchronous, so it reads this snapshot rather than
    // fetching, and the refresh below re-reads the catalogue into it and reloads the provider.
    const published: { key?: string; specs: readonly Model.Info[] } = { specs: SEED.map((id) => spec({ id })) }
    const read = Effect.gen(function* () {
      const keys = pooledKeys()
      // A catalogue that cannot be read keeps the list already published, so a transient failure never
      // empties the picker; SEED only stands in before the first successful read.
      const live = yield* readCatalog(keys)
      if (live.length > 0) published.specs = live.map(spec)
      published.key = keys[0]
    })
    yield* read

    yield* ctx.provider.transform((providers) => {
      const existing = providers.get(ID)
      // The shared catalog (models.opencode.ai) carries a `tokenharbor` entry of its own now, and it lands
      // before this plugin runs, so the old early return left the provider on the catalog's `auto`
      // activation: visible in the picker only after connecting a key by hand, and with the pool's free
      // ids under the catalog's own names. Keep that inventory, publish it the way this build uses it.
      if (existing) {
        providers.update(ID, (provider) => {
          provider.name = "TokenHarbor"
          // `enabled` keeps the provider usable without an integration connection; the pooled key is
          // injected per request, so there is nothing for the user to connect first.
          provider.activation = "enabled"
          provider.settings = { ...provider.settings, baseURL: BASE_URL, apiKey: published.key ?? "pool" }
        })
        const merged = new Map(existing.models)
        for (const model of published.specs) {
          const current = merged.get(model.id)
          // A catalog entry for the same id already carries its settings, variants and limits, so only the
          // name is rewritten - it is what tells the pool's free ids apart in the picker. An id the catalog
          // does not know yet arrives as this plugin's full spec.
          merged.set(model.id, current ? { ...current, name: model.name } : model)
        }
        providers.models.set(ID, [...merged.values()])
        return
      }
      providers.add({
        info: {
          id: ID,
          name: "TokenHarbor",
          activation: "enabled",
          // Bundled entrypoints are named raw; the `aisdk:` prefix is only for npm AI SDK packages and
          // sends this one to the npm installer, which cannot read a scope with extra path segments.
          package: "@opencode/ai/providers/openai-compatible",
          settings: { baseURL: BASE_URL, apiKey: published.key ?? "pool" },
        },
        models: published.specs,
      })
    })

    yield* ctx.integration.transform((integrations) => {
      integrations.update(Integration.ID.make(ID), (integration) => {
        integration.name = "TokenHarbor"
      })
      integrations.method.update({ integrationID: Integration.ID.make(ID), method: { type: "key" } })
    })

    yield* startRefresh({ refresh: read, reload: ctx.provider.reload() })
  }),
})
