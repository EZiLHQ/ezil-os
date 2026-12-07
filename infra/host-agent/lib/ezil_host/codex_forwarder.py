"""Host-only Responses forwarder for the EZiL-managed Codex panel (stdlib only).

The official Codex extension's app-server (openai.chatgpt, codex 0.173) runs with a managed
CODEX_HOME (codex_home.py) whose only model provider is "ezil": base_url points here, wire_api is
"responses", retries are off, and its bearer is a per-launch synthetic placeholder. This forwarder
is the only holder of the credential, a short-lived owner-scoped Gateway grant (`ezg_...`); the
Codex process has no other network path to the Gateway. It serves HTTP/1.1 on a listening socket
the CALLER provides (as panel_forwarder: a 0600 unix socket from listen_unix(), or a TCP socket
bound to 127.0.0.1 inside the runtime netns) and:

  * answers only `POST /v1/responses` with an empty query; every other path or method
    (`/v1/models`, `/v1/responses/compact`, GET, ...) is 404 with no upstream call;
  * refuses before any upstream call: a body over 4 MiB (413, checked from Content-Length before
    reading; a request Transfer-Encoding is 400), a body that is not one JSON object (400), a
    model that is not exactly one of the session's allowed models (model_not_allowed), a session
    whose owner intent is no longer valid (codex_not_authorized, asked of `authorized()` on every
    request), a missing grant or one expiring within 5 s (503 codex_grant_unavailable) and a
    request that would overlap one in flight (codex_busy: more than `max_in_flight` at once, or
    the same Idempotency-Key twice at once);
  * forwards the body bytes exactly as received, never rewritten or stripped (client_metadata
    included: the Gateway withholds that itself), with a FRESH header set: content-type, accept,
    `Authorization: Bearer <grant>`, the derived Idempotency-Key and a generated
    x-ezil-codex-request id. No client header is copied: not the placeholder bearer, a client
    Idempotency-Key, x-client-request-id (Codex's thread id, not a request id), session-id,
    thread-id, originator, user-agent, x-codex-*, cookies or x-ezil-*;
  * makes one upstream attempt and never follows a redirect (an upstream 3xx becomes 502), with
    separate connect and per-read idle timeouts;
  * relays status plus content-type / x-ezil-request-id only, streaming the body unbuffered,
    re-framed as HTTP/1.1 chunks written as each upstream read returns;
  * meters one record per request, refused ones included, and never logs, meters or echoes the
    grant. If the grant ever appears in upstream response bytes, the stream is cut before that
    read is relayed (outcome grant_echo_refused).

Idempotency-Key = "cx-" + sha256hex(turn_id + ":" + sha256hex(raw body)). turn_id is taken from
the JSON of the single `x-codex-turn-metadata` request header, else from body
client_metadata.turn_id; with neither, a fresh uuid4 per request, recorded as keySource
"generated". The key binds the exact bytes: Codex's tool-loop requests share a turn_id but differ
in body, so each gets its own key, while a resend of identical bytes gets the same key and the
Gateway refuses it (409 idempotency_replay) instead of charging twice. It is never static.

Refusals never make Codex offer ChatGPT sign-in: nothing this forwarder answers is 401 or 403.
Measured on stock codex-cli 0.173.0's app-server (custom Responses provider, retries 0, one
provider request each): a 401 or 403 surfaces as codexErrorInfo httpConnectionFailed{401|403}, not
"unauthorized", so whether the VSIX keys a sign-in prompt on that status was not observable; a 400
is "other" with the body shown VERBATIM; 402/404/409/413/422/502/503/504 show the JSON body's
error.message; a 429 shows only "exceeded retry limit" and a 500 a generic "high demand" text. So:
  * the forwarder's own policy refusals (INLINE_REFUSALS) are a non-retryable 400 whose
    text/plain body is a fixed EZiL line, which the panel shows as the turn's error;
  * an upstream 401, 403, 429 or 500 (an expired or revoked `ezg_` grant; an endpoint, model or
    plan refusal; a rate, concurrency, credit-window or spend limit; an internal error) is answered
    the same way (UPSTREAM_REFUSALS), with no upstream byte relayed; the upstream status and
    allow-listed error code are kept in the record. Every other upstream status is relayed;
  * protocol refusals keep their status (404, 411, 413, 400, 502, 503, 504) with an OpenAI-shaped
    JSON body {"error": {"message": "EZiL: ...", "type", "code", "param"}}.

Decisions:
  * In-flight expiry: the grant is checked once, when a request starts, and must have more than
    5 s left; a stream already admitted finishes (as panel_forwarder).
  * Concurrency: one Forwarder serves one session (one owner operation). At most `max_in_flight`
    upstream requests at once (default 1), never the same Idempotency-Key twice; there is no
    queue. Codex's own tool loop is sequential. Whether the VSIX overlaps an auxiliary call (a
    thread title) with a turn is not measured; with the default the second request gets
    codex_busy, so the wiring may raise max_in_flight after measuring.

Upstream kind: the Gateway origin only, `POST /v1/responses`, with the owner-scoped `ezg_` grant
(the Gateway's opaque form, ^ezg_[A-Za-z0-9_-]{43}$, src/auth/delegation.ts). There is no
"os_proxy" kind: the OS proxy (worker/src/ai-proxy.ts) has a `/ai/v1/responses` route, but it caps
that body at 262,144 bytes, while the stock client's first request alone carried about 54 KB of
instructions and tools (captured) and every later request resends the whole conversation
(store=false), its tool output and encrypted reasoning included.
"""
import hashlib
import http.client
import http.server
import json
import re
import socket
import socketserver
import sys
import threading
import time
import urllib.parse
import uuid

