import { readApprovalLedger, ledgerAgeDays } from "./approvalLedger.js";
import { DEFAULT_BOARD_PORT } from "./agentCurlPolicy.js";

/**
 * The live-board-first approval check (T-0307).
 *
 * `tools/board/approval-ledger.json` is a point-in-time export, committed so CI's offline
 * `checkApprovalProvenanceDrift.js` gate can resolve ids the CI task store can't reach
 * (see approvalLedger.js). It was never meant to be a second approval authority anywhere the
 * live board IS reachable -- but a blocker report treated it as exactly that, quoted
 * `approved_by: null` off a ledger generated 4h52m before the real approval landed, and fired
 * fail-closed against a gate a human had already lifted. Five T-0274 runs, a wrong escalation
 * (T-0306), and a P0 stalled for a day.
 *
 * `checkApproval` fixes the ordering: the live board (`GET /api/tasks/:id/approval`, the same
 * `approvalVerdict` endpoint DL-27 made authoritative) is always asked first, for every card. The
 * ledger answers only when the board cannot be reached, and then only two ways:
 *   - the ledger says the card needs no approval: trusted at any age, so a board outage does not
 *     stop cards that were never gated. A requirement added since the export is missed until the
 *     board is back.
 *   - the ledger is younger than `freshnessBudgetMs`: its recorded approval is used.
 *
 * Anything else fails closed: an unreachable board with no usable ledger entry, or a board that
 * answers with something this check cannot resolve to a verdict (404, a non-2xx status, a body
 * that is not a verdict). Every verdict the board did not give carries `verified: false`, so a
 * caller -- or a human reading the log line -- can tell "couldn't check" from "checked".
 */

/** How old a ledger snapshot may be and still stand in for an unreachable board. Kept short on purpose. */
export const DEFAULT_FRESHNESS_BUDGET_MS = 5 * 60 * 1000;

/** A board that has not answered by now counts as unreachable. */
export const DEFAULT_BOARD_TIMEOUT_MS = 10 * 1000;

const MS_PER_DAY = 86400000;

function ledgerAgeMs(ledger, now) {
  return ledgerAgeDays(ledger, { now }) * MS_PER_DAY;
}

function formatAge(ageMs) {
  if (ageMs === null || ageMs === undefined) return "n/a";
  if (!Number.isFinite(ageMs)) return "unknown";
  if (ageMs < 0) return "0s (clock skew: generated_at is in the future)";
  return `${Math.round(ageMs / 1000)}s`;
}

function verdictFor({ taskId, requiresApproval, approved, approvedBy = null, approvedAt = null, source, generatedAt = null, ageMs = null, verified, reason }) {
  return { taskId, requiresApproval, approved, approvedBy, approvedAt, source, generatedAt, ageMs, verified, reason };
}

/** Looks up `taskId` in an already-read ledger. Returns null if absent (ledger null or no match). */
function findLedgerEntry(ledger, taskId) {
  return ledger?.cards?.find((c) => c && c.id === taskId) ?? null;
}

/** What can still be said when the board cannot be reached. See the module docstring for the rules. */
function unreachableVerdict({ taskId, entry, isFresh, ledger, ageMs, err }) {
  const base = {
    taskId,
    generatedAt: ledger?.generated_at ?? null,
    ageMs: ledger ? ageMs : null,
    verified: false
  };
  const why = `the live board is unreachable: ${err.message}`;

  if (entry?.requires_approval === false) {
    return verdictFor({
      ...base,
      requiresApproval: false,
      approved: true,
      source: "ledger",
      reason: `${why} -- the ledger says this card does not require a human direction approval`
    });
  }

  if (entry && isFresh) {
    const approved = Boolean(entry.approved_by);
    return verdictFor({
      ...base,
      requiresApproval: true,
      approved,
      approvedBy: entry.approved_by ?? null,
      approvedAt: entry.approved_at ?? null,
      source: "ledger",
      reason: approved
        ? `${why} -- approved by ${entry.approved_by} at ${entry.approved_at} (ledger, within the freshness budget)`
        : `${why} -- the ledger records no approval (within the freshness budget)`
    });
  }

  return verdictFor({
    ...base,
    requiresApproval: true,
    approved: false,
    source: "board-unreachable",
    reason: `${why} -- failing closed (this is NOT a verified not-approved)`
  });
}

/**
 * The single approval verdict for `taskId`, consulting the live board before any fail-closed gate
 * fires (see module docstring). Every parameter has a real default suitable for calling this from
 * a running board/agent process; tests override `readLedgerFn`/`fetchFn`/`now` to avoid touching
 * the filesystem or network.
 *
 * @param {object} args
 * @param {string} args.taskId
 * @param {string} args.ledgerPath - path to the committed approval-ledger.json
 * @param {string} [args.boardBaseUrl] - the live board's base URL
 * @param {typeof fetch} [args.fetchFn]
 * @param {number} [args.freshnessBudgetMs]
 * @param {number} [args.timeoutMs] - how long to wait for the board
 * @param {() => Date} [args.now]
 * @param {typeof readApprovalLedger} [args.readLedgerFn]
 * @param {(message: string) => void} [args.log] - called once per gate refusal (fail-closed or a
 *   verified not-approved), never for an approved or non-gated verdict.
 */
