export * as TJKEgress from "./tjk-egress.ts"

import net from "node:net"

// Bun's fetch speaks HTTP proxies only — `socks5://` is rejected with UnsupportedProxyProtocol.
// Tor and every other SOCKS5 endpoint therefore reach the provider through a loopback bridge that
// accepts `CONNECT` and carries the stream over SOCKS5. The bridge listens on 127.0.0.1 only, so it
// is another user-space door like wireproxy, not a system-wide tunnel.

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

// ------------------------------------------------------------------ configuration

const split = (raw: string | undefined) =>
  (raw ?? "")
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)

/** HTTP(S) proxies Bun can speak directly, in the order the operator wrote them. */
export function proxies(raw: string | undefined): string[] {
  return split(raw).filter((entry) => {
    try {
      const url = new URL(entry)
      return url.protocol === "http:" || url.protocol === "https:"
    } catch {
      return false
    }
  })
}

/** `host:port` pairs of SOCKS5 endpoints, usually a local Tor. */
export function socks(raw: string | undefined): string[] {
  return split(raw).filter((entry) => !entry.includes("://") && entry.lastIndexOf(":") > 0)
}

/** The proxy without its credentials, for logs and state. */
export function label(proxy: string): string {
  try {
    return new URL(proxy).host
  } catch {
    return proxy
  }
}

// A proxy that failed is not retried on every hop: the walk would spend its budget on the same dead
// endpoint. The cooldown grows with repeated failures and resets on the first success.
const FAIL_COOLDOWN = 10 * 60 * 1000
const health = new Map<string, { failures: number; until: number }>()

export function healthy(proxy: string): boolean {
  const state = health.get(proxy)
  return !state || Date.now() >= state.until
}

export function failed(proxy: string) {
  const state = health.get(proxy) ?? { failures: 0, until: 0 }
  state.failures++
  state.until = Date.now() + FAIL_COOLDOWN * Math.min(state.failures, 3)
  health.set(proxy, state)
}

export function succeeded(proxy: string) {
  health.delete(proxy)
}

// ------------------------------------------------------------------ SOCKS5

function splitHostPort(value: string): [string, number] {
  if (value.startsWith("[")) {
    const end = value.indexOf("]")
    return [value.slice(1, end), Number(value.slice(end + 2))]
  }
  const index = value.lastIndexOf(":")
  return [value.slice(0, index), Number(value.slice(index + 1))]
}

function connectRequest(host: string, port: number): Buffer {
  const head = /^\d+\.\d+\.\d+\.\d+$/.test(host)
    ? Buffer.from([5, 1, 0, 1, ...host.split(".").map(Number)])
    : Buffer.concat([Buffer.from([5, 1, 0, 3, Buffer.byteLength(host)]), Buffer.from(host)])
  return Buffer.concat([head, Buffer.from([port >> 8, port & 0xff])])
}

/** A socket already past the SOCKS5 handshake, ready to carry the target's bytes. */
function socksConnect(
  upstream: string,
  host: string,
  port: number,
  isolate?: string,
  timeoutMs = 10_000,
): Promise<net.Socket> {
  const [proxyHost, proxyPort] = splitHostPort(upstream)
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: proxyHost, port: proxyPort })
    let stage: "greeting" | "auth" | "reply" = "greeting"
    let buffered = Buffer.alloc(0)
    const timer = setTimeout(() => fail(new Error("SOCKS5 timed out")), timeoutMs)
    const fail = (error: Error) => {
      clearTimeout(timer)
      socket.destroy()
      reject(error)
    }
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      for (;;) {
        if (stage === "greeting") {
          if (buffered.length < 2) return
          if (buffered[0] !== 5) return fail(new Error("SOCKS5 refused the handshake"))
          const method = buffered[1]
          buffered = buffered.subarray(2)
          // Tor isolates circuits by SOCKS username, so a fresh name is a fresh exit without the
          // NEWNYM rate limit. Servers that do not offer username auth simply take the no-auth path.
          if (method === 2 && isolate) {
            stage = "auth"
            const user = Buffer.from(isolate)
            socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([1, 0x78])]))
            continue
          }
          if (method !== 0) return fail(new Error("SOCKS5 refused the handshake"))
          stage = "reply"
          socket.write(connectRequest(host, port))
          continue
        }
        if (stage === "auth") {
          if (buffered.length < 2) return
          if (buffered[0] !== 1 || buffered[1] !== 0) return fail(new Error("SOCKS5 auth refused"))
          buffered = buffered.subarray(2)
          stage = "reply"
          socket.write(connectRequest(host, port))
          continue
        }
        if (buffered.length < 4) return
        if (buffered[1] !== 0) return fail(new Error("SOCKS5 connect refused (" + buffered[1] + ")"))
        const atyp = buffered[3]
        const size = atyp === 1 ? 10 : atyp === 4 ? 22 : 7 + (buffered[4] ?? 0)
        if (buffered.length < size) return
        clearTimeout(timer)
        socket.off("data", onData)
        socket.off("error", fail)
        // Bytes after the reply belong to the target and must not be dropped.
        if (buffered.length > size) socket.unshift(buffered.subarray(size))
        resolve(socket)
        return
      }
    }
    socket.on("error", fail)
    socket.on("data", onData)
    socket.once("connect", () => socket.write(isolate ? Buffer.from([5, 2, 0, 2]) : Buffer.from([5, 1, 0])))
  })
}

