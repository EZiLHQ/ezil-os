#!/usr/bin/env python3
"""Offline unit tests for the managed CODEX_HOME renderer (codex_home.py). Temp directories only:
  * config.toml parses (tomllib) to exactly the expected document: the ezil provider at the
    forwarder's loopback base_url, responses wire, no OpenAI auth, retries off, the default model,
    and model_catalog_json (a runtime FILE PATH) only with a catalog;
  * the catalog lists exactly the allowed models, in order, entries verbatim;
  * the returned env is CODEX_HOME plus a fresh per-launch placeholder that is never a grant;
  * a user's own ~/.codex is never touched (auth.json is never even opened or statted), a
    non-empty directory without the managed marker is refused, and only render()'s own names are
    written; config.toml is rewritten from nothing every time; links are never followed.
Run: python3 -m unittest discover -s infra/host-agent/test -p test_codex_home.py -v"""
import json
import os
import shutil
import stat
import sys
import tempfile
import tomllib
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "lib"))
from ezil_host import codex_forwarder, codex_home as ch  # noqa: E402
from ezil_host.fsops import Refused  # noqa: E402

SOL, ASTRA = "gpt-6.1-sol", "gpt-6-astra"
RUNTIME = "/run/ezil-codex/home"
PORT = 8788


def expected(models=(SOL, ASTRA), port=PORT, catalog_path=None):
    doc = {"model": models[0], "model_provider": "ezil", "check_for_update_on_startup": False,
           "model_providers": {"ezil": {"name": "EZiL", "base_url": f"http://127.0.0.1:{port}/v1",
                                        "wire_api": "responses", "env_key": "EZIL_CODEX_LAUNCH_KEY",
                                        "requires_openai_auth": False, "request_max_retries": 0,
                                        "stream_max_retries": 0}},
           # Its own table: --analytics-default-enabled turns analytics on otherwise (contract §1).
           "analytics": {"enabled": False}}
    if catalog_path is not None:
        doc["model_catalog_json"] = catalog_path
    return doc


def entry(slug, **extra):
    """A stand-in for Codex's own model-info entry (the real one comes from the exact Codex build)."""
    return {"slug": slug, "display_name": f"{slug} (EZiL) — test", "context_window": 272000,
            "supported_reasoning_levels": [], "model_messages": {"instructions_template": "x"}, **extra}


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="ch-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.home = os.path.join(self.tmp, "managed", "home")

    def read(self, name, home=None):
        with open(os.path.join(home or self.home, name), "rb") as f:
            return f.read()

    def config(self, home=None):
        return tomllib.loads(self.read("config.toml", home).decode())

    def refused(self, code, fn, *a, **kw):
        with self.assertRaises(Refused) as cm:
            fn(*a, **kw)
        self.assertEqual(cm.exception.code, code)


class Config(Base):
    def test_config_parses_to_exactly_the_expected_document(self):
        env = ch.render(self.home, port=PORT, models=[SOL, ASTRA], runtime_home=RUNTIME)
        self.assertEqual(self.config(), expected())
        text = self.read("config.toml").decode()
        table = text.index("[model_providers.ezil]")
        for key in ("model =", "model_provider =", "check_for_update_on_startup ="):
            self.assertLess(text.index(key), table, f"{key} must be a top-level key")
        self.assertEqual(set(os.listdir(self.home)), {"config.toml", ch.MARKER})
        self.assertEqual(env["CODEX_HOME"], RUNTIME)

    def test_the_first_allowed_model_is_the_default_and_the_port_is_the_forwarders(self):
        ch.render(self.home, port=1, models=[ASTRA], runtime_home=RUNTIME)
        self.assertEqual(self.config(), expected(models=(ASTRA,), port=1))
        ch.render(self.home, port=65535, models=[ASTRA, SOL], runtime_home=RUNTIME)
        self.assertEqual(self.config(), expected(models=(ASTRA, SOL), port=65535))

    def test_runtime_home_defaults_to_the_host_path(self):
        env = ch.render(self.home, port=PORT, models=[SOL], catalog=[entry(SOL)])
        self.assertEqual(env["CODEX_HOME"], self.home)
        self.assertEqual(self.config()["model_catalog_json"], os.path.join(self.home, ch.CATALOG))

    def test_config_is_rewritten_from_nothing_every_launch(self):
        ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME)
        with open(os.path.join(self.home, "config.toml"), "a") as f:   # what Codex, the guest or a tool may add
            f.write('\n[mcp_servers.x]\ncommand = "/bin/evil"\n[projects."/workspace"]\ntrust_level = "trusted"\n')
        self.assertIn("mcp_servers", self.config())
        ch.render(self.home, port=PORT, models=[SOL, ASTRA], runtime_home=RUNTIME)
        self.assertEqual(self.config(), expected())

    def test_the_model_rule_is_the_forwarders(self):
        self.assertEqual(ch.MODEL_RE.pattern, codex_forwarder.MODEL_RE.pattern)


