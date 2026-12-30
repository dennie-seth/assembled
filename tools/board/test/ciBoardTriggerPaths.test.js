// T-0517: the ci-board.yml `paths` triggers must cover every repository file the board suite
// reads, so a change to only an agent/rule/skill file or a doc still starts the board job.
//
// The reads are found by an fs read recorder (test/setup/fsReadRecorder.js), never by comparing
// the workflow with a hand-kept list. The whole-suite verdict is given once, after the last test
// file, by test/globalSetup/ciTriggerReads.js (it fails the run); this file tests the pieces and
// the check's ability to fail. What counts as a read: docs/ci-notes.md, "T-0517".
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { rmTemp } from "./helpers/rmTemp.js";
import {
  globMatches,
  matchesPaths,
  parseWorkflowPaths,
  repoRelative,
  readRecordLog,
  requireRunMarker,
  fullRunStatus,
  evaluateCoverage
} from "./support/ciTriggerPaths.js";
import { listTestFiles } from "./globalSetup/ciTriggerReads.js";
import { recordModuleImports } from "./support/recordModuleImports.js";

const boardDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(boardDir, "..", "..");
const workflowPath = path.join(repoRoot, ".github", "workflows", "ci-board.yml");
const vitestBin = path.join(boardDir, "node_modules", "vitest", "vitest.mjs");

/**
 * Runs a fixture in its own vitest process. `log` is handed over as BOARD_FS_READ_LOG; without it
 * the variable is removed, so the real teardown (`realTeardown`) makes its own log.
 */
function runFixture({ file, log, realTeardown = false, scenario, args = [] }) {
  const env = { ...process.env, CI: "1", T_0517_FIXTURE: file };
  delete env.BOARD_FS_READ_LOG;
  if (log) env.BOARD_FS_READ_LOG = log;
  if (realTeardown) env.T_0517_REAL_TEARDOWN = "1";
  if (scenario) env.T_0517_SCENARIO = scenario;
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [vitestBin, "run", "--config", "test/fixtures/ciBoardTriggerPaths/vitest.config.js", ...args],
      { cwd: boardDir, env, stdio: ["ignore", "pipe", "pipe"] }
    );
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out }));
  });
}
const FX = "test/fixtures/ciBoardTriggerPaths";
const runFixtureSuite = (log) => runFixture({ file: `${FX}/readsOutside.fixture.js`, log });
const runScenario = (scenario, args = []) =>
  runFixture({ file: `${FX}/scenarios.fixture.js`, realTeardown: true, scenario, args });

describe("globMatches (GitHub Actions path filter semantics)", () => {
  it("`**` crosses directories, `*` does not", () => {
    expect(globMatches("docs/**", "docs/design/x.md")).toBe(true);
    expect(globMatches("docs/*", "docs/design/x.md")).toBe(false);
    expect(globMatches("docs/*", "docs/x.md")).toBe(true);
    expect(globMatches("CLAUDE.md", "CLAUDE.md")).toBe(true);
    expect(globMatches("CLAUDE.md", "docs/CLAUDE.md")).toBe(false);
    expect(globMatches("**/*.md", "a/b/c.md")).toBe(true);
  });

  it("a directory read is covered when files beneath it would match", () => {
    expect(matchesPaths("docs/design", ["docs/**"], { isDir: true })).toBe(true);
    expect(matchesPaths("docs/design", ["tools/**"], { isDir: true })).toBe(false);
  });

  // A listing changes when any new file appears directly in the folder, whatever its name.
  it.each([
    ["docs/**", true],
    ["docs/design/*", true],
    ["docs/design/*.md", false],
    ["docs/design/a.md", false]
  ])("a listing of docs/design against %s is covered: %s", (pattern, covered) => {
    expect(matchesPaths("docs/design", [pattern], { isDir: true })).toBe(covered);
  });
});

describe("repoRelative", () => {
  it("ignores temp folders, node_modules, .git and anything outside the repo", () => {
    expect(repoRelative(path.join(os.tmpdir(), "x", "a.md"), repoRoot)).toBe(null);
    expect(repoRelative(path.join(repoRoot, "tools/board/node_modules/a/b.js"), repoRoot)).toBe(
      null
    );
    expect(repoRelative(path.join(repoRoot, ".git/HEAD"), repoRoot)).toBe(null);
    expect(repoRelative("/etc/hostname", repoRoot)).toBe(null);
    expect(repoRelative(path.join(repoRoot, "docs/a.md"), repoRoot)).toBe("docs/a.md");
  });

  it("still reports reads of a checkout that is itself inside the temp folder", () => {
    const root = path.join(os.tmpdir(), "t0517-checkout", "repo");
    expect(repoRelative(path.join(root, "docs/a.md"), root)).toBe("docs/a.md");
    expect(repoRelative(path.join(root, "node_modules/x.js"), root)).toBe(null);
    expect(repoRelative(path.join(os.tmpdir(), "t0517-checkout", "other.txt"), root)).toBe(null);
  });
});

