#!/usr/bin/env python3
"""Unprivileged unit tests for the host end of the managed panel channel (panel_channel.py),
with a real unix socket and a real child process behind an injected launcher:
  * frames round-trip; oversized, truncated and host-direction frames are refused;
  * stdout and stderr each keep their order, and EXIT follows their last bytes;
  * OPEN is exactly {"argv": [...]}, validated by panel_launch before any launch;
  * the per-frame and per-session caps send ERROR and kill the child;
  * at most MAX_ACTIVE sessions per computer: one more connection is busy, a refused peer
    never takes a slot, and a slot is free again after EXIT;
  * a peer inside the container but without a valid control-plane owner intent (none,
    forged, other computer, exhausted, model not covered) is not_authorized and nothing is
    launched (real panel_intent.IntentGate with real MACs);
  * every OPEN runs against the server's own session, never one the guest names;
  * the peer's pid and mnt namespaces must equal the injected expected ones;
  * the child is killed when the peer goes away.
The kernel witness (different real pid/mnt namespaces, read-only bind) is a separate
script run under unshare. Run: python3 -m unittest -v test_panel_channel (from infra/host-agent/test)."""
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import panel_channel as pc  # noqa: E402
from ezil_host import panel_intent, panel_launch  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

NOW_MS = int(time.time() * 1000)

A = "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d"
B = "9f8e7d6c-5b4a-4321-9876-543210fedcba"
BOOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9"
SESSION_ARGV = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
                "--max-thinking-tokens=31999", "--permission-prompt-tool=stdio", "--setting-sources=user",
                "--permission-mode=default", "--debug", "--debug-to-stderr", "--enable-auth-status", "--no-chrome",
                "--replay-user-messages"]
AUTH = ["auth", "status", "--json"]

CHILD = r"""
import os, sys, time
mode = sys.argv[1]
out, err = sys.stdout.buffer, sys.stderr.buffer
if mode == "echo":
    err.write(b"started\n"); err.flush()
    data = sys.stdin.buffer.read()
    out.write(data.upper()); out.flush()
    err.write(b"bye\n"); err.flush()
    sys.exit(3)
if mode == "interleave":
    for i in range(400):
        out.write(b"o%04d\n" % i); out.flush()
        err.write(b"e%04d\n" % i); err.flush()
    out.write(b"x" * 300000); out.flush()
    sys.exit(0)
if mode == "hang":
    out.write(b"ready\n"); out.flush()
    while sys.stdin.buffer.read(1):
        pass
    time.sleep(3600)
if mode == "signal":
    os.kill(os.getpid(), 15)
"""


def session(computer=A, **kw):
    return panel_launch.PanelSession(computerId=computer, generation=2, bootId=BOOT,
                                      models=("claude-opus-5-5",), forwarder="http://127.0.0.1:41000", **kw)


def own_namespaces():
    return pc.namespaces_of(os.getpid())


OP = "11111111-2222-4333-8444-555555555555"


class AllowGate:
    """A gate whose (already verified) intent covers the session; the real gate is tested in Intent."""

    def __init__(self, sess):
        self.intent = {"operationId": OP, "computerId": sess.computerId, "generation": sess.generation,
                       "bootId": sess.bootId, "models": {"foreground": sess.models[0], "small": sess.models[-1]}}
        self.calls = []

    def authorize(self, model, operation_id=None, probe=False):
        self.calls.append((operation_id, probe))
        return dict(self.intent)


class Harness:
    def __init__(self, test, mode="echo", expected=own_namespaces, boot=lambda: BOOT, sess=None, gate=None, **kw):
        self.dir = tempfile.mkdtemp(prefix="ezil-panel-")
        test.addCleanup(shutil.rmtree, self.dir, True)
        self.mode = mode
        self.calls = []
        self.cwds = []
        self.children = []
        self.path = os.path.join(self.dir, "boot", pc.SOCKET_NAME)
        sess = sess or session()
        self.server = pc.PanelServer(self.path, sess, expected, self.launcher, intent_gate=gate or AllowGate(sess),
                                     operation_id=OP, boot_id=boot, **kw).start()
        test.addCleanup(self.cleanup)

    def launcher(self, argv, env, sess, cwd):
        self.calls.append((argv, env, sess))
        self.cwds.append(cwd)
        p = subprocess.Popen([sys.executable, "-c", CHILD, self.mode], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                             stderr=subprocess.PIPE, env={"PATH": "/usr/bin:/bin"})
        self.children.append(p)
        return p

    def cleanup(self):
        self.server.close()
        for p in self.children:
            if p.poll() is None:
                p.kill()
                p.wait()

    def connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(15)
        s.connect(self.path)
        return s


