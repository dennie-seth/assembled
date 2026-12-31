#!/usr/bin/env node
/**
 * The scheduled approval-snapshot job (T-0434, rewritten by T-0521).
 *
 * Every run publishes the board's approval snapshot to the data branch `board/approval-data` (see
 * `ops/publishApprovalSnapshot.js`), also when no card changed, so the snapshot's date stays fresh.
 * That is all it does. T-0521 removed the second half it used to have: it no longer commits or
 * pushes anything to develop, and it runs no git command in the checkout. See
 * `ops/board-ledger-export.sh` and `ops/systemd/board-ledger-export.{service,timer}`.
 *
 *   node tools/board/ops/exportApprovalLedgerScheduled.js
 */
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { APPROVAL_DATA_BRANCH, FIRST_PUBLICATION_COMMAND, redactSecrets, runPublication } from "./publishApprovalSnapshot.js";

export const EXIT_CODE_OK = 0;
/** The publication to the data branch failed (refused, unreachable, export or store check failed, snapshot unreadable, too many cards gone). */
export const EXIT_CODE_PUBLISH_FAILED = 3;

/** Where the run's summary lines go (also read by the board's watch, approvalLedgerWatch.js). */
export function resolveConfig(env = process.env) {
  return { logDir: env.BOARD_LEDGER_EXPORT_LOG_DIR || path.join(os.homedir(), ".local", "state", "board-ledger-export") };
}

/**
 * One timer run. The timer never passes a bulk-deletion override; that is a manual command only.
 */
export async function runScheduledExport({
  env = process.env,
  execFileFn = promisify(execFileCb),
  logFn = console.log,
  publishFn = () => runPublication({ env, execFileFn })
} = {}) {
  let publish;
  try {
    publish = await publishFn();
  } catch (err) {
    publish = { ok: false, reason: "unexpected-error", message: redactSecrets(err.message) };
  }

  // A missing branch is waiting for a person, not a failure -- and never reported as "ok".
  const line = redactSecrets(
    publish.waiting
      ? `board-ledger-export: WAITING for the first publication by hand, nothing published to ${APPROVAL_DATA_BRANCH}: run ${FIRST_PUBLICATION_COMMAND}`
      : publish.ok
        ? `board-ledger-export: publication to ${APPROVAL_DATA_BRANCH} ok (${publish.reason})`
        : `board-ledger-export: publication to ${APPROVAL_DATA_BRANCH} FAILED: ${publish.reason}: ${publish.message ?? ""}`
  );
  logFn(line);
  const logDir = resolveConfig(env).logDir;
  try {
    await fs.mkdir(logDir, { recursive: true });
    await fs.appendFile(path.join(logDir, "history.log"), `${new Date().toISOString()} ${line}\n`, "utf8");
  } catch {
    // the line above already went to the journal
  }

  return { exitCode: publish.ok ? EXIT_CODE_OK : EXIT_CODE_PUBLISH_FAILED, publish };
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  runScheduledExport({ env: process.env }).then((result) => {
    process.exitCode = result.exitCode;
  });
}
