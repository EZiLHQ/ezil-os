"""Owner-scoped Gateway grants for the managed Codex panel: the forwarder's grant_provider (stdlib only).

The Gateway issues the delegated `ezg_` grant the Codex forwarder sends (codex_forwarder.GRANT_RE) by exchange:
POST <origin>/v1/token/exchange, `Authorization: Bearer <ezs_ service credential>`, body {policyId, subjectToken},
answered 201 {token_type, access_token, grant_id, expires_at} (EZiL AI Gateway src/admin/consumers.ts
exchangeDelegation). The policy names the service, the user-funded project, the allowed models and their route pins
(os-staging: gpt-6.1-sol pinned to the Bedrock Responses route); the subject token is the owner's own access token
from the Gateway's identity issuer. delegation_issue caps every grant at 5 minutes and at the subject token's own
expiry, so ExchangeSource re-exchanges whenever less than REFRESH_MS is left.

ExchangeSource is the grant_provider: () -> (ezg_ token, expires_at_ms) or None. It
  * keeps the current grant in memory only, and exchanges again when it has less than REFRESH_MS left, one exchange
    at a time (concurrent callers get the current grant while it is still usable, else wait for the exchange);
  * reads the credential, policy id and subject token through callables at every exchange (a renewed subject token
    is picked up without a restart) and never stores, logs or meters them, nor the grant;
  * after a refused or failed exchange answers the current grant while it lasts, else None (the forwarder's 503
    codex_grant_unavailable, no upstream call), and waits RETRY_MS before trying again;
  * accepts only an https origin (plain http only for 127.0.0.1, as codex_forwarder) and never follows a redirect.

Inputs, staging fixture only (fixture_inputs): three files in one root-owned 0700 directory, each a root-owned 0600
regular file read without following links: `credential` (the os-codex-qa ezs_ credential), `policy` (its policy
UUID) and `subject-token` (the disposable fixture user's os-staging access token, renewed by the operator). Gateway
SQL 91_os_codex_fixture_staging.sql creates that service and policy for exactly one subject. Never a real owner's
token or a production identity.

AppRenewalSource is the production grant_provider (docs/MANAGED-CODEX-PANEL-CONTRACT.md §4): the host holds no
Gateway credential. It POSTs the stored ci1 delivery body, verbatim, to <app origin>/api/compute/aws/codex-grant,
signed with this epoch's control key as the storage sampler signs (storage.sign, info "ezil-codex-grant-v1",
X-Ezil-Computer-Id / Generation / Lease-Epoch / Timestamp / Signature), and the app mints the owner's grant
server-side. It keeps the `ezg_` grant in memory only, per stored body (a renewed intent never reuses another
operation's grant), renews with less than REFRESH_MS left, caps the expiry at min(answer, now + 5 min, the
intent's notAfter), retries a transport error, 429 or 500/503/504 within a few seconds, then answers None
(the forwarder's 503) and waits RETRY_MS. Any other refusal is final for that attempt. It logs only the status
and an allow-listed code: never the body, the MAC, the signature, the key or the grant.
"""
import hashlib
import json
import os
import re
import stat
import sys
import threading
import time
import urllib.parse
from datetime import datetime
from http.client import HTTPException

from . import codex_forwarder, storage
from .http import request

EXCHANGE_PATH = "/v1/token/exchange"
# Re-exchange with this much left: the forwarder refuses a grant within 5 s of expiry, and an exchange needs a moment.
REFRESH_MS = 60_000
# delegation_issue never issues a grant for longer than this; a longer answer is cut to it.
MAX_GRANT_MS = 300_000
RETRY_MS = 5_000
CREDENTIAL_RE = re.compile(r"ezs_[A-Za-z0-9_-]{43}")
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
SUBJECT_TOKEN_MAX = 12_000
RESPONSE_LIMIT = 16_384
FIXTURE_FILES = ("credential", "policy", "subject-token")


def _now_ms():
    return int(time.time() * 1000)


def _log(msg):
    print(f"codex-grant: {msg}", file=sys.stderr, flush=True)