def send(s, ftype, payload=b""):
    s.sendall(struct.pack(">BI", ftype, len(payload)) + payload)


def open_frame(argv, **extra):
    return json.dumps({"argv": argv, **extra}).encode()


def frames(s):
    """Every frame the host sends until it closes, as (type, payload)."""
    out, buf = [], b""
    while True:
        try:
            chunk = s.recv(65536)
        except (ConnectionResetError, socket.timeout):
            break
        if not chunk:
            break
        buf += chunk
    while buf:
        t, n = struct.unpack(">BI", buf[:5])
        out.append((t, buf[5:5 + n]))
        buf = buf[5 + n:]
    return out


def stream(fs, ftype):
    return b"".join(p for t, p in fs if t == ftype)


def error_of(fs):
    errs = [p.decode() for t, p in fs if t == pc.ERROR]
    return errs[0] if errs else None


def exit_of(fs):
    exits = [struct.unpack(">i", p)[0] for t, p in fs if t == pc.EXIT]
    return exits[0] if exits else None


def wait_for(cond, timeout=10):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if cond():
            return True
        time.sleep(0.02)
    return False


class Frames(unittest.TestCase):
    def test_encode_and_read_round_trip(self):
        a, b = socket.socketpair()
        with a, b:
            a.sendall(pc.encode(pc.OPEN, b'{"argv":[]}') + pc.encode(pc.STDIN, b"") + pc.encode(pc.STDIN_EOF))
            a.shutdown(socket.SHUT_WR)
            self.assertEqual(pc.read_frame(b), (pc.OPEN, b'{"argv":[]}'))
            self.assertEqual(pc.read_frame(b), (pc.STDIN, b""))
            self.assertEqual(pc.read_frame(b), (pc.STDIN_EOF, b""))
            self.assertIsNone(pc.read_frame(b))

    def test_oversized_truncated_and_host_direction_frames_are_refused(self):
        cases = [(struct.pack(">BI", pc.STDIN, pc.MAX_FRAME + 1), "too_large"),
                 (struct.pack(">BI", pc.STDIN, 10) + b"abc", "protocol"),
                 (b"\x02\x00", "protocol")]
        cases += [(pc.encode(t, b"x"), "protocol") for t in (pc.STDOUT, pc.STDERR, pc.EXIT, pc.ERROR, 0, 99)]
        for data, code in cases:
            a, b = socket.socketpair()
            with a, b:
                a.sendall(data)
                a.shutdown(socket.SHUT_WR)
                with self.assertRaises(pc.ProtocolError) as cm:
                    pc.read_frame(b)
                self.assertEqual(cm.exception.code, code)
        with self.assertRaises(ValueError):
            pc.encode(pc.STDOUT, b"x" * (pc.MAX_FRAME + 1))

    def test_open_payload_is_exactly_argv(self):
        self.assertEqual(pc.parse_open(b'{"argv":["a"]}'), ["a"])
        for bad in (b'{"argv":["a"],"computerId":"%s"}' % B.encode(), b'{"argv":["a"],"argv":["b"]}',
                    b'{"argv":"a"}', b'{"argv":[1]}', b'["a"]', b"{", b"\xff", b'{"env":{}}', b"{}",
                    b'{"argv":["a"],"cwd":1}', b'{"argv":["a"],"cwd":"/w","cwd":"/x"}', b'{"cwd":"/workspace"}',
                    b'{"argv":["a"],"cwd":"/workspace","env":{}}'):
            with self.assertRaises(pc.ProtocolError, msg=bad):
                pc.parse_open(bad)

    def test_open_may_name_a_working_folder_and_nothing_else(self):
        self.assertEqual(pc.parse_open_request(b'{"argv":["a"]}'), (["a"], None))
        self.assertEqual(pc.parse_open_request(b'{"argv":["a"],"cwd":"/workspace/app"}'), (["a"], "/workspace/app"))

    def test_exit_codes_map_signals_like_a_shell(self):
        self.assertEqual([pc.exit_code(c) for c in (0, 3, -9, -15, None)], [0, 3, 137, 143, 255])


