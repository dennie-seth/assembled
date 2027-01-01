import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import * as gitOps from "../../src/runner/gitOps.js";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import { buildReviewerPrompt } from "../../src/runner/reviewerPrompt.js";
import { rmTemp } from "../helpers/rmTemp.js";

/**
 * T-0508: develop is merged into the card's branch just before the reviewer starts, so a PASS
 * means the same as a green pull request. These tests use real git repositories (a bare origin,
 * the card's worktree, a second clone that moves develop) and stand-in agents: the runner's
 * `start` does what an implementer or reviewer would do to the worktree.
 */

const IMPLEMENTER_DEF = { name: "infra", model: "sonnet", body: "# infra\nBoard tooling." };
const REVIEWER_DEF = { name: "reviewer", model: "opus", body: "# reviewer\nRead-only VALIDATION gate." };
const TASK_ID = "T-0508";
const LEDGER = "tools/board/approval-ledger.json";

function sh(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function commitFile(cwd, rel, content, message = `edit ${rel}`) {
  await fs.mkdir(path.dirname(path.join(cwd, rel)), { recursive: true });
  await fs.writeFile(path.join(cwd, rel), content);
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", message);
}

function configure(dir) {
  sh(dir, "config", "user.email", "t@example.com");
  sh(dir, "config", "user.name", "T");
}

async function makeRepos() {
  const root = await fs.mkdtemp(path.join(tmpdir(), "board-merge-before-review-"));
  const origin = path.join(root, "origin.git");
  const worktreesDir = path.join(root, "worktrees");
  const worktreeDir = path.join(worktreesDir, TASK_ID);
  const pusher = path.join(root, "pusher");
  await fs.mkdir(worktreesDir, { recursive: true });
  sh(root, "init", "-q", "--bare", "-b", "develop", origin);
  sh(root, "clone", "-q", origin, pusher);
  configure(pusher);
  sh(pusher, "checkout", "-q", "-b", "develop");
  await commitFile(pusher, "README.md", "base\n");
  await commitFile(pusher, LEDGER, '{"cards":[]}\n');
  sh(pusher, "push", "-q", "origin", "develop");
  sh(root, "clone", "-q", origin, worktreeDir);
  configure(worktreeDir);
  sh(worktreeDir, "checkout", "-q", "-b", `feature/${TASK_ID}`);
  const developOnOrigin = async (rel, content) => {
    await commitFile(pusher, rel, content, `develop: ${rel}`);
    sh(pusher, "push", "-q", "origin", "develop");
    return sh(pusher, "rev-parse", "HEAD");
  };
  return { root, origin, worktreesDir, worktreeDir, pusher, developOnOrigin };
}

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.pid = 4242;
  child.kill = vi.fn(() => queueMicrotask(() => child.emit("exit", null, "SIGTERM")));
  return child;
}

const ndjson = (event) => Buffer.from(`${JSON.stringify(event)}\n`);
const assistant = (text) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const verdictText = (verdict, notes) => `\`\`\`verdict\n${JSON.stringify({ verdict, notes })}\n\`\`\``;

/**
 * A runner whose phases are scripted: `phases` is called with `{ n, phase, prompt, worktreeDir }`
 * (n counts from 1) and returns `{ verdict?, exitCode? }` after doing whatever it wants to the
 * worktree. Phases whose prompt starts with the reviewer heading are reviewer phases.
 */
function makeRunner(phases) {
  const calls = [];
  const start = vi.fn(async ({ prompt, worktreeDir }) => {
    const n = calls.length + 1;
    const phase = prompt.startsWith("# Agent Runner Validation") ? "reviewer" : prompt.includes("resolve merge conflicts") ? "merge-conflict" : "implementer";
    const call = { n, phase, prompt, worktreeDir };
    calls.push(call);
    const outcome = (await phases(call)) ?? {};
    const child = fakeChild();
    setTimeout(() => {
      if (outcome.verdict) {
        child.stdout.emit("data", ndjson(assistant(`done ${verdictText(outcome.verdict, outcome.notes ?? "ok")}`)));
      } else {
        child.stdout.emit("data", ndjson(assistant("done")));
      }
      child.emit("exit", outcome.exitCode ?? 0, null);
    }, 60);
    return { runId: "run", child };
  });
  return { start, kill: vi.fn((run) => run.child.kill()), calls };
}

function makeStore(task) {
  let current = { ...task };
  return {
    async get() {
      return { ...current };
    },
    async update(_id, updates) {
      current = { ...current, ...updates };
      return { ...current };
    },
    async list() {
      return [{ ...current }];
    }
  };
}

function baseTask(overrides = {}) {
  return {
    id: TASK_ID,
    title: "merge before review",
    status: "ready",
    priority: "P2",
    phase: 7,
    agent: "infra",
    depends_on: [],
    created: "2026-12-28",
    comments: [],
    requires_approval: false,
    approved_by: null,
    approved_at: null,
    body: "## Context\nx\n\n## Acceptance\n- [ ] it works\n",
    ...overrides
  };
}

function makeGit(overrides = {}) {
  return {
    ...gitOps,
    addWorktree: vi.fn(async () => {}),
    removeWorktree: vi.fn(async () => {}),
    push: vi.fn(async () => {}),
    copyBoardNodeModules: vi.fn(async () => {}),
    commitTaskFile: vi.fn(async () => true),
    autoCommitCardsOnCreateFromEnv: vi.fn(() => false),
    ...overrides
  };
}