// ------------------------------------------------------------------ HTTP -> SOCKS5 bridge

interface Head {
  method: string
  host: string
  port: number
  /** The request rewritten for the target, or null for a tunnel. */
  rewritten: Buffer | null
}

function readHead(client: net.Socket, timeoutMs = 15_000): Promise<Head | null> {
  return new Promise((resolve) => {
    let buffered = Buffer.alloc(0)
    let done = false
    const timer = setTimeout(() => finish(null), timeoutMs)
    const finish = (head: Head | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      client.off("data", onData)
      resolve(head)
    }
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk])
      const end = buffered.indexOf("\r\n\r\n")
      if (end < 0) {
        if (buffered.length > 32 * 1024) finish(null)
        return
      }
      const text = buffered.subarray(0, end).toString("latin1")
      const rest = buffered.subarray(end + 4)
      const [line] = text.split("\r\n")
      const [method, target] = line.split(" ")
      if (!method || !target) return finish(null)
      if (method === "CONNECT") {
        const [host, port] = splitHostPort(target)
        return finish({ method, host, port: port || 443, rewritten: null })
      }
      // Bun sends plain-http requests in absolute form; the target wants them in origin form.
      try {
        const url = new URL(target)
        const body = text.slice(line.length + 2)
        const head = method + " " + (url.pathname || "/") + url.search + " HTTP/1.1\r\n" + body
        return finish({
          method,
          host: url.hostname,
          port: Number(url.port || (url.protocol === "https:" ? 443 : 80)),
          rewritten: Buffer.concat([Buffer.from(head + "\r\n\r\n"), rest]),
        })
      } catch {
        return finish(null)
      }
    }
    client.on("data", onData)
  })
}

async function handoff(client: net.Socket, upstream: string, isolate: string | undefined, log: (line: string) => void) {
  client.on("error", () => {})
  try {
    const head = await readHead(client)
    if (!head) return client.destroy()
    const remote = await socksConnect(upstream, head.host, head.port, isolate)
    remote.on("error", () => {})
    if (head.rewritten) {
      client.write(head.rewritten)
    } else {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
    }
    client.pipe(remote).pipe(client)
    const close = () => {
      client.destroy()
      remote.destroy()
    }
    client.on("close", close)
    remote.on("close", close)
  } catch (error) {
    log("bridge request failed: " + message(error))
    client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
  }
}

interface Bridge {
  upstream: string
  server: net.Server
  port: number
  /** Detaches the abort listener once the bridge is adopted or discarded. */
  off?: () => void
}

const bridges = new Map<string, Bridge>()
// A listener opened for one attempt. It becomes the upstream's bridge only once an address came
// back through it, so a failed attempt cannot take down the bridge a request is still using.
const provisional = new Set<Bridge>()

async function listen(upstream: string, isolate: string | undefined, log: (line: string) => void): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((client) => void handoff(client, upstream, isolate, log))
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      server.on("error", (error) => log("bridge error: " + message(error)))
      resolve(server)
    })
  })
}

/**
 * Loopback HTTP proxy for a SOCKS5 upstream. `fresh` opens a new listener instead of reusing the
 * old one: Bun keeps the proxy connection alive, and a kept-alive stream rides the same Tor circuit,
 * so a new circuit needs a new port to dial. `isolate` is the SOCKS username Tor builds the circuit
 * for; a different name is a different exit, with no NEWNYM and no rate limit.
 */
export async function bridge(
  upstream: string,
  log: (line: string) => void,
  fresh = false,
  isolate?: string,
  signal?: AbortSignal,
): Promise<number> {
  if (signal?.aborted) throw new Error("aborted")
  const existing = bridges.get(upstream)
  if (existing && !fresh) return existing.port
  const server = await listen(upstream, isolate, log)
  // The signal can fire while the listener is starting; close it instead of leaving a port behind.
  if (signal?.aborted) {
    server.close()
    throw new Error("aborted")
  }
  const created: Bridge = { upstream, server, port: (server.address() as net.AddressInfo).port }
  provisional.add(created)
  if (signal) {
    const abort = () => {
      if (provisional.delete(created)) server.close()
    }
    signal.addEventListener("abort", abort, { once: true })
    created.off = () => signal.removeEventListener("abort", abort)
  }
  return created.port
}

/** Makes a provisional bridge the upstream's live one and closes whatever it replaced. */
export function adopt(upstream: string, port: number) {
  const found = [...provisional].find((item) => item.upstream === upstream && item.port === port)
  if (!found) return
  found.off?.()
  found.off = undefined
  provisional.delete(found)
  const previous = bridges.get(upstream)
  bridges.set(upstream, found)
  // Open connections keep working until their client closes them, so a request already on the
  // wire is not cut; only new connections move to the fresh listener.
  if (previous && previous !== found) previous.server.close()
  for (const item of [...provisional]) {
    if (item.upstream !== upstream) continue
    item.off?.()
    provisional.delete(item)
    item.server.close()
  }
}

/** Closes a provisional bridge whose attempt did not produce an address. */
export function discard(port: number) {
  for (const item of [...provisional]) {
    if (item.port !== port) continue
    item.off?.()
    provisional.delete(item)
    item.server.close()
  }
}
