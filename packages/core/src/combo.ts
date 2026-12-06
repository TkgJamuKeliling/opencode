export * as Combo from "./combo.js"

import type { Entry } from "@opencode/schema/config"
import type { ConfigCombo } from "@opencode/schema/config/combo"
import { Config } from "./config.js"
import { Model } from "./model.js"

/** Every combo the config declares, in config order. */
export const definitions = (entries: readonly Entry[]) => Config.latest(entries, "combo") ?? []

export const find = (entries: readonly Entry[], name: string) =>
  definitions(entries).find((combo) => combo.name === name)

export const refs = (combo: ConfigCombo.Info) =>
  combo.models.map((selection) =>
    Model.Ref.make({
      providerID: selection.providerID,
      id: selection.model,
      ...(selection.variant === undefined ? {} : { variant: selection.variant }),
    }),
  )

// Which member each combo opens on, in memory. `turn` is the identity of the assistant turn: a call for
// the same turn reads the same order, and only the first call of a new turn moves the rotation, so the
// prompt cache is not broken mid-turn (see the plan's D9).
const rotation = new Map<string, { index: number; served: number; turn: string }>()

/** Member refs in the order to try them, the first being the one this turn opens on. */
export const order = (combo: ConfigCombo.Info, turn: string) => {
  const list = refs(combo)
  if (list.length <= 1 || combo.rotate === false) return list
  const sticky = Math.max(1, combo.sticky ?? 1)
  const start = (() => {
    const state = rotation.get(combo.name)
    if (state !== undefined && state.turn === turn) return state.index
    if (state === undefined) {
      rotation.set(combo.name, { index: 0, served: 1, turn })
      return 0
    }
    const served = state.served + 1
    const index = served > sticky ? (state.index + 1) % list.length : state.index
    rotation.set(combo.name, { index, served: served > sticky ? 1 : served, turn })
    return index
  })()
  return [...list.slice(start), ...list.slice(0, start)]
}

interface Limits {
  readonly limit: { readonly context: number; readonly output: number }
}
interface Capabilities {
  readonly capabilities: {
    readonly tools: boolean
    readonly input: ReadonlyArray<string>
    readonly output?: ReadonlyArray<string>
  }
}

/** A combo's window is the smallest member's, and its output the largest. */
export const aggregateLimit = (members: readonly Limits[]) =>
  members.reduce<{ context: number; output: number }>(
    (acc, member) => ({
      context: Math.min(acc.context, member.limit.context),
      output: Math.max(acc.output, member.limit.output),
    }),
    { context: Number.POSITIVE_INFINITY, output: 0 },
  )

/** A combo takes tools when any member does, and every modality any member reads or writes. */
export const aggregateCapabilities = (members: readonly Capabilities[]) => {
  const input = new Set<string>(["text"])
  const output = new Set<string>(["text"])
  let tools = false
  for (const member of members) {
    if (member.capabilities.tools) tools = true
    for (const modality of member.capabilities.input) input.add(modality)
    for (const modality of member.capabilities.output ?? []) output.add(modality)
  }
  return { tools, input: [...input], output: [...output] }
}