"""Host-only Anthropic forwarder for the no-login managed panel (stdlib only).

The official Claude Code CLI runs on the host in an isolated runtime with
ANTHROPIC_BASE_URL pointing here and a placeholder ANTHROPIC_AUTH_TOKEN. This forwarder is
the only holder of the credential, a short-lived owner-scoped Gateway grant (`ezg_...`); the
guest has no network or socket path to it. It serves HTTP/1.1 on a listening socket the
CALLER provides (a 0600 unix socket from listen_unix(), or a TCP socket bound to 127.0.0.1
inside the runtime netns) and:

  * answers only `POST /v1/messages` (query empty or exactly `beta=true`); every other
    path or method, `/v1/messages/count_tokens` included, is 404 with no upstream call;
  * refuses before any upstream call: a body over 4 MiB (413, checked from Content-Length
    before reading; a request Transfer-Encoding is 400), JSON that does not parse (400), an
    anthropic-version other than 2023-06-01 (400), a model that is not exactly one of the
    session's two (model_not_allowed), a max_tokens that is missing, not an int, or over the
    session cap (400), a session whose owner intent is no longer valid (panel_not_authorized,
    asked of `authorized()` on every request), a missing grant or one expiring within 5 s (503
    panel_grant_unavailable), and a second concurrent request of the same call class (429
    panel_busy). model_not_allowed and panel_not_authorized are answered as a non-retryable
    400 invalid_request_error with a fixed EZiL line (INLINE_REFUSALS), never 401/403: on any
    401/403 the CLI reports authentication_failed and the official panel offers Anthropic
    sign-in, the wrong remedy for an ended EZiL session or a model EZiL does not offer;
  * forwards the body bytes exactly as received, never rewritten, with a FRESH header set:
    content-type, anthropic-version, anthropic-beta filtered to the Worker's allow-list
    (dropped when empty), `Authorization: Bearer <grant>` and a generated
    x-ezil-panel-request id. No client header is copied (no x-api-key, Authorization,
    cookies, x-ezil-*, user-agent, ...);
  * never follows a redirect (an upstream 3xx becomes 502), with separate connect and
    per-read idle timeouts;
  * relays status plus content-type / request-id only, streaming the body unbuffered,
    re-framed as HTTP/1.1 chunks written as each upstream read returns;
  * meters one record per request, refused ones included, and never logs, meters or
    echoes the grant. Error bodies are fixed JSON codes.

Decisions:
  * In-flight expiry: the grant is checked once, when a request starts, and must have more
    than 5 s left. The Gateway authenticates the request at its start, so a stream already
    in flight when the grant expires is allowed to finish; only new requests are refused.
    Cutting a live stream would lose the user's turn with no security gain.
  * Concurrency: one Forwarder serves one session (one owner operation) and holds at most
    ONE upstream request per call class at a time, so a small-model title call may overlap
    a foreground turn. A second request of the same class is refused at once with 429
    panel_busy and `retry-after: 1` (no queue, so a stuck stream cannot pile up waiting
    work); the CLI's client retries 429 with backoff. A slot is released when its stream
    ends, on error or client disconnect included;
    a client abort is noticed on the next relayed write, so an idle upstream holds the slot
    for at most read_timeout.
  * Echo guard: if the grant ever appears in upstream response bytes, the stream is aborted
    before that read is relayed (outcome grant_echo_refused).

Upstream kinds (`upstream_kind`):
  * "gateway" (default): the Gateway origin, `POST /v1/messages` (`?beta=true` kept), with the
    owner-scoped `ezg_` grant above;
  * "os_proxy": this computer's EZiL OS AI proxy (the Worker's `/ai/v1`, worker/src/ai-proxy.ts),
    `POST /ai/v1/messages` with no query, with the per-boot 64-hex proxy token the host already
    receives in its relay desktop config (desktop.read_desktop_config). The proxy admits each
    request with the owner's pushed session, the plan's included models and the payer's
    reserve, exactly as for the desktop's other EZiL AI clients. The token stays on the host:
    the CLI gets only the placeholder, and its network namespace has no route to the proxy.
"""
import http.client
import http.server
import json
import os
import re
import socket
import socketserver
import sys
import threading
import time
import urllib.parse
import uuid

from .http import tls_context

