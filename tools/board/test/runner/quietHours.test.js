import { describe, it, expect, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_QUIET_HOURS,
  QUIET_HOURS_TIME_ZONE,
  parseQuietHours,
  quietHoursFromEnv,
  quietState,
  formatBudapest,
  checkPhaseFits
} from "../../src/runner/quietHours.js";
import { createAutoLaunchPoller } from "../../src/runner/autoLaunchPoller.js";
import { launchCardRun, LAUNCH_TRIGGERS } from "../../src/runner/cardLaunch.js";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";

import { ORDINARY_BRANCH_GIT } from "../helpers/ordinaryBranchGit.js";
// The quiet stop's target status must come from lifecycle.js's `quiet_stop` transition. A test can
// repoint that entry (globalThis hook) to prove the orchestrator reads it rather than hard-coding it.
vi.mock("../../src/runner/lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal();
  const inProgress = actual.TRANSITIONS["in-progress"];
  return {
    ...actual,
    TRANSITIONS: {
      ...actual.TRANSITIONS,
      "in-progress": {
        ...inProgress,
        get quiet_stop() {
          return globalThis.__quietStopTarget ?? inProgress.quiet_stop;
        }
      }
    }
  };
});

const HOUR = 3600_000;
const MIN = 60_000;
const quiet = parseQuietHours("00:00-10:00", { logger: { warn() {} } });
const iso = (s) => Date.parse(s);
// Budapest is UTC+1 in winter, so 2026-12-28 local 03:00 is 02:00Z.

