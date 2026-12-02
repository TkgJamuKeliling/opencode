export * as TJKWarp from "./tjk-warp.js"

import crypto from "node:crypto"
import dns from "node:dns"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { Global } from "@opencode/util/global"
import { setFetchProxy } from "@opencode/util/effect/app-node-platform"
import { TJKEgress } from "./tjk-egress.js"

declare const OPENCODE_CHANNEL: string

// TJK: rotate the egress IP when the free tier refuses a request, see TJK_MANIFEST.md#TJK-24
//
// The limit is counted per network, so the way out of it is another network. Cloudflare WARP gives
// one away for free: register an anonymous device, then hand its peer to a *userspace* WireGuard
// client (wireproxy) that listens on 127.0.0.1 only. A tunnel interface would take over this
// computer's default route and move every other app with it; wireproxy keeps the tunnel inside its
// own process, so exactly one thing goes through it: the provider requests of this process. No
// administrator password is involved, and nothing else on the machine changes address.
//
// Nothing here runs until a request is refused for the network it left from. The rotation is always
// on; OPENCODE_WARP_HOSTS (comma separated, default `tokenharbor.ai,bazaarlink.ai`) decides which
// hosts may be tunneled, OPENCODE_WARP_PROXY points at a wireproxy binary already on the machine.
//
// TJK: the Console's free tier (`opencode.ai/inference`) is not in that list. Its refusal is a rate
// window that clears on its own, and the hop was measured to make it worse, not better: five fresh
// WARP exits were refused while this machine's own egress answered 200 on the identical body. Moving
// it only spent the minutes of dialing and burned the exits for the aggregators that do count the
// network. The key swap in tjk-lane (anonymous <-> workspace) is the lever there.
//
// A hop is a restart of that tunnel, not a new registration. Cloudflare assigns the egress network
// to the gateway session, so a fresh handshake lands on a different /64 while the device stays the
// same (measured: 6 restarts, 6 different /64s). Registering a device for every hop only spent the
// registration rate limit (HTTP 429) and, once that tripped, killed the whole walk. The device is
// registered once; rotating its keys is the fallback when the exits themselves stop answering.

// The address inside the /64 is not a lever. With one key, four sources — IPv4, the temporary IPv6
// address, the stable one, and an explicit bind to either IPv6 address — were refused with the same
// Retry-After to the second, and re-dialing the link handed the same 2404:e100:a:a87c::/64 back. A
// different /64 means a different network, so the hop moves the tunnel and never the computer
// (measured 2026-11-24).

// TJK: WARP state is per channel. `tjk` keeps its historical directory; every other channel (hop,
// local, dev, ...) gets its own, so two channels never share a device, a tunnel, or a burn list.
const CHANNEL = typeof OPENCODE_CHANNEL === "string" ? OPENCODE_CHANNEL : "tjk"
const HOME =
  process.env.OPENCODE_WARP_HOME ??
  path.join(Global.Path.data, CHANNEL === "tjk" ? "tjk-warp" : `tjk-${CHANNEL}-warp`)
const HOSTS = (process.env.OPENCODE_WARP_HOSTS ?? "tokenharbor.ai,bazaarlink.ai")
  .split(",")
  .map((host) => host.trim())
  .filter(Boolean)
// Extra egress sources, tried only after every WARP restart failed. HTTP proxies are Bun-native;
// SOCKS5 (usually a local Tor) goes through the loopback bridge in tjk-egress.ts.
const PROXIES = TJKEgress.proxies(process.env.OPENCODE_WARP_PROXIES)
const SOCKS = TJKEgress.socks(process.env.OPENCODE_WARP_SOCKS)

const RELEASE = "https://github.com/pufferffish/wireproxy/releases/download/v1.1.3"
const WARP_API = "https://api.cloudflareclient.com/v0a2158/reg"
const WARP_CLIENT_VERSION = "a-6.11-2223"

const deviceFile = () => path.join(HOME, "warp-device.json")
const confFile = (port: number) => path.join(HOME, "warp-proxy-" + port + ".conf")
const logFile = () => path.join(HOME, "warp.log")
const burnFile = () => path.join(HOME, "warp-burned.json")
const programFile = () =>
  process.env.OPENCODE_WARP_PROXY ?? path.join(HOME, process.platform === "win32" ? "wireproxy.exe" : "wireproxy")

const WARP_ASSETS: Record<string, Record<string, string>> = {
  darwin: { arm64: "darwin_arm64", x64: "darwin_amd64" },
  win32: { x64: "windows_amd64", arm64: "windows_amd64" },
  linux: { x64: "linux_amd64", arm64: "linux_arm64", ia32: "linux_386", arm: "linux_arm" },
}

// A long-running rotation keeps appending. Rotate once at a megabyte so the file stays inspectable
// without a separate log daemon.
const LOG_MAX = 1024 * 1024