# Mirror of worker/src/ai-proxy.ts AI_FORWARDED_ANTHROPIC_BETAS (parity-tested).
ALLOWED_BETAS = frozenset({
    "interleaved-thinking-2025-05-14",
    "fine-grained-tool-streaming-2025-05-14",
    "token-efficient-tools-2025-02-19",
    "effort-2025-11-24",
    "claude-code-20250219",
})
ANTHROPIC_VERSION = "2023-06-01"
PATH = "/v1/messages"
MAX_BODY = 4 << 20
GRANT_MIN_REMAINING_MS = 5000
READ_CHUNK = 1 << 16
REQUEST_HEADER = "x-ezil-panel-request"
RELAYED_HEADERS = ("content-type", "request-id")
# The OS proxy names its request id x-ezil-request-id (ai-proxy.ts PASS_THROUGH_RESPONSE_HEADERS).
UPSTREAM_ID_HEADERS = ("request-id", "x-ezil-request-id")
GATEWAY, OS_PROXY = "gateway", "os_proxy"
OS_PROXY_PATH = "/ai/v1/messages"
OS_PROXY_TOKEN_RE = re.compile(r"[0-9a-f]{64}")
OS_PROXY_ERROR_MAX = 8192
OS_PROXY_REFUSAL_STATUS = 400
# The OS proxy's 401/403 codes (ai-proxy.ts) and the fixed line the panel shows for each.
OS_PROXY_REFUSALS = {
    "os_session_missing": "EZiL: your EZiL session for this computer is not available. Keep EZiL OS open in your "
                          "browser; it reconnects within a minute, then send your message again.",
    "os_proxy_unauthorized": "EZiL: this computer is not authorized to use EZiL AI. Restart the computer from EZiL OS.",
    "os_model_not_included": "EZiL: this model is not included in your EZiL plan.",
}
# The forwarder's own refusals that the panel must show in the conversation (status 400, same
# form as the OS proxy's above). The record keeps the code as its outcome.
INLINE_REFUSALS = {
    "panel_not_authorized": "EZiL: your Claude Code with EZiL session has ended. In EZiL OS, open Code and choose "
                            "Open Claude Code with EZiL to renew it, then send your message again.",
    "model_not_allowed": "EZiL: this model is not offered in Claude Code with EZiL. Switch back to the default "
                         "model and send your message again.",
}


def filter_betas(value):
    """Allow-listed anthropic-beta tokens in caller order, deduplicated, comma-joined; None
    when none survive (as forwardedAnthropicBetas in ai-proxy.ts)."""
    if value is None:
        return None
    kept = []
    for token in value.split(","):
        t = token.strip()
        if t in ALLOWED_BETAS and t not in kept:
            kept.append(t)
    return ",".join(kept) if kept else None


def _now_ms():
    return int(time.time() * 1000)


def _check_upstream(upstream):
    u = urllib.parse.urlsplit(upstream)
    if u.scheme not in ("https", "http") or not u.hostname or u.username or u.password \
            or u.path not in ("", "/") or u.query or u.fragment:
        raise ValueError("panel_forwarder: upstream must be a bare origin")
    if u.scheme == "http" and u.hostname != "127.0.0.1":
        raise ValueError("panel_forwarder: plain http only for 127.0.0.1")
    return u.scheme, u.hostname, u.port or (443 if u.scheme == "https" else 80)


def _check_session(session):
    models = session.get("models") or {}
    fg, small = models.get("foreground"), models.get("small")
    cap = session.get("maxTokens")
    if not (isinstance(session.get("computerId"), str) and type(session.get("generation")) is int
            and isinstance(session.get("operationId"), str) and session["operationId"]
            and isinstance(session.get("bootId"), str) and isinstance(fg, str) and fg
            and isinstance(small, str) and small and fg != small
            and type(cap) is int and cap > 0):
        raise ValueError("panel_forwarder: bad session")
    return {fg: "foreground", small: "small"}, cap


