export * as TJK from "./tjk.js"

declare const OPENCODE_TJK_GUARD: boolean

/**
 * Upstream permission machinery (`true`) or this fork's unguarded behaviour (`false`).
 *
 * `bun build` defines this from `TJK_GUARD=on`, so it is baked into the binary: a guarded and an
 * unguarded build are separate programs, never one program with a runtime switch. Without the
 * define — `bun test`, `bun dev` — it falls back to the unguarded build.
 */
export const guardEnabled = typeof OPENCODE_TJK_GUARD === "boolean" ? OPENCODE_TJK_GUARD : false