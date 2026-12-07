"""Host end of the managed Claude Code panel channel (guest side is HOSTILE).

The host serves one unix socket per computer and boot in a host-owned directory
(socket_dir) that is bind-mounted read-only into that computer's guest at CONTAINER_DIR.
The image's process wrapper relays the extension's CLI request over it
(worker/claude-code/panel-relay.mjs); the host validates the request, builds the argv
and env itself (panel_launch.build_command) and runs the CLI through a `launcher` adapter
(production: the host's isolated native runtime, not built here). The guest never gets
a credential, a host path or a host environment variable.

Per connection, in this order and before reading a byte from the peer:
  1. SO_PEERCRED gives the connecting process; its /proc/<pid>/ns/pid and ns/mnt
     (st_dev, st_ino) must equal the expected container namespaces, read through the
     injected `expected_namespaces` callable at that moment. A pid of 0 (peer not
     visible from the host), a stat failure or a callable failure refuses.
  2. The host boot must still be the session's boot.
  3. At most MAX_ACTIVE sessions per computer (the extension starts its status checks and
     its session within milliseconds of each other); one more gets ERROR busy. A refused
     peer never takes a slot; a slot is freed when its session ends.
Then, per OPEN, before anything runs:
  4. The peer check proves only WHERE a caller is: guest root, repo code and Claude's own
     tools all pass it. Every launch also consumes one launch of a valid owner intent
     (panel_intent: MAC'd by the control plane under this epoch's control key, for one
     owner-attested operation) through the injected `intent_gate`, and that intent must be
     this server's operation, for this session's computer, generation and boot, and cover
     its models. A recorded probe (panel_launch.is_probe: exact argv, no prompt) consumes
     one of the operation's separate probe launches, never a session launch. No valid
     intent, or a used-up budget, is ERROR not_authorized, and nothing is launched.

stop_accepting() closes the listener and unlinks the socket (it leaves the guest) while the
running sessions go on; start() serves the socket again; close() does both and ends every
session. rebind() moves later launches to a renewed operation (panel_service).

Framing: `[u8 type][u32be length][payload]`, payload at most MAX_FRAME bytes.
  guest -> host: OPEN (JSON {"argv": [...]} or {"argv": [...], "cwd": "<the extension's
                 workspace folder>"}, exactly once, first), STDIN, STDIN_EOF;
  host -> guest: STDOUT, STDERR, EXIT (i32be exit code), ERROR (a fixed ASCII code).
Every frame is written whole under one lock, so each stream keeps its order. EXIT follows
the child's last stdout and stderr bytes. STDIN_EOF closes only the child's stdin; the
peer closing the socket (EOF) kills the child. A bad frame, an unknown or host-direction
type, a second OPEN, STDIN after STDIN_EOF or more than max_session_bytes from the guest
sends ERROR, kills the child and closes.

The server is bound to one PanelSession {computerId, generation, bootId, models, ...}.
OPEN carries only argv and a working folder: the guest cannot name a computer, generation,
model set or env, and every OPEN is run against the server's own session. The folder is only
a request: the launcher runs in it only if it is the workspace or below it
(panel_runtime.runtime_cwd), else in the workspace root.

The managed Codex panel uses the same server with another Protocol (codex_launch.PROTOCOL): its
own session type, argv builder (exactly the extension's measured app-server argv), no probes, and
its ci1 intent's model list; its socket lives in runDir/codex-panel/... and the guest sees it at
/run/ezil/codex-panel (CODEX_CONTAINER_DIR).
"""
import collections
import hashlib
import json
import os
import socket
import stat
import struct
import threading
import time
from dataclasses import dataclass
from typing import Callable

from .fsops import Refused
from . import panel_launch

OPEN, STDIN, STDIN_EOF, STDOUT, STDERR, EXIT, ERROR = 1, 2, 3, 4, 5, 6, 7
GUEST_TYPES = frozenset((OPEN, STDIN, STDIN_EOF))
HEADER = struct.Struct(">BI")
MAX_FRAME = 1 << 20
MAX_OPEN = 64 * 1024
DEFAULT_MAX_SESSION_BYTES = 256 << 20
READ_CHUNK = 64 * 1024
OPEN_TIMEOUT = 10.0
FAIL_DRAIN_SECONDS = 2.0
DRAIN_MAX_BYTES = 1 << 20
# Fixed codes the relay maps to fixed messages; nothing else is ever sent in ERROR.
ERROR_CODES = frozenset(("namespace", "stale", "busy", "protocol", "too_large", "refused", "launch_failed",
                         "not_authorized"))