def listen_unix(path, backlog=16):
    """A listening unix socket at path, mode 0600 before it accepts anything (a connect to
    a bound socket that is not yet listening is refused). No umask change: it is process-wide."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.bind(path)
    os.chmod(path, 0o600)
    s.listen(backlog)
    return s


class _Refused(Exception):
    def __init__(self, status, code):
        super().__init__(code)
        self.status, self.code = status, code


class _Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True

    def __init__(self, sock, forwarder):
        socketserver.BaseServer.__init__(self, sock.getsockname(), _Handler)
        self.socket = sock
        self.address_family = sock.family
        self.forwarder = forwarder

    def handle_error(self, request, client_address):
        print("panel-forwarder: connection error", file=sys.stderr)


class Forwarder:
    def __init__(self, upstream, grant_provider, session, meter, *, authorized, clock=_now_ms,
                 connect_timeout=10.0, read_timeout=300.0, upstream_kind=GATEWAY):
        """clock returns epoch milliseconds, the unit of the grant's expires_at_ms. `authorized()`
        is True only while the owner intent this session was built from (panel_intent) is still
        valid for its operation; it is asked before every upstream call. upstream_kind selects
        the credential form and path (module docstring); grant_provider returns that kind's
        (token, expires_at_ms)."""
        if upstream_kind not in (GATEWAY, OS_PROXY):
            raise ValueError("panel_forwarder: unknown upstream kind")
        self.upstream_kind = upstream_kind
        self.scheme, self.host, self.port = _check_upstream(upstream)
        self.call_class, self.max_tokens = _check_session(session)
        self.session = session
        self.grant_provider, self.meter, self.clock = grant_provider, meter, clock
        self.authorized = authorized
        self.connect_timeout, self.read_timeout = connect_timeout, read_timeout
        # One upstream request in flight per call class: a title call may overlap a turn.
        self.slots = {"foreground": threading.Lock(), "small": threading.Lock()}
        self.server = None

    def is_authorized(self):
        try:
            return self.authorized() is True
        except Exception:
            return False

    def in_flight(self):
        """True while an admitted upstream request holds a call-class slot (its stream is live)."""
        return any(slot.locked() for slot in self.slots.values())

    def rebind(self, operation_id):
        """A deliberately renewed owner intent for the same computer, boot and models
        (panel_service): later requests are authorized and metered under `operation_id`. The
        session dict is updated in place because `authorized()` (panel_intent.
        forwarder_authorization) reads the same dict on every request. A stream in flight is
        not touched."""
        if not (isinstance(operation_id, str) and operation_id):
            raise ValueError("panel_forwarder: bad operation")
        self.session["operationId"] = operation_id

    def serve_forever(self, sock):
        """Serve on the caller's listening socket: AF_UNIX, or TCP bound to 127.0.0.1."""
        if sock.family == socket.AF_INET:
            if sock.getsockname()[0] != "127.0.0.1":
                raise ValueError("panel_forwarder: TCP listener must be bound to 127.0.0.1")
        elif sock.family != socket.AF_UNIX:
            raise ValueError("panel_forwarder: unsupported listener")
        self.server = _Server(sock, self)
        self.server.serve_forever(poll_interval=0.2)

    def shutdown(self):
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()

    def grant(self):
        """The grant token if it has more than 5 s left, else None. Never raises."""
        try:
            g = self.grant_provider()
            if g is None:
                return None
            token, expires_at_ms = g
            if not (isinstance(token, str) and type(expires_at_ms) is int):
                return None
            if self.upstream_kind == OS_PROXY:
                if not OS_PROXY_TOKEN_RE.fullmatch(token):
                    return None
            elif not (token.startswith("ezg_") and token.isprintable() and " " not in token):
                return None
            if expires_at_ms - self.clock() <= GRANT_MIN_REMAINING_MS:
                return None
            return token
        except Exception:
            return None

    def connect(self):
        if self.scheme == "https":
            conn = http.client.HTTPSConnection(self.host, self.port, timeout=self.connect_timeout,
                                               context=tls_context())
        else:
            conn = http.client.HTTPConnection(self.host, self.port, timeout=self.connect_timeout)
        conn.connect()
        conn.sock.settimeout(self.read_timeout)
        return conn

    def record(self, rec):
        try:
            self.meter(rec)
        except Exception:
            print(f"panel-forwarder: {rec['requestId']} meter failed", file=sys.stderr)


