"""Tests for tools/run_client_tests.py. Run: python -m unittest discover -s tests -p test_run_client_tests.py"""

import contextlib
import io
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
import run_client_tests as runner  # noqa: E402


class JudgeTest(unittest.TestCase):
    def test_clean_pass(self):
        self.assertTrue(runner.judge("t", 0, "T-1 PASS: fine\n").ok)

    def test_pass_line_with_script_error_is_a_failure(self):
        result = runner.judge("t", 0, "SCRIPT ERROR: Invalid call.\nT-1 PASS: fine\n")
        self.assertFalse(result.ok)
        self.assertIn("although it reported PASS", result.reason)

    def test_coloured_script_error_is_seen(self):
        self.assertFalse(runner.judge("t", 0, "\x1b[91mSCRIPT\x1b[0m ERROR: x\nT-1 PASS\n").ok)

    def test_nonzero_exit(self):
        self.assertFalse(runner.judge("t", 1, "T-1 PASS\n").ok)

    def test_silent_exit_zero(self):
        self.assertFalse(runner.judge("t", 0, "").ok)

    def test_timeout(self):
        self.assertFalse(runner.judge("t", None, "T-1 PASS\n").ok)

    def test_expected_engine_error_lines_do_not_fail_a_test(self):
        self.assertTrue(runner.judge("t", 0, "ERROR: layout missing\nT-1 PASS\n").ok)


@unittest.skipIf(os.name == "nt", "uses a shell script as a stand-in for godot")
class MainTest(unittest.TestCase):
    def run_main(self, body: str, *extra: str) -> tuple[int, str]:
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            (project / "tests").mkdir()
            (project / "tests" / "test_a.gd").write_text("")
            (project / "tests" / "test_b.gd").write_text("")
            fake = project / "godot"
            fake.write_text("#!/bin/sh\n" + body)
            fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                code = runner.main(["--project", tmp, "--godot", str(fake), *extra])
            return code, out.getvalue()

    def test_all_pass(self):
        self.assertEqual(self.run_main("echo PASS\n")[0], 0)

    def test_one_failure_fails_the_run(self):
        code, out = self.run_main('case "$3" in *b.gd) exit 1;; esac; echo PASS\n')
        self.assertEqual(code, 1)
        self.assertIn("1 passed, 1 failed", out)

    def test_no_match_is_an_error(self):
        self.assertEqual(self.run_main("echo PASS\n", "nothing")[0], 2)

    def test_hang_is_reported(self):
        code, out = self.run_main("exec sleep 5\n", "--timeout", "0.3")
        self.assertEqual(code, 1)
        self.assertIn("timed out", out)


if __name__ == "__main__":
    unittest.main()