from .http import tls_context
from .panel_forwarder import listen_unix  # noqa: F401 - re-exported: the same 0600 unix listener

PATH = "/v1/responses"
MAX_BODY = 4 << 20
GRANT_MIN_REMAINING_MS = 5000
READ_CHUNK = 1 << 16
REQUEST_HEADER = "x-ezil-codex-request"
TURN_METADATA_HEADER = "x-codex-turn-metadata"
RELAYED_HEADERS = ("content-type", "x-ezil-request-id")
UPSTREAM_ID_HEADER = "x-ezil-request-id"
# The Gateway's opaque delegated grant (EZiL AI Gateway src/auth/delegation.ts opaqueHash).
GRANT_RE = re.compile(r"ezg_[A-Za-z0-9_-]{43}")
# The Gateway's model alias rule (src/app.ts createResponse).
MODEL_RE = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}")
# The Gateway's Idempotency-Key rule (src/http.ts requireIdempotencyKey); every derived key matches.
IDEMPOTENCY_KEY_RE = re.compile(r"[A-Za-z0-9._:-]{8,200}")
KEY_PREFIX = "cx-"
TURN_ID_MAX = 256
DEFAULT_MAX_IN_FLIGHT = 1
MAX_IN_FLIGHT_CAP = 8
UPSTREAM_ERROR_MAX = 8192
UPSTREAM_CODE_RE = re.compile(r"[a-z0-9_]{1,64}")
INLINE_STATUS = 400

# The forwarder's refusals the panel must show in the conversation: a non-retryable 400 whose
# text/plain body is exactly this line. The record keeps the code as its outcome.
INLINE_REFUSALS = {
    "codex_not_authorized": "EZiL: your Codex with EZiL session has ended. In EZiL OS, open Codex with EZiL again "
                            "to renew it, then send your message again.",
    "model_not_allowed": "EZiL: this model is not offered in Codex with EZiL. Switch back to the default model "
                         "and send your message again.",
    "codex_busy": "EZiL: another Codex with EZiL request is still running. Wait for it to finish, then send your "
                  "message again.",
    "codex_grant_refused": "EZiL: EZiL AI did not accept this Codex with EZiL session. In EZiL OS, open Codex with "
                           "EZiL again to renew it, then send your message again.",
    "codex_upstream_forbidden": "EZiL: EZiL AI refused this request for your account, plan or model. Switch back "
                                "to the default model or check your EZiL plan, then send your message again.",
    "codex_upstream_limited": "EZiL: EZiL AI is limiting requests for your account right now (too many at once or "
                              "this minute, or a credit window or spend limit is reached). Wait a little, then send "
                              "your message again.",
    "codex_upstream_failed": "EZiL: EZiL AI could not complete this request. Send your message again.",
}
# Upstream statuses answered as an inline refusal instead of being relayed: 401/403 would read as
# Codex's own credential failing; codex 0.173 drops the body of a 429 or 500 (measured), so the
# Gateway's reason would never reach the user.
UPSTREAM_REFUSALS = {401: "codex_grant_refused", 403: "codex_upstream_forbidden", 429: "codex_upstream_limited",
                     500: "codex_upstream_failed"}
