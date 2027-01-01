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


_PRINTED = re.compile(r'print\(\s*"([^"\n]*)"')


def find_files_without_success_line(tests_dir: Path, helpers) -> list[str]:
    """`*.gd` files under tests_dir with no accepted success line, except listed helpers.

    Files are named by posix path from tests_dir, as `find_unaccounted_files` does, so a
    helper in a subfolder is skipped by that path and a same-named top-level file is not.
    """
    missing = []
    for path in sorted(tests_dir.rglob("*.gd")):
        rel = path.relative_to(tests_dir).as_posix()
        if rel in helpers:
            continue
        text = path.read_text(encoding="utf-8")
        if not any(runner.PASS_LINE.search(m) for m in _PRINTED.findall(text)):
            missing.append(rel)
    return missing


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


class FindFilesWithoutSuccessLineTest(unittest.TestCase):
    def make_tree(self, root: Path, files: dict[str, str]) -> None:
        for rel, text in files.items():
            path = root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(text, encoding="utf-8")

    def test_listed_helper_is_skipped_and_unlisted_file_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(
                root,
                {
                    "test_ok.gd": 'print("T-0001 PASS: ok")\n',
                    "helper.gd": "extends RefCounted\n",
                    "stray.gd": "extends RefCounted\n",
                },
            )
            self.assertEqual(
                find_files_without_success_line(root, {"helper.gd": "not a test"}),
                ["stray.gd"],
            )

    def test_empty_helper_list_checks_every_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(root, {"a.gd": "", "b.gd": 'print("T-0001 PASS: ok")\n'})
            self.assertEqual(find_files_without_success_line(root, {}), ["a.gd"])

    def test_subfolder_helper_is_named_by_path_and_same_name_at_top_is_checked(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.make_tree(root, {"lib/helper.gd": "", "helper.gd": ""})
            self.assertEqual(
                find_files_without_success_line(root, {"lib/helper.gd": "not a test"}),
                ["helper.gd"],
            )


class ClientTestsPrintAcceptedFormTest(unittest.TestCase):
    def test_every_client_test_has_an_accepted_success_line(self):
        missing = find_files_without_success_line(
            Path(__file__).resolve().parent, runner.HELPER_FILES
        )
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

    def test_failed_tests_output_is_printed_under_its_name(self):
        body = (
            'case "$3" in *b.gd) echo UNIQUE_DIAGNOSTIC_LINE; exit 1;; esac; '
            "echo T-0001 PASS: PASSING_TEST_OUTPUT\n"
        )
        code, out = self.run_main(body)
        self.assertEqual(code, 1)
        self.assertRegex(out, r"(?m)^=+ .*test_b.* =+$")
        self.assertIn("UNIQUE_DIAGNOSTIC_LINE", out)
        self.assertLess(out.index("1 passed, 1 failed"), out.index("UNIQUE_DIAGNOSTIC_LINE"))
        self.assertNotIn("PASSING_TEST_OUTPUT", out)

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

    def test_hang_is_reported_as_a_failure_of_that_test(self):
        body = 'case "$3" in *b.gd) exec sleep 5;; esac; echo T-0001 PASS: ok\n'
        code, out = self.run_main(body, "--timeout", "1")
        self.assertEqual(code, 1)
        self.assertRegex(out, r"FAIL  test_b  \(timed out\)")
        self.assertRegex(out, r"PASS  test_a  ")
        self.assertIn("1 passed, 1 failed", out)

    def test_empty_tests_dir_is_an_error_not_a_pass(self):
        code, _ = self.run_main("echo T-0001 PASS: ok\n", names=())
        self.assertNotEqual(code, 0)


@unittest.skipIf(os.name == "nt", "uses a shell script as a stand-in for godot")
class UnrunFileCheckTest(unittest.TestCase):
    """Without a pattern, every *.gd under tests/ must be run or be a named helper."""

    def run_main(self, files, *extra, helpers=None):
        with tempfile.TemporaryDirectory() as tmp:
            project = Path(tmp)
            for rel in files:
                path = project / "tests" / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text("")
            fake = project / "godot"
            fake.write_text("#!/bin/sh\necho T-0001 PASS: ok\n")
            fake.chmod(fake.stat().st_mode | stat.S_IXUSR)
            out = io.StringIO()
            saved = runner.HELPER_FILES
            runner.HELPER_FILES = helpers if helpers is not None else {}
            try:
                with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                    code = runner.main(["--project", tmp, "--godot", str(fake), *extra])
            finally:
                runner.HELPER_FILES = saved
            return code, out.getvalue()

    def test_file_with_an_unusual_name_is_an_error_that_names_it(self):
        code, out = self.run_main(["test_a.gd", "checks_rooms.gd"])
        self.assertEqual(code, 2)
        self.assertIn("checks_rooms.gd", out)

    def test_file_in_a_subfolder_is_an_error_that_names_it(self):
        code, out = self.run_main(["test_a.gd", "sub/test_deep.gd"])
        self.assertEqual(code, 2)
        self.assertIn("sub/test_deep.gd", out)

    def test_nothing_is_run_when_a_file_is_unrun(self):
        _, out = self.run_main(["test_a.gd", "odd.gd"])
        self.assertNotIn("passed", out)

    def test_listed_helper_is_allowed(self):
        code, _ = self.run_main(
            ["test_a.gd", "helper_fixture.gd"],
            helpers={"helper_fixture.gd": "shared fixture, not a test"},
        )
        self.assertEqual(code, 0)

    def test_listed_helper_in_a_subfolder_is_allowed(self):
        code, _ = self.run_main(
            ["test_a.gd", "lib/util.gd"], helpers={"lib/util.gd": "utility"}
        )
        self.assertEqual(code, 0)

    def test_listed_helper_that_no_longer_exists_is_an_error(self):
        code, out = self.run_main(["test_a.gd"], helpers={"gone.gd": "was a fixture"})
        self.assertEqual(code, 2)
        self.assertIn("gone.gd", out)

    def test_pattern_run_skips_the_unrun_check(self):
        code, out = self.run_main(["test_a.gd", "test_b.gd", "odd.gd"], "test_a")
        self.assertEqual(code, 0)
        self.assertIn("1 passed, 0 failed", out)

    def test_smoke_test_and_plain_files_all_run(self):
        code, out = self.run_main(["smoke_test.gd", "test_a.gd"])
        self.assertEqual(code, 0)
        self.assertIn("2 passed, 0 failed", out)

    def test_real_tests_dir_has_no_unrun_file(self):
        tests = Path(__file__).resolve().parent
        self.assertEqual(runner.find_unaccounted_files(tests, runner.HELPER_FILES), ([], []))


if __name__ == "__main__":
    unittest.main()