def check_origin(origin):
    """The Gateway origin as a bare https origin (http only for 127.0.0.1); ValueError otherwise."""
    u = urllib.parse.urlsplit(origin)
    if u.scheme not in ("https", "http") or not u.hostname or u.username or u.password \
            or u.path not in ("", "/") or u.query or u.fragment:
        raise ValueError("codex_grant: origin must be a bare origin")
    if u.scheme == "http" and u.hostname != "127.0.0.1":
        raise ValueError("codex_grant: plain http only for 127.0.0.1")
    return f"{u.scheme}://{u.netloc}"


def _expires_ms(value):
    if not isinstance(value, str):
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return int(dt.timestamp() * 1000) if dt.tzinfo is not None else None


class ExchangeSource:
    def __init__(self, origin, credential, policy_id, subject_token, *, clock=_now_ms, timeout=10.0,
                 http_request=request, log=_log):
        """credential, policy_id and subject_token are callables returning the current value (or None)."""
        self.origin = check_origin(origin)
        self.credential, self.policy_id, self.subject_token = credential, policy_id, subject_token
        self.clock, self.timeout, self.http_request, self.log = clock, timeout, http_request, log
        self._grant = None              # (token, expires_at_ms)
        self._retry_at = 0
        self._lock = threading.Lock()

    def _usable(self, now):
        g = self._grant
        return g if g is not None and g[1] - now > codex_forwarder.GRANT_MIN_REMAINING_MS else None

    def __call__(self):
        now = self.clock()
        g = self._grant
        if g is not None and g[1] - now > REFRESH_MS:
            return g
        with self._lock:
            now = self.clock()
            g = self._grant
            if g is not None and g[1] - now > REFRESH_MS:
                return g
            if now >= self._retry_at:
                fresh = self._exchange(now)
                if fresh is not None:
                    self._grant = fresh
                    return fresh
                self._retry_at = now + RETRY_MS
            return self._usable(now)

    def _inputs(self):
        try:
            cred, policy, subject = self.credential(), self.policy_id(), self.subject_token()
        except Exception:
            return None
        if not (isinstance(cred, str) and CREDENTIAL_RE.fullmatch(cred) and isinstance(policy, str)
                and UUID_RE.fullmatch(policy) and isinstance(subject, str)
                and 0 < len(subject) <= SUBJECT_TOKEN_MAX and not re.search(r"\s", subject)):
            return None
        return cred, policy, subject

    def _exchange(self, now):
        """One exchange; (token, expires_at_ms) or None. Logs the outcome only, never a value."""
        inputs = self._inputs()
        if inputs is None:
            self.log("exchange skipped: inputs missing or malformed")
            return None
        cred, policy, subject = inputs
        body = json.dumps({"policyId": policy, "subjectToken": subject}).encode()
        try:
            status, raw = self.http_request("POST", self.origin + EXCHANGE_PATH, body=body, timeout=self.timeout,
                                            headers={"authorization": f"Bearer {cred}", "content-type": "application/json",
                                                     "accept": "application/json"}, response_limit=RESPONSE_LIMIT)
        except Exception as e:
            self.log(f"exchange failed: {type(e).__name__}")
            return None
        try:
            doc = json.loads(raw)
        except ValueError:
            doc = None
        if status != 201 or not isinstance(doc, dict):
            err = doc.get("error") if isinstance(doc, dict) else None
            code = err.get("code") if isinstance(err, dict) else None
            code = code if isinstance(code, str) and codex_forwarder.UPSTREAM_CODE_RE.fullmatch(code) else "-"
            self.log(f"exchange refused: status={status} code={code}")
            return None
        token, expires = doc.get("access_token"), _expires_ms(doc.get("expires_at"))
        if not (isinstance(token, str) and codex_forwarder.GRANT_RE.fullmatch(token)) or expires is None:
            self.log("exchange answer malformed")
            return None
        expires = min(expires, now + MAX_GRANT_MS)
        if expires - now <= codex_forwarder.GRANT_MIN_REMAINING_MS:
            self.log("exchange answer already expiring")
            return None
        self.log(f"grant renewed: {round((expires - now) / 1000)} s")
        return token, expires


