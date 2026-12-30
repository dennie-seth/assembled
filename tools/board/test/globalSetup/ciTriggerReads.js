// T-0517: whole-suite check that ci-board.yml `paths` covers every repo file the board tests read.
//
// Setup points BOARD_FS_READ_LOG at a temp log before the workers start, so every worker's
// test/setup/fsReadRecorder.js records into it. Teardown runs once, in the main process, after the
// last test file: the log is a set, so the verdict cannot depend on test order or on how many
// workers ran. (An earlier shape ran a second copy of the suite from inside a test; the two copies
// starved each other and flaked unrelated timing tests.) A run that already has BOARD_FS_READ_LOG
// set -- the fixture run of ciBoardTriggerPaths.test.js -- is left alone.
//
// Same failure wiring as workingTreeGuard.js: throwing alone only logs, process.exitCode fails
// the run. What counts as a read: docs/ci-notes.md, "T-0517".
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rmTemp } from "../helpers/rmTemp.js";
import {
  evaluateCoverage,
  fullRunStatus,
  parseWorkflowPaths,
  requireRunMarker,
  ranTestFiles,
  readRecordLog
} from "../support/ciTriggerPaths.js";

const BOARD_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const REPO_ROOT = path.resolve(BOARD_DIR, "../..");
const WORKFLOW = path.join(REPO_ROOT, ".github", "workflows", "ci-board.yml");

/** Every `*.test.js` the default `include` would pick (test/browser is the Playwright suite). */
export function listTestFiles(boardDir) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".test.js")) out.push(path.relative(boardDir, p).split(path.sep).join("/"));
    }
  };
  walk(path.join(boardDir, "test"));
  return out.filter((f) => !f.startsWith("test/browser/"));
}

export default async function setup(project) {
  if (process.env.BOARD_FS_READ_LOG) return undefined;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "board-fs-reads-"));
  const log = path.join(dir, "reads.jsonl");
  process.env.BOARD_FS_READ_LOG = log;
  const testNamePattern = project?.config?.testNamePattern;

  return async function teardown() {
    delete process.env.BOARD_FS_READ_LOG;
    let failure = null;
    try {
      // Vitest only logs an error thrown here: process.exitCode is what fails the run, so every
      // error -- a problem found, but also a broken log or workflow -- sets it.
      const records = readRecordLog(log);
      requireRunMarker(records);
      // This check reads the workflow itself, which the recorder (main process) does not see.
      records.push({ test: "(ciTriggerReads)", testFile: "(globalSetup)", file: WORKFLOW, kind: "file" });
      const { fullRun, reason } = fullRunStatus({
        ran: ranTestFiles(records),
        allFiles: listTestFiles(BOARD_DIR),
        testNamePattern
      });
      if (!fullRun) console.log(`ci-board paths: unused-entry check skipped (${reason}).`);
      const problems = evaluateCoverage({
        records,
        repoRoot: REPO_ROOT,
        triggers: parseWorkflowPaths(fs.readFileSync(WORKFLOW, "utf8")),
        fullRun
      });
      if (problems.length > 0) {
        throw new Error(
          "ci-board.yml triggers do not match the files the board tests read (T-0517, see " +
            "docs/ci-notes.md):\n" +
            problems.join("\n")
        );
      }
    } catch (e) {
      process.exitCode = 1;
      failure = e;
    }
    try {
      await rmTemp(dir);
    } catch (e) {
      process.exitCode = 1;
      failure ??= e;
    }
    if (failure) throw failure;
  };
}
