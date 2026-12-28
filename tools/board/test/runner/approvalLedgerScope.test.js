import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import * as gitOps from "../../src/runner/gitOps.js";
import {
  APPROVAL_LEDGER_RELATIVE_PATH,
  LEDGER_REFRESH_BRANCH
} from "../../src/runner/approvalLedgerRegen.js";
import { buildApprovalLedger } from "../../src/lib/approvalLedger.js";
import { rmTemp } from "../helpers/rmTemp.js";

/**
 * T-0504: an ordinary PR must not carry the approval ledger. Real throwaway git repositories
 * (a bare origin plus a working repo), a real `gitOps`, and `_handlePass` driven directly --
 * only the store, the runner and `gh` are fakes.
 */

const run = promisify(execFile);
const git = async (args, cwd) => (await run("git", args, { cwd })).stdout.trim();
const LEDGER = APPROVAL_LEDGER_RELATIVE_PATH;
const PROVENANCE = "ASSET_PROVENANCE.md";
// Keep the worktree after a PASS so the tests can read it; everything else is the real thing.
const baseGit = { ...gitOps, removeWorktree: async () => {} };

const card = (id, extra = {}) => ({
  id,
  title: `Card ${id}`,
  status: "in-progress",
  requires_approval: false,
  approved_by: null,
  approved_at: null,
  body: "## Context\nx\n",
  comments: [],
  ...extra
});

const ledgerText = (tasks) =>
  `${JSON.stringify(buildApprovalLedger(tasks, { now: () => new Date("2026-12-01T00:00:00Z") }), null, 2)}\n`;

function makeStore(tasks) {
  const map = new Map(tasks.map((t) => [t.id, { ...t }]));
  return {
    map,
    listImpl: null,
    async get(id) {
      return map.has(id) ? { ...map.get(id) } : null;
    },
    async update(id, updates) {
      const merged = { ...map.get(id), ...updates, id };
      map.set(id, merged);
      return { ...merged };
    },
    async list() {
      if (this.listImpl) return this.listImpl();
      return [...map.values()].map((t) => ({ ...t }));
    }
  };
}

let tmp;
let originDir;
let repoRoot;
let worktreesDir;

async function write(rel, content, cwd = repoRoot) {
  await fs.mkdir(path.dirname(path.join(cwd, rel)), { recursive: true });
  await fs.writeFile(path.join(cwd, rel), content, "utf8");
}
const read = (rel, cwd) => fs.readFile(path.join(cwd, rel), "utf8");
const originHas = async (ref) => git(["ls-remote", originDir, ref], repoRoot);

async function commitOnDevelop(rel, content, msg) {
  await write(rel, content);
  await git(["add", "-A"], repoRoot);
  await git(["commit", "-m", msg], repoRoot);
  await git(["push", "origin", "develop"], repoRoot);
}

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "board-ledger-scope-"));
  originDir = path.join(tmp, "origin.git");
  repoRoot = path.join(tmp, "repo");
  worktreesDir = path.join(tmp, "worktrees");
  await fs.mkdir(originDir);
  await git(["init", "--bare", "-b", "develop"], originDir);
  await fs.mkdir(repoRoot);
  await git(["init", "-b", "develop"], repoRoot);
  await git(["config", "user.email", "t@example.com"], repoRoot);
  await git(["config", "user.name", "T"], repoRoot);
  await write(LEDGER, ledgerText([card("T-0001")]));
  await write(PROVENANCE, "# provenance\n");
  await write("README.md", "hi\n");
  await git(["add", "-A"], repoRoot);
  await git(["commit", "-m", "init"], repoRoot);
  await git(["remote", "add", "origin", originDir], repoRoot);
  await git(["push", "-u", "origin", "develop"], repoRoot);
});

afterEach(async () => {
  await rmTemp(tmp);
});

