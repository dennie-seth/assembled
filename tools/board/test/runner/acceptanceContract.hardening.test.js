import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  freezeContract,
  readContractState,
  recordAmendmentIfChanged,
  refreezeContract,
  contractPath,
  currentContract,
  conciseTaskBody,
  judgeContractVersion,
  contractVersionTag,
  ContractLockError
} from "../../src/runner/acceptanceContract.js";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import { buildPrompt } from "../../src/runner/promptBuilder.js";
import { buildReviewerPrompt } from "../../src/runner/reviewerPrompt.js";
import { openDb } from "../../src/lib/db/connection.js";
import { DbTaskStore } from "../../src/lib/db/dbTaskStore.js";
import { makeTask } from "../taskStoreContract.js";
import { rmTemp } from "../helpers/rmTemp.js";

// T-0449 fix round (review of PR 463): locking, storage refusal, attributable editors, re-freeze
// semantics, reviewer version enforcement, and which prompt sections survive.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REFREEZE_CLI = path.join(HERE, "../../scripts/refreezeContract.js");

const body = (c, extra = "") => `## Context\n\nstory\n\n## Acceptance\n\n${c.map((x) => `- [ ] ${x}`).join("\n")}\n${extra}`;
const task = (c, over = {}) => ({ id: "T-9001", title: "Card", priority: "P2", phase: 7, agent: "infra", body: body(c), comments: [], ...over });
const at = (s) => () => new Date(`2026-10-10T08:00:${String(s).padStart(2, "0")}.000Z`);

let tasksDir;
beforeEach(async () => {
  tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), "contract-hard-"));
});
afterEach(async () => {
  await rmTemp(tasksDir);
});

describe("locking", () => {
  it("several different amendments started together are all stored", async () => {
    await freezeContract({ tasksDir, task: task(["a"]), runId: "R1", now: at(0) });
    const wordings = ["b", "c", "d", "e", "f", "g", "h", "i"];
    await Promise.all(
      wordings.map((w, i) => recordAmendmentIfChanged({ tasksDir, task: task([w]), runId: "R1", by: `u${i}`, now: at(i + 1) }))
    );
    const state = await readContractState(tasksDir, "T-9001", "R1");
    expect(state.amendments.map((a) => a.criteria[0]).sort()).toEqual([...wordings].sort());
    expect(new Set(state.amendments.map((a) => a.id)).size).toBe(wordings.length);
  });

  it("a re-freeze in a child process beside an amendment loses neither change", async () => {
    await freezeContract({ tasksDir, task: task(["a"]), runId: "R1", now: at(0) });
    await recordAmendmentIfChanged({ tasksDir, task: task(["x"]), runId: "R1", by: "h", now: at(1) });
    const child = new Promise((resolve, reject) => {
      const p = spawn(process.execPath, [REFREEZE_CLI, "T-9001", "R1", "--by", "op", "--tasks-dir", tasksDir], {
        stdio: ["ignore", "pipe", "pipe"]
      });
      let err = "";
      p.stderr.on("data", (d) => (err += d));
      p.on("error", reject);
      p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`exit ${code}: ${err}`))));
    });
    const parent = recordAmendmentIfChanged({ tasksDir, task: task(["y"]), runId: "R1", by: "h2", now: at(2) });
    await Promise.all([child, parent]);
    const state = await readContractState(tasksDir, "T-9001", "R1");
    expect(state.versions.length).toBeGreaterThanOrEqual(2); // the re-freeze landed
    expect(state.amendments.map((a) => a.criteria[0]).sort()).toEqual(["x", "y"]); // the amendment landed
  });

  it("a lock that cannot be taken is an error after a bounded wait and leaves the file unchanged", async () => {
    await freezeContract({ tasksDir, task: task(["a"]), runId: "R1", now: at(0) });
    const file = contractPath(tasksDir, "T-9001", "R1");
    const before = await fs.readFile(file, "utf8");
    // A live holder: this very process, fresh timestamp.
    await fs.writeFile(`${file}.lock`, JSON.stringify({ pid: process.pid, at: Date.now() }));
    const started = Date.now();
    await expect(
      recordAmendmentIfChanged({ tasksDir, task: task(["x"]), runId: "R1", lockTimeoutMs: 150, now: at(1) })
    ).rejects.toThrow(ContractLockError);
    expect(Date.now() - started).toBeLessThan(3000);
    await expect(refreezeContract({ tasksDir, taskId: "T-9001", runId: "R1", lockTimeoutMs: 100 })).rejects.toThrow(/lock/i);
    expect(await fs.readFile(file, "utf8")).toBe(before);
  });

  it("a lock left by a dead process does not block", async () => {
    await freezeContract({ tasksDir, task: task(["a"]), runId: "R1", now: at(0) });
    const file = contractPath(tasksDir, "T-9001", "R1");
    const dead = await new Promise((resolve) => {
      const p = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      p.on("close", () => resolve(p.pid));
    });
    await fs.writeFile(`${file}.lock`, JSON.stringify({ pid: dead, at: Date.now() }));
    const am = await recordAmendmentIfChanged({ tasksDir, task: task(["x"]), runId: "R1", lockTimeoutMs: 2000, now: at(1) });
    expect(am.status).toBe("pending");
  });

  it("leaves no lock or temporary file behind", async () => {
    await freezeContract({ tasksDir, task: task(["a"]), runId: "R1", now: at(0) });
    await recordAmendmentIfChanged({ tasksDir, task: task(["x"]), runId: "R1", now: at(1) });
    const names = await fs.readdir(path.dirname(contractPath(tasksDir, "T-9001", "R1")));
    expect(names).toEqual(["R1.json"]);
  });
});

