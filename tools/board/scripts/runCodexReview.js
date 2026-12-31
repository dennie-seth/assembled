#!/usr/bin/env node
/**
 * T-0460: the spike's "board job" entry point. Plays the role runOrchestrator.js's _runPhase
 * plays for every other agent -- mint a run id, call AgentRunner.start/observe/kill, persist the
 * raw event stream to tasks/.runs/<runId>.jsonl via createRunLog -- but for a CodexCliRunner
 * instance, and ends by calling codexVerdictPublisher.js instead of runOrchestrator's own
 * _handlePass/_handleFailValidation. A real `agent: "codex-reviewer"` dispatch branch in
 * runOrchestrator.js is deliberately NOT added here; that is the next slice.
 *
 * `runCodexReviewJob` is a plain function with every side-effecting dependency injectable;
 * `main()` is a thin CLI wrapper. Two liveness keys are kept apart: the SUBJECT card's own
 * runstate (`taskId`, read-only here) and this review job's own runstate
 * (`${taskId}.codex-review`, written and cleared by this script).
 *
 * One review at a time, and no automatic recovery: the review slot is a single lease file. If
 * any lease file exists, in any state, the next start is refused and a person is asked to look;
 * nothing here ever removes a lease it did not create. A job removes only its own lease, only
 * once no process of the review is left. The spike must therefore run on a checkout whose
 * `tasks/.runs` the live board does not manage (the board's start-up clean-up may rewrite a
 * lease).
 *
 * Required env:
 *   CODEX_BIN    absolute path to the native codex binary this process will spawn
 *   CODEX_HOME   absolute path to the CODEX_HOME directory holding the login file and config
 * Optional env:
 *   CODEX_REVIEW_TIMEOUT_MS   wall-clock budget for the one review turn (default 600000 = 10 min)
 */
import { promises as fs } from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CodexCliRunner, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_TOTAL_TOKENS } from "../src/runner/codexCliRunner.js";
import { extractCodexResult } from "../src/runner/codexResultExtractor.js";
import { publishCodexVerdict } from "../src/runner/codexVerdictPublisher.js";
import { createRunLog } from "../src/runner/runLog.js";
import { NdjsonEventParser } from "../src/runner/streamParser.js";
import { writeRunState, readRunState, clearRunState, isRunLive } from "../src/runner/runState.js";
import { reserveLaunchSlot, reservationLeasePath, DuplicateReservationError } from "../src/runner/launchReservation.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export function gitHead(cwd) {
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd }).toString().trim();
}

/**
 * This review job's OWN liveness key -- never the subject card's bare `taskId`. See this file's
 * header comment for why sharing that key was the bug.
 */
export function reviewRunStateKey(taskId) {
  return `${taskId}.codex-review`;
}

export function buildReviewPrompt({ taskId, reviewedSha, acceptanceCriteriaVersion, sprintId, jobId }) {
  return [
    "You are reviewing a git worktree, read-only, as a bounded spike demonstration of a Codex",
    "reviewer board job (card T-0460). Do not write, create, or modify any file.",
    "",
    `Confirm the current git HEAD equals exactly this SHA: ${reviewedSha} (run \`git rev-parse HEAD\`).`,
    "Then inspect tools/board/src/runner/codexCliRunner.js, codexVerdictPublisher.js, and",
    "codexVerdictSchema.js by reading them. Tests cannot run in this read-only sandbox and are",
    "checked elsewhere; do not try to run them. List that under \"limitations\" in your result.",
    "",
    "Respond with EXACTLY ONE fenced ```json code block and nothing else outside it (no prose",
    "before or after). The JSON object must have exactly these fields:",
    "{",
    `  "job": {"jobId": "${jobId}", "ticketId": "${taskId}", "sprintId": "${sprintId}"},`,
    `  "reviewedSha": "<the 40-character hex SHA you confirmed, must equal ${reviewedSha}>",`,
    `  "acceptanceCriteriaVersion": "${acceptanceCriteriaVersion}",`,
    '  "outcome": "<exactly one of PASS, CHANGES_REQUESTED, BLOCKED>",',
    '  "findings": [{"file": "...", "line": 0, "evidence": "..."}],',
    '  "checksPerformed": ["..."],',
    '  "limitations": ["..."]',
    "}",
    "findings may be an empty array if you found nothing to flag. Use the exact job object given",
    "above verbatim -- do not invent your own jobId/ticketId/sprintId."
  ].join("\n");
}

