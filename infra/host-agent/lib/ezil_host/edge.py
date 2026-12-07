"""Host edge: the only thing cloudflared forwards to (GATEWAY-CONTRACT-v1 GW-2, GW-3, GW-5).

Listens on 127.0.0.1:edgePort (the tunnel's ingress target). Every request must carry
`x-ezil-gw: gw1.<ts>.<hex>` = HMAC-SHA256(control.key, "gw1|ts|computerId|generation|
leaseEpoch|METHOD|path"), bound to THIS host's lease and fresh within -120 s/+5 s. A
missing or bad header is answered 401 and NOTHING is forwarded; the header is stripped
before forwarding.

Routing is by the signed path only:
  /__p/<port><path>                 -> the desktop at edgeUpstreamHost:<port><path>, for the
                                       ports the Cloudflare route exposes (8181 neko, 8080
                                       guacamole, 3002 app preview, 8443 code-server);
  POST /__ezil/control/stop[/<warn>] -> the agent's `stop` (warn 0..900 s);
  POST /__ezil/control/fence         -> the agent's `fence`.
  POST /__ezil/control/restart-desktop/<requestId> -> the desktop unit only.
  POST /__ezil/control/ice/<sha256(body)>, GET /__ezil/control/desktop -> GW-5 (aws-ice.ts);
  POST /__ezil/control/export/<sha256(body)> -> the agent's `export` (REVERSE-MOVE-CONTRACT §2.2),
                                       then the job's status from disk;
  GET /__ezil/control/export/{status,head,chunk/<i>} -> served by the edge FROM DISK
                                       (export.py's state and staged chunks), never the agent.
  POST /__ezil/control/profile-browser/<sha256(body)> -> the desktop sidecar's one fixed private
                                       route, with this boot's capability (staging hosts only).
  POST /__ezil/control/panel-intent/<sha256(body)> -> the managed panel's owner intent, verified
                                       for this host and stored in runDir (panel_intent_store.py).
  POST /__ezil/control/codex-intent/<sha256(body)> -> the managed Codex panel's owner intent (ci1), the same
                                       way, in its own store (codex_intent.py).
  POST /__ezil/control/open-url/<sha256(body)> -> the agent's `open-url`: a checked loopback dev link opened in
                                       the desktop's visible Chromium, which is then raised (aws-open-url.ts).
Anything else is 404.

One request per connection (the upstream gets `Connection: close`), so a second request on
a kept-alive client connection can never ride through unverified. A WebSocket upgrade that
the desktop accepts (101) becomes a raw two-way pipe, which is a WebSocket by then.

Presence (GW-3): every verified request, and one shared tick every 30 s while any verified
WebSocket stays open, is reported to the agent as a `presence` command on its root-only control socket. The
edge is that socket's only client, so it owns the per-epoch `seq` (the agent refuses any seq
at or below its persisted high-water mark). Presence is throttled to one command per 15 s:
the idle window is 600 s, and every command costs the agent an fsync.

The edge never renews a lease and makes no outbound call except to the desktop and the
agent socket. Stdlib only.
"""
import base64
import hashlib
import hmac
import json
import os
import posixpath
import re
import socket
import threading
import time
from urllib.parse import unquote

from . import agent as agentmod
from . import codex_intent
from . import desktop
from . import export
from . import fsops
from . import panel_intent_store
from . import standalone_git
from .fsops import Refused

GW_HEADER = "x-ezil-gw"
SKEW_PAST, SKEW_FUTURE = 120, 5
PRESENCE_MIN_INTERVAL = 15
WS_PRESENCE_INTERVAL = 30
MAX_HEAD = 32768
MAX_CHUNK_LINE = 1024
PORTS = (8181, 8080, 3002, 8443)
# Desktop-local ports the public edge never reaches, directly or through code-server's
# /proxy/<port> and /absproxy/<port>: 5679, the assignment preload; 47631, OpenCode's loopback
# relay (defense in depth: it is not in PORTS either).
RESERVED_PORTS = frozenset((5679, 47631))
GW_RE = re.compile(r"^gw1\.(\d{1,12})\.([0-9a-f]{64})$")
UUID_RE = re.compile(r"^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$")
METHOD_RE = re.compile(r"^[A-Z]{1,16}$")
PATH_RE = re.compile(r"^/[\x21-\x7e]{0,2047}$")
PROXY_RE = re.compile(r"^/__p/(\d{4,5})(/[\x21-\x7e]*)?$")
CONTROL_RE = re.compile(r"^/__ezil/control/(stop|fence)(?:/(\d{1,3}))?$")
# GW-5 `ice` (worker/src/aws-ice.ts): the body is not covered by the path-only gw1 signature,
# so its sha256 is IN the signed path and the body must hash to it. `desktop`: status, no body.
ICE_RE = re.compile(r"^/__ezil/control/ice/([0-9a-f]{64})$")
DESKTOP_STATUS_PATH = "/__ezil/control/desktop"
RESTART_RE = re.compile(r"^/__ezil/control/restart-desktop/([0-9a-f]{64})$")
MAX_ICE_BODY = 16384
# Reverse move export (§2.2). The signature covers the path only, so the POST body's sha256 is in
# the signed path; status, head and chunk take no input but the chunk index in the path.
EXPORT_POST_RE = re.compile(r"^/__ezil/control/export/([0-9a-f]{64})$")
EXPORT_STATUS_PATH = "/__ezil/control/export/status"
EXPORT_HEAD_PATH = "/__ezil/control/export/head"
EXPORT_CHUNK_RE = re.compile(r"^/__ezil/control/export/chunk/(.*)$")
CHUNK_INDEX_RE = re.compile(r"0|[1-9][0-9]{0,2}")   # decimal, no leading zeros, below 512 chunks
EXPORT_CL_RE = re.compile(r"[0-9]{1,4}")
MAX_EXPORT_BODY = 1024
# Per-tab Code folder continuity (worker/src/code-folder.ts; the Worker's walk is code-folder-resolve.ts):
# is <dataMount>/workspace/<rel> a real directory, no symlink followed? The body {"v":1,"rel":…} is not
# covered by the path-only gw1 signature, so its sha256 is in the signed path. Answers a code, never rel.
FOLDER_RE = re.compile(r"^/__ezil/control/folder/([0-9a-f]{64})$")
FOLDER_CL_RE = re.compile(r"[1-9][0-9]{0,3}")
MAX_FOLDER_BODY = 4096
STANDALONE_REPO_RE = re.compile(r"^/__ezil/control/standalone-repo-open/([0-9a-f]{64})$")
STANDALONE_STATUS_RE = re.compile(r"^/__ezil/control/standalone-repo-open-status/([0-9a-f]{64})$")
# The staging Profile Builder's private browser request (the Worker AWS branch of /sandbox/:name/browser-observe). The edge
# builds the upstream request itself: one fixed sidecar port and path, the body's sha256 in the signed path,
# and its own runDir capability as the bearer. 9223/9222 are never proxied (`PORTS` excludes them).
BROWSER_RE = re.compile(r"^/__ezil/control/profile-browser/([0-9a-f]{64})$")
BROWSER_SIDECAR_PORT = 9223
BROWSER_SIDECAR_PATH = "/internal/mcp-browser-observe"
MAX_BROWSER_BODY = 4096
# A public page projection stays under 16 KiB; only a public tab capture (one masked JPEG) needs up to 96 KiB.
MAX_BROWSER_RESPONSE = 98304
# The managed panel's owner intent (worker/src/aws-panel-intent.ts): the body {"v":1,"intent":…,"mac":…} is not
# covered by the path-only gw1 signature, so its sha256 is in the signed path and the body must hash to it.
PANEL_INTENT_RE = re.compile(r"^/__ezil/control/panel-intent/([0-9a-f]{64})$")
PANEL_INTENT_CL_RE = re.compile(r"[1-9][0-9]{0,3}")
# The managed Codex panel's owner intent (ci1, codex_intent.py): the same delivery, its own route and store.
CODEX_INTENT_RE = re.compile(r"^/__ezil/control/codex-intent/([0-9a-f]{64})$")
# A loopback dev link to open in the visible Chromium (worker/src/aws-open-url.ts): the body {"v":1,"url":…} is not
# covered by the path-only gw1 signature, so its sha256 is in the signed path and the body must hash to it.
OPEN_URL_PATH_RE = re.compile(r"^/__ezil/control/open-url/([0-9a-f]{64})$")
MAX_OPEN_URL_BODY = 4096
OPEN_URL_ERRORS = frozenset({"open_url_invalid", "desktop_unavailable", "browser_open_failed", "focus_switch_failed"})
BROWSER_TIMEOUT = 9

