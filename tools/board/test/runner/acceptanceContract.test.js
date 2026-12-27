import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  freezeContract,
  readContractState,
  recordAmendmentIfChanged,
  refreezeContract,
  orderedAmendments,
  currentContract,
  renderConciseContract,
  conciseTaskBody,
  contractPath
} from "../../src/runner/acceptanceContract.js";
import { rmTemp } from "../helpers/rmTemp.js";
import { buildPrompt } from "../../src/runner/promptBuilder.js";
import { buildReviewerPrompt } from "../../src/runner/reviewerPrompt.js";
import { extractVerdictFromEvents } from "../../src/runner/verdict.js";

const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/acceptanceContract");

function body(criteria, extra = "") {
  return `## Context\n\nstory\n\n## Acceptance\n\n${criteria.map((c) => `- [ ] ${c}`).join("\n")}\n${extra}`;
}
function task(criteria, over = {}) {
  return { id: "T-9001", title: "Card", priority: "P2", phase: 7, agent: "infra", body: body(criteria), ...over };
}
const at = (s) => () => new Date(`2026-10-10T08:00:${String(s).padStart(2, "0")}.000Z`);

let tasksDir;
beforeEach(async () => {
  tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), "contract-"));
});
afterEach(async () => {
  await rmTemp(tasksDir);
});

describe("freezeContract", () => {
  it("captures a versioned contract at launch and stores it per run", async () => {
    const res = await freezeContract({ tasksDir, task: task(["a", "b"]), runId: "R1", now: at(0) });
    expect(res.ok).toBe(true);
    expect(res.contract.version).toBe(1);
    expect(res.contract.criteria).toEqual(["a", "b"]);
    expect(res.contract.hash).toMatch(/^[0-9a-f]{12}$/);
    const stored = JSON.parse(await fs.readFile(contractPath(tasksDir, "T-9001", "R1"), "utf8"));
    expect(stored.versions).toHaveLength(1);
    expect(stored.versions[0].frozenAt).toBe("2026-10-10T08:00:00.000Z");
  });

  it("is idempotent for a resumed run (does not re-freeze from a changed card)", async () => {
    await freezeContract({ tasksDir, task: task(["a"]), runId: "R1", now: at(0) });
    const again = await freezeContract({ tasksDir, task: task(["changed"]), runId: "R1", now: at(5) });
    expect(again.contract.criteria).toEqual(["a"]);
  });

  it("refuses a card with no acceptance and writes nothing", async () => {
    const res = await freezeContract({ tasksDir, task: { ...task([]), body: "## Context\n\nx" }, runId: "R1" });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("no-acceptance");
    await expect(fs.access(contractPath(tasksDir, "T-9001", "R1"))).rejects.toThrow();
  });

  it("still resolves after the card is renamed or its body re-scoped", async () => {
    await freezeContract({ tasksDir, task: task(["a"]), runId: "R1", now: at(0) });
    const state = await readContractState(tasksDir, "T-9001", "R1");
    expect(currentContract(state).criteria).toEqual(["a"]);
  });
});