function makeOrchestrator({ store, git, runner, worktreesDir, logEvents = [], extra = {} }) {
  const verdictArchive = [];
  return new RunOrchestrator({
    store,
    hub: { broadcast: vi.fn() },
    runner,
    git,
    github: {
      checkAvailability: vi.fn(async () => ({ available: true })),
      findExistingPr: vi.fn(async () => null),
      createPr: vi.fn(async () => "https://github.com/example/repo/pull/1")
    },
    repoRoot: "/repo",
    worktreesDir,
    runsDir: "/repo/tasks/.runs",
    agentsDir: "/repo/.claude/agents",
    rulesDir: "/repo/.claude/rules",
    autoOpenPr: true,
    loadAgentDefFn: (name) => (name === "reviewer" ? REVIEWER_DEF : IMPLEMENTER_DEF),
    loadRulesFn: () => [{ name: "conduct", paths: ["**"], body: "TDD." }],
    resolveAllowedToolsFn: () => ["Read", "Write"],
    createRunLogFn: vi.fn(async () => ({
      runId: "run-1",
      path: "/tmp/run-1.ndjson",
      async append(event) {
        logEvents.push(event);
      },
      close: vi.fn(async () => {})
    })),
    crossCheckVerdictFn: ({ verdict }) => verdict,
    readVerdictEntriesFn: async () => verdictArchive,
    appendVerdictEntryFn: async (_dir, _id, entry) => {
      verdictArchive.push(entry);
    },
    sleepFn: async () => {},
    writeRunStateFn: async () => {},
    clearRunStateFn: async () => {},
    recordAttemptUsageFn: async () => {},
    ...extra
  });
}

const implementerCommit = (rel = "feature.txt", content = "feature\n") => (call) => commitFile(call.worktreeDir, rel, content, "implement");