function makeOrchestrator({ store, gitImpl = baseGit, pr = null, extra = {} }) {
  return new RunOrchestrator({
    sleepFn: async () => {},
    ...extra,
    store,
    hub: { broadcast: vi.fn() },
    runner: { start: vi.fn(), kill: vi.fn() },
    git: gitImpl,
    github: {
      checkAvailability: vi.fn(async () => ({ available: Boolean(pr) })),
      findExistingPr: vi.fn(async () => pr),
      createPr: vi.fn(async () => pr)
    },
    repoRoot,
    worktreesDir,
    runsDir: path.join(tmp, "runs"),
    appendVerdictEntryFn: async () => {},
    createRunLogFn: vi.fn()
  });
}

const runLog = (append = async () => {}) => ({ append, path: "x" });
const verdict = { verdict: "PASS", notes: "ok" };

/** Cuts feature/<id> from develop, optionally committing `files` on it; returns the worktree dir. */
async function startBranch(id, files = { [`work-${id}.txt`]: `${id}\n` }, branch = `feature/${id}`) {
  const worktreeDir = path.join(worktreesDir, id);
  await gitOps.addWorktree({ repoRoot, worktreeDir, branch, baseBranch: "develop" });
  if (Object.keys(files).length) {
    for (const [rel, content] of Object.entries(files)) await write(rel, content, worktreeDir);
    await git(["add", "-A"], worktreeDir);
    await git(["commit", "-m", `work ${id}`], worktreeDir);
  }
  return worktreeDir;
}

async function pass(orch, store, id, worktreeDir, branch = `feature/${id}`, log = runLog()) {
  const task = await store.get(id);
  await orch._handlePass(id, task, worktreeDir, branch, verdict, log);
  return store.get(id);
}

async function tryMerge(branchRef) {
  await git(["fetch", "origin"], repoRoot);
  try {
    await git(["merge", "--no-ff", "--no-edit", branchRef], repoRoot);
    return true;
  } catch {
    await git(["merge", "--abort"], repoRoot);
    return false;
  }
}

