import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolveVerifyRoutes, BOARD_SUITE_MAX_WORKERS } from "../../src/runner/verifyRouter.js";
import { buildReviewerPrompt } from "../../src/runner/reviewerPrompt.js";
import { crossCheckVerdict } from "../../src/runner/verdictCrossCheck.js";

// T-0509: the reviewer's full board-suite run is limited to four workers.
const BOARD_COMMAND = "cd tools/board && npx vitest run --maxWorkers=4 && npx eslint .";
const task = { id: "T-0509", title: "t", body: "## Acceptance\n- [ ] x\n" };
const agentDef = { name: "reviewer", body: "reviewer" };

const prompt = (changedPaths) => buildReviewerPrompt({ task, agentDef, changedPaths });

function bashCall(id, command, ok = true) {
  return [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !ok, content: "" }] } }
  ];
}

describe("board-suite worker limit (T-0509)", () => {
  it("names the limit as one constant equal to 4", () => {
    expect(BOARD_SUITE_MAX_WORKERS).toBe(4);
  });

  it("the board route carries --maxWorkers=4, no filter, no retry", () => {
    const route = resolveVerifyRoutes(["tools/board/src/a.js"]).find((r) => r.id === "board-suite");
    expect(route.command).toBe(BOARD_COMMAND);
    expect(route.command).not.toMatch(/--retry|--bail|--exclude|-t\s|--testTimeout|\.test\.js/);
  });

  it("the reviewer prompt contains the exact command", () => {
    expect(prompt(["tools/board/src/a.js"])).toContain(`\`${BOARD_COMMAND}\``);
  });

  it("the prompt says a failing test is named, and the run is not repeated with other settings", () => {
    const p = prompt(["tools/board/src/a.js"]);
    expect(p).toMatch(/names? (it|them) in (your|the) verdict/i);
    expect(p).toMatch(/not repeat the full run with other settings/i);
  });

  it("the explanation names the limit apart from the command, from the constant", () => {
    const p = prompt(["tools/board/src/a.js"]);
    const withoutCommand = p.split(BOARD_COMMAND).join("");
    expect(withoutCommand).toContain(`\`--maxWorkers=${BOARD_SUITE_MAX_WORKERS}\``);
  });

  it("the prompt says the limited run satisfies acceptance items naming plain npx vitest run", () => {
    const sentence =
      "This worker-limited full-suite run also satisfies acceptance items that specify plain `npx vitest run`.";
    expect(prompt(["tools/board/src/a.js"])).toContain(sentence);
    expect(prompt(["docs/x.md"])).not.toContain(sentence);
  });

  it("the prompt asks for a ten-minute limit on the command", () => {
    expect(prompt(["tools/board/src/a.js"])).toMatch(/ten minutes[^.]*600000/);
  });

  it("board plus python: only the board command gets the limit", () => {
    const routes = resolveVerifyRoutes(["tools/board/src/a.js", "tools/asset-gate/src/x.py"]);
    const py = routes.find((r) => r.id.startsWith("python-verify:"));
    expect(py.command).not.toContain("--maxWorkers");
    expect(routes.find((r) => r.id === "board-suite").command).toBe(BOARD_COMMAND);
  });

  it("docs-only diff: no --maxWorkers anywhere in the prompt", () => {
    expect(prompt(["docs/x.md"])).not.toContain("--maxWorkers");
  });

  it("cross-check accepts the new command and a bare npx vitest run", () => {
    const route = resolveVerifyRoutes(["tools/board/src/a.js"]).find((r) => r.id === "board-suite");
    for (const cmd of [route.command, "cd tools/board && npx vitest run"]) {
      const events = [...bashCall("1", cmd), ...bashCall("2", "npx eslint .")];
      const out = crossCheckVerdict({
        verdict: { verdict: "PASS", notes: "" }, events, changedPaths: ["tools/board/src/a.js"], task
      });
      expect(out.verdict).toBe("PASS");
    }
  });

  it("cross-check turns a PASS into FAIL when the limited run failed", () => {
    const events = [...bashCall("1", BOARD_COMMAND, false)];
    const out = crossCheckVerdict({
      verdict: { verdict: "PASS", notes: "" }, events, changedPaths: ["tools/board/src/a.js"], task
    });
    expect(out.verdict).toBe("FAIL");
  });

  it("board-invariants documents the limit", () => {
    const doc = readFileSync(new URL("../../../../docs/board-invariants.md", import.meta.url), "utf8");
    expect(doc).toContain("--maxWorkers=4");
    expect(doc).toMatch(/must not be used to hide/i);
  });
});