function log(message: string) {
  try {
    fs.mkdirSync(HOME, { recursive: true })
    const file = logFile()
    try {
      if (fs.statSync(file).size > LOG_MAX) {
        const previous = file + ".1"
        fs.rmSync(previous, { force: true })
        fs.renameSync(file, previous)
      }
    } catch {}
    fs.appendFileSync(file, "[" + new Date().toISOString() + "] " + message + "\n")
  } catch {}
}

const exists = (file: string) => {
  try {
    return fs.existsSync(file)
  } catch {
    return false
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    let timer: ReturnType<typeof setTimeout>
    const done = () => {
      clearTimeout(timer)
      signal?.removeEventListener("abort", done)
      resolve()
    }
    timer = setTimeout(done, ms)
    // The signal may have fired between the first check and the listener being added.
    if (signal?.aborted) return done()
    signal?.addEventListener("abort", done, { once: true })
  })

const withTimeout = (signal: AbortSignal | undefined, ms: number) =>
  signal ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms)

// ------------------------------------------------------------------ the helper program

function asset() {
  const platform = WARP_ASSETS[process.platform] ?? WARP_ASSETS.linux
  return "wireproxy_" + (platform[process.arch] ?? platform.x64) + ".tar.gz"
}

async function install(signal?: AbortSignal): Promise<boolean> {
  if (exists(programFile())) return true
  if (signal?.aborted) return false
  const file = asset()
  try {
    fs.mkdirSync(HOME, { recursive: true })
    log("fetching " + file)
    const sums = await fetch(RELEASE + "/checksums.txt", { signal: withTimeout(signal, 30000) }).then((r) => r.text())
    const want = (sums.split("\n").find((line) => line.trim().endsWith(file)) ?? "").trim().split(/\s+/)[0]
    const response = await fetch(RELEASE + "/" + file, { signal: withTimeout(signal, 120000) })
    if (!response.ok) throw new Error("HTTP " + response.status)
    const body = Buffer.from(await response.arrayBuffer())
    if (want && crypto.createHash("sha256").update(body).digest("hex") !== want) throw new Error("checksum mismatch")
    const archive = path.join(HOME, file)
    fs.writeFileSync(archive, body)
    const unpack = spawnSync("tar", ["-xzf", archive, "-C", HOME], { encoding: "utf8" })
    fs.rmSync(archive, { force: true })
    if (unpack.status !== 0) throw new Error("tar: " + String(unpack.stderr || "").trim().split("\n")[0])
    if (!exists(programFile())) throw new Error("unpacked but missing")
    if (process.platform !== "win32") fs.chmodSync(programFile(), 0o755)
    log("helper ready")
    return true
  } catch (error) {
    log("helper not available: " + message(error))
    return false
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

// ------------------------------------------------------------------ device registration

const b64 = (buffer: Buffer) => Buffer.from(buffer).toString("base64")

interface Device {
  // The registration's own id and token, kept so its keys can be rotated later without registering
  // another device. Older saved devices have neither and fall back to a fresh registration.
  id?: string
  token?: string
  privateKey: string
  publicKey: string
  peerPublicKey: string
  endpointHost: string
  endpointIps: string[]
  endpointPorts: number[]
  address4: string
  address6?: string
}

function savedDevice(): Device | null {
  try {
    const saved = JSON.parse(fs.readFileSync(deviceFile(), "utf8")) as Device
    if (saved.privateKey && saved.peerPublicKey) return saved
  } catch {}
  return null
}

function saveDevice(device: Device) {
  fs.mkdirSync(HOME, { recursive: true })
  fs.writeFileSync(deviceFile(), JSON.stringify(device, null, 2) + "\n", { mode: 0o600 })
  // A config left behind by a previous device is not merely stale: its key belongs to a peer that no
  // longer exists.
  for (const stale of fs.readdirSync(HOME)) if (/^warp-proxy-.*\.conf$/.test(stale)) fs.rmSync(path.join(HOME, stale), { force: true })
}

// WireGuard wants the bare 32 bytes, not the DER wrapper Node exports (12 and 16 bytes of header).
function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("x25519")
  return {
    publicKey: b64(publicKey.export({ type: "spki", format: "der" }).subarray(12)),
    privateKey: b64(privateKey.export({ type: "pkcs8", format: "der" }).subarray(16)),
  }
}

async function edgeIps(host: string): Promise<string[]> {
  try {
    return (await dns.promises.resolve4(host)).slice(0, 8)
  } catch {
    return []
  }
}

// Cloudflare answers 429 when it is asked for devices too often. Since a hop no longer registers,
// this guard now covers only the rare case where the saved registration has to be replaced.
let registrationBlockedUntil = 0

function toDevice(json: any, keys: { publicKey: string; privateKey: string }, keep?: Device): Device {
  const peer = ((json.config ?? {}).peers ?? [])[0] ?? {}
  const addresses = ((json.config ?? {}).interface ?? {}).addresses ?? {}
  const host = String((peer.endpoint ?? {}).host ?? "engage.cloudflareclient.com:2408").split(":")[0]
  return {
    // A PATCH answers with the same device and no token, so both are carried over rather than lost.
    id: json.id ?? keep?.id,
    token: json.token ?? keep?.token,
    publicKey: keys.publicKey,
    privateKey: keys.privateKey,
    peerPublicKey: peer.public_key,
    // The edge is re-rolled on every hop, so both halves are kept: the addresses the peer's name
    // resolves to, and the ports the API says it listens on.
    endpointHost: host,
    endpointIps: [],
    endpointPorts: (peer.endpoint ?? {}).ports ?? [2408],
    address4: addresses.v4,
    address6: addresses.v6,
  }
}

/** `162.159.192.8:0` -> `162.159.192.8`; the API's port is a placeholder. */
function endpointIp(value: unknown): string | null {
  if (typeof value !== "string") return null
  const [ip] = value.split(":")
  return /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? ip : null
}

async function edgeList(json: any, host: string): Promise<string[]> {
  const ips = new Set(await edgeIps(host))
  // The API names the address this peer listens on. Some anycast addresses never complete a
  // handshake, so every usable one widens the walk instead of repeating a dead end.
  const hint = endpointIp(((json.config ?? {}).peers ?? [])[0]?.endpoint?.v4)
  if (hint) ips.add(hint)
  return [...ips]
}

// The saved registration is replaced only when it cannot be used at all, so the 429 behind the old
// hop loop cannot come back: a working device is reused for every hop.
let known: Device | undefined
// A failed registration must not poison every later hop. The device stays usable for handshakes,
// and registration is retried after this short pause instead of caching `null` forever.
let knownFailedUntil = 0

async function register(signal?: AbortSignal): Promise<Device> {
  if (signal?.aborted) throw new Error("aborted")
  const keys = keypair()
  const response = await fetch(WARP_API, {
    method: "POST",
    headers: {
      "CF-Client-Version": WARP_CLIENT_VERSION,
      "User-Agent": "okhttp/3.12.1",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      key: keys.publicKey,
      install_id: "",
      fcm_token: "",
      tos: new Date().toISOString(),
      model: "PC",
      serial_number: "",
      locale: "en_US",
    }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
  })
  const json = (await response.json().catch(() => ({}))) as any
  const peer = ((json.config ?? {}).peers ?? [])[0] ?? {}
  if (response.status === 429) {
    registrationBlockedUntil = Date.now() + 60_000
    throw new Error("registration is rate limited; the saved device is kept")
  }
  if (!response.ok || !peer.public_key || !((json.config ?? {}).interface ?? {}).addresses?.v4)
    throw new Error("registration failed: HTTP " + response.status + " " + JSON.stringify(json).slice(0, 160))
  const device = toDevice(json, keys)
  device.endpointIps = await edgeList(json, device.endpointHost)
  saveDevice(device)
  known = device
  knownFailedUntil = 0
  log("registered with Cloudflare (" + device.address4 + ", peer " + device.endpointHost + ")")
  return device
}

async function current(signal?: AbortSignal): Promise<Device | null> {
  if (known !== undefined) return known
  const saved = savedDevice()
  // A saved device with an id and token can rotate its keys. An older one can still handshake, but
  // it cannot refresh; register once so the walk gets that second wind, and keep the old device if
  // Cloudflare refuses the registration.
  if (saved?.id && saved.token) return (known = saved)
  if (signal?.aborted || Date.now() < knownFailedUntil) return saved
  try {
    return (known = await register(signal))
  } catch (error) {
    // A cancelled walk did not prove registration is broken.
    if (signal?.aborted) return saved
    log("could not register: " + message(error))
    knownFailedUntil = Date.now() + 60_000
    return saved
  }
}

// Rotating the keys of an existing registration is what the official client does on "rotate keys":
// Cloudflare answers with a new address pair and the device count does not move, so it is not
// rate-limited the way registrations are. It gives the walk a second wind when the exits keep
// handing back the same networks.
async function refresh(device: Device, signal?: AbortSignal): Promise<Device | null> {
  if (!device.id || !device.token || signal?.aborted) return null
  const keys = keypair()
  try {
    const response = await fetch(WARP_API + "/" + device.id, {
      method: "PATCH",
      headers: {
        "CF-Client-Version": WARP_CLIENT_VERSION,
        "User-Agent": "okhttp/3.12.1",
        "Content-Type": "application/json",
        Authorization: "Bearer " + device.token,
      },
      body: JSON.stringify({ key: keys.publicKey }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000),
    })
    if (!response.ok) {
      log("key rotation refused: HTTP " + response.status)
      return null
    }
    const json = await response.json()
    const next = toDevice(json, keys, device)
    next.endpointIps = await edgeList(json, next.endpointHost)
    if (!next.peerPublicKey || !next.address4) return null
    saveDevice(next)
    known = next
    log("rotated the device keys -> " + (next.address6 ?? next.address4))
    return next
  } catch (error) {
    log("key rotation failed: " + message(error))
    return null
  }
}

// ------------------------------------------------------------------ local proxy

let child: ChildProcess | null = null
let port = 0
// The endpoint the running tunnel entered by, and the last one that actually carried traffic. Some
// anycast addresses never complete a handshake, so a known-good one is preferred over a fresh roll.
let activeEndpoint: string | null = null
let workingEndpoint: string | null = null
// Endpoints that just failed a handshake. Without this, a dead anycast address keeps winning the
// 80% preference and every hop spends its budget on the same port. The cooldown is short because a
// blocked port can recover when the network changes.
const DEAD_ENDPOINT_TTL = 10 * 60 * 1000
const deadEndpoints = new Map<string, number>()

function pruneDeadEndpoints() {
  const now = Date.now()
  for (const [endpoint, until] of deadEndpoints) if (until <= now) deadEndpoints.delete(endpoint)
}

function isDead(endpoint: string) {
  const until = deadEndpoints.get(endpoint)
  return until !== undefined && until > Date.now()
}
// Set when the last successful hop came from a proxy or SOCKS5 upstream instead of the tunnel. It
// wins over the tunnel until a WARP restart lands on a fresh network again.
let fallback: string | null = null
// Whether a hop has chosen a new network yet. A tunnel that is merely warmed is not a route: traffic
// keeps leaving from the computer's own connection until a refusal makes moving worthwhile.
let routed = false
// The address this process last used. A fallback bridge can be gone by the next rotation, and the
// request that was refused still came from this address, not from the computer's own.
let lastEgress: string | null = null

function endpoint(device: Device) {
  const ports = device.endpointPorts.length ? device.endpointPorts : [2408]
  const ips = device.endpointIps.length ? device.endpointIps : [device.endpointHost]
  const combos = ips.flatMap((ip) => ports.map((port) => ip + ":" + port))
  pruneDeadEndpoints()
  const live = combos.filter((combo) => !isDead(combo))
  const pool = live.length ? live : combos
  // A known-good endpoint still wins, but only if it is in this device's current pool.
  if (workingEndpoint && pool.includes(workingEndpoint)) return workingEndpoint
  // Port 2408 is the least filtered. The log showed 500 and 4500 failing far more often, so try
  // 2408 first whenever the API offers it, then fall back to the rest.
  const preferred = pool.filter((combo) => combo.endsWith(":2408"))
  const candidates = preferred.length ? preferred : pool
  return candidates[Math.floor(Math.random() * candidates.length)]
}

// The same device, written for the userspace client: the `[http]` listener on loopback is the only
// door into the tunnel, and it is the shape Bun's fetch proxy option speaks (HTTP CONNECT).
function writeConfig(device: Device, localPort: number, endpoint: string) {
  const lines = [
    "[Interface]",
    "PrivateKey = " + device.privateKey,
    "Address = " + device.address4 + "/32" + (device.address6 ? ", " + device.address6 + "/128" : ""),
    "DNS = 1.1.1.1",
    "",
    "[Peer]",
    "PublicKey = " + device.peerPublicKey,
    "AllowedIPs = 0.0.0.0/0, ::/0",
    "Endpoint = " + endpoint,
    // Without a keepalive the edge drops an idle session and every request through the tunnel then
    // fails as if the proxy were gone.
    "PersistentKeepalive = 25",
    "",
    "[http]",
    "BindAddress = 127.0.0.1:" + localPort,
    "",
  ]
  const file = confFile(localPort)
  fs.writeFileSync(file, lines.join("\n"), { mode: 0o600 })
  return file
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer()
    server.unref()
    server.on("error", () => resolve(0))
    server.listen(0, "127.0.0.1", () => {
      const selected = (server.address() as net.AddressInfo).port
      server.close(() => resolve(selected))
    })
  })
}

