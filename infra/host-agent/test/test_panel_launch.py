#!/usr/bin/env python3
"""Unprivileged unit tests for the managed panel's host-built command (panel_launch.py):
  * each argv shape the 2.1.334 extension was recorded sending is accepted and rebuilt by
    the host with the host's program path;
  * every dangerous or unknown flag is refused, alone and spliced into a valid session;
  * models outside the session's set and malformed resume ids are refused;
  * the env is built from nothing: no guest or host environment variable leaks in.
Run: python3 -m unittest -v test_panel_launch   (from infra/host-agent/test)."""
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import panel_launch  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402
from ezil_host.panel_launch import PanelSession, build_command  # noqa: E402

A = "0b7d6e2a-1c3f-4a5b-8c9d-0e1f2a3b4c5d"
BOOT = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9"
RESUME = "3f2504e0-4f89-41d3-9a0c-0305e82c3301"

# Recorded by the stub wrapper (claude-launch lab, .lab-panel/run/*stub*/stub-wrapper.log).
SETTINGS = ["--setting-sources", "user", "workspace-trust", "--json"]
AUTH = ["auth", "status", "--json"]
SESSION = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
           "--max-thinking-tokens=31999", "--permission-prompt-tool=stdio", "--setting-sources=user",
           "--permission-mode=default", "--debug", "--debug-to-stderr", "--enable-auth-status", "--no-chrome",
           "--replay-user-messages"]

DANGEROUS = [
    ["--dangerously-skip-permissions"],
    ["--allow-dangerously-skip-permissions"],
    ["--mcp-config", "/tmp/mcp.json"], ["--mcp-config=/tmp/mcp.json"],
    ["--strict-mcp-config"],
    ["--settings", "/tmp/s.json"], ["--settings={\"hooks\":{}}"],
    ["--add-dir", "/"], ["--add-dir=/"],
    ["--plugin-dir", "/tmp/p"], ["--plugin-dir=/tmp/p"],
    ["--allowedTools", "Bash"], ["--allowedTools=Bash"],
    ["--allowed-tools", "Bash"], ["--allowed-tools=Bash"],
    ["--disallowedTools", "Read"],
    ["-p", "hi"], ["-p"], ["--print"],
    ["--system-prompt", "x"], ["--system-prompt=x"], ["--append-system-prompt", "x"],
    ["--agents", "{}"], ["--fallback-model", "x"], ["--ide"], ["--continue"],
    ["--session-id", RESUME], ["--fork-session"], ["--model"], ["prompt text"], ["--"],
    ["--Verbose"], ["--debug=api"], ["--json"],
]


def session(**kw):
    base = dict(computerId=A, generation=3, bootId=BOOT, models=("claude-opus-5-5", "claude-haiku-5"),
                forwarder="http://127.0.0.1:41000", model="claude-opus-5-5", smallFastModel="claude-haiku-5")
    base.update(kw)
    return PanelSession(**base)