describe("T-0504: which kind of branch", () => {
  it("two ordinary branches from one base, a card added between their PASSes, merge in turn without a conflict", async () => {
    const store = makeStore([card("T-0001"), card("T-0100"), card("T-0101")]);
    const orch = makeOrchestrator({ store });
    const a = await startBranch("T-0100");
    const b = await startBranch("T-0101");

    await pass(orch, store, "T-0100", a);
    store.map.set("T-0200", card("T-0200")); // the board changed between the two PASSes
    await pass(orch, store, "T-0101", b);

    expect(await tryMerge("origin/feature/T-0100")).toBe(true);
    await git(["push", "origin", "develop"], repoRoot);
    expect(await tryMerge("origin/feature/T-0101")).toBe(true);
    expect(await read(LEDGER, repoRoot)).toBe(ledgerText([card("T-0001")]));
  });

  it("a branch already carrying a changed ledger conflicts with a newer develop ledger before the step, not after it", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const orch = makeOrchestrator({ store });
    const wt = await startBranch("T-0100", { [LEDGER]: ledgerText([card("T-0001"), card("T-0100")]) });
    await commitOnDevelop(LEDGER, ledgerText([card("T-0001"), card("T-0300")]), "develop ledger");

    // Before the step: the branch as it stands conflicts with develop.
    await git(["fetch", "origin"], wt);
    await expect(git(["merge", "--no-commit", "--no-ff", "origin/develop"], wt)).rejects.toThrow();
    await git(["merge", "--abort"], wt);

    await pass(orch, store, "T-0100", wt);
    await git(["push", "origin", "develop"], repoRoot).catch(() => {});

    // After it: develop merges in cleanly and its ledger is what the final tree holds.
    await git(["merge", "--no-edit", "origin/develop"], wt);
    expect(await read(LEDGER, wt)).toBe(ledgerText([card("T-0001"), card("T-0300")]));
    expect(await git(["status", "--porcelain"], wt)).toBe("");
  });

  it("a branch that added a provenance line and later reverted it is an ordinary branch", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const orch = makeOrchestrator({ store });
    const wt = await startBranch("T-0100", { [PROVENANCE]: "# provenance\nline\n" });
    await write(PROVENANCE, "# provenance\n", wt);
    await git(["commit", "-am", "revert provenance"], wt);
    await write(LEDGER, ledgerText([card("T-0001"), card("T-0099")]), wt);
    await git(["commit", "-am", "stale ledger"], wt);

    await pass(orch, store, "T-0100", wt);

    expect(await read(LEDGER, wt)).toBe(ledgerText([card("T-0001")]));
  });

  it("a provenance branch (uncommitted change counts) gets the same ledger as before this change", async () => {
    const tasks = [card("T-0001"), card("T-0100"), card("T-0200", { requires_approval: true })];
    const store = makeStore(tasks);
    const orch = makeOrchestrator({ store });
    const wt = await startBranch("T-0100");
    await write(PROVENANCE, "# provenance\nnew entry\n", wt); // uncommitted

    await pass(orch, store, "T-0100", wt);

    const onDisk = JSON.parse(await read(LEDGER, wt));
    expect(onDisk.cards).toEqual(buildApprovalLedger(tasks).cards);
    expect(await git(["status", "--porcelain"], wt)).toBe("");
  });

  it("ASSET_PROVENANCE.md changed on develop only: the branch is ordinary", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const orch = makeOrchestrator({ store });
    const wt = await startBranch("T-0100");
    await commitOnDevelop(PROVENANCE, "# provenance\nfrom develop\n", "prov on develop");
    await write(LEDGER, ledgerText([card("T-0001"), card("T-0100")]), wt);
    await git(["commit", "-am", "ledger"], wt);

    await pass(orch, store, "T-0100", wt);

    expect(await read(LEDGER, wt)).toBe(ledgerText([card("T-0001")]));
  });

  it("after merging develop the comparison uses the new merge base", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const orch = makeOrchestrator({ store });
    const wt = await startBranch("T-0100", { [PROVENANCE]: "# provenance\nbranch line\n" });
    await commitOnDevelop(PROVENANCE, "# provenance\nbranch line\n", "same line lands on develop");
    await commitOnDevelop(LEDGER, ledgerText([card("T-0001"), card("T-0300")]), "develop ledger");
    await git(["fetch", "origin"], wt);
    await git(["merge", "--no-edit", "origin/develop"], wt);

    await pass(orch, store, "T-0100", wt);

    expect(await read(LEDGER, wt)).toBe(ledgerText([card("T-0001"), card("T-0300")]));
  });

  it("an empty store still restores an ordinary branch", async () => {
    const store = makeStore([card("T-0100")]);
    store.listImpl = async () => [];
    const orch = makeOrchestrator({ store });
    const wt = await startBranch("T-0100", { [LEDGER]: ledgerText([card("T-0777")]) });

    const after = await pass(orch, store, "T-0100", wt);

    expect(after.status).toBe("review");
    expect(await read(LEDGER, wt)).toBe(ledgerText([card("T-0001")]));
  });

  it("a ledger absent at the merge base is not added by an ordinary branch", async () => {
    await git(["rm", "-q", LEDGER], repoRoot);
    await git(["commit", "-m", "no ledger"], repoRoot);
    await git(["push", "origin", "develop"], repoRoot);
    const store = makeStore([card("T-0100")]);
    const orch = makeOrchestrator({ store });
    const wt = await startBranch("T-0100", { [LEDGER]: ledgerText([card("T-0100")]) });

    await pass(orch, store, "T-0100", wt);

    await expect(fs.stat(path.join(wt, LEDGER))).rejects.toThrow();
  });

  it("makes no commit for a branch that never touched the ledger", async () => {
    const store = makeStore([card("T-0001"), card("T-0100"), card("T-0555")]);
    const orch = makeOrchestrator({ store });
    const wt = await startBranch("T-0100");
    const before = await git(["rev-list", "--count", "HEAD"], wt);

    await pass(orch, store, "T-0100", wt);

    expect(await git(["rev-list", "--count", "HEAD"], wt)).toBe(before);
  });

  it("never rewrites history: the earlier commits are still ancestors of the pushed head", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const orch = makeOrchestrator({ store });
    const wt = await startBranch("T-0100", { [LEDGER]: ledgerText([card("T-0099")]) });
    const earlier = await git(["rev-parse", "HEAD"], wt);

    await pass(orch, store, "T-0100", wt);

    await git(["merge-base", "--is-ancestor", earlier, "HEAD"], wt);
    expect((await originHas("refs/heads/feature/T-0100")).split(/\s/)[0]).toBe(await git(["rev-parse", "HEAD"], wt));
  });

  it("the exact branch board/ledger-refresh is never restored", async () => {
    expect(LEDGER_REFRESH_BRANCH).toBe("board/ledger-refresh");
    const store = makeStore([card("T-0100")]);
    const orch = makeOrchestrator({ store });
    const fresh = ledgerText([card("T-0001"), card("T-0888")]);
    const wt = await startBranch("T-0100", { [LEDGER]: fresh }, LEDGER_REFRESH_BRANCH);

    await pass(orch, store, "T-0100", wt, LEDGER_REFRESH_BRANCH);

    expect(await read(LEDGER, wt)).toBe(fresh);
  });
});