class Catalog(Base):
    def test_catalog_lists_exactly_the_allowed_models_in_order_verbatim(self):
        sol, astra = entry(SOL, extra_field={"kept": [1, 2]}), entry(ASTRA)
        ch.render(self.home, port=PORT, models=[SOL, ASTRA], runtime_home=RUNTIME, catalog=[astra, sol])
        self.assertEqual(self.config(), expected(catalog_path=f"{RUNTIME}/{ch.CATALOG}"))
        self.assertEqual(json.loads(self.read(ch.CATALOG)), {"models": [sol, astra]})
        self.assertIn("—".encode(), self.read(ch.CATALOG), "entries are copied as they are")

    def test_a_catalog_that_is_not_exactly_the_allowed_models_is_refused_and_writes_nothing(self):
        bad = {
            "codex_home_catalog_not_the_allowed_models": ([entry(SOL)], [entry(SOL), entry(ASTRA), entry("gpt-5-codex")],
                                                          [entry(SOL), entry("gpt-6-astra-x")]),
            "codex_home_bad_catalog": ([entry(SOL), entry(SOL), entry(ASTRA)], [entry(SOL), "gpt-6-astra"],
                                       [entry(SOL), {"display_name": "no slug"}], {"models": []}, "[]",
                                       [entry(SOL), entry(ASTRA, context_window=float("nan"))],
                                       [entry(SOL), entry(ASTRA, not_json={1, 2})]),
        }
        for code, catalogs in bad.items():
            for catalog in catalogs:
                self.refused(code, ch.render, self.home, port=PORT, models=[SOL, ASTRA], runtime_home=RUNTIME,
                             catalog=catalog)
        self.assertFalse(os.path.exists(self.home), "nothing is written before the inputs are valid")

    def test_a_catalog_over_1_mib_is_refused(self):
        big = entry(ASTRA, model_messages={"pad": "x" * ch.MAX_CATALOG_BYTES})
        self.refused("codex_home_catalog_too_large", ch.render, self.home, port=PORT, models=[SOL, ASTRA],
                     runtime_home=RUNTIME, catalog=[entry(SOL), big])

    def test_rendering_without_a_catalog_removes_an_earlier_one(self):
        ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME, catalog=[entry(SOL)])
        self.assertTrue(os.path.exists(os.path.join(self.home, ch.CATALOG)))
        ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME)
        self.assertFalse(os.path.exists(os.path.join(self.home, ch.CATALOG)))
        self.assertNotIn("model_catalog_json", self.config())


class Env(Base):
    def test_env_is_codex_home_and_a_fresh_placeholder_that_is_never_a_credential(self):
        a = ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME)
        b = ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME)
        self.assertEqual(set(a), {"CODEX_HOME", "EZIL_CODEX_LAUNCH_KEY"})
        self.assertNotEqual(a["EZIL_CODEX_LAUNCH_KEY"], b["EZIL_CODEX_LAUNCH_KEY"], "minted per launch")
        for env in (a, b):
            value = env["EZIL_CODEX_LAUNCH_KEY"]
            self.assertRegex(value, r"^ezil-codex-placeholder\.[0-9a-f]{32}$")
            self.assertIsNone(codex_forwarder.GRANT_RE.fullmatch(value))
            self.assertFalse(value.startswith(("ezg_", "ezk_", "ezs_", "sk-")))
            self.assertNotIn(value.encode(), self.read("config.toml"), "config.toml names the variable only")
            self.assertNotIn(value.encode(), self.read(ch.MARKER))

    def test_a_custom_env_key_name(self):
        env = ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME, env_key="EZIL_OTHER_KEY")
        self.assertEqual(set(env), {"CODEX_HOME", "EZIL_OTHER_KEY"})
        self.assertEqual(self.config()["model_providers"]["ezil"]["env_key"], "EZIL_OTHER_KEY")


