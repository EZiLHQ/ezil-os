"""The managed Codex panel ("Codex with EZiL") on an AWS host: the `codex-panel` step (ezil-codex-panel.service),
as panel_service is for Claude Code. docs/MANAGED-CODEX-PANEL-CONTRACT.md is the binding contract.

Composes, for this computer's own desktop:
  * the owner intent `ci1` (codex_intent: delivered by the edge, stored in runDir/codex-intent, verified on every
    use by an IntentGate for this computer, generation, lease epoch and boot, counted in stateDir/codex-panel);
  * the per-boot guest socket (panel_channel with codex_launch.PROTOCOL) in runDir/codex-panel/..., bound
    read-only into the desktop at /run/ezil/codex-panel (desktop.py, codexPanel hosts only). The EZiL `codex`
    wrapper in the verified tree (codex_guest, vendor_codex) relays the extension's launch over it;
  * each launch: exactly the extension's measured app-server argv, in its own isolated runtime
    (panel_runtime with codex_launch.RUNTIME: own netns ezil-codex-panel, the verified tree read-only, the
    managed CODEX_HOME rendered at every launch by codex_home with the binary's own catalog entry and analytics
    off), one ci1 launch consumed per launch;
  * the host-only forwarder (codex_forwarder) on 127.0.0.1:<forwarderPort> inside that netns, the launch's only
    network path, with the owner-scoped `ezg_` grant from the app (codex_grant.AppRenewalSource; the staging
    fixture ExchangeSource only when cfg codexPanel.grantFixtureDir names a root-only fixture directory).

ON (the socket is served) only while ALL of these hold:
  * cfg["codexPanel"] is set (the AMI opts the host in) with a gatewayOrigin, and the lease is a computer's;
  * the stored ci1 intent verifies NOW for this computer, generation, lease epoch and boot, its models are a Codex
    list, and it has launches left (IntentGate.remaining);
  * the verified tree is published with the pinned wrapper and relay (vendor_codex.guest_ready), and the binary's
    own catalog entry for the intent's models extracts at its pinned digest (only gpt-6.1-sol has one);
  * the desktop container is running (its init gives the expected namespaces).
Otherwise it is OFF: no socket in the guest's /run/ezil/codex-panel, so the wrapper runs the user's own codex with
their own ~/.codex sign-in, unchanged. OFF renders no CODEX_HOME. A leftover socket from an unclean stop is
removed at startup and at every OFF tick, and the leftover runtime containers are reaped (own prefix only).

Lifecycle, as panel_service:
  * Drain, not kill: when the intent ends while the desktop runs, the server stops accepting (the socket leaves
    the guest), running launches keep their forwarder: while the intent still authorizes them (a used-up one
    inside its window) their turns go on; once it does not, the forwarder admits no new request (the inline EZiL
    line, codex_forwarder.INLINE_REFUSALS) but finishes an admitted stream. They are kept, unable to reach a
    model, for RENEW_WINDOW_MS, then ended once nothing is in flight (at most IN_FLIGHT_MAX_MS later). With no
    running launch it is OFF at once.
  * Renewal is a new owner operation for the same models: the server and the forwarder are rebound in place
    (PanelServer.rebind, Forwarder.rebind) and later launches count against the fresh budget. Other models restart.
  * A stopped desktop ends everything at once.

Preserving the user's sign-in: the managed CODEX_HOME is a host path under stateDir (codex_launch.home_dir), never
the user's ~/.codex, and codex_home.render refuses any directory it did not claim while empty.

Without a socket factory (socket_path/launcher omitted) the service runs the forwarder only and admits launches
through launch_env() (the operator's staged proof, codex-staged-proof.py).
"""
import json
import os
import subprocess
import sys
import threading
import time

from . import (codex_forwarder, codex_grant, codex_home, codex_intent, codex_launch, panel_channel,
               panel_intent_store, panel_runtime, panel_service, storage, vendor_codex)
from .fsops import Refused

# As panel_service: draining launches wait this long for a deliberate renewal...
RENEW_WINDOW_MS = 600_000
# ...or at most this much longer while an admitted stream still runs.
IN_FLIGHT_MAX_MS = 300_000
# contract §3: forwarderPort (never the Claude panel's), maxInFlight, intervalSeconds, memoryMiB, pidsLimit.
DEFAULTS = {"forwarderPort": 8788, "maxInFlight": codex_forwarder.DEFAULT_MAX_IN_FLIGHT, "intervalSeconds": 5,
            "memoryMiB": panel_runtime.DEFAULT_MEMORY_MIB, "pidsLimit": panel_runtime.DEFAULT_PIDS}
