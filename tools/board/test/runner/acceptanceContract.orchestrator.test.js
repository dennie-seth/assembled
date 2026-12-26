import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import { buildPrompt } from "../../src/runner/promptBuilder.js";
import { readContractState, currentContract, pendingAmendments } from "../../src/runner/acceptanceContract.js";
import { rmTemp } from "../helpers/rmTemp.js";

// T-0449 AC1: the mid-run edit fixture changes the card between two attempts of ONE run, through
// RunOrchestrator._runAttempt itself (where the runner re-reads the card), not the module alone.

const body = (c) => `## Context\n\nstory\n\n## Acceptance\n\n${c.map((x) => `- [ ] ${x}`).join("\n")}\n`;
const card = (c) => ({ id: "T-9001", title: "Card", priority: "P2", phase: 7, agent: "infra", body: body(c), comments: [] });

let tasksDir;
beforeEach(async () => {
  tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), "contract-orch-"));
});
afterEach(async () => {
  await rmTemp(tasksDir);
});

function makeOrchestrator(prompts) {
  const orch = new RunOrchestrator({
    store: {},
    hub: { broadcast: vi.fn() },
    runner: {},
    git: {},
    repoRoot: "/repo",
    worktreesDir: "/repo/worktrees",
    runsDir: path.join(tasksDir, ".runs"),
    tasksDir,
    agentsDir: "/repo/.claude/agents",
    rulesDir: "/repo/.claude/rules",
    loadAgentDefFn: () => ({ name: "infra", model: "sonnet", body: "# infra" }),
    loadRulesFn: () => [],
    resolveAllowedToolsFn: () => ["Read"],
    readVerdictEntriesFn: async () => [],
    buildPromptFn: (args) => {
      const p = buildPrompt(args);
      prompts.push(p);
      return p;
    }
  });
  // Stop right after the prompt is built; the phase itself is not under test.
  orch._runPhase = vi.fn(async () => ({ cancelled: true }));
  return orch;
}

describe("RunOrchestrator._runAttempt freezes the contract across two attempts of one run", () => {
  it("judges attempt 2 against the frozen v1 and surfaces the mid-run edit as an amendment", async () => {
    const prompts = [];
    const orch = makeOrchestrator(prompts);
    const runLog = { runId: "T-9001-run-1", append: async () => {} };

    await orch._runAttempt("T-9001", card(["alpha", "beta"]), "infra", "/wt", "b", runLog, false, 1);
    // The card is edited between the attempts.
    await orch._runAttempt("T-9001", card(["alpha", "gamma"]), "infra", "/wt", "b", runLog, true, 2);

    const state = await readContractState(tasksDir, "T-9001", runLog.runId);
    expect(currentContract(state).version).toBe(1);
    expect(currentContract(state).criteria).toEqual(["alpha", "beta"]);
    const pending = pendingAmendments(state);
    expect(pending).toHaveLength(1);
    expect(pending[0].id).toBeTruthy();
    expect(pending[0].by).toBe("card-edit");
    expect(pending[0].at).toBeTruthy();

    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("beta");
    expect(prompts[1]).toMatch(/amend/i);
    expect(prompts[1]).toContain("gamma");
  });
});