class Shapes(unittest.TestCase):
    def test_only_the_exact_recorded_probes_count_as_probes(self):
        trust = panel_launch.TRUST_FLAG
        for argv in (AUTH, SETTINGS, [trust, *AUTH], [trust, *SETTINGS], tuple(AUTH)):
            self.assertTrue(panel_launch.is_probe(argv), argv)
        for argv in (SESSION, SESSION + [trust], AUTH + ["--extra"], AUTH[::-1], [*AUTH, trust], AUTH[:2],
                     ["auth", "status", "--json=1"], [], None, "auth status --json", [AUTH]):
            self.assertFalse(panel_launch.is_probe(argv), argv)

    def test_each_recorded_probe_is_accepted_as_is_with_the_host_program(self):
        s = session()
        for shape in (SETTINGS, AUTH):
            argv, env = build_command(shape, s)
            self.assertEqual(argv, [panel_launch.RUNTIME_CLI, *shape])
            self.assertEqual(env["ANTHROPIC_BASE_URL"], "http://127.0.0.1:41000")

    def test_the_recorded_session_is_rebuilt_in_order(self):
        argv, _ = build_command(SESSION, session())
        self.assertEqual(argv, [panel_launch.RUNTIME_CLI, *SESSION])

    def test_session_flags_in_another_order_or_other_value_form_rebuild_the_same_argv(self):
        shuffled = ["--replay-user-messages", "--no-chrome", "--enable-auth-status", "--debug-to-stderr", "--debug",
                    "--permission-mode", "default", "--setting-sources", "user", "--permission-prompt-tool", "stdio",
                    "--max-thinking-tokens", "31999", "--input-format=stream-json", "--verbose",
                    "--output-format=stream-json"]
        argv, _ = build_command(shuffled, session())
        self.assertEqual(argv, [panel_launch.RUNTIME_CLI, *SESSION])

    def test_optional_session_flags_may_be_absent(self):
        minimal = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
                   "--permission-prompt-tool=stdio", "--setting-sources=user", "--permission-mode=default"]
        argv, _ = build_command(minimal, session())
        self.assertEqual(argv, [panel_launch.RUNTIME_CLI, *minimal])

    def test_model_in_the_set_and_a_uuid_resume_are_accepted_in_both_forms(self):
        for extra in (["--model", "claude-haiku-5", "--resume", RESUME], ["--model=claude-haiku-5", f"--resume={RESUME}"]):
            argv, _ = build_command(SESSION + extra, session())
            self.assertEqual(argv[-4:], ["--model", "claude-haiku-5", "--resume", RESUME])

    def test_the_shapes_the_official_panel_sent_through_the_managed_route(self):
        # Captured from official 2.1.334 on the lab's managed route (.lab-managed guest-argv.jsonl):
        # through a process wrapper the extension adds --ignore-persisted-trust (extension.js av()).
        captured = [
            ["--setting-sources", "user", "workspace-trust", "--json"],
            ["--ignore-persisted-trust", "auth", "status", "--json"],
            ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--thinking=disabled",
             "--permission-prompt-tool=stdio", "--setting-sources=user", "--permission-mode=default", "--debug",
             "--debug-to-stderr", "--enable-auth-status", "--no-chrome", "--replay-user-messages", "--ignore-persisted-trust"],
            ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--max-thinking-tokens=31999",
             "--permission-prompt-tool=stdio", "--setting-sources=user", "--permission-mode=default", "--debug",
             "--debug-to-stderr", "--enable-auth-status", "--no-chrome", "--replay-user-messages", "--ignore-persisted-trust"],
        ]
        for shape in captured:
            argv, _ = build_command(shape, session())
            self.assertEqual(argv, [panel_launch.RUNTIME_CLI, *shape])
        argv, _ = build_command(["--ignore-persisted-trust", *SETTINGS], session())
        self.assertEqual(argv[1:], ["--ignore-persisted-trust", *SETTINGS])

    def test_the_official_2_1_337_untrusted_folder_session_keeps_its_safe_mode(self):
        # Captured from official 2.1.337 on the lab's managed route (folder not trusted): the 2.1.334 form
        # plus a trailing --safe-mode, which only disables customizations.
        captured = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--thinking=disabled",
                    "--permission-prompt-tool=stdio", "--setting-sources=user", "--permission-mode=default", "--debug",
                    "--debug-to-stderr", "--enable-auth-status", "--no-chrome", "--replay-user-messages",
                    "--ignore-persisted-trust", "--safe-mode"]
        argv, _ = build_command(captured, session())
        self.assertEqual(argv, [panel_launch.RUNTIME_CLI, *captured])
        argv, _ = build_command(["--safe-mode", *SESSION], session())
        self.assertEqual(argv, [panel_launch.RUNTIME_CLI, *SESSION, "--safe-mode"])
        for bad in (SESSION + ["--safe-mode=1"], SESSION + ["--safe-mode", "--safe-mode"], SESSION + ["--safe-mode", "x"]):
            with self.assertRaises(Refused, msg=repr(bad)):
                build_command(bad, session())

    def test_thinking_and_effort_take_only_the_sdks_values(self):
        for value in ("adaptive", "disabled"):
            argv, _ = build_command(SESSION[:5] + [f"--thinking={value}"] + SESSION[6:], session())
            self.assertIn(f"--thinking={value}", argv)
        for value in ("low", "medium", "high", "xhigh", "max"):
            argv, _ = build_command(SESSION + [f"--effort={value}"], session())
            self.assertIn(f"--effort={value}", argv)

    def test_the_session_model_sets_the_env(self):
        _, env = build_command(SESSION, session(model="claude-haiku-5", smallFastModel="claude-haiku-5"))
        self.assertEqual(env["ANTHROPIC_MODEL"], "claude-haiku-5")
        self.assertEqual(env["ANTHROPIC_SMALL_FAST_MODEL"], "claude-haiku-5")


