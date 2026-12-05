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
"""
import hashlib
import hmac
import json
import os
import re
import threading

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


def canonical(intent):
    return json.dumps(intent, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()


def sign(key, intent):
    """The control plane's half, for tests and parity: hex MAC over the canonical intent."""
    return hmac.new(key, DOMAIN + canonical(intent), hashlib.sha256).hexdigest()


def _int(v):
    return type(v) is int and v >= 0


def verify(intent, mac, key, binding, now_ms):
    """The intent, if it is well formed, MAC-valid under this epoch's key, for exactly this
    computer/generation/lease epoch/boot and inside its window; otherwise Refused."""
    if not isinstance(key, bytes) or len(key) < 32:
        raise Refused("panel_intent_no_key")
    if not isinstance(intent, dict) or set(intent) != KEYS or intent["v"] != 1:
        raise Refused("panel_intent_malformed")
    if not (isinstance(mac, str) and MAC_RE.fullmatch(mac)):
        raise Refused("panel_intent_malformed")
    if not hmac.compare_digest(sign(key, intent), mac):
        raise Refused("panel_intent_bad_mac")
    if not all(isinstance(intent[k], str) and UUID_RE.fullmatch(intent[k]) for k in ("operationId", "ownerUserId", "computerId")):
        raise Refused("panel_intent_malformed")
    if not (isinstance(intent["bootId"], str) and BOOT_RE.fullmatch(intent["bootId"])):
        raise Refused("panel_intent_malformed")
    if not all(_int(intent[k]) for k in ("generation", "leaseEpoch", "maxLaunches", "notBefore", "notAfter")):
        raise Refused("panel_intent_malformed")
    models = intent["models"]
    if not (isinstance(models, dict) and set(models) == {"foreground", "small"}
            and all(isinstance(m, str) and MODEL_RE.fullmatch(m) for m in models.values())):
        raise Refused("panel_intent_malformed")
    if not 1 <= intent["maxLaunches"] <= MAX_LAUNCHES:
        raise Refused("panel_intent_malformed")
    if not intent["notBefore"] < intent["notAfter"] <= intent["notBefore"] + MAX_WINDOW_MS:
        raise Refused("panel_intent_malformed")
    for k in ("computerId", "generation", "leaseEpoch", "bootId"):
        if intent[k] != binding.get(k):
            raise Refused("panel_intent_other_computer")
    if now_ms < intent["notBefore"] - SKEW_MS:
        raise Refused("panel_intent_not_yet_valid")
    if now_ms >= intent["notAfter"]:
        raise Refused("panel_intent_expired")
    return intent


COUNTER_FILE = "panel-launches.json"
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

    def __init__(self, source, key, binding, clock, state_dir):
        self._source, self._key, self._binding, self._clock = source, key, binding, clock
        self._state_dir = state_dir
        self._lock = threading.Lock()

    def _load(self):
        try:
            dfd = os.open(self._state_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError:
            return {}
        try:
            raw = read_regular_at(dfd, COUNTER_FILE, limit=1 << 20)
        finally:
            os.close(dfd)
        if raw is None:
            try:
                os.stat(os.path.join(self._state_dir, COUNTER_FILE), follow_symlinks=False)
            except FileNotFoundError:
                return {}
            raise Refused("panel_intent_counter_unreadable")
        try:
            counts = json.loads(raw)
        except ValueError:
            raise Refused("panel_intent_counter_unreadable")
        # "probes" is absent from counts written before probes had their own budget: 0.
        if not (isinstance(counts, dict) and all(
                isinstance(k, str) and isinstance(v, dict) and _int(v.get("used")) and _int(v.get("notAfter"))
                and _int(v.get("probes", 0)) for k, v in counts.items())):
            raise Refused("panel_intent_counter_unreadable")
        return counts

    def _store(self, counts):
        os.makedirs(self._state_dir, mode=0o700, exist_ok=True)
        dfd = os.open(self._state_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            write_file_durable_at(dfd, COUNTER_FILE, json.dumps(counts, sort_keys=True).encode())
        finally:
            os.close(dfd)

    def authorize(self, model, operation_id=None, probe=False):
        """Consume one launch of the current intent for `model` (one of the intent's two);
        return the intent. A probe consumes one of the operation's PROBE_LAUNCHES instead of a
        session launch. With `operation_id`, the current intent must be that operation, checked
        BEFORE anything is consumed. Refused without a valid intent, for any other operation or
        model, when that budget is used up, or when the count cannot be read or durably written."""
        delivered = self._source()
        if delivered is None:
            raise Refused("panel_not_authorized")
        intent, mac = delivered
        now = self._clock()
        intent = verify(intent, mac, self._key(), self._binding, now)
        op = intent["operationId"]
        if operation_id is not None and op != operation_id:
            raise Refused("panel_intent_other_operation")
        if not (isinstance(model, str) and model in intent["models"].values()):
            raise Refused("panel_intent_model")
        field, cap = ("probes", PROBE_LAUNCHES) if probe else ("used", intent["maxLaunches"])
        with self._lock:
            try:
                counts = self._load()
                entry = {"used": 0, "probes": 0, **counts.get(op, {})}
                if entry[field] >= cap:
                    raise Refused("panel_intent_probes_exhausted" if probe else "panel_intent_exhausted")
                counts = {k: v for k, v in counts.items() if v["notAfter"] > now or k == op}
                counts[op] = {"used": entry["used"], "probes": entry["probes"], field: entry[field] + 1,
                              "notAfter": intent["notAfter"]}
                if len(counts) > MAX_COUNTERS:
                    raise Refused("panel_intent_counter_full")
                self._store(counts)
            except OSError:
                raise Refused("panel_intent_counter_unwritable")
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
            return verify(delivered[0], delivered[1], self._key(), self._binding, self._clock())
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
