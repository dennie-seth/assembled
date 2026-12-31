import { promises as fsp } from "node:fs";
import path from "node:path";
import { readVerdictEntries as defaultReadVerdictEntries, appendVerdictEntry as defaultAppendVerdictEntry, verdictArchiveDir } from "../lib/verdictArchive.js";
import { validateCodexVerdictPayload, CODEX_VERDICT_OUTCOMES } from "./codexVerdictSchema.js";

/**
 * T-0460: the deterministic publisher. Ordinary code, not the model -- the model's own output
 * (a `codex exec` run's structured JSON) only ever reaches this function as plain data on
 * `runResult.payload`; there is no path from model output to a filesystem write that doesn't go
 * through the identity/schema/head checks below. The function itself grants nothing: its return
 * value is a verdict-archive entry, never a merge flag, a status transition, or a protected-flag
 * change -- see this file's own "ordinary, deterministic code" test for what that rules out.
 *
 * Reuses `verdictArchive.js` (the board's existing per-card append machinery, see
 * `tools/board/src/lib/verdictArchive.js` -- the same file `runOrchestrator.js`'s
 * `_handlePass`/`_handleFailValidation` already call) rather than inventing a second verdict
 * store: that is "reuses the board's existing machinery" for T-0460's own acceptance criterion.
 */

const HEADING_PREFIX = "Codex Review";

function defaultNow() {
  return new Date().toISOString();
}

/**
 * Every line that comes from the model or from process output starts with `> `, so none of it can
 * start a line with `## Validation: FAIL (...)` and be read by selfImprovementTrigger.js as a real
 * validation note. Lines are split on every terminator a JS regex treats as a line break (LF, CR,
 * CRLF, U+2028, U+2029), and the prefix is applied after each of them.
 */
function quoteLines(text) {
  return String(text)
    .split(/\r\n|\r|\n|\u2028|\u2029/)
    .map((line) => `> ${line}`)
    .join("\n");
}

function renderText({ reason, detail, payload }) {
  const lines = [];
  if (reason) {
    lines.push(quoteLines(`Reason: ${reason}`));
  }
  if (detail !== undefined) {
    lines.push(quoteLines(`Detail: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`));
  }
  if (payload) {
    lines.push(quoteLines(`Acceptance criteria version: ${payload.acceptanceCriteriaVersion}`));
    lines.push(quoteLines(`Checks performed: ${payload.checksPerformed.join(", ") || "(none)"}`));
    if (payload.findings.length > 0) {
      lines.push("Findings:");
      for (const finding of payload.findings) {
        lines.push(quoteLines(`- ${finding.file}:${finding.line} -- ${finding.evidence}`));
      }
    } else {
      lines.push("Findings: none");
    }
    if (payload.limitations.length > 0) {
      lines.push(quoteLines(`Limitations: ${payload.limitations.join("; ")}`));
    }
  }
  return lines.join("\n");
}

/** Path to the durable delivery record for one (taskId, deliveryId) -- exported for tests that need to construct a stale/crashed claim directly, the same way `launchReservation.js` exports `reservationLeasePath` for the same reason. */
export function deliveryMarkerPath(tasksDir, taskId, deliveryId) {
  return path.join(verdictArchiveDir(tasksDir), `${taskId}.${deliveryId}.delivered`);
}

/**
 * Atomically creates `markerPath` containing `content`, via the same durable technique
 * `launchReservation.js` uses (`reserveLaunchSlot`'s docstring): write the full content to a temp
 * file first, then `fs.link` it into place. `link` fails `EEXIST` rather than overwriting when
 * the target already exists -- the OS arbitrates which of several racing callers wins, not this
 * process's own bookkeeping -- and the target never exists in a half-written state, since the
 * temp file behind it was already complete before the link was attempted.
 */
