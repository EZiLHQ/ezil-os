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
import re
import threading

from .fsops import Refused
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


class IntentGate:
    """Holds the host's current verified intent and counts launches against it.

    `source()` returns (intent, mac) as delivered by the authenticated control path, or None;
    `key()` returns this epoch's control key; `binding` is the trusted lease + host boot.
    A new operationId starts a new launch count; an operation never gets more launches by
    being delivered again."""

    def __init__(self, source, key, binding, clock):
        self._source, self._key, self._binding, self._clock = source, key, binding, clock
        self._used = {}
        self._lock = threading.Lock()

    def authorize(self, model=None):
        """Consume one launch of the current intent; return it. Refused without a valid intent,
        when its launches are used up, or for a model outside it."""
        delivered = self._source()
        if delivered is None:
            raise Refused("panel_not_authorized")
        intent, mac = delivered
        intent = verify(intent, mac, self._key(), self._binding, self._clock())
        if model is not None and model not in intent["models"].values():
            raise Refused("panel_intent_model")
        with self._lock:
            used = self._used.get(intent["operationId"], 0)
            if used >= intent["maxLaunches"]:
                raise Refused("panel_intent_exhausted")
            self._used[intent["operationId"]] = used + 1
        return intent

    def current(self):
        """The current verified intent without consuming a launch (for the forwarder), or None."""
        delivered = self._source()
        if delivered is None:
            return None
        try:
            return verify(delivered[0], delivered[1], self._key(), self._binding, self._clock())
        except Refused:
            return None
