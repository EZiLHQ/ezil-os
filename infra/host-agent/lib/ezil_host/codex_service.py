"""Host composition for the EZiL-managed Codex panel: the forwarder's lifecycle and each launch's
managed CODEX_HOME, for this computer's own desktop (as panel_service does for Claude Code).

NOT wired: no boot step, no host config key and no serve() call this. Three inputs it needs exist
nowhere yet, so the caller passes each one in and this module never invents them:

  * `gate`, the owner intent for Codex: duck-typed as panel_intent.IntentGate (current() -> the
    verified intent or None, remaining(intent) -> (launches, probes), authorize(model,
    operation_id=) -> the intent, consuming one launch). A Codex intent carries `models` as a LIST
    of Gateway aliases (codex_forwarder.MODEL_RE), the first being the default. pi1 cannot carry
    one (its MODEL_RE admits only claude-*) and stays unchanged; a claude-* model is refused here,
    so a Claude intent never opens Codex. No control plane issues a Codex intent yet;
  * `grant_provider`, the owner-scoped Gateway grant: () -> (ezg_ token, expires_at_ms) or None.
    codex_grant.ExchangeSource is one: it exchanges at the Gateway and renews the 5-minute grant.
    Only its staging fixture inputs exist (codex_grant.fixture_inputs; Gateway SQL 91); no control
    plane delivers an owner's own exchange inputs to the host yet. None makes the forwarder answer
    503 codex_grant_unavailable with no upstream call. The OS proxy token is never a substitute
    (codex_forwarder docstring: its /ai/v1/responses route caps the body at 262,144 bytes);
  * the guest launch path: launch_env() returns what one Codex launch adds to its host-built
    environment. What spawns the pinned `codex app-server` with it, inside the panel netns where
    the forwarder is its only network path, and relays the extension's stdio, is not built.
    `live_launches()` reports how many such launches run (default: none).

ON (the forwarder listens on 127.0.0.1:<forwarderPort> inside the panel netns, launch_env()
admits launches) only while ALL of these hold:
  * the gate's current intent verifies now and is a Codex intent for this computer, generation
    and boot, with launches left (IntentGate.remaining);
  * the Gateway origin is configured (`upstream`);
  * the desktop container is running (its init gives the expected namespaces).

Lifecycle, as panel_service:
  * Drain, not kill: when the intent ends while the desktop runs, launch_env() refuses at once.
    Running launches keep their forwarder: while the intent still authorizes them (a used-up one
    inside its window) their turns go on; once it does not, the forwarder admits no new request
    (the inline EZiL line, codex_forwarder.INLINE_REFUSALS) but finishes an admitted stream. They
    are kept, unable to reach a model, for RENEW_WINDOW_MS, then ended once nothing is in flight
    (at most IN_FLIGHT_MAX_MS later). With no running launch it is OFF at once.
  * Renewal is a new owner operation for the same models: the forwarder is rebound in place
    (Forwarder.rebind) and later launches count against the fresh budget. Other models restart it.
  * A stopped desktop ends everything at once.

Preserving the user's sign-in: OFF renders nothing. The managed CODEX_HOME is a host path under
stateDir (home_dir), never the user's ~/.codex, and codex_home.render refuses any directory it did
not claim while empty (codex_home_not_managed), so a misdirected path cannot touch a user's own
auth.json. Without the missing launch path the extension keeps running its own codex with the
user's own ChatGPT sign-in, unchanged.
"""
import json
import os
import sys
import threading
import time

from . import codex_forwarder, codex_home, panel_runtime, vendor_cli
from .fsops import Refused

# As panel_service: draining launches wait this long for a deliberate renewal...
RENEW_WINDOW_MS = 600_000
# ...or at most this much longer while an admitted stream still runs.
IN_FLIGHT_MAX_MS = 300_000
# Claude's forwarder holds 8787 in the same netns (panel_service.DEFAULTS).
DEFAULTS = {"forwarderPort": 8788, "maxInFlight": codex_forwarder.DEFAULT_MAX_IN_FLIGHT, "intervalSeconds": 5}
RESERVED_PORTS = (8787,)
# Where the (unbuilt) launcher would bind home_dir() for Codex.
RUNTIME_HOME = f"{panel_runtime.RUNTIME_DIR}/codex-home"
BOUND = ("operationId", "computerId", "generation", "bootId")