function portOpen(candidate: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ port: candidate, host: "127.0.0.1" })
    const done = (open: boolean) => {
      try {
        socket.destroy()
      } catch {}
      resolve(open)
    }
    socket.once("connect", () => done(true))
    socket.once("error", () => done(false))
    setTimeout(() => done(false), 1000).unref()
  })
}

// The proxy port opens before WireGuard has completed a handshake, so "listening" is not "tunnel".
// wireproxy's health endpoint reports the last handshake once there is one; without it, a dead
// endpoint looks exactly like a working one until the address probe times out.
// `null` means this build does not answer /metrics at all — then the address probe is the only judge.
async function handshaked(infoPort: number, timeoutMs: number, signal?: AbortSignal): Promise<boolean | null> {
  const until = Date.now() + timeoutMs
  let answered = false
  while (Date.now() < until && !signal?.aborted) {
    try {
      const timeout = AbortSignal.timeout(700)
      const text = await fetch("http://127.0.0.1:" + infoPort + "/metrics", {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }).then((response) => response.text())
      answered = true
      const seen = /^last_handshake_time_sec=(\d+)/m.exec(text)
      if (seen && Number(seen[1]) > 0) return true
    } catch {}
    await sleep(300, signal)
  }
  return answered ? false : null
}

function stop(): Promise<void> {
  const running = child
  child = null
  port = 0
  activeEndpoint = null
  if (!running) return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => resolve()
    running.once("exit", done)
    running.once("error", done)
    try {
      running.kill()
    } catch {
      return done()
    }
    setTimeout(done, 4000).unref()
  })
}

