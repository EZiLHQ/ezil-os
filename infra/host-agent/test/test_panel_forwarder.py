#!/usr/bin/env python3
"""Offline unit tests for the host-only panel forwarder (panel_forwarder.py). The mock Gateway
is a ThreadingHTTPServer on 127.0.0.1; the forwarder listens on a unix socket (one test on a
127.0.0.1 TCP socket). No network, no real keys:
  * happy path: the upstream gets the injected grant, never the client's bearer, a filtered
    anthropic-beta and exactly the fresh header set; the body is forwarded byte for byte;
  * other paths, methods and count_tokens are 404; an unlisted model is 403; max_tokens over
    the cap, a bad anthropic-version or JSON is 400; no grant or one expiring within 5 s is
    503; a body over 4 MiB is 413; a second concurrent request is 429. None calls upstream;
  * an upstream 3xx is 502 and never followed;
  * the body is streamed: chunk 1 reaches the client before the mock sends chunk 2;
  * one metering record per request (refusals included), with call class and upstream id;
  * the sentinel grant never reaches a client response, a metering record or stderr.
Run: python3 -m unittest discover -s infra/host-agent/test -p test_panel_forwarder.py -v"""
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
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import panel_forwarder as pf  # noqa: E402
from ezil_host.http import _UnixHTTP  # noqa: E402

SENTINEL = "ezg_SENTINEL_DO_NOT_LEAK_6c1e0b5a9f"
NOW = 1_800_000_000_000
FG, SMALL = "claude-opus-5-5", "claude-haiku-4-5"
SESSION = {"computerId": "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d", "generation": 3,
           "operationId": "11111111-2222-4333-8444-555555555555",
           "bootId": "boot-1", "models": {"foreground": FG, "small": SMALL}, "maxTokens": 128000}
CLI_BETA = "claude-code-20250219,interleaved-thinking-2025-05-14,effort-2025-11-24"


def cli_headers(**extra):
    h = {"content-type": "application/json", "anthropic-version": "2023-06-01",
         "anthropic-beta": CLI_BETA + ",context-1m-2025-08-07,made-up-beta",
         "authorization": "Bearer placeholder-cli-token", "x-api-key": "sk-ant-client-key",
         "cookie": "session=abc", "x-ezil-computer": "spoofed", "x-stainless-lang": "js",
         "user-agent": "claude-cli/2.1.334"}
    h.update(extra)
    return h


def body(model=FG, max_tokens=128000, **extra):
    doc = {"model": model, "max_tokens": max_tokens, "stream": True,
           "thinking": {"type": "adaptive"}, "messages": [{"role": "user", "content": "hi"}]}
    doc.update(extra)
    # Odd spacing on purpose: the forwarder must send these exact bytes, never re-serialise.
    return json.dumps(doc, separators=(" ,", ":  ")).encode()


