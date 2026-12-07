"""The managed Claude Code panel on an AWS host: the `panel` step (ezil-panel.service).

Composes, for this computer's own desktop, the owner intent (panel_intent; the edge stores it
in runDir, panel_intent_store), the per-boot guest socket (panel_channel), the host-only
forwarder (panel_forwarder, OS proxy upstream) and the isolated CLI runtime (panel_runtime).
The managed route is ON only while ALL of these hold:

  * cfg["claudePanel"] is set: the AMI opts the host in. Without it this step does nothing;
  * the lease is a computer's (computerId), never a pool host's;
  * the stored owner intent verifies NOW for this computer, generation, lease epoch and boot
    under this epoch's control key (IntentGate.current, the check every launch repeats);
  * this boot's OS proxy route (origin and proxy token) has been seen in the relay desktop
    config. The config itself expires (at most 30 min ahead, re-pushed only when an open needs
    it), but the proxy token is per boot (ai-proxy.ts deriveAiProxyToken), so the route is kept
    for the rest of the boot: an expired config never ends a running panel;
  * the host-verified official CLI copy is published for this computer (vendor_cli);
  * the desktop container is running; its init process gives the expected namespaces.

Otherwise it is OFF: there is no socket in the guest's /run/ezil/claude-panel, so the official
extension runs the user's own CLI with the user's own sign-in, unchanged. The optional personal
route and its consent stay the user's.

ON, for one intent operation: the forwarder listens on 127.0.0.1:<forwarderPort> inside the
panel netns, the PanelServer serves the per-boot socket for that operation, and every launch
runs in panel_runtime. The proxy token is read from the desktop config whenever a fresh one is
there (else the one last seen this boot) for every request, and never logged, metered or
written anywhere.

Consent stays bounded: launches, turns and renewal each need the owner's current intent.
  * Budgets: an intent whose session launches or probe launches are used up (IntentGate.
    remaining) counts as OFF for new launches, like an expired one. A live socket that refused
    every launch would trap the user between the managed and the personal route.
  * Drain, not kill: when the route goes OFF while the desktop runs (the intent expired, was
    used up or no longer verifies), the server stops accepting first, so the socket leaves the
    guest and new launches get the user's own CLI. Running sessions are not killed: while the
    intent still authorizes them (a used-up one inside its window) their turns go on. Once it
    does not, the forwarder admits no new request (the panel shows the inline EZiL line,
    panel_forwarder.INLINE_REFUSALS), but a stream already admitted finishes. The sessions are
    then kept, idle and unable to reach a model, for RENEW_WINDOW_MS, and ended after it once
    nothing is in flight (at most IN_FLIGHT_MAX_MS later). They also end when their CLIs all
    exit. A stopped desktop ends everything at once.
  * Renewal is a deliberate owner action: another "Open Claude Code with EZiL" in EZiL OS
    issues a NEW operation. Nothing renews by itself. For the same proxy origin and models,
    the running server and forwarder are rebound to the new operation in place (PanelServer.
    rebind, Forwarder.rebind): running sessions continue under it, later launches count
    against its fresh budget, and a draining panel serves the socket again. Different models
    or origin restart both (the forwarder's port is bound once in the netns).
  * Remaining gate: the store keeps one current intent and the service reads it every
    intervalSeconds, so for up to one interval after a renewal is stored, requests and launches
    of the old operation are refused (inline). Nothing is consumed by that refusal.

OFF also means no socket after an unclean stop. A SIGKILL or OOM kill of this step skips the
OFF path and leaves panel.sock in the guest's directory with nothing listening. The wrapper
relays to any socket it sees, so the guest would get "not reachable" instead of its own CLI.
So at startup (serve) a leftover socket is unlinked and the launches' leftover runc containers
and bundles are reaped (panel_runtime.reap_stale), and every tick that ends OFF unlinks the
socket again. Only a socket is ever removed; the directory stays, because it is the bind source
already mounted into the running desktop.
"""
import json
import os
import stat
import subprocess
import sys
import threading
import time

from . import desktop, panel_channel, panel_forwarder, panel_intent, panel_intent_store, panel_runtime, vendor_cli
from .fsops import Refused

