"""Owner intent for a managed Claude Code panel session (`pi1`), verified on the host.

A connection from inside this computer's container (panel_channel's peer check) proves only
where a caller is, not that the owner asked for anything: guest root, repo code and Claude's
own tools all pass it. A panel session therefore also needs an owner intent that the guest
cannot mint:

    intent = {v: 1, operationId, ownerUserId, computerId, generation, leaseEpoch, bootId,
              models: {foreground, small}, maxLaunches, notBefore, notAfter}
    mac    = hex HMAC-SHA256(control.key, "pi1|" + canonical JSON of intent)

The control plane issues it for one owner-attested operation (the app's native-session
operation, admitted with the owner's cookie) and signs it with this epoch's control key, the
key the Worker already uses for `gw1` edge requests (edge.py). The host holds that key only on
its root volume, so a guest that sees an intent cannot forge or widen one. The host accepts an
intent only for its own computer, generation, lease epoch and boot, inside its time window,
and for at most `maxLaunches` CLI launches; every launch and every forwarded request is bound
to its operationId and models.

The same verifier and gate serve the managed Codex panel's `ci1` intent (codex_intent.py) through
a `Kind`: another MAC domain, another `models` shape, its own refusal codes and its own launch
count. A pi1 intent never verifies as ci1 and the reverse (the domain is inside the MAC).
"""
import hashlib
import hmac
import json
import os
import re
import threading
from dataclasses import dataclass, field
from typing import Callable, Optional

from .fsops import Refused, read_regular_at, write_file_durable_at
from .lease import UUID_RE

DOMAIN = b"pi1|"
KEYS = {"v", "operationId", "ownerUserId", "computerId", "generation", "leaseEpoch", "bootId", "models",
        "maxLaunches", "notBefore", "notAfter"}
MODEL_RE = re.compile(r"^claude-[a-z0-9][a-z0-9.-]{0,62}$")
BOOT_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
MAC_RE = re.compile(r"^[0-9a-f]{64}$")
MAX_WINDOW_MS = 3_600_000
MAX_LAUNCHES = 64
SKEW_MS = 5_000
COUNTER_FILE = "panel-launches.json"


