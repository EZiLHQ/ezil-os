"""Every long-lived host unit restarts after a crash, bounded, and never restarts a refusal.

A long-lived step that dies (an OOM kill, an uncaught socket error) with no Restart= stays
dead while EC2 still reports the instance running, so the app never notices and the computer
is unusable until replaced (Codex review 4277613539, ezil-edge.service). Units are read from
systemd/ as shipped; the steps that honour runDir/stopping are exercised through cli.step.
"""
import glob
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SYSTEMD = os.path.join(HERE, "..", "systemd")
sys.path.insert(0, os.path.join(HERE, "..", "lib"))

from ezil_host import canary, cli, config, desktop, guard, tunnel  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402


def read_unit(path):
    sections, current = {}, None
    with open(path) as f:
        for raw in f:
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("[") and line.endswith("]"):
                current = sections.setdefault(line[1:-1], {})
                continue
            key, _, value = line.partition("=")
            current.setdefault(key.strip(), []).append(value.strip())
    return sections


UNITS = {os.path.basename(p)[: -len(".service")]: read_unit(p) for p in sorted(glob.glob(os.path.join(SYSTEMD, "*.service")))}
# Long-lived = a process systemd keeps running (not a oneshot boot step).
LONG_LIVED = sorted(n for n, u in UNITS.items() if u["Service"].get("Type", ["simple"])[-1] == "simple")


def one(unit, section, key):
    values = unit.get(section, {}).get(key, [])
    return values[-1] if values else None


class UnitPolicy(unittest.TestCase):
    def test_the_long_lived_units_are_the_ones_we_reason_about(self):
        # A new long-lived unit must be added here on purpose, and so get this policy.
        self.assertEqual(LONG_LIVED, ["ezil-agent", "ezil-cloudflared", "ezil-desktop", "ezil-edge"])

    def test_every_long_lived_unit_restarts_after_a_crash_bounded(self):
        for name in LONG_LIVED:
            u = UNITS[name]
            with self.subTest(unit=name):
                self.assertIn(one(u, "Service", "Restart"), ("on-failure", "always"), "a crash must be restarted")
                self.assertGreater(int(one(u, "Service", "RestartSec") or 0), 0, "restarts are spaced")
                self.assertGreater(int(one(u, "Unit", "StartLimitIntervalSec") or 0), 0, "restarts are bounded (interval)")
                self.assertGreater(int(one(u, "Unit", "StartLimitBurst") or 0), 0, "restarts are bounded (burst)")

    def test_a_restarted_oneshot_never_fails_its_dependents(self):
        # A oneshot boot step's restart in the default (normal) mode passes through failed, which
        # fails the start job of every unit that Requires= it, for good (ezil-enroll.service).
        restarted = sorted(n for n, u in UNITS.items() if u["Service"].get("Type", ["simple"])[-1] == "oneshot"
                           and one(u, "Service", "Restart") not in (None, "no"))
        self.assertEqual(restarted, ["ezil-guard"], "a new restarted oneshot gets this policy on purpose")
        for name in restarted:
            with self.subTest(unit=name):
                self.assertEqual(one(UNITS[name], "Service", "RestartMode"), "direct")

    def test_units_whose_step_refuses_while_stopping_never_restart_that_refusal(self):
        for step in cli.RESTARTED_STEPS:
            u = UNITS[f"ezil-{step}"]
            with self.subTest(unit=step):
                self.assertIn("2", (one(u, "Service", "RestartPreventExitStatus") or "").split(),
                              "exit 2 (a refusal) must never be restarted, or a restart undoes a stop")


    def test_a_restart_of_the_edge_or_agent_never_reaches_the_tunnel(self):
        # Requires=, BindsTo=, PartOf= and Requisite= carry an explicit stop or restart of the
        # dependency on to the dependent (systemd.unit(5)); PropagatesStopTo= does it from the other
        # side. Incident da062ae8: needrestart restarted the ezil-* units after a library upgrade,
        # the restart reached cloudflared, its SIGTERM wiped the token, and the tunnel stayed dead.
        propagating = ("Requires", "BindsTo", "PartOf", "Requisite")
        for unit, deps in (("ezil-cloudflared", ("ezil-edge.service", "ezil-agent.service")),
                           ("ezil-edge", ("ezil-agent.service",))):
            for key in propagating:
                with self.subTest(unit=unit, key=key):
                    named = " ".join(UNITS[unit]["Unit"].get(key, [])).split()
                    self.assertFalse(set(named) & set(deps), f"{unit} {key}= {named}")
        for unit in ("ezil-edge", "ezil-agent"):
            for key in ("PropagatesStopTo", "PropagatesReloadTo"):
                with self.subTest(unit=unit, key=key):
                    self.assertEqual(UNITS[unit]["Unit"].get(key, []), [])
        # Still pulled in and ordered: the edge before cloudflared, the agent before the edge.
        for unit, dep in (("ezil-cloudflared", "ezil-edge.service"), ("ezil-edge", "ezil-agent.service")):
            with self.subTest(unit=unit, dep=dep):
                self.assertIn(dep, " ".join(UNITS[unit]["Unit"].get("Wants", [])).split())
                self.assertIn(dep, " ".join(UNITS[unit]["Unit"].get("After", [])).split())
        # Enrollment still gates both (fail closed: no credentials, no edge or tunnel).
        for unit in ("ezil-cloudflared", "ezil-edge", "ezil-agent"):
            with self.subTest(unit=unit):
                self.assertIn("ezil-enroll.service", " ".join(UNITS[unit]["Unit"].get("Requires", [])).split())

    def test_cloudflared_edge_and_agent_report_every_stop_without_affecting_it(self):
        for name in ("cloudflared", "edge", "agent"):
            with self.subTest(unit=name):
                self.assertEqual(UNITS[f"ezil-{name}"]["Service"].get("ExecStopPost"),
                                 [f"-/opt/ezil-host/bin/ezil-host-agent canary-unit-stopped {name}"])


