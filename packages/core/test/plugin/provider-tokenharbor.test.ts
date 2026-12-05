import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LayerNodePlatform } from "@opencode/util/effect/app-node-platform"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { TokenharborPlugin } from "@opencode/core/plugin/provider/tokenharbor"
import { Provider } from "@opencode/core/provider"
import { withEnv } from "../fixture/env"
import { testEffect } from "../lib/effect"
import { makePluginTestLayer } from "./fixture"

const providerID = Provider.ID.make("tokenharbor")

const dir = mkdtempSync(join(tmpdir(), "tjk-th-lane-"))
const poolFile = join(dir, "pool.txt")
writeFileSync(poolFile, "thk key-1\n")

const catalog = (body: unknown, status = 200) =>
  HttpClient.make((request) =>
    Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }),
      ),
    ),
  )

// The catalogue is read live through the process client, so a test points that client at a stub. A model
// the gateway wants money for carries a non-empty covered_by_plans; a free one leaves it empty.
const layerWithCatalog = (client: HttpClient.HttpClient) =>
  makePluginTestLayer(undefined, undefined, [
    LayerNodePlatform.httpClient.replace(Layer.succeed(HttpClient.HttpClient, client)),
  ])

const FREE = { id: "mimo-v2.5:free", label: "MiMo V2.5", context_length: 131_072, covered_by_plans: [] }
const PAID = { id: "gpt-oss-120b", label: "GPT-OSS 120B", context_length: 131_072, covered_by_plans: ["pro"] }

const run = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  return yield* TokenharborPlugin.effect(host)
})

describe("TokenharborPlugin", () => {
  testEffect(layerWithCatalog(catalog({ data: [FREE, PAID] }))).effect(
    "publishes only the free models of the live catalogue, under this lane name",
    () =>
      withEnv({ OPENCODE_TJK_POOL: poolFile }, () =>
        Effect.gen(function* () {
          const models = yield* Model.Service
          yield* run()
          // The free id is published with the lane prefix; the priced one is not published at all.
          expect((yield* models.get(providerID, Model.ID.make("mimo-v2.5:free")))?.name).toBe("TH-MiMo V2.5")
          expect(yield* models.get(providerID, Model.ID.make("gpt-oss-120b"))).toBeUndefined()
        }),
      ),
  )

  testEffect(layerWithCatalog(catalog({}, 500))).effect(
    "falls back to the seed ids when the catalogue cannot be read",
    () =>
      withEnv({ OPENCODE_TJK_POOL: poolFile }, () =>
        Effect.gen(function* () {
          const models = yield* Model.Service
          yield* run()
          const published = (yield* models.available())
            .filter((model) => model.providerID === providerID)
            .map((model) => model.modelID)
            .sort()
          expect(published).toEqual(
            [
              Model.ID.make("deepseek-v4-flash:free"),
              Model.ID.make("deepseek-v4.1-flash:free"),
              Model.ID.make("mimo-v2.5:free"),
              Model.ID.make("mimo-v2.6-flash:free"),
            ].sort(),
          )
        }),
      ),
  )
})
