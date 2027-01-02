import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOrphanReaper } from "../../src/runner/orphanReaper.js";
import { writeRunState, readRunState, clearRunState, runStatePath } from "../../src/runner/runState.js";
import { listScopeProcesses } from "../../src/runner/runScope.js";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import { rmTemp } from "../helpers/rmTemp.js";
import { ORDINARY_BRANCH_GIT } from "../helpers/ordinaryBranchGit.js";
import { recordSignals } from "../helpers/recordSignals.js";

/**
 * T-0525: the orphan reaper ends what is left of a run through the run's own systemd scope.
 * The scope calls (stopRunScope, isScopeActive, listScopeProcesses) are stand-ins here; the run
 * state is the real file.
 */

const UNIT_A = "assembled-run-T-0001-aaaaaaaaaaaa.scope";
const UNIT_B = "assembled-run-T-0001-bbbbbbbbbbbb.scope";
const OLD = () => new Date(Date.now() - 30 * 60_000);

function makeTask(overrides = {}) {
  return { id: "T-0001", title: "Some card", status: "in-progress", body: "## Context\n\nx\n", ...overrides };
}

function makeStore(tasks, events = []) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return {
    async list() {
      return [...byId.values()];
    },
    async update(id, patch) {
      events.push(`update:${patch.status}`);
      const updated = { ...byId.get(id), ...patch };
      byId.set(id, updated);
      return updated;
    },
    _byId: byId
  };
}

/** A scope that behaves like systemd's: SIGTERM ends it unless a member ignores it; SIGKILL always does. */
function fakeScope(units, events = []) {
  const world = new Map(Object.entries(units)); // unit -> { members: number[], ignoresTerm, listable, readable }
  const calls = [];
  return {
    calls,
    world,
    stopRunScope: vi.fn(async (record, { signal = "SIGTERM" } = {}) => {
      calls.push({ unit: record.unit, signal });
      events.push(`stop:${signal}`);
      const s = world.get(record.unit);
      if (!s) return { state: "gone" }; // not loaded at all; an ended scope with an unreadable state is not "gone" to the caller
      if (s.stopFails) return { state: "failed", error: new Error("boom") };
      if (signal === "SIGKILL" || !s.ignoresTerm) {
        s.members = [];
        s.gone = true;
      }
      return { state: "sent" };
    }),
    isScopeActive: vi.fn(async (record) => {
      const s = world.get(record.unit);
      if (!s) return false;
      if (s.readable === false) return null;
      return !s.gone;
    }),
    listScopeProcesses: vi.fn(async (record) => {
      const s = world.get(record.unit);
      if (!s) return [];
      if (s.listable === false) return null;
      if (s.gone) return [];
      return [...s.members];
    })
  };
}