class Relay(unittest.TestCase):
    def test_stdin_is_relayed_and_stdout_stderr_and_exit_come_back(self):
        h = Harness(self)
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(SESSION_ARGV))
            send(s, pc.STDIN, b"hello ")
            send(s, pc.STDIN, b"world")
            send(s, pc.STDIN_EOF)
            fs = frames(s)
        self.assertEqual(stream(fs, pc.STDOUT), b"HELLO WORLD")
        self.assertEqual(stream(fs, pc.STDERR), b"started\nbye\n")
        self.assertEqual(exit_of(fs), 3)
        self.assertEqual(fs[-1][0], pc.EXIT)
        self.assertIsNone(error_of(fs))

    def test_each_stream_keeps_its_order_and_exit_follows_the_last_bytes(self):
        h = Harness(self, mode="interleave")
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(AUTH))
            send(s, pc.STDIN_EOF)
            fs = frames(s)
        self.assertEqual(stream(fs, pc.STDOUT), b"".join(b"o%04d\n" % i for i in range(400)) + b"x" * 300000)
        self.assertEqual(stream(fs, pc.STDERR), b"".join(b"e%04d\n" % i for i in range(400)))
        self.assertEqual([t for t, _ in fs].count(pc.EXIT), 1)
        self.assertEqual(fs[-1], (pc.EXIT, struct.pack(">i", 0)))
        self.assertTrue(all(len(p) <= pc.MAX_FRAME for _, p in fs))

    def test_the_launcher_gets_host_argv_host_env_and_the_servers_session(self):
        h = Harness(self)
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(SESSION_ARGV + ["--model", "claude-opus-5-5"]))
            send(s, pc.STDIN_EOF)
            frames(s)
        [(argv, env, sess)] = h.calls
        self.assertEqual(argv[0], panel_launch.RUNTIME_CLI)
        self.assertEqual(argv[1:], SESSION_ARGV + ["--model", "claude-opus-5-5"])
        self.assertEqual(env, panel_launch.build_env(h.server.session))
        self.assertIs(sess, h.server.session)
        self.assertEqual(h.cwds, [None])

    def test_the_guests_working_folder_reaches_the_launcher_as_a_request(self):
        h = Harness(self)
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(AUTH, cwd="/workspace/app"))
            send(s, pc.STDIN_EOF)
            frames(s)
        self.assertEqual(h.cwds, ["/workspace/app"])

    def test_a_signalled_child_exits_128_plus_the_signal(self):
        h = Harness(self, mode="signal")
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(AUTH))
            self.assertEqual(exit_of(frames(s)), 143)