describe("T-0504: refusals and the recovery branch", () => {
  /** A card whose PR exists and whose branch is already on origin. */
  async function withPr(id) {
    const store = makeStore([card("T-0001"), card(id, { pr: "https://github.com/x/y/pull/9" })]);
    const wt = await startBranch(id);
    await git(["push", "-u", "origin", `feature/${id}`], wt);
    const onOrigin = (await originHas(`refs/heads/feature/${id}`)).split(/\s/)[0];
    await write("more.txt", "second round\n", wt);
    await git(["add", "-A"], wt);
    await git(["commit", "-m", "second round"], wt);
    return { store, wt, onOrigin, head: await git(["rev-parse", "HEAD"], wt) };
  }

  const cases = {
    "a failed refresh": (store) => {
      store.listImpl = async () => {
        throw new Error("db locked");
      };
      return { provenance: true, gitImpl: baseGit, reason: /db locked/ };
    },
    "an empty store": (store) => {
      store.listImpl = async () => [];
      return { provenance: true, gitImpl: baseGit, reason: /no cards|empty/i };
    },
    "a branch kind that cannot be worked out": () => ({
      provenance: false,
      gitImpl: { ...baseGit, mergeBaseWith: async () => { throw new Error("no merge base"); } },
      reason: /no merge base/
    })
  };

  for (const [name, setup] of Object.entries(cases)) {
    it(`${name} on a repeat round: PR branch on origin untouched, work on the recovery branch`, async () => {
      const { store, wt, onOrigin, head } = await withPr("T-0100");
      const { provenance, gitImpl, reason } = setup(store);
      if (provenance) await write(PROVENANCE, "# provenance\nentry\n", wt);
      const orch = makeOrchestrator({ store, gitImpl, pr: "https://github.com/x/y/pull/9" });

      const after = await pass(orch, store, "T-0100", wt);
      await orch._preserveBranch("T-0100", wt, "feature/T-0100"); // the run's finally block

      expect(after.status).toBe("blocked");
      const recovery = `recovery/T-0100-${head.slice(0, 7)}`;
      expect(after.body).toContain(recovery);
      expect(after.body).toMatch(reason);
      expect((await originHas("refs/heads/feature/T-0100")).split(/\s/)[0]).toBe(onOrigin);
      expect((await originHas(`refs/heads/${recovery}`)).split(/\s/)[0]).toBe(head);
      expect(await git(["rev-parse", "--verify", "refs/heads/feature/T-0100"], repoRoot)).toBe(head);
    });
  }

  it("without a PR a refusal blocks, opens no PR, and pushes nothing from the pass", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    store.listImpl = async () => [];
    const wt = await startBranch("T-0100");
    await write(PROVENANCE, "# provenance\nentry\n", wt);
    const orch = makeOrchestrator({ store });
    const createPr = orch.github.createPr;

    const after = await pass(orch, store, "T-0100", wt);

    expect(after.status).toBe("blocked");
    expect(createPr).not.toHaveBeenCalled();
    expect(await originHas("refs/heads/feature/T-0100")).toBe("");
    expect(await originHas("refs/heads/recovery/*")).toBe("");
  });

  it("a failed recovery push still blocks, leaves the PR branch alone, and says the work is only on this machine", async () => {
    const { store, wt, onOrigin } = await withPr("T-0100");
    store.listImpl = async () => [];
    await write(PROVENANCE, "# provenance\nentry\n", wt);
    const gitImpl = { ...baseGit, pushRef: async () => { throw new Error("origin down"); } };
    const orch = makeOrchestrator({ store, gitImpl, pr: "https://github.com/x/y/pull/9" });

    const after = await pass(orch, store, "T-0100", wt);
    await orch._preserveBranch("T-0100", wt, "feature/T-0100");

    expect(after.status).toBe("blocked");
    expect(after.body).toMatch(/only on this machine/);
    expect((await originHas("refs/heads/feature/T-0100")).split(/\s/)[0]).toBe(onOrigin);
  });

  it("a restore failure on an ordinary branch is a refusal naming the step", async () => {
    const { store, wt } = await withPr("T-0100");
    const gitImpl = { ...baseGit, restoreFileToRef: async () => { throw new Error("index locked"); } };
    const orch = makeOrchestrator({ store, gitImpl, pr: "https://github.com/x/y/pull/9" });

    const after = await pass(orch, store, "T-0100", wt);

    expect(after.status).toBe("blocked");
    expect(after.body).toMatch(/restor/i);
    expect(after.body).toMatch(/index locked/);
  });
});

