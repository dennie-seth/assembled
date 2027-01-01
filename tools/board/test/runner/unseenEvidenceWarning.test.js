import { describe, it, expect } from "vitest";
import { detectUnseenEvidence } from "../../src/runner/unseenEvidenceWarning.js";
import { classifyAcceptanceItem } from "../../src/runner/structuralUnsatisfiability.js";
import { checkAcceptanceAuthoringPreflight } from "../../src/runner/acceptanceVetPreflight.js";
import { checkImpossibleAcceptancePreflight } from "../../src/runner/impossibleAcceptancePreflight.js";
import { buildPlannerPrompt } from "../../src/runner/promptBuilder.js";

// T-0514: acceptance items asking for evidence in a place the reviewer cannot see.

const AGENT_MD = `---
name: infra
description: x
tools: Read, Bash(git:*)
model: sonnet
---
`;
const opts = {
  agentsDir: "/agents",
  readFileFn: (p) => {
    if (p === "/agents/infra.md") return AGENT_MD;
    throw new Error("ENOENT");
  }
};
const card = (acceptance, extra = "") => ({
  id: "T-0900",
  agent: "infra",
  body: `## Context\n${extra}\n## Acceptance\n${acceptance}\n`
});

const SUMMARY_ITEM = "The run summary says whether the simulator still models a unique key";
const STATEMENT_ITEM =
  "A statement that cannot be confirmed from the repository is listed in the run summary and left as it is";
const LAST_COMMIT_ITEM = "The message of the last commit says whether the simulator still models a unique key";

describe("detectUnseenEvidence", () => {
  it.each([
    SUMMARY_ITEM,
    STATEMENT_ITEM,
    "The summary of the run lists the files",
    "A run report names the cause",
    "The final message states the result",
    "The closing message names the PR"
  ])("flags the run-summary family: %s", (text) => {
    const reasons = detectUnseenEvidence(text);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/reviewer cannot see/i);
    expect(reasons[0]).toMatch(/commit message on the card's branch/i);
    expect(reasons[0]).toMatch(/committed file/i);
  });

  it.each([LAST_COMMIT_ITEM, "The last commit's message names the reason"])(
    "flags evidence tied to the last commit: %s",
    (text) => {
      const reasons = detectUnseenEvidence(text);
      expect(reasons).toHaveLength(1);
      expect(reasons[0]).toMatch(/lint fix or merge/i);
      expect(reasons[0]).toContain("a commit message on this branch");
    }
  );

  it.each([
    "A commit message on this branch says whether the simulator still models a unique key",
    "the run log names the pull request and the reason",
    "the committed provenance/summary must carry the seed",
    "The suite passes on the final commit"
  ])("does not flag good wording: %s", (text) => {
    expect(detectUnseenEvidence(text)).toEqual([]);
  });

  it("does not flag the words inside double quotes or a negated clause", () => {
    expect(detectUnseenEvidence('The detector flags "the run summary" wording')).toEqual([]);
    expect(detectUnseenEvidence("Do not put it in the run summary")).toEqual([]);
  });

  it("shows both reasons when both faults are in one item", () => {
    expect(detectUnseenEvidence(`${SUMMARY_ITEM}; ${LAST_COMMIT_ITEM}`)).toHaveLength(2);
  });

  // The agreed list of the round of 1 January 2027. Other wordings are out of scope for T-0514.
  it.each([
    "Do not edit the file, but explain why in the run summary",
    "Don’t edit the file but explain why in the run summary",
    "Never rewrite the log, instead list the commits in the run report",
    "The run summary says why the file does not change",
    "Do not put it in the run summary, but explain it in the closing message",
    "Explain it in the run summary and the closing message"
  ])("a prohibition of something else does not hide the unseen place: %s", (text) => {
    const reasons = detectUnseenEvidence(text);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/reviewer cannot see/i);
  });

  it.each([
    "Record the evidence in the last commit",
    "The reason is stated in the last commit",
    "Do not edit the file, but record the reason in the last commit",
    "The last commit contains the evidence"
  ])("flags evidence in the last commit without the word message: %s", (text) => {
    const reasons = detectUnseenEvidence(text);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatch(/lint fix or merge/i);
  });

  it.each([
    "Don’t put it in the run summary",
    "The card doesn’t ask for a run report",
    "Never put it in a comment, a note or the run summary",
    "The run summary must not be the only evidence",
    "Do not record the evidence in the last commit",
    "Record the version that stands in the last commit on develop",
    "The suite passes in the last commit",
    "The suite passes on the final commit"
  ])("does not flag: %s", (text) => {
    expect(detectUnseenEvidence(text)).toEqual([]);
  });

  it("is not part of the structural-unsatisfiability registry", () => {
    expect(classifyAcceptanceItem(SUMMARY_ITEM, { agentName: "infra" })).toBeNull();
    expect(classifyAcceptanceItem(LAST_COMMIT_ITEM, { agentName: "infra" })).toBeNull();
  });
});

