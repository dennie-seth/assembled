// T-0517: the ci-board.yml `paths` triggers must cover every repository file the board suite
// reads, so a change to only an agent/rule/skill file or a doc still starts the board job.
//
// The reads are found by an fs read recorder (test/setup/fsReadRecorder.js), never by comparing
// the workflow with a hand-kept list. The whole-suite verdict is given once, after the last test
// file, by test/globalSetup/ciTriggerReads.js (it fails the run); this file tests the pieces and
// the check's ability to fail. What counts as a read: docs/ci-notes.md, "T-0517".
import { describe, it, expect } from "vitest";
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
  evaluateCoverage
} from "./support/ciTriggerPaths.js";
import { listTestFiles } from "./globalSetup/ciTriggerReads.js";

const boardDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(boardDir, "..", "..");
const workflowPath = path.join(repoRoot, ".github", "workflows", "ci-board.yml");
const vitestBin = path.join(boardDir, "node_modules", "vitest", "vitest.mjs");

function runFixtureSuite(logPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [vitestBin, "run", "--config", "test/fixtures/ciBoardTriggerPaths/vitest.config.js"],
      {
        cwd: boardDir,
        env: { ...process.env, BOARD_FS_READ_LOG: logPath, CI: "1" },
        stdio: ["ignore", "pipe", "pipe"]
      }
    );
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out }));
  });
}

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

describe("listTestFiles", () => {
  it("finds the suite's own test files and not the Playwright specs", () => {
    const files = listTestFiles(boardDir);
    expect(files).toContain("test/ciBoardTriggerPaths.test.js");
    expect(files.some((f) => f.startsWith("test/browser/"))).toBe(false);
  });
});