describe("T-0504: recorded commit", () => {
  it("equals the head of the branch on origin after develop was merged in", async () => {
    const pr = "https://github.com/x/y/pull/9";
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const orch = makeOrchestrator({ store, pr });
    const wt = await startBranch("T-0100");
    await commitOnDevelop("other.txt", "other\n", "develop moved");

    const after = await pass(orch, store, "T-0100", wt);

    const remoteHead = (await originHas("refs/heads/feature/T-0100")).split(/\s/)[0];
    expect(after.commit).toBe(remoteHead);
  });
});

describe("T-0504 round 2: the hold survives a store that is down", () => {
  for (const withPrInCopy of [true, false]) {
    it(`store.list and every store.get fail, ${withPrInCopy ? "with" : "without"} a PR in the copy at hand: PR branch not moved, recovery branch exists`, async () => {
      const id = "T-0100";
      const store = makeStore([card("T-0001"), card(id, { pr: "https://github.com/x/y/pull/9" })]);
      const wt = await startBranch(id);
      await git(["push", "-u", "origin", `feature/${id}`], wt);
      const onOrigin = (await originHas(`refs/heads/feature/${id}`)).split(/\s/)[0];
      await write("more.txt", "second round\n", wt);
      await git(["add", "-A"], wt);
      await git(["commit", "-m", "second round"], wt);
      const head = await git(["rev-parse", "HEAD"], wt);
      await write(PROVENANCE, "# provenance\nentry\n", wt);
      const task = card(id, withPrInCopy ? { pr: "https://github.com/x/y/pull/9" } : {});
      store.list = async () => { throw new Error("db down"); };
      store.get = async () => { throw new Error("db down"); };
      store.update = async () => { throw new Error("db down"); };
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const orch = makeOrchestrator({ store, pr: "https://github.com/x/y/pull/9" });

      await orch._handlePass(id, task, wt, `feature/${id}`, verdict, runLog());
      await orch._preserveBranch(id, wt, `feature/${id}`);

      expect((await originHas(`refs/heads/feature/${id}`)).split(/\s/)[0]).toBe(onOrigin);
      expect((await originHas(`refs/heads/recovery/${id}-${head.slice(0, 7)}`)).split(/\s/)[0]).toBe(head);
      expect(errors).toHaveBeenCalled();
      vi.restoreAllMocks();
    });
  }

  it("a card that is read and has no PR drops the hold, so preserving pushes the branch as today", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    store.listImpl = async () => [];
    const wt = await startBranch("T-0100");
    await write(PROVENANCE, "# provenance\nentry\n", wt);
    const orch = makeOrchestrator({ store });

    await pass(orch, store, "T-0100", wt);
    await orch._preserveBranch("T-0100", wt, "feature/T-0100");

    expect(await originHas("refs/heads/feature/T-0100")).not.toBe("");
    expect(await originHas("refs/heads/recovery/*")).toBe("");
  });
});