class Open(unittest.TestCase):
    def assert_error(self, h, code, *sends):
        with h.connect() as s:
            for t, p in sends:
                send(s, t, p)
            fs = frames(s)
        self.assertEqual(error_of(fs), code)
        self.assertIsNone(exit_of(fs))
        return fs

    def test_a_refused_argv_never_launches(self):
        h = Harness(self)
        for argv in (["--dangerously-skip-permissions"], SESSION_ARGV + ["--mcp-config", "/x"],
                     SESSION_ARGV + ["--model", "claude-opus-4-1"], ["-p", "hi", "--system-prompt", "x"], []):
            self.assert_error(h, "refused", (pc.OPEN, open_frame(argv)))
        self.assertEqual(h.calls, [])

    def test_a_refusal_survives_inbound_bytes_the_host_never_read(self):
        """The host fails the session while the peer's bytes sit unread in its receive buffer; closing
        then would RST and drop the ERROR frame. The peer reads only after the host has failed, so the
        ordering is fixed, not a race: it must still get exactly ERROR refused, then a clean EOF."""
        h = Harness(self)
        for _ in range(5):
            with h.connect() as s:
                send(s, pc.OPEN, open_frame(["--dangerously-skip-permissions"]))
                send(s, pc.STDIN, b"x" * 60000)
                self.assertTrue(wait_for(lambda: not h.server.active))
                time.sleep(0.2)
                buf = b""
                while True:
                    chunk = s.recv(65536)  # a reset here is the failure being pinned
                    if not chunk:
                        break
                    buf += chunk
            self.assertEqual(buf, pc.encode(pc.ERROR, b"refused"))
        self.assertEqual(h.calls, [])

    def test_malformed_open_stdin_first_and_a_second_open_are_protocol_errors(self):
        h = Harness(self)
        self.assert_error(h, "protocol", (pc.OPEN, b"not json"))
        self.assert_error(h, "protocol", (pc.OPEN, open_frame(AUTH, env={"ANTHROPIC_API_KEY": "x"})))
        self.assert_error(h, "protocol", (pc.STDIN, b"x"))
        self.assert_error(h, "protocol", (pc.STDIN_EOF, b""))
        self.assertEqual(h.calls, [])
        h.mode = "hang"
        self.assert_error(h, "protocol", (pc.OPEN, open_frame(SESSION_ARGV)), (pc.OPEN, open_frame(SESSION_ARGV)))
        self.assertTrue(wait_for(lambda: h.children[0].poll() is not None))
        self.assert_error(h, "protocol", (pc.OPEN, open_frame(SESSION_ARGV)), (pc.STDIN_EOF, b""), (pc.STDIN, b"late"))
        self.assertTrue(wait_for(lambda: h.children[1].poll() is not None))

    def test_no_open_before_the_deadline_frees_the_slot(self):
        h = Harness(self, open_timeout=0.3)
        with h.connect() as s:
            self.assertEqual(error_of(frames(s)), "protocol")
        self.assertTrue(wait_for(lambda: not h.server.active))


class Caps(unittest.TestCase):
    def test_an_oversized_frame_header_is_refused_and_kills_the_child(self):
        h = Harness(self, mode="hang")
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(SESSION_ARGV))
            s.sendall(struct.pack(">BI", pc.STDIN, pc.MAX_FRAME + 1))
            fs = frames(s)
        self.assertEqual(error_of(fs), "too_large")
        self.assertTrue(wait_for(lambda: h.children[0].poll() is not None))

    def test_the_session_total_is_capped(self):
        h = Harness(self, mode="hang", max_session_bytes=4096)
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(SESSION_ARGV))
            for _ in range(4):
                try:
                    send(s, pc.STDIN, b"y" * 1500)
                except OSError:
                    break
            fs = frames(s)
        self.assertEqual(error_of(fs), "too_large")
        self.assertTrue(wait_for(lambda: h.children[0].poll() is not None))

    def test_a_full_size_frame_is_accepted(self):
        h = Harness(self)
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(SESSION_ARGV))
            send(s, pc.STDIN, b"z" * pc.MAX_FRAME)
            send(s, pc.STDIN_EOF)
            fs = frames(s)
        self.assertEqual(stream(fs, pc.STDOUT), b"Z" * pc.MAX_FRAME)
        self.assertEqual(exit_of(fs), 3)


