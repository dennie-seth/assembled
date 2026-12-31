
/**
 * T-0514: the single detector for acceptance items that ask for evidence in a place the reviewer
 * cannot see. The reviewer sees code, commits and committed files -- not the implementer's closing
 * message (T-0493 failed twice on exactly this), and not "the last commit" either, since a later
 * lint fix or merge moves it.
 *
 * Read by acceptanceVetPreflight.js (nightly) and impossibleAcceptancePreflight.js (run start).
 * Both only WARN. Deliberately NOT part of STRUCTURAL_UNSATISFIABILITY_CLASSES: the reviewer reads
 * that registry to excuse items, and this class must never excuse anything.
 *
 * Double-quoted spans and negated clauses ("Do not put it in the run summary") are not flagged.
 */

const UNSEEN_PLACE_RE =
  /\b(?:run\s+summary|summary\s+of\s+the\s+run|run\s+report|final\s+message|closing\s+message)\b/i;

const LAST_COMMIT_RE =
  /\b(?:message\s+of\s+the\s+last\s+commit|last\s+commit(?:['’]s|s)?\s+message)\b/i;

const QUOTED_SPAN_RE = /"[^"]*"|“[^”]*”/g;

// Prohibitions only. The shared NEGATION_CUE_RE also lists "cannot"/"can't", which would silence
// T-0494's real wording ("A statement that cannot be confirmed ... is listed in the run summary"),
// so this detector keeps its own narrower list.
const PROHIBITION_RE = /\b(?:do\s+not|does\s+not|don't|doesn't|never|must\s+not|should\s+not|shall\s+not)\b/i;

function hasUnprohibitedMatch(text, cueRe) {
  return text.split(/[.;:\n]+/).some((clause) => cueRe.test(clause) && !PROHIBITION_RE.test(clause));
}

export const UNSEEN_PLACE_REASON =
  "asks for evidence in a place the reviewer cannot see (the implementer's run summary / closing " +
  "message is never shown to it) -- put it where the reviewer can see it: any commit message on the " +
  "card's branch, or a committed file";

export const LAST_COMMIT_REASON =
  "ties evidence to the last commit -- a later lint fix or merge makes such an item fail even when " +
  'the evidence was committed; say "a commit message on this branch" instead';

/** Returns an array of warning reasons (empty when the item is fine). */
export function detectUnseenEvidence(text) {
  if (typeof text !== "string" || text.length === 0) return [];
  const stripped = text.replace(QUOTED_SPAN_RE, "");
  const reasons = [];
  if (hasUnprohibitedMatch(stripped, UNSEEN_PLACE_RE)) reasons.push(UNSEEN_PLACE_REASON);
  if (hasUnprohibitedMatch(stripped, LAST_COMMIT_RE)) reasons.push(LAST_COMMIT_REASON);
  return reasons;
}
