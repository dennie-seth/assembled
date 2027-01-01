/**
 * The experiment-round cap (T-0344).
 *
 * A **round** is one full re-launch of a card after a settled verdict -- a fresh `runCard()`
 * invocation, started by a human clicking Run (or the auto-launch poller), that ends either in
 * `review` (a PASS, a promoted deliverable) or `blocked` (exhausted retries or a
 * NEEDS_HUMAN_DECISION verdict, no deliverable). This is a different unit than an **attempt**:
 * the bounded implementer/reviewer retry loop *inside* one round (`runOrchestrator.js`'s
 * `attempts`/`max_attempts`, T-0343) -- a round can burn many attempts before it settles, and
 * settling is what this module counts.
 *
 * Motivated by T-0272/T-0317 (twelve rounds, 84 attempts against a mechanism wrong from round
 * one) and T-0259 (thirteen sessions) -- nothing in the loop forced a human to look up until the
 * cost was already spent. Two rounds is enough to learn whether an approach is working; a third
 * round needs a recorded answer from Codex, or a person's re-scope, first.
 *
 * The mechanism, deliberately small and mirroring `approvalGate.js`'s own shape: a card carries
 * a `round` counter (frontmatter field, defaults to 0 -- so the cap is never retroactive against
 * a card that already has a history predating this field). `runOrchestrator.js` increments it by
 * exactly 1 each time a run settles `blocked` without a deliverable, and resets it to 0 on a
 * PASS. Once `round` reaches `ROUND_CAP`, `cardLaunch.js`/`httpApi.js` refuse to start another
 * round (`assertRoundCapClear`) until one of two comments is on the card:
 *
 * - **A recorded answer from Codex** (`parseCodexAnswer`), the usual way since Dennie's message of
 *   1 January 2027. It sets `round` to one below the cap, so it is good for exactly one further
 *   round, and each answer counts once.
 * - **A person's `RESCOPED`**, as before: it resets `round` to 0.
 *
 * Both stamp `rescoped_by`/`rescoped_at`. Like the approval gate, this guards against mistakes and
 * is no proof of identity: names in a request are self-reported, and the board can't check that an
 * answer really came from Codex.
 */

/** Frontmatter field naming the counter. */
export const ROUND_FIELD = "round";
/** The number of no-deliverable rounds a card may settle before a re-launch is refused. */
export const ROUND_CAP = 2;
/** Fields recording who lifted the cap. Derived by the server; a request that sets them is refused. */
export const RESCOPE_RECORD_FIELDS = Object.freeze(["rescoped_by", "rescoped_at"]);
/**
 * The rescope markers. A comment approves only when its **first non-empty line** is exactly one
 * of these (case-insensitive, surrounding whitespace ignored) -- same reasoning as
 * `approvalGate.js`'s `APPROVAL_MARKERS`: it lets a human explain the new approach underneath
 * without a comment that merely *discusses* re-scoping acting as one.
 */
export const RESCOPE_MARKERS = Object.freeze(["rescoped", "/rescope"]);

/** The number of rounds `task` has settled without a promoted deliverable since it was last reset. */
export function roundsSinceDeliverable(task) {
  return Number.isInteger(task?.round) && task.round >= 0 ? task.round : 0;
}

/** True if `task` has settled `ROUND_CAP` or more rounds without a promoted deliverable. */
export function roundCapReached(task) {
  return roundsSinceDeliverable(task) >= ROUND_CAP;
}

/** Does `text` carry a rescope marker? See `RESCOPE_MARKERS` for why only the first non-empty line counts. */
export function isRescopeMarker(text) {
  if (typeof text !== "string") return false;
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) return false;
  return RESCOPE_MARKERS.includes(firstLine.toLowerCase());
}

/** The `{ round, rescoped_by, rescoped_at }` patch recording a human re-scope acknowledgment by `actor` at `now`. */
export function rescopeRecord({ actor, now = new Date() }) {
  const by = typeof actor === "string" && actor.trim().length > 0 ? actor.trim() : "unknown";
  return { round: 0, rescoped_by: by, rescoped_at: now.toISOString() };
}

/** First non-empty line of a comment that records an answer from Codex (case-insensitive). */
export const CODEX_ANSWER_MARKER = "codex answer";
const CODEX_ANSWER_FIELDS = Object.freeze(["Card", "Answer", "Reason", "Next round"]);
const CODEX_ANSWER_FIELD_RE = /^(Card|Answer|Reason|Next round):(.*)$/i;
const LETTER_OR_DIGIT_RE = /[\p{L}\p{N}]/u;
const ROUND_LIMIT_LIFTED_PREFIX = "ROUND LIMIT LIFTED";

/** The format, as shown in every refusal and in the comment of a parked card. */
export function codexAnswerFormat(taskId) {
  return (
    "CODEX ANSWER\n" +
    `Card: ${taskId}\n` +
    "Answer: <where Codex's answer is kept: a file, a link or an id>\n" +
    "Reason: <why one more round is worth it>\n" +
    "Next round: <what it must do differently>"
  );
}

/** Is this comment meant to record an answer from Codex? Only the first non-empty line counts. */
export function isCodexAnswer(text) {
  if (typeof text !== "string") return false;
  return text.trim().split(/\r?\n/)[0].trim().toLowerCase() === CODEX_ANSWER_MARKER;
}

/** A guard against "ok", no judgement of the text. */
function hasThreeWords(value) {
  return value.split(/\s+/).filter((word) => LETTER_OR_DIGIT_RE.test(word)).length >= 3;
}

