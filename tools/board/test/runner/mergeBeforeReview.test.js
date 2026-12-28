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
    linkBoardNodeModules: vi.fn(async () => {}),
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
    expect((await store.get(TASK_ID)).comments.filter((c) => /only CI/i.test(c.text))).toEqual([]);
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

  it("keeps the provenance/ordinary ledger treatment after an early merge", async () => {
    await repos.developOnOrigin(LEDGER, '{"cards":[{"id":"T-0001"}]}\n');
    const { orchestrator, git } = run(async (call) =>
      call.phase === "implementer" ? implementerCommit("ASSET_PROVENANCE.md", "# prov\n")(call) : { verdict: "PASS" }
    );
    await orchestrator.runCard(TASK_ID);
    // A provenance branch has its ledger refreshed from the live store (one card: T-0508).
    const ledger = JSON.parse(await fs.readFile(path.join(repos.worktreeDir, LEDGER), "utf8"));
    expect(ledger.cards.map((c) => c.id)).toEqual(["T-0508"]);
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
    const comments = card.comments.filter((c) => /only CI/i.test(c.text));
    expect(comments).toHaveLength(1);
    const pushedHead = sh(repos.worktreeDir, "rev-parse", "HEAD");
    expect(comments[0].text).toContain(testedHead);
    expect(comments[0].text).toContain(pushedHead);
    expect(comments[0].text).toContain(developCommit);
    expect(card.commit).toBe(pushedHead);
  });

  it("posts no comment when only the approval ledger came in", async () => {
    const { store } = await passWhileDevelopMoves(LEDGER, '{"cards":[{"id":"T-0002"}]}\n');
    const card = await store.get(TASK_ID);
    expect(card.status).toBe("review");
    expect(card.comments.filter((c) => /only CI/i.test(c.text))).toEqual([]);
  });
});
