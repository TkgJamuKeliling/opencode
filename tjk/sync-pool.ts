// Folds the registrar's API-Keys-*.txt back into the credential pool. The TUI does this on every farm
// tick; this entry exists so the pool can be rebuilt (a truncated or new pool file) without the TUI.
//
//   bun run tjk/sync-pool.ts
//
// Then check the result: `wc -l ~/.config/opencode/tjk-pool.txt`.
import { appendKey, countKeys, poolFile, poolTotal, syncPool } from "../packages/tui/src/tjk-farm.ts"

const added = syncPool()
console.log(`${added} added, ${poolTotal()} total (${countKeys("thk")} thk, ${countKeys("cf")} cf) in ${poolFile()}`)