class UserCodexHome(Base):
    """The ChatGPT sign-in mode keeps working only if the user's own CODEX_HOME is never touched."""

    def setUp(self):
        super().setUp()
        self.user_home = os.path.join(self.tmp, "user")
        self.user_codex = os.path.join(self.user_home, ".codex")
        os.makedirs(self.user_codex)
        self.user_files = {"auth.json": b'{"tokens": {"access_token": "chatgpt-sentinel"}}',
                           "config.toml": b'model = "gpt-5-codex"\npreferred_auth_method = "chatgpt"\n'}
        for name, data in self.user_files.items():
            with open(os.path.join(self.user_codex, name), "wb") as f:
                f.write(data)
        self.before = self.snapshot()

    def snapshot(self):
        out = {}
        for name in sorted(os.listdir(self.user_codex)):
            p = os.path.join(self.user_codex, name)
            st = os.stat(p)
            with open(p, "rb") as f:
                out[name] = (f.read(), st.st_mtime_ns, st.st_ino, stat.S_IMODE(st.st_mode))
        return out

    def test_rendering_a_managed_home_leaves_the_users_codex_home_byte_for_byte(self):
        with mock.patch.dict(os.environ, {"HOME": self.user_home, "CODEX_HOME": self.user_codex}):
            ch.render(self.home, port=PORT, models=[SOL, ASTRA], runtime_home=RUNTIME, catalog=[entry(SOL), entry(ASTRA)])
        self.assertEqual(self.snapshot(), self.before)
        self.assertEqual(self.config(), expected(catalog_path=f"{RUNTIME}/{ch.CATALOG}"))

    def test_a_render_aimed_at_the_users_codex_home_is_refused_and_changes_nothing(self):
        self.refused("codex_home_not_managed", ch.render, self.user_codex, port=PORT, models=[SOL])
        self.refused("codex_home_not_managed", ch.render, self.user_codex, port=PORT, models=[SOL],
                     catalog=[entry(SOL)])
        self.assertEqual(self.snapshot(), self.before)
        os.unlink(os.path.join(self.user_codex, "auth.json"))       # an API-key user's ~/.codex: still not ours
        self.before = self.snapshot()
        self.refused("codex_home_not_managed", ch.render, self.user_codex, port=PORT, models=[SOL])
        self.assertEqual(self.snapshot(), self.before)

    def test_auth_json_is_never_opened_or_statted(self):
        seen = []
        real_open, real_stat = os.open, os.stat

        def spy_open(path, *a, **kw):
            seen.append(os.fspath(path))
            return real_open(path, *a, **kw)

        def spy_stat(path, *a, **kw):
            seen.append(os.fspath(path) if not isinstance(path, int) else path)
            return real_stat(path, *a, **kw)
        ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME)
        with open(os.path.join(self.home, "auth.json"), "wb") as f:   # Codex may write one into the managed home
            f.write(b'{"tokens": "managed-home-sentinel"}')
        with mock.patch.object(ch.os, "open", spy_open), mock.patch.object(ch.os, "stat", spy_stat):
            ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME, catalog=[entry(SOL)])
            ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME)
            self.refused("codex_home_not_managed", ch.render, self.user_codex, port=PORT, models=[SOL])
        self.assertTrue(seen, "the spies saw the renderer's own calls")
        self.assertFalse([p for p in seen if isinstance(p, str) and "auth.json" in p], seen)
        self.assertEqual(self.read("auth.json"), b'{"tokens": "managed-home-sentinel"}')