# The forwarder refuses a credential within 5 s of its expiry; the per-boot proxy token has none
# of its own, so each request gets a rolling minute.
ROUTE_GRANT_MS = 60_000
# Draining sessions whose intent no longer authorizes them wait this long for a deliberate
# renewal (no model call is possible meanwhile), then end once nothing is in flight...
RENEW_WINDOW_MS = 600_000
# ...or at most this much later if an admitted stream is still running (the forwarder's read
# timeout bounds an idle one).
IN_FLIGHT_MAX_MS = 300_000

# maxTokens is ONE ceiling for both panel models: the forwarder refuses a request above it (never
# rewrites one), and the CLI is told it (CLAUDE_CODE_MAX_OUTPUT_TOKENS), so the stock panel's
# requests (128000 unbounded) fit. 32000 = the lower of the staging pair's Gateway output caps
# (EZiL AI Gateway d4047f1 scripts/os-staging/sql/52_bedrock_claude_registry_staging.sql: Sonnet 5.5
# 64000, Haiku 5.5 32000).
DEFAULTS = {"forwarderPort": 8787, "maxTokens": 32000, "memoryMiB": panel_runtime.DEFAULT_MEMORY_MIB,
            "pidsLimit": panel_runtime.DEFAULT_PIDS, "intervalSeconds": 5}
OS_PROXY_SUFFIX = "/ai/v1"


def settings(cfg):
    """The host's claudePanel settings with defaults, or None when the host is not opted in."""
    c = cfg.get("claudePanel")
    if not isinstance(c, dict):
        return None
    out = dict(DEFAULTS)
    for k, v in c.items():
        if k not in DEFAULTS or type(v) is not int or v <= 0:
            raise Refused("panel_settings_invalid", k)
        out[k] = v
    if out["forwarderPort"] > 65535:
        raise Refused("panel_settings_invalid", "forwarderPort")
    return out


def os_proxy_route(cfg, now_ms):
    """(origin, proxyToken, expiresAt ms) of this boot's EZiL OS AI proxy from the stored relay
    desktop config (already validated there: an aws-8443-guac https origin, 64-hex token), or None."""
    c = desktop.read_desktop_config(cfg, now_ms)
    ai = c.get("ai") if c else None
    if not ai or not ai["baseUrl"].endswith(OS_PROXY_SUFFIX):
        return None
    return ai["baseUrl"][: -len(OS_PROXY_SUFFIX)], ai["proxyToken"], c["expiresAt"]


def cli_published(cfg, lease):
    """True when this computer's verified CLI copy is in place: a root-owned regular 0755 file in
    the vendor_cli store. Its digest was checked when vendor_cli published it on the host root
    volume; re-hashing ~200 MB every tick would buy nothing."""
    try:
        st = os.stat(os.path.join(vendor_cli.store_dir(cfg, lease["computerId"], lease["generation"]), vendor_cli.MEMBER),
                     follow_symlinks=False)
    except (OSError, Refused):
        return False
    return stat.S_ISREG(st.st_mode) and st.st_uid == os.geteuid() and stat.S_IMODE(st.st_mode) == 0o755


def container_namespaces(cfg):
    """The running desktop's {'pid', 'mnt'} namespaces, read from its init (runc state), or None."""
    r = desktop.runc(cfg, "state", cfg.containerId, capture_output=True, text=True)
    if r.returncode != 0:
        return None
    try:
        doc = json.loads(r.stdout)
    except ValueError:
        return None
    pid = doc.get("pid")
    if doc.get("status") != "running" or type(pid) is not int or pid <= 1:
        return None
    try:
        return panel_channel.namespaces_of(pid)
    except OSError:
        return None