describe("T-0504 round 2: the fetch is retried", () => {
  const pr = "https://github.com/x/y/pull/9";
  it("a fetch that works the second time does not cost the PASS", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const wt = await startBranch("T-0100");
    let calls = 0;
    const sleep = vi.fn(async () => {});
    const gitImpl = { ...baseGit, fetch: async (a) => { if (++calls === 1) throw new Error("net"); return baseGit.fetch(a); } };
    const orch = makeOrchestrator({ store, gitImpl, pr, extra: { sleepFn: sleep } });

    const after = await pass(orch, store, "T-0100", wt);

    expect(after.status).toBe("review");
    expect(sleep).toHaveBeenCalledTimes(1);
  });

  it("a fetch that never works is tried three times, then refuses", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const wt = await startBranch("T-0100");
    let calls = 0;
    const gitImpl = { ...baseGit, fetch: async () => { calls += 1; throw new Error("net down"); } };
    const orch = makeOrchestrator({ store, gitImpl, pr });

    const after = await pass(orch, store, "T-0100", wt);

    expect(calls).toBe(3);
    expect(after.status).toBe("blocked");
    expect(after.body).toMatch(/net down/);
  });
});

describe("T-0504 round 2: fileDiffersFromRef compares git content ids", () => {
  it("a checkout with other line endings is not a change", async () => {
    await write(".gitattributes", "*.md text eol=lf\n");
    await git(["add", "-A"], repoRoot);
    await git(["commit", "-m", "eol rules"], repoRoot);
    await write(PROVENANCE, "# provenance\r\n");
    expect(await gitOps.fileDiffersFromRef({ worktreeDir: repoRoot, ref: "HEAD", filePath: PROVENANCE })).toBe(false);
  });
  it("an untracked file is a change, and a file missing on both sides is not", async () => {
    await write("new.md", "x\n");
    expect(await gitOps.fileDiffersFromRef({ worktreeDir: repoRoot, ref: "HEAD", filePath: "new.md" })).toBe(true);
    expect(await gitOps.fileDiffersFromRef({ worktreeDir: repoRoot, ref: "HEAD", filePath: "nope.md" })).toBe(false);
  });
  it("a real git error rejects", async () => {
    await expect(gitOps.fileDiffersFromRef({ worktreeDir: repoRoot, ref: "no-such-ref", filePath: PROVENANCE })).rejects.toThrow();
  });
});