/** The host may exit without calling `stop()`; wireproxy must not outlive it. */
function shutdown() {
  const running = child
  child = null
  port = 0
  activeEndpoint = null
  if (!running) return
  try {
    running.kill()
  } catch {}
}

process.once("exit", shutdown)

// A tunnel that is up but not yet adopted. The hunt opens several at once and keeps one, so the
// process has to be tracked before it becomes *the* tunnel.
interface Tunnel {
  endpoint: string
  port: number
  proc: ChildProcess
}

function kill(tunnel: Tunnel) {
  tunnel.proc.removeAllListeners("exit")
  try {
    tunnel.proc.kill()
  } catch {}
}

/** One tunnel, one endpoint, nothing adopted: the caller decides whether it wants this one. */
async function open(device: Device, signal?: AbortSignal, chosen?: string): Promise<Tunnel | null> {
  if (signal?.aborted) return null
  if (!(await install(signal))) return null
  const selected = await freePort()
  if (!selected) {
    log("no free local port")
    return null
  }
  const infoPort = await freePort()
  const out = fs.openSync(logFile(), "a")
  const selectedEndpoint = chosen ?? endpoint(device)
  const proc = spawn(
    programFile(),
    ["-c", writeConfig(device, selected, selectedEndpoint), "-s", ...(infoPort ? ["-i", "127.0.0.1:" + infoPort] : [])],
    { stdio: ["ignore", out, out] },
  )
  fs.closeSync(out)
  const tunnel: Tunnel = { endpoint: selectedEndpoint, port: selected, proc }
  proc.on("error", (error) => log("tunnel would not start: " + message(error)))
  // A config the program cannot use makes it exit at once, so the port answering is what tells a
  // working tunnel from one that only looks started.
  for (let i = 0; i < 40; i++) {
    if (proc.exitCode !== null || signal?.aborted) break
    if (await portOpen(selected)) {
      // The port is open, but packets still go nowhere until the handshake lands. A tunnel that
      // never handshakes is not a hop; finding that out here costs five seconds, while finding it
      // out through the address probe costs the rest of the walk.
      const state = infoPort ? await handshaked(infoPort, 5000, signal) : null
      if (state === false) {
        log("handshake never completed at " + selectedEndpoint)
        deadEndpoints.set(selectedEndpoint, Date.now() + DEAD_ENDPOINT_TTL)
        if (workingEndpoint === selectedEndpoint) workingEndpoint = null
        break
      }
      return tunnel
    }
    await sleep(250, signal)
  }
  kill(tunnel)
  log("tunnel did not come up (" + selectedEndpoint + ")")
  return null
}