def clear_stale_socket(path):
    """True when a leftover socket at `path` was unlinked, False when there is none. Anything
    else at that path is Refused and left alone (PanelServer.start's rule). Never the directory."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return False
    if not stat.S_ISSOCK(st.st_mode):
        raise Refused("panel_socket_path_taken")
    os.unlink(path)
    return True


def _log(msg):
    print(f"panel: {msg}", file=sys.stderr, flush=True)


def _meter(rec):
    # Metering evidence, not settlement (the OS proxy and the Gateway settle). Never the token.
    print("panel-meter: " + json.dumps(rec, sort_keys=True), file=sys.stderr, flush=True)


class PanelService:
    def __init__(self, cfg, lease, conf, *, key, boot_id, launcher, netns_path, namespaces=None,
                 clock_ms=lambda: int(time.time() * 1000), route=None, log=_log, meter=_meter,
                 forwarder_timeouts=(10.0, 300.0), listen=panel_runtime.listen_in_netns,
                 live_boot_id=panel_channel.current_boot_id, cli_ready=None):
        self.cfg, self.lease, self.conf = cfg, lease, conf
        self.binding = {"computerId": lease["computerId"], "generation": lease["generation"],
                        "leaseEpoch": lease["leaseEpoch"], "bootId": boot_id}
        self.clock_ms, self.log, self.meter = clock_ms, log, meter
        self.namespaces = namespaces or (lambda: container_namespaces(cfg))
        self.route = route or (lambda: os_proxy_route(cfg, clock_ms()))
        self.cli_ready = cli_ready or (lambda: cli_published(cfg, lease))
        self._route_seen = None
        self.launcher, self.netns_path, self.listen, self.live_boot_id = launcher, netns_path, listen, live_boot_id
        self.forwarder_timeouts = forwarder_timeouts
        self.gate = panel_intent.IntentGate(panel_intent_store.stored_source(cfg.runDir), lambda: key, self.binding,
                                            clock_ms, os.path.join(cfg.stateDir, "claude-panel"))
        self.active = None
        self._lock = threading.Lock()

    def socket_path(self):
        return os.path.join(panel_channel.socket_dir_for(self.cfg.runDir, self.binding["computerId"],
                                                         self.binding["generation"], self.binding["bootId"]),
                            panel_channel.SOCKET_NAME)

    def current_route(self):
        """(origin, proxy token): the relay config's when it is fresh, else the one last seen this
        boot (the token is per boot; only the config expires), else None."""
        route = self.route()
        if route is not None:
            self._route_seen = (route[0], route[1])
        return self._route_seen

    def desired(self):
        """(intent, proxy origin) when every ON condition holds and the intent can still admit
        a panel open (session and probe launches left), else None."""
        intent = self.gate.current()
        if intent is None or 0 in self.gate.remaining(intent):
            return None
        route = self.current_route()
        if route is None or not self.cli_ready() or self.namespaces() is None:
            return None
        return intent, route[0]

    @staticmethod
    def _key(want):
        """What a renewal keeps: the proxy origin and the two models (not the operation)."""
        intent, origin = want
        return origin, intent["models"]["foreground"], intent["models"]["small"]

    def tick(self):
        """True while the socket is served (ON for new launches)."""
        with self._lock:
            want = self.desired()
            a = self.active
            if a is not None:
                if want is not None and a["key"] == self._key(want):
                    if a["operationId"] != want[0]["operationId"]:
                        self._rebind(want[0])
                    if not a["server"].accepting:
                        a["server"].start()
                        self.log(f"accepting again operation={a['operationId']}")
                elif want is not None:
                    self._off("changed")
                elif self.namespaces() is None:
                    self._off("desktop_stopped")
                else:
                    self._drain()
            if want is not None and self.active is None:
                self._on(*want)
            if self.active is None or not self.active["server"].accepting:
                self.clear_socket()
            return self.active is not None and self.active["server"].accepting

    def clear_socket(self):
        """OFF: no socket in the guest's directory, even one an unclean stop left behind."""
        return clear_stale_socket(self.socket_path())

    def stop(self):
        with self._lock:
            if self.active is not None:
                self._off("stopping")

    def _grant(self):
        route = self.current_route()
        return None if route is None else (route[1], self.clock_ms() + ROUTE_GRANT_MS)

    def _on(self, intent, origin):
        b = self.binding
        models = (intent["models"]["foreground"], intent["models"]["small"])
        port = self.conf["forwarderPort"]
        fsession = panel_intent.forwarder_session(intent, self.conf["maxTokens"])
        connect_timeout, read_timeout = self.forwarder_timeouts
        forwarder = panel_forwarder.Forwarder(origin, self._grant, fsession, self.meter,
                                              authorized=panel_intent.forwarder_authorization(self.gate, fsession),
                                              clock=self.clock_ms, connect_timeout=connect_timeout,
                                              read_timeout=read_timeout, upstream_kind=panel_forwarder.OS_PROXY)
        listener = self.listen(self.netns_path, port)
        threading.Thread(target=forwarder.serve_forever, args=(listener,), name="panel-forwarder", daemon=True).start()
        deadline = time.monotonic() + 5
        while forwarder.server is None and time.monotonic() < deadline:
            time.sleep(0.01)
        session = panel_runtime.panel_session(b["computerId"], b["generation"], b["bootId"], models,
                                              f"http://127.0.0.1:{port}", models[0], models[1], self.conf["maxTokens"])
        try:
            server = panel_channel.PanelServer(self.socket_path(), session, self.namespaces_strict, self.launcher,
                                               intent_gate=self.gate, operation_id=intent["operationId"],
                                               boot_id=self.live_boot_id).start()
        except Exception:
            self._shutdown_forwarder(forwarder, listener)
            raise
        self.active = {"key": self._key((intent, origin)), "operationId": intent["operationId"], "server": server,
                       "forwarder": forwarder, "listener": listener, "endedAt": None}
        self.log(f"on operation={intent['operationId']} notAfter={intent['notAfter']}")

    def _rebind(self, intent):
        """A deliberate renewal (a new operation for the same origin and models)."""
        a, op = self.active, intent["operationId"]
        a["server"].rebind(op)
        a["forwarder"].rebind(op)
        a["operationId"], a["endedAt"] = op, None
        self.log(f"renewed operation={op} notAfter={intent['notAfter']}: running sessions continue")

    def _drain(self):
        """OFF for new launches while the desktop runs: see the module docstring."""
        a, now = self.active, self.clock_ms()
        if a["server"].accepting:
            a["server"].stop_accepting()
            self.log(f"draining operation={a['operationId']}: no new launches")
        if a["server"].active == 0:
            self._off("drained")
            return
        if a["forwarder"].is_authorized():
            a["endedAt"] = None
            return
        if a["endedAt"] is None:
            a["endedAt"] = now
            self.log(f"intent ended operation={a['operationId']}: no new requests; sessions kept for renewal")
        waited = now - a["endedAt"]
        if waited >= RENEW_WINDOW_MS + IN_FLIGHT_MAX_MS or (waited >= RENEW_WINDOW_MS and not a["forwarder"].in_flight()):
            self._off("not renewed")

    def namespaces_strict(self):
        ns = self.namespaces()
        if ns is None:
            raise Refused("panel_desktop_not_running")
        return ns

    @staticmethod
    def _shutdown_forwarder(forwarder, listener):
        if forwarder.server is not None:
            forwarder.shutdown()
        else:
            listener.close()

    def _off(self, why):
        a, self.active = self.active, None
        a["server"].close()
        self._shutdown_forwarder(a["forwarder"], a["listener"])
        self.log(f"off ({why})")


def serve(cfg, lease, stop, *, boot_id=None, launcher=None, root=None):
    """The `panel` step: tick until `stop` is set; the managed route is OFF on the way out."""
    conf = settings(cfg)
    if conf is None:
        return "panel off: this host is not opted in (no claudePanel)"
    if "computerId" not in lease:
        return "panel off: not a computer's lease"
    from . import edge as edgemod
    netns = panel_runtime.netns_up()
    if launcher is None:
        launcher = panel_runtime.launcher(cfg, lease, root=root or panel_runtime.production_root(cfg), netns=netns,
                                          memory_mib=conf["memoryMiB"], pids_limit=conf["pidsLimit"])
    svc = PanelService(cfg, lease, conf, key=edgemod.load_key(cfg),
                       boot_id=boot_id or panel_intent_store.current_boot_id(), launcher=launcher, netns_path=netns)
    # An unclean stop skipped the OFF path: no stale socket, container or bundle survives it.
    try:
        reaped = panel_runtime.reap_stale(cfg)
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
        panel_runtime.netns_down()
    return "panel stopped"