/**
 * Reads a comment that starts with the marker. Returns `{ card, answer, reason, nextRound }`, or
 * `{ problem }` with the first thing that is wrong. Each field is there exactly once. Card and
 * Answer are one line; Reason and Next round may go on over more lines.
 */
export function parseCodexAnswer(text) {
  if (!isCodexAnswer(text)) return { problem: 'the first line is not "CODEX ANSWER"' };
  const values = new Map();
  let current = null;
  for (const line of text.trim().split(/\r?\n/).slice(1)) {
    const match = CODEX_ANSWER_FIELD_RE.exec(line.trim());
    if (match) {
      current = CODEX_ANSWER_FIELDS.find((field) => field.toLowerCase() === match[1].toLowerCase());
      if (values.has(current)) return { problem: `"${current}:" is there twice` };
      values.set(current, match[2].trim());
    } else if (line.trim().length > 0) {
      if (current !== "Reason" && current !== "Next round") {
        return { problem: `"${line.trim().slice(0, 60)}" belongs to no field` };
      }
      values.set(current, `${values.get(current)}\n${line.trim()}`.trim());
    }
  }
  for (const field of CODEX_ANSWER_FIELDS) {
    const value = values.get(field) ?? "";
    if (!LETTER_OR_DIGIT_RE.test(value) || /^<[^>]*>$/.test(value)) return { problem: `"${field}:" is missing or empty` };
  }
  for (const field of ["Reason", "Next round"]) {
    if (!hasThreeWords(values.get(field))) return { problem: `"${field}:" needs at least three words` };
  }
  return {
    card: values.get("Card"),
    answer: values.get("Answer"),
    reason: values.get("Reason"),
    nextRound: values.get("Next round")
  };
}

/** The same reference is the same text, apart from spaces and the way Unicode writes it. Case counts. */
function normalizeReference(reference) {
  return reference.normalize("NFC").trim().replace(/\s+/g, " ");
}

/** Did this answer already lift the cap of `task` once? Read from the board's own confirmations. */
export function codexAnswerUsed(task, reference) {
  return (task.comments ?? []).some((comment) => {
    if (comment.author !== "assembled-board" || !comment.text?.startsWith(ROUND_LIMIT_LIFTED_PREFIX)) return false;
    const line = comment.text.split("\n").find((one) => one.startsWith("Answer: "));
    return line !== undefined && normalizeReference(line.slice("Answer: ".length)) === normalizeReference(reference);
  });
}

/** The patch for a recorded answer: one further round, and who recorded it. */
export function codexLiftRecord({ recordedBy, now = new Date() }) {
  return {
    round: ROUND_CAP - 1,
    rescoped_by: `Codex's answer, recorded by ${recordedBy}`,
    rescoped_at: now.toISOString()
  };
}

/** The board's confirmation. Its `Answer:` line is what `codexAnswerUsed` reads later. */
export function codexLiftRecordedComment({ answer, recordedBy, liftedAt }) {
  return (
    `${ROUND_LIMIT_LIFTED_PREFIX} -- for one more round, by an answer from Codex that ${recordedBy} ` +
    `recorded at ${liftedAt}. This answer can't be used again on this card.\n\nAnswer: ${answer}`
  );
}

/** How to lift the cap, for the refusal and the parked comment. */
function liftInstructions(taskId) {
  return (
    "To continue, record Codex's answer for this card in a comment of this form (good for one more round; " +
    "the board's own agents can't do it):\n\n" +
    `${codexAnswerFormat(taskId)}\n\n` +
    `Or a person comments "RESCOPED" (or "/rescope"), which resets the round counter.`
  );
}

/** Raised when a launch is refused because `task` has settled `ROUND_CAP` rounds without a promoted deliverable. */
export class RoundCapExceededError extends Error {
  constructor(taskId, round) {
    super(
      `Cannot run ${taskId}: ${round} rounds have settled without a promoted deliverable ` +
        `(cap is ${ROUND_CAP}). ${liftInstructions(taskId)}`
    );
    this.name = "RoundCapExceededError";
    this.taskId = taskId;
    this.round = round;
  }
}

/**
 * The comment posted when a round settling brings `task` to the cap -- the discoverable "what is
 * being asked, and how do I unblock it" record on the card itself, mirroring
 * `approvalGate.js`'s `parkedForApprovalComment`.
 */
export function roundCapParkedComment(taskId, round) {
  return (
    `ROUND CAP REACHED -- ${taskId} has settled ${round} of ${ROUND_CAP} rounds (full re-launches ` +
    "after a settled verdict, not auto-retry attempts within a run) without a promoted " +
    "deliverable. A third round cannot start automatically.\n\n" +
    liftInstructions(taskId)
  );
}

/** The confirmation comment recording who acknowledged the re-scope and when. */
export function rescopeRecordedComment({ actor, rescopedAt }) {
  return `RESCOPE RECORDED -- acknowledged by ${actor} at ${rescopedAt}. The round counter is reset; the card can be run again.`;
}

/**
 * Guards a card's next round the way `dependencyGuard.assertCanMoveToInProgress` guards its
 * dependencies -- resolves for a card below the cap (or a missing card, whose 404 is
 * `store.update`'s to report, not this guard's), throws `RoundCapExceededError` otherwise.
 */
export async function assertRoundCapClear(store, taskId) {
  const task = await store.get(taskId);
  if (!task) return;
  if (roundCapReached(task)) {
    throw new RoundCapExceededError(taskId, roundsSinceDeliverable(task));
  }
}