class TunnelTokenAcrossRestart(unittest.TestCase):
    """tunnel.supervise's exit: a plain SIGTERM (a unit restart) keeps the token; a fence, a
    foreign-epoch token, or SIGTERM while the host or system is stopping wipes it."""

    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="ezil-tunnel-token-")
        self.addCleanup(shutil.rmtree, self.d, True)
        for sub in ("state", "run"):
            os.makedirs(os.path.join(self.d, sub), mode=0o700)
        self.cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
        self.cfg.update(stateDir=os.path.join(self.d, "state"), runDir=os.path.join(self.d, "run"),
                        cloudflaredBin="/nonexistent/cloudflared", canaryConsole=True)
        self.lease = {"generation": 1, "leaseEpoch": 2}
        self.tok = os.path.join(self.cfg.stateDir, "tunnel.json")
        writer = mock.patch.object(canary, "_write_console")
        self.writer = writer.start()
        self.addCleanup(writer.stop)
        self.state = mock.patch.object(tunnel, "SYSTEM_STATE_CMD", ("/bin/echo", "running"))
        self.state.start()
        self.addCleanup(self.state.stop)

    def token(self, epoch=2):
        with open(self.tok, "w") as f:
            json.dump({"token": "synthetic-token-DO-NOT-PRINT", "generation": 1, "leaseEpoch": epoch}, f)

    def popen(self, on_cloudflared):
        """Fake only the cloudflared child; systemctl (system_state) runs for real."""
        real = subprocess.Popen
        return mock.patch.object(tunnel.subprocess, "Popen", side_effect=lambda argv, *a, **k: (
            on_cloudflared(argv, k.get("env")) if argv[0] == self.cfg.cloudflaredBin else real(argv, *a, **k)))

    def run_supervisor(self, before_exit=None, sigterm=True):
        """Run the real supervise loop with a fake cloudflared child; deliver SIGTERM through the
        handler supervise installs (signal.signal is captured: the test runs off the main thread)."""
        handlers, logs = {}, []

        class Child:
            returncode = None
            def poll(self): return self.returncode
            def terminate(self): self.returncode = -15
            def wait(self, *_): return self.returncode
            def kill(self): self.returncode = -9

        def stop_soon():
            if before_exit:
                before_exit()
            if sigterm:
                handlers[tunnel.signal.SIGTERM]()
        def child(*_):
            threading.Timer(0.05, stop_soon).start()
            return Child()
        with mock.patch.object(tunnel.signal, "signal", side_effect=lambda s, h: handlers.__setitem__(s, h)), \
             self.popen(child):
            reason, _ = tunnel.supervise(self.cfg, self.lease, poll=0.01, log=logs.append)
        return reason, logs

    def last_unit_stop(self):
        line = self.writer.call_args_list[-1].args[0]
        self.assertLessEqual(len(line), 512)
        return json.loads(line[len(canary.PREFIX):])

    def test_a_plain_sigterm_keeps_the_token(self):
        self.token()
        reason, logs = self.run_supervisor()
        self.assertEqual(reason, "sigterm")
        self.assertTrue(os.path.exists(self.tok))
        self.assertEqual(logs[-1], "cloudflared stopped (sigterm); token wiped=False")
        self.assertEqual(self.last_unit_stop(), {"v": 1, "event": "unit_stop", "unit": "cloudflared",
                                                 "source": "process", "reason": "sigterm", "tokenKept": True})

    def test_sigterm_while_the_host_is_stopping_wipes_the_token(self):
        for marker in (desktop.STOPPING, tunnel.SHUTDOWN_PENDING):
            with self.subTest(marker=marker):
                self.token()
                path = os.path.join(self.cfg.runDir, marker)
                reason, logs = self.run_supervisor(before_exit=lambda: open(path, "w").close())
                os.unlink(path)
                self.assertEqual(reason, "sigterm")
                self.assertFalse(os.path.exists(self.tok))
                self.assertEqual(logs[-1], "cloudflared stopped (sigterm); token wiped=True")
                self.assertIs(self.last_unit_stop()["tokenKept"], False)

    def test_a_fence_wipes_the_token_even_when_sigterm_wins_the_race(self):
        for sigterm in (False, True):
            with self.subTest(sigterm=sigterm):
                self.token()
                reason, _ = self.run_supervisor(before_exit=lambda: tunnel.fence(self.cfg, "test"), sigterm=sigterm)
                os.unlink(tunnel.fence_path(self.cfg))
                self.assertEqual(reason, "sigterm" if sigterm else "fence")
                self.assertFalse(os.path.exists(self.tok))

    def test_a_token_from_another_epoch_is_wiped_and_never_used(self):
        self.token(epoch=1)
        with mock.patch.object(tunnel.signal, "signal"), self.popen(mock.Mock(side_effect=AssertionError("started"))):
            reason, _ = tunnel.supervise(self.cfg, self.lease, poll=0.01, log=lambda _: None)
        self.assertEqual(reason, "token_epoch_mismatch")
        self.assertFalse(os.path.exists(self.tok))

    def test_system_state_decides_only_stopping(self):
        for answer, wiped in (("stopping", True), ("running", False), ("degraded", False),
                              ("garbage", False), ("", False)):
            with self.subTest(answer=answer), mock.patch.object(tunnel, "SYSTEM_STATE_CMD", ("/bin/echo", answer)):
                self.token()
                self.run_supervisor()
                self.assertEqual(os.path.exists(self.tok), not wiped)

    def test_an_unreadable_system_state_keeps_the_token(self):
        with open(os.path.join(self.d, "hang.sh"), "w") as f:
            f.write("#!/bin/sh\nexec sleep 30\n")
        os.chmod(os.path.join(self.d, "hang.sh"), 0o700)
        for cmd in (("/nonexistent/systemctl", "is-system-running"), ("/bin/false",)):
            with self.subTest(cmd=cmd), mock.patch.object(tunnel, "SYSTEM_STATE_CMD", cmd):
                self.assertEqual(tunnel.system_state(), "unknown")
                self.token()
                self.run_supervisor()
                self.assertTrue(os.path.exists(self.tok))
        with mock.patch.object(tunnel, "SYSTEM_STATE_CMD", (os.path.join(self.d, "hang.sh"),)):
            self.assertEqual(tunnel.system_state(timeout=0.2), "unknown")

    def test_an_exception_keeps_the_token(self):
        self.token()
        with mock.patch.object(tunnel.signal, "signal"), self.popen(mock.Mock(side_effect=OSError("synthetic"))):
            with self.assertRaises(OSError):
                tunnel.supervise(self.cfg, self.lease, poll=0.01, log=lambda _: None)
        self.assertTrue(os.path.exists(self.tok))
        self.assertEqual(self.last_unit_stop()["reason"], "error")

    def test_the_restarted_supervisor_runs_with_the_kept_token(self):
        self.token()
        self.run_supervisor()
        envs = []
        def child(argv, env):
            envs.append(env)
            raise OSError("synthetic: stop after the start")
        with mock.patch.object(tunnel.signal, "signal"), self.popen(child):
            with self.assertRaises(OSError):
                tunnel.supervise(self.cfg, self.lease, poll=0.01, log=lambda _: None)
        self.assertEqual(envs[0]["TUNNEL_TOKEN"], "synthetic-token-DO-NOT-PRINT")
        output = b"".join(c.args[0] for c in self.writer.call_args_list)
        self.assertNotIn(b"synthetic-token", output)