def canonical(intent):
    return json.dumps(intent, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()


def _pi1_models_ok(models):
    return (isinstance(models, dict) and set(models) == {"foreground", "small"}
            and all(isinstance(m, str) and MODEL_RE.fullmatch(m) for m in models.values()))


# Refusal codes by meaning. pi1's are the historical ones (tests and the Worker map them).
PI1_CODES = {
    "no_key": "panel_intent_no_key", "malformed": "panel_intent_malformed", "bad_mac": "panel_intent_bad_mac",
    "other_computer": "panel_intent_other_computer", "not_yet_valid": "panel_intent_not_yet_valid",
    "expired": "panel_intent_expired", "not_authorized": "panel_not_authorized",
    "other_operation": "panel_intent_other_operation", "model": "panel_intent_model",
    "exhausted": "panel_intent_exhausted", "probes_exhausted": "panel_intent_probes_exhausted",
    "counter_unreadable": "panel_intent_counter_unreadable", "counter_unwritable": "panel_intent_counter_unwritable",
    "counter_full": "panel_intent_counter_full",
}


@dataclass(frozen=True)
class Kind:
    """One owner-intent scheme: its MAC domain, `models` shape, refusal codes and launch count file."""
    domain: bytes
    models_ok: Callable
    models_of: Callable
    codes: dict = field(default_factory=dict)
    counter_file: str = COUNTER_FILE
    probes: bool = True
    # The largest integer field value (ci1: JavaScript's safe-integer bound); None = unbounded (pi1, unchanged).
    max_int: Optional[int] = None
    # True: `v` must be the integer 1, never `true` (ci1). pi1 keeps its historical `!= 1` check.
    strict_v: bool = False


PI1 = Kind(domain=DOMAIN, models_ok=_pi1_models_ok, models_of=lambda intent: tuple(intent["models"].values()),
           codes=PI1_CODES)


def sign(key, intent, kind=PI1):
    """The control plane's half, for tests and parity: hex MAC over the canonical intent."""
    return hmac.new(key, kind.domain + canonical(intent), hashlib.sha256).hexdigest()


def _int(v, bound=None):
    return type(v) is int and v >= 0 and (bound is None or v <= bound)


def verify(intent, mac, key, binding, now_ms, kind=PI1):
    """The intent, if it is well formed, MAC-valid under this epoch's key, for exactly this
    computer/generation/lease epoch/boot and inside its window; otherwise Refused."""
    c = kind.codes
    if not isinstance(key, bytes) or len(key) < 32:
        raise Refused(c["no_key"])
    if not isinstance(intent, dict) or set(intent) != KEYS or intent["v"] != 1 \
            or (kind.strict_v and type(intent["v"]) is not int):
        raise Refused(c["malformed"])
    if not (isinstance(mac, str) and MAC_RE.fullmatch(mac)):
        raise Refused(c["malformed"])
    try:
        expected = sign(key, intent, kind)
    except (TypeError, ValueError):
        raise Refused(c["malformed"]) from None
    if not hmac.compare_digest(expected, mac):
        raise Refused(c["bad_mac"])
    if not all(isinstance(intent[k], str) and UUID_RE.fullmatch(intent[k]) for k in ("operationId", "ownerUserId", "computerId")):
        raise Refused(c["malformed"])
    if not (isinstance(intent["bootId"], str) and BOOT_RE.fullmatch(intent["bootId"])):
        raise Refused(c["malformed"])
    if not all(_int(intent[k], kind.max_int) for k in ("generation", "leaseEpoch", "maxLaunches", "notBefore", "notAfter")):
        raise Refused(c["malformed"])
    if not kind.models_ok(intent["models"]):
        raise Refused(c["malformed"])
    if not 1 <= intent["maxLaunches"] <= MAX_LAUNCHES:
        raise Refused(c["malformed"])
    if not intent["notBefore"] < intent["notAfter"] <= intent["notBefore"] + MAX_WINDOW_MS:
        raise Refused(c["malformed"])
    for k in ("computerId", "generation", "leaseEpoch", "bootId"):
        if intent[k] != binding.get(k):
            raise Refused(c["other_computer"])
    if now_ms < intent["notBefore"] - SKEW_MS:
        raise Refused(c["not_yet_valid"])
    if now_ms >= intent["notAfter"]:
        raise Refused(c["expired"])
    return intent


MAX_COUNTERS = 256
# The two probes the extension runs before each session (panel_launch.PROBES, exact argv only:
# auth status and the settings read; no prompt, no model call) have their own budget per
# operation, so they never spend the owner's `maxLaunches`. A host constant, not an intent
# field: it buys no model access, and pi1's signed form stays unchanged. 32 covers 16 panel
# opens of two probes each; the intent's window and `maxLaunches` (sessions) are unchanged.
PROBE_LAUNCHES = 32


class IntentGate:
    """Holds the host's current verified intent and counts launches against it.

    `source()` returns (intent, mac) as delivered by the authenticated control path, or None;
    `key()` returns this epoch's control key; `binding` is the trusted lease + host boot.
    A new operationId starts a new launch count; an operation never gets more launches by
    being delivered again. Sessions count against the intent's `maxLaunches`, probes against
    PROBE_LAUNCHES, separately. The counts live in `state_dir` (host root volume, never the
    data volume) and are written durably BEFORE a launch is allowed, so an agent restart on the
    same boot does not reset them; an unreadable or unwritable count refuses."""

    def __init__(self, source, key, binding, clock, state_dir, kind=PI1):
        self._source, self._key, self._binding, self._clock = source, key, binding, clock
        self._state_dir = state_dir
        self._kind = kind
        self._lock = threading.Lock()

    def _load(self):
        c, name = self._kind.codes, self._kind.counter_file
        try:
            dfd = os.open(self._state_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            return {}
        try:
            raw = read_regular_at(dfd, name, limit=1 << 20)
        finally:
            os.close(dfd)
        if raw is None:
            try:
                os.stat(os.path.join(self._state_dir, name), follow_symlinks=False)
            except FileNotFoundError:
                return {}
            raise Refused(c["counter_unreadable"])
        try:
            counts = json.loads(raw)
        except ValueError:
            raise Refused(c["counter_unreadable"])
        # "probes" is absent from counts written before probes had their own budget: 0.
        if not (isinstance(counts, dict) and all(
                isinstance(k, str) and isinstance(v, dict) and _int(v.get("used")) and _int(v.get("notAfter"))
                and _int(v.get("probes", 0)) for k, v in counts.items())):
            raise Refused(c["counter_unreadable"])
        return counts

    def _store(self, counts):
        os.makedirs(self._state_dir, mode=0o700, exist_ok=True)
        dfd = os.open(self._state_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            write_file_durable_at(dfd, self._kind.counter_file, json.dumps(counts, sort_keys=True).encode())
        finally:
            os.close(dfd)

    def authorize(self, model, operation_id=None, probe=False):
        """Consume one launch of the current intent for `model` (one of the intent's two);
        return the intent. A probe consumes one of the operation's PROBE_LAUNCHES instead of a
        session launch. With `operation_id`, the current intent must be that operation, checked
        BEFORE anything is consumed. Refused without a valid intent, for any other operation or
        model, when that budget is used up, or when the count cannot be read or durably written."""
        c = self._kind.codes
        delivered = self._source()
        if delivered is None:
            raise Refused(c["not_authorized"])
        if probe and not self._kind.probes:
            raise Refused(c["not_authorized"])
        intent, mac = delivered
        now = self._clock()
        intent = verify(intent, mac, self._key(), self._binding, now, self._kind)
        op = intent["operationId"]
        if operation_id is not None and op != operation_id:
            raise Refused(c["other_operation"])
        if not (isinstance(model, str) and model in self._kind.models_of(intent)):
            raise Refused(c["model"])
        slot, cap = ("probes", PROBE_LAUNCHES) if probe else ("used", intent["maxLaunches"])
        with self._lock:
            try:
                counts = self._load()
                entry = {"used": 0, "probes": 0, **counts.get(op, {})}
                if entry[slot] >= cap:
                    raise Refused(c["probes_exhausted"] if probe else c["exhausted"])
                counts = {k: v for k, v in counts.items() if v["notAfter"] > now or k == op}
                counts[op] = {"used": entry["used"], "probes": entry["probes"], slot: entry[slot] + 1,
                              "notAfter": intent["notAfter"]}
                if len(counts) > MAX_COUNTERS:
                    raise Refused(c["counter_full"])
                self._store(counts)
            except OSError:
                raise Refused(c["counter_unwritable"])
        return intent

    def remaining(self, intent):
        """(session launches, probe launches) left for a verified `intent`; (0, 0) when the
        count cannot be read. Either at 0 means no panel can open under it any more (each open
        runs probes, then a session): panel_service then serves no socket, so the extension
        runs the user's own CLI instead of refusing every launch."""
        with self._lock:
            try:
                counts = self._load()
            except (Refused, OSError):
                return 0, 0
        entry = counts.get(intent["operationId"], {})
        return (max(0, intent["maxLaunches"] - entry.get("used", 0)),
                max(0, PROBE_LAUNCHES - entry.get("probes", 0)))

    def current(self):
        """The current verified intent without consuming a launch, or None. Never authorization
        on its own: use forwarder_authorization(), which also matches the operation."""
        delivered = self._source()
        if delivered is None:
            return None
        try:
            return verify(delivered[0], delivered[1], self._key(), self._binding, self._clock(), self._kind)
        except Refused:
            return None


BOUND = ("operationId", "computerId", "generation", "bootId")


def forwarder_session(intent, max_tokens):
    """The panel_forwarder session for one verified intent: its operation, binding and models."""
    return {**{k: intent[k] for k in BOUND}, "models": dict(intent["models"]), "maxTokens": max_tokens}


def forwarder_authorization(gate, session):
    """The forwarder's `authorized()`: True only while the gate's CURRENT verified intent is the
    same operation, computer, generation and boot as the session, with exactly its two models."""
    def authorized():
        intent = gate.current()
        return bool(intent is not None and all(intent[k] == session[k] for k in BOUND)
                    and intent["models"] == session["models"])
    return authorized