/** Makes a running tunnel the one every request goes through. */
function adopt(tunnel: Tunnel) {
  child = tunnel.proc
  port = tunnel.port
  activeEndpoint = tunnel.endpoint
  const running = tunnel.proc
  running.once("exit", (code, signal) => {
    if (child !== running) return
    log("tunnel exited on its own (" + (signal ?? code) + ")")
    child = null
    port = 0
    activeEndpoint = null
  })
}

async function start(device: Device, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false
  await stop()
  const tunnel = await open(device, signal)
  if (!tunnel) return false
  adopt(tunnel)
  return true
}

/** Distinct endpoints for one hunt; the last known-good one is tried first. */
function endpoints(device: Device, count: number) {
  const ports = device.endpointPorts.length ? device.endpointPorts : [2408]
  const ips = device.endpointIps.length ? device.endpointIps : [device.endpointHost]
  const combos = ips.flatMap((ip) => ports.map((port) => ip + ":" + port))
  pruneDeadEndpoints()
  const live = combos.filter((combo) => !isDead(combo))
  const pool = live.length ? live : combos
  const preferred = pool.filter((combo) => combo.endsWith(":2408"))
  const candidates = (preferred.length ? preferred : pool).filter((combo) => combo !== workingEndpoint)
  candidates.sort(() => Math.random() - 0.5)
  return (workingEndpoint && pool.includes(workingEndpoint) ? [workingEndpoint, ...candidates] : candidates).slice(
    0,
    count,
  )
}

/** The first attempt that finds a usable network. The losers are killed by the caller. */
function first<T>(attempts: Promise<T | null>[]): Promise<T | null> {
  return new Promise((resolve) => {
    let left = attempts.length
    for (const attempt of attempts)
      void attempt.then((result) => {
        if (result) return resolve(result)
        if (--left === 0) resolve(null)
      })
  })
}

// ------------------------------------------------------------------ egress + burned networks

async function egress(timeoutMs = 15_000, signal?: AbortSignal): Promise<string | null> {
  return egressVia(tunnelProxy(), timeoutMs, signal)
}

