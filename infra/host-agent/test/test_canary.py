"""Unprivileged canary tests; synthetic data only, no EC2 or real console access."""
import hashlib
import json
import subprocess
import os
from pathlib import Path
import stat
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / "lib"))
from ezil_host import agent, canary, cli, config, desktop, guard  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402


class Canary(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cfg = config.Config(json.loads(json.dumps(config.DEFAULTS)))
        self.cfg.update(canaryConsole=True, runDir=str(self.root / "run"),
                        dataMount=str(self.root / "data"), stateDir=str(self.root / "state"))
        self.home = Path(desktop.merged(self.cfg)) / "root"
        self.home.mkdir(parents=True)
        Path(self.cfg.dataMount).mkdir()
        writer = mock.patch.object(canary, "_write_console")
        self.writer = writer.start()
        self.addCleanup(writer.stop)

    def records(self):
        records = []
        for call in self.writer.call_args_list:
            line = call.args[0]
            self.assertLessEqual(len(line), 512)
            self.assertTrue(line.startswith(canary.PREFIX.encode()))
            self.assertEqual(line.count(b"\n"), 1)
            self.assertTrue(line.endswith(b"\n"))
            records.append(json.loads(line[len(canary.PREFIX):]))
        return records

    def document(self, name, value):
        (Path(self.cfg.dataMount) / name).write_text(json.dumps(value))

    def test_default_off_and_only_boolean_true_enables(self):
        self.assertIs(config.DEFAULTS["canaryConsole"], False)
        for value in (None, False, 0, 1, "true", "false"):
            with self.subTest(value=value):
                self.cfg["canaryConsole"] = value
                with mock.patch.object(canary.os, "open", side_effect=AssertionError("unexpected IO")), \
                     mock.patch.object(desktop, "runc", side_effect=AssertionError("unexpected runc")):
                    canary.guard_result(self.cfg, "ok")
                    canary.probe(self.cfg, "boot")
                    canary.desktop_started(self.cfg)
                    canary.stopped(self.cfg, "clean")
                    canary.unit_stop(self.cfg, "cloudflared", "process", "sigterm", token_kept=True)
                    canary.unit_stop(self.cfg, "edge", "systemd", service={"SERVICE_RESULT": "signal"})
        self.writer.assert_not_called()

    def test_guard_uses_committed_marker_and_projects_last_stop(self):
        self.document(guard.MARKER, {"generation": 4, "leaseEpoch": 9})
        self.document(desktop.STOP_RECORD, {"outcome": "killed", "reason": "private",
                                           "at": 123, "generation": 3, "leaseEpoch": 8})
        with mock.patch.object(guard, "_run_guard", return_value="ok quarantined=private"):
            self.assertEqual(guard.run_guard(self.cfg, {}), "ok quarantined=private")
        self.assertEqual(self.records(), [{"v": 1, "event": "guard", "result": "ok",
                                          "generation": 4, "leaseEpoch": 9,
                                          "lastStop": {"outcome": "killed", "at": 123,
                                                       "generation": 3, "leaseEpoch": 8}}])

    def test_guard_failure_is_reported_without_reading_unmounted_data(self):
        for error, result in ((Refused("private", "private"), "refused"),
                              (OSError("private"), "error"), (SystemExit("private"), "error")):
            with self.subTest(result=result), \
                 mock.patch.object(guard, "_run_guard", side_effect=error), \
                 mock.patch.object(canary.os, "open", side_effect=AssertionError("unmounted data")):
                with self.assertRaises(type(error)):
                    guard.run_guard(self.cfg, {})
                self.assertEqual(self.records()[-1]["result"], result)
                self.assertIsNone(self.records()[-1]["generation"])

    def test_probe_round_trip_and_missing_files_are_not_repaired(self):
        canary.probe(self.cfg, "boot")
        missing = self.records()[-1]
        self.assertEqual(missing["sentinel"], "missing")
        self.assertIsNone(missing["sentinelSha256"])
        self.assertEqual(missing["history"], "missing")
        self.assertIsNone(missing["historyLines"])
        self.assertEqual(list(self.home.iterdir()), [])
        body = b"public persistence fixture\n"
        (self.home / canary.SENTINEL).write_bytes(body)
        (self.home / ".bash_history").write_bytes(b"echo public\n" + canary.HISTORY_MARKER + b"\nlast")
        canary.probe(self.cfg, "shutdown")
        # Fresh configuration, same persisted bytes; real EBS cold boot is an integration check.
        canary.probe(config.Config(dict(self.cfg)), "boot")
        before, after = self.records()[-2:]
        self.assertEqual(before["sentinelSha256"], hashlib.sha256(body).hexdigest())
        self.assertEqual(before["historyLines"], 3)
        self.assertIs(before["historyMarker"], True)
        before.pop("phase")
        after.pop("phase")
        self.assertEqual(before, after)

    def test_history_empty_trailing_newline_and_exact_marker(self):
        for raw, count, marker in ((b"", 0, False), (b"\n", 1, False),
                                    (canary.HISTORY_MARKER + b"\n", 1, True),
                                    (canary.HISTORY_MARKER + b"-suffix\n", 1, False)):
            with self.subTest(raw=raw):
                (self.home / ".bash_history").write_bytes(raw)
                canary.probe(self.cfg, "boot")
                self.assertEqual(self.records()[-1]["historyLines"], count)
                self.assertIs(self.records()[-1]["historyMarker"], marker)

    def test_hostile_files_are_unreadable_and_never_opened(self):
        target = self.root / "public-fixture"
        target.write_bytes(b"fixture")
        for kind in ("symlink", "fifo", "directory", "oversize"):
            path = self.home / canary.SENTINEL
            with self.subTest(kind=kind):
                if kind == "symlink":
                    path.symlink_to(target)
                elif kind == "fifo":
                    os.mkfifo(path)
                elif kind == "directory":
                    path.mkdir()
                else:
                    path.write_bytes(b"x" * (canary.SENTINEL_LIMIT + 1))
                with mock.patch.object(canary, "read_regular_at", side_effect=AssertionError("unsafe read")):
                    canary.probe(self.cfg, "boot")
                self.assertEqual(self.records()[-1]["sentinel"], "unreadable")
                path.rmdir() if kind == "directory" else path.unlink()
        self.home.rmdir()
        self.home.symlink_to(self.root, target_is_directory=True)
        canary.probe(self.cfg, "boot")
        self.assertEqual(self.records()[-1]["history"], "unreadable")

    def test_malformed_metadata_and_oversize_history(self):
        (Path(self.cfg.dataMount) / guard.MARKER).write_bytes(b"{")
        self.document(desktop.STOP_RECORD, ["invalid"])
        canary.guard_result(self.cfg, "ok")
        self.assertIsNone(self.records()[-1]["leaseEpoch"])
        self.assertEqual(self.records()[-1]["lastStop"]["outcome"], "unreadable")
        (self.home / ".bash_history").write_bytes(b"x" * (canary.HISTORY_LIMIT + 1))
        canary.probe(self.cfg, "shutdown")
        self.assertEqual(self.records()[-1]["history"], "unreadable")
        self.assertIsNone(self.records()[-1]["historyMarker"])

    def test_no_secret_ever_reaches_console_writer(self):
        secrets = {"nonce": "synthetic-nonce-DO-NOT-PRINT",
                   "tunnelToken": "synthetic-token-DO-NOT-PRINT",
                   "controlKey": "synthetic-control-DO-NOT-PRINT"}
        payload = "\n".join(secrets.values())
        self.cfg.update(secrets)
        self.document(guard.MARKER, {**secrets, "generation": payload, "leaseEpoch": True})
        self.document(desktop.STOP_RECORD, {**secrets, "reason": payload,
                                           "outcome": payload, "at": payload,
                                           "generation": 1 << 200, "leaseEpoch": payload})
        (self.home / canary.SENTINEL).write_text(payload)
        (self.home / ".bash_history").write_text(payload)
        canary.guard_result(self.cfg, "ok quarantined=" + payload)
        canary.guard_result(self.cfg, payload)
        canary.probe(self.cfg, "boot")
        canary.stopped(self.cfg, payload, source=payload, quiesce_ok=payload)
        with mock.patch.object(desktop, "runc", return_value=SimpleNamespace(
                returncode=0, stdout=json.dumps({"status": "running", **secrets}))):
            canary.desktop_started(self.cfg, wait_seconds=0)
        canary.unit_stop(self.cfg, payload, payload, payload, token_kept=payload, system_state=payload,
                         service={**secrets, "SERVICE_RESULT": payload, "EXIT_CODE": payload, "EXIT_STATUS": payload})
        output = b"".join(c.args[0] for c in self.writer.call_args_list)
        for key, secret in secrets.items():
            self.assertNotIn(key.encode(), output)
            self.assertNotIn(secret.encode(), output)
        self.assertEqual(len(self.records()), 6)

    def test_console_failure_is_best_effort(self):
        self.writer.side_effect = OSError("synthetic secret must not be logged")
        with mock.patch("builtins.print") as log:
            canary.probe(self.cfg, "boot")
            canary.guard_result(self.cfg, "error")
            canary.stopped(self.cfg, "clean")
        log.assert_not_called()

    def test_desktop_requires_observed_running_state(self):
        for state, expected in (("created", "unconfirmed"), ("running", "started")):
            with mock.patch.object(desktop, "runc", return_value=SimpleNamespace(
                    returncode=0, stdout=json.dumps({"status": state}))):
                canary.desktop_started(self.cfg, wait_seconds=0)
            self.assertEqual(self.records()[-1]["result"], expected)

    def test_foreground_hook_needs_no_lease_or_enrollment(self):
        unit = (HERE.parent / "systemd" / "ezil-desktop.service").read_text()
        self.assertIn("ExecStartPost=/opt/ezil-host/bin/ezil-host-agent canary-desktop-started", unit)
        with mock.patch.object(config, "load", return_value=self.cfg), \
             mock.patch.object(cli, "_lease", side_effect=AssertionError("lease read")), \
             mock.patch.object(desktop, "runc", return_value=SimpleNamespace(
                 returncode=0, stdout='{"status":"running"}')):
            self.assertEqual(cli.main(["canary-desktop-started"]), 0)
        self.assertEqual(self.records()[-1]["result"], "started")

    def test_unit_stop_projects_enums_only(self):
        canary.unit_stop(self.cfg, "cloudflared", "process", "sigterm", token_kept=True)
        canary.unit_stop(self.cfg, "edge", "refusal", "edge_stopping", token_kept=False)
        canary.unit_stop(self.cfg, "agent", "refusal", "a_new_refusal_code", token_kept="yes")
        canary.unit_stop(self.cfg, "desktop", "elsewhere", None)
        self.assertEqual(self.records(), [
            {"v": 1, "event": "unit_stop", "unit": "cloudflared", "source": "process", "reason": "sigterm", "tokenKept": True},
            {"v": 1, "event": "unit_stop", "unit": "edge", "source": "refusal", "reason": "edge_stopping", "tokenKept": False},
            {"v": 1, "event": "unit_stop", "unit": "agent", "source": "refusal", "reason": "other", "tokenKept": None},
            {"v": 1, "event": "unit_stop", "unit": "unknown", "source": "unknown", "reason": None, "tokenKept": None}])

    def test_unit_stop_from_systemd_covers_signals_and_oom(self):
        with mock.patch.object(canary, "_uptime", return_value=86400):
            for env, result, code, status in (
                    ({"SERVICE_RESULT": "success", "EXIT_CODE": "exited", "EXIT_STATUS": "0"}, "success", "exited", 0),
                    ({"SERVICE_RESULT": "exit-code", "EXIT_CODE": "exited", "EXIT_STATUS": "2"}, "exit-code", "exited", 2),
                    ({"SERVICE_RESULT": "signal", "EXIT_CODE": "killed", "EXIT_STATUS": "KILL"}, "signal", "killed", "KILL"),
                    ({"SERVICE_RESULT": "oom-kill", "EXIT_CODE": "killed", "EXIT_STATUS": "KILL"}, "oom-kill", "killed", "KILL"),
                    ({"SERVICE_RESULT": "x", "EXIT_CODE": "y", "EXIT_STATUS": "256"}, None, None, None),
                    ({}, None, None, None)):
                with self.subTest(env=env):
                    canary.unit_stop(self.cfg, "cloudflared", "systemd", token_kept=True, system_state="running", service=env)
                    self.assertEqual(self.records()[-1], {
                        "v": 1, "event": "unit_stop", "unit": "cloudflared", "source": "systemd", "reason": None,
                        "tokenKept": True, "serviceResult": result, "exitCode": code, "exitStatus": status,
                        "systemState": "running", "uptime": 86400})
        canary.unit_stop(self.cfg, "agent", "systemd", system_state="rebooting", service=None)
        self.assertEqual(self.records()[-1]["systemState"], "unknown")
        self.assertTrue(self.records()[-1]["uptime"] is None or type(self.records()[-1]["uptime"]) is int)

    def test_unit_stop_worst_case_fits_one_record(self):
        before = len(self.writer.call_args_list)
        with mock.patch.object(canary, "_uptime", return_value=(1 << 63) - 1):
            canary.unit_stop(self.cfg, "cloudflared", "systemd", "token_epoch_mismatch", token_kept=False,
                             system_state="initializing",
                             service={"SERVICE_RESULT": "start-limit-hit", "EXIT_CODE": "dumped", "EXIT_STATUS": "XCPU"})
            canary.unit_stop(self.cfg, "cloudflared", "refusal", max(canary.UNIT_REASONS, key=len), token_kept=False)
        self.assertEqual(len(self.writer.call_args_list), before + 2)
        self.records()                                    # each <= 512 bytes, one line

    def test_unit_stop_hook_needs_no_lease_and_never_fails_the_unit(self):
        Path(self.cfg.stateDir).mkdir()
        env = {"SERVICE_RESULT": "signal", "EXIT_CODE": "killed", "EXIT_STATUS": "TERM",
               "TUNNEL_TOKEN": "synthetic-token-DO-NOT-PRINT"}
        with mock.patch.object(config, "load", return_value=self.cfg), mock.patch.dict(os.environ, env), \
             mock.patch.object(cli, "_lease", side_effect=AssertionError("lease read")), \
             mock.patch.object(cli.tunnel, "system_state", return_value="running"):
            self.assertEqual(cli.main(["canary-unit-stopped", "edge"]), 0)
        record = self.records()[-1]
        self.assertEqual((record["unit"], record["source"], record["serviceResult"], record["exitStatus"],
                          record["systemState"], record["tokenKept"]), ("edge", "systemd", "signal", "TERM", "running", False))
        self.assertNotIn(b"synthetic-token", b"".join(c.args[0] for c in self.writer.call_args_list))
        self.cfg["canaryConsole"] = False
        with mock.patch.object(config, "load", return_value=self.cfg), \
             mock.patch.object(cli.tunnel, "system_state", side_effect=AssertionError("systemctl while off")):
            self.assertEqual(cli.main(["canary-unit-stopped", "agent"]), 0)

    def test_refusals_of_the_long_lived_steps_are_reported(self):
        with mock.patch.object(config, "load", return_value=self.cfg), \
             mock.patch.object(cli, "step", side_effect=Refused("tunnel_token_missing")), mock.patch("builtins.print"):
            self.assertEqual(cli.main(["cloudflared"]), 2)
            self.assertEqual(self.records()[-1], {"v": 1, "event": "unit_stop", "unit": "cloudflared",
                                                  "source": "refusal", "reason": "tunnel_token_missing", "tokenKept": False})
            count = len(self.writer.call_args_list)
            self.assertEqual(cli.main(["overlay"]), 2)    # not a long-lived unit: no unit_stop
            self.assertEqual(len(self.writer.call_args_list), count)

    def test_edge_and_agent_exits_are_reported(self):
        for outcome, reason in ((None, "stopped"), (RuntimeError("private"), "error"), (Refused("edge_stopping"), None)):
            with self.subTest(reason=reason):
                count = len(self.writer.call_args_list)
                run = mock.Mock(side_effect=outcome)
                if outcome is None:
                    self.assertEqual(cli._reported_exit(self.cfg, "edge", run, "edge stopped"), "edge stopped")
                else:
                    with self.assertRaises(type(outcome)):
                        cli._reported_exit(self.cfg, "edge", run, "edge stopped")
                if reason is None:                        # main() reports a refusal, once
                    self.assertEqual(len(self.writer.call_args_list), count)
                else:
                    self.assertEqual((self.records()[-1]["source"], self.records()[-1]["reason"]), ("process", reason))

    def test_detached_start_reports_only_after_success(self):
        with mock.patch.object(desktop, "runc", side_effect=[
                SimpleNamespace(returncode=0),
                SimpleNamespace(returncode=0, stdout='{"status":"running"}')]):
            self.assertEqual(desktop.run(self.cfg, detach=True), 0)
        self.assertEqual(self.records()[-1]["result"], "started")
        self.writer.reset_mock()
        with mock.patch.object(desktop, "runc", return_value=SimpleNamespace(returncode=1)):
            self.assertEqual(desktop.run(self.cfg, detach=True), 1)
        self.writer.assert_not_called()

    def test_overlay_mount_reports_boot_probe(self):
        with mock.patch.object(desktop.os.path, "isdir", return_value=True), \
             mock.patch.object(desktop.subprocess, "run", side_effect=[
                 SimpleNamespace(returncode=1), SimpleNamespace(returncode=0)]):
            desktop.overlay_mount(self.cfg, lower="/fixture-lower")
        self.assertEqual(self.records()[-1]["phase"], "boot")

    def test_stop_samples_history_after_shells_finish(self):
        def finish(*args):
            (self.home / ".bash_history").write_bytes(canary.HISTORY_MARKER + b"\n")
            return "killed"
        with mock.patch.object(desktop, "_stop", side_effect=finish):
            self.assertEqual(desktop.stop(self.cfg), "killed")
        probe, stop = self.records()
        self.assertIs(probe["historyMarker"], True)
        self.assertEqual(stop["outcome"], "killed")
        self.writer.reset_mock()
        with mock.patch.object(desktop, "_stop", side_effect=OSError("private")):
            with self.assertRaises(OSError):
                desktop.stop(self.cfg)
        self.assertEqual(self.records()[-1]["outcome"], "error")

    def test_agent_shutdown_probes_before_unmount_and_keeps_worst_outcome(self):
        worker = agent.Agent.__new__(agent.Agent)  # no control key or enrollment needed by these hooks
        worker.cfg, worker.stop_outcome, worker.log = self.cfg, "killed", lambda _: None
        worker.sleep = lambda _: None              # power_off retries a failed poweroff
        order = []
        with mock.patch.object(agent.tunnel, "fence"), mock.patch.object(agent.time, "sleep"), \
             mock.patch.object(worker, "record_stop"), mock.patch.object(guard, "clear_stamp"), \
             mock.patch.object(desktop, "_stop", return_value="absent"), \
             mock.patch.object(canary, "probe", side_effect=lambda *_: order.append("probe")), \
             mock.patch.object(desktop, "overlay_umount", side_effect=lambda *_: order.append("unmount")), \
             mock.patch.object(desktop, "netns_down", side_effect=OSError("private")), \
             mock.patch.object(agent.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)):
            worker.shutdown("private")
        self.assertEqual(order, ["probe", "unmount"])
        final = self.records()[-1]
        self.assertEqual(final["source"], "agent")
        self.assertEqual(final["outcome"], "killed")
        self.assertIs(final["quiesceOk"], False)


class ConsoleWriter(unittest.TestCase):
    def test_serial_device_flags_and_single_write(self):
        line = b'EZIL-CANARY {"v":1}\n'
        with mock.patch.object(canary.os, "open", return_value=99) as opened, \
             mock.patch.object(canary.os, "fstat", return_value=SimpleNamespace(st_mode=stat.S_IFCHR)), \
             mock.patch.object(canary.os, "write") as write, mock.patch.object(canary.os, "close") as close:
            canary._write_console(line)
        self.assertEqual(opened.call_args.args[0], "/dev/ttyS0")
        flags = opened.call_args.args[1]
        self.assertTrue(flags & os.O_NONBLOCK)
        self.assertTrue(flags & os.O_NOCTTY)
        self.assertTrue(flags & os.O_NOFOLLOW)
        self.assertFalse(flags & os.O_CREAT)
        write.assert_called_once_with(99, line)
        close.assert_called_once_with(99)


if __name__ == "__main__":
    unittest.main()
