import { describe, it, expect } from "vitest";
import {
  ELIGIBLE_AGENTS,
  isEligibleAtAll,
  revalidateCandidate,
  vetAndReady
} from "../../src/lib/vetAndReady.js";
import { ASSIGNABLE_AGENT_NAMES } from "../../src/lib/taskParser.js";
import { formatDecisionTable } from "../../src/lib/vetAndReadyReport.js";

/**
 * T-0433: the nightly vet-and-ready job considers `infra` and `client` code cards, never
 * `assets`/`audio` (GPU) or anything approval-gated. All git state here is stand-ins.
 */
function makeTask(overrides = {}) {
  return {
    id: "T-0001",
    title: "A card",
    status: "backlog",
    priority: "P1",
    phase: 7,
    agent: "client",
    depends_on: [],
    created: "2026-12-01",
    deliverable_type: "code",
    requires_approval: false,
    body: "## Acceptance\n\n- [ ] Update `src/lib/doTheThing.js` to do the thing.\n",
    ...overrides
  };
}

const NO_GIT_HITS = async () => [];

describe("ELIGIBLE_AGENTS", () => {
  it("is a frozen list of exactly infra and client", () => {
    expect(Object.isFrozen(ELIGIBLE_AGENTS)).toBe(true);
    expect([...ELIGIBLE_AGENTS]).toEqual(["infra", "client"]);
  });

  it("is not empty and every name is a real assignable agent", () => {
    expect(ELIGIBLE_AGENTS.length).toBeGreaterThan(0);
    for (const name of ELIGIBLE_AGENTS) expect(ASSIGNABLE_AGENT_NAMES).toContain(name);
  });
});

describe("isEligibleAtAll with two agents", () => {
  it("accepts infra and client code cards", () => {
    expect(isEligibleAtAll(makeTask({ agent: "infra" }))).toBe(true);
    expect(isEligibleAtAll(makeTask({ agent: "client" }))).toBe(true);
  });

  it("treats a client card without deliverable_type as code", () => {
    const task = makeTask();
    delete task.deliverable_type;
    expect(isEligibleAtAll(task)).toBe(true);
  });

  it("refuses a client artifact card", () => {
    expect(isEligibleAtAll(makeTask({ deliverable_type: "artifact" }))).toBe(false);
  });

  it("refuses a card without an agent", () => {
    expect(isEligibleAtAll(makeTask({ agent: null }))).toBe(false);
    expect(isEligibleAtAll(makeTask({ agent: undefined }))).toBe(false);
  });

  it("requires an exact name", () => {
    expect(isEligibleAtAll(makeTask({ agent: "Client" }))).toBe(false);
    expect(isEligibleAtAll(makeTask({ agent: "client " }))).toBe(false);
  });

  it("refuses approval-gated cards of either agent", () => {
    expect(isEligibleAtAll(makeTask({ agent: "client", requires_approval: true }))).toBe(false);
    expect(isEligibleAtAll(makeTask({ agent: "infra", requires_approval: true }))).toBe(false);
  });
});