class Busy(unittest.TestCase):
    def test_max_active_sessions_and_a_slot_frees_after_exit(self):
        h = Harness(self, mode="hang")
        held = []
        for _ in range(pc.MAX_ACTIVE):
            s = h.connect()
            send(s, pc.OPEN, open_frame(SESSION_ARGV))
            self.assertEqual(s.recv(5 + 6)[5:], b"ready\n")
            held.append(s)
        with h.connect() as extra:
            self.assertEqual(frames(extra), [(pc.ERROR, b"busy")])
        self.assertEqual(len(h.calls), pc.MAX_ACTIVE)
        for s in held:
            s.close()
        self.assertTrue(wait_for(lambda: not h.server.active))
        h.mode = "echo"
        with h.connect() as third:
            send(third, pc.OPEN, open_frame(AUTH))
            send(third, pc.STDIN_EOF)
            self.assertEqual(exit_of(frames(third)), 3)
        with h.connect() as fourth:
            send(fourth, pc.OPEN, open_frame(AUTH))
            send(fourth, pc.STDIN_EOF)
            self.assertEqual(exit_of(frames(fourth)), 3)

    def test_a_reconnect_right_after_exit_or_error_is_never_busy(self):
        h = Harness(self)
        for i in range(40):
            with h.connect() as s:
                if i % 2:
                    send(s, pc.OPEN, open_frame(["--mcp-config", "/x"]))
                    self.assertEqual(frames(s), [(pc.ERROR, b"refused")])
                else:
                    send(s, pc.OPEN, open_frame(AUTH))
                    send(s, pc.STDIN_EOF)
                    self.assertEqual(exit_of(frames(s)), 3)
        self.assertNotIn("busy", h.server.refusals)

    def test_a_refused_peer_never_takes_the_slot(self):
        state = {"ok": False}
        h = Harness(self, expected=lambda: own_namespaces() if state["ok"] else {"pid": (0, 0), "mnt": (0, 0)})
        for _ in range(300):
            with h.connect() as s:
                self.assertEqual(frames(s), [(pc.ERROR, b"namespace")])
        self.assertEqual(len(h.server.refusals), 256)
        state["ok"] = True
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(AUTH))
            send(s, pc.STDIN_EOF)
            self.assertEqual(exit_of(frames(s)), 3)


class Binding(unittest.TestCase):
    def test_open_cannot_name_another_computer_or_session(self):
        h = Harness(self)
        for extra in ({"computerId": B}, {"generation": 9}, {"bootId": BOOT}, {"models": ["x"]}, {"session": {}}):
            with h.connect() as s:
                send(s, pc.OPEN, open_frame(AUTH, **extra))
                self.assertEqual(error_of(frames(s)), "protocol")
        self.assertEqual(h.calls, [])

    def test_another_computers_namespaces_and_a_stale_boot_are_refused(self):
        other = {"pid": (1, 1), "mnt": own_namespaces()["mnt"]}
        h = Harness(self, sess=session(B), expected=lambda: other)
        with h.connect() as s:
            self.assertEqual(frames(s), [(pc.ERROR, b"namespace")])
        h2 = Harness(self, boot=lambda: "00000000-0000-4000-8000-000000000000")
        with h2.connect() as s:
            self.assertEqual(frames(s), [(pc.ERROR, b"stale")])
        self.assertEqual(h.calls + h2.calls, [])

    def test_the_server_takes_only_a_host_session_and_callables(self):
        gate = AllowGate(session())
        with self.assertRaises(Refused):
            pc.PanelServer("/nonexistent/x.sock", {"computerId": A}, own_namespaces, lambda *a: None, intent_gate=gate, operation_id=OP)
        with self.assertRaises(Refused):
            pc.PanelServer("/nonexistent/x.sock", session(), None, lambda *a: None, intent_gate=gate, operation_id=OP)
        with self.assertRaises(Refused):
            pc.PanelServer("/nonexistent/x.sock", session(), own_namespaces, lambda *a: None, intent_gate=None, operation_id=OP)
        with self.assertRaises(Refused):
            pc.PanelServer("/nonexistent/x.sock", session(), own_namespaces, lambda *a: None, intent_gate=gate, operation_id="")
        with self.assertRaises(TypeError):
            pc.PanelServer("/nonexistent/x.sock", session(), own_namespaces, lambda *a: None)

    def test_socket_dir_and_bind_are_per_computer_generation_and_boot(self):
        d = pc.socket_dir("/run/ezil", session())
        self.assertRegex(d, r"^/run/ezil/panel/g2-[0-9a-f]{16}$")
        self.assertEqual(d, pc.socket_dir_for("/run/ezil", A, 2, BOOT))
        others = {pc.socket_dir_for("/run/ezil", B, 2, BOOT), pc.socket_dir_for("/run/ezil", A, 3, BOOT),
                  pc.socket_dir_for("/run/ezil", A, 2, BOOT[::-1])}
        self.assertNotIn(d, others)
        self.assertEqual(len(others), 3)
        # sun_path is 108 bytes with the NUL: the production runDir and the largest generation fit.
        self.assertLessEqual(len(os.path.join(pc.socket_dir_for("/run/ezil-host", A, 2**31 - 1, BOOT), pc.SOCKET_NAME)), 107)
        self.assertEqual(pc.bind_spec("/run/ezil", session(B))[1:], (pc.CONTAINER_DIR, ["ro", "nosuid", "nodev", "noexec"]))