describe("re-freeze adopts what the card says now", () => {
  const steps = async (wordings) => {
    await freezeContract({ tasksDir, task: task([wordings[0]]), runId: "R1", now: at(0) });
    let s = 1;
    for (const w of wordings.slice(1)) {
      await recordAmendmentIfChanged({ tasksDir, task: task([w]), runId: "R1", by: "h", now: at(s++) });
    }
    return refreezeContract({ tasksDir, taskId: "T-9001", runId: "R1", by: "op", now: at(40) });
  };

  it("A, B, C, B adopts B; every step keeps its own id; replaced wording is never adopted", async () => {
    const res = await steps(["A", "B", "C", "B"]);
    expect(res.contract.criteria).toEqual(["B"]);
    expect(res.contract.version).toBe(2);
    const state = await readContractState(tasksDir, "T-9001", "R1");
    expect(state.amendments).toHaveLength(3);
    expect(new Set(state.amendments.map((a) => a.id)).size).toBe(3);
    expect(state.amendments.map((a) => a.status)).toEqual(["superseded", "superseded", "adopted"]);
  });

  it("A, B, A adopts nothing and the contract stays A; B is marked withdrawn", async () => {
    const res = await steps(["A", "B", "A"]);
    expect(res.changed).toBe(false);
    expect(res.contract.criteria).toEqual(["A"]);
    const state = await readContractState(tasksDir, "T-9001", "R1");
    expect(state.versions).toHaveLength(1);
    expect(state.amendments).toHaveLength(1);
    expect(state.amendments[0].status).toBe("withdrawn");
  });

  it("a re-freeze given the live card records it first", async () => {
    await freezeContract({ tasksDir, task: task(["A"]), runId: "R1", now: at(0) });
    const res = await refreezeContract({ tasksDir, taskId: "T-9001", runId: "R1", task: task(["Z"]), by: "op", now: at(2) });
    expect(res.contract.criteria).toEqual(["Z"]);
  });

  it("still loads an older file whose amendments carry only pending/adopted and several pending", async () => {
    await freezeContract({ tasksDir, task: task(["A"]), runId: "R1", now: at(0) });
    const file = contractPath(tasksDir, "T-9001", "R1");
    const state = JSON.parse(await fs.readFile(file, "utf8"));
    const mk = (id, c, sec) => ({
      id, by: "card-edit", at: at(sec)().toISOString(), fromVersion: 1, fromHash: state.versions[0].hash,
      toHash: `h-${c}`, criteria: [c], added: [c], removed: ["A"], status: "pending"
    });
    state.amendments = [mk("AM-old1", "B", 1), mk("AM-old2", "C", 2)];
    await fs.writeFile(file, JSON.stringify(state));
    const res = await refreezeContract({ tasksDir, taskId: "T-9001", runId: "R1", by: "op", now: at(9) });
    expect(res.contract.criteria).toEqual(["C"]);
    const after = await readContractState(tasksDir, "T-9001", "R1");
    expect(after.amendments.find((a) => a.id === "AM-old1").status).not.toBe("adopted");
  });
});