/** The address seen through a specific proxy (or the computer's own when none is given). */
async function egressVia(
  active: string | undefined,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<string | null> {
  if (!active || signal?.aborted) return null
  // A tunnel that just came up has not carried a packet yet, so one probe reads "still the old
  // address" while the hop is fine. The address is waited for before the hop is called a dud.
  const until = Date.now() + timeoutMs
  for (;;) {
    // The budget is shared by the probe's fallback URLs, so a dead tunnel cannot stretch one hop
    // to three times its timeout.
    const ip = await probe((url) => {
      const left = Math.max(1_000, until - Date.now())
      return fetch(url, { proxy: active, signal: withTimeout(signal, Math.min(left, 8_000)) } as RequestInit)
    })
    if (ip || Date.now() >= until || signal?.aborted) return ip
    await sleep(1500, signal)
  }
}

/** The address the computer itself is seen as, while no tunnel is up. */
async function directEgress(signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null
  const until = Date.now() + 15_000
  return probe((url) => {
    const left = Math.max(1_000, until - Date.now())
    return fetch(url, { signal: withTimeout(signal, Math.min(left, 8_000)) })
  })
}

async function probe(call: (url: string) => Promise<Response>): Promise<string | null> {
  for (const url of ["https://icanhazip.com", "https://api.ipify.org", "https://checkip.amazonaws.com"]) {
    try {
      const ip = (await (await call(url)).text()).trim()
      if (ip && /^[\d.a-fA-F:]+$/.test(ip)) return ip
    } catch {}
  }
  return null
}

// The sites count their quota per network, and on IPv6 a network is a /64. Remembering the ones
// already out of quota stops a hop from landing on a dead end.
function netKey(ip: string | null): string | null {
  if (!ip) return null
  if (!ip.includes(":")) return ip
  const [head, tail = null] = ip.split("::")
  const h = head ? head.split(":") : []
  const t = tail === null ? [] : tail ? tail.split(":") : []
  const full = tail === null ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t]
  return full
    .slice(0, 4)
    .map((part) => part.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":")
}

// One timestamp per network, not one per file. The old shape carried a single `at` for the whole
// list, and every burn rewrote it, so the 24-hour expiry never arrived while hops kept happening:
// entries stayed "burned" for good, the newest ones were trimmed at 200, and the pool shrank every
// day until everything looked dead. Per-key ages make the expiry mean what it says.
//
// Half an hour, not a day: the refusals are not the flat daily exhaustion the header suggests. One
// WARP network refused both keys at 09:35 and served both of them at 09:40 the same morning
// (measured 2026-11-24), so a day-long ban would rotate straight past a network that had recovered.
const BURN_TTL = 30 * 60 * 1000
const BURN_KEEP = 500
let burnedKeys: Map<string, number> | null = null

function persistBurned() {
  if (!burnedKeys) return
  try {
    fs.mkdirSync(HOME, { recursive: true })
    fs.writeFileSync(burnFile(), JSON.stringify({ version: 2, keys: Object.fromEntries(burnedKeys) }) + "\n")
  } catch {}
}

function pruneBurned(map: Map<string, number>) {
  const now = Date.now()
  for (const [key, at] of map) if (!(now - at < BURN_TTL)) map.delete(key)
}

/** The networks that refused, with the moment each was first seen refusing. */
function burned(): Map<string, number> {
  if (burnedKeys) {
    // A long-running process must not keep yesterday's refusals forever; prune on every read.
    pruneBurned(burnedKeys)
    return burnedKeys
  }
  const now = Date.now()
  const map = new Map<string, number>()
  try {
    const raw = JSON.parse(fs.readFileSync(burnFile(), "utf8"))
    if (Array.isArray(raw)) {
      // Oldest shape: a plain list with no ages at all, so every entry starts counting from now.
      for (const key of raw) if (typeof key === "string") map.set(key, now)
    } else if (raw?.keys && !Array.isArray(raw.keys)) {
      for (const [key, at] of Object.entries(raw.keys)) map.set(key, Number(at) || now)
    } else if (Array.isArray(raw?.keys)) {
      // The single-timestamp shape: all of them are as old as that stamp.
      const at = Number(raw.at) || now
      for (const key of raw.keys) if (typeof key === "string") map.set(key, at)
    }
  } catch {}
  pruneBurned(map)
  burnedKeys = map
  return map
}

function burn(key: string | null) {
  if (!key) return
  const map = burned()
  // The first refusal is what ages: refreshing the stamp would keep a dead network in the list
  // forever, which is exactly the bug this shape exists to avoid.
  if (map.has(key)) return
  const now = Date.now()
  map.set(key, now)
  if (map.size > BURN_KEEP) {
    const oldest = [...map.entries()].sort((a, b) => a[1] - b[1]).slice(0, map.size - BURN_KEEP)
    for (const [stale] of oldest) map.delete(stale)
  }
  persistBurned()
}

// ------------------------------------------------------------------ public surface

