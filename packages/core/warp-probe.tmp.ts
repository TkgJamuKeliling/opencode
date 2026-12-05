process.env.NODE_ENV = "test"
process.env.OPENCODE_CHANNEL = "hop"
const { TJKWarp } = await import("@opencode/core/tjk-warp")
console.log("proxy before:", TJKWarp.proxy())
const ok = await TJKWarp.prepare(AbortSignal.timeout(60000)).catch((e) => "prepare err: " + e.message)
console.log("prepare:", ok, "| proxy:", TJKWarp.proxy())
const ip = await TJKWarp.rotate(AbortSignal.timeout(60000)).catch((e) => "rotate err: " + e.message)
console.log("rotate ->", ip, "| proxy:", TJKWarp.proxy())