/** The fixed (executionId, invocationId) launchReservation.js key for "one review in flight at a
 * time" per card -- `cardId` (the review job's own `reviewRunStateKey`) is what distinguishes one
 * card's slot from another's; these two never vary. */
export const REVIEW_SLOT_EXECUTION_ID = "codex-review";
export const REVIEW_SLOT_INVOCATION_ID = "lock";

/**
 * Claims the single "one review at a time" slot for `cardId` (the review job's OWN key,
 * `reviewRunStateKey(taskId)`, never the subject's bare taskId) with exactly one
 * `reserveLaunchSlot` attempt. If a lease file already exists -- live owner, dead owner,
 * released, unreadable, anything -- the answer is `claimed: false` and the file is never removed
 * or rewritten: there is no reclaim and no retry. A person decides what a leftover lease means.
 */
export async function claimReviewSlot({ runsDir, cardId, owner, reserveLaunchSlotFn = reserveLaunchSlot, now = () => new Date() }) {
  const executionId = REVIEW_SLOT_EXECUTION_ID;
  const invocationId = REVIEW_SLOT_INVOCATION_ID;
  try {
    await reserveLaunchSlotFn({ runsDir, cardId, executionId, invocationId, owner, reservedCostUsd: 0, now });
    return { claimed: true, executionId, invocationId };
  } catch (err) {
    if (!(err instanceof DuplicateReservationError)) throw err;
    const leasePath = reservationLeasePath(runsDir, { cardId, executionId, invocationId });
    return {
      claimed: false,
      reason: "review-lease-present",
      leasePath,
      message: `A review lease already exists at ${leasePath}. This adapter never removes or reclaims a lease. Before a person removes the file: stop any other starts, and check that neither the job named in it nor its Codex process is still alive.`
    };
  }
}

/**
 * Removes this job's own lease, and only when the file still names `jobId`. Returns whether it
 * removed anything. Never calls `releaseReservation` for this slot: a released lease would stay
 * behind and, with no reclaim, refuse every later start. Safe because no other code path ever
 * deletes a review lease.
 */
export async function removeOwnReviewLease({
  runsDir,
  cardId,
  jobId,
  executionId = REVIEW_SLOT_EXECUTION_ID,
  invocationId = REVIEW_SLOT_INVOCATION_ID,
  readFileFn = (p) => fs.readFile(p, "utf8"),
  unlinkFn = fs.unlink
}) {
  const leasePath = reservationLeasePath(runsDir, { cardId, executionId, invocationId });
  let lease;
  try {
    lease = JSON.parse(await readFileFn(leasePath));
  } catch {
    return false;
  }
  if (!lease || !lease.owner || lease.owner.jobId !== jobId) return false;
  try {
    await unlinkFn(leasePath);
    return true;
  } catch {
    return false;
  }
}

/** True when this module is the script node was started with. Tolerates a missing argv[1]. */
export function isEntryPoint(metaUrl, argv1) {
  return typeof argv1 === "string" && argv1.length > 0 && metaUrl === pathToFileURL(argv1).href;
}

/** Non-zero for anything that is not a published, non-BLOCKED verdict: refusals, needs-person, BLOCKED, rejections, a group that was not confirmed gone. */
export function exitCodeForResult(result) {
  if (!result || result.refused) return 1;
  if (result.processGroupGone === false) return 1;
  const published = result.publishResult;
  if (!published) return 1;
  if (published.status === "needs-person" || published.status === "rejected") return 1;
  // A duplicate carries the outcome of the entry that already exists; only a known, non-BLOCKED
  // outcome counts as success. A missing or unknown outcome is never read as success.
  if (published.status === "duplicate") {
    return published.outcome === "PASS" || published.outcome === "CHANGES_REQUESTED" ? 0 : 1;
  }
  if (published.outcome === "BLOCKED") return 1;
  return 0;
}

/**
 * Publishes an immediate BLOCKED verdict for a precondition that refused to even start the
 * review -- reuses the publisher's own BLOCKED path rather than inventing a second "refused" shape.
 */