STREAM_BLOCK = 65536
# The agent's own refusals of an `export` message (agent.handle): 409 export_invalid. Any other
# answer that is not ok, an empty one included, is 503 agent_unavailable.
AGENT_REFUSALS = frozenset({"export_invalid", "bad_json", "bad_mac", "wrong_epoch", "bad_ts", "stale_request",
                            "bad_seq", "replayed"})
FORWARDING_HEADERS = {"forwarded", "via", "x-real-ip", "true-client-ip", "cf-connecting-ip",
                      "cf-connecting-ipv6", "cf-pseudo-ipv4", "cf-visitor"}
HOP_BY_HOP = {"connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization",
              "te", "trailer", "upgrade"}


def gateway_payload(binding, ts, method, path):
    """The canonical gw1 string; ValueError on anything that could break the framing."""
    if not isinstance(binding.get("computerId"), str) or not UUID_RE.match(binding["computerId"]):
        raise ValueError("gw_invalid_binding")
    for k in ("generation", "leaseEpoch"):
        v = binding.get(k)
        if not isinstance(v, int) or isinstance(v, bool) or v < 1:
            raise ValueError("gw_invalid_binding")
    if not isinstance(ts, int) or isinstance(ts, bool) or ts <= 0:
        raise ValueError("gw_invalid_ts")
    if not METHOD_RE.match(method or "") or not PATH_RE.match(path or "") or "|" in path:
        raise ValueError("gw_invalid_request")
    return f"gw1|{ts}|{binding['computerId']}|{binding['generation']}|{binding['leaseEpoch']}|{method}|{path}"


def verify_gw(header, key, binding, method, path, now):
    """(True, None) or (False, error). `binding` is this host's lease."""
    if header is None:
        return False, "gw_missing"
    m = GW_RE.match(header)
    if not m:
        return False, "gw_malformed"
    ts = int(m.group(1))
    if ts < now - SKEW_PAST or ts > now + SKEW_FUTURE:
        return False, "gw_stale"
    try:
        payload = gateway_payload(binding, ts, method, path)
    except ValueError:
        return False, "gw_invalid_request"
    want = hmac.new(key, payload.encode(), hashlib.sha256).hexdigest()
    return (True, None) if hmac.compare_digest(want, m.group(2)) else (False, "gw_bad_mac")


def load_key(cfg):
    with open(os.path.join(cfg.stateDir, "control.key"), "rb") as f:
        key = f.read()
    if len(key) < 32:
        raise Refused("edge_control_key_invalid")
    return key


class Sequencer:
    """The agent control socket's single client: monotonic seq, signed commands, throttled presence."""

    def __init__(self, cfg, lease, key, clock=time.time, log=lambda m: print(m, flush=True),
                 monotonic=time.monotonic):
        self.cfg, self.lease, self.key, self.clock, self.log = cfg, lease, key, clock, log
        self.monotonic = monotonic
        self.lock = threading.Lock()
        self.seq = self._persisted_seq()
        self.last_presence = None

    def _persisted_seq(self):
        try:
            with open(os.path.join(self.cfg.stateDir, "control-seq.json")) as f:
                d = json.load(f)
            if d.get("leaseEpoch") == self.lease["leaseEpoch"] and isinstance(d.get("seq"), int):
                return d["seq"]
        except (OSError, ValueError, AttributeError):
            pass
        return 0

    def _send_once(self, msg):
        msg["mac"] = agentmod.sign(self.key, msg)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(10)
        try:
            s.connect(os.path.join(self.cfg.runDir, "control.sock"))
            s.sendall((json.dumps(msg) + "\n").encode())
            data = b""
            while not data.endswith(b"\n") and len(data) < 65536:
                chunk = s.recv(4096)
                if not chunk:
                    break
                data += chunk
        finally:
            s.close()
        return json.loads(data or b"{}")

    def send(self, op, **fields):
        with self.lock:
            if op == "presence":
                now = self.monotonic()
                if self.last_presence is not None and now - self.last_presence < PRESENCE_MIN_INTERVAL:
                    return None
            for attempt in (1, 2):
                self.seq = max(self.seq + 1, int(self.clock() * 1000))
                msg = {"op": op, "leaseEpoch": self.lease["leaseEpoch"], "ts": self.clock(), "seq": self.seq, **fields}
                try:
                    resp = self._send_once(msg)
                finally:
                    if op == "presence":
                        # Include delivery time and failures in the shared throttle.
                        self.last_presence = self.monotonic()
                if resp.get("error") == "replayed" and attempt == 1:
                    self.seq = max(self.seq, self._persisted_seq())
                    if op != "presence":
                        continue   # presence retries must wait for the shared throttle
                return resp
        return {"ok": False, "error": "replayed"}

    def presence(self):
        try:
            resp = self.send("presence")
        except (OSError, ValueError) as e:
            self.log(f"edge: presence not delivered: {type(e).__name__}")
            return None
        if resp is not None and not resp.get("ok"):
            self.log(f"edge: presence refused: {resp.get('error')}")
        return resp