def settings(raw=None):
    """The Codex panel settings with defaults; Refused on an unknown key or a bad value. The caller
    passes them: no host config key carries them yet."""
    out = dict(DEFAULTS)
    for k, v in (raw or {}).items():
        if k not in DEFAULTS or type(v) is not int or v <= 0:
            raise Refused("codex_settings_invalid", k)
        out[k] = v
    if out["forwarderPort"] > 65535 or out["forwarderPort"] in RESERVED_PORTS:
        raise Refused("codex_settings_invalid", "forwarderPort")
    if out["maxInFlight"] > codex_forwarder.MAX_IN_FLIGHT_CAP:
        raise Refused("codex_settings_invalid", "maxInFlight")
    return out


def home_dir(cfg, computer_id, generation):
    """The managed CODEX_HOME on the host root volume, per computer and generation: never the data
    volume, never the guest's ~/.codex. Codex keeps its sessions there, as panel_runtime.home_dir."""
    vendor_cli.store_dir(cfg, computer_id, generation)          # same id/generation checks
    return os.path.join(cfg.stateDir, "codex-panel", computer_id, f"g{generation}", "home")


def codex_models(intent):
    """The intent's allowed models as a list when it is a Codex intent (a non-empty list of unique
    Gateway aliases, none claude-*), else None."""
    models = intent.get("models") if isinstance(intent, dict) else None
    if not (isinstance(models, list) and models and len(set(models)) == len(models)
            and all(isinstance(m, str) and codex_forwarder.MODEL_RE.fullmatch(m) and not m.startswith("claude-")
                    for m in models)):
        return None
    return list(models)


def _log(msg):
    print(f"codex-panel: {msg}", file=sys.stderr, flush=True)


def _meter(rec):
    # Metering evidence, not settlement (the Gateway settles). Never the grant.
    print("codex-meter: " + json.dumps(rec, sort_keys=True), file=sys.stderr, flush=True)


