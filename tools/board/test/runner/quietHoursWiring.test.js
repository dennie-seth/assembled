import { describe, it, expect, vi, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../../src/server/boardServer.js";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import { createAutoLaunchPoller } from "../../src/runner/autoLaunchPoller.js";
import { parseQuietHours, quietHoursFromEnv, quietState } from "../../src/runner/quietHours.js";
import { buildRunnerAndLauncher } from "../../src/server/boardServer.js";
import { ORDINARY_BRANCH_GIT } from "../helpers/ordinaryBranchGit.js";
import { rmTemp } from "../helpers/rmTemp.js";

const iso = (s) => Date.parse(s);
const quiet = parseQuietHours("00:00-10:00", { logger: { warn() {} } });

// ------------------------------------------------------------ boardServer wiring

describe("boardServer builds the runner and the launcher from one BOARD_QUIET_HOURS read", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const store = { list: async () => [], get: async () => null };
  const orchestratorOptions = {
    store,
    hub: { broadcast() {} },
    runner: {},
    repoRoot: "/repo",
    worktreesDir: "/repo/worktrees",
    runsDir: "/repo/tasks/.runs",
    tasksDir: "/repo/tasks",
    agentsDir: "/repo/agents",
    rulesDir: "/repo/rules"
  };
  const build = (readQuietHours) =>
    buildRunnerAndLauncher({
      readQuietHours,
      createOrchestrator: (extra) => new RunOrchestrator({ ...orchestratorOptions, ...extra }),
      createPoller: (extra) => createAutoLaunchPoller({ store, runsDir: "/repo/tasks/.runs", ...extra })
    });

  it("a valid custom window reaches both, and it is that window", () => {
    vi.stubEnv("BOARD_QUIET_HOURS", "01:00-09:00");
    const reads = vi.fn(() => quietHoursFromEnv());
    const { orchestrator, autoLaunchPoller } = build(reads);
    expect(reads).toHaveBeenCalledTimes(1);
    for (const held of [orchestrator.quietHours, autoLaunchPoller.quietHours]) {
      expect(held.raw).toBe("01:00-09:00");
      expect(held.startMinutes).toBe(60);
      expect(held.endMinutes).toBe(540);
    }
    expect(autoLaunchPoller.quietHours).toBe(orchestrator.quietHours);
    // 01:00 local is 00:00Z in winter: quiet at 00:30Z, not at 23:30Z the evening before.
    expect(quietState(iso("2026-12-28T00:30:00Z"), orchestrator.quietHours).quiet).toBe(true);
    expect(quietState(iso("2026-12-27T23:30:00Z"), autoLaunchPoller.quietHours).quiet).toBe(false);
  });

  it("a malformed value warns once and both hold the default", () => {
    vi.stubEnv("BOARD_QUIET_HOURS", "banana");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { orchestrator, autoLaunchPoller } = build(quietHoursFromEnv);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(autoLaunchPoller.quietHours).toBe(orchestrator.quietHours);
    expect(orchestrator.quietHours.raw).toBe("00:00-10:00");
  });
});

// ------------------------------------------------------------ merge conflict in quiet hours

function fakeChild(onWatched = () => {}) {
  const child = new EventEmitter();
  // Signals once the orchestrator is waiting on this child's exit (that is when it has started the phase).
  const once = child.once.bind(child);
  child.once = (event, fn) => {
    const r = once(event, fn);
    if (event === "exit") onWatched();
    return r;
  };
  child.stdout = new EventEmitter();
  child.pid = 4242;
  child.kill = vi.fn(() => queueMicrotask(() => child.emit("exit", null, "SIGTERM")));
  return child;
}
const ndjson = (e) => Buffer.from(`${JSON.stringify(e)}\n`);
const passEvent = {
  type: "assistant",
  message: { content: [{ type: "text", text: `\`\`\`verdict\n${JSON.stringify({ verdict: "PASS", notes: "ok" })}\n\`\`\`` }] }
};

// Each `runner.start` resolves the promise for its ordinal, so the tests wait on the start itself.
function startSignals() {
  const waiters = [];
  const deferred = () => {
    const d = {};
    d.promise = new Promise((resolve) => (d.resolve = resolve));
    return d;
  };
  const signal = (n) => (waiters[n] ??= deferred());
  return { signal, started: (n) => signal(n).resolve() };
}