describe("T-0504 round 2: the recorded commit is corrected or the card blocks", () => {
  const pr = "https://github.com/x/y/pull/9";
  const originHead = async (id) => (await originHas(`refs/heads/feature/${id}`)).split(/\s/)[0];

  /** getHeadCommit fails for `failures` calls starting with the second one. */
  const flakyHead = (failures) => {
    let n = 0;
    return { ...baseGit, getHeadCommit: async (a) => { n += 1; if (n > 1 && n <= 1 + failures) throw new Error("rev-parse failed"); return baseGit.getHeadCommit(a); } };
  };

  it("a second try that works records the head on origin", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const wt = await startBranch("T-0100");
    await commitOnDevelop("other.txt", "other\n", "develop moved");
    const orch = makeOrchestrator({ store, gitImpl: flakyHead(1), pr });
    const after = await pass(orch, store, "T-0100", wt);
    expect(after.status).toBe("review");
    expect(after.commit).toBe(await originHead("T-0100"));
  });

  it("a card update that fails once is tried again", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const wt = await startBranch("T-0100");
    await commitOnDevelop("other.txt", "other\n", "develop moved");
    const realUpdate = store.update.bind(store);
    let failed = false;
    store.update = async (id, u) => {
      const only = Object.keys(u).length === 1 && "commit" in u;
      if (only && !failed) { failed = true; throw new Error("write failed"); }
      return realUpdate(id, u);
    };
    const orch = makeOrchestrator({ store, pr });
    const after = await pass(orch, store, "T-0100", wt);
    expect(failed).toBe(true);
    expect(after.commit).toBe(await originHead("T-0100"));
  });

  it("a head that can never be read blocks the card, naming the old commit and that origin moved on", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const wt = await startBranch("T-0100");
    await commitOnDevelop("other.txt", "other\n", "develop moved");
    const orch = makeOrchestrator({ store, gitImpl: flakyHead(99), pr });
    const after = await pass(orch, store, "T-0100", wt);
    expect(after.status).toBe("blocked");
    expect(after.body).toContain(after.commit);
    expect(after.body).toMatch(/origin has moved on/);
    expect(after.commit).not.toBe(await originHead("T-0100"));
  });

  it("is corrected when the merge was pushed and only the log entry failed", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const wt = await startBranch("T-0100");
    await commitOnDevelop("other.txt", "other\n", "develop moved");
    const log = runLog(async (e) => { if (/Merged origin/.test(e.message ?? "")) throw new Error("log disk full"); });
    const orch = makeOrchestrator({ store, pr });
    const after = await pass(orch, store, "T-0100", wt, "feature/T-0100", log);
    expect(after.commit).toBe(await originHead("T-0100"));
  });

  it("keeps the pushed head when the push after a clean merge fails", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const wt = await startBranch("T-0100");
    await commitOnDevelop("other.txt", "other\n", "develop moved");
    let pushes = 0;
    const gitImpl = { ...baseGit, push: async (a) => { if (++pushes > 1) throw new Error("origin down"); return baseGit.push(a); } };
    const orch = makeOrchestrator({ store, gitImpl, pr });
    const after = await pass(orch, store, "T-0100", wt);
    expect(pushes).toBeGreaterThan(1);
    expect(after.status).toBe("blocked");
    expect(after.commit).toBe(await originHead("T-0100"));
  });

  it("is corrected after a conflict that the stand-in agent resolves and commits", async () => {
    const store = makeStore([card("T-0001"), card("T-0100")]);
    const wt = await startBranch("T-0100", { "shared.txt": "branch\n" });
    await commitOnDevelop("shared.txt", "develop\n", "develop conflicting");
    const orch = makeOrchestrator({
      store,
      pr,
      extra: {
        loadAgentDefFn: () => ({ model: "x" }),
        resolveAllowedToolsFn: () => [],
        buildMergeConflictPromptFn: () => "resolve"
      }
    });
    orch._runPhase = async ({ worktreeDir }) => {
      await write("shared.txt", "resolved\n", worktreeDir);
      await git(["add", "-A"], worktreeDir);
      await git(["commit", "--no-edit", "-m", "resolve"], worktreeDir);
      return { exitCode: 0, events: [] };
    };
    const after = await pass(orch, store, "T-0100", wt);
    expect(after.status).toBe("review");
    expect(after.commit).toBe(await originHead("T-0100"));
  });
});