describe("quietHours module", () => {
  it("exports the documented defaults", () => {
    expect(DEFAULT_QUIET_HOURS).toBe("00:00-10:00");
    expect(QUIET_HOURS_TIME_ZONE).toBe("Europe/Budapest");
  });

  it.each([
    ["2026-12-27T22:59:59.999Z", false], // 23:59:59.999 local
    ["2026-12-27T23:00:00.000Z", true], // 00:00:00.000 local
    ["2026-12-28T08:59:59.999Z", true], // 09:59:59.999 local
    ["2026-12-28T09:00:00.000Z", false] // 10:00:00.000 local
  ])("boundary %s -> quiet=%s", (at, expected) => {
    expect(quietState(iso(at), quiet).quiet).toBe(expected);
  });

  it("reports the current period while quiet, the next one otherwise", () => {
    const inside = quietState(iso("2026-12-28T02:00:00Z"), quiet);
    expect(new Date(inside.startMs).toISOString()).toBe("2026-12-27T23:00:00.000Z");
    expect(new Date(inside.endMs).toISOString()).toBe("2026-12-28T09:00:00.000Z");
    const outside = quietState(iso("2026-12-28T12:00:00Z"), quiet);
    expect(outside.quiet).toBe(false);
    expect(new Date(outside.startMs).toISOString()).toBe("2026-12-28T23:00:00.000Z");
    expect(new Date(outside.endMs).toISOString()).toBe("2026-12-29T09:00:00.000Z");
  });

  it("spring clock change 2027-03-28: window is 23:00Z to 08:00Z (9 hours)", () => {
    const s = quietState(iso("2027-03-28T01:00:00Z"), quiet);
    expect(new Date(s.startMs).toISOString()).toBe("2027-03-27T23:00:00.000Z");
    expect(new Date(s.endMs).toISOString()).toBe("2027-03-28T08:00:00.000Z");
    expect(s.endMs - s.startMs).toBe(9 * HOUR);
  });

  it("autumn clock change 2027-10-31: window is 22:00Z to 09:00Z (11 hours)", () => {
    const s = quietState(iso("2027-10-31T01:00:00Z"), quiet);
    expect(new Date(s.startMs).toISOString()).toBe("2027-10-30T22:00:00.000Z");
    expect(new Date(s.endMs).toISOString()).toBe("2027-10-31T09:00:00.000Z");
    expect(s.endMs - s.startMs).toBe(11 * HOUR);
  });

  it("formats the resume time in Budapest local time", () => {
    expect(formatBudapest(iso("2026-12-28T09:00:00Z"))).toBe("2026-12-28 10:00 Europe/Budapest");
  });

  it("off disables the window; it is never quiet", () => {
    const off = parseQuietHours("off", { logger: { warn() {} } });
    expect(off.enabled).toBe(false);
    expect(quietState(iso("2026-12-28T02:00:00Z"), off).quiet).toBe(false);
  });

  it("a malformed value falls back to the default with ONE warning, never to no quiet hours", () => {
    const logger = { warn: vi.fn() };
    const cfg = quietHoursFromEnv({ env: { BOARD_QUIET_HOURS: "banana" }, logger });
    expect(cfg.enabled).toBe(true);
    expect(quietState(iso("2026-12-28T02:00:00Z"), cfg).quiet).toBe(true);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("unset env means the default window", () => {
    const cfg = quietHoursFromEnv({ env: {}, logger: { warn() {} } });
    expect(cfg.enabled).toBe(true);
    expect(quietState(iso("2026-12-28T02:00:00Z"), cfg).quiet).toBe(true);
  });

  it("accepts a custom HH:MM-HH:MM value", () => {
    const cfg = parseQuietHours("01:30-06:00", { logger: { warn() {} } });
    expect(quietState(iso("2026-12-28T00:29:00Z"), cfg).quiet).toBe(false); // 01:29
    expect(quietState(iso("2026-12-28T00:30:00Z"), cfg).quiet).toBe(true); // 01:30
  });

  describe("checkPhaseFits", () => {
    it("fits when the budget ends strictly before the next quiet start", () => {
      expect(checkPhaseFits(iso("2026-12-28T21:00:00Z"), 40 * MIN, quiet).fits).toBe(true);
      expect(checkPhaseFits(iso("2026-12-28T22:19:59Z"), 40 * MIN, quiet).fits).toBe(true);
    });
    it("does not fit when the budget ends exactly at the quiet start", () => {
      expect(checkPhaseFits(iso("2026-12-28T22:20:00Z"), 40 * MIN, quiet).fits).toBe(false);
    });
    it("a budget exactly as long as the whole span between quiet periods never fits", () => {
      const r = checkPhaseFits(iso("2026-12-28T12:00:00Z"), 14 * HOUR, quiet); // 09:00Z to 23:00Z
      expect(r.fits).toBe(false);
      expect(r.neverFits).toBe(true);
    });
    it("does not fit when the budget passes the quiet start", () => {
      const r = checkPhaseFits(iso("2026-12-28T22:21:00Z"), 40 * MIN, quiet);
      expect(r.fits).toBe(false);
      expect(r.neverFits).toBe(false);
    });
    it("does not fit inside the window, and reports the resume time", () => {
      const r = checkPhaseFits(iso("2026-12-28T02:00:00Z"), MIN, quiet);
      expect(r.fits).toBe(false);
      expect(r.quiet).toBe(true);
      expect(new Date(r.resumeMs).toISOString()).toBe("2026-12-28T09:00:00.000Z");
    });
    it("a budget longer than the whole day span never fits", () => {
      const r = checkPhaseFits(iso("2026-12-28T12:00:00Z"), 15 * HOUR, quiet);
      expect(r.fits).toBe(false);
      expect(r.neverFits).toBe(true);
    });
    it("is always fine when disabled", () => {
      const off = parseQuietHours("off", { logger: { warn() {} } });
      expect(checkPhaseFits(iso("2026-12-28T02:00:00Z"), 99 * HOUR, off).fits).toBe(true);
    });
  });
});

describe("quietHours module under different host time zones", () => {
  const probe = path.join(path.dirname(fileURLToPath(import.meta.url)), "quietHoursTzProbe.mjs");
  const run = (tz) =>
    JSON.parse(execFileSync(process.execPath, [probe], { env: { PATH: process.env.PATH, TZ: tz }, encoding: "utf8" }));

  it("gives identical answers under TZ=UTC and TZ=America/New_York, with the documented values", () => {
    const utc = run("UTC");
    expect(run("America/New_York")).toEqual(utc);
    expect(utc.map((r) => r.quiet)).toEqual([false, true, true, false, true, true]);
    expect(utc[4].end).toBe("2027-03-28T08:00:00.000Z");
    expect(utc[5].end).toBe("2027-10-31T09:00:00.000Z");
  });
});

// ---------------------------------------------------------------- poller

function task(o = {}) {
  return { id: "T-0001", status: "ready", priority: "P1", agent: "infra", depends_on: [], body: "", ...o };
}

function makePoller({ tasks, nowIso, quietHours = quiet, launchFn, orchestratorExtra = {} } = {}) {
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const readUsage = vi.fn(async () => ({ utilization: 0, status: "allowed", reason: "ok" }));
  const readUsageTelemetryFn = vi.fn(async () => null);
  const poller = createAutoLaunchPoller({
    store: { list: vi.fn(async () => tasks), get: vi.fn(async (id) => tasks.find((t) => t.id === id) ?? null) },
    orchestrator: { hasActiveRuns: () => false, hub: { broadcast() {} }, ...orchestratorExtra },
    runsDir: "/runs",
    enabled: true,
    intervalMs: 1000,
    usageMax: 0.8,
    readUsage,
    readUsageTelemetryFn,
    launchFn: launchFn ?? vi.fn(async ({ id }) => ({ id })),
    logger,
    quietHours,
    now: () => iso(nowIso)
  });
  return { poller, logger, readUsage, readUsageTelemetryFn };
}
const lines = (logger) => logger.log.mock.calls.map((c) => c[0]).join("\n");

describe("auto-launch poller and quiet hours", () => {
  it("a tick inside the window launches nothing, reads no usage, logs reason and resume time", async () => {
    const launchFn = vi.fn();
    const { poller, logger, readUsage, readUsageTelemetryFn } = makePoller({
      tasks: [task()],
      nowIso: "2026-12-28T02:00:00Z",
      launchFn
    });
    await poller.tick();
    expect(launchFn).not.toHaveBeenCalled();
    expect(readUsage).not.toHaveBeenCalled();
    expect(readUsageTelemetryFn).not.toHaveBeenCalled();
    expect(lines(logger)).toContain("skipped -- quiet hours until 2026-12-28 10:00 Europe/Budapest");
    expect(poller.getStatus().lastResult.reason).toBe("quiet hours until 2026-12-28 10:00 Europe/Budapest");
  });

  it("a restart during quiet hours: the very first tick launches nothing", async () => {
    const launchFn = vi.fn();
    const { poller } = makePoller({ tasks: [task()], nowIso: "2026-12-28T08:59:59.999Z", launchFn });
    await poller.tick();
    expect(launchFn).not.toHaveBeenCalled();
  });

  it("launches at 10:00:00.000 local", async () => {
    const launchFn = vi.fn(async ({ id }) => ({ id }));
    const { poller } = makePoller({ tasks: [task()], nowIso: "2026-12-28T09:00:00.000Z", launchFn });
    await poller.tick();
    expect(launchFn).toHaveBeenCalledTimes(1);
    expect(launchFn.mock.calls[0][0].trigger).toBe(LAUNCH_TRIGGERS.AUTO);
  });

  it("skips an infra card that cannot finish a first attempt before midnight (80 min budget)", async () => {
    const launchFn = vi.fn(async ({ id }) => ({ id }));
    // 22:41 local = 21:41Z: 40 + 40 min ends 00:01 local
    const { poller, logger } = makePoller({ tasks: [task()], nowIso: "2026-12-28T21:41:00Z", launchFn });
    await poller.tick();
    expect(launchFn).not.toHaveBeenCalled();
    expect(lines(logger)).toMatch(/T-0001/);
    expect(lines(logger)).toMatch(/2026-12-29 00:01/);
    expect(lines(logger)).toMatch(/2026-12-29 00:00/);
  });

  it("starts an infra card at 22:39:59 local (ends before midnight)", async () => {
    const launchFn = vi.fn(async ({ id }) => ({ id }));
    const { poller } = makePoller({ tasks: [task()], nowIso: "2026-12-28T21:39:59Z", launchFn });
    await poller.tick();
    expect(launchFn).toHaveBeenCalledTimes(1);
  });

  it("skips an infra card at 22:40:00 local exactly (would end at midnight)", async () => {
    const launchFn = vi.fn(async ({ id }) => ({ id }));
    const { poller } = makePoller({ tasks: [task()], nowIso: "2026-12-28T21:40:00Z", launchFn });
    await poller.tick();
    expect(launchFn).not.toHaveBeenCalled();
  });

  it("an assets card that does not fit is skipped while the infra card behind it starts", async () => {
    const launchFn = vi.fn(async ({ id }) => ({ id }));
    const { poller } = makePoller({
      tasks: [task({ id: "T-0001", agent: "assets", priority: "P0" }), task({ id: "T-0002", agent: "infra" })],
      nowIso: "2026-12-28T20:00:00Z", // 21:00 local: assets needs until 01:40, infra until 22:20
      launchFn
    });
    await poller.tick();
    expect(launchFn).toHaveBeenCalledTimes(1);
    expect(launchFn.mock.calls[0][0].id).toBe("T-0002");
  });

  it("a budget longer than the whole day span is never started and the log says why", async () => {
    const launchFn = vi.fn();
    const { poller, logger } = makePoller({
      tasks: [task({ agent: "assets" })],
      nowIso: "2026-12-28T10:00:00Z",
      launchFn,
      orchestratorExtra: { phaseTimeoutMsFor: () => 15 * HOUR }
    });
    await poller.tick();
    expect(launchFn).not.toHaveBeenCalled();
    expect(lines(logger)).toMatch(/never fit/i);
  });

  it("with the window off a night tick launches as before", async () => {
    const off = parseQuietHours("off", { logger: { warn() {} } });
    const launchFn = vi.fn(async ({ id }) => ({ id }));
    const { poller } = makePoller({ tasks: [task()], nowIso: "2026-12-28T02:00:00Z", launchFn, quietHours: off });
    await poller.tick();
    expect(launchFn).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------- cardLaunch

describe("cardLaunch passes the trigger on", () => {
  const mk = (runCard) => ({
    store: {
      async get(id) {
        return { id, status: "ready", agent: "infra", depends_on: [], body: "" };
      },
      async update(id, p) {
        return { id, ...p };
      }
    },
    hub: { broadcast() {} },
    activeCardIds: new Set(),
    isRunning: () => false,
    hasActiveRuns: () => false,
    runCard
  });

  it("manual launch -> runCard(id, { trigger: 'manual' })", async () => {
    const runCard = vi.fn(async () => {});
    await launchCardRun({
      orchestrator: mk(runCard),
      id: "T-0001",
      logger: { log() {}, error() {} },
      trigger: LAUNCH_TRIGGERS.MANUAL
    });
    expect(runCard).toHaveBeenCalledWith("T-0001", { trigger: "manual" });
  });
});

// ---------------------------------------------------------------- orchestrator

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.pid = 4242;
  child.kill = vi.fn(() => queueMicrotask(() => child.emit("exit", null, "SIGTERM")));
  return child;
}
const ndjson = (e) => Buffer.from(`${JSON.stringify(e)}\n`);
const verdictEvent = (verdict, notes) => ({
  type: "assistant",
  message: { content: [{ type: "text", text: `\`\`\`verdict\n${JSON.stringify({ verdict, notes })}\n\`\`\`` }] }
});

function makeHarness({ startIso, trigger, agent = "infra" }) {
  const tasks = new Map([
    [
      "T-0001",
      {
        id: "T-0001",
        title: "x",
        status: "ready",
        priority: "P1",
        phase: 2,
        agent,
        depends_on: [],
        body: "## Context\nx\n\n## Acceptance\n- [ ] works\n",
        comments: []
      }
    ]
  ]);
  const store = {
    async get(id) {
      return tasks.has(id) ? { ...tasks.get(id) } : null;
    },
    async addComment(id, comments, { patch = {} } = {}) {
      const existing = await this.get(id);
      return this.update(id, { ...patch, comments: [...(existing.comments ?? []), ...[].concat(comments)] });
    },
    async update(id, u) {
      const m = { ...tasks.get(id), ...u, id };
      tasks.set(id, m);
      return { ...m };
    },
    async create(t) {
      tasks.set(t.id, { ...t });
      return { ...t };
    },
    async list() {
      return [...tasks.values()].map((t) => ({ ...t }));
    }
  };
  const clock = { ms: iso(startIso) };
  const children = [];
  const runner = {
    start: vi.fn(async () => {
      const child = fakeChild();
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
    autoCommitCardsOnCreateFromEnv: vi.fn(() => true)
  };
  const orchestrator = new RunOrchestrator({
    store,
    hub: { broadcast: vi.fn() },
    runner,
    git,
    github: {
      checkAvailability: vi.fn(async () => ({ available: false })),
      findExistingPr: vi.fn(async () => null),
      createPr: vi.fn(async () => "u")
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
  const child = async (n) => {
    await vi.waitFor(() => expect(runner.start).toHaveBeenCalledTimes(n));
    return children[n - 1];
  };
  const run = orchestrator.runCard("T-0001", trigger ? { trigger } : undefined);
  return { store, clock, runner, git, child, run };
}

describe("RunOrchestrator and quiet hours", () => {
  it("a retry whose budget would pass midnight stops between phases: card back to ready, work pushed, no FAIL escalation", async () => {
    const h = makeHarness({ startIso: "2026-12-28T20:00:00Z" }); // 21:00 local
    (await h.child(1)).emit("exit", 0, null);
    const reviewer = await h.child(2);
    reviewer.stdout.emit("data", ndjson(verdictEvent("FAIL", "tests red")));
    h.clock.ms = iso("2026-12-28T22:30:00Z"); // 23:30 local -- another 40 min passes midnight
    reviewer.emit("exit", 0, null);
    await h.run;

    expect(h.runner.start).toHaveBeenCalledTimes(2); // no second implementer
    const t = await h.store.get("T-0001");
    expect(t.status).toBe("ready");
    expect(t.body).toMatch(/quiet hours/i);
    expect(t.body).toMatch(/2026-12-29 10:00 Europe\/Budapest/);
    expect(h.git.push).toHaveBeenCalled();
    expect((await h.store.list()).length).toBe(1); // no remediation card
  });

  it("a second phase (reviewer) that would pass midnight is not started", async () => {
    const h = makeHarness({ startIso: "2026-12-28T20:00:00Z" });
    const implementer = await h.child(1);
    h.clock.ms = iso("2026-12-28T22:30:00Z"); // implementer finishes at 23:30 local
    implementer.emit("exit", 0, null);
    await h.run;
    expect(h.runner.start).toHaveBeenCalledTimes(1);
    const t = await h.store.get("T-0001");
    expect(t.status).toBe("ready");
    expect(t.body).toMatch(/quiet hours/i);
  });

  it("a manual run is neither refused nor stopped inside the window", async () => {
    const h = makeHarness({ startIso: "2026-12-28T02:00:00Z", trigger: "manual" });
    (await h.child(1)).emit("exit", 0, null);
    const reviewer = await h.child(2);
    reviewer.stdout.emit("data", ndjson(verdictEvent("PASS", "ok")));
    reviewer.emit("exit", 0, null);
    await h.run;
    expect(h.runner.start).toHaveBeenCalledTimes(2);
  });

  it("an automatic run started inside the window does not spawn an agent", async () => {
    const h = makeHarness({ startIso: "2026-12-28T02:00:00Z" });
    await h.run;
    expect(h.runner.start).not.toHaveBeenCalled();
    expect((await h.store.get("T-0001")).status).toBe("ready");
  });

  describe("the stop goes through the lifecycle's quiet_stop transition", () => {
    const withTarget = async (fn) => {
      globalThis.__quietStopTarget = "blocked"; // a sentinel no hard-coded "ready" would match
      try {
        await fn();
      } finally {
        delete globalThis.__quietStopTarget;
      }
    };

    it("before the planner", () =>
      withTarget(async () => {
        const h = makeHarness({ startIso: "2026-12-28T02:00:00Z", agent: null });
        await h.run;
        expect(h.runner.start).not.toHaveBeenCalled();
        expect((await h.store.get("T-0001")).status).toBe("blocked");
      }));

    it("before the implementer", () =>
      withTarget(async () => {
        const h = makeHarness({ startIso: "2026-12-28T02:00:00Z" });
        await h.run;
        expect((await h.store.get("T-0001")).status).toBe("blocked");
      }));

    it("before a retry", () =>
      withTarget(async () => {
        const h = makeHarness({ startIso: "2026-12-28T20:00:00Z" });
        (await h.child(1)).emit("exit", 0, null);
        const reviewer = await h.child(2);
        reviewer.stdout.emit("data", ndjson(verdictEvent("FAIL", "tests red")));
        h.clock.ms = iso("2026-12-28T22:30:00Z");
        reviewer.emit("exit", 0, null);
        await h.run;
        expect(h.runner.start).toHaveBeenCalledTimes(2);
        expect((await h.store.get("T-0001")).status).toBe("blocked");
      }));

    it("before the reviewer", () =>
      withTarget(async () => {
        const h = makeHarness({ startIso: "2026-12-28T20:00:00Z" });
        const implementer = await h.child(1);
        h.clock.ms = iso("2026-12-28T22:30:00Z");
        implementer.emit("exit", 0, null);
        await h.run;
        expect(h.runner.start).toHaveBeenCalledTimes(1);
        expect((await h.store.get("T-0001")).status).toBe("blocked");
      }));
  });
});