describe("T-0525 the reaper stops what is left of a run through its scope", () => {
  let runsDir;
  beforeEach(async () => {
    runsDir = await fs.mkdtemp(path.join(os.tmpdir(), "reaper-desc-"));
  });
  afterEach(async () => {
    await rmTemp(runsDir);
  });

  async function staleLog(staleMs = 60 * 60_000) {
    const p = path.join(runsDir, "T-0001-x.jsonl");
    await fs.writeFile(p, "{}\n", "utf8");
    const t = new Date(Date.now() - staleMs);
    await fs.utimes(p, t, t);
    return p;
  }

  async function record({ pid = 4242, scope = { unit: UNIT_A }, at = OLD(), log } = {}) {
    const runLogPath = log ?? (await staleLog());
    await writeRunState({ runsDir, taskId: "T-0001", pid, runLogPath, scope, now: () => at });
    return runLogPath;
  }

  function makeReaper({ store, scope, alive = () => false, activeCardIds = new Set(), extra = {} }) {
    const reaper = createOrphanReaper({
      store,
      hub: { broadcast: vi.fn() },
      activeCardIds,
      logger: { log: vi.fn(), error: vi.fn(), warn: vi.fn() },
      enabled: true,
      runsDir,
      graceMs: 0,
      wedgedStaleMs: 45 * 60_000,
      isPidAliveFn: alive,
      stopRunScopeFn: scope?.stopRunScope,
      isScopeActiveFn: scope?.isScopeActive,
      listScopeProcessesFn: scope?.listScopeProcesses,
      delayFn: async () => {},
      ...extra
    });
    return reaper;
  }

  it("a dead claude with a living child: stops the scope first, then sets the card to blocked", async () => {
    const events = [];
    const store = makeStore([makeTask()], events);
    const scope = fakeScope({ [UNIT_A]: { members: [5001] } }, events);
    await record();
    const reaper = makeReaper({ store, scope });

    const reaped = await reaper.sweepOnce();

    expect(reaped).toEqual(["T-0001"]);
    expect(events).toEqual(["stop:SIGTERM", "update:blocked"]);
    expect(store._byId.get("T-0001").status).toBe("blocked");
    expect(await readRunState({ runsDir, taskId: "T-0001" })).toBeNull();
  });

  it("a child that ignores SIGTERM: SIGKILL goes to the scope after the grace period although claude is gone", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({ [UNIT_A]: { members: [5001], ignoresTerm: true } });
    await record();
    const delayFn = vi.fn(async () => {});
    const reaper = makeReaper({ store, scope, extra: { delayFn } });

    await reaper.sweepOnce();

    expect(scope.calls.map((c) => c.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(delayFn).toHaveBeenCalled();
    expect(store._byId.get("T-0001").status).toBe("blocked");
    expect(store._byId.get("T-0001").body).not.toMatch(/could not be/i);
  });

  it("a scope that is already gone is no error and no signal; the card is released as before", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({});
    await record();
    const reaper = makeReaper({ store, scope });

    expect(await reaper.sweepOnce()).toEqual(["T-0001"]);
    expect(scope.stopRunScope).not.toHaveBeenCalled();
    expect(store._byId.get("T-0001").status).toBe("blocked");
  });

  it("an unreadable scope: a sent signal proves nothing, the card is blocked with a note naming the scope and that the list could not be read", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({ [UNIT_A]: { members: [5001], readable: false, listable: false } });
    await record();
    const reaper = makeReaper({ store, scope });

    await reaper.sweepOnce();

    const task = store._byId.get("T-0001");
    expect(task.status).toBe("blocked");
    expect(task.body).toContain(UNIT_A);
    expect(task.body).toMatch(/could not be read/i);
    expect(scope.calls.map((c) => c.signal)).toEqual(["SIGTERM", "SIGKILL"]);
  });

  it("a scope that survives SIGKILL: the note names the scope and the processes it could list", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({ [UNIT_A]: { members: [5001, 5002], ignoresTerm: true } });
    scope.stopRunScope.mockImplementation(async (record, { signal }) => {
      scope.calls.push({ unit: record.unit, signal });
      return { state: "sent" }; // never ends
    });
    await record();
    const reaper = makeReaper({ store, scope });

    await reaper.sweepOnce();

    const task = store._byId.get("T-0001");
    expect(task.status).toBe("blocked");
    expect(task.body).toContain(UNIT_A);
    expect(task.body).toContain("5001");
    expect(task.body).toContain("5002");
  });

  it("a living process id that is not in the scope is another program's: not taken over, not signalled", async () => {
    const store = makeStore([makeTask()]);
    const activeCardIds = new Set();
    const scope = fakeScope({ [UNIT_A]: { members: [7777] } });
    await record({ pid: 4242 });
    const signals = recordSignals();
    const reaper = makeReaper({ store, scope, activeCardIds, alive: (pid) => pid === 4242 });

    await reaper.sweepOnce();

    expect(activeCardIds.has("T-0001")).toBe(false);
    expect(signals.sent).toEqual([]);
    for (const c of scope.calls) expect(c.unit).toBe(UNIT_A);
    expect(store._byId.get("T-0001").status).toBe("blocked");
  });

  it("a living process id whose scope cannot be read is neither taken over nor signalled while the heartbeat is fresh", async () => {
    const store = makeStore([makeTask()]);
    const activeCardIds = new Set();
    const scope = fakeScope({ [UNIT_A]: { members: [4242], listable: false, readable: false } });
    await record({ at: new Date() });
    const reaper = makeReaper({ store, scope, activeCardIds, alive: () => true });

    const reaped = await reaper.sweepOnce();

    expect(reaped).toEqual([]);
    expect(activeCardIds.has("T-0001")).toBe(false);
    expect(scope.stopRunScope).not.toHaveBeenCalled();
    expect(store._byId.get("T-0001").status).toBe("in-progress");
  });

  it("... and once the heartbeat and log are stale and it is still unknown, the card is blocked with a note, still without a signal", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({ [UNIT_A]: { members: [4242], listable: false, readable: false } });
    await record();
    const reaper = makeReaper({ store, scope, alive: () => true });

    await reaper.sweepOnce();

    const task = store._byId.get("T-0001");
    expect(scope.stopRunScope).not.toHaveBeenCalled();
    expect(task.status).toBe("blocked");
    expect(task.body).toContain(UNIT_A);
    expect(task.body).toContain("4242");
  });

  it("a healthy run whose claude survived a restart (pid in its scope, fresh log) is taken over, not stopped", async () => {
    const store = makeStore([makeTask()]);
    const activeCardIds = new Set();
    const scope = fakeScope({ [UNIT_A]: { members: [4242, 5001] } });
    await record({ log: await staleLog(1000) });
    const reaper = makeReaper({ store, scope, activeCardIds, alive: (pid) => pid === 4242 });

    expect(await reaper.reapOnStartup()).toEqual([]);
    expect(activeCardIds.has("T-0001")).toBe(true);
    expect(scope.stopRunScope).not.toHaveBeenCalled();
  });

  it("a wedged run with a scope: stops the scope; the card status stays with the orchestrator when it owns the run", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({ [UNIT_A]: { members: [4242, 5001] } });
    await record();
    const activeCardIds = new Set(["T-0001"]);
    const reaper = makeReaper({ store, scope, activeCardIds, alive: (pid) => pid === 4242 });

    const reaped = await reaper.sweepOnce();

    expect(reaped).toEqual([]);
    expect(scope.calls[0]).toEqual({ unit: UNIT_A, signal: "SIGTERM" });
    expect(store._byId.get("T-0001").status).toBe("in-progress");
  });

  it("a phase that changes before the stop: the clean-up is given up, the newer phase's scope is never signalled", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({ [UNIT_A]: { members: [5001], ignoresTerm: true }, [UNIT_B]: { members: [6001] } });
    await record();
    const delayFn = vi.fn(async () => {
      // a new phase begins during the grace period
      await writeRunState({ runsDir, taskId: "T-0001", pid: 9999, runLogPath: path.join(runsDir, "T-0001-y.jsonl"), scope: { unit: UNIT_B }, now: () => new Date() });
    });
    const reaper = makeReaper({ store, scope, extra: { delayFn } });

    const reaped = await reaper.sweepOnce();

    expect(reaped).toEqual([]);
    expect(scope.calls.every((c) => c.unit === UNIT_A)).toBe(true);
    expect(scope.calls.map((c) => c.signal)).not.toContain("SIGKILL");
    expect(store._byId.get("T-0001").status).toBe("in-progress");
    expect((await readRunState({ runsDir, taskId: "T-0001" })).scope).toEqual({ unit: UNIT_B });
  });

  it("during the stop the card counts as active, which is what keeps the orchestrator from starting a run on it", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({ [UNIT_A]: { members: [5001] } });
    await record();
    const activeCardIds = new Set();
    let activeDuringStop = null;
    const reaper = makeReaper({ store, scope, activeCardIds });
    scope.stopRunScope.mockImplementationOnce(async (r) => {
      scope.calls.push({ unit: r.unit, signal: "SIGTERM" });
      scope.world.get(r.unit).gone = true;
      activeDuringStop = activeCardIds.has("T-0001");
      return { state: "sent" };
    });

    expect(await reaper.sweepOnce()).toEqual(["T-0001"]);
    expect(activeDuringStop).toBe(true);
    expect(activeCardIds.has("T-0001")).toBe(false);
  });

  it("a run without a scope: nothing is signalled, the card is blocked with a note naming the pid", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({});
    await record({ scope: null });
    const signals = recordSignals();
    const reaper = makeReaper({ store, scope, alive: (pid) => pid === 4242 });

    await reaper.sweepOnce();

    const task = store._byId.get("T-0001");
    expect(signals.sent).toEqual([]);
    expect(scope.stopRunScope).not.toHaveBeenCalled();
    expect(task.status).toBe("blocked");
    expect(task.body).toContain("4242");
    expect(task.body).toMatch(/could not safely be stopped/i);
  });

  it("a run state from before this change has no scope: it is readable and allows no signal", async () => {
    const runLogPath = await staleLog();
    await fs.writeFile(runStatePath(runsDir, "T-0001"), JSON.stringify({ pid: 4242, runLogPath, updatedAt: OLD().toISOString() }));
    expect((await readRunState({ runsDir, taskId: "T-0001" })).pid).toBe(4242);
    const store = makeStore([makeTask()]);
    const scope = fakeScope({});
    const signals = recordSignals();
    const reaper = makeReaper({ store, scope, alive: (pid) => pid === 4242 });

    await reaper.sweepOnce();

    expect(signals.sent).toEqual([]);
    expect(scope.stopRunScope).not.toHaveBeenCalled();
  });

  describe("a taken-over run (no runCard of this process finishes it)", () => {
    /** Healthy at startup, so the reaper takes it over; then its log goes quiet. */
    async function takenOver({ scope = { unit: UNIT_A }, world, extra = {} }) {
      const store = makeStore([makeTask()]);
      const activeCardIds = new Set();
      const log = await staleLog(1000);
      await record({ scope, log });
      const reaper = makeReaper({ store, scope: world, activeCardIds, alive: (pid) => pid === 4242, extra });
      await reaper.reapOnStartup();
      expect(activeCardIds.has("T-0001")).toBe(true);
      return { store, activeCardIds, reaper, quietFor: (ms) => fs.utimes(log, new Date(Date.now() - ms), new Date(Date.now() - ms)) };
    }

    it("wedged, without a scope: blocked with the note, released, nothing signalled", async () => {
      const world = fakeScope({});
      const { store, activeCardIds, reaper, quietFor } = await takenOver({ scope: null, world });
      await quietFor(60 * 60_000);

      expect(await reaper.sweepOnce()).toEqual(["T-0001"]);

      expect(world.stopRunScope).not.toHaveBeenCalled();
      expect(activeCardIds.has("T-0001")).toBe(false);
      expect(store._byId.get("T-0001").status).toBe("blocked");
      expect(store._byId.get("T-0001").body).toMatch(/4242.*could not safely be stopped/is);
    });

    it("wedged, with a scope that does not end: blocked with the note that names it, released", async () => {
      const world = fakeScope({ [UNIT_A]: { members: [4242, 5001] } });
      world.stopRunScope.mockImplementation(async () => ({ state: "sent" }));
      const { store, activeCardIds, reaper, quietFor } = await takenOver({ world });
      await quietFor(60 * 60_000);

      expect(await reaper.sweepOnce()).toEqual(["T-0001"]);

      expect(activeCardIds.has("T-0001")).toBe(false);
      expect(store._byId.get("T-0001").status).toBe("blocked");
      expect(store._byId.get("T-0001").body).toContain(UNIT_A);
    });

    it("quiet for some minutes, and one look at its scope fails: left alone, still taken over", async () => {
      const world = fakeScope({ [UNIT_A]: { members: [4242] } });
      const { store, activeCardIds, reaper, quietFor } = await takenOver({ world });
      await quietFor(5 * 60_000);
      world.listScopeProcesses.mockResolvedValueOnce(null);

      expect(await reaper.sweepOnce()).toEqual([]);

      expect(world.stopRunScope).not.toHaveBeenCalled();
      expect(activeCardIds.has("T-0001")).toBe(true);
      expect(store._byId.get("T-0001").status).toBe("in-progress");
    });

    it("its scope stays unreadable until the time limit: blocked with the note, released, no signal", async () => {
      const world = fakeScope({ [UNIT_A]: { members: [4242] } });
      const { store, activeCardIds, reaper, quietFor } = await takenOver({ world });
      await quietFor(5 * 60_000);
      world.listScopeProcesses.mockResolvedValue(null);

      expect(await reaper.sweepOnce()).toEqual(["T-0001"]);

      expect(world.stopRunScope).not.toHaveBeenCalled();
      expect(world.listScopeProcesses.mock.calls.length).toBeGreaterThan(2);
      expect(activeCardIds.has("T-0001")).toBe(false);
      expect(store._byId.get("T-0001").body).toContain(UNIT_A);
    });
  });

  it("slow systemd calls count towards the time limit", async () => {
    let clock = Date.now();
    const store = makeStore([makeTask()]);
    const scope = fakeScope({ [UNIT_A]: { members: [5001], readable: false, listable: false } });
    const look = scope.isScopeActive.getMockImplementation();
    scope.isScopeActive.mockImplementation(async (r, { timeoutMs = 3000 } = {}) => {
      clock += timeoutMs;
      return look(r);
    });
    await record();
    const reaper = makeReaper({ store, scope, extra: { now: () => clock, delayFn: async (ms) => void (clock += ms) } });
    const before = clock;

    expect(await reaper.sweepOnce()).toEqual(["T-0001"]);

    expect(clock - before).toBeLessThanOrEqual(3000 + 20_000); // one look before, then twice 10 s
  });

  it("a card edited while its scope is being stopped keeps the edit, and one that was moved is not touched", async () => {
    for (const patch of [{ body: "## Context\n\nedited\n" }, { status: "ready" }]) {
      const store = makeStore([makeTask()]);
      store.get = async (id) => store._byId.get(id) ?? null;
      const scope = fakeScope({ [UNIT_A]: { members: [5001] } });
      await record();
      const reaper = makeReaper({ store, scope, extra: { delayFn: async () => {} } });
      const stop = scope.stopRunScope.getMockImplementation();
      scope.stopRunScope.mockImplementation(async (...a) => {
        store._byId.set("T-0001", { ...store._byId.get("T-0001"), ...patch });
        return stop(...a);
      });

      await reaper.sweepOnce();

      if (patch.body) expect(store._byId.get("T-0001").body).toContain("edited");
      expect(store._byId.get("T-0001").status).toBe(patch.status ?? "blocked");
    }
  });

  it("the timer starts no second sweep while one is still stopping a scope", async () => {
    const store = makeStore([makeTask()]);
    const list = vi.spyOn(store, "list");
    let end;
    const scope = fakeScope({ [UNIT_A]: { members: [5001] } });
    scope.isScopeActive.mockImplementation(() => new Promise((resolve) => (end = () => resolve(false))));
    await record();
    const reaper = makeReaper({ store, scope, extra: { intervalMs: 5 } });
    reaper.start();
    try {
      await vi.waitFor(() => expect(scope.isScopeActive).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      reaper.stop();
      end();
    }
  });

  it("a run that shows life again while its scope is looked at once more is left alone", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({ [UNIT_A]: { members: [4242], listable: false, readable: false } });
    const log = await record();
    const delayFn = vi.fn(async () => {
      await fs.utimes(log, new Date(), new Date());
    });
    const reaper = makeReaper({ store, scope, alive: () => true, extra: { delayFn } });

    expect(await reaper.sweepOnce()).toEqual([]);

    expect(store._byId.get("T-0001").status).toBe("in-progress");
    expect(scope.stopRunScope).not.toHaveBeenCalled();
  });

  it("a card the orchestrator claims while its scope is looked at is not taken over by the reaper", async () => {
    const store = makeStore([makeTask()]);
    const scope = fakeScope({ [UNIT_A]: { members: [4242] } });
    const log = await record({ log: await staleLog(1000) });
    const activeCardIds = new Set();
    let pid = true;
    const reaper = makeReaper({ store, scope, activeCardIds, alive: () => pid });
    scope.listScopeProcesses.mockImplementationOnce(async () => {
      activeCardIds.add("T-0001");
      return [4242];
    });
    await reaper.sweepOnce();
    pid = false; // the phase's claude has ended, the orchestrator is between two phases
    await fs.utimes(log, OLD(), OLD());

    expect(await reaper.sweepOnce()).toEqual([]);

    expect(activeCardIds.has("T-0001")).toBe(true);
    expect(store._byId.get("T-0001").status).toBe("in-progress");
  });

  describe("a new phase is recorded late in the clean-up", () => {
    const newPhase = () => writeRunState({ runsDir, taskId: "T-0001", pid: 9999, runLogPath: path.join(runsDir, "T-0001-y.jsonl"), scope: { unit: UNIT_B } });
    const scopeNow = async () => (await readRunState({ runsDir, taskId: "T-0001" }))?.scope;

    it.each([["with", true], ["without", false]])("while the card is read again, %s an earlier record: the card is not blocked", async (_label, recorded) => {
      const store = makeStore([makeTask()]);
      store.get = async (id) => {
        await newPhase();
        return store._byId.get(id);
      };
      if (recorded) await record();
      const reaper = makeReaper({ store, scope: fakeScope({}) });

      expect(await reaper.sweepOnce()).toEqual([]);

      expect(store._byId.get("T-0001").status).toBe("in-progress");
      expect(await scopeNow()).toEqual({ unit: UNIT_B });
    });

    it("while the card is written: the new record is not cleared", async () => {
      const store = makeStore([makeTask()]);
      const update = store.update;
      store.update = async (...a) => {
        await newPhase();
        return update(...a);
      };
      await record();
      const reaper = makeReaper({ store, scope: fakeScope({}) });

      await reaper.sweepOnce();

      expect(await scopeNow()).toEqual({ unit: UNIT_B });
    });
  });

  it("a taken-over card that was moved during the stop no longer counts as an active run", async () => {
    const store = makeStore([makeTask()]);
    store.get = async (id) => store._byId.get(id) ?? null;
    const scope = fakeScope({ [UNIT_A]: { members: [4242] } });
    const log = await record({ log: await staleLog(1000) });
    const activeCardIds = new Set();
    const reaper = makeReaper({ store, scope, activeCardIds, alive: () => true });
    await reaper.reapOnStartup();
    await fs.utimes(log, OLD(), new Date(Date.now() - 60 * 60_000));
    const stop = scope.stopRunScope.getMockImplementation();
    scope.stopRunScope.mockImplementation(async (...a) => {
      store._byId.set("T-0001", { ...store._byId.get("T-0001"), status: "ready" });
      await stop(...a);
      scope.isScopeActive.mockResolvedValue(null); // no later look succeeds
      return { state: "gone" };
    });

    await reaper.sweepOnce();

    expect(store._byId.get("T-0001").status).toBe("ready");
    expect(activeCardIds.has("T-0001")).toBe(false);
  });

  it("a record without a process id and without a scope: the note says so", async () => {
    const store = makeStore([makeTask()]);
    await record({ pid: null, scope: null });
    await makeReaper({ store, scope: fakeScope({}) }).sweepOnce();
    expect(store._byId.get("T-0001").status).toBe("blocked");
    expect(store._byId.get("T-0001").body).toMatch(/no recorded process id.*could not safely be stopped/is);
  });

  it("a second call during a sweep joins it, also after stop() and start()", async () => {
    const store = makeStore([makeTask()]);
    const list = vi.spyOn(store, "list");
    let end;
    const scope = fakeScope({ [UNIT_A]: { members: [5001] } });
    scope.isScopeActive.mockImplementation(() => new Promise((resolve) => (end = () => resolve(false))));
    await record();
    const reaper = makeReaper({ store, scope, extra: { intervalMs: 5 } });
    const first = reaper.sweepOnce();
    await vi.waitFor(() => expect(scope.isScopeActive).toHaveBeenCalled());
    reaper.start();
    reaper.stop();
    reaper.start();
    await new Promise((resolve) => setTimeout(resolve, 40));
    reaper.stop();
    const second = reaper.sweepOnce();
    end();
    expect(await first).toEqual(["T-0001"]);
    expect(await second).toEqual(["T-0001"]);
    expect(list).toHaveBeenCalledTimes(1);
  });
});

