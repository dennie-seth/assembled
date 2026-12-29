import { describe, it, expect } from "vitest";
import { buildPrompt, buildPlannerPrompt } from "../../src/runner/promptBuilder.js";

// T-0515: the planner has no git (Read/Grep/Glob/Edit/Write + two node scripts), so a
// card-expansion workflow that tells it to commit sends it on a step that must fail.

const TASK = {
  id: "T-0600",
  title: "Expand me",
  status: "ready",
  priority: "P2",
  phase: 1,
  agent: null,
  depends_on: [],
  created: "2026-12-29",
  body: "## Context\nWe must commit to the plan and run git carefully.\n\n## Acceptance\n- [ ] ok\n"
};

const WORKFLOW_HEADING = "## Workflow — card expansion";

/** The card-expansion workflow section only: heading up to the next `## ` heading. */
function workflowSection(prompt) {
  const start = prompt.indexOf(WORKFLOW_HEADING);
  expect(start).toBeGreaterThanOrEqual(0);
  const rest = prompt.slice(start + WORKFLOW_HEADING.length);
  const next = rest.indexOf("\n## ");
  return next === -1 ? rest : rest.slice(0, next);
}

describe("buildPlannerPrompt -- planner is never told to commit or run git (T-0515)", () => {
  const prompt = buildPlannerPrompt({ task: TASK });
  const workflow = workflowSection(prompt);

  it("does not mention committing in the card-expansion workflow", () => {
    expect(workflow).not.toMatch(/commit/i);
  });

  it("does not mention git in the card-expansion workflow", () => {
    expect(workflow).not.toMatch(/\bgit\b/i);
  });

  it("ends by telling the planner to save the card file and stop, and that the board reads it back", () => {
    const steps = workflow.split("\n").filter((l) => /^\d+\. /.test(l));
    const last = steps[steps.length - 1].toLowerCase();
    expect(last).toContain("save");
    expect(last).toContain("stop");
    expect(last).toMatch(/board reads/);
  });

  it("keeps ten steps in order", () => {
    const nums = workflow.split("\n").filter((l) => /^\d+\. /.test(l)).map((l) => Number.parseInt(l, 10));
    expect(nums).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  it("asks for the untouched-Acceptance note in the run summary", () => {
    expect(workflow.toLowerCase()).toContain("run summary");
  });

  it("still says the planner must not implement the work itself", () => {
    expect(workflow).toContain("**Do not implement the work itself.**");
  });

  it("a card body containing 'commit' or 'git' does not affect the workflow-only check", () => {
    expect(prompt).toContain("must commit to the plan");
    expect(workflow).not.toContain("must commit to the plan");
  });
});

describe("buildPrompt -- implementers still get their commit steps (T-0515)", () => {
  it("still asks the implementer to commit", () => {
    const implementerTask = { ...TASK, agent: "infra" };
    const prompt = buildPrompt({ task: implementerTask, agentDef: { name: "infra", body: "# infra" } });
    expect(prompt).toContain("git add -A && git commit");
    expect(prompt).toContain("git status --porcelain");
  });
});
