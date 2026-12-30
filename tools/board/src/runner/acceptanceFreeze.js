import { createHash } from "node:crypto";
import { ACCEPTANCE_HEADING_RE, HEADING_RE, parseAcceptanceCriteria } from "../lib/acceptanceCriteria.js";

/**
 * T-0449: a run is judged against the Acceptance section it started with.
 *
 * The runner re-reads the card before every attempt, so an edit to `## Acceptance` mid-run used
 * to change the target silently. A run lives inside one board process, so the frozen text is
 * simply kept in memory (see RunOrchestrator's `_freezes`); nothing here touches the card store.
 *
 * Section selection is fence-aware: a line inside a fenced code block is never a heading. That is
 * the one deliberate difference from acceptanceCriteria.js's parser, which stays as it is.
 */

// A backtick fence opens only if no other backtick follows on its line, so a line with a complete
// inline span (three backticks, a word, three backticks) opens nothing. Tilde fences take any info.
const FENCE_RE = /^(`{3,}(?=[^`]*$)|~{3,})/;

/**
 * CommonMark top-level blocks: indentation is counted in columns (a tab goes to the next multiple
 * of four), and a line indented by four or more columns is never a fence or a heading. Returns
 * `{cols, rest}`: the indentation and the text after it.
 */
function indentOf(line) {
  let cols = 0;
  let i = 0;
  for (; i < line.length; i++) {
    if (line[i] === " ") cols += 1;
    else if (line[i] === "\t") cols += 4 - (cols % 4);
    else break;
  }
  return { cols, rest: line.slice(i) };
}

/** A heading line: matches `re` after at most three columns of indentation. */
function isHeadingLine(line, re) {
  const { cols, rest } = indentOf(line);
  return cols < 4 && re.test(rest.trim());
}

/** `flags`: per line, inside (or on the delimiters of) a fenced block. `open`: a block never closed. */
function scanFences(lines) {
  const flags = new Array(lines.length).fill(false);
  let open = null;
  for (let i = 0; i < lines.length; i++) {
    const { cols, rest } = indentOf(lines[i]);
    const match = cols < 4 ? FENCE_RE.exec(rest) : null;
    if (open) {
      flags[i] = true;
      const closes = match && match[1][0] === open.char && match[1].length >= open.len;
      if (closes && /^[ \t]*$/.test(rest.slice(match[1].length))) open = null;
    } else if (match) {
      flags[i] = true;
      open = { char: match[1][0], len: match[1].length, line: i };
    }
  }
  return { flags, open };
}

/**
 * The real Acceptance section of a card body: from its heading to the line before the next
 * heading outside a code block, trailing blank lines dropped. Returns `{start, end, text,
 * unclosedFence}` (line indexes, `end` exclusive) or null when the card has none. `unclosedFence`
 * is true when a code block that starts inside the section is never closed.
 */
export function findAcceptanceSection(body) {
  if (typeof body !== "string") return null;
  const lines = body.split(/\r?\n/);
  const { flags: fenced, open } = scanFences(lines);
  const start = lines.findIndex((line, i) => !fenced[i] && isHeadingLine(line, ACCEPTANCE_HEADING_RE));
  if (start === -1) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (!fenced[i] && isHeadingLine(lines[i], HEADING_RE)) {
      end = i;
      break;
    }
  }
  // Only a block that starts inside the section counts; `end` is still the next heading here.
  const unclosedFence = Boolean(open && open.line > start && open.line < end);
  while (end > start + 1 && lines[end - 1].trim() === "") end--;
  return { start, end, text: lines.slice(start, end).join("\n"), unclosedFence };
}

export function acceptanceHash(section) {
  return createHash("sha256").update(section).digest("hex");
}

/** `{section, hash, unclosedFence}` for a card body, or null when it has no Acceptance section. */
export function freezeAcceptance(body) {
  const found = findAcceptanceSection(body);
  return found ? { section: found.text, hash: acceptanceHash(found.text), unclosedFence: found.unclosedFence } : null;
}

/**
 * The numbered-list items of a frozen section, by the shared parser, with fenced lines blanked so
 * a heading-looking line in a code block does not cut the list short.
 */