class PeerNamespaces(unittest.TestCase):
    def refused(self, expected, **kw):
        h = Harness(self, expected=expected, **kw)
        with h.connect() as s:
            self.assertEqual(frames(s), [(pc.ERROR, b"namespace")])
        self.assertEqual(h.calls, [])

    def test_the_peers_own_namespaces_are_accepted(self):
        h = Harness(self)
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(AUTH))
            send(s, pc.STDIN_EOF)
            self.assertEqual(exit_of(frames(s)), 3)

    def test_a_pid_or_mnt_mismatch_is_refused(self):
        mine = own_namespaces()
        self.refused(lambda: {"pid": (mine["pid"][0], mine["pid"][1] + 1), "mnt": mine["mnt"]})
        self.refused(lambda: {"pid": mine["pid"], "mnt": (mine["mnt"][0], mine["mnt"][1] + 1)})
        self.refused(lambda: {"pid": (mine["pid"][0] + 1, mine["pid"][1]), "mnt": mine["mnt"]})

    def test_a_failing_or_malformed_expectation_is_refused(self):
        mine = own_namespaces()

        def boom():
            raise OSError("container gone")
        for expected in (boom, lambda: None, lambda: {"pid": mine["pid"]}, lambda: {"pid": mine["pid"], "mnt": None},
                         lambda: {"pid": list(mine["pid"]) + [0], "mnt": mine["mnt"]}, lambda: (mine["pid"], mine["mnt"])):
            self.refused(expected)

    def test_an_unreadable_peer_proc_entry_is_refused(self):
        empty = tempfile.mkdtemp(prefix="ezil-panel-proc-")
        self.addCleanup(shutil.rmtree, empty, True)
        self.refused(own_namespaces, proc=empty)


class PeerGone(unittest.TestCase):
    def test_the_child_is_killed_when_the_peer_closes(self):
        h = Harness(self, mode="hang")
        s = h.connect()
        send(s, pc.OPEN, open_frame(SESSION_ARGV))
        self.assertEqual(s.recv(11)[5:], b"ready\n")
        s.close()
        self.assertTrue(wait_for(lambda: h.children[0].poll() is not None))
        self.assertEqual(h.children[0].returncode, -9)
        self.assertTrue(wait_for(lambda: not h.server.active))

    def test_stdin_eof_alone_does_not_kill_the_child(self):
        h = Harness(self, mode="echo")
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(SESSION_ARGV))
            send(s, pc.STDIN_EOF)
            fs = frames(s)
        self.assertEqual(exit_of(fs), 3)
        self.assertEqual(h.children[0].returncode, 3)

    def test_closing_the_server_kills_an_active_child_and_removes_the_socket(self):
        h = Harness(self, mode="hang")
        s = h.connect()
        send(s, pc.OPEN, open_frame(SESSION_ARGV))
        self.assertEqual(s.recv(11)[5:], b"ready\n")
        h.server.close()
        self.assertTrue(wait_for(lambda: h.children[0].poll() is not None))
        self.assertFalse(os.path.exists(h.path))
        s.close()

    def test_the_socket_is_connectable_and_a_non_socket_path_is_never_replaced(self):
        h = Harness(self)
        self.assertEqual(oct(os.stat(h.path).st_mode & 0o777), "0o666")
        d = tempfile.mkdtemp(prefix="ezil-panel-")
        self.addCleanup(shutil.rmtree, d, True)
        taken = os.path.join(d, pc.SOCKET_NAME)
        with open(taken, "w") as f:
            f.write("keep")
        with self.assertRaises(Refused):
            pc.PanelServer(taken, session(), own_namespaces, h.launcher, intent_gate=AllowGate(session()),
                           operation_id=OP).start()
        with open(taken) as f:
            self.assertEqual(f.read(), "keep")