async function publishPreflightBlock({ tasksDir, taskId, jobId, sprintId, acceptanceCriteriaVersion, reviewedSha, reason, detail, publishCodexVerdictFn, gitHeadFn, worktreeDir }) {
  const currentHead = gitHeadFn(worktreeDir);
  return publishCodexVerdictFn({
    tasksDir,
    taskId,
    deliveryId: jobId,
    dispatchedJob: { jobId, ticketId: taskId, sprintId, dispatchedSha: reviewedSha, acceptanceCriteriaVersion },
    runResult: { kind: "process-failure", reason, detail },
    currentHead
  });
}

/**
 * The job itself, every side effect injectable. The job id is made first (crypto.randomUUID) and
 * used as the delivery id even for a refused start, so two starts under the same clock never
 * share an id and a refused start cannot hide the other's verdict. The run log is created only
 * after the claim is held, with the job id in its key.
 *
 * Everything between the claim and the end runs in one try/finally. The process group is ended
 * (and checked) BEFORE the verdict is published. The runstate and the lease are removed only when
 * the group is provably empty; otherwise both stay, BLOCKED is published, and the next start is
 * refused.
 */
export async function runCodexReviewJob({
  taskId,
  worktreeDir,
  codexBin,
  codexHome,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxTotalTokens = DEFAULT_MAX_TOTAL_TOKENS,
  sprintId = "spike", // placeholder: no sprint scheduler exists yet, out of scope per this card's own Scope section
  acceptanceCriteriaVersion,
  gitHeadFn = gitHead,
  randomUUIDFn = randomUUID,
  createRunLogFn = createRunLog,
  readRunStateFn = readRunState,
  isRunLiveFn = isRunLive,
  writeRunStateFn = writeRunState,
  clearRunStateFn = clearRunState,
  claimReviewSlotFn = claimReviewSlot,
  removeOwnLeaseFn = removeOwnReviewLease,
  extractCodexResultFn = extractCodexResult,
  publishCodexVerdictFn = publishCodexVerdict,
  createRunner = (opts) => new CodexCliRunner(opts),
  writeFileFn = fs.writeFile,
  mkdirFn = fs.mkdir,
  now = () => Date.now()
}) {
  const jobId = randomUUIDFn();
  const runsDir = path.join(worktreeDir, "tasks", ".runs");
  const tasksDir = path.join(worktreeDir, "tasks");
  const reviewedSha = gitHeadFn(worktreeDir);
  const reviewKey = reviewRunStateKey(taskId);
  const preflight = { tasksDir, taskId, jobId, sprintId, acceptanceCriteriaVersion, reviewedSha, publishCodexVerdictFn, gitHeadFn, worktreeDir };

  // Precondition 1: reviewing a card whose own implementer/reviewer run is still writing to the
  // worktree would read a moving tree. Same liveness primitive orphanReaper.js uses; read-only.
  const subjectState = await readRunStateFn({ runsDir, taskId });
  if (await isRunLiveFn({ state: subjectState })) {
    const publishResult = await publishPreflightBlock({ ...preflight, reason: "subject-mid-run", detail: { subjectRunState: subjectState } });
    return { jobId, refused: "subject-mid-run", publishResult };
  }

  // Precondition 2: one review at a time, claimed before anything is spawned.
  const reviewOwner = { pid: process.pid, jobId };
  const claim = await claimReviewSlotFn({ runsDir, cardId: reviewKey, owner: reviewOwner });
  if (!claim.claimed) {
    const publishResult = await publishPreflightBlock({
      ...preflight,
      reason: claim.reason,
      detail: { leasePath: claim.leasePath ?? null, message: claim.message ?? null }
    });
    return { jobId, refused: claim.reason, publishResult };
  }

  let runLog = null;
  let runner = null;
  let run = null;
  let termination = null;
  let processGroupGone = true;
  let startThrew = false;

  // The one clean-up function: safe to call twice, serves every way a run can end.
  const endProcessGroup = async () => {
    if (!run || !runner) return { gone: true };
    if (!termination) termination = await runner.terminateGroup(run);
    return termination;
  };

  try {
    runLog = await createRunLogFn({ runsDir, taskId: `${taskId}-${jobId}` });

    const prompt = buildReviewPrompt({ taskId, reviewedSha, acceptanceCriteriaVersion, sprintId, jobId });
    runner = createRunner({ command: codexBin, hostEnv: { ...process.env, CODEX_HOME: codexHome } });
    const startedAt = now();

    // Events are streamed durably into the run log as they arrive, in order.
    let logChain = Promise.resolve();
    const parser = new NdjsonEventParser({
      onEvent: (event) => {
        const log = runLog;
        logChain = logChain.then(() => log.append(event)).catch(() => {});
      }
    });

    try {
      run = await runner.start({
        task: { id: taskId },
        prompt,
        worktreeDir,
        boardRunId: runLog.runId,
        timeoutMs,
        maxTotalTokens,
        onStdout: (chunk) => parser.push(chunk)
      });
    } catch (err) {
      // start() reports a failed spawn through its returned run, so a throw means we do not know
      // what exists: keep the lease (the next start is refused and a person looks), pass the error on.
      startThrew = true;
      throw err;
    }

    // Liveness of THIS review job, under its own key, never the subject card's.
    await writeRunStateFn({ runsDir, taskId: reviewKey, pid: run.child ? run.child.pid : null, runLogPath: runLog.path });

    const closed = await run.closed;
    parser.end();
    const exitCode = closed && closed.exitCode !== undefined ? closed.exitCode : null;
    const durationMs = now() - startedAt;

    // End the process group FIRST (a held-back write to the run log must not delay it), then wait
    // for the run log, and only then publish: a verdict must never be published while parts of
    // the review may still be running.
    const termResult = await endProcessGroup();
    processGroupGone = termResult.gone === true;
    await logChain;

    const stdout = run.stdout ?? "";
    const stderr = run.stderr ?? "";
    let runResult;
    if (!processGroupGone) {
      runResult = { kind: "process-failure", reason: "process-group-not-confirmed-gone", detail: { exitCode } };
    } else if (run.setupError) {
      runResult = { kind: "process-failure", reason: "setup-error", detail: run.setupError.message };
    } else if (run.spawnError) {
      runResult = { kind: "process-failure", reason: "spawn-error", detail: run.spawnError.message };
    } else if (run.budgetExceeded) {
      // Still a REACTIVE bound: the spend that tripped it has already happened (see codexCliRunner.js).
      runResult = { kind: "process-failure", reason: "budget-exceeded", detail: { maxTotalTokens } };
    } else if (run.timedOut) {
      runResult = { kind: "process-failure", reason: "timeout", detail: { timeoutMs } };
    } else if (run.closeTimedOut) {
      runResult = { kind: "process-failure", reason: "close-timeout", detail: { exitCode } };
    } else if (run.outputTooLarge) {
      runResult = { kind: "process-failure", reason: "output-too-large", detail: { exitCode } };
    } else if (run.decodeError) {
      runResult = { kind: "process-failure", reason: "output-not-utf8", detail: { exitCode } };
    } else if (run.usageInvalid) {
      runResult = { kind: "process-failure", reason: "usage-invalid", detail: { exitCode } };
    } else if (run.killed) {
      // Ended on purpose by a kill that no limit explains: a clean exit code after it proves nothing.
      runResult = { kind: "process-failure", reason: "killed", detail: { exitCode } };
    } else if (exitCode !== 0) {
      runResult = { kind: "process-failure", reason: "non-zero-exit", detail: { exitCode, stderr: stderr.slice(-2000) } };
    } else {
      runResult = extractCodexResultFn(stdout);
    }

    const currentHead = gitHeadFn(worktreeDir);
    const publishResult = await publishCodexVerdictFn({
      tasksDir,
      taskId,
      deliveryId: jobId,
      dispatchedJob: { jobId, ticketId: taskId, sprintId, dispatchedSha: reviewedSha, acceptanceCriteriaVersion },
      runResult,
      currentHead
    });

    const usageMatch = stdout.match(/"turn\.completed"[^\n]*"usage":\s*(\{[^}]*\})/);
    const evidence = {
      jobId,
      taskId,
      reviewedSha,
      currentHeadAtPublish: currentHead,
      startedAt: new Date(startedAt).toISOString(),
      durationMs,
      exitCode,
      timedOut: run.timedOut,
      budgetExceeded: run.budgetExceeded,
      processGroupGone,
      usageRaw: usageMatch ? usageMatch[1] : null,
      runResult,
      publishResult,
      rawStdout: stdout
    };
    const evidencePath = path.join(tasksDir, ".verdicts", `${taskId}.${jobId}.spike-evidence.json`);
    await mkdirFn(path.dirname(evidencePath), { recursive: true });
    await writeFileFn(evidencePath, JSON.stringify(evidence, null, 2), "utf8");

    return { jobId, durationMs, exitCode, timedOut: run.timedOut, budgetExceeded: run.budgetExceeded, processGroupGone, publishResult, evidencePath };
  } finally {
    try {
      processGroupGone = (await endProcessGroup()).gone === true;
    } catch {
      processGroupGone = false;
    }
    if (runLog) await runLog.close().catch(() => {});
    if (processGroupGone && !startThrew) {
      await clearRunStateFn({ runsDir, taskId: reviewKey }).catch(() => {});
      await removeOwnLeaseFn({ runsDir, cardId: reviewKey, jobId }).catch(() => {});
    }
  }
}