describe("conciseTaskBody keeps human-written sections", () => {
  const text = [
    "## Context", "", "story", "",
    "## Acceptance", "", "- [ ] x", "",
    "## Amendment", "", "HUMAN: use port 9 now", "",
    "## Fix round 2", "", "HUMAN: also do q", "",
    "## Round 2", "", "HUMAN: round two note", "",
    "## Validation: FAIL (2026-10-10T00:00:00.000Z)", "", "BOARD verdict text", "",
    "## Blocked (2026-10-10T00:00:00.000Z)", "", "BOARD blocked text", ""
  ].join("\n");

  it("drops only the board's own Validation: and Blocked (<timestamp>) sections", () => {
    const out = conciseTaskBody(text);
    expect(out).toContain("HUMAN: use port 9 now");
    expect(out).toContain("HUMAN: also do q");
    expect(out).toContain("HUMAN: round two note");
    expect(out).not.toContain("BOARD verdict text");
    expect(out).not.toContain("BOARD blocked text");
    expect(out).not.toContain("- [ ] x");
  });

  it("both prompts carry the human sections and neither carries the board's", async () => {
    const t = task(["x"], { body: text });
    await freezeContract({ tasksDir, task: t, runId: "R1", now: at(0) });
    const state = await readContractState(tasksDir, "T-9001", "R1");
    const contract = { current: currentContract(state), pending: [] };
    for (const p of [buildPrompt({ task: t, contract }), buildReviewerPrompt({ task: t, contract })]) {
      expect(p).toContain("HUMAN: use port 9 now");
      expect(p).toContain("HUMAN: also do q");
      expect(p).not.toContain("BOARD verdict text");
      expect(p).not.toContain("BOARD blocked text");
    }
  });
});

describe("reviewer contract version", () => {
  const pass = { verdict: "PASS", notes: "all good" };
  it("accepts a PASS that reports the version in force", () => {
    const v = judgeContractVersion({ verdict: pass, reported: 2, inForce: 2 });
    expect(v.verdict).toBe("PASS");
    expect(v.contractVersionReported).toBe(2);
    expect(v.contractVersionInForce).toBe(2);
  });
  it("refuses a PASS for another version and stores both", () => {
    const v = judgeContractVersion({ verdict: pass, reported: 1, inForce: 2 });
    expect(v.verdict).toBe("FAIL");
    expect(v.contractVersionReported).toBe(1);
    expect(v.contractVersionInForce).toBe(2);
    expect(v.notes).toMatch(/version/i);
  });
  it("refuses a PASS that reports no version and never fills one in", () => {
    const v = judgeContractVersion({ verdict: pass, reported: undefined, inForce: 2 });
    expect(v.verdict).toBe("FAIL");
    expect(v.contractVersionReported).toBe("not reported");
    expect(v.contractVersionInForce).toBe(2);
  });
  it("keeps the reported version when the cross-check already downgraded the verdict", () => {
    const downgraded = { verdict: "FAIL", notes: "downgraded by cross-check", downgraded: true };
    const v = judgeContractVersion({ verdict: downgraded, reported: 2, inForce: 2 });
    expect(v.verdict).toBe("FAIL");
    expect(v.contractVersionReported).toBe(2);
    expect(v.notes).toBe("downgraded by cross-check");
  });
  it("leaves a run with no contract untouched", () => {
    expect(judgeContractVersion({ verdict: pass, reported: undefined, inForce: undefined })).toEqual(pass);
  });
  it("tags archived entries with reported and in-force versions", () => {
    const v = judgeContractVersion({ verdict: pass, reported: undefined, inForce: 2 });
    expect(contractVersionTag(v)).toBe("[acceptance contract: reported not reported, in force v2] ");
    expect(contractVersionTag({ verdict: "PASS" })).toBe("");
  });
});

