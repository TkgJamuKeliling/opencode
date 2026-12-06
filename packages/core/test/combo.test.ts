import { Combo } from "@opencode/core/combo"
import { ConfigCombo } from "@opencode/schema/config/combo"
import { expect, test } from "bun:test"
import { Schema } from "effect"

// Decode the way config loading does, so a member written as "provider/model#variant" is accepted.
const decode = Schema.decodeUnknownSync(ConfigCombo.Info)

const combo = (patch: Record<string, unknown> = {}) =>
  decode({ name: "duo", models: ["a/one", "b/two", "c/three"], ...patch })

const ids = (refs: ReadonlyArray<{ id: string }>) => refs.map((ref) => ref.id)

test("parses each member into a model ref, variant included", () => {
  expect(ids(Combo.refs(combo()))).toEqual(["one", "two", "three"])
  const [withVariant] = Combo.refs(decode({ name: "v", models: ["a/one#high"] }))
  expect(String(withVariant!.providerID)).toBe("a")
  expect(String(withVariant!.id)).toBe("one")
  expect(String(withVariant!.variant)).toBe("high")
})

test("rotate off always opens on the first member", () => {
  const def = combo({ rotate: false })
  expect(ids(Combo.order(def, "t1"))).toEqual(["one", "two", "three"])
  expect(ids(Combo.order(def, "t2"))).toEqual(["one", "two", "three"])
})

test("rotate on sticky 1 opens on the next member each turn, stable within a turn", () => {
  const def = combo({ name: "rr1", rotate: true, sticky: 1 })
  expect(ids(Combo.order(def, "t1"))).toEqual(["one", "two", "three"])
  expect(ids(Combo.order(def, "t2"))).toEqual(["two", "three", "one"])
  expect(ids(Combo.order(def, "t3"))).toEqual(["three", "one", "two"])
  // A second call for the same turn reads the same order and does not move on.
  expect(ids(Combo.order(def, "t3"))).toEqual(["three", "one", "two"])
})

test("rotate on sticky 2 holds a member for two turns", () => {
  const def = combo({ name: "rr2", rotate: true, sticky: 2 })
  expect(ids(Combo.order(def, "t1"))).toEqual(["one", "two", "three"])
  expect(ids(Combo.order(def, "t2"))).toEqual(["one", "two", "three"])
  expect(ids(Combo.order(def, "t3"))).toEqual(["two", "three", "one"])
  expect(ids(Combo.order(def, "t4"))).toEqual(["two", "three", "one"])
})

test("aggregates limits (min context, max output) and capabilities (union)", () => {
  const members = [
    { limit: { context: 100_000, output: 8_000 }, capabilities: { tools: true, input: ["text"], output: ["text"] } },
    { limit: { context: 200_000, output: 32_000 }, capabilities: { tools: false, input: ["text", "image"], output: ["text"] } },
  ]
  expect(Combo.aggregateLimit(members)).toEqual({ context: 100_000, output: 32_000 })
  const caps = Combo.aggregateCapabilities(members)
  expect(caps.tools).toBe(true)
  expect([...caps.input].sort()).toEqual(["image", "text"])
})