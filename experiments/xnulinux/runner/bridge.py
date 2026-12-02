#!/usr/bin/env python3
"""Bridge this terminal to QEMU's second serial socket, for `./poc boot`.

QEMU puts the Linux console in a file and the operator's console on a unix
socket, because a chardev can only be stdio once. This is that socket on stdin
and stdout. Raw mode is set when stdin is a terminal so that Ctrl-C reaches the
guest instead of killing the bridge.
"""
import os
import select
import socket
import sys
import time


def connect(path, wait_seconds=180.0):
    deadline = time.time() + wait_seconds
    while True:
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.connect(path)
            return sock
        except (FileNotFoundError, ConnectionRefusedError):
            if time.time() > deadline:
                raise
            time.sleep(0.5)


def main():
    if len(sys.argv) != 2:
        print("usage: bridge.py SOCKET", file=sys.stderr)
        return 2
    sock = connect(sys.argv[1])

    stdin_fd = sys.stdin.fileno()
    saved = None
    if os.isatty(stdin_fd):
        import termios
        import tty

        saved = termios.tcgetattr(stdin_fd)
        tty.setraw(stdin_fd)

    try:
        while True:
            readable, _, _ = select.select([sock, stdin_fd], [], [])
            if sock in readable:
                data = sock.recv(65536)
                if not data:
                    return 0
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
            if stdin_fd in readable:
                data = os.read(stdin_fd, 65536)
                if not data:
                    return 0
                sock.sendall(data)
    finally:
        if saved is not None:
            import termios

            termios.tcsetattr(stdin_fd, termios.TCSADRAIN, saved)


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(0)
