import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";

import { ORDINARY_BRANCH_GIT } from "../helpers/ordinaryBranchGit.js";

// T-0514: an acceptance item asking for evidence in the run summary is warned about at run start,
// and the card still starts. Harness mirrors runOrchestrator.edgeCasesPreflight.test.js.
const IMPLEMENTER_DEF = { name: "infra", model: "sonnet", body: "# infra\nImplements board tooling." };
const REVIEWER_DEF = { name: "reviewer", model: "opus", body: "# reviewer\nRead-only VALIDATION gate." };

const INFRA_ALLOWED_TOOLS = ["Read", "Write", "Edit", "Grep", "Glob", "Bash(node:*)", "Bash(npm:*)", "Bash(npx vitest:*)", "Bash(git:*)"];

function fakeChildProcess() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.pid = 4242;
  child.kill = vi.fn(() => {
    queueMicrotask(() => child.emit("exit", null, "SIGTERM"));
  });
  return child;
}

function ndjson(event) {
  return Buffer.from(`${JSON.stringify(event)}\n`);
}

function assistantEvent(text) {
  return { type: "assistant", message: { content: [{ type: "text", text }] } };
}

function verdictBlock(verdict, notes) {
  return `\`\`\`verdict\n${JSON.stringify({ verdict, notes })}\n\`\`\``;
}

function baseTask(overrides = {}) {
  return {
    id: "T-0001",
    title: "Do the thing",
    status: "ready",
    priority: "P1",
    phase: 2,
    agent: "infra",
    depends_on: [],
    created: "2026-08-01",
    body: "## Context\nDo it.\n\n## Acceptance\n- [ ] works\n",
    comments: [],
    ...overrides
  };
}

function makeStore(initialTasks) {
  const tasks = new Map(initialTasks.map((t) => [t.id, { ...t }]));
  return {
    tasks,
    async get(id) {
      return tasks.has(id) ? { ...tasks.get(id) } : null;
    },
    async update(id, updates) {
      const merged = { ...tasks.get(id), ...updates, id };
      tasks.set(id, merged);
      return { ...merged };
    },
    async addComment(id, comments, { patch = {} } = {}) {
      const existing = await this.get(id);
      return this.update(id, { ...patch, comments: [...(existing.comments ?? []), ...[].concat(comments)] });
    },
    async create(task) {
      tasks.set(task.id, { ...task });
      return { ...task };
    },
    async list() {
      return [...tasks.values()].map((t) => ({ ...t }));
    }
  };
}

function makeRunLog() {
  const events = [];
  return {
    events,
    async append(event) {
      events.push(event);
    },
    close: vi.fn(async () => {})
  };
}

function makeGit() {
  return {
    addWorktree: vi.fn(async () => ({ reused: false })),
    removeWorktree: vi.fn(async () => {}),
    diffNames: vi.fn(async () => ["tools/board/src/thing.js"]),
    ...ORDINARY_BRANCH_GIT,
    commitAll: vi.fn(async () => true),
    push: vi.fn(async () => {}),
    getHeadCommit: vi.fn(async () => "abc1234def5678abc1234def5678abc1234def5"),
    copyBoardNodeModules: vi.fn(async () => {}),
    commitTaskFile: vi.fn(async () => true),
    autoCommitCardsOnCreateFromEnv: vi.fn(() => true)
  };
}

function makeRunner() {
  const spawnedChildren = [];
  const start = vi.fn(async () => {
    const child = fakeChildProcess();
    spawnedChildren.push(child);
    return { runId: "run", child };
  });
  const kill = vi.fn((run) => run.child.kill());
  return { start, kill, spawnedChildren };
}

function makeOrchestrator({ store, git, runner, runLogs }) {
  let n = 2;
  return new RunOrchestrator({
    store,
    hub: { broadcast: vi.fn() },
    runner,
    git,
    github: {
      checkAvailability: vi.fn(async () => ({ available: false, reason: "not-installed" })),
      findExistingPr: vi.fn(async () => null),
      createPr: vi.fn(async () => "https://github.com/example/repo/pull/1")
    },
    idAllocator: { allocate: vi.fn(async () => `T-${String(n++).padStart(4, "0")}`) },
    repoRoot: "/repo",
    worktreesDir: "/repo/worktrees",
    runsDir: "/repo/tasks/.runs",
    agentsDir: "/repo/.claude/agents",
    rulesDir: "/repo/.claude/rules",
    taskStoreKind: "db",
    loadAgentDefFn: (name) => (name === "reviewer" ? REVIEWER_DEF : IMPLEMENTER_DEF),
    loadRulesFn: () => [{ name: "conduct", paths: ["**"], body: "TDD." }],
    resolveAllowedToolsFn: (name) => (name === "reviewer" ? ["Read", "Grep"] : INFRA_ALLOWED_TOOLS),
    createRunLogFn: vi.fn(async () => {
      const log = makeRunLog();
      runLogs.push(log);
      return log;
    }),
    crossCheckVerdictFn: ({ verdict }) => verdict,
    readVerdictEntriesFn: async () => [],
    appendVerdictEntryFn: async () => {}
  });
}

describe("RunOrchestrator -- unseen-evidence warning (T-0514), warns but never blocks", () => {
  it("still spawns the implementer and posts the warning for a run-summary acceptance item", async () => {
    const store = makeStore([
      baseTask({
        body:
          "## Context\nDo it.\n\n## Acceptance\n- [ ] The run summary says whether the simulator still models a unique key\n\n**Edge cases:**\n- [ ] none\n"
      })
    ]);
    const runner = makeRunner();
    const runLogs = [];
    const orchestrator = makeOrchestrator({ store, git: makeGit(), runner, runLogs });

    const runPromise = orchestrator.runCard("T-0001");
    await vi.waitFor(() => expect(runner.start).toHaveBeenCalledTimes(1), { timeout: 15000 });
    await vi.waitFor(() => expect(runner.spawnedChildren[0].listenerCount("exit")).toBeGreaterThan(0), { timeout: 15000 });
    runner.spawnedChildren[0].emit("exit", 0, null);
    const reviewChild = await vi.waitFor(() => {
      expect(runner.start).toHaveBeenCalledTimes(2);
      return runner.spawnedChildren[1];
    }, { timeout: 15000 });
    reviewChild.stdout.emit("data", ndjson(assistantEvent(verdictBlock("PASS", "all good"))));
    await vi.waitFor(() => expect(reviewChild.listenerCount("exit")).toBeGreaterThan(0), { timeout: 15000 });
    reviewChild.emit("exit", 0, null);
    await runPromise;

    const finalTask = await store.get("T-0001");
    expect(finalTask.status).not.toBe("blocked");

    const warning = (finalTask.comments ?? []).find((c) => /reviewer cannot see/i.test(c.text));
    expect(warning).toBeTruthy();
    expect(warning.text).toContain("not a block");
    const logged = runLogs.flatMap((l) => l.events).find((e) => e.type === "impossible-acceptance-warning");
    expect(logged.message).toMatch(/reviewer cannot see/i);
  });
});
