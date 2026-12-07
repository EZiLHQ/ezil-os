"""Owner intent for the managed Codex panel (`ci1`, docs/MANAGED-CODEX-PANEL-CONTRACT.md §2), verified on the host.

    intent = {v: 1, operationId, ownerUserId, computerId, generation, leaseEpoch, bootId,
              models: [alias, ...], maxLaunches, notBefore, notAfter}
    mac    = hex HMAC-SHA256(control key raw bytes, "ci1|" + canonical JSON of intent)

The verifier, launch gate and store are pi1's (panel_intent, panel_intent_store), parameterised by
CI1: another MAC domain, `models` a LIST of 1..4 unique Gateway aliases (none claude-*), integers
bounded to JavaScript's safe range, `v` the integer 1, its own refusal codes, its own launch count
(stateDir/codex-panel/codex-launches.json) and no probe budget (a Codex open is one launch).
Never interchangeable with pi1: a pi1 MAC never verifies here (another domain), a pi1 `models`
object is malformed here and a ci1 list is malformed there; the route, store, socket and config
key are separate too.

Delivery: `POST /__ezil/control/codex-intent/<sha256(body)>` (edge.py), body exactly
{"v": 1, "intent": {...}, "mac": "<hex>"}, stored at runDir/codex-intent/intent.json (0600, 0700
dir) with the delivered body kept verbatim for the grant request (codex_grant.AppRenewalSource).
"""
import os
import re

from . import panel_intent, panel_intent_store

DOMAIN = b"ci1|"
MODEL_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
MAX_MODELS = 4
MAX_SAFE_INTEGER = 2 ** 53 - 1
STORE_DIR = "codex-intent"
STATE_SUBDIR = "codex-panel"

CODES = {
    "no_key": "codex_intent_no_key", "malformed": "codex_intent_malformed", "bad_mac": "codex_intent_bad_mac",
    "other_computer": "codex_intent_other_computer", "not_yet_valid": "codex_intent_not_yet_valid",
    "expired": "codex_intent_expired", "not_authorized": "codex_not_authorized",
    "other_operation": "codex_intent_other_operation", "model": "codex_intent_model",
    "exhausted": "codex_intent_exhausted", "probes_exhausted": "codex_intent_exhausted",
    "counter_unreadable": "codex_intent_counter_unreadable", "counter_unwritable": "codex_intent_counter_unwritable",
    "counter_full": "codex_intent_counter_full",
}


def models_ok(models):
    """A list of 1..4 unique Gateway aliases, none claude-*."""
    return (isinstance(models, list) and 1 <= len(models) <= MAX_MODELS and len(set(map(str, models))) == len(models)
            and all(isinstance(m, str) and MODEL_RE.fullmatch(m) and not m.startswith("claude-") for m in models))


CI1 = panel_intent.Kind(domain=DOMAIN, models_ok=models_ok, models_of=lambda intent: tuple(intent["models"]),
                        codes=CODES, counter_file="codex-launches.json", probes=False,
                        max_int=MAX_SAFE_INTEGER, strict_v=True)

STORE = panel_intent_store.IntentStore(STORE_DIR, CI1, "codex_intent", keep_body=True)
canonical = panel_intent.canonical


def sign(key, intent):
    """The control plane's half, for tests and parity: hex MAC over "ci1|" + the canonical intent."""
    return panel_intent.sign(key, intent, CI1)


def verify(intent, mac, key, binding, now_ms):
    return panel_intent.verify(intent, mac, key, binding, now_ms, CI1)


def gate(source, key, binding, clock, state_dir):
    """IntentGate for ci1: current() / remaining() / authorize(model, operation_id=). `state_dir` holds the count."""
    return panel_intent.IntentGate(source, key, binding, clock, state_dir, kind=CI1)


def state_dir(cfg):
    return os.path.join(cfg.stateDir, STATE_SUBDIR)


def deliver(run_dir, key, binding, body, now_ms):
    return STORE.deliver(run_dir, key, binding, body, now_ms)


def load(run_dir):
    return STORE.load(run_dir)


def load_body(run_dir):
    return STORE.load_body(run_dir)


def stored_source(run_dir):
    return STORE.stored_source(run_dir)
