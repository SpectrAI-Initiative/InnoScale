#!/usr/bin/env python3
"""Stands between a sandbox that has no way out of its network and the machine its test runs on.

`pin.mjs smoke --no-egress` starts the image under test on a Docker network marked `internal`: nothing on it
can reach the host or the Internet, and the host cannot reach it. This script runs in a second container of
the same image that is on that network and on an ordinary one, and forwards TCP connections both ways: the
test's requests in, the sandbox's calls to the mock Relay out. A connection is copied byte for byte in both
directions at once, so a streamed response stays streamed.

Arguments are triples: LISTEN_PORT TARGET_HOST TARGET_PORT, as many as needed.
"""
import socket
import sys
import threading


def pipe(source, target):
    try:
        while True:
            data = source.recv(65536)
            if not data:
                break
            target.sendall(data)
    except OSError:
        pass
    finally:
        for sock in (source, target):
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def serve(listen, host, port):
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind(("0.0.0.0", listen))
    server.listen(128)

    def handle(client):
        try:
            upstream = socket.create_connection((host, port))
        except OSError:
            client.close()
            return
        threading.Thread(target=pipe, args=(client, upstream), daemon=True).start()
        pipe(upstream, client)

    while True:
        client, _ = server.accept()
        threading.Thread(target=handle, args=(client,), daemon=True).start()


def main(args):
    if len(args) == 0 or len(args) % 3 != 0:
        print("usage: link.py LISTEN_PORT TARGET_HOST TARGET_PORT [...]", file=sys.stderr)
        return 64
    for at in range(0, len(args), 3):
        threading.Thread(target=serve, args=(int(args[at]), args[at + 1], int(args[at + 2])), daemon=True).start()
    print("innoscale-link: " + ", ".join(f"{args[at]} to {args[at + 1]}:{args[at + 2]}" for at in range(0, len(args), 3)), flush=True)
    threading.Event().wait()
    return 0


sys.exit(main(sys.argv[1:]))