MAX_ACTIVE = 4

# Where the guest sees the socket directory (the wrapper's panel_socket=).
CONTAINER_DIR = "/run/ezil/claude-panel"
# The managed Codex panel's (codex_guest.GUEST_SOCKET's directory).
CODEX_CONTAINER_DIR = "/run/ezil/codex-panel"
SOCKET_NAME = "panel.sock"
BIND_OPTIONS = ["ro", "nosuid", "nodev", "noexec"]
PEERCRED = struct.Struct("3i")
AREA, CODEX_AREA = "panel", "codex-panel"


@dataclass(frozen=True)
class Protocol:
    """What one kind of managed CLI launch needs from the server. Each callable is looked up at call time."""
    session_type: type
    build_command: Callable          # (guest argv, session) -> (argv, env); Refused for anything else
    is_probe: Callable               # (guest argv) -> True when the launch spends the probe budget
    gate_model: Callable             # (session) -> the model one launch is authorized for
    intent_matches: Callable         # (verified intent, session) -> True when it covers exactly the session's models


CLAUDE = Protocol(session_type=panel_launch.PanelSession,
                  build_command=lambda argv, s: panel_launch.build_command(argv, s),
                  is_probe=lambda argv: panel_launch.is_probe(argv),
                  gate_model=lambda s: s.model or s.models[0],
                  intent_matches=lambda intent, s: set(intent["models"].values()) == set(s.models))


class ProtocolError(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def encode(ftype, payload=b""):
    if len(payload) > MAX_FRAME:
        raise ValueError("frame too large")
    return HEADER.pack(ftype, len(payload)) + payload


def socket_dir_for(run_dir, computer_id, generation, boot_id, area=AREA):
    """Host-owned per-computer, per-generation, per-boot directory holding the socket. The
    computer and boot are a 16-hex digest, not two UUIDs: a unix socket path must fit
    sun_path (107 bytes), and runDir/panel/<uuid>/g<n>/<uuid>/panel.sock does not. `area` is
    "panel" (Claude) or "codex-panel" (Codex): never the same directory or socket."""
    if area not in (AREA, CODEX_AREA):
        raise Refused("panel_bad_area")
    key = hashlib.sha256(f"{computer_id}|{generation}|{boot_id}".encode()).hexdigest()[:16]
    return os.path.join(run_dir, area, f"g{generation}-{key}")


def socket_dir(run_dir, session):
    return socket_dir_for(run_dir, session.computerId, session.generation, session.bootId)


def bind_spec(run_dir, session):
    """The extra read-only bind of the socket directory for this computer's desktop."""
    return (socket_dir(run_dir, session), CONTAINER_DIR, list(BIND_OPTIONS))


def namespaces_of(pid, proc="/proc"):
    """{'pid': (st_dev, st_ino), 'mnt': (st_dev, st_ino)} of a process's namespaces."""
    out = {}
    for kind in ("pid", "mnt"):
        st = os.stat(f"{proc}/{int(pid)}/ns/{kind}")
        out[kind] = (st.st_dev, st.st_ino)
    return out


def current_boot_id():
    with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as f:
        return f.read().strip()


def _pairs(value):
    return tuple(value) if isinstance(value, (tuple, list)) and len(value) == 2 and all(type(v) is int for v in value) else None


def peer_in_namespaces(conn, expected_namespaces, proc="/proc"):
    """True only when the connecting process's pid and mnt namespaces are the expected ones."""
    try:
        pid, _uid, _gid = PEERCRED.unpack(conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, PEERCRED.size))
        if pid <= 0:
            return False
        got = namespaces_of(pid, proc)
        want = expected_namespaces()
        if not isinstance(want, dict):
            return False
        for kind in ("pid", "mnt"):
            w = _pairs(want.get(kind))
            if w is None or got[kind] != w:
                return False
        return True
    except Exception:  # noqa: BLE001 - any failure refuses
        return False


def _recv_exact(conn, n, at_boundary):
    buf = bytearray()
    while len(buf) < n:
        chunk = conn.recv(min(n - len(buf), READ_CHUNK))
        if not chunk:
            if at_boundary and not buf:
                return None
            raise ProtocolError("protocol")
        buf += chunk
    return bytes(buf)


