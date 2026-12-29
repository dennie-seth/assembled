"""Tests for tools/run_client_tests.py. Run: python -m unittest discover -s tests -p test_run_client_tests.py"""

import contextlib
import io
import os
import re
import stat
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
import run_client_tests as runner  # noqa: E402


class JudgeTest(unittest.TestCase):
    def test_clean_pass(self):
        self.assertTrue(runner.judge("t", 0, "T-0001 PASS: fine\n").ok)

    def test_real_success_lines_are_accepted(self):
        for line in (
            "T-0063 PASS: verified",
            "T-0120-presentation PASS: verified",
            "SMOKE TEST PASS: AssembledPing loaded",
            "\x1b[92mT-0063 PASS: verified\x1b[0m",
        ):
            with self.subTest(line=line):
                self.assertTrue(runner.judge("t", 0, line + "\n").ok)

    def test_a_line_that_only_mentions_pass_is_a_failure(self):
        for line in ("did not PASS", "T-0063 did not PASS: timeout", "expected PASS", "PASS"):
            with self.subTest(line=line):
                self.assertFalse(runner.judge("t", 0, line + "\n").ok)

    def test_pass_line_with_script_error_is_a_failure(self):
        result = runner.judge("t", 0, "SCRIPT ERROR: Invalid call.\nT-0001 PASS: fine\n")
        self.assertFalse(result.ok)
        self.assertIn("although it reported PASS", result.reason)

    def test_coloured_script_error_is_seen(self):
        self.assertFalse(
            runner.judge("t", 0, "\x1b[91mSCRIPT\x1b[0m ERROR: x\nT-0001 PASS: x\n").ok
        )

    def test_nonzero_exit(self):
        self.assertFalse(runner.judge("t", 1, "T-0001 PASS: x\n").ok)

    def test_silent_exit_zero(self):
        self.assertFalse(runner.judge("t", 0, "").ok)

    def test_timeout(self):
        self.assertFalse(runner.judge("t", None, "T-0001 PASS: x\n").ok)

    def test_expected_engine_error_lines_do_not_fail_a_test(self):
        self.assertTrue(runner.judge("t", 0, "ERROR: layout missing\nT-0001 PASS: x\n").ok)


class ClientTestsPrintAcceptedFormTest(unittest.TestCase):
    def test_every_client_test_has_an_accepted_success_line(self):
        printed = re.compile(r'print\(\s*"([^"\n]*)"')
        missing = []
        for path in sorted(Path(__file__).resolve().parent.glob("*.gd")):
            text = path.read_text(encoding="utf-8")
            if not any(runner.PASS_LINE.search(m) for m in printed.findall(text)):
                missing.append(path.name)
        self.assertEqual(missing, [], f"no accepted success line in: {missing}")


@unittest.skipIf(os.name == "nt", "uses a shell script as a stand-in for godot")
class MainTest(unittest.TestCase):
    def run_main(self, body: str, *extra: str, names=("test_a.gd", "test_b.gd")) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            (project / "tests").mkdir()
            for name in names:
                (project / "tests" / name).write_text("")
            fake = project / "godot"
            fake.write_text("#!/bin/sh\n" + body)
            fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                code = runner.main(["--project", tmp, "--godot", str(fake), *extra])
            return code, out.getvalue()

    def test_all_pass(self):
        self.assertEqual(self.run_main("echo T-0001 PASS: ok\n")[0], 0)

    def test_one_failure_fails_the_run(self):
        code, out = self.run_main('case "$3" in *b.gd) exit 1;; esac; echo T-0001 PASS: ok\n')
        self.assertEqual(code, 1)
        self.assertIn("1 passed, 1 failed", out)

    def test_no_match_is_an_error(self):
        self.assertEqual(self.run_main("echo T-0001 PASS: ok\n", "nothing")[0], 2)

    def test_file_matching_both_patterns_runs_once(self):
        code, out = self.run_main(
            "echo T-0001 PASS: ok\n", names=("test_example_test.gd",)
        )
        self.assertEqual(code, 0)
        self.assertEqual(out.count("test_example_test"), 1)
        self.assertIn("1 passed, 0 failed", out)

    def test_smoke_test_is_still_found(self):
        code, out = self.run_main("echo SMOKE TEST PASS: ok\n", names=("smoke_test.gd",))
        self.assertEqual(code, 0)
        self.assertIn("smoke_test", out)

    def test_hang_is_reported(self):
        code, out = self.run_main("exec sleep 5\n", "--timeout", "0.3")
        self.assertEqual(code, 1)
        self.assertIn("timed out", out)


if __name__ == "__main__":
    unittest.main()