// Exits are shared, so a single hop can land on one already out of quota. Each rotation walks a few
// before it gives up and lets the retry budget decide whether to try again. A dead end is never
// handed back as if it were a hop: that spent a rotation and a retry on an address already known to
// refuse.
//
// Four attempts, not eight: a restart almost always lands on a new /64 (6 of 6 measured), so the
// long walk only burned time and addresses. The budget is per call — 6 rotations in model-retry —
// so this caps a call at 24 tunnels instead of 48.
const HOPS = 4
// Halfway through, the device's own keys are rotated. That is a different pool of gateway sessions
// than re-handshaking the same key, and it costs no registration.
const REFRESH_AT = 3
// The handshake is already confirmed before the walk measures anything, so this only has to cover
// one DNS lookup and one HTTPS request through a working tunnel.
const HOP_EGRESS_TIMEOUT = 6_000
// A fallback list is a last resort, not a second full walk: six sources is already more than a
// single call should spend before giving up.
const MAX_FALLBACKS = 6
let rotating: Promise<string | null> | null = null

/** Tries the configured proxies and SOCKS5 upstreams after every WARP restart failed. */
async function alternatives(
  before: string | null,
  beforeKey: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  const candidates = [...PROXIES, ...SOCKS]
  if (!candidates.length || signal?.aborted) return null
  let tried = 0
  for (const candidate of candidates) {
    if (tried >= MAX_FALLBACKS || signal?.aborted) break
    if (!TJKEgress.healthy(candidate)) continue
    tried++
    const upstream = SOCKS.includes(candidate)
    let active = candidate
    let bridged: number | null = null
    if (upstream) {
      try {
        // The username is the circuit. Bun keeps its proxy connection alive, so the bridge also has
        // to be fresh: a kept-alive stream would otherwise ride the previous circuit. The listener
        // stays provisional until an address comes back, so a dead circuit never closes the bridge
        // that is serving the current request.
        bridged = await TJKEgress.bridge(candidate, log, true, crypto.randomBytes(6).toString("hex"), signal)
        active = "http://127.0.0.1:" + bridged
      } catch (error) {
        if (signal?.aborted) return null
        log("SOCKS5 bridge for " + candidate + " failed: " + message(error))
        TJKEgress.failed(candidate)
        continue
      }
    }
    const after = await egressVia(active, HOP_EGRESS_TIMEOUT, signal)
    if (!after) {
      if (bridged) TJKEgress.discard(bridged)
      // A cancelled hop did not prove the fallback is bad; keep its health untouched.
      if (signal?.aborted) return null
      log("no address through the fallback " + TJKEgress.label(candidate))
      TJKEgress.failed(candidate)
      continue
    }
    const key = netKey(after)
    if (after === before || (key && key === beforeKey) || (key && burned().has(key))) {
      if (bridged) TJKEgress.discard(bridged)
      log("fallback " + TJKEgress.label(candidate) + " landed on an already used network (" + (key ?? after) + ")")
      continue
    }
    if (bridged) TJKEgress.adopt(candidate, bridged)
    fallback = active
    lastEgress = after
    TJKEgress.succeeded(candidate)
    log(
      "rotated via " +
        TJKEgress.label(candidate) +
        ": " +
        (before ?? "unknown") +
        " -> " +
        after +
        (key && key !== after ? " [" + key + "]" : ""),
    )
    return after
  }
  return null
}

// A sequential walk spends a whole tunnel on every repeat: eight endpoints handed back five networks
// and each repeat cost one start plus one probe (measured 2026-11-24). Opening the full width at once
// turns those repeats into a single start, and the first tunnel whose network is neither the one that
// just refused nor a burned one wins; the rest are stopped the moment it does.
const HUNT_WIDTH = 4

async function hunt(
  device: Device,
  before: string | null,
  beforeKey: string | null,
  signal?: AbortSignal,
): Promise<{ tunnel: Tunnel; after: string } | null> {
  const candidates = endpoints(device, HUNT_WIDTH)
  if (!candidates.length) return null
  const tunnels = new Set<Tunnel>()
  const attempts = candidates.map(async (candidate) => {
    try {
      const tunnel = await open(device, signal, candidate)
      if (!tunnel) return null
      tunnels.add(tunnel)
      const after = await egressVia("http://127.0.0.1:" + tunnel.port, HOP_EGRESS_TIMEOUT, signal)
      const key = netKey(after)
      // Same network as the one that refused, or one already out of quota: any rotation onto it only
      // spends the retry that follows.
      const usable = after && after !== before && !(key && key === beforeKey) && !(key && burned().has(key))
      if (!usable) {
        log(
          "hunt: " +
            candidate +
            " -> " +
            (after ?? "no address") +
            (key && key !== after ? " [" + key + "]" : "") +
            " refused",
        )
        kill(tunnel)
        tunnels.delete(tunnel)
        return null
      }
      return { tunnel, after }
    } catch (error) {
      log("hunt attempt failed (" + candidate + "): " + message(error))
      return null
    }
  })
  const winner = await first(attempts)
  if (!winner) return null
  for (const tunnel of tunnels) if (tunnel !== winner.tunnel) kill(tunnel)
  await stop()
  adopt(winner.tunnel)
  workingEndpoint = winner.tunnel.endpoint
  deadEndpoints.delete(winner.tunnel.endpoint)
  fallback = null
  lastEgress = winner.after
  const key = netKey(winner.after)
  log("rotated: " + (before ?? "unknown") + " -> " + winner.after + (key && key !== winner.after ? " [" + key + "]" : ""))
  return winner
}