def _read_private(dfd, name, limit):
    """The text of a root-owned 0600 regular file `name` in the open directory, not followed if a link; or None."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=dfd)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o600 \
                or st.st_size > limit:
            return None
        data = os.read(fd, limit + 1)
    finally:
        os.close(fd)
    try:
        text = data.decode("ascii").strip()
    except UnicodeDecodeError:
        return None
    return text or None


def fixture_inputs(directory):
    """(credential, policy_id, subject_token) callables reading the staging fixture files under `directory`, which
    must be owned by this (root) process and 0700, not a link. Each read reopens the file, so the operator renews
    subject-token in place (an atomic rename). A missing or unsafe file reads as None."""
    def reader(name, limit):
        def read():
            try:
                dfd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            except OSError:
                return None
            try:
                st = os.fstat(dfd)
                if st.st_uid != os.geteuid() or stat.S_IMODE(st.st_mode) != 0o700:
                    return None
                return _read_private(dfd, name, limit)
            finally:
                os.close(dfd)
        return read
    return reader("credential", 64), reader("policy", 64), reader("subject-token", SUBJECT_TOKEN_MAX)


# ------------------------------------------------------------------ host -> app renewal (contract §4)
APP_GRANT_PATH = "/api/compute/aws/codex-grant"
APP_MAC_INFO = "ezil-codex-grant-v1"
# The app's refusal codes (contract §4); anything else is logged as "-".
APP_CODES = frozenset(("codex_intent_invalid", "not_owner", "computer_changed", "codex_grant_disabled",
                       "owner_token_unavailable", "gateway_unavailable", "gateway_refused"))
# Retried within APP_RETRY_SECONDS (the call runs inside a forwarder request): transport errors and these statuses.
APP_RETRY_STATUSES = frozenset((429, 500, 503, 504))
APP_RETRY_SECONDS = 4.0
APP_TIMEOUT_SECONDS = 5.0
MAX_BODY = 4096


def grant_endpoint(cfg, lease):
    """<the app origin this host enrolled with>/api/compute/aws/codex-grant (storage.endpoint's discovery), or None."""
    return storage.endpoint(cfg, lease, APP_GRANT_PATH)


def _intent_not_after(body):
    try:
        doc = json.loads(body)
        value = doc["intent"]["notAfter"]
    except (ValueError, KeyError, TypeError):
        return None
    return value if type(value) is int else None


class AppRenewalSource:
    def __init__(self, url, key, identity, body_source, *, clock=_now_ms, wall=time.time, monotonic=time.monotonic,
                 sleep=time.sleep, http_request=request, log=_log, timeout=APP_TIMEOUT_SECONDS,
                 retry_seconds=APP_RETRY_SECONDS, ca_file=None, server_name=None):
        """url: the grant endpoint (grant_endpoint). key: this epoch's control key (bytes, or a callable returning
        it). identity: (computerId, generation, leaseEpoch) of this lease (storage.identity). body_source: () -> the
        stored ci1 delivery body (codex_intent.load_body) or None. clock is epoch ms (expiries), wall epoch seconds
        (X-Ezil-Timestamp)."""
        if not (isinstance(url, str) and urllib.parse.urlsplit(url).scheme in ("https", "http", "https+unix")):
            raise ValueError("codex_grant: bad grant endpoint")
        if urllib.parse.urlsplit(url).scheme == "http" and urllib.parse.urlsplit(url).hostname != "127.0.0.1":
            raise ValueError("codex_grant: plain http only for 127.0.0.1")
        if not (isinstance(identity, tuple) and len(identity) == 3):
            raise ValueError("codex_grant: bad identity")
        self.url, self.identity, self.body_source = url, identity, body_source
        self.key = key if callable(key) else (lambda: key)
        self.clock, self.wall, self.monotonic, self.sleep = clock, wall, monotonic, sleep
        self.http_request, self.log, self.timeout, self.retry_seconds = http_request, log, timeout, retry_seconds
        self.ca_file, self.server_name = ca_file, server_name
        self._grant = None              # (token, expires_at_ms, body digest)
        self._retry = (0, None)         # (not before ms, body digest) after a failed attempt
        self._lock = threading.Lock()

    def _body(self):
        try:
            body = self.body_source()
        except Exception:
            return None
        return bytes(body) if isinstance(body, (bytes, bytearray)) and 0 < len(body) <= MAX_BODY else None

    def _cached(self, digest, now, margin):
        """The grant for this body while more than `margin` ms are left; at least REFRESH_MS when margin is it
        (contract §4: re-request with LESS than 60 s left)."""
        g = self._grant
        if g is None or g[2] != digest:
            return None
        left = g[1] - now
        return (g[0], g[1]) if (left >= margin if margin == REFRESH_MS else left > margin) else None

    def __call__(self):
        body = self._body()
        if body is None:
            self._grant = None
            return None
        digest = hashlib.sha256(body).hexdigest()
        hit = self._cached(digest, self.clock(), REFRESH_MS)
        if hit is not None:
            return hit
        with self._lock:
            now = self.clock()
            hit = self._cached(digest, now, REFRESH_MS)
            if hit is not None:
                return hit
            not_before, failed = self._retry
            if now >= not_before or failed != digest:
                fresh = self._request(body, now)
                if fresh is not None:
                    self._grant, self._retry = (*fresh, digest), (0, None)
                    return fresh
                self._retry = (self.clock() + RETRY_MS, digest)
            return self._cached(digest, self.clock(), codex_forwarder.GRANT_MIN_REMAINING_MS)

    def _headers(self, body):
        computer_id, generation, lease_epoch = self.identity
        ts = int(self.wall())
        return {"Content-Type": "application/json", "Accept": "application/json", "Cache-Control": "no-store",
                "X-Ezil-Computer-Id": computer_id, "X-Ezil-Generation": str(generation),
                "X-Ezil-Lease-Epoch": str(lease_epoch), "X-Ezil-Timestamp": str(ts),
                "X-Ezil-Signature": storage.sign(self.key(), ts, computer_id, generation, lease_epoch, body,
                                                 info=APP_MAC_INFO)}

    def _request(self, body, now):
        """One renewal (retried within retry_seconds); (token, expires_at_ms) or None. Logs fixed codes only."""
        deadline = self.monotonic() + self.retry_seconds
        delay = 0.25
        while True:
            outcome = self._attempt(body)
            if outcome != "retry":
                return outcome
            if self.monotonic() + delay > deadline:
                self.log("app grant: retries exhausted")
                return None
            self.sleep(delay)
            delay = min(delay * 2, 2.0)

    def _attempt(self, body):
        try:
            status, raw = self.http_request("POST", self.url, body=body, headers=self._headers(body),
                                            timeout=self.timeout, ca_file=self.ca_file, server_name=self.server_name,
                                            response_limit=RESPONSE_LIMIT)
        except (OSError, HTTPException, ValueError) as e:
            self.log(f"app grant failed: {type(e).__name__}")
            return "retry"
        try:
            doc = json.loads(raw)
        except (ValueError, TypeError):
            doc = None
        if status != 200:
            code = doc.get("error") if isinstance(doc, dict) else None
            code = code if code in APP_CODES else "-"
            upstream = doc.get("code") if isinstance(doc, dict) and code == "gateway_refused" else None
            upstream = upstream if isinstance(upstream, str) and codex_forwarder.UPSTREAM_CODE_RE.fullmatch(upstream) else None
            self.log(f"app grant refused: status={status} code={code}" + (f" gateway={upstream}" if upstream else ""))
            return "retry" if status in APP_RETRY_STATUSES else None
        token = doc.get("grant") if isinstance(doc, dict) else None
        expires = doc.get("expiresAt") if isinstance(doc, dict) else None
        if not (isinstance(token, str) and codex_forwarder.GRANT_RE.fullmatch(token) and type(expires) is int):
            self.log("app grant answer malformed")
            return None
        now = self.clock()
        not_after = _intent_not_after(body)
        expires = min(expires, now + MAX_GRANT_MS, *([not_after] if not_after is not None else []))
        if expires - now <= codex_forwarder.GRANT_MIN_REMAINING_MS:
            self.log("app grant answer already expiring")
            return None
        self.log(f"app grant renewed: {round((expires - now) / 1000)} s")
        return token, expires