/** Node shortens a timer delay above this (2^31 - 1 ms) to 1 ms, so it is the largest accepted limit. */
export const MAX_REVIEW_TIMEOUT_MS = 2147483647;

/**
 * Reads CODEX_REVIEW_TIMEOUT_MS: a plain decimal whole number from 1 to 2147483647, or not set
 * (`undefined`, which means the default). Anything else -- including an empty text -- is refused.
 */
export function parseReviewTimeoutMs(raw) {
  if (raw === undefined) return { ok: true, timeoutMs: DEFAULT_TIMEOUT_MS };
  if (typeof raw === "string" && /^[1-9][0-9]*$/.test(raw)) {
    const value = Number(raw);
    if (value <= MAX_REVIEW_TIMEOUT_MS) return { ok: true, timeoutMs: value };
  }
  return {
    ok: false,
    message: `CODEX_REVIEW_TIMEOUT_MS must be a plain decimal whole number from 1 to ${MAX_REVIEW_TIMEOUT_MS} (milliseconds), or not set; got ${JSON.stringify(raw)}`
  };
}

/**
 * The step `main()` runs: reads the environment and, only when it is valid, calls `runJobFn`.
 * Takes the job function as a parameter so a test can reach the check without starting a review.
 * An invalid value ends here, before anything is claimed or started.
 */
