/**
 * T-0460: turns a `codex exec --json` run's raw NDJSON stdout into the `runResult` shape
 * `codexVerdictPublisher.js` expects -- `{ kind: "payload", payload }` on success or
 * `{ kind: "parse-failure", reason, detail }` otherwise. Deliberately never falls back to an
 * empty/default payload and never reaches back to an earlier message: a result that can't be
 * accepted as a whole must surface as a failure the publisher turns into BLOCKED.
 *
 * Every line and the result itself are read with `parseStrictJson` (codexStrictJson.js), which
 * refuses a name that appears twice in one object -- `JSON.parse` would keep the last one.
 *
 * A result is accepted only when ALL of this holds:
 *  - no line, and not the result, holds a name twice in one object;
 *  - there is no `turn.failed` and no top-level `error` event anywhere (an `item.completed` whose
 *    item is of type `error` is only a warning and stays allowed);
 *  - every line after the first readable event is readable, and so is every line before it that
 *    starts with `{` (other stray text, e.g. "Reading additional input from stdin...", is tolerated);
 *  - exactly one clean turn: at most one `turn.started`, exactly one `turn.completed` which is the
 *    last non-empty line, no `turn.started` after a completed `agent_message`, and no
 *    `item.started`/`item.updated` for an `agent_message` after the last completed one (a missing
 *    `turn.started` is allowed);
 *  - the LAST `agent_message` has text, and that text is exactly one fenced JSON block with
 *    nothing but whitespace around it, or bare JSON, and parses to an object.
 * (The token counter in codexCliRunner.js still adds up several turns; this rule is only here.)
 */
import { parseStrictJson, isPlainWholeNumberText } from "./codexStrictJson.js";

const SINGLE_FENCED_BLOCK_RE = /^\s*```(?:json)?[ \t]*\n([\s\S]*?)\n```\s*$/;

function failure(reason, detail) {
  return { kind: "parse-failure", reason, detail };
}

const isAgentMessageItem = (event) => Boolean(event && event.item && event.item.type === "agent_message");

export function extractCodexResult(stdout) {
  const lines = String(stdout).split("\n").filter((line) => line.trim().length > 0);

  const events = [];
  for (const line of lines) {
    let event;
    try {
      event = parseStrictJson(line);
    } catch (err) {
      // A decoder error (a name twice) is never "stray text".
      if (err && err.duplicateKey) {
        return failure("duplicate-name", "a line holds a name twice in one object");
      }
      if (events.length > 0) {
        return failure("unreadable-line", "a line after the first readable event could not be read (cut off or corrupted)");
      }
      if (line.trimStart().startsWith("{")) {
        return failure("unreadable-line", "the first line looks like an event but could not be read (cut off or corrupted)");
      }
      continue; // stray text before the first event
    }
    events.push(event);
  }

  const typeOf = (event) => (event && typeof event === "object" ? event.type : undefined);

  if (events.some((event) => typeOf(event) === "turn.failed")) {
    return failure("turn-failed", "the stream contains a turn.failed event");
  }
  if (events.some((event) => typeOf(event) === "error")) {
    return failure("error-event", "the stream contains a top-level error event");
  }

  let lastAgentMessageIndex = -1;
  events.forEach((event, index) => {
    if (typeOf(event) === "item.completed" && isAgentMessageItem(event)) lastAgentMessageIndex = index;
  });
  if (lastAgentMessageIndex === -1) {
    return failure("no-agent-message", "no agent_message item found in the NDJSON stream");
  }
  const lastAgentMessage = events[lastAgentMessageIndex].item;

  const lastEvent = events[events.length - 1];
  if (typeOf(lastEvent) !== "turn.completed") {
    return failure("turn-not-completed", "the last line of the output is not a turn.completed event");
  }

  const count = (type) => events.filter((event) => typeOf(event) === type).length;
  if (count("turn.completed") !== 1 || count("turn.started") > 1) {
    return failure("multiple-turns", "the stream holds more than one turn.started or turn.completed");
  }

  const firstAgentMessageIndex = events.findIndex((event) => typeOf(event) === "item.completed" && isAgentMessageItem(event));
  for (let i = firstAgentMessageIndex + 1; i < events.length; i += 1) {
    if (typeOf(events[i]) === "turn.started") {
      return failure("multiple-turns", "a turn.started follows a completed agent_message");
    }
  }
  for (let i = lastAgentMessageIndex + 1; i < events.length; i += 1) {
    const type = typeOf(events[i]);
    if ((type === "item.started" || type === "item.updated") && isAgentMessageItem(events[i])) {
      return failure("message-in-progress", "an agent_message is still being written after the last completed one");
    }
  }

  const text = lastAgentMessage.text;
  if (typeof text !== "string" || text.trim().length === 0) {
    return failure("last-message-without-text", "the last agent_message has no text");
  }

  let jsonText = text;
  if (text.includes("```")) {
    const fenced = SINGLE_FENCED_BLOCK_RE.exec(text);
    if (!fenced || (text.match(/```/g) || []).length !== 2) {
      return failure("not-exactly-one-block", "the last agent_message is not exactly one fenced JSON block");
    }
    jsonText = fenced[1];
  }

  let payload;
  const rawNumbers = new WeakMap();
  try {
    payload = parseStrictJson(jsonText, { rawNumbers });
  } catch (err) {
    if (err && err.duplicateKey) return failure("duplicate-name", "the result holds a name twice in one object");
    return failure("invalid-json", err.message);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return failure("not-an-object", "the result is not a JSON object");
  }

  // `line` of a finding must be WRITTEN as a plain whole number: `1.0`, `1e3`, `-0` and
  // `0.99999999999999999999` all decode to a safe whole number. Where the written form is not
  // plain, the text itself replaces the number, so the schema refuses it (`schema-invalid`).
  if (Array.isArray(payload.findings)) {
    for (const finding of payload.findings) {
      if (finding === null || typeof finding !== "object" || typeof finding.line !== "number") continue;
      const raw = (rawNumbers.get(finding) || {}).line;
      if (!isPlainWholeNumberText(raw)) finding.line = String(raw);
    }
  }

  return { kind: "payload", payload };
}