class StepsRefuseWhileStopping(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.mkdtemp(prefix="ezil-unit-policy-")
        self.addCleanup(shutil.rmtree, self.d, True)
        for sub in ("state", "run", "data"):
            os.makedirs(os.path.join(self.d, sub), mode=0o700)
        self.cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
        self.cfg.update(stateDir=os.path.join(self.d, "state"), runDir=os.path.join(self.d, "run"),
                        dataMount=os.path.join(self.d, "data"))
        lease = {"generation": 1, "leaseEpoch": 2}
        for f in ("lease.json", "guard-ok"):
            with open(os.path.join(self.cfg.runDir, f), "w") as fh:
                json.dump(lease, fh)
        p = mock.patch.object(guard, "require_stamp")
        p.start()
        self.addCleanup(p.stop)

    def stopping(self):
        with open(os.path.join(self.cfg.runDir, desktop.STOPPING), "w") as f:
            f.write("1\n")

    def test_the_edge_refuses_while_stopping_and_never_serves(self):
        self.stopping()
        from ezil_host import edge as edgemod
        with mock.patch.object(edgemod, "Edge") as edge, mock.patch.object(edgemod, "load_key", return_value=b"k" * 32):
            with self.assertRaises(Refused) as e:
                cli.step(self.cfg, "edge")
        self.assertEqual(e.exception.code, "edge_stopping")
        edge.assert_not_called()

    def test_the_cloudflared_supervisor_refuses_while_stopping_and_never_starts(self):
        self.stopping()
        with mock.patch.object(tunnel, "supervise") as sup:
            with self.assertRaises(Refused) as e:
                cli.step(self.cfg, "cloudflared")
        self.assertEqual(e.exception.code, "cloudflared_stopping")
        sup.assert_not_called()

    def test_without_the_marker_both_steps_run(self):
        from ezil_host import edge as edgemod
        with mock.patch.object(edgemod, "Edge") as edge, mock.patch.object(edgemod, "load_key", return_value=b"k" * 32), \
                mock.patch.object(cli.signal, "signal"):
            cli.step(self.cfg, "edge")
        edge.return_value.serve.assert_called_once()
        with mock.patch.object(tunnel, "supervise", return_value=("fence", 0)) as sup:
            self.assertIn("fence", cli.step(self.cfg, "cloudflared"))
        sup.assert_called_once()

    def test_a_refusal_is_exit_2(self):
        self.stopping()
        with mock.patch.object(config, "load", return_value=self.cfg), mock.patch.object(tunnel, "supervise") as sup:
            self.assertEqual(cli.main(["cloudflared"]), 2)
        sup.assert_not_called()


if __name__ == "__main__":
    unittest.main()
