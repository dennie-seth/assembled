/**
 * T-0488: the board pushes plainly and never forces, and stops when a branch was rewritten.
 * Invariant PUSH-1..PUSH-7 in docs/board-invariants.md §13.
 *
 * Real temporary repositories with a bare origin -- no mocking of git itself.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmTemp } from "../helpers/rmTemp.js";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import * as gitOps from "../../src/runner/gitOps.js";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import { buildPrompt } from "../../src/runner/promptBuilder.js";

const { addWorktree, commitAll, push } = gitOps;
const execFileAsync = promisify(execFile);
const git = (args, cwd) => execFileAsync("git", args, { cwd });
const sha = async (ref, cwd) => (await git(["rev-parse", ref], cwd)).stdout.trim();

const BRANCH = "feature/T-0488";
const FORCE_FLAG = /(^|\s)(--force\b|--force-with-lease|-f$|\+refs|\+[\w/.-]+:)/;

let tmpDir;
let originDir;
let repoRoot;
let worktreeDir;
let pushLog;
let savedPath;

async function commitFile(dir, name, content, message) {
  await fs.writeFile(path.join(dir, name), content, "utf8");
  await commitAll({ worktreeDir: dir, message });
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "board-plainpush-"));
  originDir = path.join(tmpDir, "origin.git");
  repoRoot = path.join(tmpDir, "repo");
  await fs.mkdir(originDir, { recursive: true });
  await git(["init", "--bare", "-b", "main"], originDir);
  await fs.mkdir(repoRoot, { recursive: true });
  await git(["init", "-b", "main"], repoRoot);
  await git(["config", "user.email", "test@example.com"], repoRoot);
  await git(["config", "user.name", "Test"], repoRoot);
  await fs.writeFile(path.join(repoRoot, "README.md"), "hello\n", "utf8");
  await git(["add", "README.md"], repoRoot);
  await git(["commit", "-m", "initial"], repoRoot);
  await git(["remote", "add", "origin", originDir], repoRoot);
  await git(["push", "-u", "origin", "main"], repoRoot);
  await git(["checkout", "-b", "develop"], repoRoot);
  await git(["push", "-u", "origin", "develop"], repoRoot);

  worktreeDir = path.join(tmpDir, "worktrees", "T-0488");
  await addWorktree({ repoRoot, worktreeDir, branch: BRANCH, baseBranch: "develop" });

  // A `git` shim in front of PATH that records every push's argv, so "no force anywhere" is
  // observed on the real command line rather than inferred from the source.
  const binDir = path.join(tmpDir, "shim");
  await fs.mkdir(binDir);
  pushLog = path.join(tmpDir, "push-args.log");
  const realGit = (await execFileAsync("which", ["git"])).stdout.trim();
  await fs.writeFile(
    path.join(binDir, "git"),
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = push ]; then echo "$*" >> "${pushLog}"; break; fi; done\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 }
  );
  savedPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
});

afterEach(async () => {
  process.env.PATH = savedPath;
  await rmTemp(tmpDir);
});

async function pushedArgLines() {
  try {
    return (await fs.readFile(pushLog, "utf8")).split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

async function expectNoForcedPush() {
  for (const line of await pushedArgLines()) expect(line).not.toMatch(FORCE_FLAG);
}

async function amendPublishedCommit() {
  await commitFile(worktreeDir, "a.txt", "v1\n", "feat: v1");
  await push({ worktreeDir, branch: BRANCH });
  const remoteBefore = await sha(`refs/heads/${BRANCH}`, originDir);
  await fs.writeFile(path.join(worktreeDir, "a.txt"), "v2\n", "utf8");
  await git(["add", "-A"], worktreeDir);
  await git(["commit", "--amend", "-m", "feat: v2"], worktreeDir);
  return { remoteBefore, localSha: await sha("HEAD", worktreeDir) };
}

describe("no force push is left (PUSH-1)", () => {
  it("push() has no force option: passing force: true neither forces nor changes the outcome", async () => {
    const { remoteBefore } = await amendPublishedCommit();
    await expect(push({ worktreeDir, branch: BRANCH, force: true })).rejects.toThrow();
    expect(await sha(`refs/heads/${BRANCH}`, originDir)).toBe(remoteBefore);
    await expectNoForcedPush();
  });

  it("the source of push() and of every push call in the runner contains no force flag or + refspec", async () => {
    const gitOpsSrc = await fs.readFile(new URL("../../src/runner/gitOps.js", import.meta.url), "utf8");
    const pushFn = gitOpsSrc.slice(gitOpsSrc.indexOf("export async function push("), gitOpsSrc.indexOf("export async function getHeadCommit"));
    expect(pushFn).not.toMatch(/--force|force-with-lease|"-f"|"\+|\bforce\b\s*[=:,)]/);

    const runnerDir = new URL("../../src/runner/", import.meta.url);
    for (const file of await fs.readdir(runnerDir)) {
      if (!file.endsWith(".js")) continue;
      const src = await fs.readFile(new URL(file, runnerDir), "utf8");
      for (const call of src.matchAll(/git\.push\(([^)]*)\)/g)) {
        expect(call[1], `${file}: ${call[0]}`).not.toMatch(/force/);
      }
      expect(src, file).not.toMatch(/force-with-lease/);
    }
    const orch = await fs.readFile(new URL("runOrchestrator.js", runnerDir), "utf8");
    expect(orch).not.toMatch(/force\s*:\s*true/);
  });
});

describe("a continued branch that only gained commits (PUSH-2)", () => {
  it("is pushed plainly; the old remote head is an ancestor of the new one", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    await push({ worktreeDir, branch: BRANCH });
    const oldRemote = await sha(`refs/heads/${BRANCH}`, originDir);

    await commitFile(worktreeDir, "b.txt", "2\n", "feat: two");
    await push({ worktreeDir, branch: BRANCH });

    const newRemote = await sha(`refs/heads/${BRANCH}`, originDir);
    expect(newRemote).toBe(await sha("HEAD", worktreeDir));
    expect(newRemote).not.toBe(oldRemote);
    await git(["merge-base", "--is-ancestor", oldRemote, newRemote], originDir);
    await expectNoForcedPush();
  });
});

describe("a rewritten branch stops with a clear reason (PUSH-3)", () => {
  it("pushes nothing and throws a PushRefusedError naming branch, both SHAs, the rewrite, and that the board does not force", async () => {
    const { remoteBefore, localSha } = await amendPublishedCommit();

    const err = await push({ worktreeDir, branch: BRANCH }).then(
      () => null,
      (e) => e
    );
    expect(err).toBeInstanceOf(gitOps.PushRefusedError);
    expect(err.kind).toBe("rewritten");
    expect(err.message).toContain(BRANCH);
    expect(err.message).toContain(remoteBefore);
    expect(err.message).toContain(localSha);
    expect(err.message).toMatch(/published history was rewritten/i);
    expect(err.message).toMatch(/board does not force/i);

    expect(await sha(`refs/heads/${BRANCH}`, originDir)).toBe(remoteBefore);
    await expectNoForcedPush();
  });

  it("leaves the local branch and its worktree as they were, and says where they are (PUSH-5)", async () => {
    const { localSha } = await amendPublishedCommit();
    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);

    expect(err.message).toContain(worktreeDir);
    expect(await sha(`refs/heads/${BRANCH}`, repoRoot)).toBe(localSha);
    expect(await sha("HEAD", worktreeDir)).toBe(localSha);
    await fs.stat(path.join(worktreeDir, "a.txt"));
  });
});

describe("a branch that moved on origin stops the same way (PUSH-4)", () => {
  it("overwrites nothing and says origin has commits the run does not have", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    await push({ worktreeDir, branch: BRANCH });

    const other = path.join(tmpDir, "other");
    await git(["clone", "-b", BRANCH, originDir, other], tmpDir);
    await git(["config", "user.email", "o@example.com"], other);
    await git(["config", "user.name", "Other"], other);
    await fs.writeFile(path.join(other, "theirs.txt"), "x\n", "utf8");
    await git(["add", "-A"], other);
    await git(["commit", "-m", "someone else"], other);
    await git(["push", "origin", BRANCH], other);
    const theirs = await sha(`refs/heads/${BRANCH}`, originDir);

    await commitFile(worktreeDir, "b.txt", "2\n", "feat: two");
    const localSha = await sha("HEAD", worktreeDir);
    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);

    expect(err).toBeInstanceOf(gitOps.PushRefusedError);
    expect(err.kind).toBe("moved");
    expect(err.message).toMatch(/origin has commits the run does not have/i);
    expect(err.message).toContain(BRANCH);
    expect(err.message).toContain(theirs);
    expect(err.message).toContain(localSha);
    expect(err.message).toContain(worktreeDir);
    expect(await sha(`refs/heads/${BRANCH}`, originDir)).toBe(theirs);
    expect(await sha("HEAD", worktreeDir)).toBe(localSha);
    await expectNoForcedPush();
  });
});

describe("edge cases (PUSH-6)", () => {
  it("origin unreachable is a network failure, not rewritten history", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    await git(["remote", "set-url", "origin", path.join(tmpDir, "does-not-exist.git")], repoRoot);

    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);
    expect(err).toBeInstanceOf(gitOps.PushRefusedError);
    expect(err.kind).toBe("network");
    expect(err.message).toMatch(/network failure/i);
    expect(err.message).not.toMatch(/rewritten/i);
  });

  it("a remote branch deleted after an earlier merge is created again", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    await push({ worktreeDir, branch: BRANCH });
    await git(["branch", "-D", BRANCH], originDir);

    await commitFile(worktreeDir, "b.txt", "2\n", "feat: two");
    await push({ worktreeDir, branch: BRANCH });
    expect(await sha(`refs/heads/${BRANCH}`, originDir)).toBe(await sha("HEAD", worktreeDir));
  });

  it("a remote head already equal to the local head succeeds and does nothing", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    await push({ worktreeDir, branch: BRANCH });
    const before = await sha(`refs/heads/${BRANCH}`, originDir);
    await expect(push({ worktreeDir, branch: BRANCH })).resolves.not.toThrow();
    expect(await sha(`refs/heads/${BRANCH}`, originDir)).toBe(before);
  });

  it("a merge of develop into the branch follows the same rule: plain when only added, refused when rewritten", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    await push({ worktreeDir, branch: BRANCH });
    const old = await sha(`refs/heads/${BRANCH}`, originDir);

    await commitFile(repoRoot, "dev.txt", "d\n", "develop moves");
    await git(["merge", "--no-ff", "-m", "merge develop", "develop"], worktreeDir);
    await push({ worktreeDir, branch: BRANCH });
    await git(["merge-base", "--is-ancestor", old, await sha(`refs/heads/${BRANCH}`, originDir)], originDir);

    await git(["commit", "--amend", "-m", "merge develop (reworded)"], worktreeDir);
    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);
    expect(err.kind).toBe("rewritten");
  });
});

// --- orchestrator wiring -------------------------------------------------------------------

function makeBareOrchestrator(notes) {
  const orch = Object.create(RunOrchestrator.prototype);
  orch.git = gitOps;
  orch._branchPushed = new Set();
  orch.baseBranch = "develop";
  orch.store = { get: async () => ({ id: "T-0488", body: "" }) };
  orch._updateAndBroadcast = async (_id, patch) => {
    notes.push(patch);
  };
  orch._regenerateApprovalLedger = async () => {};
  orch._promoteEvidence = async () => {};
  orch._openPullRequest = async () => {
    throw new Error("STOP-AFTER-PUSH");
  };
  return orch;
}

const TASK = { id: "T-0488", title: "plain push", agent: "infra" };

describe("RunOrchestrator._handlePass pushes plainly (PUSH-1, PUSH-3, PUSH-5, PUSH-7)", () => {
  it("a rewritten branch blocks the card with a note naming branch, SHAs and worktree; nothing pushed", async () => {
    const { remoteBefore, localSha } = await amendPublishedCommit();
    const patches = [];
    const orch = makeBareOrchestrator(patches);

    await orch._handlePass("T-0488", TASK, worktreeDir, BRANCH, { notes: "ok" }, { append: async () => {} }, true);

    const blocked = patches.find((p) => p.status === "blocked");
    expect(blocked).toBeTruthy();
    expect(blocked.body).toContain(BRANCH);
    expect(blocked.body).toContain(remoteBefore);
    expect(blocked.body).toContain(localSha);
    expect(blocked.body).toMatch(/published history was rewritten/i);
    expect(blocked.body).toMatch(/board does not force/i);
    expect(blocked.body).toContain(worktreeDir);
    expect(orch._branchPushed.has("T-0488")).toBe(false);
    expect(await sha(`refs/heads/${BRANCH}`, originDir)).toBe(remoteBefore);
    await expectNoForcedPush();
  });

  it("a new branch on the second attempt of the first run (reused: true, not yet on origin) still pushes", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    const patches = [];
    const orch = makeBareOrchestrator(patches);

    await expect(
      orch._handlePass("T-0488", TASK, worktreeDir, BRANCH, { notes: "ok" }, { append: async () => {} }, true)
    ).rejects.toThrow("STOP-AFTER-PUSH");

    expect(await sha(`refs/heads/${BRANCH}`, originDir)).toBe(await sha("HEAD", worktreeDir));
    expect(patches.find((p) => p.status === "blocked")).toBeUndefined();
    await expectNoForcedPush();
  });

  it("the preservation push after a non-PASS outcome never throws and never forces when history was rewritten", async () => {
    const { remoteBefore } = await amendPublishedCommit();
    const orch = makeBareOrchestrator([]);
    await expect(orch._preserveBranch("T-0488", worktreeDir, BRANCH)).resolves.toBeUndefined();
    expect(await sha(`refs/heads/${BRANCH}`, originDir)).toBe(remoteBefore);
    await expectNoForcedPush();
  });
});

describe("agents are told (PUSH-1)", () => {
  it("the continued-work prompt says to add commits and never amend, rebase or force-push a branch on origin", () => {
    const prompt = buildPrompt({
      task: { id: "T-0488", title: "t", priority: "P0", phase: 7, agent: "infra", body: "x" },
      agentDef: { name: "infra", body: "# infra" },
      rules: [],
      continuing: true
    });
    expect(prompt).toMatch(/add new commits/i);
    expect(prompt).toMatch(/never amend, rebase or force-push/i);
    expect(prompt).toMatch(/on origin/i);
  });
});

describe("the rule is written down in docs/board-invariants.md (section 13)", () => {
  const docPath = path.resolve(import.meta.dirname, "../../../../docs/board-invariants.md");

  it("has a '## 13.' heading after section 12 and before '## Summary', with rows PUSH-1..PUSH-7", async () => {
    const doc = await fs.readFile(docPath, "utf8");
    const heading = doc.search(/^## 13\./m);
    expect(heading, "missing '## 13.' heading").toBeGreaterThan(-1);
    expect(doc.search(/^## 12\./m)).toBeLessThan(heading);
    const summary = doc.search(/^## Summary/m);
    expect(summary).toBeGreaterThan(heading);
    const section = doc.slice(heading, summary);
    for (let n = 1; n <= 7; n++) {
      expect(section, `missing row PUSH-${n}`).toMatch(new RegExp(`^\\| PUSH-${n} \\|`, "m"));
    }
  });
});
