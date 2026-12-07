#!/usr/bin/env python3
"""Offline unit tests for the host-only managed Codex forwarder (codex_forwarder.py). The mock
Gateway is a ThreadingHTTPServer on 127.0.0.1; the forwarder listens on a unix socket (one test on
a 127.0.0.1 TCP socket). No network, no real keys. Request headers and body follow the stock
codex-cli 0.173.0 wire (header names, body keys); every id is synthetic:
  * happy path: the upstream gets the injected grant, the derived Idempotency-Key and exactly the
    fresh header set; no client header leaks; the body is forwarded byte for byte, client_metadata
    included;
  * the key: turn_id from x-codex-turn-metadata, else body client_metadata.turn_id, else a fresh
    uuid4 per request; the body hash is in it; never a client Idempotency-Key or x-client-request-id;
  * other paths and methods are 404; an unlisted model, an ended session and an overlap are an
    inline 400 (text/plain EZiL line); no grant is 503; a body over 4 MiB is 413. None calls
    upstream, and nothing the forwarder answers is 401 or 403;
  * an upstream 401/403/429/500 becomes the inline 400 with no upstream byte relayed (other
    statuses are relayed); a 3xx is 502;
  * the body is streamed: chunk 1 reaches the client before the mock sends chunk 2;
  * one metering record per request (refusals included); the sentinel grant never reaches a client
    response, a metering record or stderr.
Run: python3 -m unittest discover -s infra/host-agent/test -p test_codex_forwarder.py -v"""
import hashlib
import http.client
import http.server
import io
import json
import os
import re
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest
import uuid
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import codex_forwarder as cf  # noqa: E402
from ezil_host.http import _UnixHTTP  # noqa: E402

SENTINEL = "ezg_SENTINEL_DO_NOT_LEAK_0123456789abcdefghijkl"
NOW = 1_800_000_000_000
SOL, ASTRA = "gpt-6.1-sol", "gpt-6-astra"
SESSION = {"computerId": "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d", "generation": 3,
           "operationId": "11111111-2222-4333-8444-555555555555", "bootId": "boot-1", "models": [SOL, ASTRA]}
# Synthetic Codex ids (UUIDv7-shaped); never a captured one.
THREAD = "0190aaaa-0000-7000-8000-000000000001"
TURN = "0190aaaa-0000-7000-8000-0000000000a1"
INSTALL = "4b1d0c3e-0000-4000-8000-000000000002"
PLACEHOLDER = "ezil-codex-placeholder.0123456789abcdef0123456789abcdef"
# Gateway rule (EZiL AI Gateway src/http.ts:126), restated here on purpose: not imported from the module.
GATEWAY_IDEMPOTENCY_RE = re.compile(r"[A-Za-z0-9._:-]{8,200}")
UPSTREAM_MARKER = "UPSTREAM_BODY_MARKER_never_relayed"


def turn_metadata(turn=TURN):
    return json.dumps({"installation_id": INSTALL, "session_id": THREAD, "thread_id": THREAD, "agent_name": "/root",
                       "turn_id": turn, "root_turn_id": turn, "window_id": f"{THREAD}:0", "request_kind": "turn"})


def codex_headers(turn=TURN, **extra):
    """The stock 0.173.0 request header names, with synthetic values, plus hostile extras."""
    h = {"content-type": "application/json", "accept": "text/event-stream",
         "authorization": f"Bearer {PLACEHOLDER}", "originator": "codex_vscode", "session-id": THREAD,
         "thread-id": THREAD, "user-agent": "codex_vscode/0.173.0 (Ubuntu 24.4.0; x86_64)",
         "x-client-request-id": THREAD, "x-codex-beta-features": "remote_compaction_v2",
         "x-codex-turn-metadata": turn_metadata(turn), "x-codex-window-id": f"{THREAD}:0",
         "x-openai-internal-codex-responses-lite": "true",
         "idempotency-key": "client-static-key-0001", "cookie": "session=abc", "x-ezil-computer": "spoofed",
         "x-ezil-client": "spoofed-client", "x-api-key": "sk-client-key"}
    h.update(extra)
    return h


def body(model=SOL, turn=TURN, metadata=None, **extra):
    """A body with the stock wire's keys. Odd spacing on purpose: the forwarder must send these exact
    bytes, never re-serialise them (client_metadata included)."""
    cm = {"turn_id": turn, "root_turn_id": turn, "thread_id": THREAD, "session_id": THREAD,
          "x-codex-installation-id": INSTALL, "x-codex-window-id": f"{THREAD}:0",
          "x-codex-turn-metadata": turn_metadata(turn)} if metadata is None else metadata
    doc = {"model": model, "input": [
        {"type": "additional_tools", "role": "developer", "id": "at_1", "tools": [
            {"type": "namespace", "name": "functions", "tools": [{"type": "function", "name": "shell", "parameters": {}}]}]},
        {"type": "message", "role": "user", "id": "msg_1", "content": [{"type": "input_text", "text": "hi"}]}],
        "include": ["reasoning.encrypted_content"], "reasoning": {"effort": "low", "context": "all_turns"},
        "store": False, "stream": True, "tool_choice": "auto", "parallel_tool_calls": False,
        "text": {"verbosity": "low"}, "prompt_cache_key": THREAD, "client_metadata": cm}
    doc.update(extra)
    return json.dumps(doc, separators=(" ,", ":  ")).encode()


