// T-0517: the ci-board.yml `paths` triggers must cover every repository file the board suite
// reads, so a change to only an agent/rule/skill file or a doc still starts the board job.
//
// The reads are found by running the rest of the suite with an fs read recorder installed
// (test/setup/fsReadRecorder.js) -- never by comparing the workflow with a hand-kept list.
// What counts as a read: docs/ci-notes.md, "T-0517".
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  globMatches,
  matchesPaths,
  parseWorkflowPaths,
  repoRelative,
  readsOutsidePaths,
  entriesWithoutReads,
  readRecordLog
} from "./support/ciTriggerPaths.js";

const boardDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(boardDir, "..", "..");
const workflowPath = path.join(repoRoot, ".github", "workflows", "ci-board.yml");
const vitestBin = path.join(boardDir, "node_modules", "vitest", "vitest.mjs");
const SELF = "test/ciBoardTriggerPaths.test.js";

function runVitest(args, logPath) {
  const res = spawnSync(process.execPath, [vitestBin, "run", ...args], {
    cwd: boardDir,
    env: { ...process.env, BOARD_FS_READ_LOG: logPath, CI: "1" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  return res;
}

function tmpLog() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0517-"));
  return { dir, log: path.join(dir, "reads.jsonl") };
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

describe("the read check can fail", () => {
  it("reports the test name and file of a repo read outside the list", () => {
    const { dir, log } = tmpLog();
    const res = runVitest(
      ["--config", "test/fixtures/ciBoardTriggerPaths/vitest.config.js"],
      log
    );
    expect(res.status, res.stdout + res.stderr).toBe(0);
    const reads = readRecordLog(log);
    const bad = readsOutsidePaths(reads, repoRoot, ["tools/board/**"]);
    expect(bad).toEqual([
      {
        test: "fixture reads LICENSE",
        testFile: "test/fixtures/ciBoardTriggerPaths/readsOutside.fixture.js",
        file: "LICENSE"
      }
    ]);
    // Covered once the list names it.
    expect(readsOutsidePaths(reads, repoRoot, ["tools/board/**", "LICENSE"])).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 120000);
});

describe("every file the board suite reads is covered by the trigger", () => {
  it("has no read outside `paths`, and no entry without a read", () => {
    const { dir, log } = tmpLog();
    // Everything but this file: it is the one doing the recording, and its own reads (the
    // workflow file) are added below. Order and parallelism of the nested run do not matter,
    // the log is a set.
    runVitest(["--exclude", SELF], log);
    const reads = readRecordLog(log);
    expect(reads.length, "the nested suite recorded nothing").toBeGreaterThan(0);

    const { pull_request: paths, push } = parseWorkflowPaths(fs.readFileSync(workflowPath, "utf8"));
    expect(push).toEqual(paths);

    const outside = readsOutsidePaths(reads, repoRoot, paths).map(
      (r) => `${r.testFile} > ${r.test} reads ${r.file}`
    );
    expect(outside, "board tests read repo files that ci-board.yml `paths` does not cover").toEqual(
      []
    );

    const withSelf = [
      ...reads,
      { test: "(this check)", testFile: SELF, file: workflowPath, kind: "file" }
    ];
    expect(entriesWithoutReads(withSelf, repoRoot, paths)).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  }, 600000);
});