# Protocol refusals: their own status, an OpenAI-shaped JSON body with this fixed message.
MESSAGES = {
    "not_found": "EZiL: Codex with EZiL serves only POST /v1/responses.",
    "transfer_encoding_refused": "EZiL: the request must have a Content-Length, not a Transfer-Encoding.",
    "length_required": "EZiL: the request must have exactly one Content-Length.",
    "bad_content_length": "EZiL: the request's Content-Length is not valid.",
    "body_too_large": "EZiL: this conversation is too large to send (over 4 MiB). Start a new Codex "
                      "conversation, then send your message again.",
    "short_body": "EZiL: the request body ended early.",
    "invalid_json": "EZiL: the request body is not one JSON object.",
    "codex_grant_unavailable": "EZiL: Codex with EZiL has no valid EZiL AI credential right now. Keep EZiL OS "
                               "open; it renews within a minute, then send your message again.",
    "upstream_unavailable": "EZiL: EZiL AI could not be reached. Send your message again.",
    "upstream_timeout": "EZiL: EZiL AI did not answer in time. Send your message again.",
    "upstream_redirect": "EZiL: EZiL AI answered with a redirect, which is never followed.",
}


def _now_ms():
    return int(time.time() * 1000)


def _check_upstream(upstream):
    u = urllib.parse.urlsplit(upstream)
    if u.scheme not in ("https", "http") or not u.hostname or u.username or u.password \
            or u.path not in ("", "/") or u.query or u.fragment:
        raise ValueError("codex_forwarder: upstream must be a bare origin")
    if u.scheme == "http" and u.hostname != "127.0.0.1":
        raise ValueError("codex_forwarder: plain http only for 127.0.0.1")
    return u.scheme, u.hostname, u.port or (443 if u.scheme == "https" else 80)


def _check_session(session):
    models = session.get("models")
    if not (isinstance(session.get("computerId"), str) and type(session.get("generation")) is int
            and isinstance(session.get("operationId"), str) and session["operationId"]
            and isinstance(session.get("bootId"), str)
            and isinstance(models, (list, tuple)) and models
            and all(isinstance(m, str) and MODEL_RE.fullmatch(m) for m in models)
            and len(set(models)) == len(models)):
        raise ValueError("codex_forwarder: bad session")
    return frozenset(models)


def _turn_id(value):
    return value if isinstance(value, str) and 0 < len(value) <= TURN_ID_MAX and value.isprintable() else None


def turn_id_of(metadata_headers, doc):
    """(turn_id, source) for one request: the turn_id of the single x-codex-turn-metadata header's
    JSON object ("header"), else body client_metadata.turn_id ("body"), else a fresh uuid4
    ("generated"). x-client-request-id is never used: Codex sends its thread id there."""
    if metadata_headers is not None and len(metadata_headers) == 1:
        try:
            meta = json.loads(metadata_headers[0])
        except ValueError:
            meta = None
        found = _turn_id(meta.get("turn_id")) if isinstance(meta, dict) else None
        if found is not None:
            return found, "header"
    cm = doc.get("client_metadata") if isinstance(doc, dict) else None
    found = _turn_id(cm.get("turn_id")) if isinstance(cm, dict) else None
    if found is not None:
        return found, "body"
    return str(uuid.uuid4()), "generated"


def idempotency_key(turn_id, body):
    """"cx-" + sha256hex(turn_id + ":" + sha256hex(raw body bytes))."""
    inner = hashlib.sha256(body).hexdigest()
    return KEY_PREFIX + hashlib.sha256(f"{turn_id}:{inner}".encode()).hexdigest()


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
        print("codex-forwarder: connection error", file=sys.stderr)