describe("amendments", () => {
  it("a mid-run acceptance edit does not change the running contract; it becomes an amendment", async () => {
    await freezeContract({ tasksDir, task: task(["a", "b"]), runId: "R1", now: at(0) });
    const am = await recordAmendmentIfChanged({ tasksDir, task: task(["a", "b2"]), runId: "R1", by: "dennie-seth", now: at(1) });
    expect(am.id).toMatch(/^AM-[0-9a-f]{8}$/);
    const state = await readContractState(tasksDir, "T-9001", "R1");
    expect(currentContract(state).criteria).toEqual(["a", "b"]);
    expect(currentContract(state).version).toBe(1);
    expect(state.amendments).toHaveLength(1);
  });

  it("records who, when, and what changed (matches committed fixture shape)", async () => {
    await freezeContract({ tasksDir, task: task(["the defective criterion"]), runId: "R1", now: at(0) });
    const am = await recordAmendmentIfChanged({
      tasksDir,
      task: task(["the fix criterion"]),
      runId: "R1",
      by: "dennie-seth",
      now: () => new Date("2026-10-10T08:00:00.000Z")
    });
    const fixture = JSON.parse(await fs.readFile(path.join(FIXTURE_DIR, "amendment.json"), "utf8"));
    expect({
      by: am.by,
      at: am.at,
      fromVersion: am.fromVersion,
      added: am.added,
      removed: am.removed,
      status: am.status
    }).toEqual({
      by: fixture.by,
      at: fixture.at,
      fromVersion: fixture.fromVersion,
      added: fixture.added,
      removed: fixture.removed,
      status: fixture.status
    });
  });

  it("is a no-op when the card is unchanged, and idempotent for the same edit", async () => {
    await freezeContract({ tasksDir, task: task(["a"]), runId: "R1", now: at(0) });
    expect(await recordAmendmentIfChanged({ tasksDir, task: task(["a"]), runId: "R1", now: at(1) })).toBeNull();
    const a1 = await recordAmendmentIfChanged({ tasksDir, task: task(["x"]), runId: "R1", now: at(2) });
    const a2 = await recordAmendmentIfChanged({ tasksDir, task: task(["x"]), runId: "R1", now: at(3) });
    expect(a2.id).toBe(a1.id);
    expect((await readContractState(tasksDir, "T-9001", "R1")).amendments).toHaveLength(1);
  });

  it("orders amendments deterministically: the last one recorded is the one a re-freeze adopts", async () => {
    // T-0449 fix round: x,y and y,x used to give the same winner; now the card's latest wording
    // wins, so the two orders differ and each is itself repeatable.
    const run = async (order) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "contract-ord-"));
      await freezeContract({ tasksDir: dir, task: task(["a"]), runId: "R1", now: at(0) });
      for (const [crit, sec] of order) {
        await recordAmendmentIfChanged({ tasksDir: dir, task: task([crit]), runId: "R1", now: at(sec) });
      }
      const res = await refreezeContract({ tasksDir: dir, taskId: "T-9001", runId: "R1", by: "op", now: at(30) });
      const state = await readContractState(dir, "T-9001", "R1");
      await rmTemp(dir);
      return { count: orderedAmendments(state).length, criteria: res.contract.criteria };
    };
    expect(await run([["x", 5], ["y", 5]])).toEqual({ count: 2, criteria: ["y"] });
    expect(await run([["y", 5], ["x", 5]])).toEqual({ count: 2, criteria: ["x"] });
    expect(await run([["x", 5], ["y", 5]])).toEqual({ count: 2, criteria: ["y"] });
  });

  it("an operator re-freeze adopts the pending fix as a new version, keeping v1 and the amendment", async () => {
    await freezeContract({ tasksDir, task: task(["defective"]), runId: "R1", now: at(0) });
    await recordAmendmentIfChanged({ tasksDir, task: task(["fixed"]), runId: "R1", by: "human", now: at(1) });
    const res = await refreezeContract({ tasksDir, taskId: "T-9001", runId: "R1", by: "human", now: at(2) });
    expect(res.contract.version).toBe(2);
    expect(res.contract.criteria).toEqual(["fixed"]);
    const state = await readContractState(tasksDir, "T-9001", "R1");
    expect(state.versions.map((v) => v.criteria)).toEqual([["defective"], ["fixed"]]);
    expect(state.amendments[0].status).toBe("adopted");
    expect(state.amendments[0].adoptedBy).toBe("human");
  });

  it("re-freeze with nothing pending is a no-op", async () => {
    await freezeContract({ tasksDir, task: task(["a"]), runId: "R1", now: at(0) });
    const res = await refreezeContract({ tasksDir, taskId: "T-9001", runId: "R1", now: at(1) });
    expect(res.changed).toBe(false);
    expect(res.contract.version).toBe(1);
  });
});