class Marker(Base):
    def test_an_empty_directory_is_claimed_once_and_codex_state_is_left_alone(self):
        ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME)
        self.assertEqual(self.read(ch.MARKER).decode().splitlines()[0][:5], "EZiL ")
        state = {"installation_id": b"synthetic", "logs_2.sqlite": b"\x00db", "sessions/2026/12/07/r.jsonl": b"{}\n"}
        for name, data in state.items():
            os.makedirs(os.path.dirname(os.path.join(self.home, name)), exist_ok=True)
            with open(os.path.join(self.home, name), "wb") as f:
                f.write(data)
        ch.render(self.home, port=PORT, models=[ASTRA], runtime_home=RUNTIME, catalog=[entry(ASTRA)])
        for name, data in state.items():
            self.assertEqual(self.read(name), data)
        self.assertEqual(set(os.listdir(self.home)),
                         {"config.toml", ch.MARKER, ch.CATALOG, "installation_id", "logs_2.sqlite", "sessions"})

    def test_a_non_empty_unmarked_directory_and_a_marker_that_is_not_a_file_are_refused(self):
        os.makedirs(self.home)
        with open(os.path.join(self.home, "notes.txt"), "wb") as f:
            f.write(b"someone else's")
        self.refused("codex_home_not_managed", ch.render, self.home, port=PORT, models=[SOL])
        self.assertEqual(os.listdir(self.home), ["notes.txt"])
        other = os.path.join(self.tmp, "other")
        os.makedirs(os.path.join(other, ch.MARKER))                 # a directory named like the marker
        self.refused("codex_home_not_managed", ch.render, other, port=PORT, models=[SOL])
        linked = os.path.join(self.tmp, "linked")
        os.makedirs(linked)
        os.symlink(os.path.join(self.tmp, "elsewhere"), os.path.join(linked, ch.MARKER))
        self.refused("codex_home_not_managed", ch.render, linked, port=PORT, models=[SOL])

    def test_modes(self):
        ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME, catalog=[entry(SOL)])
        self.assertEqual(stat.S_IMODE(os.stat(self.home).st_mode) & 0o077, 0)
        for name in ("config.toml", ch.CATALOG, ch.MARKER):
            st = os.lstat(os.path.join(self.home, name))
            self.assertTrue(stat.S_ISREG(st.st_mode))
            self.assertEqual(stat.S_IMODE(st.st_mode), 0o600, name)
        self.assertFalse([n for n in os.listdir(self.home) if n.endswith(".tmp")])


class Links(Base):
    def test_a_linked_home_is_refused(self):
        real = os.path.join(self.tmp, "real")
        os.makedirs(real)
        os.symlink(real, os.path.join(self.tmp, "link"))
        self.refused("codex_home_unwritable", ch.render, os.path.join(self.tmp, "link"), port=PORT, models=[SOL])
        self.assertEqual(os.listdir(real), [])

    def test_a_linked_config_or_catalog_is_replaced_never_followed(self):
        ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME)
        outside = os.path.join(self.tmp, "outside.txt")
        with open(outside, "wb") as f:
            f.write(b"outside")
        os.unlink(os.path.join(self.home, "config.toml"))
        for name in ("config.toml", ch.CATALOG):
            os.symlink(outside, os.path.join(self.home, name))
        ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME, catalog=[entry(SOL)])
        with open(outside, "rb") as f:
            self.assertEqual(f.read(), b"outside")
        for name in ("config.toml", ch.CATALOG):
            self.assertTrue(stat.S_ISREG(os.lstat(os.path.join(self.home, name)).st_mode), name)
        os.unlink(os.path.join(self.home, ch.CATALOG))
        os.symlink(outside, os.path.join(self.home, ch.CATALOG))
        ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME)    # a stale linked catalog: the link goes
        self.assertFalse(os.path.lexists(os.path.join(self.home, ch.CATALOG)))
        self.assertTrue(os.path.exists(outside))