class Gateway:
    """Mock Gateway. Records what it receives server-side; never echoes request headers
    except in mode "echo", which exists to prove the forwarder's echo guard."""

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
                    self.send_header("request-id", "req_redirect")
                    self.send_header("content-length", "0")
                    self.end_headers()
                    return
                if gw.mode == "hold":
                    gw.release.wait(10)
                model = json.loads(data).get("model", "x")
                if gw.mode == "stream":
                    self._start(model)
                    self._chunk(b"event: message_start\ndata: {\"chunk-1\":1}\n\n")
                    time.sleep(1.0)
                    gw.chunk2.set()
                    self._chunk(b"event: message_stop\ndata: {\"chunk-2\":1}\n\n")
                    self._chunk(b"")
                    return
                if gw.mode == "echo":
                    auth = self.headers.get("authorization", "").encode()
                    return self._send(200, [b"data: {\"a\":\"" + auth[:10], auth[10:] + b"\"}\n\n"], model)
                if gw.mode == "error":
                    return self._send(400, [b'{"type":"error","error":{"type":"invalid_request_error"}}'],
                                      model, ctype="application/json")
                if gw.mode.startswith("refuse:"):
                    # The OS proxy's own refusal (ai-proxy.ts proxyError): "refuse:<status>:<code>".
                    _, status, code = gw.mode.split(":")
                    return self._send(int(status), [json.dumps({"error": {"code": code, "message": "m",
                                                                          "source": "ezil-os-proxy"}}).encode()],
                                      model, ctype="application/json; charset=utf-8")
                if gw.mode == "proxy":
                    # The OS proxy's answer: its own x-ezil-request-id, no request-id.
                    self.send_response(200)
                    self.send_header("content-type", "text/event-stream")
                    self.send_header("x-ezil-request-id", f"os_{model}")
                    self.send_header("transfer-encoding", "chunked")
                    self.end_headers()
                    self._chunk(b"event: message_stop\ndata: {}\n\n")
                    self._chunk(b"")
                    return
                self._send(200, [b"event: message_start\ndata: {}\n\n", b"event: message_stop\ndata: {}\n\n"], model)

            def _start(self, model, status=200, ctype="text/event-stream"):
                self.send_response(status)
                self.send_header("content-type", ctype)
                self.send_header("request-id", f"req_{model}")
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
    def setUp(self):
        self.stderr = io.StringIO()
        p = mock.patch.object(sys, "stderr", self.stderr)
        p.start()
        self.addCleanup(p.stop)
        self.gw = Gateway()
        self.addCleanup(self.gw.close)
        self.records, self.cond = [], threading.Condition()
        self.grant = (SENTINEL, NOW + 600_000)
        self.tmp = tempfile.mkdtemp(prefix="pf-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.sock_path = os.path.join(self.tmp, "fwd.sock")
        self.authorized = True
        self.fw = pf.Forwarder(f"http://127.0.0.1:{self.gw.port}", lambda: self.grant, SESSION,
                               self._meter, authorized=lambda: self.authorized, clock=lambda: NOW,
                               connect_timeout=2, read_timeout=5)
        self.start(pf.listen_unix(self.sock_path))

    def start(self, sock):
        t = threading.Thread(target=self.fw.serve_forever, args=(sock,), daemon=True)
        t.start()
        while self.fw.server is None:
            time.sleep(0.01)
        self.addCleanup(self.fw.shutdown)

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

    def conn(self):
        return _UnixHTTP(self.sock_path, 10)

    def call(self, method="POST", path="/v1/messages?beta=true", data=None, headers=None):
        c = self.conn()
        try:
            c.request(method, path, body=body() if data is None and method == "POST" else data,
                      headers=cli_headers() if headers is None else headers)
            r = c.getresponse()
            out = r.read()
            hdrs = r.getheaders()
        finally:
            c.close()
        for k, v in hdrs:
            self.assertNotIn("SENTINEL", k + v)
        self.assertNotIn(b"SENTINEL", out)
        return r.status, dict((k.lower(), v) for k, v in hdrs), out

    def upstream_messages(self):
        return [c for c in self.gw.calls if c["path"] != "/elsewhere"]


class HappyPath(Base):
    def test_injects_grant_filters_betas_fresh_headers_and_raw_body(self):
        sent = body()
        status, hdrs, out = self.call(data=sent)
        self.assertEqual(status, 200)
        self.assertIn(b"message_stop", out)
        [call] = self.gw.calls
        self.assertEqual(call["path"], "/v1/messages?beta=true")
        self.assertEqual(call["body"], sent)
        up = {k.lower(): v for k, v in call["headers"]}
        self.assertEqual(set(up), {"host", "accept-encoding", "content-length", "content-type",
                                   "anthropic-version", "anthropic-beta", "authorization",
                                   "x-ezil-panel-request"})
        self.assertEqual(sum(1 for k, _ in call["headers"] if k.lower() == "authorization"), 1)
        self.assertEqual(up["authorization"], f"Bearer {SENTINEL}")
        self.assertNotIn("placeholder-cli-token", json.dumps(call["headers"]))
        self.assertEqual(up["anthropic-beta"], CLI_BETA)
        self.assertEqual(up["anthropic-version"], "2023-06-01")
        self.assertEqual(up["content-type"], "application/json")
        # Only content-type / request-id (plus our own id and framing) come back.
        self.assertEqual(hdrs["content-type"], "text/event-stream")
        self.assertEqual(hdrs["request-id"], f"req_{FG}")
        self.assertNotIn("set-cookie", hdrs)
        self.assertNotIn("x-internal-route", hdrs)
        self.assertEqual(hdrs["x-ezil-panel-request"], up["x-ezil-panel-request"])

    def test_only_unlisted_betas_drops_the_header(self):
        self.call(headers=cli_headers(**{"anthropic-beta": "made-up-beta, other"}))
        up = {k.lower() for k, _ in self.gw.calls[0]["headers"]}
        self.assertNotIn("anthropic-beta", up)

    def test_upstream_error_status_is_relayed(self):
        self.gw.mode = "error"
        status, hdrs, out = self.call()
        self.assertEqual(status, 400)
        self.assertIn(b"invalid_request_error", out)
        self.assertEqual(self.wait_records(1)[0]["outcome"], "ok")

    def test_tcp_listener_on_loopback(self):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        s.bind(("127.0.0.1", 0))
        s.listen(4)
        fw = pf.Forwarder(f"http://127.0.0.1:{self.gw.port}", lambda: self.grant, SESSION,
                          self._meter, authorized=lambda: True, clock=lambda: NOW)
        threading.Thread(target=fw.serve_forever, args=(s,), daemon=True).start()
        while fw.server is None:
            time.sleep(0.01)
        self.addCleanup(fw.shutdown)
        c = http.client.HTTPConnection("127.0.0.1", s.getsockname()[1], timeout=10)
        c.request("POST", "/v1/messages", body=body(SMALL, 512), headers=cli_headers())
        r = c.getresponse()
        self.assertEqual((r.status, r.getheader("request-id")), (200, f"req_{SMALL}"))
        r.read()
        c.close()
        self.assertEqual(self.gw.calls[0]["path"], "/v1/messages")

    def test_refuses_wildcard_listener_and_non_origin_upstream(self):
        class Wildcard:  # a stand-in: the test never binds a non-loopback address
            family = socket.AF_INET

            def getsockname(self):
                return ("0.0.0.0", 9)

        s = Wildcard()
        yes = lambda: True  # noqa: E731
        fw = pf.Forwarder(f"http://127.0.0.1:{self.gw.port}", lambda: self.grant, SESSION, self._meter, authorized=yes)
        with self.assertRaises(ValueError):
            fw.serve_forever(s)
        for bad in ("http://example.com", "https://gw.example/v1", "https://u:p@gw.example",
                    "https://gw.example?x=1", "ftp://127.0.0.1"):
            with self.assertRaises(ValueError, msg=bad):
                pf.Forwarder(bad, lambda: self.grant, SESSION, self._meter, authorized=yes)
        no_op = {k: v for k, v in SESSION.items() if k != "operationId"}
        with self.assertRaises(ValueError):
            pf.Forwarder("https://gateway.example", lambda: self.grant, no_op, self._meter, authorized=yes)
        with self.assertRaises(TypeError):
            pf.Forwarder("https://gateway.example", lambda: self.grant, SESSION, self._meter)
        pf.Forwarder("https://gateway.example", lambda: self.grant, SESSION, self._meter, authorized=yes)
        self.assertEqual(os.stat(self.sock_path).st_mode & 0o777, 0o600)


class Refusals(Base):
    def refused(self, status, code, **kw):
        got, _, out = self.call(**kw)
        self.assertEqual(got, status)
        self.assertEqual(json.loads(out), {"type": "error", "error": {"type": code}})
        self.assertEqual(self.upstream_messages(), [])
        return out

    def test_404_other_paths_methods_and_count_tokens(self):
        self.refused(404, "not_found", path="/v1/messages/count_tokens?beta=true")
        self.refused(404, "not_found", path="/v1/messages?beta=false")
        self.refused(404, "not_found", path="/v1/models")
        self.refused(404, "not_found", path="/v1/messages", method="GET", data=None, headers={})
        self.refused(404, "not_found", method="PUT")
        self.refused(404, "not_found", method="BREW")
        recs = self.wait_records(6)
        self.assertTrue(all(r["outcome"] == "not_found" and r["status"] == 404
                            and r["upstreamRequestId"] is None for r in recs))
        self.assertEqual(self.gw.calls, [])

    def inline(self, code, **kw):
        """A refusal the panel shows in the conversation: 400 invalid_request_error, never retried."""
        got, headers, out = self.call(**kw)
        self.assertEqual(got, 400)
        self.assertEqual(headers.get("x-should-retry"), "false")
        self.assertEqual(json.loads(out), {"type": "error", "error": {"type": "invalid_request_error",
                                                                     "message": pf.INLINE_REFUSALS[code]}})
        self.assertTrue(pf.INLINE_REFUSALS[code].startswith("EZiL: "))
        self.assertEqual(self.upstream_messages(), [])

    def test_unlisted_model_is_inline_400_never_401_or_403(self):
        self.inline("model_not_allowed", data=body("claude-opus-4-1"))
        self.inline("model_not_allowed", data=body(["claude-opus-5-5"]))
        self.inline("model_not_allowed", data=body("claude-opus-5-5 "))
        recs = self.wait_records(3)
        self.assertEqual([(r["status"], r["outcome"]) for r in recs], [(400, "model_not_allowed")] * 3)

    def test_400_max_tokens_over_cap(self):
        self.refused(400, "max_tokens_over_cap", data=body(max_tokens=128001))
        self.refused(400, "max_tokens_over_cap", data=body(SMALL, max_tokens=10**9))
        self.refused(400, "max_tokens_over_cap", data=body(max_tokens=True))
        self.refused(400, "max_tokens_over_cap", data=body(max_tokens="5"))
        rec = self.wait_records(1)[0]
        self.assertEqual((rec["callClass"], rec["outcome"]), ("foreground", "max_tokens_over_cap"))

    def test_400_bad_json_and_version(self):
        self.refused(400, "invalid_json", data=b"{not json")
        self.refused(400, "invalid_json", data=b"[1]")
        self.refused(400, "unsupported_anthropic_version",
                     headers=cli_headers(**{"anthropic-version": "2024-01-01"}))
        h = cli_headers()
        del h["anthropic-version"]
        self.refused(400, "unsupported_anthropic_version", headers=h)

    def test_503_no_grant_or_expiring_grant(self):
        self.grant = None
        self.refused(503, "panel_grant_unavailable")
        self.grant = (SENTINEL, NOW + 5000)
        self.refused(503, "panel_grant_unavailable")
        self.grant = (SENTINEL, NOW - 1)
        self.refused(503, "panel_grant_unavailable")
        self.grant = ("not-a-grant", NOW + 600_000)
        self.refused(503, "panel_grant_unavailable")
        self.grant = (SENTINEL, NOW + 5001)
        self.assertEqual(self.call()[0], 200)

    def test_grant_provider_exception_is_503(self):
        def boom():
            raise RuntimeError(SENTINEL)
        self.fw.grant_provider = boom
        self.refused(503, "panel_grant_unavailable")

    def test_413_body_cap_without_reading(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(5)
        s.connect(self.sock_path)
        s.sendall(b"POST /v1/messages?beta=true HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n"
                  b"anthropic-version: 2023-06-01\r\ncontent-length: %d\r\n\r\n" % (pf.MAX_BODY + 1))
        out = b""
        while chunk := s.recv(4096):
            out += chunk
        s.close()
        self.assertTrue(out.startswith(b"HTTP/1.1 413 "), out[:40])
        self.assertTrue(out.endswith(b'{"type": "error", "error": {"type": "body_too_large"}}'))
        self.assertEqual(self.gw.calls, [])
        self.assertEqual(self.wait_records(1)[0]["outcome"], "body_too_large")

    def test_4mib_body_is_accepted(self):
        pad = "x" * (pf.MAX_BODY - len(body()) - 20)
        data = body(pad=pad)
        self.assertLessEqual(len(data), pf.MAX_BODY)
        self.assertEqual(self.call(data=data)[0], 200)
        self.assertEqual(self.gw.calls[0]["body"], data)

    def test_request_transfer_encoding_refused(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(5)
        s.connect(self.sock_path)
        s.sendall(b"POST /v1/messages HTTP/1.1\r\nhost: x\r\nanthropic-version: 2023-06-01\r\n"
                  b"transfer-encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n")
        out = s.recv(4096)
        s.close()
        self.assertTrue(out.startswith(b"HTTP/1.1 400 "), out[:40])
        self.assertEqual(self.gw.calls, [])

    def test_redirect_is_not_followed(self):
        self.gw.mode = "redirect"
        got, hdrs, out = self.call()
        self.assertEqual(got, 502)
        self.assertEqual(json.loads(out)["error"]["type"], "upstream_redirect")
        self.assertNotIn("location", hdrs)
        self.assertEqual([c["path"] for c in self.gw.calls], ["/v1/messages?beta=true"])
        rec = self.wait_records(1)[0]
        self.assertEqual((rec["outcome"], rec["upstreamRequestId"]), ("upstream_redirect", "req_redirect"))

    def test_upstream_down_is_502(self):
        self.gw.close()
        got, _, out = self.call()
        self.assertEqual((got, json.loads(out)["error"]["type"]), (502, "upstream_unavailable"))


class Streaming(Base):
    def test_chunk_one_reaches_client_before_chunk_two_is_sent(self):
        self.gw.mode = "stream"
        c = self.conn()
        c.request("POST", "/v1/messages?beta=true", body=body(), headers=cli_headers())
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
    def test_foreground_then_small_two_records(self):
        fg_body, small_body = body(), body(SMALL, 512)
        s1, _, o1 = self.call(data=fg_body)
        s2, _, o2 = self.call(data=small_body)
        self.assertEqual((s1, s2), (200, 200))
        a, b = self.wait_records(2)
        self.assertNotEqual(a["requestId"], b["requestId"])
        for rec, model, cls, req, sent, got in ((a, FG, "foreground", fg_body, fg_body, o1),
                                                (b, SMALL, "small", small_body, small_body, o2)):
            self.assertEqual(set(rec), {"requestId", "operationId", "computerId", "generation", "bootId", "model",
                                        "callClass", "status", "requestBytes", "responseBytes",
                                        "upstreamRequestId", "startedAt", "endedAt", "outcome"})
            self.assertEqual(rec["operationId"], SESSION["operationId"])
            self.assertEqual((rec["model"], rec["callClass"], rec["upstreamRequestId"]),
                             (model, cls, f"req_{model}"))
            self.assertEqual((rec["status"], rec["outcome"]), (200, "ok"))
            self.assertEqual((rec["requestBytes"], rec["responseBytes"]), (len(sent), len(got)))
            self.assertEqual((rec["computerId"], rec["generation"], rec["bootId"]),
                             (SESSION["computerId"], 3, "boot-1"))
            self.assertEqual((rec["startedAt"], rec["endedAt"]), (NOW, NOW))
        sent_ids = [dict((k.lower(), v) for k, v in c["headers"])["x-ezil-panel-request"] for c in self.gw.calls]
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
        self.call(path="/v1/messages/count_tokens")
        self.gw.mode = "error"
        self.call()
        self.gw.mode = "redirect"
        self.call()
        recs = self.wait_records(6)
        self.assertNotIn(SENTINEL, json.dumps(recs))
        self.assertNotIn("SENTINEL", self.stderr.getvalue())
        self.assertIn("panel-forwarder:", self.stderr.getvalue())

    def test_upstream_echo_of_grant_is_cut(self):
        self.gw.mode = "echo"
        c = self.conn()
        c.request("POST", "/v1/messages", body=body(), headers=cli_headers())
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
        # Never 401/403: the official panel would offer Anthropic sign-in for an ended EZiL session.
        self.authorized = False
        got, headers, out = self.call()
        self.assertEqual((got, headers.get("x-should-retry")), (400, "false"))
        self.assertEqual(json.loads(out)["error"], {"type": "invalid_request_error",
                                                    "message": pf.INLINE_REFUSALS["panel_not_authorized"]})
        self.assertIn("Open Claude Code with EZiL", json.loads(out)["error"]["message"])

        def boom():
            raise RuntimeError("intent store unreadable")
        self.fw.authorized = boom
        self.assertEqual(self.call()[0], 400)
        self.fw.authorized = lambda: "yes"     # only exactly True authorizes
        self.assertEqual(self.call()[0], 400)
        self.assertEqual(self.upstream_messages(), [])
        recs = self.wait_records(3)
        self.assertEqual([(r["status"], r["outcome"]) for r in recs], [(400, "panel_not_authorized")] * 3)
        self.assertTrue(all(r["operationId"] == SESSION["operationId"] for r in recs))

    def test_rebind_moves_later_requests_to_the_renewed_operation(self):
        renewed = "66666666-7777-4888-9999-aaaaaaaaaaaa"
        # In place by design (the authorization closure shares the dict): restore the module's.
        self.addCleanup(SESSION.__setitem__, "operationId", SESSION["operationId"])
        self.assertFalse(self.fw.in_flight())
        self.fw.rebind(renewed)
        self.assertIs(self.fw.session, SESSION)
        self.assertEqual(self.call()[0], 200)
        self.assertEqual(self.wait_records(1)[0]["operationId"], renewed)
        for bad in ("", None, 7):
            with self.assertRaises(ValueError):
                self.fw.rebind(bad)


class Concurrency(Base):
    def test_small_title_call_may_overlap_a_foreground_turn(self):
        self.gw.mode = "hold"
        first = {}
        t = threading.Thread(target=lambda: first.update(r=self.call()))
        t.start()
        self.assertTrue(self.gw.entered.wait(5))
        self.gw.mode = "ok"
        self.assertEqual(self.call(data=body(SMALL, 64))[0], 200)
        self.gw.release.set()
        t.join(10)
        self.assertEqual(first["r"][0], 200)

    def test_second_request_of_the_same_class_while_one_in_flight_is_429(self):
        self.gw.mode = "hold"
        first = {}
        t = threading.Thread(target=lambda: first.update(r=self.call()))
        t.start()
        self.assertTrue(self.gw.entered.wait(5))
        got, hdrs, out = self.call(data=body(FG, 64))
        self.assertEqual((got, json.loads(out)["error"]["type"]), (429, "panel_busy"))
        self.assertEqual(hdrs["retry-after"], "1")
        self.assertEqual(len(self.gw.calls), 1)
        self.gw.release.set()
        t.join(10)
        self.assertEqual(first["r"][0], 200)
        self.gw.mode = "ok"
        self.assertEqual(self.call()[0], 200)
        outcomes = sorted(r["outcome"] for r in self.wait_records(3))
        self.assertEqual(outcomes, ["ok", "ok", "panel_busy"])


PROXY_TOKEN = "5e17" * 16   # 64 hex: the per-boot OS AI proxy token's form


class OsProxy(Base):
    """upstream_kind os_proxy: the Worker's /ai/v1 proxy with the per-boot proxy token."""

    def setUp(self):
        super().setUp()
        self.gw.mode = "proxy"
        self.proxy_grant = (PROXY_TOKEN, NOW + 600_000)
        self.fw = pf.Forwarder(f"http://127.0.0.1:{self.gw.port}", lambda: self.proxy_grant, SESSION,
                               self._meter, authorized=lambda: self.authorized, clock=lambda: NOW,
                               connect_timeout=2, read_timeout=5, upstream_kind=pf.OS_PROXY)
        self.sock_path = os.path.join(self.tmp, "proxy.sock")
        self.start(pf.listen_unix(self.sock_path))

    def tearDown(self):
        super().tearDown()
        with self.cond:
            self.assertNotIn(PROXY_TOKEN, json.dumps(self.records))
        self.assertNotIn(PROXY_TOKEN, self.stderr.getvalue())

    def test_posts_to_ai_v1_messages_without_query_with_the_proxy_token_only(self):
        sent = body()
        status, hdrs, out = self.call(data=sent)
        self.assertEqual(status, 200)
        self.assertNotIn(PROXY_TOKEN.encode(), out)
        [call] = self.gw.calls
        self.assertEqual(call["path"], "/ai/v1/messages")
        self.assertEqual(call["body"], sent)
        up = {k.lower(): v for k, v in call["headers"]}
        self.assertEqual(up["authorization"], f"Bearer {PROXY_TOKEN}")
        self.assertEqual(sum(1 for k, _ in call["headers"] if k.lower() == "authorization"), 1)
        for client_only in ("placeholder-cli-token", "sk-ant-client-key", "spoofed", "session=abc"):
            self.assertNotIn(client_only, json.dumps(call["headers"]))
        [rec] = self.wait_records(1)
        self.assertEqual((rec["outcome"], rec["upstreamRequestId"], rec["callClass"]), ("ok", f"os_{FG}", "foreground"))

    def test_the_path_ignores_the_clients_query(self):
        self.call(path="/v1/messages")
        self.assertEqual(self.gw.calls[0]["path"], "/ai/v1/messages")

    def test_only_a_64_hex_proxy_token_is_used(self):
        for bad in (SENTINEL, PROXY_TOKEN.upper(), PROXY_TOKEN[:-1], PROXY_TOKEN + "0", "Bearer " + PROXY_TOKEN, None, 7):
            self.proxy_grant = (bad, NOW + 600_000)
            got, _, out = self.call()
            self.assertEqual((got, json.loads(out)["error"]["type"]), (503, "panel_grant_unavailable"), bad)
        self.assertEqual(self.gw.calls, [])

    def test_an_expired_relay_config_is_no_token(self):
        self.proxy_grant = (PROXY_TOKEN, NOW + pf.GRANT_MIN_REMAINING_MS)
        got, _, _ = self.call()
        self.assertEqual(got, 503)
        self.assertEqual(self.gw.calls, [])

    def test_the_echo_guard_covers_the_proxy_token(self):
        self.gw.mode = "echo"
        c = self.conn()
        c.request("POST", "/v1/messages", body=body(), headers=cli_headers())
        r = c.getresponse()
        out = b""
        try:
            while part := r.read1(65536):
                out += part
        except http.client.IncompleteRead as e:
            out += e.partial
        c.close()
        self.assertNotIn(PROXY_TOKEN.encode(), out)
        self.assertEqual(self.wait_records(1)[0]["outcome"], "grant_echo_refused")

    def test_the_proxys_session_and_plan_refusals_become_a_fixed_non_retryable_non_auth_error(self):
        # Never 401/403: the CLI would report authentication_failed and the panel would offer Anthropic sign-in.
        for status, code in ((401, "os_session_missing"), (401, "os_proxy_unauthorized"), (403, "os_model_not_included")):
            self.gw.mode = f"refuse:{status}:{code}"
            got, hdrs, out = self.call()
            self.assertEqual(got, 400, code)
            self.assertEqual(hdrs["x-should-retry"], "false")
            doc = json.loads(out)
            self.assertEqual(doc, {"type": "error", "error": {"type": "invalid_request_error", "message": pf.OS_PROXY_REFUSALS[code]}})
            self.assertTrue(doc["error"]["message"].startswith("EZiL: "))
        recs = self.wait_records(3)
        self.assertEqual([(r["status"], r["outcome"]) for r in recs],
                         [(400, "os_session_missing"), (400, "os_proxy_unauthorized"), (400, "os_model_not_included")])

    def test_other_proxy_refusals_keep_their_status_and_no_upstream_bytes(self):
        for mode in ("refuse:401:something_new", "refuse:403:x"):
            self.gw.mode = mode
            got, hdrs, out = self.call()
            self.assertEqual((got, json.loads(out)), (int(mode.split(":")[1]), {"type": "error", "error": {"type": "upstream_refused"}}))
            self.assertNotIn("x-should-retry", hdrs)
        self.gw.mode = "error"
        got, _, out = self.call()
        self.assertEqual(got, 400)
        self.assertIn(b"invalid_request_error", out)

    def test_the_gateway_kind_relays_a_401_unchanged(self):
        gw_kind = pf.Forwarder(f"http://127.0.0.1:{self.gw.port}", lambda: self.grant, SESSION,
                               self._meter, authorized=lambda: True, clock=lambda: NOW)
        path = os.path.join(self.tmp, "gw.sock")
        t = threading.Thread(target=gw_kind.serve_forever, args=(pf.listen_unix(path),), daemon=True)
        t.start()
        while gw_kind.server is None:
            time.sleep(0.01)
        self.addCleanup(gw_kind.shutdown)
        self.gw.mode = "refuse:401:os_session_missing"
        c = _UnixHTTP(path, 10)
        c.request("POST", "/v1/messages", body=body(), headers=cli_headers())
        r = c.getresponse()
        self.assertEqual(r.status, 401)
        self.assertIn(b"os_session_missing", r.read())
        c.close()

    def test_the_gateway_kind_never_sends_a_proxy_token_and_unknown_kinds_are_refused(self):
        gw_kind = pf.Forwarder(f"http://127.0.0.1:{self.gw.port}", lambda: self.proxy_grant, SESSION,
                               self._meter, authorized=lambda: True, clock=lambda: NOW)
        self.assertIsNone(gw_kind.grant())
        self.assertEqual(self.fw.grant(), PROXY_TOKEN)
        with self.assertRaises(ValueError):
            pf.Forwarder("https://gateway.example", lambda: self.grant, SESSION, self._meter, authorized=lambda: True,
                         upstream_kind="worker")


class Parity(unittest.TestCase):
    def test_betas_match_worker_ai_proxy(self):
        path = os.path.join(HERE, "..", "..", "..", "worker", "src", "ai-proxy.ts")
        with open(path, encoding="utf-8") as f:
            src = f.read()
        m = re.search(r"AI_FORWARDED_ANTHROPIC_BETAS\b[^=]*=\s*new Set\(\[(.*?)\]\)", src, re.S)
        self.assertIsNotNone(m, "AI_FORWARDED_ANTHROPIC_BETAS not found in ai-proxy.ts")
        tokens = re.findall(r"'([^']+)'", m.group(1))
        self.assertEqual(len(tokens), len(set(tokens)))
        self.assertEqual(set(tokens), set(pf.ALLOWED_BETAS))
        self.assertEqual(pf.filter_betas(" effort-2025-11-24 ,x,effort-2025-11-24,claude-code-20250219"),
                         "effort-2025-11-24,claude-code-20250219")
        self.assertIsNone(pf.filter_betas("x,y"))


if __name__ == "__main__":
    unittest.main()