class Accepting(unittest.TestCase):
    """stop_accepting(): the socket leaves the guest, a running session goes on; start() serves again."""

    def test_stop_accepting_keeps_a_running_session_and_start_serves_again(self):
        h = Harness(self)
        s = h.connect()
        send(s, pc.OPEN, open_frame(SESSION_ARGV))
        self.assertTrue(wait_for(lambda: len(h.children) == 1 and h.server.active == 1))
        h.server.stop_accepting()
        self.assertFalse(h.server.accepting)
        self.assertFalse(os.path.lexists(h.path))
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as late, self.assertRaises(OSError):
            late.connect(h.path)
        send(s, pc.STDIN, b"still here")
        send(s, pc.STDIN_EOF)
        fs = frames(s)
        s.close()
        self.assertEqual((stream(fs, pc.STDOUT), exit_of(fs)), (b"STILL HERE", 3))
        self.assertIs(h.server.start(), h.server)
        self.assertTrue(h.server.accepting)
        with h.connect() as again:
            send(again, pc.OPEN, open_frame(AUTH))
            send(again, pc.STDIN_EOF)
            self.assertEqual(exit_of(frames(again)), 3)

    def test_close_ends_the_running_sessions(self):
        h = Harness(self, mode="hang")
        s = h.connect()
        send(s, pc.OPEN, open_frame(SESSION_ARGV))
        self.assertTrue(wait_for(lambda: len(h.children) == 1 and h.server.active == 1))
        h.server.close()
        self.assertTrue(wait_for(lambda: h.children[0].poll() is not None))
        self.assertFalse(os.path.lexists(h.path))
        s.close()


