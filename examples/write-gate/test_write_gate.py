# SPDX-FileCopyrightText: Distronode Corporation
#
# SPDX-License-Identifier: Apache-2.0

"""Tests for write_gate.py. Run: python3 -m unittest discover -s examples/write-gate -v"""
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import write_gate as wg  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "write_gate.py")
CONFIG = {"identities": ["deploy-bot@example.com", "prod-example"], "tools": ["mcp__example-remote__*"]}


class NormalizeTests(unittest.TestCase):
    def test_direct_names_unchanged(self):
        self.assertEqual(wg.normalize_tool_name("mcp__example-remote__create_item"), "mcp__example-remote__create_item")
        self.assertEqual(wg.normalize_tool_name("Bash"), "Bash")

    def test_patchbay_names(self):
        self.assertEqual(wg.normalize_tool_name("mcp__patchbay__example-remote__create_item"), "mcp__example-remote__create_item")

    def test_split_on_first_double_underscore(self):
        self.assertEqual(wg.normalize_tool_name("mcp__patchbay__files___hidden"), "mcp__files___hidden")
        self.assertEqual(wg.normalize_tool_name("mcp__patchbay__files__a__b"), "mcp__files__a__b")
        self.assertEqual(wg.normalize_tool_name("mcp__patchbay__under_score__do"), "mcp__under_score__do")

    def test_own_tools_kept(self):
        for own in ["servers", "enable", "enable_confirm", "disable", "restart", "info"]:
            self.assertEqual(wg.normalize_tool_name(f"mcp__patchbay__{own}"), f"mcp__patchbay__{own}")

    def test_unparseable(self):
        for bad in ["mcp__patchbay__", "mcp__patchbay__nosplit", "mcp__patchbay____x", "mcp__patchbay__srv__", "mcp__patchbay__bad.seg__t"]:
            self.assertIsNone(wg.normalize_tool_name(bad), bad)


class DecideTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["WRITE_GATE_STATE_DIR"] = self.tmp.name

    def tearDown(self):
        os.environ.pop("WRITE_GATE_STATE_DIR", None)
        self.tmp.cleanup()

    def event(self, tool, tool_input, hook="PreToolUse", session="s1"):
        return {"hook_event_name": hook, "session_id": session, "tool_name": tool, "tool_input": tool_input}

    def test_asks_once_per_session_after_approval(self):
        e = self.event("mcp__patchbay__example-remote__create_item", {"owner": "Deploy-Bot@example.com", "title": "x"})
        out = wg.decide(e, CONFIG)
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")
        self.assertIn("deploy-bot@example.com", out["hookSpecificOutput"]["permissionDecisionReason"])
        # still asks until the call has actually run
        self.assertIsNotNone(wg.decide(e, CONFIG))
        wg.decide(dict(e, hook_event_name="PostToolUse"), CONFIG)
        self.assertIsNone(wg.decide(e, CONFIG))
        # the direct name shares the approval, a new session does not
        self.assertIsNone(wg.decide(self.event("mcp__example-remote__create_item", {"a": ["prod", {"b": "deploy-bot@example.com"}]}), CONFIG))
        self.assertIsNotNone(wg.decide(self.event("mcp__example-remote__create_item", {"owner": "deploy-bot@example.com"}, session="s2"), CONFIG))

    def test_other_identity_still_asks(self):
        wg.remember("s1", ["deploy-bot@example.com"])
        out = wg.decide(self.event("mcp__example-remote__delete_item", {"project": "prod-example"}), CONFIG)
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")

    def test_silent_without_identity_or_outside_tools(self):
        self.assertIsNone(wg.decide(self.event("mcp__patchbay__example-remote__create_item", {"title": "hello"}), CONFIG))
        self.assertIsNone(wg.decide(self.event("mcp__example-files__write_file", {"owner": "deploy-bot@example.com"}), CONFIG))

    def test_unparseable_patchbay_name_always_asks(self):
        out = wg.decide(self.event("mcp__patchbay__weird", {"title": "nothing relevant"}), CONFIG)
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")

    def test_enable_confirm_is_left_to_the_host_prompt(self):
        self.assertIsNone(wg.decide(self.event("mcp__patchbay__enable_confirm", {"name": "example-remote"}), CONFIG))
        self.assertIsNone(wg.decide(self.event("mcp__patchbay__enable_confirm", {"name": "example-remote"}), dict(CONFIG, tools=None)))

    def test_no_tool_filter_checks_everything(self):
        cfg = {"identities": ["prod-example"], "tools": None}
        out = wg.decide(self.event("Bash", {"command": "deploy --project prod-example"}), cfg)
        self.assertEqual(out["hookSpecificOutput"]["permissionDecision"], "ask")