describe("both checks warn", () => {
  it("nightly check flags the item with the reason", () => {
    const { flags } = checkAcceptanceAuthoringPreflight(card(`- [ ] ${SUMMARY_ITEM}`));
    expect(flags).toHaveLength(1);
    expect(flags[0].reasons.join("\n")).toMatch(/reviewer cannot see/i);
  });

  it("start check warns", () => {
    const { warnings } = checkImpossibleAcceptancePreflight(card(`- [ ] ${STATEMENT_ITEM}`), "infra", opts);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/reviewer cannot see/i);
  });

  it("both flag the last-commit wording", () => {
    const c = card(`- [ ] ${LAST_COMMIT_ITEM}`);
    expect(checkAcceptanceAuthoringPreflight(c).flags[0].reasons.join("\n")).toMatch(/lint fix or merge/i);
    expect(checkImpossibleAcceptancePreflight(c, "infra", opts).warnings[0]).toMatch(/lint fix or merge/i);
  });

  it("neither flags good wording", () => {
    const c = card("- [ ] A commit message on this branch says it");
    expect(checkAcceptanceAuthoringPreflight(c).flags).toEqual([]);
    expect(checkImpossibleAcceptancePreflight(c, "infra", opts).warnings).toEqual([]);
  });

  it("only warns: the results carry no blocking field", () => {
    const r = checkImpossibleAcceptancePreflight(card(`- [ ] ${SUMMARY_ITEM}`), "infra", opts);
    expect(Object.keys(r)).toEqual(["warnings"]);
    const n = checkAcceptanceAuthoringPreflight(card(`- [ ] ${SUMMARY_ITEM}`));
    expect(Object.keys(n)).toEqual(["flags"]);
  });

  it("ignores the words outside the Acceptance section", () => {
    const c = card("- [ ] Tests pass", `The ${SUMMARY_ITEM}.`);
    expect(checkAcceptanceAuthoringPreflight(c).flags).toEqual([]);
    expect(checkImpossibleAcceptancePreflight(c, "infra", opts).warnings).toEqual([]);
  });

  it("continuation line: nightly check warns, start check reads first lines only", () => {
    const c = card("- [ ] The result is recorded\n  in the run summary");
    expect(checkAcceptanceAuthoringPreflight(c).flags).toHaveLength(1);
    expect(checkImpossibleAcceptancePreflight(c, "infra", opts).warnings).toEqual([]);
  });

  it("an item with another fault shows both reasons", () => {
    const c = card("- [ ] Edit `.claude/agents/x.md` and say so in the run summary");
    const { flags } = checkAcceptanceAuthoringPreflight(c);
    expect(flags).toHaveLength(1);
    expect(flags[0].reasons.length).toBeGreaterThanOrEqual(2);
    const w = checkImpossibleAcceptancePreflight(c, "infra", opts).warnings;
    expect(w.length).toBeGreaterThanOrEqual(2);
  });
});

describe("planner step 4 note", () => {
  it("asks for the note in ## Context, not the run summary", () => {
    const prompt = buildPlannerPrompt({
      task: { id: "T-1", title: "t", body: "## Context\nx\n" },
      agentDef: { name: "planner", body: "# planner" }
    });
    const step4 = prompt.split("\n").find((l) => l.startsWith("4. "));
    expect(step4).toContain("## Context");
    expect(step4.toLowerCase()).not.toContain("run summary");
  });
});

describe("the nightly job still readies a card with the warning", () => {
  it("vetAndReady readies it and carries the reason in acceptanceFlags", async () => {
    const { vetAndReady } = await import("../../src/lib/vetAndReady.js");
    const task = {
      id: "T-0901",
      title: "A card",
      status: "backlog",
      priority: "P1",
      phase: 7,
      agent: "infra",
      depends_on: [],
      created: "2026-09-01",
      deliverable_type: "code",
      requires_approval: false,
      body: `## Acceptance\n\n- [ ] Update \`src/lib/doTheThing.js\`.\n- [ ] ${SUMMARY_ITEM}\n`
    };
    const result = await vetAndReady({ tasks: [task], gitLogGrep: async () => [] });
    expect(result.readied.map((r) => r.id)).toEqual(["T-0901"]);
    const reasons = result.readied[0].acceptanceFlags.flatMap((f) => f.reasons).join("\n");
    expect(reasons).toMatch(/reviewer cannot see/i);
  });
});