describe("refusal: every other agent", () => {
  const others = ASSIGNABLE_AGENT_NAMES.filter((name) => !ELIGIBLE_AGENTS.includes(name));

  it.each([...new Set([...others, "assets", "audio"])])("never readies or lists a P0 %s card", async (agent) => {
    const result = await vetAndReady({ tasks: [makeTask({ id: "T-0002", agent, priority: "P0" })], gitLogGrep: NO_GIT_HITS });
    expect(result.eligibleCount).toBe(0);
    expect(result.readied).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it("never readies or lists an approval-gated client card", async () => {
    const result = await vetAndReady({ tasks: [makeTask({ requires_approval: true })], gitLogGrep: NO_GIT_HITS });
    expect(result.eligibleCount).toBe(0);
    expect(result.readied).toEqual([]);
    expect(result.skipped).toEqual([]);
  });

  it("never readies or lists an approval-gated infra card", async () => {
    const result = await vetAndReady({
      tasks: [makeTask({ agent: "infra", requires_approval: true })],
      gitLogGrep: NO_GIT_HITS
    });
    expect(result.eligibleCount).toBe(0);
    expect(result.readied).toEqual([]);
  });
});

describe("client cards go through the same vetting", () => {
  it("readies a clean client card", async () => {
    const result = await vetAndReady({ tasks: [makeTask()], gitLogGrep: NO_GIT_HITS });
    expect(result.readied.map((r) => r.id)).toEqual(["T-0001"]);
  });

  it("skips a client card whose named branch is unmerged", async () => {
    const branch = "qa/0011-enemy-detection-tests-and-patrol-hang";
    const task = makeTask({ body: `## Acceptance\n\n- [ ] Land \`${branch}\` and update \`src/lib/doTheThing.js\`.\n` });
    const gitBranchState = async (name) => (name === branch ? "unmerged" : "absent");
    const result = await vetAndReady({ tasks: [task], gitLogGrep: NO_GIT_HITS, gitBranchState });
    expect(result.readied).toEqual([]);
    expect(result.skipped).toHaveLength(1);
    expect(result.skipped[0].reason).toContain("finished work waits for review on");
    expect(result.skipped[0].reason).toContain(branch);
  });
});

describe("refusal at the last moment", () => {
  it("refuses a card whose agent changed to assets", () => {
    const task = makeTask({ agent: "assets" });
    const result = revalidateCandidate(task, new Map([[task.id, task]]));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no longer eligible/);
  });

  it("refuses a card that got requires_approval", () => {
    const task = makeTask({ requires_approval: true });
    const result = revalidateCandidate(task, new Map([[task.id, task]]));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/no longer eligible/);
  });

  it("still accepts a clean client card", () => {
    const task = makeTask();
    expect(revalidateCandidate(task, new Map([[task.id, task]])).ok).toBe(true);
  });
});

describe("the limit holds over both agents together", () => {
  it("readies four of three infra + three client cards, by priority then lower number", async () => {
    const tasks = [
      makeTask({ id: "T-0010", agent: "infra", priority: "P2" }),
      makeTask({ id: "T-0011", agent: "client", priority: "P2" }),
      makeTask({ id: "T-0012", agent: "infra", priority: "P1" }),
      makeTask({ id: "T-0013", agent: "client", priority: "P1" }),
      makeTask({ id: "T-0014", agent: "infra", priority: "P3" }),
      makeTask({ id: "T-0015", agent: "client", priority: "P3" }),
      makeTask({ id: "T-0016", agent: "client", priority: "P2" })
    ];
    const result = await vetAndReady({ tasks, gitLogGrep: NO_GIT_HITS });
    // Both P1 cards, then the two lower-numbered P2 cards; the report lists them by id.
    expect(result.readied.map((r) => r.id)).toEqual(["T-0010", "T-0011", "T-0012", "T-0013"]);
  });
});

describe("effect: old rule vs new rule on a fixed set of cards", () => {
  const OLD_RULE = (task) =>
    task.status === "backlog" &&
    task.agent === "infra" &&
    (task.deliverable_type ?? "code") === "code" &&
    task.requires_approval !== true;

  const cards = [
    makeTask({ id: "T-0101", agent: "infra" }),
    makeTask({ id: "T-0102", agent: "infra", deliverable_type: "artifact" }),
    makeTask({ id: "T-0103", agent: "client" }),
    makeTask({ id: "T-0104", agent: "client", deliverable_type: "artifact" }),
    makeTask({ id: "T-0105", agent: "client", requires_approval: true }),
    makeTask({ id: "T-0106", agent: "assets" }),
    makeTask({ id: "T-0107", agent: "audio" }),
    makeTask({ id: "T-0108", agent: "client", status: "ready" })
  ];

  it("adds only client code cards", () => {
    const before = cards.filter(OLD_RULE).map((t) => t.id);
    const after = cards.filter(isEligibleAtAll).map((t) => t.id);
    expect(before).toEqual(["T-0101"]);
    expect(after).toEqual(["T-0101", "T-0103"]);
  });
});

describe("report line", () => {
  it("names the agents from the list", () => {
    const table = formatDecisionTable({ eligibleCount: 2, cap: 4, readied: [], skipped: [] });
    expect(table).toContain("agent=infra|client");
  });
});