class Intent(unittest.TestCase):
    """A container-local peer is not enough: every launch needs a valid owner intent for this
    server's operation, computer, generation and boot with exactly its models (real gate, real MACs)."""

    KEY = b"k" * 32

    def setUp(self):
        self.state = tempfile.mkdtemp(prefix="ezil-panel-intent-")
        self.addCleanup(shutil.rmtree, self.state, True)
        self.delivered = []
        self.sess = panel_launch.PanelSession(computerId=A, generation=2, bootId=BOOT,
                                              models=("claude-opus-5-5", "claude-haiku-5-5"),
                                              forwarder="http://127.0.0.1:41000")
        binding = {"computerId": A, "generation": 2, "leaseEpoch": 9, "bootId": BOOT}
        self.gate = panel_intent.IntentGate(lambda: self.delivered[-1] if self.delivered else None, lambda: self.KEY,
                                            binding, lambda: NOW_MS, self.state)

    def deliver(self, **over):
        i = {"v": 1, "operationId": OP, "ownerUserId": "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", "computerId": A,
             "generation": 2, "leaseEpoch": 9, "bootId": BOOT,
             "models": {"foreground": "claude-opus-5-5", "small": "claude-haiku-5-5"},
             "maxLaunches": 3, "notBefore": NOW_MS - 1000, "notAfter": NOW_MS + 600_000}
        i.update(over)
        self.delivered.append((i, panel_intent.sign(self.KEY, i)))

    def launch(self, h, argv=AUTH):
        with h.connect() as s:
            send(s, pc.OPEN, open_frame(argv))
            send(s, pc.STDIN_EOF)
            return frames(s)

    def counts(self):
        with open(os.path.join(self.state, panel_intent.COUNTER_FILE)) as f:
            return json.load(f)[OP]

    def test_container_peer_without_any_intent_is_not_authorized_and_nothing_runs(self):
        h = Harness(self, sess=self.sess, gate=self.gate)
        self.assertEqual(self.launch(h), [(pc.ERROR, b"not_authorized")])
        self.assertEqual(h.calls, [])

    def test_a_valid_intent_authorizes_exactly_max_launches(self):
        self.deliver()
        h = Harness(self, sess=self.sess, gate=self.gate)
        for _ in range(3):
            self.assertEqual(exit_of(self.launch(h, SESSION_ARGV)), 3)
        self.assertEqual(self.launch(h, SESSION_ARGV), [(pc.ERROR, b"not_authorized")])
        self.assertEqual(len(h.calls), 3)

    def test_probes_have_their_own_bounded_budget_and_never_spend_session_launches(self):
        self.deliver(maxLaunches=1)
        h = Harness(self, sess=self.sess, gate=self.gate)
        probes = (AUTH, ["--ignore-persisted-trust", *AUTH], list(panel_launch.SETTINGS_PROBE))
        for n in range(panel_intent.PROBE_LAUNCHES):
            self.assertEqual(exit_of(self.launch(h, probes[n % 3])), 3)
        self.assertEqual(self.counts(), {"used": 0, "probes": panel_intent.PROBE_LAUNCHES, "notAfter": NOW_MS + 600_000})
        self.assertEqual(self.launch(h, AUTH), [(pc.ERROR, b"not_authorized")])      # probes used up
        self.assertEqual(exit_of(self.launch(h, SESSION_ARGV)), 3)                     # the session launch is intact
        self.assertEqual(self.launch(h, SESSION_ARGV), [(pc.ERROR, b"not_authorized")])
        self.assertEqual(self.counts()["used"], 1)
        self.assertEqual(len(h.calls), panel_intent.PROBE_LAUNCHES + 1)

    def test_a_probe_still_needs_this_servers_current_intent(self):
        h = Harness(self, sess=self.sess, gate=self.gate)
        self.assertEqual(self.launch(h, AUTH), [(pc.ERROR, b"not_authorized")])       # none delivered
        self.deliver(operationId="44444444-2222-4333-8444-555555555555")
        self.assertEqual(self.launch(h, AUTH), [(pc.ERROR, b"not_authorized")])       # another operation
        self.deliver(notBefore=NOW_MS - 700_000, notAfter=NOW_MS - 100_000)
        self.assertEqual(self.launch(h, AUTH), [(pc.ERROR, b"not_authorized")])       # expired
        self.assertEqual(h.calls, [])
        self.assertFalse(os.path.exists(os.path.join(self.state, panel_intent.COUNTER_FILE)))   # nothing consumed

    def test_the_gate_is_told_which_launches_are_probes(self):
        gate = AllowGate(session())
        h = Harness(self, gate=gate)
        exit_of(self.launch(h, AUTH))
        exit_of(self.launch(h, SESSION_ARGV))
        exit_of(self.launch(h, AUTH + ["--extra"]))                                    # not a probe: refused before the gate
        self.assertEqual(gate.calls, [(OP, True), (OP, False)])
        h.server.rebind("44444444-2222-4333-8444-555555555555")
        exit_of(self.launch(h, AUTH))
        self.assertEqual(gate.calls[-1], ("44444444-2222-4333-8444-555555555555", True))

    def test_forged_other_operation_other_computer_or_other_models_never_launch(self):
        h = Harness(self, sess=self.sess, gate=self.gate)
        i = {"v": 1}
        self.delivered.append((i, "0" * 64))                                         # forged
        self.assertEqual(self.launch(h), [(pc.ERROR, b"not_authorized")])
        self.deliver(operationId="44444444-2222-4333-8444-555555555555")             # other operation
        self.assertEqual(self.launch(h), [(pc.ERROR, b"not_authorized")])
        self.deliver(computerId=B)                                                   # other computer
        self.assertEqual(self.launch(h), [(pc.ERROR, b"not_authorized")])
        self.deliver(models={"foreground": "claude-opus-5-5", "small": "claude-sonnet-5-5"})   # other models
        self.assertEqual(self.launch(h), [(pc.ERROR, b"not_authorized")])
        self.assertEqual(h.calls, [])


if __name__ == "__main__":
    unittest.main()