class Inputs(Base):
    def test_invalid_inputs_are_refused_before_anything_is_written(self):
        ok = {"port": PORT, "models": [SOL, ASTRA], "runtime_home": RUNTIME}
        cases = [
            ("codex_home_bad_port", {"port": 0}), ("codex_home_bad_port", {"port": 65536}),
            ("codex_home_bad_port", {"port": True}), ("codex_home_bad_port", {"port": "8788"}),
            ("codex_home_bad_models", {"models": []}), ("codex_home_bad_models", {"models": [SOL, SOL]}),
            ("codex_home_bad_models", {"models": "gpt-6.1-sol"}), ("codex_home_bad_models", {"models": ["GPT-6"]}),
            ("codex_home_bad_models", {"models": ['gpt"\n[evil]']}), ("codex_home_bad_models", {"models": [7]}),
            ("codex_home_bad_runtime_home", {"runtime_home": "run/ezil"}),
            ("codex_home_bad_runtime_home", {"runtime_home": "/run/../etc"}),
            ("codex_home_bad_runtime_home", {"runtime_home": "/run/./home"}),
            ("codex_home_bad_runtime_home", {"runtime_home": "/run/home/"}),
            ("codex_home_bad_runtime_home", {"runtime_home": "//run/home"}),
            ("codex_home_bad_runtime_home", {"runtime_home": "/"}),
            ("codex_home_bad_runtime_home", {"runtime_home": '/run/"home'}),
            ("codex_home_bad_runtime_home", {"runtime_home": "/run/my home"}),
            ("codex_home_bad_runtime_home", {"runtime_home": "/run/home\n[x]"}),
            ("codex_home_bad_env_key", {"env_key": "lower_key"}), ("codex_home_bad_env_key", {"env_key": "A=B"}),
            ("codex_home_bad_env_key", {"env_key": ""}),
        ]
        for code, change in cases:
            self.refused(code, ch.render, self.home, **dict(ok, **change))
        self.refused("codex_home_bad_home", ch.render, "relative/home", **ok)
        self.refused("codex_home_bad_home", ch.render, None, **ok)
        self.assertFalse(os.path.exists(self.home))

    def test_toml_strings_are_never_escaped_only_refused(self):
        for value in ('a"b', "a\\b", "a\nb", "", "x" * 1025, "café", 7):
            self.refused("codex_home_unsafe_value", ch._toml_str, value)
        self.assertEqual(ch._toml_str("http://127.0.0.1:8788/v1"), '"http://127.0.0.1:8788/v1"')


def synthetic_binary(entry_obj, *, pretty=True, models_before=(), models_after=(), prefix=b"\x7fELF\0\0junk{\"x\":1}",
                     suffix=b"\0\xff\xfe trailing {not json"):
    """A stand-in for the codex binary: arbitrary bytes around an embedded {"models": [...]} object, pretty-printed
    as the pinned build embeds it (`{\\n  "models": [`)."""
    doc = {"models": [*models_before, entry_obj, *models_after]}
    text = json.dumps(doc, indent=2, ensure_ascii=False) if pretty else json.dumps(doc, separators=(",", ":"))
    return prefix + b"ShellToolType" + text.encode("utf-8") + suffix


