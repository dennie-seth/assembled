import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile as callbackExec } from "node:child_process";
import { promisify } from "node:util";
import { mergedWorkCheck, classifyCommitForCard, extractNamedBranches } from "../../src/lib/vetAndReady.js";
import { makeGitCommitMessages, makeGitBranchState } from "../../ops/vetAndReady.js";

/**
 * T-0487: a card number MENTIONED in a develop commit is not that card's own work, and finished
 * work that waits on an unmerged branch must not be readied a second time.
 */

const FIXTURE = JSON.parse(
  fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "vetMergedWorkEvidence.commits.json"), "utf8")
);

const ACCEPTANCE_BODY = "## Acceptance\n\n- [ ] A new file `tools/board/src/lib/neverBeenCommittedAnywhere.js` exists.\n";

function task(id, extra = "") {
  return { id, title: id, body: `${ACCEPTANCE_BODY}${extra}` };
}
const none = async () => [];
const commit = (subject, body = "") => ({ subject, body });

describe("classifyCommitForCard", () => {
  it.each([
    ["T-0480: add the thing", "own"],
    ["feat(board): add the thing (T-0480)", "own"],
    ["Merge pull request #470 from dennie-seth/feature/T-0480", "own"]
  ])("subject %s is the card's own work", (subject, expected) => {
    expect(classifyCommitForCard(commit(subject), "T-0480")).toBe(expected);
  });

  it.each(["Closes T-0480.", "This implements T-0480 in full", "Completes T-0480", "closed T-0480"])(
    "body line %s counts",
    (line) => {
      expect(classifyCommitForCard(commit("docs: unrelated", `intro\n${line}\n`), "T-0480")).toBe("own");
    }
  );

  it("a plain mention in the body is not a match", () => {
    expect(classifyCommitForCard(commit("docs: plan", "Maps items to child cards T-0480..T-0490 and T-0480's SHA tracking"), "T-0480")).toBe(
      "mention"
    );
  });

  it("T-0480 does not match T-04801 (subject or body)", () => {
    expect(classifyCommitForCard(commit("T-04801: other"), "T-0480")).toBe("mention");
    expect(classifyCommitForCard(commit("x", "Closes T-04801"), "T-0480")).toBe("mention");
  });

  it("a subject naming several cards counts for each", () => {
    const c = commit("feat: shared fix (T-0480, T-0481)");
    expect(classifyCommitForCard(c, "T-0480")).toBe("own");
    expect(classifyCommitForCard(c, "T-0481")).toBe("own");
  });

  it("a revert naming the card is classified revert", () => {
    expect(classifyCommitForCard(commit('Revert "T-0480: add the thing"'), "T-0480")).toBe("revert");
  });
});

