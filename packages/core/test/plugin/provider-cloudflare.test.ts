import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { CloudflareLanePlugin } from "@opencode/core/plugin/provider/cloudflare"
import { cloudflareCredentials, withoutDeadTokens } from "@opencode/core/plugin/provider/tjk-cf-health"
import { Provider } from "@opencode/core/provider"
import { withEnv } from "../fixture/env"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const providerID = Provider.ID.make("cloudflare")
const QWEN = Model.ID.make("@cf/qwen/qwen3.8-27b")
const GEMMA = Model.ID.make("@cf/google/gemma-4-26b-a4b-it")

const dir = mkdtempSync(join(tmpdir(), "tjk-cf-lane-"))
const withoutCloudflare = join(dir, "no-cloudflare.txt")
const withCloudflare = join(dir, "with-cloudflare.txt")
writeFileSync(withoutCloudflare, "thk key-1\n")
writeFileSync(withCloudflare, "thk key-1\ncf acct-a cfut_a\n")

const addPlugin = Effect.fn(function* () {
  const plugin = yield* Plugin.Service
  const host = yield* PluginHost.make(plugin, "test")
  yield* CloudflareLanePlugin.effect(host)
})

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected value")
  return value
}

describe("CloudflareLanePlugin", () => {
  it.effect("publishes the two free Workers AI models, priced at zero, named for this lane", () =>
    withEnv({ OPENCODE_TJK_POOL: withCloudflare }, () =>
      Effect.gen(function* () {
        const providers = yield* Provider.Service
        const models = yield* Model.Service
        yield* addPlugin()

        expect(required(yield* providers.get(providerID))).toMatchObject({
          name: "Cloudflare",
          activation: "enabled",
          settings: { baseURL: "https://api.cloudflare.com/client/v4/accounts/acct-a/ai/v1" },
        })

        const qwen = required(yield* models.get(providerID, QWEN))
        const gemma = required(yield* models.get(providerID, GEMMA))
        expect(qwen.name).toBe("CF-Qwen3.8-27B")
        expect(gemma.name).toBe("CF-Gemma-4-26B-A4B")
        // The free picker lists a model only when its cost is non-empty and zero everywhere. See
        // isFreeModel in packages/tui/src/component/model-options.tsx.
        expect(qwen.cost.length).toBeGreaterThan(0)
        expect(qwen.cost.every((cost) => cost.input === 0 && cost.output === 0)).toBe(true)
        expect(gemma.cost.every((cost) => cost.input === 0 && cost.output === 0)).toBe(true)
        // The context window is copied from Cloudflare own catalogue entry for the same id.
        expect(qwen.limit.context).toBeGreaterThan(0)
        expect(gemma.limit.context).toBeGreaterThan(0)

        // Exactly these two, none of the priced catalogue that Cloudflare publishes under its own provider.
        const published = (yield* models.available()).filter((model) => model.providerID === providerID)
        expect(published.map((model) => model.modelID).sort()).toEqual([
          Model.ID.make("@cf/google/gemma-4-26b-a4b-it"),
          Model.ID.make("@cf/qwen/qwen3.8-27b"),
        ])
      }),
    ),
  )

  test("reads Cloudflare credentials from the pool and from the registrar dump", () => {
    expect(cloudflareCredentials("thk key-1\ncf acct-a cfut_a\nme@x|cfut_b|acct-b\n")).toEqual([
      { accountId: "acct-a", token: "cfut_a" },
      { accountId: "acct-b", token: "cfut_b" },
    ])
  })

  test("drops every line whose token is dead and keeps the rest", () => {
    const dead = new Set(["cfut_a"])
    expect(withoutDeadTokens("thk key-1\ncf acct-a cfut_a\ncf acct-b cfut_b\n", dead)).toBe(
      "thk key-1\ncf acct-b cfut_b\n",
    )
    expect(withoutDeadTokens("me@x|cfut_a|acct-a\nme@y|cfut_b|acct-b\n", dead)).toBe("me@y|cfut_b|acct-b\n")
  })

  it.effect("holds both models back while the pool has no cloudflare credential", () =>
    withEnv({ OPENCODE_TJK_POOL: withoutCloudflare }, () =>
      Effect.gen(function* () {
        const models = yield* Model.Service
        yield* addPlugin()
        expect(yield* models.get(providerID, QWEN)).toBeUndefined()
        expect(yield* models.get(providerID, GEMMA)).toBeUndefined()
        expect((yield* models.available()).filter((model) => model.providerID === providerID)).toEqual([])
      }),
    ),
  )
})