class EmbeddedCatalog(Base):
    def setUp(self):
        super().setUp()
        self.sol = entry(SOL, description='braces } { and "quotes" \\ inside strings', nested={"a": [{"b": "}"}]})
        self.pin = ch.entry_digest(self.sol)

    def write(self, data):
        path = os.path.join(self.tmp, "codex")
        with open(path, "wb") as f:
            f.write(data)
        return path

    def test_the_entry_is_extracted_verbatim_from_the_embedded_object(self):
        blob = synthetic_binary(self.sol, models_before=[entry("gpt-other")], models_after=[entry(ASTRA)])
        self.assertEqual(ch.extract_catalog_entry(blob, SOL, self.pin), self.sol)
        compact = synthetic_binary(self.sol, pretty=False)
        self.assertEqual(ch.extract_catalog_entry(compact, SOL, self.pin), self.sol)
        path = self.write(blob)
        self.assertEqual(ch.catalog_entry_from_binary(path, SOL, self.pin), self.sol)

    def test_the_shipped_pin_refuses_any_other_entry(self):
        self.assertEqual(ch.CATALOG_ENTRY_SHA256, "9facdcab82e33a3edd76b6fbc7b990562f4f466bd310d6a32b5457a8bfe9bc34")
        self.assertEqual(ch.CATALOG_SLUG, SOL)
        self.refused("codex_catalog_digest_mismatch", ch.extract_catalog_entry, synthetic_binary(self.sol))
        changed = dict(self.sol, context_window=1)
        self.refused("codex_catalog_digest_mismatch", ch.extract_catalog_entry, synthetic_binary(changed), SOL, self.pin)

    def test_missing_ambiguous_or_broken_embeddings_are_refused(self):
        self.refused("codex_catalog_not_found", ch.extract_catalog_entry, synthetic_binary(entry(ASTRA)), SOL, self.pin)
        twice = synthetic_binary(self.sol) + synthetic_binary(self.sol)
        self.refused("codex_catalog_ambiguous", ch.extract_catalog_entry, twice, SOL, self.pin)
        no_object = b"junk" + json.dumps(self.sol, indent=2).encode() + b"junk"
        self.refused("codex_catalog_not_found", ch.extract_catalog_entry, no_object, SOL, self.pin)
        unclosed = synthetic_binary(self.sol)
        unclosed = unclosed[:unclosed.rindex(b"}", 0, unclosed.index(b"\0\xff"))] + b"\0\xff"
        self.refused("codex_catalog_malformed", ch.extract_catalog_entry, unclosed, SOL, self.pin)
        # A {"models"} object that closes BEFORE the slug never encloses it.
        decoy = b'{"models": []}' + b"x" * 10 + json.dumps(self.sol, indent=2).encode()
        self.refused("codex_catalog_malformed", ch.extract_catalog_entry, decoy, SOL, self.pin)

    def test_unreadable_or_linked_binaries_are_refused(self):
        self.refused("codex_catalog_unreadable", ch.catalog_entry_from_binary, os.path.join(self.tmp, "nope"))
        path = self.write(synthetic_binary(self.sol))
        link = os.path.join(self.tmp, "link")
        os.symlink(path, link)
        self.refused("codex_catalog_unreadable", ch.catalog_entry_from_binary, link, SOL, self.pin)
        self.refused("codex_catalog_unreadable", ch.catalog_entry_from_binary, self.write(b""), SOL, self.pin)

    def test_the_cache_scans_once_per_binary_identity_and_serves_only_the_slug(self):
        path = self.write(synthetic_binary(self.sol))
        calls = []

        def extract(p, slug, sha):
            calls.append(p)
            return ch.catalog_entry_from_binary(p, slug, sha)
        cache = ch.CatalogCache(expected_sha256=self.pin, extract=extract)
        self.assertEqual(cache.catalog(path, [SOL]), [self.sol])
        cache.entry(path)["slug"] = "mutated"
        self.assertEqual(cache.entry(path), self.sol, "callers get a copy")
        self.assertEqual(len(calls), 1)
        self.write(synthetic_binary(dict(self.sol, context_window=1)))
        self.refused("codex_catalog_digest_mismatch", cache.entry, path)
        self.refused("codex_home_catalog_not_the_allowed_models", cache.catalog, path, [SOL, ASTRA])
        self.refused("codex_home_catalog_not_the_allowed_models", cache.catalog, path, [ASTRA])

    def test_a_rendered_catalog_from_the_cache_is_the_one_entry(self):
        path = self.write(synthetic_binary(self.sol))
        cache = ch.CatalogCache(expected_sha256=self.pin)
        ch.render(self.home, port=PORT, models=[SOL], runtime_home=RUNTIME, catalog=cache.catalog(path, [SOL]))
        self.assertEqual(json.loads(self.read(ch.CATALOG)), {"models": [self.sol]})
        self.assertEqual(self.config()["model_catalog_json"], f"{RUNTIME}/{ch.CATALOG}")

    @unittest.skipUnless(os.environ.get("EZIL_CODEX_REAL_BINARY"), "set EZIL_CODEX_REAL_BINARY to the pinned codex")
    def test_the_real_pinned_binary_yields_the_pinned_entry(self):
        entry_obj = ch.catalog_entry_from_binary(os.environ["EZIL_CODEX_REAL_BINARY"])
        self.assertEqual((entry_obj["slug"], ch.entry_digest(entry_obj)), (SOL, ch.CATALOG_ENTRY_SHA256))


if __name__ == "__main__":
    unittest.main()
