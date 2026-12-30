#!/usr/bin/env python3
"""Run the client's headless Godot tests and refuse false greens.

A GDScript runtime or parse error does not stop a test script: the failing
function returns early and the script can still print PASS and exit 0. This
runner therefore counts a test as passed only if it exits 0, prints a PASS
line, and logs no script error.

Each test gets its own HOME, because several of them write user:// files.

Usage (from client/, after `godot --headless --import`):
    python tools/run_client_tests.py [--jobs N] [--timeout S] [pattern ...]
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

SCRIPT_ERROR = re.compile(r"SCRIPT ERROR|Parse Error|Compile Error|Failed to load script")
PASS_LINE = re.compile(r"^(?:T-\d{4}(?:-[A-Za-z0-9_-]+)?|SMOKE TEST) PASS: ", re.MULTILINE)
ANSI = re.compile(r"\x1b\[[0-9;]*[a-zA-Z]")


# *.gd files under tests/ that are deliberately not tests, as path relative to
# tests/ (posix separators) -> reason. Keep it short; empty is fine.
HELPER_FILES: dict[str, str] = {}


def find_runnable(tests_dir: Path) -> list[Path]:
    """The test scripts this runner starts: top-level `*_test.gd` and `test_*.gd`."""
    return sorted(set(tests_dir.glob("*_test.gd")) | set(tests_dir.glob("test_*.gd")))


def find_unaccounted_files(
    tests_dir: Path, helpers: dict[str, str]
) -> tuple[list[str], list[str]]:
    """Return (gd files neither run nor listed as helpers, listed helpers that are gone)."""
    run = {p.relative_to(tests_dir).as_posix() for p in find_runnable(tests_dir)}
    every = {p.relative_to(tests_dir).as_posix() for p in tests_dir.rglob("*.gd")}
    unrun = sorted(every - run - set(helpers))
    stale = sorted(h for h in helpers if h not in every)
    return unrun, stale


@dataclass
class Result:
    name: str
    ok: bool
    reason: str
    output: str


def judge(name: str, exit_code: int | None, output: str) -> Result:
    """Turn one test's exit code and log into a verdict. None means it timed out."""
    output = ANSI.sub("", output)
    if exit_code is None:
        return Result(name, False, "timed out", output)
    errors = SCRIPT_ERROR.findall(output)
    passed = PASS_LINE.search(output) is not None
    if errors:
        claim = " although it reported PASS" if passed and exit_code == 0 else ""
        return Result(name, False, f"{len(errors)} script error line(s){claim}", output)
    if exit_code != 0:
        return Result(name, False, f"exit code {exit_code}", output)
    if not passed:
        return Result(name, False, "exit code 0 but no PASS line", output)
    return Result(name, True, "ok", output)


def run_one(godot: str, project: Path, script: Path, timeout: float) -> Result:
    with tempfile.TemporaryDirectory(prefix="client-test-") as home:
        env = {**os.environ, "HOME": home, "XDG_DATA_HOME": home, "APPDATA": home}
        try:
            done = subprocess.run(
                [godot, "--headless", "--script", f"tests/{script.name}"],
                cwd=project, env=env, timeout=timeout,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            )
        except subprocess.TimeoutExpired as exc:
            return judge(script.stem, None, (exc.stdout or b"").decode("utf-8", "replace"))
    return judge(script.stem, done.returncode, done.stdout.decode("utf-8", "replace"))


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("patterns", nargs="*", help="only run tests whose name contains one of these")
    parser.add_argument("--project", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--godot", default=os.environ.get("GODOT", "godot"))
    parser.add_argument("--jobs", type=int, default=min(6, os.cpu_count() or 1))
    parser.add_argument("--timeout", type=float, default=120.0)
    args = parser.parse_args(argv)

    tests_dir = args.project / "tests"
    scripts = find_runnable(tests_dir)
    unrun, stale = find_unaccounted_files(tests_dir, HELPER_FILES)
    problems = [f"stale HELPER_FILES entry (file is gone): {h}" for h in stale]
    if not args.patterns:
        problems += [
            f"test file not run: {u} (name it test_*.gd at the top of tests/, "
            "or list it in HELPER_FILES with a reason)"
            for u in unrun
        ]
    if problems:
        print("\n".join(problems), file=sys.stderr)
        return 2
    if args.patterns:
        scripts = [s for s in scripts if any(p in s.stem for p in args.patterns)]
    if not scripts:
        print("no tests matched", file=sys.stderr)
        return 2

    with ThreadPoolExecutor(max_workers=args.jobs) as pool:
        results = list(
            pool.map(lambda s: run_one(args.godot, args.project, s, args.timeout), scripts)
        )
    for r in results:
        print(f"{'PASS' if r.ok else 'FAIL'}  {r.name}  ({r.reason})")
    failed = [r for r in results if not r.ok]
    print(f"{len(results) - len(failed)} passed, {len(failed)} failed")
    for r in failed:
        print(f"\n===== {r.name} ({r.reason}) =====")
        print(r.output.rstrip())
        print(f"===== end {r.name} =====")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