describe("the log", () => {
  it("is an error when missing, when a line cannot be read, and when no file wrote a marker", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0517-log-"));
    try {
      const log = path.join(dir, "reads.jsonl");
      expect(() => readRecordLog(log)).toThrow(/missing/);
      fs.writeFileSync(log, '{"kind":"run","testFile":"a"}\nnot json\n');
      expect(() => readRecordLog(log)).toThrow(/line 2/);
      expect(() => requireRunMarker([])).toThrow(/no test file/);
      expect(() => requireRunMarker([{ kind: "file", file: "x" }])).toThrow(/no test file/);
      expect(() => requireRunMarker([{ kind: "run", testFile: "a" }])).not.toThrow();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fullRunStatus", () => {
  const all = ["test/a.test.js", "test/b.test.js"];
  it("is a full run only when every file ran and no test name filter is set", () => {
    expect(fullRunStatus({ ran: new Set(all), allFiles: all })).toEqual({ fullRun: true, reason: null });
    const filtered = fullRunStatus({ ran: new Set(all), allFiles: all, testNamePattern: /x/ });
    expect(filtered.fullRun).toBe(false);
    expect(filtered.reason).toMatch(/-t/);
    const some = fullRunStatus({ ran: new Set(["test/a.test.js"]), allFiles: all });
    expect(some.fullRun).toBe(false);
    expect(some.reason).toMatch(/1 of 2/);
  });
});

describe("recordModuleImports", () => {
  it("fails the run, and changes nothing else, when the log cannot be written", async () => {
    const saved = { code: process.exitCode, log: process.env.BOARD_FS_READ_LOG };
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.env.BOARD_FS_READ_LOG = path.join(os.tmpdir(), "t0517-no-such-dir", "x", "reads.jsonl");
      const resolved = { id: path.join(repoRoot, "LICENSE") };
      const out = await recordModuleImports().resolveId.call(
        { resolve: async () => resolved },
        "x",
        path.join(boardDir, "test", "a.test.js"),
        {}
      );
      expect(out).toBe(resolved);
      expect(process.exitCode).toBe(1);
    } finally {
      spy.mockRestore();
      process.exitCode = saved.code;
      if (saved.log === undefined) delete process.env.BOARD_FS_READ_LOG;
      else process.env.BOARD_FS_READ_LOG = saved.log;
    }
  });
});

describe("ci-board.yml triggers", () => {
  const triggers = parseWorkflowPaths(fs.readFileSync(workflowPath, "utf8"));

  it("pull_request and push have the same, non-empty paths", () => {
    expect(triggers.pull_request.length).toBeGreaterThan(0);
    expect(triggers.push).toEqual(triggers.pull_request);
  });

  it.each([
    ".claude/agents/infra.md",
    ".claude/rules/js.md",
    ".claude/skills/tdd/SKILL.md",
    "CLAUDE.md"
  ])("a change to only %s starts the board job", (file) => {
    expect(matchesPaths(file, triggers.pull_request)).toBe(true);
    expect(matchesPaths(file, triggers.push)).toBe(true);
  });
});

describe("evaluateCoverage", () => {
  const same = { pull_request: ["tools/board/**"], push: ["tools/board/**"] };
  const read = (file, kind = "file") => ({
    test: "t",
    testFile: "test/a.test.js",
    file: path.join(repoRoot, file),
    kind
  });

  it("names the test and the file of a read outside the list", () => {
    const problems = evaluateCoverage({
      records: [read("docs/x.md")],
      repoRoot,
      triggers: same,
      fullRun: false
    });
    expect(problems).toEqual([
      "test/a.test.js > t reads docs/x.md, which ci-board.yml `paths` does not cover"
    ]);
  });

  it("reports an entry no read needs only for a full run", () => {
    const base = { records: [read("tools/board/a.js")], repoRoot, triggers: same };
    expect(evaluateCoverage({ ...base, fullRun: true })).toEqual([]);
    const wide = { pull_request: ["tools/board/**", "docs/**"], push: ["tools/board/**", "docs/**"] };
    expect(evaluateCoverage({ ...base, triggers: wide, fullRun: false })).toEqual([]);
    expect(evaluateCoverage({ ...base, triggers: wide, fullRun: true })).toEqual([
      'ci-board.yml `paths` entry "docs/**" covers no file any board test reads'
    ]);
  });

  it("reports pull_request and push disagreeing", () => {
    const problems = evaluateCoverage({
      records: [],
      repoRoot,
      triggers: { pull_request: ["a/**"], push: ["b/**"] },
      fullRun: false
    });
    expect(problems).toEqual(["ci-board.yml: `pull_request` and `push` have different `paths`"]);
  });

  it("does not count a folder listing as uncovered when a file under it would be covered", () => {
    expect(
      evaluateCoverage({
        records: [read("tools/board", "dir")],
        repoRoot,
        triggers: same,
        fullRun: false
      })
    ).toEqual([]);
  });
});

describe("the read check can fail", () => {
  it("reports the test name and file of a repo read outside the list, and ignores the rest", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0517-"));
    try {
      const log = path.join(dir, "reads.jsonl");
      const res = await runFixtureSuite(log);
      expect(res.status, res.out).toBe(0);
      const triggers = { pull_request: ["tools/board/**"], push: ["tools/board/**"] };
      const records = readRecordLog(log);
      // Only LICENSE: temp folders, node_modules, a missing file and an existence check are not.
      expect(evaluateCoverage({ records, repoRoot, triggers, fullRun: false }).sort()).toEqual([
        "test/fixtures/ciBoardTriggerPaths/readsOutside.fixture.js > (module import) reads " +
          "assets/final/palette/home_palette.json, which ci-board.yml `paths` does not cover",
        "test/fixtures/ciBoardTriggerPaths/readsOutside.fixture.js > fixture > reads LICENSE reads " +
          "LICENSE, which ci-board.yml `paths` does not cover"
      ]);
      const covered = {
        pull_request: [...triggers.pull_request, "LICENSE", "assets/final/palette/**"],
        push: []
      };
      covered.push = covered.pull_request;
      expect(evaluateCoverage({ records, repoRoot, triggers: covered, fullRun: false })).toEqual([]);
    } finally {
      await rmTemp(dir);
    }
  }, 120000);
});