export async function runFromEnv({ env = process.env, runJobFn = runCodexReviewJob, worktreeDir = REPO_ROOT } = {}) {
  const codexBin = env.CODEX_BIN;
  const codexHome = env.CODEX_HOME;
  if (!codexBin || !codexHome) {
    return { refused: "missing-env", message: "runCodexReview.js requires CODEX_BIN and CODEX_HOME to be set" };
  }
  const timeout = parseReviewTimeoutMs(env.CODEX_REVIEW_TIMEOUT_MS);
  if (!timeout.ok) return { refused: "invalid-timeout", message: timeout.message };

  const result = await runJobFn({
    taskId: "T-0460",
    worktreeDir,
    codexBin,
    codexHome,
    timeoutMs: timeout.timeoutMs,
    acceptanceCriteriaVersion: "2026-10-21"
  });
  return { result };
}

async function main() {
  const outcome = await runFromEnv();
  if (outcome.refused) {
    process.stderr.write(`${outcome.message}\n`);
    process.exitCode = 1;
    return;
  }
  const { result } = outcome;

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.evidencePath) {
    process.stdout.write(`evidence written to ${result.evidencePath}\n`);
  }
  if (result.publishResult && result.publishResult.status === "needs-person") {
    process.stderr.write(`${result.publishResult.message}\n`);
  }
  if (result.refused) {
    process.stderr.write(`review refused: ${result.refused}\n`);
  }
  process.exitCode = exitCodeForResult(result);
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main().catch((err) => {
    process.stderr.write(`${err.stack || err.message}\n`);
    process.exitCode = 1;
  });
}
