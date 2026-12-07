#!/usr/bin/env python3
"""Unprivileged tests for the managed Codex panel's guest programs (codex_guest.py: the `codex` wrapper and the
relay vendor_codex publishes in the verified tree), contract §3:
  * OFF (no socket): the REAL pinned wrapper bytes exec codex.vendor (a stub here) with the same argv and the
    environment minus the four EZiL boot credentials; stdin reaches it, its stdout and exit code pass through;
    a `$0` without a slash still finds codex.vendor;
  * ON: a copy of the wrapper whose only differences are the socket and node paths runs the pinned relay with
    node; the relay connects to the socket, sends exactly {argv, cwd} (no environment), relays stdin/stdout and
    exits with the host's EXIT code; an ERROR is one fixed EZiL line and exit 126; a missing relay is refused.
The test host must not have the real guest socket (asserted first). Node is needed for the ON tests.
Run: python3 -m unittest -v test_codex_guest   (from infra/host-agent/test)."""
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import codex_guest, panel_channel as pc  # noqa: E402

NODE = shutil.which("node")
EZIL_ENV = ("EZIL_AI_PROXY_TOKEN", "EZIL_AI_BASE_URL", "EZIL_EDITOR_BRIDGE_TOKEN", "EZIL_PROFILE_EDITOR_BOOT_TOKEN")
ARGV = ["-c", "features.code_mode_host=true", "-c", "features.windows_sandbox_service=true", "app-server",
        "--analytics-default-enabled", "with space", "", "$HOME"]
STUB_VENDOR = """#!/usr/bin/env python3
import json, os, sys
data = sys.stdin.buffer.read()
sys.stdout.write(json.dumps({"argv": sys.argv[1:], "env": dict(os.environ), "stdin": data.decode()}))
sys.exit(int(os.environ.get("STUB_EXIT", "0")))
"""


def tree(test):
    d = tempfile.mkdtemp(prefix="ezil-codex-guest-")
    test.addCleanup(shutil.rmtree, d, True)
    for name, mode, data in ((codex_guest.WRAPPER_NAME, 0o755, codex_guest.WRAPPER),
                             (codex_guest.RELAY_NAME, 0o644, codex_guest.RELAY),
                             (codex_guest.VENDOR_NAME, 0o755, STUB_VENDOR.encode())):
        with open(os.path.join(d, name), "wb") as f:
            f.write(data)
        os.chmod(os.path.join(d, name), mode)
    return d


class Personal(unittest.TestCase):
    def setUp(self):
        self.assertFalse(os.path.exists(codex_guest.GUEST_SOCKET),
                         "this test host has the real guest socket; the passthrough test would be meaningless")
        self.d = tree(self)

    def run_wrapper(self, argv0, extra_env, stdin=b"hello stdin", cwd=None):
        env = {"PATH": "/usr/bin:/bin", "HOME": "/home/user", "CODEX_HOME": "/home/user/.codex", "LANG": "C.UTF-8",
               **{k: "secret-" + k for k in EZIL_ENV}, **extra_env}
        p = subprocess.run([argv0, *ARGV], input=stdin, capture_output=True, env=env, cwd=cwd or self.d, timeout=30)
        return p, env

    def test_the_pinned_wrapper_passes_argv_env_stdio_and_exit_code_through(self):
        p, env = self.run_wrapper(os.path.join(self.d, "codex"), {"STUB_EXIT": "7"})
        self.assertEqual(p.returncode, 7, p.stderr)
        out = json.loads(p.stdout)
        self.assertEqual(out["argv"], ARGV)
        self.assertEqual(out["stdin"], "hello stdin")
        want = {k: v for k, v in env.items() if k not in EZIL_ENV}
        got = {k: v for k, v in out["env"].items() if k not in ("PWD", "SHLVL", "_")}
        self.assertEqual(got, want, "same environment minus the four EZiL boot credentials")
        self.assertEqual(out["env"]["CODEX_HOME"], "/home/user/.codex", "the user's own CODEX_HOME is untouched")
        self.assertEqual(p.stderr, b"")

    def test_a_dollar_zero_without_a_slash_still_finds_the_vendor_binary(self):
        env = {"PATH": "/usr/bin:/bin", "STUB_EXIT": "3"}
        p = subprocess.run(["/bin/sh", "codex", "a", "b"], input=b"", capture_output=True, env=env, cwd=self.d,
                           timeout=30)
        self.assertEqual(p.returncode, 3, p.stderr)
        self.assertEqual(json.loads(p.stdout)["argv"], ["a", "b"])