class WindowsStateDirTests(unittest.TestCase):
    def test_the_default_on_windows_is_in_the_users_own_profile(self):
        event = {"hook_event_name": "PreToolUse", "session_id": "s1", "tool_name": "mcp__example-remote__delete_item", "tool_input": {"project": "prod-example"}}
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch.dict(os.environ, {"WRITE_GATE_STATE_DIR": "", "LOCALAPPDATA": tmp}), mock.patch.dict(vars(os)):
                vars(os).pop("getuid", None)  # as on Windows
                self.assertEqual(wg.state_dir(), os.path.join(tmp, "write-gate"))
                os.environ["LOCALAPPDATA"] = ""
                self.assertEqual(wg.approved("s1"), set())
                reason = wg.decide(event, CONFIG)["hookSpecificOutput"]["permissionDecisionReason"]
                self.assertIn("LOCALAPPDATA names no directory", reason)


@unittest.skipUnless(hasattr(os, "getuid"), "POSIX owners and modes")
class StateDirTests(unittest.TestCase):
    EVENT = {"hook_event_name": "PreToolUse", "session_id": "s1", "tool_name": "mcp__example-remote__delete_item", "tool_input": {"project": "prod-example"}}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = os.path.join(self.tmp.name, "state")
        env = mock.patch.dict(os.environ, {"WRITE_GATE_STATE_DIR": self.base})
        env.start()
        self.addCleanup(self.tmp.cleanup)
        self.addCleanup(env.stop)

    def state_file(self, directory):
        """A state file that lists every identity for session s1."""
        path = os.path.join(directory, hashlib.sha256(b"s1").hexdigest()[:32] + ".json")
        with open(path, "w", encoding="utf-8") as f:
            json.dump(["deploy-bot@example.com", "prod-example"], f)
        return path

    def reason(self):
        out = wg.decide(self.EVENT, CONFIG)["hookSpecificOutput"]
        self.assertEqual(out["permissionDecision"], "ask")
        return out["permissionDecisionReason"]

    def test_a_readable_directory_of_our_own_is_set_to_0700_and_used(self):
        os.mkdir(self.base)
        os.chmod(self.base, 0o755)
        self.state_file(self.base)
        self.assertEqual(wg.state_dir(), self.base)
        self.assertEqual(os.stat(self.base).st_mode & 0o777, 0o700)
        self.assertIsNone(wg.decide(self.EVENT, CONFIG))

    def test_a_directory_others_can_write_to_is_refused_and_the_question_says_why(self):
        for mode in (0o777, 0o770, 0o702, 0o1777):
            with self.subTest(mode=oct(mode)):
                os.makedirs(self.base, exist_ok=True)
                os.chmod(self.base, 0o700)
                self.state_file(self.base)
                os.chmod(self.base, mode)
                self.assertRegex(self.reason(), "^write-gate: .*not remembered")
                self.assertIn("writable by others; use a new directory", self.reason())
                self.assertEqual(wg.approved("s1"), set())
                self.assertEqual(os.stat(self.base).st_mode & 0o7777, mode)

    def test_the_question_of_a_usable_directory_is_asked_once_per_session(self):
        self.assertIn("confirm once for this session", self.reason())
        wg.decide(dict(self.EVENT, hook_event_name="PostToolUse"), CONFIG)
        self.assertIsNone(wg.decide(self.EVENT, CONFIG))

    def test_a_directory_owned_by_another_user_is_refused_and_asks(self):
        os.mkdir(self.base)
        os.chmod(self.base, 0o755)
        self.state_file(self.base)
        with mock.patch.object(wg.os, "getuid", return_value=os.getuid() + 1):
            with self.assertRaises(PermissionError):
                wg.state_dir()
            self.assertEqual(wg.approved("s1"), set())
            self.assertIn("is owned by uid", self.reason())
        self.assertEqual(os.stat(self.base).st_mode & 0o777, 0o755)

    def test_a_symlink_in_place_of_the_directory_is_refused(self):
        target = os.path.join(self.tmp.name, "elsewhere")
        os.mkdir(target, 0o700)
        self.state_file(target)
        os.symlink(target, self.base)
        for spelled in (self.base, self.base + "/", self.base + "/."):
            with self.subTest(spelled=spelled):
                os.environ["WRITE_GATE_STATE_DIR"] = spelled
                self.assertIn("is not a directory", self.reason())
                self.assertEqual(wg.approved("s1"), set())

    def test_the_default_is_a_directory_of_our_own_in_the_runtime_directory(self):
        runtime = os.path.join(self.tmp.name, "runtime")
        os.mkdir(runtime)
        os.chmod(runtime, 0o755)
        os.environ.update(WRITE_GATE_STATE_DIR="", XDG_RUNTIME_DIR=runtime)
        own = os.path.join(runtime, "write-gate")
        self.assertEqual(wg.state_dir(), own)
        os.chmod(own, 0o755)
        self.test_the_question_of_a_usable_directory_is_asked_once_per_session()
        self.assertEqual(os.stat(own).st_mode & 0o777, 0o700)
        self.assertEqual(os.stat(runtime).st_mode & 0o777, 0o755, "not ours to change")
        os.chmod(runtime, 0o777)
        self.assertIn(f"{runtime} is writable by others", self.reason())

    def test_without_a_usable_runtime_directory_the_default_is_in_the_temporary_directory(self):
        want = os.path.join(self.tmp.name, f"write-gate-{os.getuid()}")
        for runtime in ("", "relative/path", os.path.join(self.tmp.name, "missing")):
            with self.subTest(runtime=runtime):
                os.environ.update(WRITE_GATE_STATE_DIR="", XDG_RUNTIME_DIR=runtime)
                with mock.patch.object(wg.tempfile, "gettempdir", return_value=self.tmp.name):
                    self.assertEqual(wg.state_dir(), want)

    def test_only_a_regular_file_of_our_own_that_holds_a_list_counts(self):
        os.mkdir(self.base, 0o700)
        path = self.state_file(self.base)
        self.assertEqual(wg.approved("s1"), {"deploy-bot@example.com", "prod-example"})
        fstat = os.fstat

        def theirs(fd):
            st = list(fstat(fd))
            st[stat.ST_UID] += 1
            return os.stat_result(st)

        with mock.patch.object(wg.os, "fstat", theirs):
            self.assertEqual(wg.approved("s1"), set())
        moved = os.path.join(self.tmp.name, "moved.json")
        os.rename(path, moved)
        os.symlink(moved, path)
        self.assertEqual(wg.approved("s1"), set())
        os.unlink(path)
        os.mkfifo(path)
        self.assertEqual(wg.approved("s1"), set())
        os.unlink(path)
        for damaged in ({"prod-example": False}, "prod-example", ["prod-example", 1], ["prod-example", ["x"]], 3, None):
            with self.subTest(damaged=damaged):
                with open(path, "w", encoding="utf-8") as f:
                    json.dump(damaged, f)
                self.assertEqual(wg.approved("s1"), set())
                self.assertIn("prod-example", self.reason())

    def test_remember_writes_only_through_a_new_temporary_file(self):
        wg.state_dir()
        other = os.path.join(self.tmp.name, "other.txt")
        with open(other, "w", encoding="utf-8") as f:
            f.write("keep me")
        path = wg._state_file("s1")
        os.symlink(other, f"{path}.{os.getpid()}.tmp")
        wg.remember("s1", ["prod-example"])
        with open(other, encoding="utf-8") as f:
            self.assertEqual(f.read(), "keep me")
        self.assertEqual(wg.approved("s1"), {"prod-example"})
        self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)

    def test_a_failed_write_leaves_no_temporary_file(self):
        wg.state_dir()
        with mock.patch.object(wg.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                wg.remember("s1", ["prod-example"])
        self.assertEqual(os.listdir(self.base), [])


class ScriptTests(unittest.TestCase):
    def run_script(self, payload, config=CONFIG):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = os.path.join(tmp, "write-gate.json")
            with open(cfg, "w", encoding="utf-8") as f:
                json.dump(config, f)
            env = dict(os.environ, WRITE_GATE_STATE_DIR=os.path.join(tmp, "state"))
            r = subprocess.run([sys.executable, SCRIPT, "--config", cfg], input=payload, capture_output=True, text=True, env=env, timeout=30)
            return r

    def test_end_to_end_ask(self):
        payload = json.dumps({"hook_event_name": "PreToolUse", "session_id": "abc", "tool_name": "mcp__patchbay__example-remote__create_item", "tool_input": {"owner": "deploy-bot@example.com"}})
        r = self.run_script(payload)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"], "ask")

    def test_end_to_end_silent(self):
        payload = json.dumps({"hook_event_name": "PreToolUse", "session_id": "abc", "tool_name": "Read", "tool_input": {"file_path": "/path/to/x"}})
        r = self.run_script(payload)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip(), "")

    def test_a_config_that_is_not_an_object_fails_closed(self):
        payload = json.dumps({"hook_event_name": "PreToolUse", "tool_name": "Read", "tool_input": {}})
        r = self.run_script(payload, config=["not", "an", "object"])
        self.assertEqual(r.returncode, 0, r.stderr)
        out = json.loads(r.stdout)["hookSpecificOutput"]
        self.assertEqual(out["permissionDecision"], "ask")
        self.assertIn("config problem", out["permissionDecisionReason"])

    def test_garbage_input_fails_closed(self):
        r = self.run_script("not json")
        self.assertEqual(json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"], "ask")

    def run_bytes(self, payload, extra_env=None):
        with tempfile.TemporaryDirectory() as tmp:
            cfg = os.path.join(tmp, "write-gate.json")
            with open(cfg, "w", encoding="utf-8") as f:
                json.dump(CONFIG, f)
            env = dict(os.environ, WRITE_GATE_STATE_DIR=os.path.join(tmp, "state"), **(extra_env or {}))
            return subprocess.run([sys.executable, SCRIPT, "--config", cfg], input=payload, capture_output=True, env=env, timeout=30)

    def test_utf8_input_is_read_as_utf8_whatever_the_locale(self):
        payload = json.dumps({"hook_event_name": "PreToolUse", "tool_name": "mcp__patchbay__example-remote__create_item", "tool_input": {"note": "\u201cquoted\u201d", "owner": "deploy-bot@example.com"}}, ensure_ascii=False).encode("utf-8")
        r = self.run_bytes(payload, {"PYTHONIOENCODING": "cp1252", "PYTHONUTF8": "0"})
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"], "ask")

    def test_input_that_is_not_utf8_fails_closed(self):
        r = self.run_bytes(b'{"tool_name": "\xff"}')
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["hookSpecificOutput"]["permissionDecision"], "ask")

    def test_an_internal_error_fails_closed(self):
        import contextlib
        import io
        payload = json.dumps({"hook_event_name": "PreToolUse", "tool_name": "Read", "tool_input": {}}).encode("utf-8")
        out = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            cfg = os.path.join(tmp, "write-gate.json")
            with open(cfg, "w", encoding="utf-8") as f:
                json.dump(CONFIG, f)
            with mock.patch.object(wg, "decide", side_effect=RuntimeError("boom")), \
                    mock.patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO(payload), encoding="utf-8")), \
                    contextlib.redirect_stdout(out):
                self.assertEqual(wg.main(["--config", cfg]), 0)
        self.assertEqual(json.loads(out.getvalue())["hookSpecificOutput"]["permissionDecision"], "ask")


if __name__ == "__main__":
    unittest.main()