describe("T-0525 the run state records the scope and is written in order", () => {
  let runsDir;
  beforeEach(async () => {
    runsDir = await fs.mkdtemp(path.join(os.tmpdir(), "runstate-scope-"));
  });
  afterEach(async () => {
    await rmTemp(runsDir);
  });
  const base = () => ({ runsDir, taskId: "T-0001", pid: 1, runLogPath: "/x.jsonl" });

  it("stores the scope, and null when there is none", async () => {
    await writeRunState({ ...base(), scope: { unit: UNIT_A } });
    expect((await readRunState({ runsDir, taskId: "T-0001" })).scope).toEqual({ unit: UNIT_A });
    await writeRunState({ ...base() });
    expect((await readRunState({ runsDir, taskId: "T-0001" })).scope).toBeNull();
  });

  it("a write whose guard says it is outdated changes nothing (a late heartbeat of an older phase)", async () => {
    await writeRunState({ ...base(), scope: { unit: UNIT_B } });
    await writeRunState({ ...base(), scope: { unit: UNIT_A }, guard: () => false });
    expect((await readRunState({ runsDir, taskId: "T-0001" })).scope).toEqual({ unit: UNIT_B });
  });

  it("a guarded heartbeat queued before a clear cannot bring the cleared state back", async () => {
    const pending = [
      writeRunState({ ...base(), scope: { unit: UNIT_A } }),
      clearRunState({ runsDir, taskId: "T-0001" }),
      writeRunState({ ...base(), scope: { unit: UNIT_A }, guard: () => false })
    ];
    await Promise.all(pending);
    expect(await readRunState({ runsDir, taskId: "T-0001" })).toBeNull();
  });

  it("writes run in the order they were issued", async () => {
    const all = [];
    for (let i = 1; i <= 20; i++) all.push(writeRunState({ ...base(), pid: i }));
    await Promise.all(all);
    expect((await readRunState({ runsDir, taskId: "T-0001" })).pid).toBe(20);
  });

  it("a reader never sees a partly written file, and no temporary file is left", async () => {
    await writeRunState({ ...base(), pid: 0 });
    const writes = [];
    for (let i = 1; i <= 40; i++) writes.push(writeRunState({ ...base(), pid: i, scope: { unit: UNIT_A } }));
    let nulls = 0;
    for (let i = 0; i < 40; i++) {
      if ((await readRunState({ runsDir, taskId: "T-0001" })) === null) nulls++;
    }
    await Promise.all(writes);
    expect(nulls).toBe(0);
    expect(await fs.readdir(runsDir)).toEqual(["T-0001.runstate.json"]);
  });
});