def expected_key(turn, raw):
    """The derivation, written out independently of the module."""
    return "cx-" + hashlib.sha256((turn + ":" + hashlib.sha256(raw).hexdigest()).encode()).hexdigest()


def sse(*events):
    return [f"event: {e['type']}\ndata: {json.dumps(e)}\n\n".encode() for e in events]


class Gateway:
    """Mock Gateway. Records what it receives server-side; never echoes request headers except in
    mode "echo", which exists to prove the forwarder's echo guard."""

    def __init__(self):
        self.calls, self.mode = [], "ok"
        self.entered, self.release, self.chunk2 = threading.Event(), threading.Event(), threading.Event()
        gw = self

        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *a):
                pass

            def do_POST(self):
                n = int(self.headers.get("content-length", "0"))
                data = self.rfile.read(n)
                gw.calls.append({"path": self.path, "headers": list(self.headers.items()), "body": data})
                if self.path == "/elsewhere":
                    return self._send(200, [b"followed"])
                gw.entered.set()
                if gw.mode == "redirect":
                    self.send_response(307)
                    self.send_header("location", f"http://127.0.0.1:{gw.port}/elsewhere")
                    self.send_header("x-ezil-request-id", "req_redirect")
                    self.send_header("content-length", "0")
                    self.end_headers()
                    return
                if gw.mode == "hold":
                    gw.release.wait(10)
                model = json.loads(data).get("model", "x")
                if gw.mode == "stream":
                    self._start(model)
                    self._chunk(b"event: response.created\ndata: {\"chunk-1\":1}\n\n")
                    time.sleep(1.0)
                    gw.chunk2.set()
                    self._chunk(b"event: response.completed\ndata: {\"chunk-2\":1}\n\n")
                    self._chunk(b"")
                    return
                if gw.mode == "echo":
                    auth = self.headers.get("authorization", "").encode()
                    return self._send(200, [b"data: {\"a\":\"" + auth[:12], auth[12:] + b"\"}\n\n"], model)
                if gw.mode == "error":
                    return self._send(400, [b'{"error":{"code":"invalid_request","message":"bad"}}'], model,
                                      ctype="application/json")
                if gw.mode == "replay":
                    return self._send(409, [b'{"error":{"code":"idempotency_replay"}}'], model, ctype="application/json")
                if gw.mode.startswith("refuse:"):
                    # The Gateway's ApiError envelope: "refuse:<status>:<code>".
                    _, status, code = gw.mode.split(":")
                    return self._send(int(status), [json.dumps({"error": {"code": code, "message": UPSTREAM_MARKER}}).encode()],
                                      model, ctype="application/json")
                if gw.mode == "json":
                    return self._send(200, [b'{"id":"resp_1","status":"completed"}'], model, ctype="application/json")
                self._send(200, sse({"type": "response.created", "response": {"id": "resp_1"}},
                                    {"type": "response.completed", "response": {"id": "resp_1", "status": "completed"}}),
                           model)

            def _start(self, model, status=200, ctype="text/event-stream"):
                self.send_response(status)
                self.send_header("content-type", ctype)
                self.send_header("x-ezil-request-id", f"req_{model}")
                self.send_header("x-ezil-hold-micro", "1234")
                self.send_header("set-cookie", "gw=1")
                self.send_header("x-internal-route", "gateway-7")
                self.send_header("transfer-encoding", "chunked")
                self.end_headers()

            def _chunk(self, data):
                self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
                self.wfile.flush()

            def _send(self, status, chunks, model="none", ctype="text/event-stream"):
                self._start(model, status, ctype)
                for c in chunks:
                    self._chunk(c)
                self._chunk(b"")

        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.server.daemon_threads = True
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    def close(self):
        self.release.set()
        self.server.shutdown()
        self.server.server_close()