describe("a merge conflict found in quiet hours starts no agent", () => {
  it.each([
    ["before the quiet start: 23:30 local, a 40-minute phase would pass midnight", "2026-12-28T22:30:00Z"],
    ["after midnight: 00:30 local, inside the window", "2026-12-28T23:30:00Z"]
  ])("PASS, then a conflict %s: merge aborted, 'sync failed' path", async (_label, conflictAt) => {
    const task = {
      id: "T-0001",
      title: "x",
      status: "ready",
      priority: "P1",
      phase: 2,
      agent: "infra",
      depends_on: [],
      body: "## Context\nx\n\n## Acceptance\n- [ ] works\n",
      comments: []
    };
    const tasks = new Map([["T-0001", task]]);
    const store = {
      get: async (id) => (tasks.has(id) ? { ...tasks.get(id) } : null),
      addComment: async (id, comments, { patch = {} } = {}) => {
        const existing = tasks.get(id);
        const m = { ...existing, ...patch, id, comments: [...(existing.comments ?? []), ...[].concat(comments)] };
        tasks.set(id, m);
        return { ...m };
      },
      update: async (id, u) => {
        const m = { ...tasks.get(id), ...u, id };
        tasks.set(id, m);
        return { ...m };
      },
      create: async (t) => (tasks.set(t.id, { ...t }), { ...t }),
      list: async () => [...tasks.values()].map((t) => ({ ...t }))
    };
    const clock = { ms: iso("2026-12-28T20:00:00Z") }; // 21:00 local
    const children = [];
    const { signal, started } = startSignals();
    const runner = {
      start: vi.fn(async () => {
        const n = children.length + 1;
        const child = fakeChild(() => started(n));
        children.push(child);
        return { runId: "r", child };
      }),
      kill: vi.fn((run) => run.child.kill())
    };
    let moved = 0;
    const git = {
      readTreeState: vi.fn(async () => {
        moved += 1;
        return { head: String(moved).repeat(40), tree: String(moved).repeat(40), dirty: "" };
      }),
      addWorktree: vi.fn(async () => ({ reused: false })),
      removeWorktree: vi.fn(async () => {}),
      diffNames: vi.fn(async () => ["tools/board/src/thing.js"]),
      ...ORDINARY_BRANCH_GIT,
      commitAll: vi.fn(async () => true),
      push: vi.fn(async () => {}),
      getHeadCommit: vi.fn(async () => "abc"),
      copyBoardNodeModules: vi.fn(async () => {}),
      commitTaskFile: vi.fn(async () => true),
      autoCommitCardsOnCreateFromEnv: vi.fn(() => true),
      mergeDevelop: vi.fn(async () => ({
        conflicted: true,
        changed: true,
        conflictedFiles: ["a.js"],
        hunks: []
      })),
      abortMerge: vi.fn(async () => {}),
      hasUncommittedChanges: vi.fn(async () => false)
    };
    const orchestrator = new RunOrchestrator({
      store,
      hub: { broadcast: vi.fn() },
      runner,
      git,
      github: {
        checkAvailability: vi.fn(async () => ({ available: true })),
        findExistingPr: vi.fn(async () => null),
        createPr: vi.fn(async () => "https://example.test/pr/1")
      },
      idAllocator: { allocate: vi.fn(async () => "T-0002") },
      repoRoot: "/repo",
      worktreesDir: "/repo/worktrees",
      runsDir: "/repo/tasks/.runs",
      agentsDir: "/repo/agents",
      rulesDir: "/repo/rules",
      taskStoreKind: "db",
      loadAgentDefFn: (n) => ({ name: n, model: "sonnet", body: `# ${n}` }),
      loadRulesFn: () => [{ name: "conduct", paths: ["**"], body: "TDD." }],
      resolveAllowedToolsFn: () => ["Read"],
      createRunLogFn: vi.fn(async () => ({ async append() {}, close: vi.fn(async () => {}) })),
      crossCheckVerdictFn: ({ verdict }) => verdict,
      readVerdictEntriesFn: async () => [],
      appendVerdictEntryFn: async () => {},
      now: () => new Date(clock.ms),
      quietHours: quiet
    });

    const run = orchestrator.runCard("T-0001");
    const child = async (n) => {
      await signal(n).promise;
      return children[n - 1];
    };
    (await child(1)).emit("exit", 0, null);
    const reviewer = await child(2);
    reviewer.stdout.emit("data", ndjson(passEvent));
    clock.ms = iso(conflictAt);
    reviewer.emit("exit", 0, null);
    await run;

    // T-0508: one merge before the review and one after the PASS; both conflict in this mock.
    expect(git.mergeDevelop).toHaveBeenCalledTimes(2);
    expect(runner.start).toHaveBeenCalledTimes(2); // implementer + reviewer only: no conflict agent
    expect(git.abortMerge).toHaveBeenCalledTimes(2);
    const final = await store.get("T-0001");
    expect(final.status).toBe("blocked");
    expect(final.body).toMatch(/develop sync: quiet hours: the merge-conflict resolution phase was not started/);
  }, 120000); // last-resort limit only: the test waits on runner.start, not on the clock
});

// ------------------------------------------------------------ the real start-up

describe("startBoardServer itself hands one BOARD_QUIET_HOURS value to the runner and the launcher", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("both hold the same object, and it is the custom window", async () => {
    vi.stubEnv("BOARD_QUIET_HOURS", "01:00-09:00");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-quiet-wiring-"));
    const board = await startBoardServer({ tasksDir: dir, port: 0 });
    try {
      expect(board.orchestrator.quietHours.raw).toBe("01:00-09:00");
      expect(board.autoLaunchPoller.quietHours).toBe(board.orchestrator.quietHours);
      // Same object, not merely equal: each class re-reads the env itself if it gets none, and the
      // poller also falls back to its runner's value, so a lost `...shared` yields a distinct object.
    } finally {
      await board.close();
      await rmTemp(dir);
    }
  });
});