describe("T-0525 listScopeProcesses", () => {
  it("lists the pids in the scope's cgroup, with its own time limit", async () => {
    const execFileFn = vi.fn(async () => ({ stdout: "ControlGroup=/user.slice/x/assembled.scope\n" }));
    const readFileFn = vi.fn(async (p) => {
      expect(p).toBe("/sys/fs/cgroup/user.slice/x/assembled.scope/cgroup.procs");
      return "11\n22\n";
    });
    expect(await listScopeProcesses({ unit: UNIT_A }, { execFileFn, readFileFn })).toEqual([11, 22]);
    expect(execFileFn.mock.calls[0][2].timeout).toBeGreaterThan(0);
  });

  it("is null when the list cannot be read, and [] for a scope without a cgroup", async () => {
    const boom = vi.fn(async () => {
      throw new Error("no bus");
    });
    expect(await listScopeProcesses({ unit: UNIT_A }, { execFileFn: boom })).toBeNull();
    expect(await listScopeProcesses({ unit: "bad" }, {})).toBeNull();
    const none = vi.fn(async () => ({ stdout: "ControlGroup=\n" }));
    expect(await listScopeProcesses({ unit: UNIT_A }, { execFileFn: none })).toEqual([]);
  });

  it("never waits longer than its limit", async () => {
    const hang = vi.fn(() => new Promise(() => {}));
    expect(await listScopeProcesses({ unit: UNIT_A }, { execFileFn: hang, timeoutMs: 20 })).toBeNull();
  });
});

