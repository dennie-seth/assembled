#!/usr/bin/env node
/**
 * The command an agent or the runner invokes to answer "is this card approved?" (T-0307).
 *
 *   node tools/board/scripts/checkApproval.js <T-NNNN>
 *
 * Asks the live board first. When the board is unreachable it falls back to the snapshot a plain
 * `git fetch` last left in origin/board/approval-data (T-0521; it fetches nothing itself and never
 * reads a file of the working tree), and then only if that is fresh or says the card isn't gated (see
 * src/lib/approvalCheck.js). With no fetched snapshot the answer is "could not be verified", never
 * approved. Never reads the ledger as if it were the answer on its own -- that misreading is exactly
 * what burned five T-0274 runs.
 *
 * Prints the verdict as JSON on stdout. Exit code 0 means the card may proceed (approved, or
 * never required approval); exit code 1 means the gate is refused -- check `verified` in the
 * output to tell a genuine "not approved" apart from "the board could not be reached".
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkApproval, DEFAULT_FRESHNESS_BUDGET_MS } from "../src/lib/approvalCheck.js";
import { DEFAULT_BOARD_PORT } from "../src/lib/agentCurlPolicy.js";
import { readFetchedSnapshot, APPROVAL_DATA_BRANCH } from "../src/lib/approvalSnapshotSource.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

async function main() {
  const taskId = process.argv[2];
  if (!taskId) {
    console.error("Usage: node tools/board/scripts/checkApproval.js <T-NNNN>");
    process.exitCode = 1;
    return;
  }

  const boardBaseUrl =
    process.env.BOARD_BASE_URL || `http://127.0.0.1:${process.env.BOARD_PORT || DEFAULT_BOARD_PORT}`;
  const gitCwd = process.env.BOARD_GIT_CWD || REPO_ROOT;
  // Counts only when finite and above 0; otherwise the default applies, and stderr says so when it was set.
  const rawBudget = process.env.BOARD_APPROVAL_FRESHNESS_BUDGET_MS;
  const parsedBudget = rawBudget === undefined || rawBudget.trim() === "" ? Number.NaN : Number(rawBudget);
  const budgetUsable = Number.isFinite(parsedBudget) && parsedBudget > 0;
  if (rawBudget !== undefined && !budgetUsable) {
    console.error(`BOARD_APPROVAL_FRESHNESS_BUDGET_MS is "${rawBudget}", which is not a finite number above 0; using ${DEFAULT_FRESHNESS_BUDGET_MS} ms (5 minutes).`);
  }
  const freshnessBudgetMs = budgetUsable ? parsedBudget : DEFAULT_FRESHNESS_BUDGET_MS;

  const verdict = await checkApproval({
    taskId,
    ledgerPath: `origin/${APPROVAL_DATA_BRANCH}`,
    readLedgerFn: () => readFetchedSnapshot({ cwd: gitCwd }),
    boardBaseUrl,
    freshnessBudgetMs
  });
  console.log(JSON.stringify(verdict, null, 2));

  if (verdict.requiresApproval && !verdict.approved) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