async function createMarkerAtomic(markerPath, content, { writeFileFn, mkdirFn, linkFn, unlinkFn }) {
  await mkdirFn(path.dirname(markerPath), { recursive: true });
  const tmpPath = `${markerPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  await writeFileFn(tmpPath, JSON.stringify(content), "utf8");
  try {
    await linkFn(tmpPath, markerPath);
    return true;
  } catch (err) {
    if (err && err.code === "EEXIST") return false;
    throw err;
  } finally {
    await unlinkFn(tmpPath).catch(() => {});
  }
}

/** Overwrites an already-claimed marker with its final content. Only the process that created the marker calls this. Best-effort: if it fails, the marker stays unfinished and a later try finds the archive entry (duplicate) or asks a person. */
async function overwriteMarkerAtomic(markerPath, content, { writeFileFn, mkdirFn, renameFn, unlinkFn }) {
  await mkdirFn(path.dirname(markerPath), { recursive: true });
  const tmpPath = `${markerPath}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  await writeFileFn(tmpPath, JSON.stringify(content), "utf8");
  try {
    await renameFn(tmpPath, markerPath);
  } catch (err) {
    await unlinkFn(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Creates the one marker for `(taskId, deliveryId)` and, if this process created it, appends the
 * entry. There is no reclaim: this function never removes or rewrites a marker it did not create
 * itself, and it does not promise exactly-once delivery -- it promises at most one entry per
 * delivery id from this code path, and asks a person when it cannot tell what a marker means.
 *
 *  - A completed marker, or an archive entry carrying this delivery id: `duplicate`.
 *  - Any other existing marker (a crash, a failed append, another process still working):
 *    `needs-person`, with the marker's path; nothing is appended and the marker stays.
 *  - Reading the archive failed BEFORE the append: only the creator removes its own marker, then
 *    passes the error on so a second try can work.
 *  - Once the append has begun the marker stays on every failure: it is unknown whether the entry
 *    arrived, so the next try finds the entry (duplicate) or answers needs-person.
 *
 * A small remaining gap: another process's marker can appear between our failed create and our
 * read of it; that read then reports it as needs-person or duplicate, never removes it.
 */
async function publishEntryAtMostOnce({ tasksDir, taskId, deliveryId, entry, readEntriesFn, appendEntryFn, now, writeFileFn, mkdirFn, linkFn, renameFn, unlinkFn, readFileFn }) {
  const io = { writeFileFn, mkdirFn, linkFn, renameFn, unlinkFn, readFileFn };
  const markerPath = deliveryMarkerPath(tasksDir, taskId, deliveryId);

  // A failed create can race with the creator removing its marker after a failed archive read;
  // the marker is then simply absent again, so try to create it a few more times.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const created = await createMarkerAtomic(markerPath, { pid: process.pid, claimedAt: now() }, io);
    if (created) {
      let existing;
      try {
        existing = await readEntriesFn(tasksDir, taskId);
      } catch (err) {
        // The append has not begun: remove only the marker THIS call created.
        await unlinkFn(markerPath).catch(() => {});
        throw err;
      }
      const already = existing.find((e) => e.deliveryId === deliveryId);
      if (already) {
        await overwriteMarkerAtomic(markerPath, { completed: true, entry: already }, io).catch(() => {});
        return { kind: "duplicate", entry: already };
      }
      // From here the marker stays whatever happens: we cannot know whether the entry arrived.
      await appendEntryFn(tasksDir, taskId, entry);
      await overwriteMarkerAtomic(markerPath, { completed: true, entry }, io).catch(() => {});
      return { kind: "published", entry };
    }

    let raw;
    try {
      raw = await readFileFn(markerPath);
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      return { kind: "needs-person", markerPath, reason: "marker-unreadable", unreadable: `the delivery marker (${err && err.code ? err.code : "read error"})` };
    }
    let marker = null;
    try {
      marker = JSON.parse(raw);
    } catch {
      marker = null;
    }
    // A completed marker counts only when it says so exactly and carries an entry of THIS
    // delivery with a known outcome; anything else is treated like an unfinished marker.
    if (marker && marker.completed === true && marker.entry && marker.entry.deliveryId === deliveryId && CODEX_VERDICT_OUTCOMES.includes(marker.entry.outcome)) {
      return { kind: "duplicate", entry: marker.entry };
    }
    let existing;
    try {
      existing = await readEntriesFn(tasksDir, taskId);
    } catch (err) {
      return { kind: "needs-person", markerPath, reason: "archive-unreadable", unreadable: `the verdict archive (${err && err.message ? err.message : "read error"})` };
    }
    const already = existing.find((e) => e.deliveryId === deliveryId);
    if (already) {
      return { kind: "duplicate", entry: already };
    }
    return { kind: "needs-person", markerPath };
  }
  return { kind: "needs-person", markerPath };
}

function needsPersonResult(markerPath, { reason = "unfinished-delivery-marker", unreadable } = {}) {
  const what = unreadable ? ` ${unreadable[0].toUpperCase()}${unreadable.slice(1)} could not be read.` : "";
  return {
    status: "needs-person",
    markerPath,
    reason,
    message: `A delivery marker without a matching archive entry exists at ${markerPath}.${what} Nothing was appended and the marker was left alone. A person must check whether the job that made it is still running, and whether the entry reached the archive, before anyone removes the file.`
  };
}

/** Maps the publish outcome to the caller-facing result; `publishedResult` is what a fresh publish returns. */
function finishPublish(published, publishedResult) {
  if (published.kind === "needs-person") return needsPersonResult(published.markerPath, published);
  if (published.kind === "duplicate") {
    return { status: "duplicate", outcome: published.entry ? published.entry.outcome : undefined, entry: published.entry };
  }
  return publishedResult(published.entry);
}

function processFailureReason(runResult) {
  if (!runResult) return "missing-result";
  if (runResult.kind === "process-failure" || runResult.kind === "parse-failure") {
    return runResult.reason || runResult.kind;
  }
  return "unknown-failure";
}

/**
 * Validates and (at most once per deliveryId) appends a Codex review verdict for `taskId`.
 *
 * `runResult` is one of:
 *  - `{ kind: "process-failure", reason, detail }` -- non-zero exit, spawn error, timeout, ...
 *  - `{ kind: "parse-failure", reason, detail }` -- truncated/unparseable structured output
 *  - `{ kind: "payload", payload }` -- a structured object the schema still has to validate
 *
 * `dispatchedJob` must carry `jobId`, `ticketId`, `sprintId`, `dispatchedSha`, and
 * `acceptanceCriteriaVersion` -- the frozen contract this specific review was dispatched against.
 * T-0460 FIX ROUND finding (b): a schema-valid, identity-matching payload naming a DIFFERENT
 * (stale) `acceptanceCriteriaVersion` than what was dispatched used to publish as a verdict against
 * the wrong contract for the same commit; it is now part of the identity check below, same as
 * job/ticket/sprint/sha.
 *
 * Returns `{ status, outcome, entry, reason, errors, freshReviewRequested, currentHead }` where
 * `status` is one of "duplicate" | "rejected" | "superseded" | "published" | "needs-person".
 */
export async function publishCodexVerdict({
  tasksDir,
  taskId,
  deliveryId,
  dispatchedJob,
  runResult,
  currentHead,
  cancelled = false,
  now = defaultNow,
  readEntriesFn = defaultReadVerdictEntries,
  appendEntryFn = defaultAppendVerdictEntry,
  writeFileFn = fsp.writeFile,
  mkdirFn = fsp.mkdir,
  linkFn = fsp.link,
  renameFn = fsp.rename,
  unlinkFn = fsp.unlink,
  readFileFn = (p) => fsp.readFile(p, "utf8")
}) {
  if (typeof deliveryId !== "string" || deliveryId.length === 0) {
    throw new Error("publishCodexVerdict requires a non-empty deliveryId");
  }
  if (
    !dispatchedJob ||
    typeof dispatchedJob.jobId !== "string" ||
    typeof dispatchedJob.dispatchedSha !== "string" ||
    typeof dispatchedJob.acceptanceCriteriaVersion !== "string" ||
    dispatchedJob.acceptanceCriteriaVersion.length === 0
  ) {
    throw new Error("publishCodexVerdict requires dispatchedJob.jobId, dispatchedJob.dispatchedSha, and dispatchedJob.acceptanceCriteriaVersion");
  }
  // Required, not merely optional-and-skipped: the whole point of this argument is to let the
  // publisher compare "what was reviewed" against "what the card is at right now." A caller that
  // can't supply it yet has no business asking this function to decide published/superseded.
  if (typeof currentHead !== "string" || currentHead.length === 0) {
    throw new Error("publishCodexVerdict requires currentHead");
  }

  const io = { readEntriesFn, appendEntryFn, now, writeFileFn, mkdirFn, linkFn, renameFn, unlinkFn, readFileFn };

  // A result for a job that was cancelled never publishes, regardless of validity -- cancellation
  // overrides everything else a payload might otherwise have gotten right. Nothing is written, so
  // this never touches the delivery-claim machinery at all.
  if (cancelled) {
    return { status: "rejected", reason: "job-cancelled" };
  }

  const baseEntry = { deliveryId, jobId: dispatchedJob.jobId, ticketId: dispatchedJob.ticketId, sprintId: dispatchedJob.sprintId, dispatchedSha: dispatchedJob.dispatchedSha };

  if (!runResult || runResult.kind !== "payload") {
    const reason = processFailureReason(runResult);
    const entry = {
      ...baseEntry,
      heading: `${HEADING_PREFIX}: BLOCKED`,
      timestamp: now(),
      outcome: "BLOCKED",
      reason,
      text: renderText({ reason, detail: runResult && runResult.detail })
    };
    const published = await publishEntryAtMostOnce({ tasksDir, taskId, deliveryId, entry, ...io });
    return finishPublish(published, (e) => ({ status: "published", outcome: "BLOCKED", entry: e, reason }));
  }

  const { payload } = runResult;
  const schemaResult = validateCodexVerdictPayload(payload);
  if (!schemaResult.valid) {
    const entry = {
      ...baseEntry,
      heading: `${HEADING_PREFIX}: BLOCKED`,
      timestamp: now(),
      outcome: "BLOCKED",
      reason: "schema-invalid",
      text: renderText({ reason: "schema-invalid", detail: schemaResult.errors })
    };
    const published = await publishEntryAtMostOnce({ tasksDir, taskId, deliveryId, entry, ...io });
    return finishPublish(published, (e) => ({ status: "published", outcome: "BLOCKED", entry: e, reason: "schema-invalid", errors: schemaResult.errors }));
  }

  const identityOk =
    payload.job.jobId === dispatchedJob.jobId &&
    payload.job.ticketId === dispatchedJob.ticketId &&
    payload.job.sprintId === dispatchedJob.sprintId &&
    payload.reviewedSha === dispatchedJob.dispatchedSha &&
    payload.acceptanceCriteriaVersion === dispatchedJob.acceptanceCriteriaVersion;
  if (!identityOk) {
    // Rejected, not published with a correction: nothing is appended to the archive at all, so
    // this never touches the delivery-claim machinery either.
    return { status: "rejected", reason: "identity-mismatch", payload };
  }

  if (currentHead !== dispatchedJob.dispatchedSha) {
    const entry = {
      ...baseEntry,
      heading: `${HEADING_PREFIX}: SUPERSEDED`,
      timestamp: now(),
      outcome: payload.outcome,
      acceptanceCriteriaVersion: payload.acceptanceCriteriaVersion,
      superseded: true,
      currentHead,
      text: renderText({ reason: `head moved to ${currentHead} during review`, payload })
    };
    const published = await publishEntryAtMostOnce({ tasksDir, taskId, deliveryId, entry, ...io });
    return finishPublish(published, (e) => ({ status: "superseded", outcome: payload.outcome, entry: e, freshReviewRequested: true, currentHead }));
  }

  const entry = {
    ...baseEntry,
    heading: `${HEADING_PREFIX}: ${payload.outcome}`,
    timestamp: now(),
    outcome: payload.outcome,
    acceptanceCriteriaVersion: payload.acceptanceCriteriaVersion,
    text: renderText({ payload })
  };
  const published = await publishEntryAtMostOnce({ tasksDir, taskId, deliveryId, entry, ...io });
  return finishPublish(published, (e) => ({ status: "published", outcome: payload.outcome, entry: e }));
}
