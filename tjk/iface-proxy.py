#!/usr/bin/env python3
"""HTTP CONNECT proxy whose outbound sockets leave through one chosen interface.

Point `OPENCODE_WARP_PROXIES` at it and the hop has a real second network to land on
(e.g. the iPhone hotspot on its own interface) while the Wi-Fi route stays untouched.

  python3 iface-proxy.py --iface en5 --port 55301     # then: curl --proxy http://127.0.0.1:55301 https://www.cloudflare.com/cdn-cgi/trace
"""
import argparse
import selectors
import socket
import sys

IP_BOUND_IF = 25
IPV6_BOUND_IF = 125


def egress(family, ifindex):
    sock = socket.socket(family, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.setsockopt(socket.IPPROTO_IP if family == socket.AF_INET else socket.IPPROTO_IPV6,
                    IP_BOUND_IF if family == socket.AF_INET else IPV6_BOUND_IF, ifindex)
    return sock


def dial(host, port, ifindex, timeout=15):
    last = None
    for family, _, _, _, address in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM):
        sock = egress(family, ifindex)
        sock.settimeout(timeout)
        try:
            sock.connect(address)
            sock.settimeout(None)
            return sock
        except OSError as error:
            last = error
            sock.close()
    raise last or OSError("no address for " + host)


def head(client, limit=32 * 1024):
    buffered = b""
    while b"\r\n\r\n" not in buffered:
        chunk = client.recv(4096)
        if not chunk:
            return None, buffered
        buffered += chunk
        if len(buffered) > limit:
            return None, buffered
    end = buffered.index(b"\r\n\r\n") + 4
    return buffered[:end].decode("latin1"), buffered[end:]


def target_of(request):
    line = request.split("\r\n", 1)[0].split(" ")
    if len(line) < 3:
        return None
    method, where = line[0], line[1]
    if method == "CONNECT":
        host, _, port = where.rpartition(":")
        return host.strip("[]"), int(port or 443), True
    if where.startswith("http://"):
        rest = where[len("http://"):]
        hostport = rest.split("/", 1)[0]
        host, _, port = hostport.rpartition(":")
        if not host:
            host, port = port, "80"
        return host.strip("[]"), int(port), False
    return None


def serve(ifindex, listen_port, verbose):
    server = socket.create_server(("127.0.0.1", listen_port))
    print(f"proxy 127.0.0.1:{listen_port} exit-ifindex {ifindex}", flush=True)
    while True:
        client, _ = server.accept()
        try:
            request, rest = head(client)
            if request is None:
                client.close()
                continue
            found = target_of(request)
            if found is None:
                client.sendall(b"HTTP/1.1 400 Bad Request\r\n\r\n")
                client.close()
                continue
            host, port, tunnel = found
            if not tunnel:
                # Every provider URL this proxy is used for is https, so a plain-http request in
                # absolute form means the caller dialled the wrong port.
                client.sendall(b"HTTP/1.1 501 Not Implemented\r\n\r\n")
                client.close()
                continue
            remote = dial(host, port, ifindex)
            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            if rest:
                remote.sendall(rest)
            if verbose:
                print("  ->", host, port, flush=True)
            pump(client, remote)
        except Exception as error:  # a dead upstream must not take the listener with it
            if verbose:
                print("  !!", error, flush=True)
            try:
                client.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
            except OSError:
                pass
            client.close()


def pump(client, remote):
    selector = selectors.DefaultSelector()
    selector.register(client, selectors.EVENT_READ, remote)
    selector.register(remote, selectors.EVENT_READ, client)
    try:
        while selector.get_map():
            for key, _ in selector.select():
                source, sink = key.fileobj, key.data
                data = source.recv(65536)
                if not data:
                    try:
                        sink.shutdown(socket.SHUT_WR)
                    except OSError:
                        pass
                    selector.unregister(source)
                    continue
                sink.sendall(data)
    except OSError:
        pass
    finally:
        selector.close()
        client.close()
        remote.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--iface", required=True, help="interface the traffic must leave through, e.g. en5")
    parser.add_argument("--port", type=int, default=55301)
    parser.add_argument("--quiet", action="store_true")
    arguments = parser.parse_args()
    try:
        index = socket.if_nametoindex(arguments.iface)
    except OSError:
        sys.exit(f"no such interface: {arguments.iface}")
    if not arguments.quiet:
        print(f"interface {arguments.iface} = index {index}", flush=True)
    serve(index, arguments.port, not arguments.quiet)