# Host-side additions (contract deviation, docs/MANAGED-CODEX-PANEL-CONTRACT.md "Host implementation notes"):
# gatewayOrigin, the Gateway the forwarder sends to (required for ON); grantFixtureDir, staging only.
STRING_KEYS = ("gatewayOrigin", "grantFixtureDir")
RESERVED_PORTS = (panel_service.DEFAULTS["forwarderPort"],)
RUNTIME_HOME = codex_launch.RUNTIME_HOME
BOUND = ("operationId", "computerId", "generation", "bootId")
home_dir = codex_launch.home_dir


def settings(raw=None, claude_port=None):
    """The Codex panel settings with defaults; Refused on an unknown key or a bad value. forwarderPort is never the
    Claude panel's (8787, or `claude_port` when the host configures another)."""
    out = dict(DEFAULTS)
    for k, v in (raw or {}).items():
        if k in STRING_KEYS:
            if not (isinstance(v, str) and v):
                raise Refused("codex_settings_invalid", k)
            out[k] = v
            continue
        if k not in DEFAULTS or type(v) is not int or v <= 0:
            raise Refused("codex_settings_invalid", k)
        out[k] = v
    reserved = set(RESERVED_PORTS) | ({claude_port} if claude_port else set())
    if out["forwarderPort"] > 65535 or out["forwarderPort"] in reserved:
        raise Refused("codex_settings_invalid", "forwarderPort")
    if out["maxInFlight"] > codex_forwarder.MAX_IN_FLIGHT_CAP:
        raise Refused("codex_settings_invalid", "maxInFlight")
    if "gatewayOrigin" in out:
        try:
            codex_grant.check_origin(out["gatewayOrigin"])
        except ValueError:
            raise Refused("codex_settings_invalid", "gatewayOrigin") from None
    if "grantFixtureDir" in out and not os.path.isabs(out["grantFixtureDir"]):
        raise Refused("codex_settings_invalid", "grantFixtureDir")
    return out


def settings_from_cfg(cfg):
    """cfg["codexPanel"]'s settings, or None when the host is not opted in."""
    c = cfg.get("codexPanel")
    if not isinstance(c, dict):
        return None
    claude = panel_service.settings(cfg)
    return settings(c, claude_port=claude["forwarderPort"] if claude else None)