class Forwarder:
    def __init__(self, upstream, grant_provider, session, meter, *, authorized, clock=_now_ms,
                 connect_timeout=10.0, read_timeout=300.0, max_in_flight=DEFAULT_MAX_IN_FLIGHT):
        """session = {computerId, generation, operationId, bootId, models: [allowed alias, ...]}.
        clock returns epoch milliseconds, the unit of the grant's expires_at_ms. grant_provider
        returns (ezg_ token, expires_at_ms) or None. `authorized()` is True only while the owner
        intent this session was built from is still valid for its operation; it is asked before
        every upstream call."""
        if type(max_in_flight) is not int or not 1 <= max_in_flight <= MAX_IN_FLIGHT_CAP:
            raise ValueError("codex_forwarder: bad max_in_flight")
        self.scheme, self.host, self.port = _check_upstream(upstream)
        self.models = _check_session(session)
        self.session = session
        self.grant_provider, self.meter, self.clock = grant_provider, meter, clock
        self.authorized = authorized
        self.connect_timeout, self.read_timeout = connect_timeout, read_timeout
        self.max_in_flight = max_in_flight
        self._lock = threading.Lock()
        self._keys_in_flight = set()
        self.server = None

    def is_authorized(self):
        try:
            return self.authorized() is True
        except Exception:
            return False

    def in_flight(self):
        """True while an admitted upstream request holds a slot (its stream is live)."""
        with self._lock:
            return bool(self._keys_in_flight)

    def acquire(self, key):
        """Take a slot for `key`: False when max_in_flight are taken or `key` is already in flight."""
        with self._lock:
            if key in self._keys_in_flight or len(self._keys_in_flight) >= self.max_in_flight:
                return False
            self._keys_in_flight.add(key)
            return True

    def release(self, key):
        with self._lock:
            self._keys_in_flight.discard(key)

    def rebind(self, operation_id):
        """A deliberately renewed owner intent for the same computer, boot and models: later
        requests are authorized and metered under `operation_id` (the session dict is updated in
        place, as panel_forwarder.Forwarder.rebind). A stream in flight is not touched."""
        if not (isinstance(operation_id, str) and operation_id):
            raise ValueError("codex_forwarder: bad operation")
        self.session["operationId"] = operation_id

    def serve_forever(self, sock):
        """Serve on the caller's listening socket: AF_UNIX, or TCP bound to 127.0.0.1."""
        if sock.family == socket.AF_INET:
            if sock.getsockname()[0] != "127.0.0.1":
                raise ValueError("codex_forwarder: TCP listener must be bound to 127.0.0.1")
        elif sock.family != socket.AF_UNIX:
            raise ValueError("codex_forwarder: unsupported listener")
        self.server = _Server(sock, self)
        self.server.serve_forever(poll_interval=0.2)

    def shutdown(self):
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()

    def grant(self):
        """The grant token if it is a well-formed ezg_ grant with more than 5 s left, else None.
        Never raises."""
        try:
            g = self.grant_provider()
            if g is None:
                return None
            token, expires_at_ms = g
            if not (isinstance(token, str) and type(expires_at_ms) is int and GRANT_RE.fullmatch(token)):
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
            print(f"codex-forwarder: {rec['requestId']} meter failed", file=sys.stderr)