describe("T-0508: develop is merged in before the reviewer starts", () => {
  let repos;
  let logEvents;
  beforeEach(async () => {
    repos = await makeRepos();
    logEvents = [];
  });
  afterEach(async () => {
    await rmTemp(repos.root);
  });

  const run = (phases, { git = makeGit(), store = makeStore(baseTask()), extra } = {}) => {
    const runner = makeRunner(phases);
    const orchestrator = makeOrchestrator({ store, git, runner, worktreesDir: repos.worktreesDir, logEvents, extra });
    return { runner, orchestrator, store, git };
  };
  const finalizeLog = () => logEvents.filter((e) => e.type === "finalize" || e.type === "capture").map((e) => e.message);

  it("starts the reviewer on a head that contains the newest develop, pushing nothing before it", async () => {
    const developHead = await repos.developOnOrigin("develop-only.txt", "from develop\n");
    const seen = {};
    const git = makeGit();
    const { runner, orchestrator } = run(
      async (call) => {
        if (call.phase === "implementer") return implementerCommit()(call);
        seen.contains = sh(call.worktreeDir, "merge-base", "--is-ancestor", developHead, "HEAD") === "";
        seen.pushesSoFar = git.push.mock.calls.length;
        seen.localDevelop = sh(call.worktreeDir, "rev-parse", "develop");
        return { verdict: "PASS" };
      },
      { git }
    );
    await orchestrator.runCard(TASK_ID);
    expect(runner.calls.map((c) => c.phase).slice(0, 2)).toEqual(["implementer", "reviewer"]);
    expect(seen.contains).toBe(true);
    expect(seen.pushesSoFar).toBe(0);
    // The local develop is never moved: the board runs from that checkout.
    expect(seen.localDevelop).not.toBe(developHead);
    expect(sh(repos.worktreeDir, "rev-parse", "develop")).not.toBe(developHead);
  });

  it("turns a red combination into a normal FAIL and fixes it in the same run", async () => {
    await repos.developOnOrigin("BREAK", "develop breaks the branch\n");
    const { runner, orchestrator, git } = run(async (call) => {
      if (call.phase === "implementer") {
        if (call.n === 1) return implementerCommit()(call);
        // Second attempt: the implementer got the reason and fixes the combination.
        expect(call.prompt).toContain("BREAK present");
        return implementerCommit("FIXED", "fixed\n")(call);
      }
      const broken = await fs.access(path.join(call.worktreeDir, "BREAK")).then(() => true, () => false);
      const fixed = await fs.access(path.join(call.worktreeDir, "FIXED")).then(() => true, () => false);
      return broken && !fixed ? { verdict: "FAIL", notes: "combination is red: BREAK present" } : { verdict: "PASS" };
    });
    await orchestrator.runCard(TASK_ID);
    expect(runner.calls.map((c) => c.phase)).toEqual(["implementer", "reviewer", "implementer", "reviewer"]);
    expect(git.push).toHaveBeenCalledTimes(1);
  });

  it("compares with origin/develop, not a local develop that is behind", async () => {
    await repos.developOnOrigin("tools/board/develop_only_marker.js", "export {};\n");
    let prompt;
    let changed;
    const git = makeGit();
    const { orchestrator } = run(
      async (call) => {
        if (call.phase === "implementer") return implementerCommit("docs/card-note.md", "note\n")(call);
        prompt = call.prompt;
        changed = await git.diffNames({ worktreeDir: call.worktreeDir, baseBranch: "develop" });
        return { verdict: "PASS" };
      },
      { git }
    );
    await orchestrator.runCard(TASK_ID);
    expect(changed).toEqual(["docs/card-note.md"]);
    expect(prompt).not.toContain("develop_only_marker");
    expect(prompt).toContain("origin/develop");
    expect(prompt).toContain(sh(repos.worktreeDir, "rev-parse", "origin/develop"));
    expect(prompt).toMatch(/changes (that came )?from develop are not the card's work/i);
  });

  it("diffNames falls back to the local base when there is no origin ref", async () => {
    await commitFile(repos.worktreeDir, "a.txt", "a\n");
    sh(repos.worktreeDir, "update-ref", "-d", "refs/remotes/origin/develop");
    expect(await gitOps.diffNames({ worktreeDir: repos.worktreeDir, baseBranch: "develop" })).toEqual(["a.txt"]);
    expect(await gitOps.resolveBaseRef({ worktreeDir: repos.worktreeDir, baseBranch: "develop" })).toBe("develop");
  });

  it("buildReviewerPrompt without a merged-develop note is unchanged", () => {
    const prompt = buildReviewerPrompt({ task: baseTask(), agentDef: REVIEWER_DEF });
    expect(prompt).not.toContain("not the card's work");
  });

  it("does not stop the review on a conflict: merge aborted, worktree as before, files logged", async () => {
    await commitFile(repos.pusher, "shared.txt", "develop side\n", "develop shared");
    sh(repos.pusher, "push", "-q", "origin", "develop");
    let implementerHead;
    const seen = {};
    const { runner, orchestrator } = run(async (call) => {
      if (call.phase === "implementer") {
        await commitFile(call.worktreeDir, "shared.txt", "branch side\n", "implement");
        implementerHead = sh(call.worktreeDir, "rev-parse", "HEAD");
        return;
      }
      if (call.phase === "reviewer") {
        seen.head = sh(call.worktreeDir, "rev-parse", "HEAD");
        seen.status = sh(call.worktreeDir, "status", "--porcelain");
        try {
          sh(call.worktreeDir, "rev-parse", "-q", "--verify", "MERGE_HEAD");
          seen.mergeInProgress = true;
        } catch {
          seen.mergeInProgress = false;
        }
        return { verdict: "FAIL", notes: "stop here" };
      }
      return { exitCode: 1 };
    });
    // The first reviewer FAILs so the test does not need the conflict-resolution phase.
    await orchestrator.runCard(TASK_ID).catch(() => {});
    expect(runner.calls[1].phase).toBe("reviewer");
    expect(seen.head).toBe(implementerHead);
    expect(seen.status).toBe("");
    expect(seen.mergeInProgress).toBe(false);
    expect(finalizeLog().join("\n")).toMatch(/shared\.txt/);
  });

  it("makes no merge commit and no comment when the branch is level with develop", async () => {
    let implementerHead;
    const seen = {};
    const { orchestrator, store } = run(async (call) => {
      if (call.phase === "implementer") {
        await commitFile(call.worktreeDir, "feature.txt", "f\n", "implement");
        implementerHead = sh(call.worktreeDir, "rev-parse", "HEAD");
        return;
      }
      seen.head = sh(call.worktreeDir, "rev-parse", "HEAD");
      return { verdict: "PASS" };
    });
    await orchestrator.runCard(TASK_ID);
    expect(seen.head).toBe(implementerHead);
    expect((await store.get(TASK_ID)).comments.filter((c) => /has not tested this combination/i.test(c.text))).toEqual([]);
  });

  it("still blocks a card with no changes when develop has moved", async () => {
    await repos.developOnOrigin("develop-only.txt", "x\n");
    const { runner, orchestrator, store } = run(async () => {});
    await orchestrator.runCard(TASK_ID);
    expect(runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
    const card = await store.get(TASK_ID);
    expect(card.status).toBe("blocked");
    expect(card.body).toMatch(/no commits on branch/);
  });

  it("skips the merge with a log line when the fetch fails, and reviews on", async () => {
    await repos.developOnOrigin("develop-only.txt", "x\n");
    const git = makeGit({ fetch: vi.fn(async () => { throw new Error("network down"); }) });
    const { runner, orchestrator } = run(
      async (call) => (call.phase === "implementer" ? implementerCommit()(call) : { verdict: "PASS" }),
      { git }
    );
    await orchestrator.runCard(TASK_ID);
    expect(runner.calls[1].phase).toBe("reviewer");
    expect(finalizeLog().join("\n")).toMatch(/merge before review skipped.*network down/i);
  });

  it("skips the merge with a log line when the worktree still has uncommitted changes", async () => {
    await repos.developOnOrigin("develop-only.txt", "x\n");
    const git = makeGit();
    const { runner, orchestrator } = run(
      async (call) => {
        if (call.phase === "implementer") {
          await implementerCommit()(call);
          await fs.writeFile(path.join(call.worktreeDir, "stray.txt"), "left over\n");
          return;
        }
        return { verdict: "PASS" };
      },
      { git, extra: { autoCaptureUncommitted: false } }
    );
    await orchestrator.runCard(TASK_ID);
    expect(runner.calls[1].phase).toBe("reviewer");
    expect(finalizeLog().join("\n")).toMatch(/merge before review skipped.*uncommitted/i);
  });

  it("does not leave a merge in progress and starts no reviewer when cancelled during the merge", async () => {
    await repos.developOnOrigin("develop-only.txt", "x\n");
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    let reached;
    const mergeReached = new Promise((resolve) => {
      reached = resolve;
    });
    const git = makeGit({
      mergeDevelop: vi.fn(async (args) => {
        reached();
        await gate;
        return gitOps.mergeDevelop(args);
      })
    });
    const { runner, orchestrator, store } = run(
      async (call) => (call.phase === "implementer" ? implementerCommit()(call) : { verdict: "PASS" }),
      { git }
    );
    const running = orchestrator.runCard(TASK_ID);
    await mergeReached;
    const cancelling = orchestrator.cancelRun(TASK_ID);
    release();
    await cancelling;
    await running;
    expect(runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
    expect(sh(repos.worktreeDir, "status", "--porcelain")).toBe("");
    expect(() => sh(repos.worktreeDir, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toThrow();
    expect((await store.get(TASK_ID)).status).toBe("blocked");
  });

  it("T-0521: a PASS after an early merge neither restores nor refreshes a ledger file", async () => {
    await repos.developOnOrigin(LEDGER, '{"cards":[{"id":"T-0001"}]}\n');
    const { orchestrator, git } = run(async (call) =>
      call.phase === "implementer" ? implementerCommit("ASSET_PROVENANCE.md", "# prov\n")(call) : { verdict: "PASS" }
    );
    await orchestrator.runCard(TASK_ID);
    const ledger = JSON.parse(await fs.readFile(path.join(repos.worktreeDir, LEDGER), "utf8"));
    expect(ledger.cards.map((c) => c.id)).toEqual(["T-0001"]);
    expect(git.push).toHaveBeenCalled();
  });
});

describe("T-0508: an untested combination is visible after the PASS", () => {
  let repos;
  let logEvents;
  beforeEach(async () => {
    repos = await makeRepos();
    logEvents = [];
  });
  afterEach(async () => {
    await rmTemp(repos.root);
  });

  async function passWhileDevelopMoves(rel, content) {
    const store = makeStore(baseTask());
    let testedHead;
    let developCommit;
    const git = makeGit();
    const runner = makeRunner(async (call) => {
      if (call.phase === "implementer") return implementerCommit()(call);
      testedHead = sh(call.worktreeDir, "rev-parse", "HEAD");
      developCommit = await repos.developOnOrigin(rel, content); // develop moves during the review
      return { verdict: "PASS" };
    });
    const orchestrator = makeOrchestrator({ store, git, runner, worktreesDir: repos.worktreesDir, logEvents });
    await orchestrator.runCard(TASK_ID);
    return { store, git, testedHead, developCommit };
  }

  it("posts one comment naming the tested head, the pushed head and the develop commit, and still reaches review", async () => {
    const { store, testedHead, developCommit } = await passWhileDevelopMoves("develop-only.txt", "late\n");
    const card = await store.get(TASK_ID);
    expect(card.status).toBe("review");
    const comments = card.comments.filter((c) => /has not tested this combination/i.test(c.text));
    expect(comments).toHaveLength(1);
    const pushedHead = sh(repos.worktreeDir, "rev-parse", "HEAD");
    expect(comments[0].text).toContain(testedHead);
    expect(comments[0].text).toContain(pushedHead);
    expect(comments[0].text).toContain(developCommit);
    expect(card.commit).toBe(pushedHead);
  });
});

describe("T-0508 fix round: cancel, abort check, base, comment texts, fetch limit, pinned commit", () => {
  let repos;
  let logEvents;
  beforeEach(async () => {
    repos = await makeRepos();
    logEvents = [];
  });
  afterEach(async () => {
    await rmTemp(repos.root);
  });

  /** An orchestrator whose run log calls `onAppend(event)` for every entry. */
  function build({ phases, git = makeGit(), onAppend, store = makeStore(baseTask()), extra = {} }) {
    const runner = makeRunner(phases);
    const holder = {};
    const createRunLogFn = vi.fn(async () => ({
      runId: "run-1",
      path: "/tmp/run-1.ndjson",
      async append(event) {
        logEvents.push(event);
        if (onAppend) await onAppend(event, holder);
      },
      close: vi.fn(async () => {})
    }));
    const orchestrator = makeOrchestrator({ store, git, runner, worktreesDir: repos.worktreesDir, logEvents, extra: { createRunLogFn, ...extra } });
    holder.orchestrator = orchestrator;
    return { runner, orchestrator, store, git, holder };
  }
  const implementAndPass = (rel = "feature.txt") => async (call) =>
    call.phase === "implementer" ? implementerCommit(rel)(call) : { verdict: "PASS" };
  const isMergeLog = (event) => event.type === "finalize" && /merge before review/i.test(event.message);
  const mergeInProgress = () => {
    try {
      sh(repos.worktreeDir, "rev-parse", "-q", "--verify", "MERGE_HEAD");
      return true;
    } catch {
      return false;
    }
  };

  describe("P1: a cancel is never missed", () => {
    it("starts no reviewer when cancelled while a clean merge is logged", async () => {
      await repos.developOnOrigin("develop-only.txt", "x\n");
      let cancelling;
      const { runner, orchestrator, store } = build({
        phases: implementAndPass(),
        onAppend: (event, h) => {
          if (isMergeLog(event) && !cancelling) cancelling = h.orchestrator.cancelRun(TASK_ID);
        }
      });
      await orchestrator.runCard(TASK_ID);
      await cancelling;
      expect(cancelling).toBeDefined();
      expect(runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
      expect((await store.get(TASK_ID)).status).toBe("blocked");
    });

    it("starts no reviewer when cancelled while a conflict is logged", async () => {
      await commitFile(repos.pusher, "shared.txt", "develop side\n", "develop shared");
      sh(repos.pusher, "push", "-q", "origin", "develop");
      let cancelling;
      const { runner, orchestrator } = build({
        phases: async (call) => (call.phase === "implementer" ? commitFile(call.worktreeDir, "shared.txt", "branch side\n", "implement") : { verdict: "PASS" }),
        onAppend: (event, h) => {
          if (isMergeLog(event) && !cancelling) cancelling = h.orchestrator.cancelRun(TASK_ID);
        }
      });
      await orchestrator.runCard(TASK_ID);
      await cancelling;
      expect(cancelling).toBeDefined();
      expect(runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
    });

    it("starts no reviewer when cancelled while a failed fetch is logged", async () => {
      let cancelling;
      const git = makeGit({ fetch: vi.fn(async () => { throw new Error("network down"); }) });
      const { runner, orchestrator } = build({
        phases: implementAndPass(),
        git,
        onAppend: (event, h) => {
          if (isMergeLog(event) && !cancelling) cancelling = h.orchestrator.cancelRun(TASK_ID);
        }
      });
      await orchestrator.runCard(TASK_ID);
      await cancelling;
      expect(cancelling).toBeDefined();
      expect(runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
    });

    it("starts no reviewer when cancelled during the check for uncommitted changes", async () => {
      let cancelling;
      const git = makeGit();
      const real = gitOps.hasUncommittedChanges;
      git.hasUncommittedChanges = vi.fn(async (args) => {
        const result = await real(args);
        if (holderRef.orchestrator.activeRuns.get(TASK_ID)?.phase === "merge-before-review" && !cancelling) {
          cancelling = holderRef.orchestrator.cancelRun(TASK_ID);
        }
        return result;
      });
      const built = build({ phases: implementAndPass(), git });
      const holderRef = built.holder;
      await built.orchestrator.runCard(TASK_ID);
      await cancelling;
      expect(cancelling).toBeDefined();
      expect(built.runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
    });
  });

  describe("P1: the state after an abort is checked", () => {
    it("blocks the card, names the worktree and starts no reviewer when the abort did nothing", async () => {
      await commitFile(repos.pusher, "shared.txt", "develop side\n", "develop shared");
      sh(repos.pusher, "push", "-q", "origin", "develop");
      const git = makeGit({ abortMerge: vi.fn(async () => {}) });
      const { runner, orchestrator, store } = build({
        phases: async (call) => (call.phase === "implementer" ? commitFile(call.worktreeDir, "shared.txt", "branch side\n", "implement") : { verdict: "PASS" }),
        git
      });
      await orchestrator.runCard(TASK_ID);
      expect(runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
      const card = await store.get(TASK_ID);
      expect(card.status).toBe("blocked");
      expect(card.body).toContain(repos.worktreeDir);
      expect(card.body).toMatch(/merge --abort|reset --hard/);
    });

    it("blocks the card when the abort throws and leaves the merge in progress", async () => {
      await commitFile(repos.pusher, "shared.txt", "develop side\n", "develop shared");
      sh(repos.pusher, "push", "-q", "origin", "develop");
      const git = makeGit({ abortMerge: vi.fn(async () => { throw new Error("abort failed"); }) });
      const { runner, orchestrator, store } = build({
        phases: async (call) => (call.phase === "implementer" ? commitFile(call.worktreeDir, "shared.txt", "branch side\n", "implement") : { verdict: "PASS" }),
        git
      });
      await orchestrator.runCard(TASK_ID);
      expect(runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
      expect((await store.get(TASK_ID)).status).toBe("blocked");
      expect(mergeInProgress()).toBe(true);
    });

    it("does not mind an error from the abort when the state is fine (nothing to abort)", async () => {
      await repos.developOnOrigin("develop-only.txt", "x\n");
      const git = makeGit({ mergeDevelop: vi.fn(async () => { throw new Error("merge exploded before it started"); }) });
      const { runner, orchestrator } = build({ phases: implementAndPass(), git });
      await orchestrator.runCard(TASK_ID);
      expect(runner.calls[1].phase).toBe("reviewer");
      expect(logEvents.map((e) => e.message ?? "").join("\n")).toMatch(/merge before review skipped.*merge exploded/i);
    });
  });

  describe("P1: a reviewer never starts in a conflicted worktree, even if the block cannot be recorded", () => {
    const conflictPhases = async (call) =>
      call.phase === "implementer" ? commitFile(call.worktreeDir, "shared.txt", "branch side\n", "implement") : { verdict: "PASS" };
    const problemLine = (event) => event.type === "finalize" && /not as before|could not be recorded/i.test(event.message ?? "");
    let errorSpy;
    beforeEach(async () => {
      await commitFile(repos.pusher, "shared.txt", "develop side\n", "develop shared");
      sh(repos.pusher, "push", "-q", "origin", "develop");
      errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    });
    afterEach(() => errorSpy.mockRestore());
    const consoleText = () => errorSpy.mock.calls.map((c) => c.join(" ")).join("\n");

    it("stops, ends normally and names the problem in both logs when the abort does nothing and _blocked rejects", async () => {
      const git = makeGit({ abortMerge: vi.fn(async () => {}) });
      const { runner, orchestrator } = build({ phases: conflictPhases, git });
      orchestrator._blocked = vi.fn(async () => { throw new Error("store down"); });
      await expect(orchestrator.runCard(TASK_ID)).resolves.not.toThrow();
      expect(runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
      const line = logEvents.find(problemLine);
      expect(line.message).toContain(TASK_ID);
      expect(line.message).toContain(repos.worktreeDir);
      expect(line.message).toContain("store down");
      expect(consoleText()).toContain(repos.worktreeDir);
      expect(consoleText()).toContain("store down");
    });

    it("still starts no reviewer when the run's log cannot be written either", async () => {
      const git = makeGit({ abortMerge: vi.fn(async () => {}) });
      const { runner, orchestrator } = build({
        phases: conflictPhases,
        git,
        onAppend: (event) => {
          if (problemLine(event)) throw new Error("log disk full");
        }
      });
      orchestrator._blocked = vi.fn(async () => { throw new Error("store down"); });
      await expect(orchestrator.runCard(TASK_ID)).resolves.not.toThrow();
      expect(runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
      expect(consoleText()).toContain("store down");
    });

    it("does the same when mergeDevelop throws instead of reporting a conflict", async () => {
      const real = gitOps.mergeDevelop;
      const git = makeGit({
        abortMerge: vi.fn(async () => {}),
        mergeDevelop: vi.fn(async (args) => {
          await real(args);
          throw new Error("merge blew up after conflicting");
        })
      });
      const { runner, orchestrator } = build({ phases: conflictPhases, git });
      orchestrator._blocked = vi.fn(async () => { throw new Error("store down"); });
      await expect(orchestrator.runCard(TASK_ID)).resolves.not.toThrow();
      expect(runner.calls.map((c) => c.phase)).toEqual(["implementer"]);
      expect(logEvents.some(problemLine)).toBe(true);
      expect(consoleText()).toContain("store down");
    });
  });

  describe("P1: a fresh card starts from origin/develop", () => {
    async function repoRootWithLocalOnlyCommit() {
      await commitFile(repos.pusher, "local-only.txt", "only in the local develop\n", "local only");
      return repos.pusher;
    }

    it("cuts the branch from origin/develop, without an upstream, and ignores commits only on the local develop", async () => {
      const repoRoot = await repoRootWithLocalOnlyCommit();
      const worktreeDir = path.join(repos.root, "wt", "T-0900");
      const { reused } = await gitOps.addWorktree({ repoRoot, worktreeDir, branch: "feature/T-0900", baseBranch: "develop" });
      expect(reused).toBe(false);
      expect(sh(worktreeDir, "rev-parse", "HEAD")).toBe(sh(repoRoot, "rev-parse", "refs/remotes/origin/develop"));
      await expect(fs.access(path.join(worktreeDir, "local-only.txt"))).rejects.toThrow();
      expect(() => sh(repoRoot, "config", "--get", "branch.feature/T-0900.merge")).toThrow();
      expect(await gitOps.diffNames({ worktreeDir, baseBranch: "develop" })).toEqual([]);
    });

    it("does not treat a leftover branch that only holds local-develop commits as the card's work", async () => {
      const repoRoot = await repoRootWithLocalOnlyCommit();
      sh(repoRoot, "branch", "feature/T-0901", "develop");
      const worktreeDir = path.join(repos.root, "wt", "T-0901");
      const { reused } = await gitOps.addWorktree({ repoRoot, worktreeDir, branch: "feature/T-0901", baseBranch: "develop" });
      expect(reused).toBe(false);
      expect(sh(worktreeDir, "rev-parse", "HEAD")).toBe(sh(repoRoot, "rev-parse", "refs/remotes/origin/develop"));
    });

    it("still reuses a leftover branch with a commit of its own", async () => {
      const repoRoot = await repoRootWithLocalOnlyCommit();
      sh(repoRoot, "checkout", "-q", "-b", "feature/T-0902", "origin/develop");
      await commitFile(repoRoot, "own.txt", "own\n", "own work");
      sh(repoRoot, "checkout", "-q", "develop");
      const worktreeDir = path.join(repos.root, "wt", "T-0902");
      const { reused } = await gitOps.addWorktree({ repoRoot, worktreeDir, branch: "feature/T-0902", baseBranch: "develop" });
      expect(reused).toBe(true);
    });
  });

  describe("P2: the comment names the true reason", () => {
    const tail = "The reviewer has not tested this combination; CI on the pull request must be green for it.";

    it("says develop moved during the review", async () => {
      const store = makeStore(baseTask());
      let tested;
      let mergedDevelop;
      let movedTo;
      const { orchestrator } = build({
        store,
        phases: async (call) => {
          if (call.phase === "implementer") return implementerCommit()(call);
          tested = sh(call.worktreeDir, "rev-parse", "HEAD");
          mergedDevelop = sh(call.worktreeDir, "rev-parse", "origin/develop");
          movedTo = await repos.developOnOrigin("late.txt", "late\n");
          return { verdict: "PASS" };
        }
      });
      await orchestrator.runCard(TASK_ID);
      const pushed = sh(repos.worktreeDir, "rev-parse", "HEAD");
      const comments = (await store.get(TASK_ID)).comments.filter((c) => /has not tested this combination/.test(c.text));
      expect(comments).toHaveLength(1);
      expect(comments[0].text).toBe(
        `develop moved during the review. The reviewer tested \`${tested}\` (with origin/develop at \`${mergedDevelop}\`); ` +
          `the pushed head is \`${pushed}\`, which also contains origin/develop at \`${movedTo}\`. ${tail}`
      );
    });

    it("says the reviewer tested without develop, and why the early merge was skipped", async () => {
      const developHead = await repos.developOnOrigin("develop-only.txt", "x\n");
      const store = makeStore(baseTask());
      let tested;
      let calls = 0;
      const git = makeGit({
        fetch: vi.fn(async (args) => {
          calls += 1;
          if (calls === 1) throw new Error("network down");
          return gitOps.fetch(args);
        })
      });
      const { orchestrator } = build({
        store,
        git,
        phases: async (call) => {
          if (call.phase === "implementer") return implementerCommit()(call);
          tested = sh(call.worktreeDir, "rev-parse", "HEAD");
          return { verdict: "PASS" };
        }
      });
      await orchestrator.runCard(TASK_ID);
      const pushed = sh(repos.worktreeDir, "rev-parse", "HEAD");
      const comments = (await store.get(TASK_ID)).comments.filter((c) => /has not tested this combination/.test(c.text));
      expect(comments).toHaveLength(1);
      expect(comments[0].text).toBe(
        `The reviewer tested \`${tested}\` without develop merged in, because git fetch failed: network down. ` +
          `The pushed head is \`${pushed}\`, which contains origin/develop at \`${developHead}\`. ${tail}`
      );
      expect(comments[0].text).not.toMatch(/Only CI/);
    });
  });

  describe("P2: the fetch has a limit", () => {
    it("stops a hanging git fetch after the limit", async () => {
      const fakeBin = path.join(repos.root, "fakebin");
      await fs.mkdir(fakeBin, { recursive: true });
      await fs.writeFile(path.join(fakeBin, "git"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
      const oldPath = process.env.PATH;
      process.env.PATH = `${fakeBin}${path.delimiter}${oldPath}`;
      try {
        const started = Date.now();
        await expect(gitOps.fetch({ worktreeDir: repos.worktreeDir, timeoutMs: 200 })).rejects.toThrow(/timed out/i);
        expect(Date.now() - started).toBeLessThan(10000);
      } finally {
        process.env.PATH = oldPath;
      }
    });
  });

  describe("P2: the named develop commit is the merged one", () => {
    it("merges the commit it worked out after the fetch, not a ref another worktree moved meanwhile", async () => {
      const first = await repos.developOnOrigin("first.txt", "1\n");
      let second;
      const git = makeGit({
        mergeDevelop: vi.fn(async (args) => {
          // Another worktree fetches a newer develop right here, moving the shared origin/develop ref.
          second = await repos.developOnOrigin("second.txt", "2\n");
          sh(repos.worktreeDir, "fetch", "-q", "origin");
          return gitOps.mergeDevelop(args);
        })
      });
      let prompt;
      let headContainsSecond;
      let headContainsFirst;
      const { orchestrator } = build({
        git,
        phases: async (call) => {
          if (call.phase === "implementer") return implementerCommit()(call);
          prompt = call.prompt;
          headContainsFirst = sh(call.worktreeDir, "merge-base", "--is-ancestor", first, "HEAD") === "";
          try {
            sh(call.worktreeDir, "merge-base", "--is-ancestor", second, "HEAD");
            headContainsSecond = true;
          } catch {
            headContainsSecond = false;
          }
          return { verdict: "PASS" };
        }
      });
      await orchestrator.runCard(TASK_ID);
      expect(headContainsFirst).toBe(true);
      expect(headContainsSecond).toBe(false);
      expect(prompt).toContain(first);
      expect(prompt).not.toContain(second);
    });

    it("mergeDevelop merges the given commit, returns it and keeps the usual merge message", async () => {
      const first = await repos.developOnOrigin("first.txt", "1\n");
      await repos.developOnOrigin("second.txt", "2\n");
      await commitFile(repos.worktreeDir, "own.txt", "own\n", "own work");
      sh(repos.worktreeDir, "fetch", "-q", "origin");
      const result = await gitOps.mergeDevelop({ worktreeDir: repos.worktreeDir, baseBranch: "develop", commit: first });
      expect(result.commit).toBe(first);
      expect(sh(repos.worktreeDir, "log", "-1", "--format=%s")).toBe(`Merge remote-tracking branch 'origin/develop' into feature/${TASK_ID}`);
      expect(() => sh(repos.worktreeDir, "merge-base", "--is-ancestor", sh(repos.worktreeDir, "rev-parse", "origin/develop"), "HEAD")).toThrow();
    });

    it("mergeDevelop resolves the commit itself when none is given", async () => {
      const first = await repos.developOnOrigin("first.txt", "1\n");
      sh(repos.worktreeDir, "fetch", "-q", "origin");
      const result = await gitOps.mergeDevelop({ worktreeDir: repos.worktreeDir, baseBranch: "develop" });
      expect(result.commit).toBe(first);
    });

    it("the comment after the PASS names the commit the sync merged", async () => {
      const store = makeStore(baseTask());
      let first;
      let second;
      const { orchestrator } = build({
        store,
        phases: async (call) => {
          if (call.phase === "implementer") return implementerCommit()(call);
          second = await repos.developOnOrigin("late.txt", "late\n");
          return { verdict: "PASS" };
        }
      });
      first = sh(repos.worktreeDir, "rev-parse", "origin/develop");
      await orchestrator.runCard(TASK_ID);
      const text = (await store.get(TASK_ID)).comments.find((c) => /has not tested this combination/.test(c.text))?.text ?? "";
      expect(text).toContain(second);
      expect(text).toContain(first);
    });
  });

  describe("P2: old review state does not survive an attempt", () => {
    it("posts no comment with an old commit when a later attempt's lookup fails", async () => {
      const store = makeStore(baseTask());
      let failLookup = false;
      const git = makeGit();
      const realHead = gitOps.getHeadCommit;
      git.getHeadCommit = vi.fn(async (args) => {
        if (failLookup) throw new Error("lookup failed");
        return realHead(args);
      });
      const { orchestrator } = build({
        store,
        git,
        phases: async (call) => {
          if (call.phase === "implementer") {
            if (call.n === 3) failLookup = true;
            return implementerCommit(`f${call.n}.txt`)(call);
          }
          if (call.n === 2) return { verdict: "FAIL", notes: "try again" };
          failLookup = false;
          await repos.developOnOrigin("late.txt", "late\n");
          return { verdict: "PASS" };
        }
      });
      await orchestrator.runCard(TASK_ID);
      const card = await store.get(TASK_ID);
      expect(card.status).toBe("review");
      expect(card.comments.filter((c) => /has not tested this combination/.test(c.text))).toEqual([]);
    });
  });

  describe("P3: a failed log entry does not change the merge result", () => {
    it("keeps a clean merge, aborts nothing and lets the error stay inside", async () => {
      await repos.developOnOrigin("develop-only.txt", "x\n");
      const git = makeGit();
      const realAbort = gitOps.abortMerge;
      git.abortMerge = vi.fn(realAbort);
      let developInHead;
      const { runner, orchestrator } = build({
        git,
        phases: async (call) => {
          if (call.phase === "implementer") return implementerCommit()(call);
          developInHead = await fs.access(path.join(call.worktreeDir, "develop-only.txt")).then(() => true, () => false);
          return { verdict: "PASS" };
        },
        onAppend: (event) => {
          if (isMergeLog(event)) throw new Error("disk full");
        }
      });
      await orchestrator.runCard(TASK_ID);
      expect(runner.calls[1].phase).toBe("reviewer");
      expect(developInHead).toBe(true);
      expect(git.abortMerge).not.toHaveBeenCalled();
    });
  });
});

describe("T-0534: a real conflict from the review to the push, and the ledger on an ordinary branch", () => {
  let repos;
  let logEvents;
  beforeEach(async () => {
    repos = await makeRepos();
    logEvents = [];
  });
  afterEach(async () => {
    await rmTemp(repos.root);
  });

  const hasMergeHead = (cwd) => {
    try {
      sh(cwd, "rev-parse", "-q", "--verify", "MERGE_HEAD");
      return true;
    } catch {
      return false;
    }
  };
  const isAncestor = (cwd, commit, of = "HEAD") => {
    try {
      sh(cwd, "merge-base", "--is-ancestor", commit, of);
      return true;
    } catch {
      return false;
    }
  };

  /** A git whose `push` records the head it was called with (the push itself stays a stand-in). */
  function recordingGit() {
    const pushedHeads = [];
    const git = makeGit({
      push: vi.fn(async ({ worktreeDir }) => {
        pushedHeads.push(sh(worktreeDir, "rev-parse", "HEAD"));
      })
    });
    return { git, pushedHeads };
  }

  /** develop and the branch both change shared.txt; develop moves again during the review. */
  async function conflictRun({ resolve }) {
    await commitFile(repos.pusher, "shared.txt", "develop side\n", "develop shared");
    sh(repos.pusher, "push", "-q", "origin", "develop");
    const seen = {};
    const store = makeStore(baseTask());
    const { git, pushedHeads } = recordingGit();
    const runner = makeRunner(async (call) => {
      if (call.phase === "implementer") {
        await commitFile(call.worktreeDir, "shared.txt", "branch side\n", "implement");
        seen.implementerHead = sh(call.worktreeDir, "rev-parse", "HEAD");
        return undefined;
      }
      if (call.phase === "reviewer") {
        seen.reviewerHead = sh(call.worktreeDir, "rev-parse", "HEAD");
        seen.reviewerStatus = sh(call.worktreeDir, "status", "--porcelain");
        seen.reviewerMerging = hasMergeHead(call.worktreeDir);
        seen.reviewerFile = await fs.readFile(path.join(call.worktreeDir, "shared.txt"), "utf8");
        seen.developCommit = await repos.developOnOrigin("late.txt", "late\n");
        return { verdict: "PASS" };
      }
      seen.mergePrompt = call.prompt;
      seen.mergeStatusBefore = sh(call.worktreeDir, "status", "--porcelain");
      if (resolve) {
        await fs.writeFile(path.join(call.worktreeDir, "shared.txt"), "resolved by the stand-in\n");
        sh(call.worktreeDir, "add", "-A");
        sh(call.worktreeDir, "commit", "-q", "--no-edit");
      }
      return undefined;
    });
    const orchestrator = makeOrchestrator({ store, git, runner, worktreesDir: repos.worktreesDir, logEvents });
    await orchestrator.runCard(TASK_ID);
    return { seen, store, git, pushedHeads, runner };
  }

  it("one run: the early merge is undone, the PASS merge is resolved by the agent and pushed with develop's newest commit", async () => {
    const { seen, store, pushedHeads, runner } = await conflictRun({ resolve: true });

    expect(runner.calls.map((c) => c.phase)).toEqual(["implementer", "reviewer", "merge-conflict"]);
    // Before the review: the conflicting merge was undone.
    expect(seen.reviewerHead).toBe(seen.implementerHead);
    expect(seen.reviewerStatus).toBe("");
    expect(seen.reviewerMerging).toBe(false);
    expect(seen.reviewerFile).toBe("branch side\n");
    // After the PASS: the merge conflicts again and the stand-in agent got it mid-merge.
    expect(seen.mergePrompt).toContain("shared.txt");
    expect(seen.mergeStatusBefore).toMatch(/^(UU|AA) shared\.txt/m);

    // Two pushes: the tested head, then the resolved merge.
    expect(pushedHeads).toHaveLength(2);
    expect(pushedHeads[0]).toBe(seen.implementerHead);
    const pushedHead = pushedHeads[1];
    expect(pushedHead).toBe(sh(repos.worktreeDir, "rev-parse", "HEAD"));
    expect(isAncestor(repos.worktreeDir, seen.developCommit, pushedHead)).toBe(true);
    expect(isAncestor(repos.worktreeDir, seen.implementerHead, pushedHead)).toBe(true);
    expect(sh(repos.worktreeDir, "show", `${pushedHead}:shared.txt`)).toBe("resolved by the stand-in");
    // git grep exits 1 when nothing matches: no file of the pushed head holds a conflict marker.
    expect(() => sh(repos.worktreeDir, "grep", "-l", "-E", "^(<<<<<<< |>>>>>>> )", pushedHead)).toThrow();
    expect(hasMergeHead(repos.worktreeDir)).toBe(false);
    expect(sh(repos.worktreeDir, "status", "--porcelain")).toBe("");

    const card = await store.get(TASK_ID);
    expect(card.status).toBe("review");
    expect(card.commit).toBe(pushedHead);
    const comments = card.comments.filter((c) => /has not tested this combination/i.test(c.text));
    expect(comments).toHaveLength(1);
    expect(comments[0].text).toContain(seen.implementerHead);
    expect(comments[0].text).toContain(pushedHead);
    expect(comments[0].text).toContain(seen.developCommit);
  });

  it("a conflict the agent leaves unresolved is not pushed, and the card names the file", async () => {
    const { seen, store, pushedHeads, runner } = await conflictRun({ resolve: false });
    expect(runner.calls.map((c) => c.phase)).toEqual(["implementer", "reviewer", "merge-conflict"]);
    // Only the tested head was pushed; the conflicted merge never was.
    expect(pushedHeads).toEqual([seen.implementerHead]);
    const card = await store.get(TASK_ID);
    expect(card.status).not.toBe("review");
    const text = [card.body, ...card.comments.map((c) => c.text)].join("\n");
    expect(text).toMatch(/not fully resolved/i);
    expect(text).toContain("shared.txt");
  });

  describe("the ledger on an ordinary branch", () => {
    const developLedger = '{"cards":[{"id":"T-0001"}]}\n';

    async function ledgerRun({ branchEditsLedger }) {
      const developHead = await repos.developOnOrigin(LEDGER, developLedger);
      const store = makeStore(baseTask());
      const { git, pushedHeads } = recordingGit();
      const runner = makeRunner(async (call) => {
        if (call.phase === "implementer") {
          if (branchEditsLedger) await commitFile(call.worktreeDir, LEDGER, '{"cards":[{"id":"T-9999"}]}\n', "edit the ledger");
          return commitFile(call.worktreeDir, "feature.txt", "feature\n", "implement");
        }
        return call.phase === "reviewer" ? { verdict: "PASS" } : undefined;
      });
      const orchestrator = makeOrchestrator({ store, git, runner, worktreesDir: repos.worktreesDir, logEvents });
      await orchestrator.runCard(TASK_ID);
      return { developHead, store, pushedHeads, runner };
    }

    it("leaves the ledger exactly as develop has it, and puts no card from the live store in it", async () => {
      const { developHead, store, pushedHeads } = await ledgerRun({ branchEditsLedger: false });
      expect((await store.get(TASK_ID)).status).toBe("review");
      const pushedHead = pushedHeads.at(-1);
      expect(sh(repos.worktreeDir, "show", `${pushedHead}:${LEDGER}`)).toBe(developLedger.trim());
      expect(await fs.readFile(path.join(repos.worktreeDir, LEDGER), "utf8")).toBe(developLedger);
      expect(sh(repos.worktreeDir, "diff", "--name-only", developHead, pushedHead)).not.toContain(LEDGER);
      expect(sh(repos.worktreeDir, "show", `${pushedHead}:${LEDGER}`)).not.toContain(TASK_ID);
    });

    it("gives develop's version back when the branch had edited the ledger itself", async () => {
      const { developHead, store, pushedHeads } = await ledgerRun({ branchEditsLedger: true });
      expect((await store.get(TASK_ID)).status).toBe("review");
      const pushedHead = pushedHeads.at(-1);
      expect(sh(repos.worktreeDir, "show", `${pushedHead}:${LEDGER}`)).toBe(developLedger.trim());
      expect(sh(repos.worktreeDir, "diff", "--name-only", developHead, pushedHead)).not.toContain(LEDGER);
    });
  });
});