describe("T-0525 the orchestrator records the scope in every write", () => {
  function fakeChild() {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.pid = 4242;
    child.kill = vi.fn(() => queueMicrotask(() => child.emit("exit", null, "SIGTERM")));
    return child;
  }

  it("the phase write and the heartbeats carry the scope; a heartbeat is outdated once the run has ended", async () => {
    const tasks = new Map([["T-0001", { id: "T-0001", title: "t", status: "ready", priority: "P1", phase: 2, agent: "infra", depends_on: [], created: "2026-08-01", body: "## Context\nx\n\n## Acceptance\n- [ ] works\n" }]]);
    const store = {
      tasks,
      get: async (id) => ({ ...tasks.get(id) }),
      addComment: async function (id, c, { patch = {} } = {}) {
        return this.update(id, { ...patch, comments: [...(tasks.get(id).comments ?? []), ...[].concat(c)] });
      },
      update: async (id, u) => {
        const m = { ...tasks.get(id), ...u, id };
        tasks.set(id, m);
        return { ...m };
      }
    };
    const children = [];
    const runner = {
      start: vi.fn(async () => {
        const child = fakeChild();
        children.push(child);
        return { runId: "run", child, scope: { unit: UNIT_A } };
      }),
      kill: vi.fn((run) => run.child.kill())
    };
    const writeRunStateFn = vi.fn(async () => {});
    const git = {
      addWorktree: vi.fn(async () => {}),
      removeWorktree: vi.fn(async () => {}),
      diffNames: vi.fn(async () => ["tools/board/src/x.js"]),
      ...ORDINARY_BRANCH_GIT,
      commitAll: vi.fn(async () => true),
      push: vi.fn(async () => {}),
      getHeadCommit: vi.fn(async () => "abc"),
      copyBoardNodeModules: vi.fn(async () => {}),
      commitTaskFile: vi.fn(async () => true),
      autoCommitCardsOnCreateFromEnv: vi.fn(() => true),
      fetch: vi.fn(async () => {}),
      mergeDevelop: vi.fn(async () => ({ conflicted: false, changed: false })),
      mergeStatus: vi.fn(async () => []),
      hasUncommittedChanges: vi.fn(async () => false)
    };
    const orchestrator = new RunOrchestrator({
      store,
      hub: { broadcast: vi.fn() },
      runner,
      git,
      github: { checkAvailability: vi.fn(async () => ({ available: false, reason: "not-installed" })) },
      repoRoot: "/repo",
      worktreesDir: "/repo/worktrees",
      runsDir: "/repo/tasks/.runs",
      agentsDir: "/repo/.claude/agents",
      rulesDir: "/repo/.claude/rules",
      loadAgentDefFn: () => ({ name: "infra", model: "sonnet", body: "# infra" }),
      loadRulesFn: () => [{ name: "conduct", paths: ["**"], body: "TDD." }],
      resolveAllowedToolsFn: () => ["Read"],
      createRunLogFn: vi.fn(async () => ({ events: [], async append() {}, close: vi.fn(async () => {}), path: "/repo/tasks/.runs/T-0001-x.jsonl" })),
      crossCheckVerdictFn: ({ verdict }) => verdict,
      readVerdictEntriesFn: async () => [],
      appendVerdictEntryFn: async () => {},
      ensureExecutionIdFn: vi.fn(async () => "exec"),
      clearExecutionIdFn: vi.fn(async () => {}),
      writeRunStateFn,
      clearRunStateFn: vi.fn(async () => {}),
      heartbeatIntervalMs: 5
    });

    const p = orchestrator.runCard("T-0001");
    await vi.waitFor(() => expect(runner.start).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(writeRunStateFn.mock.calls.length).toBeGreaterThan(3), { timeout: 2000 });
    const withChild = writeRunStateFn.mock.calls.map((c) => c[0]).filter((c) => c.pid === 4242);
    expect(withChild.length).toBeGreaterThan(2); // the phase write and heartbeats
    for (const call of withChild) {
      expect(call.scope).toEqual({ unit: UNIT_A });
      expect(call.guard()).toBe(true);
    }
    children[0].emit("exit", 1, null);
    await p;
    for (const call of withChild) expect(call.guard()).toBe(false);
  });
});