def codex_models(intent):
    """The intent's allowed models as a list when it is a Codex intent (a non-empty list of unique
    Gateway aliases, none claude-*), else None."""
    models = intent.get("models") if isinstance(intent, dict) else None
    if not (isinstance(models, list) and models and len(set(map(str, models))) == len(models)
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
                 runtime_home=RUNTIME_HOME, catalog=None, catalog_source=None, live_launches=None,
                 clock_ms=lambda: int(time.time() * 1000), log=_log, meter=_meter,
                 forwarder_timeouts=(10.0, 300.0), listen=panel_runtime.listen_in_netns,
                 socket_path=None, launcher=None, guest_ready=lambda: True,
                 live_boot_id=panel_channel.current_boot_id):
        """binding = the trusted {computerId, generation, bootId} of this lease and boot. With socket_path and
        launcher, ON serves the guest socket and runs each launch through launcher(argv, env, session, cwd) (the
        isolated runtime) with the managed CODEX_HOME rendered for it. catalog_source(models) -> the catalog
        entries for render (Refused = OFF); `catalog` is a fixed one."""
        self.binding = {k: binding[k] for k in ("computerId", "generation", "bootId")}
        self.conf, self.gate, self.grant_provider, self.upstream = conf, gate, grant_provider, upstream
        self.home, self.runtime_home, self.catalog, self.catalog_source = home, runtime_home, catalog, catalog_source
        self.netns_path, self.namespaces = netns_path, namespaces
        self._live_launches = live_launches
        self.clock_ms, self.log, self.meter = clock_ms, log, meter
        self.forwarder_timeouts, self.listen = forwarder_timeouts, listen
        self.socket_path, self.launcher, self.guest_ready, self.live_boot_id = socket_path, launcher, guest_ready, live_boot_id
        if (socket_path is None) != (launcher is None):
            raise Refused("codex_bad_service")
        self.active = None
        self._lock = threading.Lock()

    # ------------------------------------------------------------------ state
    def live_launches(self):
        if self._live_launches is not None:
            return self._live_launches()
        a = self.active
        return a["server"].active if a is not None and a.get("server") is not None else 0

    def _catalog_for(self, models):
        if self.catalog_source is not None:
            return self.catalog_source(models)
        return self.catalog

    def desired(self):
        """{intent, models} when every ON condition holds, else None."""
        intent = self.gate.current()
        if intent is None or not self.upstream:
            return None
        models = codex_models(intent)
        if models is None or any(intent.get(k) != v for k, v in self.binding.items()):
            return None
        # Session launches only: a Codex launch never spends the probe budget.
        if self.gate.remaining(intent)[0] == 0 or self.namespaces() is None:
            return None
        if not self.guest_ready():
            return None
        try:
            self._catalog_for(models)
        except (Refused, OSError):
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
                        self._accept(a)
                        self.log(f"accepting again operation={a['operationId']}")
                elif want is not None:
                    self._off("changed")
                elif self.namespaces() is None:
                    self._off("desktop_stopped")
                else:
                    self._drain()
            if want is not None and self.active is None:
                self._on(want["intent"], want["models"])
            if self.active is None or not self.active["accepting"]:
                self.clear_socket()
            return self.active is not None and self.active["accepting"]

    def clear_socket(self):
        """OFF: no socket in the guest's directory, even one an unclean stop left behind. Never the directory."""
        if self.socket_path is None:
            return False
        return panel_service.clear_stale_socket(self.socket_path)

    # ------------------------------------------------------------------ launches
    def render_home(self):
        """The managed CODEX_HOME for one launch of the current (accepting or draining) operation:
        {CODEX_HOME, EZIL_CODEX_LAUNCH_KEY}. Does not consume a launch (the channel's gate did)."""
        a = self.active
        if a is None:
            raise Refused("codex_not_authorized")
        return codex_home.render(self.home, port=self.conf["forwarderPort"], models=a["models"],
                                 runtime_home=self.runtime_home, catalog=self._catalog_for(a["models"]))

    def launch_env(self):
        """Admit one Codex launch outside the channel: consume one launch of the current operation (durably,
        before anything else), then render the managed CODEX_HOME. Returns the environment to add
        ({CODEX_HOME, EZIL_CODEX_LAUNCH_KEY: placeholder}); Refused while OFF or draining."""
        with self._lock:
            a = self.active
            if a is None or not a["accepting"]:
                raise Refused("codex_not_authorized")
            self.gate.authorize(a["models"][0], operation_id=a["operationId"])
            return self.render_home()

    def _launch(self, argv, env, session, cwd=None):
        """panel_channel's launcher: the channel validated the argv and consumed the launch; render the home,
        complete the env (exactly codex_launch.ENV_KEYS) and run it in the isolated runtime."""
        full = codex_launch.launch_env(env, self.render_home())
        return self.launcher(argv, full, session, cwd)

    def stop(self):
        with self._lock:
            if self.active is not None:
                self._off("stopping")

    # ------------------------------------------------------------------ transitions
    def _authorization(self, session):
        """The forwarder's `authorized()`: the gate's CURRENT intent is the session's operation,
        computer, generation and boot, with exactly its models."""
        def authorized():
            intent = self.gate.current()
            return bool(intent is not None and all(intent.get(k) == session[k] for k in BOUND)
                        and codex_models(intent) == session["models"])
        return authorized

    def namespaces_strict(self):
        ns = self.namespaces()
        if ns is None:
            raise Refused("codex_desktop_not_running")
        return ns

    def _accept(self, a):
        if a.get("server") is not None:
            a["server"].start()
        a["accepting"], a["endedAt"] = True, None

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
        server = None
        if self.socket_path is not None:
            b = self.binding
            try:
                csession = codex_launch.CodexSession(computerId=b["computerId"], generation=b["generation"],
                                                     bootId=b["bootId"], models=tuple(models))
                server = panel_channel.PanelServer(self.socket_path, csession, self.namespaces_strict, self._launch,
                                                   intent_gate=self.gate, operation_id=intent["operationId"],
                                                   boot_id=self.live_boot_id, protocol=codex_launch.PROTOCOL).start()
            except Exception:
                self._shutdown_forwarder(forwarder, listener)
                raise
        self.active = {"models": models, "operationId": intent["operationId"], "forwarder": forwarder,
                       "listener": listener, "server": server, "accepting": True, "endedAt": None}
        self.log(f"on operation={intent['operationId']} notAfter={intent.get('notAfter')}")

    def _rebind(self, intent):
        a, op = self.active, intent["operationId"]
        if a.get("server") is not None:
            a["server"].rebind(op)
        a["forwarder"].rebind(op)
        a["operationId"], a["endedAt"] = op, None
        self.log(f"renewed operation={op} notAfter={intent.get('notAfter')}: running launches continue")

    def _drain(self):
        a, now = self.active, self.clock_ms()
        if a["accepting"]:
            a["accepting"] = False
            if a.get("server") is not None:
                a["server"].stop_accepting()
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

    @staticmethod
    def _shutdown_forwarder(forwarder, listener):
        if forwarder.server is not None:
            forwarder.shutdown()
        else:
            listener.close()

    def _off(self, why):
        a, self.active = self.active, None
        if a.get("server") is not None:
            a["server"].close()
        self._shutdown_forwarder(a["forwarder"], a["listener"])
        self.log(f"off ({why})")