class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "ezil-panel-forwarder"
    sys_version = ""
    timeout = 60

    def log_message(self, format, *args):
        pass

    def _not_found(self):
        self._begin()
        self._finish(*self._refuse(_Refused(404, "not_found")))

    def __getattr__(self, name):
        # Every method other than POST (GET, HEAD, PUT, OPTIONS, made-up ones) is 404, not 501.
        if name.startswith("do_"):
            return self._not_found
        raise AttributeError(name)

    def _begin(self):
        fw = self.server.forwarder
        self.close_connection = True
        self.rec = {
            "requestId": str(uuid.uuid4()), "operationId": fw.session["operationId"],
            "computerId": fw.session["computerId"], "generation": fw.session["generation"],
            "bootId": fw.session["bootId"], "model": None, "callClass": None, "status": None,
            "requestBytes": 0, "responseBytes": 0, "upstreamRequestId": None,
            "startedAt": fw.clock(), "endedAt": None, "outcome": None,
        }

    def _finish(self, status, outcome):
        fw = self.server.forwarder
        self.rec.update(status=status, outcome=outcome, endedAt=fw.clock())
        print(f"panel-forwarder: {self.rec['requestId']} {self.rec['callClass'] or '-'} "
              f"{status} {outcome}", file=sys.stderr)
        fw.record(self.rec)

    def _refuse(self, err):
        if err.code in INLINE_REFUSALS:
            body = json.dumps({"type": "error", "error": {"type": "invalid_request_error",
                                                          "message": INLINE_REFUSALS[err.code]}}).encode()
        else:
            body = json.dumps({"type": "error", "error": {"type": err.code}}).encode()
        try:
            self.send_response(err.status)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.send_header(REQUEST_HEADER, self.rec["requestId"])
            if err.status == 429:
                self.send_header("retry-after", "1")
            if err.code in INLINE_REFUSALS:
                self.send_header("x-should-retry", "false")
            self.send_header("connection", "close")
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
                self.rec["responseBytes"] = len(body)
        except OSError:
            return err.status, "client_disconnected"
        return err.status, err.code

    def _gate(self):
        """Validate the request; return (body, model, upstream path) or raise _Refused."""
        fw = self.server.forwarder
        u = urllib.parse.urlsplit(self.path)
        if u.path != PATH or u.query not in ("", "beta=true") or u.fragment:
            raise _Refused(404, "not_found")
        if self.headers.get_all("transfer-encoding"):
            raise _Refused(400, "transfer_encoding_refused")
        lengths = self.headers.get_all("content-length") or []
        if len(lengths) != 1:
            raise _Refused(411, "length_required")
        try:
            n = int(lengths[0])
        except ValueError:
            raise _Refused(400, "bad_content_length")
        if n < 0:
            raise _Refused(400, "bad_content_length")
        if n > MAX_BODY:
            raise _Refused(413, "body_too_large")
        body = self.rfile.read(n)
        self.rec["requestBytes"] = len(body)
        if len(body) != n:
            raise _Refused(400, "short_body")
        if self.headers.get_all("anthropic-version") != [ANTHROPIC_VERSION]:
            raise _Refused(400, "unsupported_anthropic_version")
        try:
            doc = json.loads(body)
        except (ValueError, UnicodeDecodeError):
            raise _Refused(400, "invalid_json")
        if not isinstance(doc, dict):
            raise _Refused(400, "invalid_json")
        model = doc.get("model")
        if not isinstance(model, str) or model not in fw.call_class:
            raise _Refused(400, "model_not_allowed")
        self.rec.update(model=model, callClass=fw.call_class[model])
        mt = doc.get("max_tokens")
        if type(mt) is not int or mt < 1 or mt > fw.max_tokens:
            raise _Refused(400, "max_tokens_over_cap")
        if fw.upstream_kind == OS_PROXY:
            return body, OS_PROXY_PATH
        return body, PATH + ("?beta=true" if u.query else "")

    def do_POST(self):
        self._begin()
        fw = self.server.forwarder
        try:
            body, path = self._gate()
            if not fw.is_authorized():
                raise _Refused(400, "panel_not_authorized")
            token = fw.grant()
            if token is None:
                raise _Refused(503, "panel_grant_unavailable")
            slot = fw.slots[self.rec["callClass"]]
            if not slot.acquire(blocking=False):
                raise _Refused(429, "panel_busy")
        except _Refused as err:
            self._finish(*self._refuse(err))
            return
        try:
            self._finish(*self._forward(fw, token, body, path))
        finally:
            slot.release()

    def _forward(self, fw, token, body, path):
        headers = {"content-type": "application/json", "anthropic-version": ANTHROPIC_VERSION}
        sent = self.headers.get_all("anthropic-beta")
        betas = filter_betas(",".join(sent) if sent else None)
        if betas is not None:
            headers["anthropic-beta"] = betas
        headers["authorization"] = f"Bearer {token}"
        headers[REQUEST_HEADER] = self.rec["requestId"]
        try:
            conn = fw.connect()
        except socket.timeout:
            return self._refuse(_Refused(504, "upstream_timeout"))
        except OSError:
            return self._refuse(_Refused(502, "upstream_unavailable"))
        try:
            try:
                conn.request("POST", path, body=body, headers=headers)
                resp = conn.getresponse()
            except socket.timeout:
                return self._refuse(_Refused(504, "upstream_timeout"))
            except (OSError, http.client.HTTPException):
                return self._refuse(_Refused(502, "upstream_unavailable"))
            self.rec["upstreamRequestId"] = next(
                (v for v in (resp.getheader(h) for h in UPSTREAM_ID_HEADERS) if v and v.isprintable() and token not in v), None)
            if 300 <= resp.status < 400:
                return self._refuse(_Refused(502, "upstream_redirect"))
            if fw.upstream_kind == OS_PROXY and resp.status in (401, 403):
                return self._os_proxy_refusal(resp)
            return self._relay(resp, token)
        finally:
            conn.close()

    def _os_proxy_refusal(self, resp):
        """The OS proxy's own refusals (worker/src/ai-proxy.ts proxyError) concern the owner's EZiL
        session, the computer or the plan, never the CLI's placeholder token. Relayed as 401 the CLI
        takes them for its own credential and retries for minutes behind a spinner; as any 401/403
        the CLI reports authentication_failed and the official panel (webview Kj()) sends the user to
        Anthropic sign-in, which is not the remedy. A refusal whose code is in OS_PROXY_REFUSALS is
        therefore answered as a non-retryable 400 invalid_request_error carrying a fixed EZiL line,
        which the panel shows in the conversation; any other 401/403 keeps its status with a fixed
        upstream_refused body. No upstream byte is relayed either way."""
        try:
            raw = resp.read(OS_PROXY_ERROR_MAX + 1)
        except (OSError, http.client.HTTPException):
            return self._refuse(_Refused(502, "upstream_unavailable"))
        code = None
        try:
            doc = json.loads(raw) if len(raw) <= OS_PROXY_ERROR_MAX else None
            if isinstance(doc, dict) and isinstance(doc.get("error"), dict) and isinstance(doc["error"].get("code"), str):
                code = doc["error"]["code"]
        except ValueError:
            pass
        message = OS_PROXY_REFUSALS.get(code)
        if message is None:
            return self._refuse(_Refused(resp.status, "upstream_refused"))
        body = json.dumps({"type": "error", "error": {"type": "invalid_request_error", "message": message}}).encode()
        try:
            self.send_response(OS_PROXY_REFUSAL_STATUS)
            self.send_header("content-type", "application/json")
            self.send_header("content-length", str(len(body)))
            self.send_header("x-should-retry", "false")
            self.send_header(REQUEST_HEADER, self.rec["requestId"])
            self.send_header("connection", "close")
            self.end_headers()
            self.wfile.write(body)
            self.rec["responseBytes"] = len(body)
        except OSError:
            return OS_PROXY_REFUSAL_STATUS, "client_disconnected"
        return OS_PROXY_REFUSAL_STATUS, code

    def _relay(self, resp, token):
        status = resp.status
        try:
            self.send_response(status)
            for name in RELAYED_HEADERS:
                v = resp.getheader(name)
                if v is not None and v.isprintable() and token not in v:
                    self.send_header(name, v)
            self.send_header(REQUEST_HEADER, self.rec["requestId"])
            self.send_header("transfer-encoding", "chunked")
            self.send_header("connection", "close")
            self.end_headers()
        except OSError:
            return status, "client_disconnected"
        secret, tail = token.encode(), b""
        while True:
            try:
                chunk = resp.read1(READ_CHUNK)
            except socket.timeout:
                return status, "upstream_timeout"
            except (OSError, http.client.HTTPException):
                return status, "upstream_stream_error"
            if secret in tail + chunk:
                return status, "grant_echo_refused"
            tail = (tail + chunk)[-(len(secret) - 1):]
            try:
                if not chunk:
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                    return status, "ok"
                self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                self.wfile.flush()
            except OSError:
                return status, "client_disconnected"
            self.rec["responseBytes"] += len(chunk)
