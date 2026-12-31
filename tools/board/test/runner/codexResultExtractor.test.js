import { describe, it, expect } from "vitest";
import { extractCodexResult } from "../../src/runner/codexResultExtractor.js";

const TURN_COMPLETED = { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } };

function ndjson(...events) {
  return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
}

describe("extractCodexResult", () => {
  it("extracts a fenced JSON payload from the last agent_message item", () => {
    const payload = { outcome: "PASS", job: { jobId: "j", ticketId: "T-1", sprintId: "s" } };
    const stdout = ndjson(
      { type: "thread.started", thread_id: "t1" },
      { type: "turn.started" },
      { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "```json\n" + JSON.stringify(payload) + "\n```" } },
      { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } }
    );
    const result = extractCodexResult(stdout);
    expect(result.kind).toBe("payload");
    expect(result.payload).toEqual(payload);
  });

  it("extracts a bare (unfenced) JSON payload from the agent_message text", () => {
    const payload = { outcome: "BLOCKED" };
    const stdout = ndjson({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: JSON.stringify(payload) } }, TURN_COMPLETED);
    const result = extractCodexResult(stdout);
    expect(result.kind).toBe("payload");
    expect(result.payload).toEqual(payload);
  });

  it("uses the LAST agent_message when several are present", () => {
    const stdout = ndjson(
      { type: "item.completed", item: { id: "item_0", type: "agent_message", text: JSON.stringify({ outcome: "FIRST" }) } },
      { type: "item.completed", item: { id: "item_1", type: "agent_message", text: JSON.stringify({ outcome: "SECOND" }) } },
      TURN_COMPLETED
    );
    const result = extractCodexResult(stdout);
    expect(result.payload.outcome).toBe("SECOND");
  });

  it("ignores non-agent_message items (e.g. command_execution) when hunting for the final payload", () => {
    const payload = { outcome: "PASS" };
    const stdout = ndjson(
      { type: "item.completed", item: { id: "item_0", type: "command_execution", command: "head -n1 x", aggregated_output: "x", exit_code: 0 } },
      { type: "item.completed", item: { id: "item_1", type: "agent_message", text: JSON.stringify(payload) } },
      TURN_COMPLETED
    );
    const result = extractCodexResult(stdout);
    expect(result.kind).toBe("payload");
    expect(result.payload).toEqual(payload);
  });

  it("returns a parse-failure when no agent_message item exists at all", () => {
    const stdout = ndjson({ type: "thread.started", thread_id: "t1" }, { type: "turn.started" });
    const result = extractCodexResult(stdout);
    expect(result.kind).toBe("parse-failure");
    expect(result.reason).toBe("no-agent-message");
  });

  it("returns a parse-failure for truncated/invalid JSON in the final agent_message, never a silently empty payload", () => {
    const stdout = ndjson({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: '{"outcome": "PASS", "findings": [' } }, TURN_COMPLETED);
    const result = extractCodexResult(stdout);
    expect(result.kind).toBe("parse-failure");
    expect(result.reason).toBe("invalid-json");
  });

  it("returns a parse-failure for completely empty stdout (e.g. the process was killed before emitting anything)", () => {
    const result = extractCodexResult("");
    expect(result.kind).toBe("parse-failure");
    expect(result.reason).toBe("no-agent-message");
  });

  // T-0460 round 6, finding 1: a result is accepted only when the turn ended cleanly and the last
  // agent message is exactly one result. Each case is a parse-failure (so BLOCKED), never PASS.
  describe("how the turn ended and what the last message is", () => {
    const block = (outcome) => "```json\n" + JSON.stringify({ outcome }) + "\n```";
    const msg = (text) => ({ type: "item.completed", item: { id: "i", type: "agent_message", text } });

    it("case 1: a last message holding a PASS block and then a CHANGES_REQUESTED block is a parse-failure", () => {
      const result = extractCodexResult(ndjson(msg(`${block("PASS")}\n\n${block("CHANGES_REQUESTED")}`), TURN_COMPLETED));
      expect(result.kind).toBe("parse-failure");
      expect(result.reason).toBe("not-exactly-one-block");
    });

    it("case 2: a PASS message followed by turn.failed is a parse-failure, as the last line and with a turn.completed after it", () => {
      const failed = { type: "turn.failed", error: { message: "boom" } };
      for (const events of [[msg(block("PASS")), failed], [msg(block("PASS")), failed, TURN_COMPLETED]]) {
        const result = extractCodexResult(ndjson(...events));
        expect(result.kind).toBe("parse-failure");
        expect(result.reason).toBe("turn-failed");
      }
    });

    it("case 3: a PASS message followed by a cut-off line is a parse-failure, as the last line and with a turn.completed after it", () => {
      const cut = '{"type":"item.comp';
      const head = ndjson(msg(block("PASS")));
      for (const stdout of [head + cut, head + cut + "\n" + JSON.stringify(TURN_COMPLETED) + "\n"]) {
        const result = extractCodexResult(stdout);
        expect(result.kind).toBe("parse-failure");
        expect(result.reason).toBe("unreadable-line");
      }
    });

    it("case 4: a PASS message followed by a last message without text, or whose text is no result, is a parse-failure (no way back to the earlier message)", () => {
      const noText = { type: "item.completed", item: { id: "i2", type: "agent_message" } };
      const a = extractCodexResult(ndjson(msg(block("PASS")), noText, TURN_COMPLETED));
      expect(a.kind).toBe("parse-failure");
      expect(a.reason).toBe("last-message-without-text");
      const b = extractCodexResult(ndjson(msg(block("PASS")), msg("I could not finish the review."), TURN_COMPLETED));
      expect(b.kind).toBe("parse-failure");
      expect(b.reason).toBe("invalid-json");
    });

    it("a PASS message with no turn.completed as the last line is a parse-failure", () => {
      const result = extractCodexResult(ndjson(msg(block("PASS"))));
      expect(result.kind).toBe("parse-failure");
      expect(result.reason).toBe("turn-not-completed");
    });

    it("prose around the single block is a parse-failure", () => {
      const result = extractCodexResult(ndjson(msg(`Here you go:\n${block("PASS")}`), TURN_COMPLETED));
      expect(result.kind).toBe("parse-failure");
      expect(result.reason).toBe("not-exactly-one-block");
    });

    it("one fenced block with only whitespace around it still passes", () => {
      const result = extractCodexResult(ndjson(msg(`\n${block("PASS")}\n`), TURN_COMPLETED));
      expect(result.kind).toBe("payload");
      expect(result.payload).toEqual({ outcome: "PASS" });
    });
  });

  it("tolerates stray non-JSON lines mixed into the stream without throwing", () => {
    const payload = { outcome: "PASS" };
    const stdout = "Reading additional input from stdin...\n" + ndjson({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: JSON.stringify(payload) } }, TURN_COMPLETED);
    const result = extractCodexResult(stdout);
    expect(result.kind).toBe("payload");
    expect(result.payload).toEqual(payload);
  });
});