# ---------------------------------------------------------------------- the step
def grant_source(cfg, lease, conf, key, run_dir):
    """The forwarder's grant_provider: the app renewal (production), or the staging fixture exchange when
    codexPanel.grantFixtureDir names one. None when the app endpoint or the lease identity is unknown."""
    if conf.get("grantFixtureDir"):
        return codex_grant.ExchangeSource(conf["gatewayOrigin"], *codex_grant.fixture_inputs(conf["grantFixtureDir"]))
    url, identity = codex_grant.grant_endpoint(cfg, lease), storage.identity(lease)
    if url is None or identity is None:
        return None
    return codex_grant.AppRenewalSource(url, key, identity, lambda: codex_intent.load_body(run_dir),
                                        ca_file=cfg.get("caFile"), server_name=cfg.get("tlsServerName"))


def socket_path(cfg, lease, boot_id):
    return os.path.join(panel_channel.socket_dir_for(cfg.runDir, lease["computerId"], lease["generation"], boot_id,
                                                     panel_channel.CODEX_AREA), panel_channel.SOCKET_NAME)


def serve(cfg, lease, stop, *, boot_id=None, launcher=None, root=None, grant_provider=None):
    """The `codex-panel` step: tick until `stop` is set; the managed route is OFF on the way out."""
    conf = settings_from_cfg(cfg)
    if conf is None:
        return "codex panel off: this host is not opted in (no codexPanel)"
    if "computerId" not in lease:
        return "codex panel off: not a computer's lease"
    if not conf.get("gatewayOrigin"):
        return "codex panel off: codexPanel has no gatewayOrigin"
    from . import edge as edgemod
    key = edgemod.load_key(cfg)
    boot = boot_id or panel_intent_store.current_boot_id()
    binding = {"computerId": lease["computerId"], "generation": lease["generation"],
               "leaseEpoch": lease["leaseEpoch"], "bootId": boot}
    clock = lambda: int(time.time() * 1000)  # noqa: E731
    gate = codex_intent.gate(codex_intent.stored_source(cfg.runDir), lambda: key, binding, clock,
                             codex_intent.state_dir(cfg))
    grants = grant_provider or grant_source(cfg, lease, conf, key, cfg.runDir)
    if grants is None:
        return "codex panel off: no app endpoint for grant renewal"
    computer_id, generation = lease["computerId"], lease["generation"]
    netns = panel_runtime.netns_up(codex_launch.RUNTIME_NETNS)
    if launcher is None:
        launcher = panel_runtime.launcher(cfg, lease, root=root or panel_runtime.production_root(cfg), netns=netns,
                                          memory_mib=conf["memoryMiB"], pids_limit=conf["pidsLimit"],
                                          profile=codex_launch.RUNTIME)
    catalog = codex_home.CatalogCache()
    svc = CodexPanelService(binding, conf, gate=gate, grant_provider=grants, upstream=conf["gatewayOrigin"],
                            home=codex_launch.home_dir(cfg, computer_id, generation), netns_path=netns,
                            namespaces=lambda: panel_service.container_namespaces(cfg),
                            catalog_source=lambda models: catalog.catalog(
                                vendor_codex.vendor_binary(cfg, computer_id, generation), models),
                            guest_ready=lambda: vendor_codex.guest_ready(cfg, computer_id, generation),
                            socket_path=socket_path(cfg, lease, boot), launcher=launcher)
    # An unclean stop skipped the OFF path: no stale socket, container or bundle survives it (Codex's own only).
    try:
        reaped = panel_runtime.reap_stale(cfg, profile=codex_launch.RUNTIME)
        if svc.clear_socket() or reaped:
            _log(f"startup: cleared a stale socket or {len(reaped)} leftover launch(es)")
    except (Refused, OSError, subprocess.SubprocessError) as e:
        _log(f"startup cleanup refused: {getattr(e, 'code', type(e).__name__)}")
    try:
        while True:
            try:
                svc.tick()
            except (Refused, OSError) as e:
                _log(f"tick refused: {getattr(e, 'code', type(e).__name__)}")
            if stop.wait(conf["intervalSeconds"]):
                break
    finally:
        svc.stop()
        panel_runtime.netns_down(codex_launch.RUNTIME_NETNS)
    return "codex panel stopped"