class Refusals(unittest.TestCase):
    def refused(self, argv, s=None):
        with self.assertRaises(Refused, msg=repr(argv)):
            build_command(argv, s or session())

    def test_every_dangerous_or_unknown_flag_is_refused_alone_and_inside_a_valid_session(self):
        for bad in DANGEROUS:
            self.refused(bad)
            self.refused(SESSION + bad)
            self.refused(bad + SESSION)
            self.refused(SESSION[:4] + bad + SESSION[4:])

    def test_bypass_and_other_permission_modes_are_refused(self):
        for mode in ("bypassPermissions", "acceptEdits", "plan", "dontAsk", ""):
            for form in ([f"--permission-mode={mode}"], ["--permission-mode", mode]):
                argv = [a for a in SESSION if not a.startswith("--permission-mode")] + form
                self.refused(argv)

    def test_setting_sources_other_than_user_are_refused(self):
        for value in ("user,project", "project", "local", "local,project,user", "user,project,local,", "user, project, local"):
            self.refused([a if a != "--setting-sources=user" else f"--setting-sources={value}" for a in SESSION])
        self.refused(["--setting-sources", "user,project", "workspace-trust", "--json"])
        self.refused(["--setting-sources", "user,project,local", "workspace-trust", "--json"])

    def test_the_trusted_folder_request_for_project_and_local_settings_still_runs_with_user_only(self):
        # Captured from official 2.1.337 on the lab's managed route (folder trusted).
        captured = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--thinking=disabled",
                    "--permission-prompt-tool=stdio", "--setting-sources=user,project,local", "--permission-mode=default",
                    "--debug", "--debug-to-stderr", "--enable-auth-status", "--no-chrome", "--replay-user-messages"]
        for shape in (captured, [a if not a.startswith("--setting-sources") else x for a in captured
                                 for x in (["--setting-sources", "user,project,local"] if a.startswith("--setting-sources") else [a])]):
            argv, _ = build_command(shape, session())
            self.assertEqual(argv, [panel_launch.RUNTIME_CLI, *[a if not a.startswith("--setting-sources") else "--setting-sources=user"
                                                                for a in captured]])
            self.assertNotIn("project", " ".join(argv))

    def test_models_outside_the_set_are_refused(self):
        for model in ("claude-opus-4-1", "CLAUDE-OPUS-5-5", "claude-opus-5-5 ", "", "-x"):
            self.refused(SESSION + ["--model", model])
            self.refused(SESSION + [f"--model={model}"])

    def test_malformed_resume_ids_are_refused(self):
        for rid in ("../etc", RESUME.upper(), RESUME + "0", RESUME[:-1], "latest", "", f"{RESUME}\n"):
            self.refused(SESSION + ["--resume", rid])

    def test_repeated_missing_or_malformed_session_values_are_refused(self):
        self.refused(SESSION + ["--verbose"])
        self.refused(SESSION + ["--model", "claude-haiku-5", "--model", "claude-haiku-5"])
        self.refused([a for a in SESSION if a != "--verbose"])
        self.refused([a for a in SESSION if a != "--permission-prompt-tool=stdio"])
        self.refused([a.replace("31999", "9999999") for a in SESSION])
        self.refused([a.replace("31999", "-1") for a in SESSION])
        self.refused([a.replace("31999", "1e3") for a in SESSION])
        self.refused(SESSION[:-1] + ["--replay-user-messages=yes"])
        self.refused(["--output-format", "json"] + SESSION[2:])
        self.refused(SESSION + ["--resume"])

    def test_probe_variants_and_malformed_argv_are_refused(self):
        for bad in (["auth", "status"], ["auth", "login"], ["auth", "status", "--json", "--x"],
                    SETTINGS + ["--json"], SETTINGS[:-1], [], None, "auth status --json",
                    [1, 2], ["auth\x00", "status", "--json"], ["a" * 600], ["--verbose"] * 65,
                    ["--ignore-persisted-trust", "auth", "login"], ["auth", "status", "--json", "--ignore-persisted-trust"],
                    ["--ignore-persisted-trust", "--ignore-persisted-trust", "auth", "status", "--json"]):
            self.refused(bad)

    def test_other_thinking_effort_and_display_values_are_refused(self):
        for bad in (["--thinking=enabled"], ["--thinking=max"], ["--thinking", ""], ["--effort=ultra"], ["--effort=Max"],
                    ["--effort"], ["--thinking-display=summarized"], ["--ignore-persisted-trust=1"],
                    ["--ignore-persisted-trust", "--ignore-persisted-trust"]):
            self.refused(SESSION + bad)

    def test_a_session_must_be_the_hosts(self):
        with self.assertRaises(Refused):
            build_command(SESSION, {"models": ["x"], "forwarder": "http://127.0.0.1:1"})
        for kw in ({"computerId": "x"}, {"generation": -1}, {"generation": True}, {"bootId": "b"},
                   {"models": ()}, {"models": ("ok", "bad model")}, {"model": "other"},
                   {"forwarder": "http://user:pw@127.0.0.1:1"}, {"forwarder": "http://127.0.0.1:1/?k=v"},
                   {"forwarder": "file:///etc/passwd"}, {"cli": "relative/claude"}):
            with self.assertRaises(Refused, msg=repr(kw)):
                session(**kw)