class _Head:
    def __init__(self, method, target, version, headers, rest):
        self.method, self.target, self.version, self.headers, self.rest = method, target, version, headers, rest

    def get(self, name):
        vals = [v for k, v in self.headers if k.lower() == name]
        return vals

    def one(self, name):
        vals = self.get(name)
        return vals[0] if len(vals) == 1 else None


def read_head(sock):
    buf = b""
    while b"\r\n\r\n" not in buf:
        if len(buf) > MAX_HEAD:
            raise ValueError("head_too_large")
        chunk = sock.recv(8192)
        if not chunk:
            raise ValueError("eof")
        buf += chunk
    raw, rest = buf.split(b"\r\n\r\n", 1)
    if len(raw) > MAX_HEAD:
        raise ValueError("head_too_large")
    lines = raw.decode("latin-1").split("\r\n")
    parts = lines[0].split(" ")
    if len(parts) != 3 or not parts[2].startswith("HTTP/1."):
        raise ValueError("bad_request_line")
    headers, seen = [], set()
    for line in lines[1:]:
        if "\r" in line or "\n" in line or ":" not in line or line[0] in " \t":
            raise ValueError("bad_header")
        k, v = line.split(":", 1)
        if not k or k.strip() != k:
            raise ValueError("bad_header")
        lk = k.lower()
        if lk in {"host", "content-length", "transfer-encoding"} and lk in seen:
            raise ValueError("duplicate_header")
        seen.add(lk)
        headers.append((k, v.strip()))
    return _Head(parts[0], parts[1], parts[2], headers, rest)


def _reply(sock, status, body, extra=()):
    reason = {200: "OK", 202: "Accepted", 400: "Bad Request", 401: "Unauthorized", 404: "Not Found", 409: "Conflict",
              502: "Bad Gateway", 503: "Service Unavailable"}.get(status, "Error")
    data = json.dumps(body).encode()
    head = [f"HTTP/1.1 {status} {reason}", "Content-Type: application/json", f"Content-Length: {len(data)}",
            "Connection: close", *extra]
    try:
        sock.sendall(("\r\n".join(head) + "\r\n\r\n").encode() + data)
    except OSError:
        pass


def _recv_exact(sock, n, pending):
    out, buf = [], pending
    while n > 0:
        if not buf:
            buf = sock.recv(min(65536, n))
            if not buf:
                raise ValueError("eof")
        take, buf = buf[:n], buf[n:]
        out.append(take)
        n -= len(take)
    return b"".join(out), buf


def _forward_body(client, upstream, head):
    """Forward exactly the request body: Content-Length bytes, or a chunked stream up to its
    terminator. Both, or a malformed length, is refused (request smuggling)."""
    te, cl = head.get("transfer-encoding"), head.get("content-length")
    pending = head.rest
    if te and cl:
        raise ValueError("ambiguous_length")
    if cl:
        if len(cl) != 1 or not cl[0].isdigit():
            raise ValueError("bad_length")
        data, pending = _recv_exact(client, int(cl[0]), pending)
        upstream.sendall(data)
        return pending
    if te:
        if len(te) != 1 or te[0].lower() != "chunked":
            raise ValueError("bad_transfer_encoding")
        while True:
            while b"\r\n" not in pending:
                if len(pending) > MAX_CHUNK_LINE:
                    raise ValueError("bad_chunk")
                more = client.recv(8192)
                if not more:
                    raise ValueError("eof")
                pending += more
            line, pending = pending.split(b"\r\n", 1)
            size_txt = line.split(b";", 1)[0].strip()
            if not re.fullmatch(rb"[0-9a-fA-F]{1,8}", size_txt):
                raise ValueError("bad_chunk")
            size = int(size_txt, 16)
            if size == 0:
                # Withhold the final chunk until the empty trailer section is verified.
                terminator, pending = _recv_exact(client, 2, pending)
                if terminator != b"\r\n":
                    raise ValueError("trailers_not_allowed")
                upstream.sendall(line + b"\r\n\r\n")
                return pending
            upstream.sendall(line + b"\r\n")
            data, pending = _recv_exact(client, size + 2, pending)
            if not data.endswith(b"\r\n"):
                raise ValueError("bad_chunk")
            upstream.sendall(data)
    return pending


def _fixed_exchange(host, port, request):
    """One request on a fresh connection: (status, parsed JSON body). The response must declare a
    Content-Length within MAX_BROWSER_RESPONSE and carry exactly that many bytes."""
    deadline = time.monotonic() + BROWSER_TIMEOUT
    with socket.create_connection((host, port), timeout=3) as up:
        up.settimeout(BROWSER_TIMEOUT)
        up.sendall(request)
        buf = b""
        while b"\r\n\r\n" not in buf:
            if len(buf) > MAX_HEAD or time.monotonic() > deadline:
                raise ValueError("browser_head")
            data = up.recv(8192)
            if not data:
                raise ValueError("browser_eof")
            buf += data
        raw, rest = buf.split(b"\r\n\r\n", 1)
        lines = raw.decode("latin-1").split("\r\n")
        parts = lines[0].split(" ", 2)
        if len(parts) < 2 or not parts[0].startswith("HTTP/1.") or not re.fullmatch(r"[0-9]{3}", parts[1]):
            raise ValueError("browser_status")
        lengths = [v.strip() for k, _, v in (line.partition(":") for line in lines[1:]) if k.strip().lower() == "content-length"]
        if any(k.strip().lower() == "transfer-encoding" for k, _, _ in (line.partition(":") for line in lines[1:])) \
                or len(lengths) != 1 or not re.fullmatch(r"[0-9]{1,5}", lengths[0]) or int(lengths[0]) > MAX_BROWSER_RESPONSE:
            raise ValueError("browser_length")
        need = int(lengths[0])
        while len(rest) < need:
            if time.monotonic() > deadline:
                raise ValueError("browser_timeout")
            data = up.recv(min(65536, need - len(rest)))
            if not data:
                raise ValueError("browser_eof")
            rest += data
        if len(rest) != need:
            raise ValueError("browser_length")
        return int(parts[1]), json.loads(rest.decode("utf-8", "strict"))


