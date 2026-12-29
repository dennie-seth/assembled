import path from "node:path";
import { promises as fs } from "node:fs";
import { buildApprovalLedger, readApprovalLedger } from "../lib/approvalLedger.js";

/**
 * Regenerates the committed approval ledger inside a card's own worktree, right before
 * `_handlePass` (runOrchestrator.js) commits and pushes it (T-0313).
 *
 * Only a *provenance* branch gets this (T-0504): one whose `ASSET_PROVENANCE.md` differs between
 * its merge base with `origin/develop` and the work about to be committed. Every other branch is
 * *ordinary*: the board adds no refresh and puts the ledger back to its merge-base version, so
 * git sees no change on the branch and takes develop's copy on merge. Two open PRs that each
 * refreshed the ledger used to conflict in that file whatever they were about (PRs 456, 455, 452,
 * 450, and 479 against 480, 2026-12-27). Develop's copy stays current through the 4-hourly export
 * timer and through merged provenance PRs, so it can be some hours old -- which is why a provenance
 * branch whose refresh fails (or whose store returns no cards) is never pushed.
 * The exact branch `LEDGER_REFRESH_BRANCH` is exempt: it exists to change the ledger.
 *
 * Comparison is scoped to the two ledgers' `cards` arrays, never their full JSON -- `generated_at`
 * always differs run to run, so comparing the whole object would "change" the file on every PASS
 * regardless of whether any card's approval state actually moved, turning every unrelated PR into
 * ledger noise. Skipping the write when `cards` already matches is what keeps a no-op regeneration
 * truly silent.
 *
 * Merge-conflict rule for this generated file (a branch that later rebases or merges develop):
 * the ledger is a pure projection of the live board, like a lockfile -- the correct resolution is
 * re-running this function again post-merge, never hand-resolving the JSON diff by eye.
 *
 * Out of scope, deliberately: an approval granted after this card's PR opens but before it merges
 * leaves that PR's ledger snapshot stale until the next PASS on that branch (a merge-conflict
 * resolution run, or another push). Nothing here re-derives it live; the freshness gate in
 * `checkApprovalProvenanceDrift.js` is what catches a ledger that stops getting refreshed.
 */
export const APPROVAL_LEDGER_RELATIVE_PATH = path.join("tools", "board", "approval-ledger.json");

/** The one branch that is never restored: the ledger-only branch the export job refreshes. */
export const LEDGER_REFRESH_BRANCH = "board/ledger-refresh";

/** The file whose change makes a branch a provenance branch. */
export const PROVENANCE_RELATIVE_PATH = "ASSET_PROVENANCE.md";

/**
 * Works out which kind of branch a PASS is for: `"exempt"` (exactly `LEDGER_REFRESH_BRANCH`),
 * `"provenance"` or `"ordinary"`. Rejects when it cannot be worked out. Also returns the merge
 * base, which `restoreLedgerToMergeBase` needs.
 *
 * @param {object} args
 * @param {object} args.git - the orchestrator's git ops (`mergeBaseWith`, `fileDiffersFromRef`)
 */
export async function classifyBranchForLedger({ git, worktreeDir, branch, baseRef }) {
  if (branch === LEDGER_REFRESH_BRANCH) return { kind: "exempt", mergeBase: null };
  const mergeBase = await git.mergeBaseWith({ worktreeDir, ref: baseRef });
  const differs = await git.fileDiffersFromRef({ worktreeDir, ref: mergeBase, filePath: PROVENANCE_RELATIVE_PATH });
  return { kind: differs ? "provenance" : "ordinary", mergeBase };
}

/** Puts the ledger back to its merge-base version (or removes it if the base has none). Uncommitted. */
export async function restoreLedgerToMergeBase({ git, worktreeDir, mergeBase }) {
  await git.restoreFileToRef({ worktreeDir, ref: mergeBase, filePath: APPROVAL_LEDGER_RELATIVE_PATH.split(path.sep).join("/") });
}

/**
 * @param {object} args
 * @param {string} args.worktreeDir - the card's own worktree (never repoRoot)
 * @param {Array<object>} args.tasks - the live store's full task list (e.g. `store.list()`)
 * @param {string} [args.ledgerRelativePath]
 * @param {() => Date} [args.now]
 * @param {typeof readApprovalLedger} [args.readLedgerFn]
 * @param {typeof fs.writeFile} [args.writeFileFn]
 * @returns {Promise<{changed: boolean, path: string}>}
 */
export async function regenerateApprovalLedgerIfChanged({
  worktreeDir,
  tasks,
  ledgerRelativePath = APPROVAL_LEDGER_RELATIVE_PATH,
  now,
  readLedgerFn = readApprovalLedger,
  writeFileFn = fs.writeFile
}) {
  const ledgerPath = path.join(worktreeDir, ledgerRelativePath);
  // A transient `store.list()` returning [] (db hiccup, race with a fs-mode scan) must never
  // overwrite a real, populated ledger with an empty one on this card's branch -- mirrors
  // exportApprovalLedger.js's own refusal to write an empty ledger.
  if (!tasks || tasks.length === 0) {
    return { changed: false, path: ledgerPath, skipped: true };
  }
  const existing = await readLedgerFn(ledgerPath);
  const next = buildApprovalLedger(tasks, now ? { now } : {});

  if (existing && JSON.stringify(existing.cards) === JSON.stringify(next.cards)) {
    return { changed: false, path: ledgerPath };
  }

  await writeFileFn(ledgerPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  return { changed: true, path: ledgerPath };
}
