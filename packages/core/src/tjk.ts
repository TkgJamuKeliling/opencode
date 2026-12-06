export * as TJK from "./tjk.js"

declare const OPENCODE_CHANNEL: string
declare const OPENCODE_TJK_GUARD: boolean

// The channels that ship unguarded however they are built. `tjk` is unguarded by its recipe; `hop` is
// named here so a hop binary never enforces the guard, even when built with `TJK_GUARD=on`.
const UNGUARDED = new Set(["hop"])
const CHANNEL = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "tjk"

/**
 * Upstream permission machinery (`true`) or this fork's unguarded behaviour (`false`).
 *
 * `bun build` defines `OPENCODE_TJK_GUARD` from `TJK_GUARD=on`, so it is baked into the binary: a guarded
 * and an unguarded build are separate programs, never one program with a runtime switch. Without the
 * define — `bun test`, `bun dev` — it falls back to the unguarded build, and a channel in `UNGUARDED` is
 * unguarded whatever the flag says.
 */
export const guardEnabled =
  UNGUARDED.has(CHANNEL) ? false : typeof OPENCODE_TJK_GUARD === "boolean" ? OPENCODE_TJK_GUARD : false