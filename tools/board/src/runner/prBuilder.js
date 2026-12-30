/**
 * Swaps the board-written part of an existing PR description for `next` (a fresh buildPrBody
 * result). The part runs from the line starting `## <id>: ` to the closing line
 * `_Card <id> carries the full body, including its acceptance history._`; everything outside it
 * stays byte for byte. The closing line matches only as a whole line (LF, CRLF or end of text
 * after it) and the last one after the heading is taken; a CRLF after it belongs to the kept
 * text. Caveat: if someone writes this line alone on a line below the board's part, that copy
 * is taken as the end, and the text between is replaced. Returns { ok: true, body } or { ok: false, reason } when either end is
 * missing (T-0501).
 */
export function replaceBoardPart({ current, next, taskId }) {
  const text = String(current ?? "");
  const headingPrefix = `## ${taskId}: `;
  let start = -1;
  for (let i = text.indexOf(headingPrefix); i !== -1; i = text.indexOf(headingPrefix, i + 1)) {
    if (i === 0 || text[i - 1] === "\n") {
      start = i;
      break;
    }
  }
  if (start === -1) return { ok: false, reason: `no "${headingPrefix}" heading found` };
  const closing = `_Card ${taskId} carries the full body, including its acceptance history._`;
  // The closing line counts only as a whole line: at a line start, followed by LF, CRLF or the
  // end of the text. The last such line after the heading ends the part.
  let closeAt = -1;
  for (let i = text.indexOf(closing, start); i !== -1; i = text.indexOf(closing, i + 1)) {
    const atLineStart = i === 0 || text[i - 1] === "\n";
    const end = i + closing.length;
    const wholeLine = end === text.length || text[end] === "\n" || (text[end] === "\r" && text[end + 1] === "\n");
    if (atLineStart && wholeLine) closeAt = i;
  }
  if (closeAt === -1) return { ok: false, reason: `no closing line "${closing}" found` };
  return { ok: true, body: text.slice(0, start) + next + text.slice(closeAt + closing.length) };
}

/** PR title for a card: "T-XXXX: <card title>". */
export function buildPrTitle({ task }) {
  return `${task.id}: ${task.title}`;
}

/**
 * Card sections that describe the change, as opposed to instructing the agent that made it
 * or recording board state about it. An allowlist rather than a denylist on purpose: card
 * bodies grow new instruction sections all the time (`## Reuse before you generate`,
 * `## The gates every prop in this room must clear`, `## Pipeline prerequisite`), and a
 * denylist would silently start pasting each new one.
 *
 * `Prop slots` is here because it carries the slot -> prop table, which is the substance a
 * reviewer of a prop PR is actually checking -- which slot resolved to which committed asset,
 * and whether anything was newly generated. It is a statement of what the change contains,
 * not an instruction to the implementer.
 */
const DESCRIPTIVE_SECTION_RE = /^##\s+(context|story|acceptance|prop slots)\b/i;

/** Splits a card body into `## `-delimited sections, keeping `###` subheadings with their parent. */
function splitSections(body) {
  const sections = [];
  let current = null;
  for (const line of String(body ?? "").split(/\r?\n/)) {
    if (/^##\s+/.test(line) && !/^###/.test(line)) {
      current = { heading: line, lines: [line] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  return sections;
}

/**
 * The descriptive part of a card body: its Context/Story/Acceptance sections, in the order
 * the card wrote them. Everything else -- `## Blocked` timestamps, `## Amendment` notes, and
 * the instruction sections aimed at the implementer -- is dropped, because a PR description
 * is read by a person deciding whether to merge, not by the agent that did the work.
 */
function summarizeCardBody(body) {
  return splitSections(body)
    .filter((s) => DESCRIPTIVE_SECTION_RE.test(s.heading))
    .map((s) => s.lines.join("\n").trim())
    .join("\n\n")
    .trim();
}

/**
 * PR body for a card: the card's own descriptive sections, the reviewer's verdict as a
 * headline, and the reviewer's raw notes folded into a `<details>` block -- nothing invented
 * beyond the card's own fields, and nothing dropped, only collapsed.
 *
 * This used to paste `task.body` verbatim with the notes inline, which on the Signal Tower
 * room cards produced 9.7k-16.3k character descriptions dominated by implementer
 * instructions, `## Blocked`/`## Amendment` bookkeeping, and multi-thousand-character
 * verdict prose written for the orchestrator's parser.
 */
export function buildPrBody({ task, verdict }) {
  const summary = summarizeCardBody(task?.body);
  const outcome = verdict?.verdict || "UNKNOWN";
  const notes = verdict?.notes || "(no notes recorded)";

  const sections = [`## ${task.id}: ${task.title}`];
  if (summary) sections.push(summary);
  sections.push(
    `## Reviewer verdict: ${outcome}`,
    [
      "<details>",
      `<summary>Full reviewer notes (${outcome})</summary>`,
      "",
      notes,
      "",
      "</details>"
    ].join("\n"),
    `_Card ${task.id} carries the full body, including its acceptance history._`
  );
  return sections.join("\n\n");
}