class Base(unittest.TestCase):
    max_in_flight = 1

    def setUp(self):
        self.assertTrue(cf.GRANT_RE.fullmatch(SENTINEL), "the sentinel must be a well-formed ezg_ grant")
        self.stderr = io.StringIO()
        p = mock.patch.object(sys, "stderr", self.stderr)
        p.start()
        self.addCleanup(p.stop)
        self.gw = Gateway()
        self.addCleanup(self.gw.close)
        self.records, self.cond = [], threading.Condition()
        self.grant = (SENTINEL, NOW + 600_000)
        self.tmp = tempfile.mkdtemp(prefix="cf-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.sock_path = os.path.join(self.tmp, "fwd.sock")
        self.authorized = True
        self.session = dict(SESSION, models=list(SESSION["models"]))
        self.fw = cf.Forwarder(f"http://127.0.0.1:{self.gw.port}", lambda: self.grant, self.session,
                               self._meter, authorized=lambda: self.authorized, clock=lambda: NOW,
                               connect_timeout=2, read_timeout=5, max_in_flight=self.max_in_flight)
        self.start(self.fw, cf.listen_unix(self.sock_path))

    def start(self, fw, sock):
        threading.Thread(target=fw.serve_forever, args=(sock,), daemon=True).start()
        while fw.server is None:
            time.sleep(0.01)
        self.addCleanup(fw.shutdown)

    def tearDown(self):
        # Global leak invariant, checked after every test.
        with self.cond:
            dumped = json.dumps(self.records)
        self.assertNotIn(SENTINEL, dumped)
        self.assertNotIn("SENTINEL", self.stderr.getvalue())

    def _meter(self, rec):
        with self.cond:
            self.records.append(dict(rec))
            self.cond.notify_all()

    def wait_records(self, n):
        with self.cond:
            self.assertTrue(self.cond.wait_for(lambda: len(self.records) >= n, 5), self.records)
            return list(self.records)

    def conn(self, path=None):
        return _UnixHTTP(path or self.sock_path, 10)

    def call(self, method="POST", path="/v1/responses", data=None, headers=None, sock=None):
        c = self.conn(sock)
        try:
            c.request(method, path, body=body() if data is None and method == "POST" else data,
                      headers=codex_headers() if headers is None else headers)
            r = c.getresponse()
            out = r.read()
            hdrs = r.getheaders()
        finally:
            c.close()
        for k, v in hdrs:
            self.assertNotIn("SENTINEL", k + v)
        self.assertNotIn(b"SENTINEL", out)
        self.assertNotIn(r.status, (401, 403), "the forwarder never answers 401/403")
        return r.status, dict((k.lower(), v) for k, v in hdrs), out

    def upstream(self):
        return [c for c in self.gw.calls if c["path"] != "/elsewhere"]

    @staticmethod
    def up_headers(call):
        return {k.lower(): v for k, v in call["headers"]}

    def raw(self, request_bytes):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(5)
        s.connect(self.sock_path)
        s.sendall(request_bytes)
        out = b""
        while chunk := s.recv(4096):
            out += chunk
        s.close()
        return out


class HappyPath(Base):
    def test_injects_grant_and_derived_key_with_a_fresh_header_set_and_the_raw_body(self):
        sent = body()
        status, hdrs, out = self.call(data=sent)
        self.assertEqual(status, 200)
        self.assertIn(b"response.completed", out)
        [call] = self.gw.calls
        self.assertEqual(call["path"], "/v1/responses")
        self.assertEqual(call["body"], sent)
        self.assertIn(b'"client_metadata":  {', call["body"], "client_metadata is forwarded untouched")
        up = self.up_headers(call)
        self.assertEqual(set(up), {"host", "accept-encoding", "content-length", "content-type", "accept",
                                   "authorization", "idempotency-key", "x-ezil-codex-request"})
        self.assertEqual(sum(1 for k, _ in call["headers"] if k.lower() == "authorization"), 1)
        self.assertEqual(up["authorization"], f"Bearer {SENTINEL}")
        self.assertEqual(up["content-type"], "application/json")
        self.assertEqual(up["accept"], "text/event-stream")
        self.assertEqual(up["idempotency-key"], expected_key(TURN, sent))
        uuid.UUID(up["x-ezil-codex-request"])
        dumped = json.dumps(call["headers"])
        for client_only in (PLACEHOLDER, "client-static-key-0001", THREAD, INSTALL, "codex_vscode", "remote_compaction",
                            "session=abc", "spoofed", "sk-client-key", "responses-lite"):
            self.assertNotIn(client_only, dumped)
        # Only content-type / x-ezil-request-id (plus our own id and framing) come back.
        self.assertEqual(hdrs["content-type"], "text/event-stream")
        self.assertEqual(hdrs["x-ezil-request-id"], f"req_{SOL}")
        for upstream_only in ("set-cookie", "x-internal-route", "x-ezil-hold-micro"):
            self.assertNotIn(upstream_only, hdrs)
        self.assertEqual(hdrs["x-ezil-codex-request"], up["x-ezil-codex-request"])

    def test_both_allowed_models_pass_and_accept_follows_the_stream_flag(self):
        self.gw.mode = "json"
        status, hdrs, out = self.call(data=body(ASTRA, stream=False))
        self.assertEqual((status, json.loads(out)["status"]), (200, "completed"))
        self.assertEqual(self.up_headers(self.gw.calls[0])["accept"], "application/json")
        self.assertEqual(json.loads(self.gw.calls[0]["body"])["model"], ASTRA)

    def test_other_upstream_statuses_are_relayed_with_their_body(self):
        # codex 0.173 shows these bodies' error.message (measured), so they pass through unchanged.
        cases = (("error", 400), ("replay", 409), ("refuse:402:insufficient_credits", 402),
                 ("refuse:422:idempotency_conflict", 422), ("refuse:503:codex_native_route_unavailable", 503))
        for mode, code in cases:
            self.gw.mode = mode
            status, hdrs, out = self.call()
            self.assertEqual(status, code, mode)
            self.assertEqual(hdrs["content-type"], "application/json")
            self.assertIsInstance(json.loads(out)["error"]["code"], str)     # the Gateway's own body, as sent
        recs = self.wait_records(len(cases))
        self.assertEqual([(r["status"], r["upstreamStatus"], r["outcome"]) for r in recs],
                         [(code, code, "ok") for _, code in cases])

    def test_tcp_listener_on_loopback(self):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.bind(("127.0.0.1", 0))
        s.listen(4)
        fw = cf.Forwarder(f"http://127.0.0.1:{self.gw.port}", lambda: self.grant, dict(SESSION),
                          self._meter, authorized=lambda: True, clock=lambda: NOW)
        self.start(fw, s)
        c = http.client.HTTPConnection("127.0.0.1", s.getsockname()[1], timeout=10)
        c.request("POST", "/v1/responses", body=body(ASTRA), headers=codex_headers())
        r = c.getresponse()
        self.assertEqual((r.status, r.getheader("x-ezil-request-id")), (200, f"req_{ASTRA}"))
        r.read()
        c.close()
        self.assertEqual(self.gw.calls[0]["path"], "/v1/responses")

    def test_refuses_wildcard_listener_non_origin_upstream_bad_session_and_bad_slots(self):
        class Wildcard:  # a stand-in: the test never binds a non-loopback address
            family = socket.AF_INET

            def getsockname(self):
                return ("0.0.0.0", 9)

        yes = lambda: True  # noqa: E731
        fw = cf.Forwarder(f"http://127.0.0.1:{self.gw.port}", lambda: self.grant, dict(SESSION), self._meter, authorized=yes)
        with self.assertRaises(ValueError):
            fw.serve_forever(Wildcard())
        for bad in ("http://example.com", "https://gw.example/v1", "https://u:p@gw.example",
                    "https://gw.example?x=1", "ftp://127.0.0.1"):
            with self.assertRaises(ValueError, msg=bad):
                cf.Forwarder(bad, lambda: self.grant, dict(SESSION), self._meter, authorized=yes)
        for bad in ({"operationId": ""}, {"models": []}, {"models": [SOL, SOL]}, {"models": "gpt-6.1-sol"},
                    {"models": ["GPT-6"]}, {"models": [SOL, "gpt 6"]}, {"generation": True}, {"computerId": None}):
            with self.assertRaises(ValueError, msg=bad):
                cf.Forwarder("https://gateway.example", lambda: self.grant, dict(SESSION, **bad), self._meter, authorized=yes)
        for bad in (0, 9, True, 1.0, "2"):
            with self.assertRaises(ValueError, msg=bad):
                cf.Forwarder("https://gateway.example", lambda: self.grant, dict(SESSION), self._meter, authorized=yes,
                             max_in_flight=bad)
        with self.assertRaises(TypeError):
            cf.Forwarder("https://gateway.example", lambda: self.grant, dict(SESSION), self._meter)
        cf.Forwarder("https://gateway.example", lambda: self.grant, dict(SESSION), self._meter, authorized=yes, max_in_flight=8)
        self.assertEqual(os.stat(self.sock_path).st_mode & 0o777, 0o600)


class IdempotencyKey(Base):
    def keys(self):
        return [self.up_headers(c)["idempotency-key"] for c in self.upstream()]

    def test_turn_id_comes_from_the_turn_metadata_header_over_the_body(self):
        other = "0190aaaa-0000-7000-8000-0000000000b2"
        sent = body(turn=other)          # the body's client_metadata names another turn
        self.call(data=sent)
        self.assertEqual(self.keys(), [expected_key(TURN, sent)])
        rec = self.wait_records(1)[0]
        self.assertEqual((rec["idempotencyKey"], rec["keySource"]), (expected_key(TURN, sent), "header"))

    def test_tool_loop_requests_share_a_turn_but_get_distinct_keys(self):
        first = body()
        loop = body(input=[{"type": "function_call_output", "call_id": "call_1", "output": "done"}])
        self.call(data=first)
        self.call(data=loop)
        k1, k2 = self.keys()
        self.assertEqual((k1, k2), (expected_key(TURN, first), expected_key(TURN, loop)))
        self.assertNotEqual(k1, k2)

    def test_identical_bytes_in_the_same_turn_get_the_same_key_and_a_new_turn_a_new_one(self):
        sent = body()
        self.call(data=sent)
        self.call(data=sent)
        next_turn = "0190aaaa-0000-7000-8000-0000000000c3"
        self.call(data=sent, headers=codex_headers(turn=next_turn))
        k1, k2, k3 = self.keys()
        self.assertEqual(k1, k2)
        self.assertEqual(k3, expected_key(next_turn, sent))
        self.assertNotEqual(k1, k3)

    def test_body_client_metadata_is_the_fallback(self):
        h = codex_headers()
        del h["x-codex-turn-metadata"]
        other = "0190aaaa-0000-7000-8000-0000000000d4"
        sent = body(turn=other)
        self.call(data=sent, headers=h)
        self.assertEqual(self.keys(), [expected_key(other, sent)])
        self.assertEqual(self.wait_records(1)[0]["keySource"], "body")

    def test_a_malformed_turn_metadata_header_falls_back_to_the_body(self):
        other = "0190aaaa-0000-7000-8000-0000000000e5"
        sent = body(turn=other)
        bad_values = ("not json", "[1, 2]", json.dumps({"turn_id": 7}), json.dumps({"turn_id": ""}),
                      json.dumps({"turn_id": "x" * (cf.TURN_ID_MAX + 1)}), json.dumps({"turn_id": "a\nb"}),
                      json.dumps({"turnId": TURN}))
        for value in bad_values:
            self.call(data=sent, headers=codex_headers(**{"x-codex-turn-metadata": value}))
        self.assertEqual(self.keys(), [expected_key(other, sent)] * len(bad_values))
        self.assertTrue(all(r["keySource"] == "body" for r in self.wait_records(len(bad_values))))

    def test_a_repeated_turn_metadata_header_is_not_trusted(self):
        other = "0190aaaa-0000-7000-8000-0000000000f6"
        sent = body(turn=other)
        head = (b"POST /v1/responses HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n"
                b"x-codex-turn-metadata: " + turn_metadata().encode() + b"\r\n"
                b"x-codex-turn-metadata: " + turn_metadata("0190aaaa-0000-7000-8000-000000000099").encode() + b"\r\n"
                b"content-length: %d\r\n\r\n" % len(sent))
        self.assertTrue(self.raw(head + sent).startswith(b"HTTP/1.1 200 "))
        self.assertEqual(self.keys(), [expected_key(other, sent)])
        self.assertEqual(self.wait_records(1)[0]["keySource"], "body")

    def test_with_no_turn_id_each_request_gets_a_fresh_generated_key(self):
        h = codex_headers()
        del h["x-codex-turn-metadata"]
        sent = body(metadata={"thread_id": THREAD})
        self.call(data=sent, headers=h)
        self.call(data=sent, headers=h)
        k1, k2 = self.keys()
        self.assertNotEqual(k1, k2, "a generated key is never reused, even for identical bytes")
        a, b = self.wait_records(2)
        self.assertEqual((a["keySource"], b["keySource"]), ("generated", "generated"))
        self.assertEqual((a["idempotencyKey"], b["idempotencyKey"]), (k1, k2))
        for k in (k1, k2):
            self.assertRegex(k, r"^cx-[0-9a-f]{64}$")
            self.assertNotIn(k, (expected_key(THREAD, sent), expected_key("", sent)))

    def test_neither_a_client_idempotency_key_nor_x_client_request_id_is_used(self):
        sent = body()
        self.call(data=sent, headers=codex_headers(**{"idempotency-key": "static-key-from-client",
                                                      "x-client-request-id": "0190aaaa-0000-7000-8000-00000000ffff"}))
        self.call(data=sent, headers=codex_headers(**{"idempotency-key": "another-static-key"}))
        k1, k2 = self.keys()
        self.assertEqual(k1, expected_key(TURN, sent))
        self.assertEqual(k1, k2, "the key depends on the turn and the bytes only")
        self.assertNotIn("static", json.dumps(self.gw.calls[0]["headers"]))

    def test_every_derived_key_passes_the_gateway_rule(self):
        for turn, raw in ((TURN, body()), ("t", b"{}"), ("x" * cf.TURN_ID_MAX, body(ASTRA))):
            k = cf.idempotency_key(turn, raw)
            self.assertEqual(k, expected_key(turn, raw))
            self.assertEqual(len(k), 67)
            self.assertTrue(GATEWAY_IDEMPOTENCY_RE.fullmatch(k), k)
            self.assertFalse(k.startswith(("pk:", "gw:", "as:")), "Gateway-reserved prefixes")
            self.assertTrue(cf.IDEMPOTENCY_KEY_RE.fullmatch(k))
        (t1, s1), (t2, s2) = cf.turn_id_of(None, {}), cf.turn_id_of([], {"client_metadata": "x"})
        self.assertEqual((s1, s2), ("generated", "generated"))
        self.assertEqual(uuid.UUID(t1).version, 4)
        self.assertNotEqual(t1, t2)


class Refusals(Base):
    def refused(self, status, code, **kw):
        got, hdrs, out = self.call(**kw)
        self.assertEqual(got, status)
        self.assertEqual(hdrs["content-type"], "application/json")
        doc = json.loads(out)
        self.assertEqual(set(doc["error"]), {"message", "type", "code", "param"})
        self.assertEqual((doc["error"]["code"], doc["error"]["message"]), (code, cf.MESSAGES[code]))
        self.assertTrue(doc["error"]["message"].startswith("EZiL: "))
        self.assertEqual(self.upstream(), [])
        return doc

    def inline(self, code, **kw):
        """A refusal the panel shows in the conversation: 400, text/plain, exactly the EZiL line."""
        got, hdrs, out = self.call(**kw)
        self.assertEqual(got, 400)
        self.assertEqual(hdrs["content-type"], "text/plain; charset=utf-8")
        self.assertEqual(hdrs.get("x-should-retry"), "false")
        self.assertEqual(out.decode(), cf.INLINE_REFUSALS[code])
        self.assertTrue(cf.INLINE_REFUSALS[code].startswith("EZiL: "))
        self.assertEqual(self.upstream(), [])

    def test_404_other_paths_methods_and_queries(self):
        self.refused(404, "not_found", path="/v1/models")
        self.refused(404, "not_found", path="/v1/responses/compact")
        self.refused(404, "not_found", path="/v1/messages")
        self.refused(404, "not_found", path="/v1/responses?stream=true")
        self.refused(404, "not_found", path="/v1/responses", method="GET", data=None, headers={})
        self.refused(404, "not_found", method="PUT")
        self.refused(404, "not_found", method="BREW")
        recs = self.wait_records(7)
        self.assertTrue(all(r["outcome"] == "not_found" and r["status"] == 404 and r["upstreamRequestId"] is None
                            and r["idempotencyKey"] is None for r in recs))
        self.assertEqual(self.gw.calls, [])

    def test_an_unlisted_model_is_an_inline_400(self):
        self.inline("model_not_allowed", data=body("gpt-5-codex"))
        self.inline("model_not_allowed", data=body([SOL]))
        self.inline("model_not_allowed", data=body(SOL + " "))
        self.inline("model_not_allowed", data=body("GPT-6.1-SOL"))
        self.inline("model_not_allowed", data=json.dumps({"input": "hi"}).encode())
        recs = self.wait_records(5)
        self.assertEqual([(r["status"], r["outcome"], r["model"]) for r in recs], [(400, "model_not_allowed", None)] * 5)

    def test_400_bad_json(self):
        for data in (b"{not json", b"[1]", b"\xff\xfe", b'"gpt-6.1-sol"', b""):
            self.refused(400, "invalid_json", data=data)

    def test_503_no_grant_expiring_grant_or_malformed_grant(self):
        for g in (None, (SENTINEL, NOW + cf.GRANT_MIN_REMAINING_MS), (SENTINEL, NOW - 1),
                  ("ezg_SENTINEL_DO_NOT_LEAK_6c1e0b5a9f", NOW + 600_000),         # the panel tests' shorter form
                  (SENTINEL + "x", NOW + 600_000), (SENTINEL[:-1] + "!", NOW + 600_000),
                  ("Bearer " + SENTINEL, NOW + 600_000), ("5e17" * 16, NOW + 600_000),
                  (SENTINEL, float(NOW + 600_000)), (SENTINEL,), "ezg_"):
            self.grant = g
            self.refused(503, "codex_grant_unavailable")
        self.grant = (SENTINEL, NOW + cf.GRANT_MIN_REMAINING_MS + 1)
        self.assertEqual(self.call()[0], 200)

    def test_grant_provider_exception_is_503(self):
        def boom():
            raise RuntimeError(SENTINEL)
        self.fw.grant_provider = boom
        self.refused(503, "codex_grant_unavailable")

    def test_413_body_cap_without_reading(self):
        out = self.raw(b"POST /v1/responses HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n"
                       b"content-length: %d\r\n\r\n" % (cf.MAX_BODY + 1))
        self.assertTrue(out.startswith(b"HTTP/1.1 413 "), out[:40])
        self.assertEqual(json.loads(out.split(b"\r\n\r\n", 1)[1])["error"]["code"], "body_too_large")
        self.assertEqual(self.gw.calls, [])
        self.assertEqual(self.wait_records(1)[0]["outcome"], "body_too_large")

    def test_4mib_body_is_accepted_and_forwarded_whole(self):
        data = body(instructions="x" * (cf.MAX_BODY - len(body(instructions=""))))
        self.assertEqual(len(data), cf.MAX_BODY)
        self.assertEqual(self.call(data=data)[0], 200)
        self.assertEqual(self.gw.calls[0]["body"], data)

    def test_request_transfer_encoding_and_missing_length_refused(self):
        out = self.raw(b"POST /v1/responses HTTP/1.1\r\nhost: x\r\ntransfer-encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n")
        self.assertTrue(out.startswith(b"HTTP/1.1 400 "), out[:40])
        out = self.raw(b"POST /v1/responses HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n\r\n")
        self.assertTrue(out.startswith(b"HTTP/1.1 411 "), out[:40])
        self.assertEqual(self.gw.calls, [])
        self.assertEqual([r["outcome"] for r in self.wait_records(2)], ["transfer_encoding_refused", "length_required"])

    def test_redirect_is_not_followed(self):
        self.gw.mode = "redirect"
        got, hdrs, out = self.call()
        self.assertEqual((got, json.loads(out)["error"]["code"]), (502, "upstream_redirect"))
        self.assertNotIn("location", hdrs)
        self.assertEqual([c["path"] for c in self.gw.calls], ["/v1/responses"])
        rec = self.wait_records(1)[0]
        self.assertEqual((rec["outcome"], rec["upstreamRequestId"], rec["upstreamStatus"]),
                         ("upstream_redirect", "req_redirect", 307))

    def test_upstream_down_is_502_and_made_once(self):
        self.gw.close()
        got, _, out = self.call()
        self.assertEqual((got, json.loads(out)["error"]["code"]), (502, "upstream_unavailable"))


class UpstreamRefusals(Base):
    def test_an_upstream_401_403_429_or_500_becomes_the_inline_400_and_relays_no_upstream_byte(self):
        cases = ((401, "unauthorized", "codex_grant_refused"), (401, "key_environment_mismatch", "codex_grant_refused"),
                 (403, "key_endpoint_forbidden", "codex_upstream_forbidden"),
                 (403, "model_not_allowed", "codex_upstream_forbidden"),
                 (429, "window_budget_reached", "codex_upstream_limited"), (429, "rate_limited", "codex_upstream_limited"),
                 (500, "internal_error", "codex_upstream_failed"))
        for status, code, inline in cases:
            self.gw.mode = f"refuse:{status}:{code}"
            got, hdrs, out = self.call()
            self.assertEqual((got, hdrs.get("content-type"), hdrs.get("x-should-retry")),
                             (400, "text/plain; charset=utf-8", "false"), f"upstream {status} {code}")
            self.assertEqual(out.decode(), cf.INLINE_REFUSALS[inline])
            self.assertNotIn(UPSTREAM_MARKER.encode(), out)
            self.assertNotIn("x-ezil-request-id", hdrs)
        recs = self.wait_records(len(cases))
        self.assertEqual([(r["status"], r["outcome"], r["upstreamStatus"], r["upstreamCode"]) for r in recs],
                         [(400, inline, status, code) for status, code, inline in cases])
        self.assertTrue(all(r["upstreamRequestId"] == f"req_{SOL}" for r in recs))

    def test_only_an_allow_listed_upstream_code_is_recorded(self):
        for code in ("Bad-Code", "x" * 65, ""):
            self.gw.mode = f"refuse:401:{code}"
            self.assertEqual(self.call()[0], 400)
        self.assertEqual([r["upstreamCode"] for r in self.wait_records(3)], [None, None, None])


class Streaming(Base):
    def test_chunk_one_reaches_client_before_chunk_two_is_sent(self):
        self.gw.mode = "stream"
        c = self.conn()
        c.request("POST", "/v1/responses", body=body(), headers=codex_headers())
        r = c.getresponse()
        self.assertEqual(r.status, 200)
        buf = b""
        while b"chunk-1" not in buf:
            part = r.read1(65536)
            self.assertTrue(part, "stream ended before chunk 1")
            buf += part
        self.assertFalse(self.gw.chunk2.is_set(), "chunk 1 was held back until chunk 2 was sent")
        first = time.monotonic()
        buf += r.read()
        c.close()
        self.assertTrue(self.gw.chunk2.is_set())
        self.assertGreater(time.monotonic() - first, 0.5)
        self.assertIn(b"chunk-2", buf)
        rec = self.wait_records(1)[0]
        self.assertEqual((rec["outcome"], rec["responseBytes"]), ("ok", len(buf)))


class Metering(Base):
    def test_one_record_per_request_with_key_source_and_upstream_id(self):
        a_body, b_body = body(), body(ASTRA)
        s1, _, o1 = self.call(data=a_body)
        s2, _, o2 = self.call(data=b_body)
        self.assertEqual((s1, s2), (200, 200))
        a, b = self.wait_records(2)
        self.assertNotEqual(a["requestId"], b["requestId"])
        for rec, model, sent, got in ((a, SOL, a_body, o1), (b, ASTRA, b_body, o2)):
            self.assertEqual(set(rec), {"requestId", "operationId", "computerId", "generation", "bootId", "model",
                                        "status", "requestBytes", "responseBytes", "idempotencyKey", "keySource",
                                        "upstreamRequestId", "upstreamStatus", "upstreamCode", "startedAt", "endedAt",
                                        "outcome"})
            self.assertEqual(rec["operationId"], SESSION["operationId"])
            self.assertEqual((rec["model"], rec["upstreamRequestId"], rec["upstreamStatus"]), (model, f"req_{model}", 200))
            self.assertEqual((rec["status"], rec["outcome"], rec["upstreamCode"]), (200, "ok", None))
            self.assertEqual((rec["requestBytes"], rec["responseBytes"]), (len(sent), len(got)))
            self.assertEqual((rec["idempotencyKey"], rec["keySource"]), (expected_key(TURN, sent), "header"))
            self.assertEqual((rec["computerId"], rec["generation"], rec["bootId"]), (SESSION["computerId"], 3, "boot-1"))
            self.assertEqual((rec["startedAt"], rec["endedAt"]), (NOW, NOW))
        sent_ids = [self.up_headers(c)["x-ezil-codex-request"] for c in self.gw.calls]
        self.assertEqual(sent_ids, [a["requestId"], b["requestId"]])

    def test_meter_failure_does_not_break_response(self):
        def bad(rec):
            raise RuntimeError("meter down")
        self.fw.meter = bad
        self.assertEqual(self.call()[0], 200)


class Leak(Base):
    def test_sentinel_never_reaches_client_records_or_logs(self):
        self.call()
        self.call(data=body("other-model"))
        self.grant = (SENTINEL, NOW + 1000)
        self.call()
        self.grant = (SENTINEL, NOW + 600_000)
        self.call(path="/v1/models")
        for mode in ("error", "redirect", "refuse:401:unauthorized"):
            self.gw.mode = mode
            self.call()
        recs = self.wait_records(7)
        self.assertNotIn(SENTINEL, json.dumps(recs))
        self.assertNotIn("SENTINEL", self.stderr.getvalue())
        self.assertIn("codex-forwarder:", self.stderr.getvalue())

    def test_upstream_echo_of_grant_is_cut(self):
        self.gw.mode = "echo"
        c = self.conn()
        c.request("POST", "/v1/responses", body=body(), headers=codex_headers())
        r = c.getresponse()
        self.assertEqual(r.status, 200)
        out = b""
        try:
            while part := r.read1(65536):
                out += part
        except http.client.IncompleteRead as e:
            out += e.partial
        c.close()
        self.assertNotIn(SENTINEL.encode(), out)
        self.assertEqual(self.wait_records(1)[0]["outcome"], "grant_echo_refused")


class Authorization(Base):
    def test_no_valid_owner_intent_is_an_inline_400_with_zero_upstream_calls(self):
        self.authorized = False
        got, headers, out = self.call()
        self.assertEqual((got, headers.get("x-should-retry")), (400, "false"))
        self.assertEqual(out.decode(), cf.INLINE_REFUSALS["codex_not_authorized"])
        self.assertIn("open Codex with EZiL again", out.decode())

        def boom():
            raise RuntimeError("intent store unreadable")
        self.fw.authorized = boom
        self.assertEqual(self.call()[0], 400)
        self.fw.authorized = lambda: "yes"     # only exactly True authorizes
        self.assertEqual(self.call()[0], 400)
        self.assertEqual(self.upstream(), [])
        recs = self.wait_records(3)
        self.assertEqual([(r["status"], r["outcome"]) for r in recs], [(400, "codex_not_authorized")] * 3)
        self.assertTrue(all(r["operationId"] == SESSION["operationId"] for r in recs))

    def test_authorization_is_asked_before_the_grant_and_each_request(self):
        asked = []
        self.fw.authorized = lambda: asked.append(1) or True
        self.fw.grant_provider = lambda: (asked.append("grant") or (SENTINEL, NOW + 600_000))
        self.call()
        self.call()
        self.assertEqual(asked, [1, "grant", 1, "grant"])

    def test_rebind_moves_later_requests_to_the_renewed_operation(self):
        renewed = "66666666-7777-4888-9999-aaaaaaaaaaaa"
        self.assertFalse(self.fw.in_flight())
        self.fw.rebind(renewed)
        self.assertIs(self.fw.session, self.session)
        self.assertEqual(self.session["operationId"], renewed)
        self.assertEqual(self.call()[0], 200)
        self.assertEqual(self.wait_records(1)[0]["operationId"], renewed)
        for bad in ("", None, 7):
            with self.assertRaises(ValueError):
                self.fw.rebind(bad)


class Concurrency(Base):
    def hold_first(self, data=None):
        self.gw.mode = "hold"
        first = {}
        t = threading.Thread(target=lambda: first.update(r=self.call(data=data)))
        t.start()
        self.assertTrue(self.gw.entered.wait(5))
        self.assertTrue(self.fw.in_flight())
        return t, first

    def test_a_second_request_while_one_is_in_flight_is_codex_busy(self):
        t, first = self.hold_first()
        got, hdrs, out = self.call(data=body(ASTRA))
        self.assertEqual((got, out.decode()), (400, cf.INLINE_REFUSALS["codex_busy"]))
        self.assertEqual(hdrs["x-should-retry"], "false")
        self.assertEqual(len(self.gw.calls), 1)
        self.gw.release.set()
        t.join(10)
        self.assertEqual(first["r"][0], 200)
        self.assertFalse(self.fw.in_flight())
        self.gw.mode = "ok"
        self.assertEqual(self.call()[0], 200)
        self.assertEqual(sorted(r["outcome"] for r in self.wait_records(3)), ["codex_busy", "ok", "ok"])

    def test_a_request_sent_as_soon_as_the_previous_response_ends_is_admitted_while_metering_lags(self):
        # Codex sends its next tool-loop request the moment it has read the previous response. The
        # slot must be free by then, even when metering stalls (a full log pipe).
        def slow_meter(rec):
            self._meter(rec)
            time.sleep(0.5)
        self.fw.meter = slow_meter
        statuses = []
        for mode in ("ok", "ok", "refuse:401:unauthorized", "ok", "redirect", "ok"):
            self.gw.mode = mode
            statuses.append(self.call()[0])
        self.assertEqual(statuses, [200, 200, 400, 200, 502, 200])
        self.assertNotIn("codex_busy", [r["outcome"] for r in self.wait_records(6)])

    def test_the_slot_is_released_after_an_upstream_failure_and_a_mapped_refusal(self):
        self.gw.mode = "refuse:401:unauthorized"
        self.assertEqual(self.call()[0], 400)
        self.gw.mode = "redirect"
        self.assertEqual(self.call()[0], 502)
        self.assertFalse(self.fw.in_flight())
        self.gw.mode = "ok"
        self.assertEqual(self.call()[0], 200)


class ConcurrencyTwoSlots(Base):
    max_in_flight = 2

    def test_the_same_request_never_runs_twice_at_once_but_another_may(self):
        sent = body()
        self.gw.mode = "hold"
        first = {}
        t = threading.Thread(target=lambda: first.update(r=self.call(data=sent)))
        t.start()
        self.assertTrue(self.gw.entered.wait(5))
        for _ in range(2):                                  # identical bytes, same turn: same key
            got, _, out = self.call(data=sent)              # (a refusal never frees the first request's slot)
            self.assertEqual((got, out.decode()), (400, cf.INLINE_REFUSALS["codex_busy"]))
            self.assertTrue(self.fw.in_flight())
        self.gw.mode = "ok"
        other = body(ASTRA)
        self.assertEqual(self.call(data=other)[0], 200)     # a different request takes the second slot
        self.gw.release.set()
        t.join(10)
        self.assertEqual(first["r"][0], 200)
        self.assertEqual([c["body"] for c in self.gw.calls], [sent, other])


if __name__ == "__main__":
    unittest.main()