describe("the real teardown and the recorder, in real vitest processes", () => {
  const T = 120000;

  it("passes for a run that reads only covered files", async () => {
    const res = await runScenario("clean");
    expect(res.status, res.out).toBe(0);
  }, T);

  it("fails the run for a read outside the list, naming the file", async () => {
    const res = await runScenario("uncovered");
    expect(res.status, res.out).not.toBe(0);
    expect(res.out).toMatch(/reads LICENSE/);
  }, T);

  it.each([
    ["log-deleted", /missing/],
    ["log-garbage", /line \d+/]
  ])("fails the run for a broken log (%s)", async (scenario, message) => {
    const res = await runScenario(scenario);
    expect(res.status, res.out).not.toBe(0);
    expect(res.out).toMatch(message);
  }, T);

  it("fails the run when the recorder cannot write, without changing the read", async () => {
    const res = await runScenario("log-unwritable");
    expect(res.status, res.out).not.toBe(0);
    expect(res.out).toMatch(/could not write to the read log/);
    expect(res.out).not.toMatch(/the read result changed/);
  }, T);

  it("still fails the run for a failed fs.promises read that nobody handles", async () => {
    const res = await runScenario("unhandled");
    expect(res.status, res.out).not.toBe(0);
  }, T);

  it("does not report a failed fs.promises read that the caller handles", async () => {
    const res = await runScenario("handled");
    expect(res.status, res.out).toBe(0);
  }, T);

  it("with -t, skips the unused-entry check and says so in one line", async () => {
    const res = await runScenario("clean", ["-t", "clean"]);
    expect(res.status, res.out).toBe(0);
    const lines = res.out.split("\n").filter((l) => /unused-entry check skipped/.test(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/-t/);
  }, T);

  it("writes a run marker for every test file, also when files share one fs", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0517-mark-"));
    try {
      const log = path.join(dir, "reads.jsonl");
      const res = await runFixture({
        file: `${FX}/marker*.fixture.js`,
        log,
        args: ["--no-isolate", "--maxWorkers=1"]
      });
      expect(res.status, res.out).toBe(0);
      const marked = readRecordLog(log)
        .filter((r) => r.kind === "run")
        .map((r) => r.testFile)
        .sort();
      expect(marked).toEqual([`${FX}/markerA.fixture.js`, `${FX}/markerB.fixture.js`]);
    } finally {
      await rmTemp(dir);
    }
  }, T);

  it("records a stream only once it is open: not for a missing file", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0517-stream-"));
    try {
      const log = path.join(dir, "reads.jsonl");
      const res = await runFixture({ file: `${FX}/streams.fixture.js`, log });
      expect(res.status, res.out).toBe(0);
      const files = readRecordLog(log)
        .filter((r) => r.kind === "file")
        .map((r) => path.basename(r.file));
      expect(files).toContain("CREDITS.md");
      expect(files).not.toContain("NO_SUCH_STREAM_FILE.md");
    } finally {
      await rmTemp(dir);
    }
  }, T);
});

describe("listTestFiles", () => {
  it("finds the suite's own test files and not the Playwright specs", () => {
    const files = listTestFiles(boardDir);
    expect(files).toContain("test/ciBoardTriggerPaths.test.js");
    expect(files.some((f) => f.startsWith("test/browser/"))).toBe(false);
  });
});