class _Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "ezil-codex-forwarder"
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
        self._held = None
        self.rec = {
            "requestId": str(uuid.uuid4()), "operationId": fw.session["operationId"],
            "computerId": fw.session["computerId"], "generation": fw.session["generation"],
            "bootId": fw.session["bootId"], "model": None, "status": None,
            "requestBytes": 0, "responseBytes": 0, "idempotencyKey": None, "keySource": None,
            "upstreamRequestId": None, "upstreamStatus": None, "upstreamCode": None,
            "startedAt": fw.clock(), "endedAt": None, "outcome": None,
        }

    def _finish(self, status, outcome):
        fw = self.server.forwarder
        self.rec.update(status=status, outcome=outcome, endedAt=fw.clock())
        print(f"codex-forwarder: {self.rec['requestId']} {self.rec['model'] or '-'} {status} {outcome}",
              file=sys.stderr)
        fw.record(self.rec)

    def _upstream_done(self):
        """Free this request's slot, once, BEFORE the client can read the end of the response:
        Codex sends its next tool-loop request as soon as it has read the previous one, so a slot
        freed after the last write (or after metering) would refuse that request as codex_busy.
        Only a slot this request took is freed (a codex_busy refusal for a duplicate key holds
        none)."""
        held, self._held = self._held, None
        if held is not None:
            self.server.forwarder.release(held)

    def _refuse(self, err):
        self._upstream_done()
        inline = err.code in INLINE_REFUSALS
        if inline:
            body, ctype = INLINE_REFUSALS[err.code].encode(), "text/plain; charset=utf-8"
        else:
            kind = "invalid_request_error" if err.status < 500 else "server_error"
            body = json.dumps({"error": {"message": MESSAGES[err.code], "type": kind, "code": err.code,
                                         "param": None}}).encode()
            ctype = "application/json"
        try:
            self.send_response(err.status)
            self.send_header("content-type", ctype)
            self.send_header("content-length", str(len(body)))
            self.send_header(REQUEST_HEADER, self.rec["requestId"])
            if inline:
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
        """Validate the request; return (body, doc) or raise _Refused."""
        fw = self.server.forwarder
        u = urllib.parse.urlsplit(self.path)
        if u.path != PATH or u.query or u.fragment:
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
        try:
            doc = json.loads(body)
        except (ValueError, UnicodeDecodeError):
            raise _Refused(400, "invalid_json")
        if not isinstance(doc, dict):
            raise _Refused(400, "invalid_json")
        model = doc.get("model")
        if not isinstance(model, str) or model not in fw.models:
            raise _Refused(INLINE_STATUS, "model_not_allowed")
        self.rec["model"] = model
        return body, doc

    def do_POST(self):
        self._begin()
        fw = self.server.forwarder
        key = None
        try:
            body, doc = self._gate()
            turn, source = turn_id_of(self.headers.get_all(TURN_METADATA_HEADER), doc)
            key = idempotency_key(turn, body)
            self.rec.update(idempotencyKey=key, keySource=source)
            if not fw.is_authorized():
                raise _Refused(INLINE_STATUS, "codex_not_authorized")
            token = fw.grant()
            if token is None:
                raise _Refused(503, "codex_grant_unavailable")
            if not fw.acquire(key):
                raise _Refused(INLINE_STATUS, "codex_busy")
            self._held = key
        except _Refused as err:
            self._finish(*self._refuse(err))
            return
        try:
            result = self._forward(fw, token, body, doc, key)
        finally:
            self._upstream_done()
        self._finish(*result)

    def _forward(self, fw, token, body, doc, key):
        headers = {"content-type": "application/json",
                   "accept": "text/event-stream" if doc.get("stream") is True else "application/json",
                   "authorization": f"Bearer {token}", "idempotency-key": key,
                   REQUEST_HEADER: self.rec["requestId"]}
        try:
            conn = fw.connect()
        except socket.timeout:
            return self._refuse(_Refused(504, "upstream_timeout"))
        except OSError:
            return self._refuse(_Refused(502, "upstream_unavailable"))
        try:
            try:
                conn.request("POST", PATH, body=body, headers=headers)
                resp = conn.getresponse()
            except socket.timeout:
                return self._refuse(_Refused(504, "upstream_timeout"))
            except (OSError, http.client.HTTPException):
                return self._refuse(_Refused(502, "upstream_unavailable"))
            self.rec["upstreamStatus"] = resp.status
            rid = resp.getheader(UPSTREAM_ID_HEADER)
            self.rec["upstreamRequestId"] = rid if rid and rid.isprintable() and token not in rid else None
            if 300 <= resp.status < 400:
                return self._refuse(_Refused(502, "upstream_redirect"))
            if resp.status in UPSTREAM_REFUSALS:
                return self._upstream_refusal(resp)
            return self._relay(resp, token)
        finally:
            conn.close()

    def _upstream_refusal(self, resp):
        """An upstream 401/403 concerns the EZiL grant, account, plan or model, never Codex's own
        placeholder bearer. Relayed as is, the panel could take it for its own credential and send
        the user to ChatGPT sign-in; a relayed 429 or 500 would lose the Gateway's reason. Each is
        answered as the inline 400 instead. Only an allow-listed error code is kept, in the record;
        no upstream byte is relayed."""
        try:
            raw = resp.read(UPSTREAM_ERROR_MAX + 1)
        except (OSError, http.client.HTTPException):
            return self._refuse(_Refused(502, "upstream_unavailable"))
        try:
            doc = json.loads(raw) if len(raw) <= UPSTREAM_ERROR_MAX else None
        except ValueError:
            doc = None
        err = doc.get("error") if isinstance(doc, dict) else None
        code = err.get("code") if isinstance(err, dict) else None
        if isinstance(code, str) and UPSTREAM_CODE_RE.fullmatch(code):
            self.rec["upstreamCode"] = code
        return self._refuse(_Refused(INLINE_STATUS, UPSTREAM_REFUSALS[resp.status]))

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
                    self._upstream_done()
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                    return status, "ok"
                self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
                self.wfile.flush()
            except OSError:
                return status, "client_disconnected"
            self.rec["responseBytes"] += len(chunk)