def read_frame(conn):
    """(type, payload) or None on a clean EOF between frames."""
    head = _recv_exact(conn, HEADER.size, True)
    if head is None:
        return None
    ftype, length = HEADER.unpack(head)
    if length > MAX_FRAME:
        raise ProtocolError("too_large")
    if ftype not in GUEST_TYPES:
        raise ProtocolError("protocol")
    return ftype, (_recv_exact(conn, length, False) if length else b"")


def _no_duplicates(pairs):
    keys = [k for k, _ in pairs]
    if len(keys) != len(set(keys)):
        raise ProtocolError("protocol")
    return dict(pairs)


def parse_open_request(payload):
    """(argv, cwd or None) of an OPEN payload: exactly {"argv": [str, ...]}, optionally with
    "cwd": str."""
    if len(payload) > MAX_OPEN:
        raise ProtocolError("too_large")
    try:
        body = json.loads(payload.decode("utf-8", "strict"), object_pairs_hook=_no_duplicates)
    except (UnicodeDecodeError, ValueError):
        raise ProtocolError("protocol") from None
    if not (isinstance(body, dict) and set(body) in ({"argv"}, {"argv", "cwd"}) and isinstance(body["argv"], list)
            and all(isinstance(a, str) for a in body["argv"]) and isinstance(body.get("cwd", ""), str)):
        raise ProtocolError("protocol")
    return body["argv"], body.get("cwd")


def parse_open(payload):
    """The argv list of an OPEN payload (parse_open_request)."""
    return parse_open_request(payload)[0]


def exit_code(returncode):
    if returncode is None:
        return 255
    if returncode < 0:
        return 128 + (-returncode & 0x7F)
    return returncode & 0xFF


class _Conn:
    """One accepted peer: frames out under one lock."""

    def __init__(self, sock):
        self.sock = sock
        self.lock = threading.Lock()
        self.closed = False

    def send(self, ftype, payload=b""):
        data = encode(ftype, payload)
        with self.lock:
            self.sock.sendall(data)

    def error(self, code, drain=0.0):
        assert code in ERROR_CODES
        sent = False
        if self.lock.acquire(timeout=1.0):
            try:
                self.sock.sendall(encode(ERROR, code.encode("ascii")))
                sent = True
            except OSError:
                pass
            finally:
                self.lock.release()
        if sent and drain > 0:
            self._drain(drain)
        self.shutdown()

    def _drain(self, timeout):
        """Half-close, then read until the peer's EOF (or the deadline / byte cap). Closing a
        socket that still holds unread inbound bytes makes the kernel send RST, which can
        discard the ERROR frame the peer has not read yet: a host refusal then reads as a
        generic "closed the connection". Bounded, so a peer that never closes costs `timeout`."""
        deadline = time.monotonic() + timeout
        left = DRAIN_MAX_BYTES
        try:
            self.sock.shutdown(socket.SHUT_WR)
            while left > 0:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return
                self.sock.settimeout(remaining)
                chunk = self.sock.recv(min(left, 65536))
                if not chunk:
                    return
                left -= len(chunk)
        except (OSError, socket.timeout):
            pass

    def shutdown(self):
        try:
            self.sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def close(self):
        self.shutdown()
        try:
            self.sock.close()
        except OSError:
            pass


