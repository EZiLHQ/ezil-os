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
token or a production identity. The production source (the OS control plane exchanging the owner's own session for
each owner intent and delivering the grant to the host) does not exist yet.
"""
import json
import os
import re
import stat
import sys
import threading
import time
import urllib.parse
from datetime import datetime

from . import codex_forwarder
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