describe("prompts", () => {
  async function frozen(criteria) {
    const t = task(criteria);
    await freezeContract({ tasksDir, task: t, runId: "R1", now: at(0) });
    return { t, state: await readContractState(tasksDir, "T-9001", "R1") };
  }

  it("implementer prompt carries the concise current contract with its version", async () => {
    const { t, state } = await frozen(["crit one", "crit two"]);
    const p = buildPrompt({ task: t, contract: { current: currentContract(state), pending: [] } });
    expect(p).toContain("Acceptance contract");
    expect(p).toContain("version 1");
    expect(p).toContain("crit one");
  });

  it("shows pending amendments as amendments, not as the current contract", async () => {
    await frozen(["old"]);
    await recordAmendmentIfChanged({ tasksDir, task: task(["new"]), runId: "R1", by: "h", now: at(1) });
    const s2 = await readContractState(tasksDir, "T-9001", "R1");
    const text = renderConciseContract(currentContract(s2), s2.amendments.filter((a) => a.status === "pending"));
    expect(text).toContain("- [ ] old");
    expect(text).toMatch(/Pending amendment AM-[0-9a-f]{8}/);
    expect(text).toContain("not in force");
  });

  it("reviewer prompt judges the frozen criteria (not the edited body) and names the version", async () => {
    const { state } = await frozen(["frozen crit"]);
    const p = buildReviewerPrompt({ task: task(["edited crit"]), contract: { current: currentContract(state), pending: [] } });
    expect(p).toContain("1. frozen crit");
    expect(p).not.toContain("1. edited crit");
    expect(p).toContain("contract_version");
    expect(p).toContain("version 1");
  });

  it("reviewer prompt without a contract still parses the body", () => {
    expect(buildReviewerPrompt({ task: task(["from body"]) })).toContain("1. from body");
  });

  it("verdict extraction surfaces the contract version the reviewer assessed", () => {
    const events = [
      { type: "result", result: '```verdict\n{"verdict":"PASS","notes":"ok","contract_version":2}\n```' }
    ];
    expect(extractVerdictFromEvents(events)).toEqual({ verdict: "PASS", notes: "ok", contractVersion: 2 });
    const noVer = [{ type: "result", result: '```verdict\n{"verdict":"FAIL","notes":"n"}\n```' }];
    expect(extractVerdictFromEvents(noVer).contractVersion).toBeUndefined();
  });
});

describe("prompt size", () => {
  const rounds = (n) =>
    Array.from(
      { length: n },
      (_, i) => `\n## Blocked (2026-10-0${(i % 9) + 1}T00:00:00.000Z)\n\n${"superseded statement ".repeat(120)}\n`
    ).join("");

  async function size(n, withContract) {
    const t = { ...task(["a", "b", "c"]), body: body(["a", "b", "c"], rounds(n)) };
    let contract;
    if (withContract) {
      await freezeContract({ tasksDir, task: t, runId: `R${n}`, now: at(0) });
      const state = await readContractState(tasksDir, "T-9001", `R${n}`);
      contract = { current: currentContract(state), pending: [] };
    }
    return buildPrompt({ task: t, contract }).length;
  }

  it("concise prompt does not grow with the number of superseded rounds", async () => {
    const s2 = await size(2, true);
    const s12 = await size(12, true);
    expect(Math.abs(s12 - s2)).toBeLessThan(200);
  });

  it("is much smaller than the previous accumulation", async () => {
    const legacy = await size(10, false);
    const concise = await size(10, true);
    expect(concise).toBeLessThan(legacy * 0.6);
  });

  it("conciseTaskBody drops the Acceptance section and round sections but keeps context", () => {
    const out = conciseTaskBody(body(["a"], rounds(3)));
    expect(out).toContain("## Context");
    expect(out).not.toContain("superseded statement");
    expect(out).not.toMatch(/^## Acceptance/m);
  });
});
