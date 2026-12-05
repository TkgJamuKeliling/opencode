import { Effect, Schedule, Scope } from "effect"
import { statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

declare const OPENCODE_CHANNEL: string

// TJK: the pool these model lists come from is per channel, matching the lane and the farm. `tjk` keeps
// its historical path; every other channel (hop, local, dev, ...) gets its own file, so a test build
// never reads another channel keys.
const CHANNEL = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "tjk"

/** The credential pool the lane rotates over and these plugins publish models from. */
export const poolFile = () =>
  process.env.OPENCODE_TJK_POOL ??
  join(homedir(), ".config", "opencode", CHANNEL === "tjk" ? "tjk-pool.txt" : `tjk-${CHANNEL}-pool.txt`)

const DEFAULT_REFRESH_MS = 600_000
const MIN_REFRESH_MS = 5_000
// The pool file is watched at this cadence, so keys the farm appends while the app runs show up (and a
// pool that empties hides its models) without waiting out a whole catalogue interval.
const POOL_POLL_MS = 3_000

/** How often a published model list is re-read: `OPENCODE_TJK_MODELS_REFRESH_MS`, ten minutes by default. */
export const refreshInterval = () => {
  const value = Number(process.env.OPENCODE_TJK_MODELS_REFRESH_MS ?? DEFAULT_REFRESH_MS)
  return Number.isFinite(value) && value >= MIN_REFRESH_MS ? Math.floor(value) : DEFAULT_REFRESH_MS
}

const poolStamp = () => {
  try {
    return statSync(poolFile()).mtimeMs
  } catch {
    return -1
  }
}

/**
 * Keeps a pool-backed model list current: re-reads it every `interval` and whenever the pool file
 * changes, reloading the provider after each read. The caller publishes its first read itself, by
 * registering the transform that reads the same snapshot, so startup costs no second fetch. `refresh`
 * must not fail: a catalogue it cannot read is the caller business to swallow, leaving the list it
 * already published in place.
 */
export const startRefresh = <R>(input: {
  readonly refresh: Effect.Effect<void, never, R>
  readonly reload: Effect.Effect<void, never, R>
  readonly interval?: number
}): Effect.Effect<void, never, R | Scope.Scope> =>
  Effect.gen(function* () {
    const run = input.refresh.pipe(Effect.andThen(input.reload))
    yield* run.pipe(Effect.repeat(Schedule.spaced(input.interval ?? refreshInterval())), Effect.forkScoped)
    yield* Effect.suspend(() => {
      let last = poolStamp()
      return Effect.gen(function* () {
        const now = poolStamp()
        if (now === last) return
        last = now
        yield* run
      }).pipe(Effect.repeat(Schedule.spaced(POOL_POLL_MS)))
    }).pipe(Effect.forkScoped)
  })