export async function checkApproval({
  taskId,
  ledgerPath,
  boardBaseUrl = `http://127.0.0.1:${DEFAULT_BOARD_PORT}`,
  fetchFn = fetch,
  freshnessBudgetMs = DEFAULT_FRESHNESS_BUDGET_MS,
  timeoutMs = DEFAULT_BOARD_TIMEOUT_MS,
  now = () => new Date(),
  readLedgerFn = readApprovalLedger,
  log = (message) => console.error(message)
}) {
  let ledger = null;
  try {
    ledger = await readLedgerFn(ledgerPath);
  } catch {
    // Malformed/unreadable ledger is not fatal -- it just means this check has no fallback and
    // must resolve from the live board, same as a missing ledger.
    ledger = null;
  }

  const entry = findLedgerEntry(ledger, taskId);

  let res;
  try {
    // redirect: "manual" -- a redirect must never carry the question to some other address.
    res = await fetchFn(`${boardBaseUrl}/api/tasks/${taskId}/approval`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual"
    });
  } catch (err) {
    // Age is measured now, after the request has failed, not before it started. A future-dated
    // ledger (negative age) is never fresh.
    const ageMs = ledger ? ledgerAgeMs(ledger, now) : Infinity;
    const isFresh = ageMs >= 0 && ageMs <= freshnessBudgetMs;
    const verdict = unreachableVerdict({ taskId, entry, isFresh, ledger, ageMs, err });
    logRefusal(verdict, log);
    return verdict;
  }

  const ageMs = ledger ? ledgerAgeMs(ledger, now) : Infinity;

  if (res.status >= 300 && res.status < 400) {
    const verdict = verdictFor({
      taskId,
      requiresApproval: true,
      approved: false,
      source: "board-error",
      generatedAt: ledger?.generated_at ?? null,
      ageMs: ledger ? ageMs : null,
      verified: false,
      reason: `the live board answered with a redirect (${res.status}), which is not followed -- cannot verify, failing closed`
    });
    logRefusal(verdict, log);
    return verdict;
  }

  if (res.status === 404) {
    const verdict = verdictFor({
      taskId,
      requiresApproval: true,
      approved: false,
      source: "board-404",
      generatedAt: ledger?.generated_at ?? null,
      ageMs: ledger ? ageMs : null,
      verified: false,
      reason: `the live board returned 404 for ${taskId} (deleted or renumbered) -- cannot verify, failing closed`
    });
    logRefusal(verdict, log);
    return verdict;
  }

  if (!res.ok) {
    const verdict = verdictFor({
      taskId,
      requiresApproval: true,
      approved: false,
      source: "board-error",
      generatedAt: ledger?.generated_at ?? null,
      ageMs: ledger ? ageMs : null,
      verified: false,
      reason: `the live board returned ${res.status} -- cannot verify, failing closed`
    });
    logRefusal(verdict, log);
    return verdict;
  }

  let body = null;
  try {
    body = await res.json();
  } catch {
    // Handled below, together with a body that parses but is not a verdict.
  }
  if (typeof body?.requiresApproval !== "boolean" || typeof body.approved !== "boolean" || body.taskId !== taskId) {
    const verdict = verdictFor({
      taskId,
      requiresApproval: true,
      approved: false,
      source: "board-error",
      generatedAt: ledger?.generated_at ?? null,
      ageMs: ledger ? ageMs : null,
      verified: false,
      reason: "the live board's answer is not an approval verdict -- cannot verify, failing closed"
    });
    logRefusal(verdict, log);
    return verdict;
  }

  const verdict = verdictFor({
    taskId,
    requiresApproval: body.requiresApproval,
    approved: body.approved,
    approvedBy: body.approvedBy ?? null,
    approvedAt: body.approvedAt ?? null,
    source: "board-api",
    generatedAt: null,
    ageMs: 0,
    verified: true,
    reason: body.reason ?? ""
  });
  logRefusal(verdict, log);
  return verdict;
}

/** Logs once per gate refusal -- a verified not-approved or any fail-closed verdict. Never fires for approved/no-op. */
function logRefusal(verdict, log) {
  if (!verdict.requiresApproval || verdict.approved) return;
  log(
    `approval gate refused for ${verdict.taskId}: source=${verdict.source} ` +
      `generated_at=${verdict.generatedAt ?? "n/a"} age=${formatAge(verdict.ageMs)} verified=${verdict.verified} -- ${verdict.reason}`
  );
}