describe("mergedWorkCheck: mention is not a match", () => {
  it("a mention-only commit no longer skips; the card clears when its path has no history", async () => {
    const result = await mergedWorkCheck({
      task: task("T-0480"),
      gitLogGrep: none,
      gitCommitMessages: async () => [commit("docs: plan", "T-0480 is a child card")]
    });
    expect(result.ok).toBe(true);
  });

  it.each([
    ["T-0480: add it"],
    ["add it (T-0480)"],
    ["Merge pull request #470 from dennie-seth/feature/T-0480"]
  ])("landed subject form %s still skips", async (subject) => {
    const result = await mergedWorkCheck({ task: task("T-0480"), gitLogGrep: none, gitCommitMessages: async () => [commit(subject)] });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/already satisfied/);
  });

  it("a body line that closes the card still skips", async () => {
    const result = await mergedWorkCheck({
      task: task("T-0480"),
      gitLogGrep: none,
      gitCommitMessages: async () => [commit("fix: stuff", "Closes T-0480")]
    });
    expect(result.ok).toBe(false);
  });

  it("a revert naming the card skips as uncertain", async () => {
    const result = await mergedWorkCheck({
      task: task("T-0480"),
      gitLogGrep: none,
      gitCommitMessages: async () => [commit('Revert "T-0480: add it"')]
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/uncertain/);
    expect(result.reason).toMatch(/revert/i);
  });

  it("paths still decide: no acceptance path is still uncertain; a path with history still skips", async () => {
    const noPath = await mergedWorkCheck({ task: { id: "T-0480", body: "## Acceptance\n\n- [ ] it works\n" }, gitLogGrep: none, gitCommitMessages: none });
    expect(noPath.ok).toBe(false);
    expect(noPath.reason).toMatch(/uncertain/);
    const withHistory = await mergedWorkCheck({
      task: task("T-0480"),
      gitLogGrep: async (term) => (term.endsWith(".js") ? ["abc1234 something"] : []),
      gitCommitMessages: none
    });
    expect(withHistory.ok).toBe(false);
  });

  it("a git failure while reading commit messages skips as uncertain", async () => {
    const result = await mergedWorkCheck({
      task: task("T-0480"),
      gitLogGrep: none,
      gitCommitMessages: async () => {
        throw new Error("boom");
      }
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/git check failed/);
  });
});

describe("before and after on the five cards from 2026-12-27", () => {
  for (const id of ["T-0362", "T-0413", "T-0433", "T-0444", "T-0456"]) {
    it(`${id}: the old any-mention rule skipped it; the own-work rule does not`, async () => {
      const commits = FIXTURE[id];
      expect(commits.length).toBeGreaterThan(0);
      // Before: any commit message mentioning the id was a hit.
      const before = await mergedWorkCheck({ task: task(id), gitLogGrep: async (t) => (t === id ? commits.map((c) => c.subject) : []) });
      expect(before.ok).toBe(false);
      // After: classified by subject / closing body line.
      const after = await mergedWorkCheck({ task: task(id), gitLogGrep: none, gitCommitMessages: async () => commits });
      expect(after.ok).toBe(true);
    });
  }
});

describe("extractNamedBranches", () => {
  it("takes backticked branch names and the card's own feature branch", () => {
    const body = "See `feature/T-0470-thing` and `origin/art/walk` and `tools/board/src/x.js` and `feature/T-0470-thing`.";
    expect(extractNamedBranches(body, "T-0487")).toEqual(["feature/T-0470-thing", "art/walk", "feature/T-0487"]);
  });
});

describe("mergedWorkCheck: finished work waits for review", () => {
  const state = (map) => async (branch) => map[branch] ?? "absent";

  it("skips on a named branch that is unmerged", async () => {
    const result = await mergedWorkCheck({
      task: task("T-0480", "Work is on `feature/T-0470-done`."),
      gitLogGrep: none,
      gitCommitMessages: none,
      gitBranchState: state({ "feature/T-0470-done": "unmerged" })
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("finished work waits for review on");
    expect(result.reason).toContain("feature/T-0470-done");
  });

  it("skips on an unmerged feature/<card id> branch", async () => {
    const result = await mergedWorkCheck({
      task: task("T-0480"),
      gitLogGrep: none,
      gitCommitMessages: none,
      gitBranchState: state({ "feature/T-0480": "unmerged" })
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain("finished work waits for review on");
    expect(result.reason).toContain("feature/T-0480");
  });

  it("ignores a branch that is gone from origin and one that is already merged", async () => {
    const result = await mergedWorkCheck({
      task: task("T-0480", "`feature/T-0470-gone` and `feature/T-0471-merged`"),
      gitLogGrep: none,
      gitCommitMessages: none,
      gitBranchState: state({ "feature/T-0471-merged": "merged" })
    });
    expect(result.ok).toBe(true);
  });

  it("skips as uncertain when a branch cannot be checked", async () => {
    const result = await mergedWorkCheck({
      task: task("T-0480", "`feature/T-0470-x`"),
      gitLogGrep: none,
      gitCommitMessages: none,
      gitBranchState: async () => {
        throw new Error("network down");
      }
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/uncertain/);
    expect(result.reason).toContain("feature/T-0470-x");
  });
});

describe("git helpers against temporary repositories", () => {
  const run = promisify(callbackExec);
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.invalid",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.invalid"
  };
  const execFileFn = (cmd, args) => run(cmd, args, { env });

  async function makeRepos() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vet-evidence-"));
    const origin = path.join(root, "origin.git");
    const work = path.join(root, "work");
    const git = (cwd, ...args) => run("git", args, { cwd, env });
    await git(root, "init", "--bare", "-b", "develop", origin);
    await git(root, "clone", origin, work);
    await git(work, "checkout", "-b", "develop");
    await git(work, "commit", "--allow-empty", "-m", "init");
    await git(work, "commit", "--allow-empty", "-m", "docs: plan", "-m", "Mentions T-0480 only.\nCloses T-0481");
    await git(work, "commit", "--allow-empty", "-m", "T-0482: landed");
    await git(work, "push", "origin", "develop");
    // merged branch
    await git(work, "checkout", "-b", "feature/T-0490-merged");
    await git(work, "commit", "--allow-empty", "-m", "T-0490: x");
    await git(work, "checkout", "develop");
    await git(work, "merge", "--no-ff", "feature/T-0490-merged", "-m", "Merge pull request #1 from x/feature/T-0490-merged");
    await git(work, "push", "origin", "develop", "feature/T-0490-merged");
    // unmerged branch
    await git(work, "checkout", "-b", "feature/T-0491");
    await git(work, "commit", "--allow-empty", "-m", "T-0491: waiting");
    await git(work, "push", "origin", "feature/T-0491");
    await git(work, "checkout", "develop");
    return { work };
  }

  it("makeGitCommitMessages returns subject and body, whole-card-id matches only", async () => {
    const { work } = await makeRepos();
    const get = makeGitCommitMessages({ repoRoot: work, baseBranch: "develop", execFileFn });
    const msgs = await get("T-0480");
    expect(msgs.map((m) => m.subject)).toEqual(["docs: plan"]);
    expect(msgs[0].body).toContain("Closes T-0481");
    const own = await get("T-0482");
    expect(classifyCommitForCard(own[0], "T-0482")).toBe("own");
    expect(await get("T-048")).toEqual([]);
  });

  it("makeGitBranchState reports absent, merged and unmerged", async () => {
    const { work } = await makeRepos();
    const state = makeGitBranchState({ repoRoot: work, baseBranch: "develop", execFileFn });
    expect(await state("feature/T-0499-nowhere")).toBe("absent");
    expect(await state("feature/T-0490-merged")).toBe("merged");
    expect(await state("feature/T-0491")).toBe("unmerged");
  });

  it("makeGitBranchState throws when git fails, so the card is skipped as uncertain", async () => {
    const state = makeGitBranchState({
      repoRoot: "/nonexistent",
      baseBranch: "develop",
      execFileFn: async () => {
        throw new Error("git exploded");
      }
    });
    await expect(state("feature/T-0491")).rejects.toThrow(/git exploded/);
  });
});