describe("RunOrchestrator: contract storage and editors", () => {
  function make(store, prompts = []) {
    const orch = new RunOrchestrator({
      store,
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
      buildPromptFn: (a) => {
        const p = buildPrompt(a);
        prompts.push(p);
        return p;
      }
    });
    orch._runPhase = vi.fn(async () => ({ cancelled: true }));
    orch._blocked = vi.fn(async () => {});
    return orch;
  }
  const runLog = { runId: "T-9001-run-1", append: async () => {} };

  it("blocks the card, naming the contract file, when the first write fails; no agent starts", async () => {
    await fs.writeFile(path.join(tasksDir, ".contracts"), "i am a file, not a folder");
    const orch = make({});
    const res = await orch._runAttempt("T-9001", task(["a"]), "infra", "/wt", "b", runLog, false, 1);
    expect(res).toEqual({ stop: true });
    expect(orch._blocked).toHaveBeenCalledTimes(1);
    expect(orch._blocked.mock.calls[0][1]).toContain(contractPath(tasksDir, "T-9001", runLog.runId));
    expect(orch._runPhase).not.toHaveBeenCalled();
  });

  it("blocks the card when the stored file is corrupt before attempt 2", async () => {
    const orch = make({});
    await orch._runAttempt("T-9001", task(["a"]), "infra", "/wt", "b", runLog, false, 1);
    await fs.writeFile(contractPath(tasksDir, "T-9001", runLog.runId), "{not json");
    orch._runPhase.mockClear();
    const res = await orch._runAttempt("T-9001", task(["a"]), "infra", "/wt", "b", runLog, true, 2);
    expect(res).toEqual({ stop: true });
    expect(orch._blocked.mock.calls.at(-1)[1]).toContain(contractPath(tasksDir, "T-9001", runLog.runId));
    expect(orch._runPhase).not.toHaveBeenCalled();
  });

  it("a card without Acceptance, and a runner without a tasks folder, behave as before", async () => {
    const orch = make({});
    await orch._runAttempt("T-9001", { ...task(["a"]), body: "## Context\n\nno criteria\n" }, "infra", "/wt", "b", runLog, false, 1);
    expect(orch._blocked).not.toHaveBeenCalled();
    expect(orch._runPhase).toHaveBeenCalled();
    const bare = make({});
    bare.tasksDir = undefined;
    await bare._runAttempt("T-9001", task(["a"]), "infra", "/wt", "b", runLog, false, 1);
    expect(bare._blocked).not.toHaveBeenCalled();
  });

  it("names the actor of the card edit that produced the new Acceptance, per edit", async () => {
    const db = openDb(path.join(tasksDir, "board.db"));
    try {
      const store = new DbTaskStore(db);
      await store.create(makeTask({ id: "T-9001", body: body(["alpha", "beta"]) }), { actor: "alice" });
      const orch = make(store);
      orch.taskStoreKind = "db";
      await orch._runAttempt("T-9001", await store.get("T-9001"), "infra", "/wt", "b", runLog, false, 1);
      await store.update("T-9001", { body: body(["alpha", "gamma"]) }, { actor: "bob" });
      await orch._runAttempt("T-9001", await store.get("T-9001"), "infra", "/wt", "b", runLog, true, 2);
      await store.update("T-9001", { comments: [] }, { actor: "dave" }).catch(() => {});
      await store.update("T-9001", { body: body(["alpha", "delta"]) }, { actor: "carol" });
      await orch._runAttempt("T-9001", await store.get("T-9001"), "infra", "/wt", "b", runLog, true, 3);
      const state = await readContractState(tasksDir, "T-9001", runLog.runId);
      expect(state.amendments.map((a) => [a.criteria[1], a.by])).toEqual([
        ["gamma", "bob"],
        ["delta", "carol"]
      ]);
    } finally {
      db.close();
    }
  });

  it("says `unknown` when the editor cannot be found", async () => {
    const orch = make({});
    await orch._runAttempt("T-9001", task(["a"]), "infra", "/wt", "b", runLog, false, 1);
    await orch._runAttempt("T-9001", task(["b"]), "infra", "/wt", "b", runLog, true, 2);
    const state = await readContractState(tasksDir, "T-9001", runLog.runId);
    expect(state.amendments[0].by).toBe("unknown");
  });
});
