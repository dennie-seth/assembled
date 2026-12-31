#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promises as fs } from "node:fs";
import { FsTaskStore } from "../src/lib/fsTaskStore.js";
import { openDb } from "../src/lib/db/connection.js";
import { DbTaskStore } from "../src/lib/db/dbTaskStore.js";
import { findApprovalDrift } from "../src/lib/approvalProvenanceDrift.js";
import { collectAddedLines } from "../src/lib/gitAddedLines.js";
import { mergeTasksWithLedger } from "../src/lib/approvalLedger.js";
import { loadApprovalSnapshot, describeSnapshot, DEFAULT_MAX_AGE_HOURS } from "../src/lib/approvalSnapshotSource.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
// BOARD_TASKS_DIR: same override the live server (`src/server/index.js`) honors -- lets an
// end-to-end test point this script at a fixture tasks/ directory instead of the real repo's.
const TASKS_DIR = process.env.BOARD_TASKS_DIR || path.join(REPO_ROOT, "tasks");
const DEFAULT_PROVENANCE_PATH = path.join(REPO_ROOT, "ASSET_PROVENANCE.md");
// T-0521: how old the snapshot on the data branch may be. An old snapshot fails the job whether or
// not a claim needed it: "regeneration stopped happening" must be seen, not tolerated.
const SNAPSHOT_MAX_AGE_HOURS = Number(process.env.BOARD_APPROVAL_LEDGER_STALE_HOURS || DEFAULT_MAX_AGE_HOURS);

/**
 * CI-enforced backstop for T-0286 (docs/decision-log.md DL-27): `approvalVerdict` made the board
 * the single approval source of truth, but nothing previously caught `ASSET_PROVENANCE.md`'s own
 * prose sitting stale for days the way T-0257's did (approved on the board 2026-08-30, provenance
 * row still read "Not yet approved," blocking T-0243/T-0244/T-0245/T-0246 on a decision already
 * made). Deliberately independent of any agent's own tool grants -- this is a static, git-only
 * read (task files + the committed provenance file), run by CI on every PR that touches either,
 * so the drift is caught mechanically on the next push rather than by a human noticing.
 */
async function loadLiveTasks() {
  if ((process.env.BOARD_TASK_STORE || "fs") === "db") {
    const db = openDb();
    try {
      return await new DbTaskStore(db).list();
    } finally {
      db.close();
    }
  }
  return new FsTaskStore(TASKS_DIR).list();
}

/**
 * The live store first, the snapshot of the data branch only for the ids it could not resolve.
 *
 * On the board the db is reachable and authoritative, so the snapshot never overrides it. In CI the
 * live store resolves nothing past T-0222, so the snapshot supplies the approval record. If neither
 * resolves an id, `findApprovalDrift` reports `unverifiable-approval-claim` and the gate fails:
 * "couldn't check" never becomes "passed" (T-0286, DL-27).
 */
function mergeWithSnapshot(live, ledger) {
  const { tasks, filledFromLedger } = mergeTasksWithLedger(live, ledger);
  if (filledFromLedger > 0) console.log(`approval snapshot supplied ${filledFromLedger} card(s) the live task store could not resolve.`);
  return tasks;
}

async function main() {
  const provenancePath = process.argv[2] || DEFAULT_PROVENANCE_PATH;
  const baseRef = process.argv[3] || "develop";
  // BOARD_GIT_CWD: lets an end-to-end test point the git-diff scoping at a fixture repo instead
  // of this real checkout -- mirrors BOARD_TASKS_DIR's override pattern above.
  const gitCwd = process.env.BOARD_GIT_CWD || REPO_ROOT;

  // T-0521: the snapshot of the data branch is checked first and always. A missing, old, future-dated
  // or incomplete snapshot fails the job whatever the pull request contains.
  const snapshot = await loadApprovalSnapshot({ cwd: gitCwd, maxAgeHours: SNAPSHOT_MAX_AGE_HOURS });
  console.log(describeSnapshot(snapshot));
  if (!snapshot.ok) {
    console.error("Approval provenance drift check FAILED: the approval snapshot cannot be used.");
    process.exitCode = 1;
    return;
  }

  let provenanceText;
  try {
    provenanceText = await fs.readFile(provenancePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") {
      console.log(`${provenancePath}: no such file -- nothing to check.`);
      return;
    }
    throw err;
  }

  const tasks = mergeWithSnapshot(await loadLiveTasks(), snapshot.ledger);
  // Scopes the loud unresolvable-card-reference drift kind to lines this diff actually adds
  // (see approvalProvenanceDrift.js's `newLines` docstring) -- null (can't compute the diff, e.g.
  // baseRef doesn't exist) falls back to that check's original silent-skip behavior; the other
  // two drift kinds are unaffected either way, since they only ever fire on a genuine board-vs-
  // prose contradiction, not on missing data.
  const relativeProvenancePath = path.relative(gitCwd, provenancePath);
  const newLines = await collectAddedLines({ cwd: gitCwd, baseRef, file: relativeProvenancePath });
  const report = findApprovalDrift({ provenanceText, tasks, newLines });

  if (report.ok) {
    console.log(
      `Approval provenance drift check passed against ${provenancePath} (${tasks.length} task(s) cross-checked).`
    );
    return;
  }

  console.error(`Approval provenance drift FAILED against ${provenancePath}: ${report.drifts.length} issue(s).\n`);
  for (const drift of report.drifts) {
    console.error(`  ${drift.taskId} (${drift.kind}): ${drift.message}`);
  }
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