class StubHost:
    """A unix socket standing in for the host's panel_channel: records the OPEN and stdin, answers fixed frames."""

    def __init__(self, path, reply):
        self.path, self.reply = path, reply
        self.open, self.stdin, self.eof = None, b"", False
        self.srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.srv.bind(path)
        self.srv.listen(1)
        self.thread = threading.Thread(target=self.serve, daemon=True)
        self.thread.start()

    def serve(self):
        conn, _ = self.srv.accept()
        conn.settimeout(20)
        with conn:
            ftype, payload = pc.read_frame(conn)
            self.open = (ftype, payload)
            if self.reply == "error":
                conn.sendall(pc.encode(pc.ERROR, b"not_authorized"))
                return
            while True:
                frame = pc.read_frame(conn)
                if frame is None or frame[0] == pc.STDIN_EOF:
                    self.eof = frame is not None
                    break
                self.stdin += frame[1]
            conn.sendall(pc.encode(pc.STDOUT, self.stdin.upper()) + pc.encode(pc.STDERR, b"log\n")
                         + pc.encode(pc.EXIT, struct.pack(">i", 7)))

    def close(self):
        self.srv.close()


@unittest.skipUnless(NODE, "node is needed to run the relay")
class Managed(unittest.TestCase):
    def setUp(self):
        self.d = tree(self)
        self.sock = os.path.join(self.d, "panel.sock")
        # The wrapper under test differs from the pinned bytes ONLY in the socket and node paths.
        text = codex_guest.WRAPPER.replace(codex_guest.GUEST_SOCKET.encode(), self.sock.encode()) \
                                  .replace(codex_guest.GUEST_NODE.encode(), NODE.encode())
        a, b = codex_guest.WRAPPER.decode().splitlines(), text.decode().splitlines()
        diff = [(x, y) for x, y in zip(a, b) if x != y]
        self.assertEqual(len(a), len(b))
        self.assertEqual([x for x, _ in diff], [f"socket={codex_guest.GUEST_SOCKET}", f"node={codex_guest.GUEST_NODE}"])
        self.wrapper = os.path.join(self.d, "codex-test-wrapper")
        with open(self.wrapper, "wb") as f:
            f.write(text)
        os.chmod(self.wrapper, 0o755)
        self.cwd = os.path.join(self.d, "workspace")
        os.mkdir(self.cwd)

    def run_wrapper(self, stdin=b"turn one"):
        env = {"PATH": "/usr/bin:/bin", "HOME": "/root", **{k: "secret-" + k for k in EZIL_ENV},
               "OPENAI_API_KEY": "sk-never-sent"}
        return subprocess.run([self.wrapper, *ARGV], input=stdin, capture_output=True, env=env, cwd=self.cwd,
                              timeout=30)

    def test_the_relay_sends_only_argv_and_cwd_and_carries_stdio_and_exit(self):
        host = StubHost(self.sock, "ok")
        self.addCleanup(host.close)
        p = self.run_wrapper()
        host.thread.join(10)
        self.assertEqual(host.open[0], pc.OPEN)
        self.assertEqual(json.loads(host.open[1]), {"argv": ARGV, "cwd": self.cwd})
        for secret in [b"secret-", b"sk-never-sent"]:
            self.assertNotIn(secret, host.open[1] + host.stdin)
        self.assertEqual((host.stdin, host.eof), (b"turn one", True))
        self.assertEqual((p.returncode, p.stdout, p.stderr), (7, b"TURN ONE", b"log\n"))

    def test_a_host_error_is_one_fixed_ezil_line(self):
        host = StubHost(self.sock, "error")
        self.addCleanup(host.close)
        p = self.run_wrapper()
        self.assertEqual(p.returncode, 126)
        self.assertEqual(p.stderr.decode(), "EZiL: Codex with EZiL is not enabled for this session. Open Codex with "
                                            "EZiL from EZiL OS to start it.\n")
        self.assertEqual(p.stdout, b"")

    def test_an_unreachable_socket_or_a_missing_relay_is_refused(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.bind(self.sock)
        s.close()                       # a socket file with no listener
        p = self.run_wrapper()
        self.assertEqual(p.returncode, 126)
        self.assertIn(b"EZiL: Codex with EZiL cannot start here: it is not reachable", p.stderr)
        os.unlink(os.path.join(self.d, codex_guest.RELAY_NAME))
        p = self.run_wrapper()
        self.assertEqual(p.returncode, 126)
        self.assertIn(b"relay is missing", p.stderr)

    def test_the_relay_parses(self):
        p = subprocess.run([NODE, "--check", os.path.join(self.d, codex_guest.RELAY_NAME)], capture_output=True,
                           timeout=30)
        self.assertEqual(p.returncode, 0, p.stderr)


if __name__ == "__main__":
    unittest.main()
