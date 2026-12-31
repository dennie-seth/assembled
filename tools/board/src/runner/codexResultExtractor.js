/**
 * T-0460: turns a `codex exec --json` run's raw NDJSON stdout into the `runResult` shape
 * `codexVerdictPublisher.js` expects -- `{ kind: "payload", payload }` on success or
 * `{ kind: "parse-failure", reason, detail }` otherwise. Deliberately never falls back to an
 * empty/default payload and never reaches back to an earlier message: a result that can't be
 * accepted as a whole must surface as a failure the publisher turns into BLOCKED.
 *
 * A result is accepted only when ALL of this holds:
 *  - there is no `turn.failed` event anywhere;
 *  - every line after the first readable event is readable (stray text BEFORE the first event is
 *    tolerated, e.g. "Reading additional input from stdin...");
 *  - the last non-empty line is a readable `turn.completed`;
 *  - the LAST `agent_message` has text, and that text is exactly one fenced JSON block with
 *    nothing but whitespace around it, or bare JSON, and parses to an object.
 */

const SINGLE_FENCED_BLOCK_RE = /^\s*```(?:json)?[ \t]*\n([\s\S]*?)\n```\s*$/;

function failure(reason, detail) {
  return { kind: "parse-failure", reason, detail };
}

export function extractCodexResult(stdout) {
  const lines = String(stdout).split("\n").filter((line) => line.trim().length > 0);

  const events = [];
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      if (events.length > 0) {
        return failure("unreadable-line", "a line after the first readable event could not be read (cut off or corrupted)");
      }
      continue; // stray text before the first event
    }
    events.push(event);
  }

  if (events.some((event) => event && event.type === "turn.failed")) {
    return failure("turn-failed", "the stream contains a turn.failed event");
  }

  let lastAgentMessage = null;
  for (const event of events) {
    if (event && event.type === "item.completed" && event.item && event.item.type === "agent_message") {
      lastAgentMessage = event.item;
    }
  }
  if (lastAgentMessage === null) {
    return failure("no-agent-message", "no agent_message item found in the NDJSON stream");
  }

  const lastEvent = events[events.length - 1];
  if (!lastEvent || lastEvent.type !== "turn.completed") {
    return failure("turn-not-completed", "the last line of the output is not a turn.completed event");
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
  try {
    payload = JSON.parse(jsonText);
  } catch (err) {
    return failure("invalid-json", err.message);
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return failure("not-an-object", "the result is not a JSON object");
  }

  return { kind: "payload", payload };
}