class CodexPanelService:
    def __init__(self, binding, conf, *, gate, grant_provider, upstream, home, netns_path, namespaces,
                 runtime_home=RUNTIME_HOME, catalog=None, live_launches=lambda: 0,
                 clock_ms=lambda: int(time.time() * 1000), log=_log, meter=_meter,
                 forwarder_timeouts=(10.0, 300.0), listen=panel_runtime.listen_in_netns):
        """binding = the trusted {computerId, generation, bootId} of this lease and boot."""
        self.binding = {k: binding[k] for k in ("computerId", "generation", "bootId")}
        self.conf, self.gate, self.grant_provider, self.upstream = conf, gate, grant_provider, upstream
        self.home, self.runtime_home, self.catalog = home, runtime_home, catalog
        self.netns_path, self.namespaces, self.live_launches = netns_path, namespaces, live_launches
        self.clock_ms, self.log, self.meter = clock_ms, log, meter
        self.forwarder_timeouts, self.listen = forwarder_timeouts, listen
        self.active = None
        self._lock = threading.Lock()

    def desired(self):
        """{intent, models} when every ON condition holds, else None."""
        intent = self.gate.current()
        if intent is None or not self.upstream:
            return None
        models = codex_models(intent)
        if models is None or any(intent.get(k) != v for k, v in self.binding.items()):
            return None
        # Session launches only: a Codex launch never spends the probe budget (launch_env: probe=False).
        if self.gate.remaining(intent)[0] == 0 or self.namespaces() is None:
            return None
        return {"intent": intent, "models": models}

    def tick(self):
        """True while launches are admitted (ON for new launches)."""
        with self._lock:
            want = self.desired()
            a = self.active
            if a is not None:
                if want is not None and a["models"] == want["models"]:
                    if a["operationId"] != want["intent"]["operationId"]:
                        self._rebind(want["intent"])
                    if not a["accepting"]:
                        a["accepting"], a["endedAt"] = True, None
                        self.log(f"accepting again operation={a['operationId']}")
                elif want is not None:
                    self._off("changed")
                elif self.namespaces() is None:
                    self._off("desktop_stopped")
                else:
                    self._drain()
            if want is not None and self.active is None:
                self._on(want["intent"], want["models"])
            return self.active is not None and self.active["accepting"]

    def launch_env(self):
        """Admit one Codex launch: consume one launch of the current operation (durably, before
        anything else), then render the managed CODEX_HOME. Returns the environment to add
        ({CODEX_HOME, EZIL_CODEX_LAUNCH_KEY: placeholder}); Refused while OFF or draining."""
        with self._lock:
            a = self.active
            if a is None or not a["accepting"]:
                raise Refused("codex_not_authorized")
            self.gate.authorize(a["models"][0], operation_id=a["operationId"])
            return codex_home.render(self.home, port=self.conf["forwarderPort"], models=a["models"],
                                     runtime_home=self.runtime_home, catalog=self.catalog)

    def stop(self):
        with self._lock:
            if self.active is not None:
                self._off("stopping")

    def _authorization(self, session):
        """The forwarder's `authorized()`: the gate's CURRENT intent is the session's operation,
        computer, generation and boot, with exactly its models."""
        def authorized():
            intent = self.gate.current()
            return bool(intent is not None and all(intent.get(k) == session[k] for k in BOUND)
                        and codex_models(intent) == session["models"])
        return authorized

    def _on(self, intent, models):
        session = {**self.binding, "operationId": intent["operationId"], "models": models}
        connect_timeout, read_timeout = self.forwarder_timeouts
        forwarder = codex_forwarder.Forwarder(self.upstream, self.grant_provider, session, self.meter,
                                              authorized=self._authorization(session), clock=self.clock_ms,
                                              connect_timeout=connect_timeout, read_timeout=read_timeout,
                                              max_in_flight=self.conf["maxInFlight"])
        listener = self.listen(self.netns_path, self.conf["forwarderPort"])
        threading.Thread(target=forwarder.serve_forever, args=(listener,), name="codex-forwarder", daemon=True).start()
        deadline = time.monotonic() + 5
        while forwarder.server is None and time.monotonic() < deadline:
            time.sleep(0.01)
        self.active = {"models": models, "operationId": intent["operationId"], "forwarder": forwarder,
                       "listener": listener, "accepting": True, "endedAt": None}
        self.log(f"on operation={intent['operationId']} notAfter={intent.get('notAfter')}")

    def _rebind(self, intent):
        a, op = self.active, intent["operationId"]
        a["forwarder"].rebind(op)
        a["operationId"], a["endedAt"] = op, None
        self.log(f"renewed operation={op} notAfter={intent.get('notAfter')}: running launches continue")

    def _drain(self):
        a, now = self.active, self.clock_ms()
        if a["accepting"]:
            a["accepting"] = False
            self.log(f"draining operation={a['operationId']}: no new launches")
        if self.live_launches() == 0:
            self._off("drained")
            return
        if a["forwarder"].is_authorized():
            a["endedAt"] = None
            return
        if a["endedAt"] is None:
            a["endedAt"] = now
            self.log(f"intent ended operation={a['operationId']}: no new requests; launches kept for renewal")
        waited = now - a["endedAt"]
        if waited >= RENEW_WINDOW_MS + IN_FLIGHT_MAX_MS or (waited >= RENEW_WINDOW_MS and not a["forwarder"].in_flight()):
            self._off("not renewed")

    def _off(self, why):
        a, self.active = self.active, None
        if a["forwarder"].server is not None:
            a["forwarder"].shutdown()
        else:
            a["listener"].close()
        self.log(f"off ({why})")