class PanelServer:
    """The per-computer panel socket. `launcher(argv, env, session, cwd)` returns a Popen-like
    object with binary stdin/stdout/stderr pipes, wait() and kill(); cwd is the guest's
    requested folder or None."""

    def __init__(self, path, session, expected_namespaces, launcher, *, intent_gate, operation_id, boot_id=current_boot_id,
                 max_session_bytes=DEFAULT_MAX_SESSION_BYTES, open_timeout=OPEN_TIMEOUT, proc="/proc", protocol=CLAUDE):
        if not isinstance(protocol, Protocol) or not isinstance(session, protocol.session_type):
            raise Refused("panel_bad_session")
        self.protocol = protocol
        if not callable(expected_namespaces) or not callable(launcher) or not callable(boot_id):
            raise Refused("panel_bad_server")
        if not callable(getattr(intent_gate, "authorize", None)) or not (isinstance(operation_id, str) and operation_id):
            raise Refused("panel_bad_server")
        self.operation_id = operation_id
        self.path = path
        self.session = session
        self.expected_namespaces = expected_namespaces
        self.launcher = launcher
        self.intent_gate = intent_gate
        self.boot_id = boot_id
        self.max_session_bytes = int(max_session_bytes)
        self.open_timeout = open_timeout
        self.proc = proc
        self._lock = threading.Lock()
        self._active = set()
        self._listener = None
        self._thread = None
        self._stopping = False
        # Recent refusal codes for the host log and tests; bounded, as the guest can loop connect().
        self.refusals = collections.deque(maxlen=256)

    # ── lifecycle ──────────────────────────────────────────────────────────────
    def start(self):
        """Serve the socket (again, after stop_accepting)."""
        if self._listener is not None:
            return self
        d = os.path.dirname(self.path)
        os.makedirs(d, mode=0o711, exist_ok=True)
        try:
            st = os.lstat(self.path)
            if not stat.S_ISSOCK(st.st_mode):
                raise Refused("panel_socket_path_taken")
            os.unlink(self.path)
        except FileNotFoundError:
            pass
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM | socket.SOCK_CLOEXEC)
        s.bind(self.path)
        os.chmod(self.path, 0o666)
        s.listen(8)
        self._stopping = False
        self._listener = s
        self._thread = threading.Thread(target=self._accept_loop, args=(s,), name="panel-accept", daemon=True)
        self._thread.start()
        return self

    def stop_accepting(self):
        """No new peer: close the listener and unlink the socket, so it leaves the guest. The
        running sessions are not touched."""
        self._stopping = True
        listener, self._listener = self._listener, None
        if listener is not None:
            try:
                listener.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            listener.close()
        try:
            if stat.S_ISSOCK(os.lstat(self.path).st_mode):
                os.unlink(self.path)
        except FileNotFoundError:
            pass
        thread, self._thread = self._thread, None
        if thread is not None:
            thread.join(5)

    @property
    def accepting(self):
        return self._listener is not None

    def close(self):
        self.stop_accepting()
        with self._lock:
            active = list(self._active)
        for session in active:
            session.abort()

    def rebind(self, operation_id):
        """Authorize later launches against a renewed operation (same computer, boot and
        models: panel_service checks). Running sessions are not touched."""
        if not (isinstance(operation_id, str) and operation_id):
            raise Refused("panel_bad_server")
        self.operation_id = operation_id

    def __enter__(self):
        return self.start()

    def __exit__(self, *exc):
        self.close()

    @property
    def active(self):
        with self._lock:
            return len(self._active)

    # ── admission ──────────────────────────────────────────────────────────────
    def _admit(self, sock):
        """None if this peer may start a session (and the slot is now taken), else a code."""
        if not peer_in_namespaces(sock, self.expected_namespaces, self.proc):
            return "namespace"
        try:
            if self.boot_id() != self.session.bootId:
                return "stale"
        except Exception:  # noqa: BLE001
            return "stale"
        return None

    def _accept_loop(self, listener):
        while not self._stopping:
            try:
                sock, _ = listener.accept()
            except OSError:
                return
            conn = _Conn(sock)
            code = self._admit(sock)
            session = None
            if code is None:
                with self._lock:
                    if len(self._active) >= MAX_ACTIVE:
                        code = "busy"
                    else:
                        session = _Session(self, conn)
                        self._active.add(session)
            if code is not None:
                self.refusals.append(code)
                conn.error(code)
                conn.close()
                continue
            threading.Thread(target=self._run, args=(session,), name="panel-session", daemon=True).start()

    def _release(self, session):
        with self._lock:
            self._active.discard(session)

    def authorize_launch(self, probe=False):
        """Consume one launch (a probe: one probe launch) of the current owner intent for the
        model this launch runs; True only if that intent is this server's operation, computer,
        generation and boot, with exactly this session's models. The gate checks the operation
        before it consumes anything. False otherwise (nothing is launched)."""
        s, p = self.session, self.protocol
        try:
            intent = self.intent_gate.authorize(p.gate_model(s), operation_id=self.operation_id, probe=probe)
        except Exception:  # noqa: BLE001 - Refused or anything else: not authorized
            return False
        try:
            return ((intent["operationId"], intent["computerId"], intent["generation"], intent["bootId"])
                    == (self.operation_id, s.computerId, s.generation, s.bootId)
                    and p.intent_matches(intent, s))
        except (KeyError, TypeError, AttributeError):
            return False

    def _run(self, session):
        try:
            session.run()
        finally:
            session.release()
            session.conn.close()