class Env(unittest.TestCase):
    def test_env_is_exactly_the_host_list_and_no_environment_variable_leaks(self):
        marker = "EZIL_LEAK_MARKER_7c1f"
        with mock.patch.dict(os.environ, {marker: marker, "ANTHROPIC_API_KEY": marker,
                                          "CLAUDE_CODE_USE_BEDROCK": "1", "NODE_OPTIONS": marker}):
            for shape in (SETTINGS, AUTH, SESSION):
                argv, env = build_command(shape, session())
                self.assertEqual(set(env), {
                    "PATH", "HOME", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN",
                    "ANTHROPIC_MODEL", "ANTHROPIC_SMALL_FAST_MODEL", "CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS",
                    "DISABLE_TELEMETRY", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_AUTOUPDATER"})
                self.assertNotIn(marker, repr(env) + repr(argv))
                self.assertEqual(env["ANTHROPIC_AUTH_TOKEN"], panel_launch.PLACEHOLDER_TOKEN)
                for flag in ("CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS", "DISABLE_TELEMETRY",
                             "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_AUTOUPDATER"):
                    self.assertEqual(env[flag], "1")
                self.assertEqual(env["CLAUDE_CONFIG_DIR"], panel_launch.RUNTIME_CONFIG_DIR)

    def test_the_hosts_output_ceiling_is_the_only_max_tokens_setting(self):
        for shape in (SETTINGS, AUTH, SESSION):
            _, env = build_command(shape, session(maxOutputTokens=32000))
            self.assertEqual(env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"], "32000")
        self.assertNotIn("CLAUDE_CODE_MAX_OUTPUT_TOKENS", build_command(SESSION, session())[1])
        for bad in (-1, 128001, True, "32000", 3.2e4, None):
            with self.assertRaises(Refused, msg=repr(bad)):
                session(maxOutputTokens=bad)

    def test_guest_argv_values_never_reach_the_env(self):
        _, env = build_command(SESSION + ["--model", "claude-haiku-5"], session())
        self.assertEqual(env["ANTHROPIC_MODEL"], "claude-opus-5-5")


if __name__ == "__main__":
    unittest.main()