def _pipe(a, b, stop):
    try:
        while not stop.is_set():
            data = a.recv(65536)
            if not data:
                break
            b.sendall(data)
    except OSError:
        pass
    finally:
        stop.set()
        for s in (a, b):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


class Edge:
    def __init__(self, cfg, lease, key, sequencer=None, clock=time.time, log=lambda m: print(m, flush=True),
                 boot_id=panel_intent_store.current_boot_id):
        self.cfg, self.lease, self.key, self.clock, self.log = cfg, lease, key, clock, log
        self.boot_id = boot_id
        self.seq = sequencer or Sequencer(cfg, lease, key, clock, log)
        self.upstream_host = cfg.get("edgeUpstreamHost") or desktop.CT_IP
        self.ports = tuple(int(p) for p in (cfg.get("edgePorts") or PORTS))
        self.binding = {"computerId": lease["computerId"], "generation": lease["generation"],
                        "leaseEpoch": lease["leaseEpoch"]}
        sandbox_id = cfg.get("sandboxId") or lease.get("sandboxId")
        zone = cfg.get("zone") or lease.get("zone")
        # These fields are trusted configuration (enrollment writes them into the lease),
        # never inferred from a request. Browser hosts are the Worker's
        # `aws-<port>-<sandboxId>-aws.<zone>` (worker/src/aws-origin.ts): the fixed `-aws`
        # suffix is what the Worker's narrow route claims.
        self.browser_host_re = None
        if isinstance(sandbox_id, str) and sandbox_id and isinstance(zone, str) and zone:
            self.browser_host_re = re.compile(
                r"aws-(8181|8080|3002|8443)-" + re.escape(sandbox_id) + r"-aws\." + re.escape(zone))
        self._ws_lock = threading.Lock()
        self._websockets = 0

    # ------------------------------------------------------------------ one request
    def handle(self, client):
        client.settimeout(30)
        try:
            head = read_head(client)
        except (ValueError, OSError):
            _reply(client, 400, {"ok": False, "error": "bad_request"})
            return
        path = head.target.split("?", 1)[0]
        query = head.target[len(path):]
        gw = head.get(GW_HEADER)
        ok, err = verify_gw(gw[0] if len(gw) == 1 else (None if not gw else "multiple"), self.key, self.binding,
                            head.method, path, int(self.clock()))
        if not ok:
            _reply(client, 401, {"ok": False, "error": err})
            return
        m = BROWSER_RE.fullmatch(path)
        if m:
            # Like Cloudflare's observeExistingBrowser: uses a running desktop, never counts as presence.
            self._browser_observe(client, head, m.group(1), query)
            return
        self.seq.presence()
        restart = RESTART_RE.fullmatch(path)
        if restart:
            # Every input is in the signed path. No query/body or arbitrary command.
            lengths = head.get("content-length")
            if head.method != "POST" or query or head.get("transfer-encoding") or lengths not in ([], ["0"]) or head.rest:
                _reply(client, 400, {"ok": False, "error": "restart_unavailable"})
                return
            self._agent(client, "restart-desktop", requestId=restart.group(1))
            return
        repo = STANDALONE_REPO_RE.fullmatch(path)
        status = STANDALONE_STATUS_RE.fullmatch(path)
        if repo or status:
            self._standalone_repo(client, head, repo.group(1) if repo else status.group(1), query, status is not None)
            return
        m = EXPORT_POST_RE.match(path)
        if m:
            self._export_post(client, head, m.group(1), query)
            return
        m = FOLDER_RE.match(path)
        if m:
            self._folder(client, head, m.group(1), query)
            return
        if path in (EXPORT_STATUS_PATH, EXPORT_HEAD_PATH) or EXPORT_CHUNK_RE.match(path):
            self._export_get(client, head, path, query)
            return
        m = CONTROL_RE.match(path)
        if m:
            self._control(client, head, m)
            return
        m = ICE_RE.match(path)
        if m:
            self._ice(client, head, m.group(1), query)
            return
        m = PANEL_INTENT_RE.fullmatch(path)
        if m:
            self._panel_intent(client, head, m.group(1), query)
            return
        m = CODEX_INTENT_RE.fullmatch(path)
        if m:
            self._panel_intent(client, head, m.group(1), query, store=codex_intent.STORE)
            return
        m = OPEN_URL_PATH_RE.fullmatch(path)
        if m:
            self._open_url(client, head, m.group(1), query)
            return
        if path == DESKTOP_STATUS_PATH:
            self._desktop_status(client, head, query)
            return
        m = PROXY_RE.match(path)
        if not m:
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        port = int(m.group(1))
        target = m.group(2) or "/"
        code_proxy = None
        if port == 8443:
            normalized = "/" + unquote(target).replace(chr(92), "/").lstrip("/")
            code_proxy = re.match(r"^/(?:preview(?:-ws)?/)?(?:absproxy|proxy)/(\d+)(?:/|$)",
                                  posixpath.normpath(normalized))
        if port in RESERVED_PORTS or port not in self.ports or (code_proxy and int(code_proxy.group(1)) in RESERVED_PORTS):
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        self._proxy(client, head, port, target + query)

    def _control(self, client, head, m):
        if head.method != "POST":
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        op, warn = m.group(1), m.group(2)
        fields = {}
        if warn is not None:
            if op != "stop" or int(warn) > agentmod.MAX_WARN:
                _reply(client, 400, {"ok": False, "error": "bad_warn"})
                return
            fields["warnSeconds"] = int(warn)
        if op == "fence":
            fields["newEpoch"] = "control_plane"
        try:
            resp = self.seq.send(op, reason="control_plane", **fields) if op == "stop" else self.seq.send(op, **fields)
        except (OSError, ValueError):
            _reply(client, 503, {"ok": False, "error": "agent_unavailable"})
            return
        _reply(client, 200 if resp.get("ok") else 409, resp)

    def _agent(self, client, op, **fields):
        try:
            resp = self.seq.send(op, **fields)
        except (OSError, ValueError):
            _reply(client, 503, {"ok": False, "error": "agent_unavailable"})
            return
        # The agent never answers with the config; pass only its own keys through.
        _reply(client, 200 if resp.get("ok") else 409,
               {k: resp[k] for k in ("ok", "state", "error", "configured", "expiresAt", "desktop", "ice",
                                     "unit", "restartsExhausted", "bootId", "aiConfigured",
                                     "profileEditor", "profileEditorConfigured",
                                     "codeBrowser", "codeBrowserConfigured",
                                     "codeBrowserSessions", "codeBrowserSessionsConfigured",
                                     "browserOpenUrl") if k in resp})

    def _ice(self, client, head, digest, query):
        """POST /__ezil/control/ice/<sha256>: a Content-Length body (no chunking, at most
        MAX_ICE_BODY) whose sha256 equals the signed digest, relayed to the agent as `ice`.
        The body holds TURN credentials and the neko values: never logged, never echoed."""
        cl, te = head.get("content-length"), head.get("transfer-encoding")
        if head.method != "POST" or query:
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        if te or len(cl) != 1 or not cl[0].isdigit() or not 0 < int(cl[0]) <= MAX_ICE_BODY:
            _reply(client, 400, {"ok": False, "error": "ice_body_invalid"})
            return
        try:
            body, _ = _recv_exact(client, int(cl[0]), head.rest)
        except (ValueError, OSError):
            _reply(client, 400, {"ok": False, "error": "ice_body_invalid"})
            return
        if not hmac.compare_digest(hashlib.sha256(body).hexdigest(), digest):
            _reply(client, 400, {"ok": False, "error": "ice_digest_mismatch"})
            return
        try:
            config = json.loads(body)
        except ValueError:
            config = None
        if not isinstance(config, dict):
            _reply(client, 400, {"ok": False, "error": "ice_config_invalid"})
            return
        self._agent(client, "ice", config=config)

    def _panel_intent(self, client, head, digest, query, store=panel_intent_store.PANEL):
        """POST /__ezil/control/panel-intent/<sha256>: exactly Content-Length bytes (1..4096, no
        chunking), hashed BEFORE parsing and compared with the signed digest, then verified as a
        `pi1` owner intent for THIS host's computer, generation, lease epoch and boot under this
        epoch's control key, and stored atomically in runDir (panel_intent_store.deliver).
        Answers 200 {"ok": true, "state": stored|unchanged, "operationId", "notAfter"}; a refused
        intent is 409 with the verifier's code. The MAC is never logged or echoed.
        POST /__ezil/control/codex-intent/<sha256> is the same for a `ci1` intent (codex_intent.STORE),
        with codex_intent_* codes."""
        p = store.prefix
        cl, te = head.get("content-length"), head.get("transfer-encoding")
        if head.method != "POST" or query:
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        if te or len(cl) != 1 or not PANEL_INTENT_CL_RE.fullmatch(cl[0]) or int(cl[0]) > panel_intent_store.MAX_BODY:
            _reply(client, 400, {"ok": False, "error": f"{p}_body_invalid"})
            return
        try:
            body, _ = _recv_exact(client, int(cl[0]), head.rest)
        except (ValueError, OSError):
            _reply(client, 400, {"ok": False, "error": f"{p}_body_invalid"})
            return
        if not hmac.compare_digest(hashlib.sha256(body).hexdigest(), digest):
            _reply(client, 400, {"ok": False, "error": f"{p}_digest_mismatch"})
            return
        try:
            binding = {**self.binding, "bootId": self.boot_id()}
            stored = store.deliver(self.cfg.runDir, self.key, binding, body, int(self.clock() * 1000))
        except Refused as e:
            _reply(client, 409, {"ok": False, "error": e.code})
            return
        except (OSError, ValueError):
            _reply(client, 503, {"ok": False, "error": f"{p}_unavailable"})
            return
        _reply(client, 200, {"ok": True, **stored})

    # ------------------------------------------------------------ loopback dev link -> visible Chromium
    def _open_url(self, client, head, digest, query):
        """POST /__ezil/control/open-url/<sha256>: exactly Content-Length bytes (1..4096, no chunking, nothing
        after), hashed BEFORE parsing and compared with the signed digest; the body is {"v":1,"url":…} and
        nothing else (no duplicate keys), the url passing desktop.open_url_valid. Relayed to the agent as
        `open-url`. Answers 200 {"ok": true}, 409 {"ok": false, "error": <one of OPEN_URL_ERRORS>}, or 503
        agent_unavailable; never the url, never the agent's other fields."""
        cl, te = head.get("content-length"), head.get("transfer-encoding")
        if head.method != "POST" or query:
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        if te or len(cl) != 1 or not FOLDER_CL_RE.fullmatch(cl[0]) or int(cl[0]) > MAX_OPEN_URL_BODY:
            _reply(client, 400, {"ok": False, "error": "open_url_invalid"})
            return
        try:
            body, trailing = _recv_exact(client, int(cl[0]), head.rest)
        except (ValueError, OSError):
            _reply(client, 400, {"ok": False, "error": "open_url_invalid"})
            return
        if trailing:
            _reply(client, 400, {"ok": False, "error": "open_url_invalid"})
            return
        if not hmac.compare_digest(hashlib.sha256(body).hexdigest(), digest):
            _reply(client, 400, {"ok": False, "error": "open_url_digest_mismatch"})
            return

        def no_duplicates(pairs):
            keys = [k for k, _ in pairs]
            if len(keys) != len(set(keys)):
                raise ValueError("duplicate_key")
            return dict(pairs)
        try:
            req = json.loads(body.decode("utf-8", "strict"), object_pairs_hook=no_duplicates)
        except ValueError:
            req = None
        if (not isinstance(req, dict) or sorted(req) != ["url", "v"] or type(req["v"]) is not int or req["v"] != 1
                or not desktop.open_url_valid(req["url"])):
            _reply(client, 400, {"ok": False, "error": "open_url_invalid"})
            return
        try:
            resp = self.seq.send("open-url", url=req["url"])
        except (OSError, ValueError, AttributeError):    # AttributeError: a reply that is not an object
            resp = None
        if isinstance(resp, dict) and resp.get("ok") is True:
            _reply(client, 200, {"ok": True})
            return
        error = resp.get("error") if isinstance(resp, dict) else None
        if isinstance(error, str) and error in OPEN_URL_ERRORS:
            _reply(client, 409, {"ok": False, "error": error})
            return
        _reply(client, 503, {"ok": False, "error": "agent_unavailable"})

    # ------------------------------------------------------------ per-tab Code folder continuity
    def _folder(self, client, head, digest, query):
        """POST /__ezil/control/folder/<sha256>: exactly Content-Length bytes (1..4096, no chunking),
        hashed BEFORE parsing and compared with the signed digest; the body is {"v":1,"rel":…} and
        nothing else, rel lexically plain (fsops.plain_rel). Walks <dataMount>/workspace/<rel> with
        fsops.classify_dir_below (lstat + O_DIRECTORY|O_NOFOLLOW per component; nothing created).
        Answers 200 {"ok": true, "result": ok|missing|not_directory|symlink}; rel is never echoed or
        logged. Read-only and idempotent: no agent message, no state."""
        cl, te = head.get("content-length"), head.get("transfer-encoding")
        if head.method != "POST" or query:
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        if te or len(cl) != 1 or not FOLDER_CL_RE.fullmatch(cl[0]) or int(cl[0]) > MAX_FOLDER_BODY:
            _reply(client, 400, {"ok": False, "error": "folder_body_invalid"})
            return
        try:
            body, _ = _recv_exact(client, int(cl[0]), head.rest)
        except (ValueError, OSError):
            _reply(client, 400, {"ok": False, "error": "folder_body_invalid"})
            return
        if not hmac.compare_digest(hashlib.sha256(body).hexdigest(), digest):
            _reply(client, 400, {"ok": False, "error": "folder_digest_mismatch"})
            return
        try:
            req = json.loads(body.decode("utf-8", "strict"))
        except ValueError:
            req = None
        if (not isinstance(req, dict) or sorted(req) != ["rel", "v"] or req["v"] != 1 or isinstance(req["v"], bool)
                or not fsops.plain_rel(req["rel"])):
            _reply(client, 400, {"ok": False, "error": "folder_body_invalid"})
            return
        result = fsops.classify_dir_below(os.path.join(self.cfg.dataMount, "workspace"), req["rel"])
        _reply(client, 200, {"ok": True, "result": result})

    # ------------------------------------------------------------ standalone Git, no generic execution
    def _standalone_repo(self, client, head, identifier, query, status):
        cl, te = head.get("content-length"), head.get("transfer-encoding")
        if query or te or head.method != ("GET" if status else "POST"):
            _reply(client, 400, {"ok": False, "error": "standalone_repo_invalid"})
            return
        if status:
            if cl or head.rest:
                _reply(client, 400, {"ok": False, "error": "standalone_repo_invalid"})
                return
            fields = {"jobId": identifier}
            op = "standalone-repo-open-status"
        else:
            if len(cl) != 1 or not re.fullmatch(r"[1-9][0-9]{0,4}", cl[0]) or int(cl[0]) > standalone_git.MAX_BODY:
                _reply(client, 400, {"ok": False, "error": "standalone_repo_invalid"})
                return
            try:
                raw, trailing = _recv_exact(client, int(cl[0]), head.rest)
            except (ValueError, OSError):
                _reply(client, 400, {"ok": False, "error": "standalone_repo_invalid"})
                return
            if trailing or not hmac.compare_digest(hashlib.sha256(raw).hexdigest(), identifier):
                _reply(client, 400, {"ok": False, "error": "standalone_repo_invalid"})
                return
            req = standalone_git.parse_request(raw, self.clock() * 1000)
            if req is None:
                _reply(client, 400, {"ok": False, "error": "standalone_repo_invalid"})
                return
            fields, op = {"request": req}, "standalone-repo-open"
        try:
            result = self.seq.send(op, **fields)
        except (OSError, ValueError, AttributeError):
            result = None
        if not isinstance(result, dict) or result.get("ok") is not True:
            error = result.get("error") if isinstance(result, dict) else None
            known = {"workspace_busy", "runtime_not_running", "job_replayed", "job_unknown",
                     "standalone_repo_invalid", "stopping"}
            allowed = isinstance(error, str) and error in known
            _reply(client, 409 if allowed else 503,
                   {"ok": False, "error": error if allowed else "agent_unavailable"})
            return
        # Rebuild the closed envelope; never forward arbitrary agent fields.
        state = result.get("state")
        valid = state in ("running", "done") and set(result) == (
            {"ok", "state", "result"} if status and state == "done" else {"ok", "state"})
        answer = {"ok": True, "state": state}
        if valid and status and state == "done":
            item = result["result"]
            valid = isinstance(item, dict)
            if valid and item.get("ok") is True:
                legacy_keys = {"ok", "folder", "status"}
                assignment_keys = legacy_keys | {"checkoutFolder", "assignmentPreload"}
                valid = (set(item) in (legacy_keys, assignment_keys) and isinstance(item["folder"], str)
                         and re.fullmatch(r"/workspace/projects/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", item["folder"])
                         and item["status"] in ("cloned", "fetched"))
                if valid and set(item) == assignment_keys:
                    checkout, ack = item["checkoutFolder"], item["assignmentPreload"]
                    valid = (isinstance(checkout, str)
                             and re.fullmatch(re.escape(item["folder"]) + r"/u-[a-f0-9]{16}-a-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", checkout)
                             and isinstance(ack, dict) and set(ack) == {"eventId", "nonce", "port", "status"}
                             and isinstance(ack["eventId"], str)
                             and re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}", ack["eventId"])
                             and isinstance(ack["nonce"], str) and standalone_git.HEX64.fullmatch(ack["nonce"])
                             and type(ack["port"]) is int and ack["port"] == 5679
                             and ack["status"] == "acknowledged")
            elif valid:
                keys = set(item)
                reason = item.get("diagnosticReason")
                valid = ((keys == {"ok", "error"} or (
                            keys == {"ok", "error", "diagnosticReason"}
                            and isinstance(reason, str) and reason in standalone_git.DIAGNOSTIC_REASONS))
                         and item.get("ok") is False and isinstance(item.get("error"), str) and item["error"] in {
                             "repo_open_failed", "repo_open_timeout", "repo_open_git_missing",
                             "repo_open_token_expired", "runtime_not_running"})
            if valid:
                if item["ok"] is True:
                    answer["result"] = {"ok": True, "folder": item["folder"], "status": item["status"]}
                    if "assignmentPreload" in item:
                        ack = item["assignmentPreload"]
                        answer["result"]["checkoutFolder"] = item["checkoutFolder"]
                        answer["result"]["assignmentPreload"] = {key: ack[key] for key in ("eventId", "nonce", "port", "status")}
                else:
                    # Copy only validated primitives; do not forward the agent object or extra diagnostics.
                    answer["result"] = {"ok": False, "error": item["error"]}
                    if "diagnosticReason" in item:
                        answer["result"]["diagnosticReason"] = item["diagnosticReason"]
        if not valid:
            _reply(client, 503, {"ok": False, "error": "agent_unavailable"})
            return
        _reply(client, 200 if status else 202, answer)

    # ------------------------------------------------------------ staged browser sidecar
    def _browser_observe(self, client, head, digest, query):
        """POST /__ezil/control/profile-browser/<sha256>: exactly Content-Length bytes (1..4096, no
        chunking) hashing to the signed digest, sent as a fresh request to the desktop's sidecar on
        its fixed port and path with this boot's capability. Caller headers are never forwarded.
        Answers the sidecar's 200/401 JSON object (at most 96 KiB), else 503 browser_unavailable."""
        cl, te = head.get("content-length"), head.get("transfer-encoding")
        if head.method != "POST" or query:
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        if te or len(cl) != 1 or not FOLDER_CL_RE.fullmatch(cl[0]) or int(cl[0]) > MAX_BROWSER_BODY:
            _reply(client, 400, {"ok": False, "error": "browser_invalid_request"})
            return
        try:
            body, trailing = _recv_exact(client, int(cl[0]), head.rest)
        except (ValueError, OSError):
            _reply(client, 400, {"ok": False, "error": "browser_invalid_request"})
            return
        if trailing or not hmac.compare_digest(hashlib.sha256(body).hexdigest(), digest):
            _reply(client, 400, {"ok": False, "error": "browser_invalid_request"})
            return
        token = desktop.read_browser_capability(self.cfg)
        if token is None:
            _reply(client, 404, {"ok": False, "error": "browser_unavailable"})
            return
        request = (f"POST {BROWSER_SIDECAR_PATH} HTTP/1.1\r\nHost: 127.0.0.1:{BROWSER_SIDECAR_PORT}\r\n"
                   f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n"
                   f"Authorization: Bearer {token}\r\nConnection: close\r\n\r\n").encode("ascii") + body
        try:
            status, answer = _fixed_exchange(self.upstream_host, BROWSER_SIDECAR_PORT, request)
        except (OSError, ValueError):
            status, answer = None, None
        if status not in (200, 401) or not isinstance(answer, dict):
            _reply(client, 503, {"ok": False, "error": "browser_unavailable"})
            return
        _reply(client, status, answer)

    # ------------------------------------------------------------ reverse move export (§2.2)
    def _export_post(self, client, head, digest, query):
        """POST /__ezil/control/export/<sha256>: exactly Content-Length bytes (1..1024, no
        chunking), hashed BEFORE parsing and compared with the signed digest; the bytes are then
        parsed once (export.parse_request) and relayed as the agent's `export`. 202 with the
        job's status read from disk. Idempotent for the same {moveId, generation}."""
        cl, te = head.get("content-length"), head.get("transfer-encoding")
        if head.method != "POST" or query:
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        if te or len(cl) != 1 or not EXPORT_CL_RE.fullmatch(cl[0]) or not 0 < int(cl[0]) <= MAX_EXPORT_BODY:
            _reply(client, 400, {"ok": False, "error": "export_body_invalid"})
            return
        try:
            body, _ = _recv_exact(client, int(cl[0]), head.rest)
        except (ValueError, OSError):
            _reply(client, 400, {"ok": False, "error": "export_body_invalid"})
            return
        if not hmac.compare_digest(hashlib.sha256(body).hexdigest(), digest):
            _reply(client, 400, {"ok": False, "error": "export_digest_mismatch"})
            return
        req = export.parse_request(body)
        if req is None:
            _reply(client, 400, {"ok": False, "error": "export_body_invalid"})
            return
        try:
            resp = self.seq.send("export", moveId=req["moveId"], importGeneration=req["generation"])
        except (OSError, ValueError, AttributeError):    # AttributeError: a reply that is not an object
            _reply(client, 503, {"ok": False, "error": "agent_unavailable"})
            return
        if not isinstance(resp, dict) or resp.get("ok") is not True:
            # 409 only for a refusal the agent actually sent (the Worker makes it final, §4.2, §5.5).
            # Anything else is the agent failing, not the message, and stays retryable: an empty
            # reply (it closed the socket unanswered: died or restarted mid-request), `internal`,
            # `stopping` (a committed stop or shutdown) or a reply without a known error.
            error = resp.get("error") if isinstance(resp, dict) else None
            if error == "export_busy":
                _reply(client, 409, {"ok": False, "error": "export_busy"})
            elif error == "export_state_unreadable":
                # r7 fixer: the record could not be read (I/O error, invalid record): as the edge's own
                # read below and its GETs answer it, retryable, never the final 409 export_busy.
                _reply(client, 503, {"ok": False, "error": "export_state_unreadable"})
            elif error in AGENT_REFUSALS:
                _reply(client, 409, {"ok": False, "error": "export_invalid"})
            else:
                _reply(client, 503, {"ok": False, "error": "agent_unavailable"})
            return
        try:
            record = export.read_state(self.cfg)
        except Refused:
            _reply(client, 503, {"ok": False, "error": "export_state_unreadable"})
            return
        _reply(client, 202, export.status(record))

    def _served(self):
        try:
            export.note_served(self.cfg, self.clock())
        except (OSError, Refused) as e:
            self.log(f"edge: export lastServedAt not written: {type(e).__name__}")

    def _export_get(self, client, head, path, query):
        """GET status | head | chunk/<i>, from disk. Each served GET is the idle hold's
        lastServedAt (and, like every verified request, presence)."""
        if head.method != "GET" or query or head.get("content-length") or head.get("transfer-encoding"):
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        if path == EXPORT_STATUS_PATH:
            self._served()
            try:
                record = export.read_state(self.cfg)
            except Refused:
                _reply(client, 503, {"ok": False, "error": "export_state_unreadable"})
                return
            _reply(client, 200, export.status(record))
            return
        index = None
        if path != EXPORT_HEAD_PATH:
            index = EXPORT_CHUNK_RE.match(path).group(1)
            if not CHUNK_INDEX_RE.fullmatch(index):
                _reply(client, 400, {"ok": False, "error": "bad_chunk_index"})
                return
        try:
            record = export.read_state(self.cfg)
        except Refused:
            record = None
        if record is None or record["state"] != "ready":
            _reply(client, 409, {"ok": False, "error": "export_not_ready"})
            return
        if index is None:
            self._served()
            _reply(client, 200, record["head"])
            return
        if int(index) >= len(record["head"]["chunks"]):
            _reply(client, 400, {"ok": False, "error": "bad_chunk_index"})
            return
        opened = export.open_chunk(self.cfg, record, int(index))
        if opened is None:
            _reply(client, 404, {"ok": False, "error": "export_chunk_missing"})
            return
        self._served()
        fd, size = opened
        try:
            client.sendall(("\r\n".join(["HTTP/1.1 200 OK", "Content-Type: application/octet-stream",
                                          f"Content-Length: {size}", "Connection: close"]) + "\r\n\r\n").encode())
            sent = 0
            while sent < size:
                data = os.read(fd, min(STREAM_BLOCK, size - sent))
                if not data:
                    break                          # truncated under us: the client sees a short body
                client.sendall(data)
                sent += len(data)
        except OSError:
            pass
        finally:
            os.close(fd)

    def _desktop_status(self, client, head, query):
        if head.method != "GET" or query or head.get("content-length") or head.get("transfer-encoding"):
            _reply(client, 404, {"ok": False, "error": "not_found"})
            return
        self._agent(client, "desktop_status")

    def _proxy(self, client, head, port, upath):
        te, cl = head.get("transfer-encoding"), head.get("content-length")
        if (te and cl) or len(te) > 1 or len(cl) > 1 or (cl and not cl[0].isdigit()) \
                or (te and te[0].lower() != "chunked"):
            _reply(client, 400, {"ok": False, "error": "bad_body_framing"})   # before any upstream byte
            return
        upgrade = any(v.lower() == "websocket" for v in head.get("upgrade"))
        fwd = [f"{head.method} {upath} HTTP/1.1"]
        xfh = head.one("x-forwarded-host")
        browser_host = (xfh if xfh and self.browser_host_re
                        and self.browser_host_re.fullmatch(xfh) else None)
        for k, v in head.headers:
            lk = k.lower()
            if lk in HOP_BY_HOP or lk in FORWARDING_HEADERS or lk.startswith(("x-forwarded-", "x-ezil-")):
                continue
            if lk == "host" and browser_host:
                v = browser_host   # otherwise retain the gateway's tunnel Host
            fwd.append(f"{k}: {v}")
        fwd += ["Upgrade: websocket", "Connection: Upgrade"] if upgrade else ["Connection: close"]
        try:
            upstream = socket.create_connection((self.upstream_host, port), timeout=10)
        except OSError:
            _reply(client, 502, {"ok": False, "error": "desktop_unreachable"})
            return
        try:
            upstream.sendall(("\r\n".join(fwd) + "\r\n\r\n").encode("latin-1"))
            try:
                _forward_body(client, upstream, head)
            except ValueError as e:
                _reply(client, 400, {"ok": False, "error": str(e)})
                return
            if upgrade:
                self._after_upgrade(client, upstream)
            else:
                upstream.settimeout(300)
                client.settimeout(300)
                while True:
                    data = upstream.recv(65536)
                    if not data:
                        break
                    client.sendall(data)
        except OSError:
            pass
        finally:
            try:
                upstream.close()
            except OSError:
                pass

    def _after_upgrade(self, client, upstream):
        upstream.settimeout(30)
        buf = b""
        while b"\r\n\r\n" not in buf:
            data = upstream.recv(8192)
            if not data:
                return
            buf += data
            if len(buf) > MAX_HEAD:
                return
        client.sendall(buf)
        status = buf.split(b"\r\n", 1)[0].split(b" ")
        if len(status) < 2 or status[1] != b"101":
            while True:   # not upgraded: relay the rest of this one response, then close
                data = upstream.recv(65536)
                if not data:
                    return
                client.sendall(data)
        stop = threading.Event()
        upstream.settimeout(None)
        client.settimeout(None)
        with self._ws_lock:
            self._websockets += 1
        try:
            t = threading.Thread(target=_pipe, args=(upstream, client, stop), daemon=True)
            t.start()
            _pipe(client, upstream, stop)
            t.join(5)
        finally:
            with self._ws_lock:
                self._websockets -= 1

    def _ws_presence(self, stop):
        while not stop.wait(WS_PRESENCE_INTERVAL):
            with self._ws_lock:
                active = self._websockets > 0
            if active:
                self.seq.presence()

    # ------------------------------------------------------------------ server
    def serve(self, stop_event, ready=None):
        bind = self.cfg.get("edgeBind") or "127.0.0.1"
        port = int(self.cfg.get("edgePort") or 18080)
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        s.bind((bind, port))
        s.listen(64)
        s.settimeout(0.5)
        ticker_stop = threading.Event()
        ticker = threading.Thread(target=self._ws_presence, args=(ticker_stop,), daemon=True)
        ticker.start()
        try:
            if ready is not None:
                ready(s.getsockname())
            while not stop_event.is_set():
                try:
                    c, _ = s.accept()
                except socket.timeout:
                    continue
                threading.Thread(target=self._serve_one, args=(c,), daemon=True).start()
        finally:
            ticker_stop.set()
            s.close()
            ticker.join(1)

    def _serve_one(self, c):
        try:
            self.handle(c)
        except Exception as e:  # noqa: BLE001 — one bad connection must never kill the edge
            self.log(f"edge: connection error {type(e).__name__}")
        finally:
            try:
                c.close()
            except OSError:
                pass


def main():
    import signal as _signal
    from . import config, enroll
    cfg = config.load()
    lease = enroll.load_lease(cfg)
    edge = Edge(cfg, lease, load_key(cfg))
    stop = threading.Event()
    _signal.signal(_signal.SIGTERM, lambda *_: stop.set())
    _signal.signal(_signal.SIGINT, lambda *_: stop.set())
    edge.serve(stop)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
