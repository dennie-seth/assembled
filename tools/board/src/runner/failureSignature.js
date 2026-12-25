import { createHash } from "node:crypto";

/**
 * Computes a stable failure signature (a sha256 hex digest) for one implementer/reviewer
 * attempt, from **what the attempt actually left behind**: the worktree's git state, plus
 * which phase failed and the verdict category.
 *
 * The reviewer's free-text notes are deliberately NOT part of the basis. They used to be, and
 * that is exactly why the abort never fired on T-0229: the card burned all five retry slots on
 * eight consecutive FAILs whose branch state the reviewer itself called "byte-identical to runs
 * 2-7", because each note opens with an incrementing ordinal ("Third consecutive FAIL", ...
 * "Eighth consecutive FAIL"). Every attempt hashed differently by construction, no matter how
 * thoroughly the text was normalized -- a counter is not volatile noise a regex can strip, it is
 * the reviewer legitimately describing a different attempt number. Prose is the wrong thing to
 * hash; the tree is the right one.
 *
 * `state` is `{ tree, content }` from gitOps.readTreeState: the committed tree and the tree of the
 * whole worktree. Two attempts that leave the same bytes at the same paths match, whatever commits
 * or timestamps sit around them; any change to content, or committing it, does not. A rename counts
 * as a change, because moving a file to the path a card asks for can be the entire fix.
 *
 * `failure` is `failureIdentifier(verdict)`, so two different failures at the same content differ.
 *
 * Returns **null** when `state` is absent or incomplete (git state unreadable). A null signature is
 * never compared, so the loop degrades to running the full retry cap rather than risking a false
 * abort on a card that might genuinely be progressing.
 */
export function computeFailureSignature({ phase, verdict, failure = null, state }) {
  if (!state?.tree || !state.content) return null;
  const stable = JSON.stringify({
    phase: phase ?? "unknown",
    verdict: verdict ?? "FAIL",
    failure,
    tree: state.tree,
    content: state.content
  });
  return createHash("sha256").update(stable).digest("hex");
}

/**
 * Names a failure from the structured fields verdictCrossCheck.js sets, or null when there are none.
 * An ordinary reviewer FAIL has only prose, which must stay out of the signature (see above), so two
 * of those at the same content and phase still match.
 */
export function failureIdentifier(verdict) {
  const parts = [
    ...(verdict?.crossCheckFailures ?? []).map(({ id, status }) => `route:${id}:${status}`),
    ...(verdict?.claudeDirViolations ?? []).map(({ file }) => `claude-dir:${file}`)
  ];
  return parts.length > 0 ? parts.sort().join("\n") : null;
}