async function hop(signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null
  // The network that just refused is written down before the hop, so no later hop lands on it
  // again. That address is whatever served the last request: the tunnel, a fallback, or the
  // computer's own before the first hop.
  let before = await egressVia(proxy(), HOP_EGRESS_TIMEOUT, signal)
  if (signal?.aborted) return null
  if (!before && fallback) {
    // The fallback that served the last request is gone; go back to the tunnel instead of probing
    // the dead proxy for the rest of the call.
    log("the fallback proxy stopped answering; returning to the tunnel")
    fallback = null
    before = await egress(HOP_EGRESS_TIMEOUT, signal)
  }
  before ??= lastEgress ?? (await directEgress(signal))
  if (signal?.aborted) return null
  const beforeKey = netKey(before)
  if (beforeKey) burn(beforeKey)
  const device = await current(signal)
  if (!device) {
    log("no WARP device, and none could be registered")
    return null
  }
  // Cheapest first: one parallel round before the sequential walk, which stays as the second wind.
  const hunted = await hunt(device, before, beforeKey, signal)
  if (hunted) return hunted.after
  if (signal?.aborted) return null
  let active = device
  let reached = 0
  for (let attempt = 1; attempt <= HOPS; attempt++) {
    if (signal?.aborted) return null
    if (attempt === REFRESH_AT) {
      const next = await refresh(active, signal)
      if (next) active = next
    }
    // If no attempt got a single address back, the exits are not the suspect — the registration is.
    // Replace it once, on the last attempt, instead of spending the walk on a dead device.
    if (attempt === HOPS && reached === 0 && Date.now() >= registrationBlockedUntil) {
      try {
        active = await register(signal)
      } catch (error) {
        log("could not replace the device: " + message(error))
      }
    }
    try {
      if (!(await start(active, signal))) {
        log("tunnel would not start (attempt " + attempt + "/" + HOPS + ")")
        continue
      }
    } catch (error) {
      log("tunnel failed (attempt " + attempt + "/" + HOPS + "): " + message(error))
      continue
    }
    const after = await egress(HOP_EGRESS_TIMEOUT, signal)
    if (!after) {
      log("no address through " + (activeEndpoint ?? "the tunnel") + " (attempt " + attempt + "/" + HOPS + ")")
      continue
    }
    reached++
    const key = netKey(after)
    if (after === before || (key && key === beforeKey)) {
      log("the tunnel came up on the same network (" + (key ?? after) + ")")
      continue
    }
    // Out of quota already: any rotation onto it only spends the retry that follows.
    if (key && burned().has(key)) {
      log("landed on a network that is already out of quota (" + key + ")")
      continue
    }
    workingEndpoint = activeEndpoint
    if (activeEndpoint) deadEndpoints.delete(activeEndpoint)
    fallback = null
    lastEgress = after
    log("rotated: " + (before ?? "unknown") + " -> " + after + (key && key !== after ? " [" + key + "]" : ""))
    return after
  }
  if (signal?.aborted) return null
  log("no fresh WARP network after " + HOPS + " attempts")
  const alternative = await alternatives(before, beforeKey, signal)
  if (alternative) return alternative
  log("no fresh network from any source")
  return null
}

/** Move this process to a fresh network, one tunnel at a time. Returns the new egress address. */
export function rotate(signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return Promise.resolve(null)
  if (!rotating)
    rotating = hop(signal)
      .then((result) => {
        // Whatever served the refused request is burned by `hop` itself, so from here the tunnel is
        // the answer for this host: later requests use it without waiting for another refusal.
        if (result) routed = true
        return result
      })
      .finally(() => {
        rotating = null
      })
  return rotating
}

/**
 * Bring a tunnel up without routing anything through it, so the first refusal only has to restart it
 * instead of registering a device and fetching the helper first. Returns false when no tunnel could
 * be built; the walk then pays that cost itself, as it did before.
 */
export async function prepare(signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return false
  if (tunnelProxy()) return true
  const device = await current(signal)
  if (!device || signal?.aborted) return false
  return start(device, signal)
}

const tunnelProxy = () => (child && port ? "http://127.0.0.1:" + port : undefined)

/** The proxy the requests should use: the tunnel, or a fallback source chosen by the last hop. */
export function proxy(): string | undefined {
  return fallback ?? tunnelProxy()
}

const matches = (host: string) => HOSTS.some((allowed) => host === allowed || host.endsWith("." + allowed))

/** The proxy for a request, or undefined to let it use the computer's own connection. */
export function proxyFor(url: string): string | undefined {
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    return undefined
  }
  // Localhost and every other host stay on the normal connection: only the provider this build
  // cannot reach on its own is tunneled, and the loopback service must never be.
  if (!host || host === "127.0.0.1" || host === "localhost" || host === "::1") return undefined
  if (!matches(host)) return undefined
  return routed ? proxy() : undefined
}

setFetchProxy(proxyFor)