class _Session:
    def __init__(self, server, conn):
        self.server = server
        self.conn = conn
        self.child = None
        self.received = 0
        self.done = threading.Event()
        self._killed = False

    def release(self):
        """Free the computer's slot. Every end path calls this (after killing the child)
        BEFORE the peer can see the end, so a reconnect after EXIT or ERROR is never busy."""
        self.server._release(self)

    def fail(self, code):
        self.kill()
        self.release()
        self.conn.error(code, drain=FAIL_DRAIN_SECONDS)

    def abort(self):
        self.kill()
        self.release()
        self.conn.shutdown()

    def kill(self):
        child = self.child
        if child is not None and not self._killed:
            self._killed = True
            try:
                child.kill()
            except Exception:  # noqa: BLE001
                pass

    def _count(self, n):
        self.received += n + HEADER.size
        if self.received > self.server.max_session_bytes:
            raise ProtocolError("too_large")

    def run(self):
        conn, server = self.conn, self.server
        try:
            conn.sock.settimeout(server.open_timeout)
            first = read_frame(conn.sock)
            conn.sock.settimeout(None)
            if first is None:
                return
            ftype, payload = first
            self._count(len(payload))
            if ftype != OPEN:
                raise ProtocolError("protocol")
            argv, cwd = parse_open_request(payload)
        except ProtocolError as e:
            self.fail(e.code)
            return
        except (OSError, socket.timeout):
            self.fail("protocol")
            return
        try:
            cmd, env = server.protocol.build_command(argv, server.session)
        except Refused:
            self.fail("refused")
            return
        if not server.authorize_launch(probe=server.protocol.is_probe(argv)):
            self.fail("not_authorized")
            return
        try:
            self.child = server.launcher(cmd, env, server.session, cwd)
        except Exception:  # noqa: BLE001
            self.fail("launch_failed")
            return
        pumps = [threading.Thread(target=self._pump, args=(self.child.stdout, STDOUT), daemon=True),
                 threading.Thread(target=self._pump, args=(self.child.stderr, STDERR), daemon=True)]
        for p in pumps:
            p.start()
        waiter = threading.Thread(target=self._wait, args=(pumps,), daemon=True)
        waiter.start()
        try:
            self._read_guest()
        except ProtocolError as e:
            self.fail(e.code)
        except OSError:
            self.abort()
        waiter.join()

    def _read_guest(self):
        stdin_open = True
        while True:
            frame = read_frame(self.conn.sock)
            if frame is None:
                # Peer gone. After EXIT this is the normal end; before it, kill the child.
                if not self.done.is_set():
                    self.kill()
                    self.release()
                return
            ftype, payload = frame
            self._count(len(payload))
            if ftype == STDIN and stdin_open:
                try:
                    self.child.stdin.write(payload)
                    self.child.stdin.flush()
                except (BrokenPipeError, ValueError, OSError):
                    pass
            elif ftype == STDIN_EOF and stdin_open:
                stdin_open = False
                try:
                    self.child.stdin.close()
                except (BrokenPipeError, OSError):
                    pass
            else:
                raise ProtocolError("protocol")

    def _pump(self, stream, ftype):
        try:
            fd = stream.fileno()
            while True:
                chunk = os.read(fd, READ_CHUNK)
                if not chunk:
                    return
                self.conn.send(ftype, chunk)
        except (OSError, ValueError):
            # The peer is gone: stop forwarding, and make sure the child does not linger.
            self.kill()
            while True:
                try:
                    if not os.read(stream.fileno(), READ_CHUNK):
                        return
                except (OSError, ValueError):
                    return

    def _wait(self, pumps):
        for p in pumps:
            p.join()
        code = exit_code(self.child.wait())
        for s in (self.child.stdin, self.child.stdout, self.child.stderr):
            try:
                s.close()
            except Exception:  # noqa: BLE001
                pass
        if not self._killed:
            try:
                self.conn.send(EXIT, struct.pack(">i", code))
            except OSError:
                pass
        self.done.set()
        # The session is over: free the slot, then unblock the guest reader.
        self.release()
        self.conn.shutdown()