export function parseFrozenCriteria(section) {
  const lines = section.split("\n");
  const { flags: fenced } = scanFences(lines);
  // The shared parser trims every line, so an indented heading-looking line would end its list:
  // blank those too (the shared parser itself stays as it is).
  const blank = (l, i) => fenced[i] || (indentOf(l).cols >= 4 && HEADING_RE.test(l.trim()));
  return parseAcceptanceCriteria(lines.map((l, i) => (blank(l, i) ? "" : l)).join("\n"));
}

/** The editor's name as shown in a prompt: plain, short, nothing a reader could take as markup. */
function promptName(editor) {
  return String(editor ?? "")
    .replace(/[^\p{L}\p{N} @._-]/gu, " ")
    .replace(/ +/g, " ")
    .trim()
    .slice(0, 40)
    .trim();
}

/** Where a recorded editor name came from: `self-reported`, `board` (`system`) or `none`. */
export function editorSourceOf(editor) {
  const name = typeof editor === "string" ? editor.trim().toLowerCase() : "";
  if (name === "" || name === "unknown") return "none";
  // `importer` is written by src/lib/db/importer.js; a request that sends it is recorded as unknown.
  if (name === "system" || name === "importer") return "board";
  return "self-reported";
}

function editorSentence(editor, source) {
  if (source === "board" && String(editor).trim().toLowerCase() === "importer") {
    return "The card was imported: the board recorded the change as `importer`, its own name for an import.";
  }
  if (source === "board") {
    return "The board recorded the change as `system`: this is the board's own change, or one from before names were recorded.";
  }
  const name = source === "self-reported" ? promptName(editor) : "";
  if (name === "") return "No usable name was given (recorded as unknown).";
  return `The sender gave the name "${name}" (self-reported, not verified).`;
}

function buildNotice(liveText, editor, editorSource = editorSourceOf(editor)) {
  const quoted = (liveText === "" ? ["(the section was removed)"] : liveText.split("\n"))
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
  return (
    `> **The Acceptance section was edited after this run started and the edit is not in force.** ` +
    `${editorSentence(editor, editorSource)} This run is judged against the frozen section above. ` +
    `The edited text, quoted:\n>\n${quoted}`
  );
}

/**
 * The card body with the frozen section in place of the live one. Unedited: the body itself,
 * byte for byte. Edited: the frozen section, then (when `notice`) a quoted notice with the new
 * text. A live card with no section gets the frozen one appended.
 */
export function substituteAcceptance(body, frozen, { editor, editorSource, notice = true } = {}) {
  const live = findAcceptanceSection(body);
  if (live && live.text === frozen.section) return body;
  const parts = [frozen.section];
  if (notice) parts.push(buildNotice(live ? live.text : "", editor, editorSource));
  const block = parts.join("\n\n");
  if (!live) return `${body.replace(/\s+$/, "")}\n\n${block}\n`;
  const lines = body.split(/\r?\n/);
  const before = lines.slice(0, live.start).join("\n");
  const after = lines.slice(live.end).join("\n");
  return `${before}${before ? "\n" : ""}${block}\n${after}`;
}

/**
 * Who made the live Acceptance text, and when, from the db store's `card_events` snapshots.
 * Returns `{actor, at}` or null when the edit is not found (file store, no matching event).
 */
export async function readAcceptanceEdit(store, taskId, liveText) {
  const db = store?.db;
  if (!db || typeof db.prepare !== "function") return null;
  try {
    const rows = db
      .prepare("SELECT actor, created_at, body FROM card_events WHERE task_id = ? ORDER BY id DESC")
      .all(taskId);
    return findEdit(rows, liveText);
  } catch {
    return null;
  }
}

/** Rows newest first. The edit is the oldest event of the trailing run that already has `liveText`. */
export function findEdit(rows, liveText) {
  let edit = null;
  for (const row of rows) {
    const section = findAcceptanceSection(row.body ?? "")?.text ?? "";
    if (section !== liveText) return edit;
    edit = { actor: row.actor, at: row.created_at };
  }
  return null;
}
