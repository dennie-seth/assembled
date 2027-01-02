import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOrphanReaper } from "../../src/runner/orphanReaper.js";
import { writeRunState, readRunState } from "../../src/runner/runState.js";
import { createRunAwareTaskStore } from "../../src/lib/runAwareTaskStore.js";
import { FsTaskStore } from "../../src/lib/fsTaskStore.js";
import { DbTaskStore } from "../../src/lib/db/dbTaskStore.js";
import { openDb } from "../../src/lib/db/connection.js";
import { launchCardRun } from "../../src/runner/cardLaunch.js";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import { startBoardServer } from "../../src/server/boardServer.js";
import { recordSignals } from "../helpers/recordSignals.js";
import { rmTemp } from "../helpers/rmTemp.js";

/**
 * T-0525: the reaper as boardServer.js wires it: the real stores behind the real
 * createRunAwareTaskStore, and the `activeCardIds` of a real RunOrchestrator. Only the systemd calls
 * are stand-ins. The last part starts the real server and looks at what it hands the reaper.
 */

const handedToReaper = vi.hoisted(() => []);
vi.mock("../../src/runner/orphanReaper.js", async (importActual) => {
  const actual = await importActual();
  return {
    ...actual,
    createOrphanReaper: (options) => {
      handedToReaper.push(options);
      return actual.createOrphanReaper(options);
    }
  };
});

const ID = "T-0001";
const UNIT = "assembled-run-T-0001-aaaaaaaaaaaa.scope";
const NEXT_UNIT = "assembled-run-T-0001-bbbbbbbbbbbb.scope";
const PID = 4242;
const HOUR = 60 * 60_000;
const MINUTE = 60_000;

const card = (over = {}) => ({
  id: ID,
  title: "Some card",
  status: "in-progress",
  priority: "P1",
  phase: 1,
  agent: "infra",
  depends_on: [],
  created: "2027-01-02",
  body: "## Context\n\nx\n",
  ...over
});

let dir;
let runsDir;
let log;
let closers;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "reaper-wiring-"));
  runsDir = path.join(dir, ".runs");
  await fs.mkdir(runsDir);
  log = path.join(runsDir, `${ID}-x.jsonl`);
  closers = [];
});
afterEach(async () => {
  for (const close of closers) await close();
  await rmTemp(dir);
});

const quietFor = (ms) => fs.utimes(log, new Date(Date.now() - ms), new Date(Date.now() - ms));

async function recordRun({ unit = UNIT, pid = PID, quietMs = 1000 } = {}) {
  await fs.writeFile(log, "{}\n");
  await quietFor(quietMs);
  await writeRunState({ runsDir, taskId: ID, pid, runLogPath: log, scope: unit && { unit }, now: () => new Date(Date.now() - HOUR) });
}

function makeRawStore(kind) {
  if (kind === "fs") return new FsTaskStore(dir);
  const db = openDb(path.join(dir, "board.db"));
  closers.push(() => db.close());
  return new DbTaskStore(db);
}

/** The scope: `gone` once it ended, `readable: false` while systemd does not answer. */
function makeScope(over = {}) {
  const scope = { gone: false, readable: true, endsOn: "SIGTERM", stops: [], ...over };
  scope.fns = {
    isScopeActiveFn: async () => (scope.readable ? !scope.gone : null),
    listScopeProcessesFn: async () => (scope.readable && (scope.onList?.() ?? true) ? (scope.gone ? [] : [PID]) : null),
    stopRunScopeFn: async (_record, { signal }) => {
      scope.stops.push(signal);
      await scope.onStop?.();
      if (signal === scope.endsOn) scope.gone = true;
      return { state: "sent" };
    }
  };
  return scope;
}

describe.each(["fs", "db"])("T-0525 the reaper behind the server's guarded store (%s)", (kind) => {
  async function setUp({ scope = makeScope(), task = {}, unit = UNIT, extra = {} } = {}) {
    const raw = makeRawStore(kind);
    await raw.create(card(task));
    const orchestrator = new RunOrchestrator({
      store: raw,
      hub: { broadcast: vi.fn() },
      runner: {},
      repoRoot: dir,
      worktreesDir: path.join(dir, "worktrees"),
      runsDir
    });
    const { activeCardIds } = orchestrator;
    const guarded = createRunAwareTaskStore({ store: raw, isRunLive: (id) => reaper.orchestratorOwns(id) });
    const logger = { log: vi.fn(), error: vi.fn(), warn: vi.fn() };
    const world = { alive: true };
    const reaper = createOrphanReaper({
      store: guarded,
      hub: { broadcast: vi.fn() },
      activeCardIds,
      logger,
      enabled: true,
      runsDir,
      graceMs: 0,
      taskStoreKind: "db", // no commits of card files here
      isPidAliveFn: (pid) => pid === PID && world.alive,
      delayFn: async () => {},
      ...scope.fns,
      ...extra
    });
    await recordRun({ unit });
    return { raw, orchestrator, activeCardIds, logger, world, reaper, scope };
  }

  async function takenOver(options) {
    const t = await setUp(options);
    expect(await t.reaper.reapOnStartup()).toEqual([]);
    expect([...t.activeCardIds]).toEqual([ID]);
    return t;
  }

  it.each([
    ["has died, its scope still there", { dies: true }],
    ["has died, no scope recorded", { dies: true, unit: null }],
    ["is wedged", {}],
    ["is wedged and its scope does not end", { endsOn: null }],
    ["cannot be read any more", { readable: false }]
  ])("a taken-over run that %s: blocked, and no longer active", async (_label, { dies = false, unit = UNIT, endsOn = "SIGTERM", readable = true }) => {
    const t = await takenOver({ unit, scope: makeScope({ endsOn }) });
    t.world.alive = !dies;
    t.scope.readable = readable;
    await quietFor(HOUR);

    expect(await t.reaper.sweepOnce()).toEqual([ID]);

    const after = await t.raw.get(ID);
    expect(after.status).toBe("blocked");
    expect(after.body).toMatch(/## Recovered/);
    expect([...t.activeCardIds]).toEqual([]);
    expect(await readRunState({ runsDir, taskId: ID })).toBeNull();
  });

  it("a write that fails leaves the run counted as active, the other cards are still looked at, and the next sweep finishes it", async () => {
    const t = await takenOver();
    await t.raw.create(card({ id: "T-0002" }));
    t.world.alive = false;
    await quietFor(HOUR);
    const update = t.raw.update.bind(t.raw);
    let failures = 1;
    t.raw.update = async (id, ...rest) => {
      if (id === ID && failures-- > 0) throw new Error("disk full");
      return update(id, ...rest);
    };

    expect(await t.reaper.sweepOnce()).toEqual(["T-0002"]);
    expect((await t.raw.get(ID)).status).toBe("in-progress");
    expect([...t.activeCardIds]).toEqual([ID]);
    expect(await readRunState({ runsDir, taskId: ID })).not.toBeNull();
    expect(t.logger.error).toHaveBeenCalledWith(expect.stringContaining("disk full"));

    expect(await t.reaper.sweepOnce()).toEqual([ID]);
    expect([...t.activeCardIds]).toEqual([]);
  });

  /** Runs `change` between the reaper's read of the card and its write, `times` times. */
  function changeBeforeWrite(t, change, times = 1) {
    const update = t.raw.update.bind(t.raw);
    let writes = 0;
    t.raw.update = async (id, patch, options) => {
      if (patch.status === "blocked" && writes++ < times) await change(update, writes);
      return update(id, patch, options);
    };
    return () => writes;
  }

  it("an edit made just before the write is kept, and the card is blocked", async () => {
    const t = await takenOver();
    t.world.alive = false;
    await quietFor(HOUR);
    changeBeforeWrite(t, (update) => update(ID, { body: "## Context\n\nedited\n" }));

    expect(await t.reaper.sweepOnce()).toEqual([ID]);

    const after = await t.raw.get(ID);
    expect(after.status).toBe("blocked");
    expect(after.body).toMatch(/edited[\s\S]*## Recovered/);
    expect([...t.activeCardIds]).toEqual([]);
  });

  it("a move made just before the write is kept, and the run is no longer active", async () => {
    const t = await takenOver();
    t.world.alive = false;
    await quietFor(HOUR);
    changeBeforeWrite(t, (update) => update(ID, { status: "review" }));

    expect(await t.reaper.sweepOnce()).toEqual([]);

    const after = await t.raw.get(ID);
    expect(after.status).toBe("review");
    expect(after.body).not.toMatch(/Recovered/);
    expect([...t.activeCardIds]).toEqual([]);
  });

  it("a card that changes before every write is left to the next sweep, still counted as active", async () => {
    const t = await takenOver();
    t.world.alive = false;
    await quietFor(HOUR);
    const writes = changeBeforeWrite(t, (update, n) => update(ID, { body: `## Context\n\nedit ${n}\n` }), 3);

    expect(await t.reaper.sweepOnce()).toEqual([]);
    expect(writes()).toBe(3);
    expect((await t.raw.get(ID)).status).toBe("in-progress");
    expect([...t.activeCardIds]).toEqual([ID]);

    expect(await t.reaper.sweepOnce()).toEqual([ID]);
  });

  describe("no run can start on a card while the reaper cleans up after its last one", () => {
    /** Tries to start the card; what comes back is looked at after the sweep, outside the reaper's own catch. */
    const tryToRun = (t) => t.orchestrator.runCard(ID).catch((err) => err.message);
    const REFUSED = `Task ${ID} already has an active run`;

    it.each([
      ["taken over after a restart", true],
      ["found without an owner", false]
    ])("%s, moved to ready during the stop: refused until the card is blocked", async (_label, readopted) => {
      const scope = makeScope({ endsOn: null });
      const t = await (readopted ? takenOver : setUp)({ scope });
      t.world.alive = false;
      await quietFor(HOUR);
      const tries = [];
      scope.onStop = async () => {
        await t.raw.update(ID, { status: "ready" });
        tries.push(await tryToRun(t));
      };
      const update = t.raw.update.bind(t.raw);
      t.raw.update = async (id, patch, options) => {
        if (patch.status === "blocked") {
          tries.push(await tryToRun(t)); // and during the very write
        }
        return update(id, patch, options);
      };

      await t.reaper.sweepOnce();

      const after = await t.raw.get(ID);
      expect(after.status).toBe("blocked");
      expect(after.body).toContain(UNIT);
      expect([...t.activeCardIds]).toEqual([]);
      expect(scope.stops).toEqual(["SIGTERM", "SIGKILL"]); // stopped once, not again for the moved card
      expect(tries).toEqual([REFUSED, REFUSED, REFUSED]);
    });

    it("moved to ready during the last of its writes: blocked, and its scope is not stopped a second time", async () => {
      const scope = makeScope({ endsOn: null });
      const t = await takenOver({ scope });
      t.world.alive = false;
      await quietFor(HOUR);
      const update = t.raw.update.bind(t.raw);
      let writes = 0;
      t.raw.update = async (id, patch, options) => {
        writes += 1;
        // Somebody edits the card during each try, and moves it during the third.
        if (writes <= 3) await update(ID, writes === 3 ? { status: "ready" } : { body: `## Context\n\nedit ${writes}\n` });
        return update(id, patch, options);
      };

      await t.reaper.sweepOnce();

      const after = await t.raw.get(ID);
      expect(writes).toBe(4);
      expect(after.status).toBe("blocked");
      expect(after.body).toContain("edit 2");
      expect(after.body).toContain("set from ready to blocked");
      expect(scope.stops).toEqual(["SIGTERM", "SIGKILL"]);
      expect([...t.activeCardIds]).toEqual([]);
    });

    it("moved to ready after its last read: blocked all the same", async () => {
      const t = await takenOver({ scope: makeScope({ endsOn: null }) });
      await t.raw.update(ID, { status: "review" });
      await quietFor(HOUR);
      const get = t.raw.get.bind(t.raw);
      const update = t.raw.update.bind(t.raw);
      let moved = false;
      t.raw.update = async (id, patch, options) => {
        if (!moved) {
          moved = true;
          await update(ID, { status: "ready" }); // the reaper still believes "review"
        }
        return update(id, patch, options);
      };

      await t.reaper.sweepOnce();

      const after = await get(ID);
      expect(after.status).toBe("blocked");
      expect(after.body).toContain("set from ready to blocked");
    });

    it.each(["ready", "validation"])("a launch already past the first checks is refused without touching the card, now %s", async (status) => {
      const t = await setUp({ task: { status: "ready" } });
      t.orchestrator.runsDir = null; // no budget or GPU checks in this test
      const errors = [];
      const runCard = t.orchestrator.runCard.bind(t.orchestrator);
      let refused;
      t.orchestrator.runCard = (...args) => {
        t.activeCardIds.add(ID); // the reaper takes the card between the check and the start
        refused = t.raw.update(ID, { status }).then(() => runCard(...args)); // and somebody may move it
        return refused;
      };

      await launchCardRun({ id: ID, store: t.raw, orchestrator: t.orchestrator, logger: { log: () => {}, warn: () => {}, error: (...a) => errors.push(a) } });
      await expect(refused).rejects.toThrow(REFUSED);
      await new Promise((resolve) => setTimeout(resolve, 30));

      const after = await t.raw.get(ID);
      expect(after.status).toBe(status);
      expect(after.body).not.toMatch(/Run Failed/);
      expect(errors).toHaveLength(1);
    });

    it.each([
      ["no other card is active", [], 1],
      ["the orchestrator still runs another", ["T-0002"], 0]
    ])("a waiting restart hears of the release if %s", async (_label, others, calls) => {
      const onIdle = vi.fn();
      const t = await takenOver({ extra: { onIdle } });
      for (const id of others) t.activeCardIds.add(id);
      await t.reaper.sweepOnce();
      expect(onIdle).not.toHaveBeenCalled(); // the run is healthy, nothing was released
      t.world.alive = false;
      await quietFor(HOUR);

      expect(await t.reaper.sweepOnce()).toEqual([ID]);
      await t.reaper.sweepOnce();

      expect(onIdle).toHaveBeenCalledTimes(calls);
    });

    it.each(["ready", "review"])("a card already moved to %s before a restart is taken over at startup and dealt with by the first sweep", async (status) => {
      const t = await setUp({ task: { status }, scope: makeScope({ endsOn: null }) });
      t.world.alive = false;
      await quietFor(HOUR);

      await t.reaper.reapOnStartup();
      expect([...t.activeCardIds]).toEqual([ID]);
      await t.reaper.sweepOnce();

      expect((await t.raw.get(ID)).status).toBe(status === "ready" ? "blocked" : "review");
      expect([...t.activeCardIds]).toEqual([]);
    });

    it("a leftover record of a run that had no scope and is gone holds nothing back at startup", async () => {
      const t = await setUp({ task: { status: "ready" }, unit: null });
      t.world.alive = false;

      await t.reaper.reapOnStartup();

      expect([...t.activeCardIds]).toEqual([]);
    });
  });

  describe("a taken-over card that somebody moves", () => {
    async function movedDuringStop({ scope, unit, to = "review" }) {
      const t = await takenOver({ scope, unit });
      await quietFor(HOUR);
      if (unit === null) await t.raw.update(ID, { status: to });
      else scope.onStop = () => t.raw.update(ID, { status: to });
      return t;
    }

    it.each([
      ["whose run has no scope", null, {}],
      ["whose scope cannot be shown to have ended", UNIT, { endsOn: null }]
    ])("%s stops counting as active and keeps its status", async (_label, unit, world) => {
      const t = await movedDuringStop({ unit, scope: makeScope(world) });

      expect(await t.reaper.sweepOnce()).toEqual([]);
      await t.reaper.sweepOnce();

      const after = await t.raw.get(ID);
      expect(after.status).toBe("review");
      expect(after.body).toContain("keeps its status");
      expect(after.body).toContain(unit ?? `recorded process id ${PID}`);
      expect([...t.activeCardIds]).toEqual([]);
      expect(await readRunState({ runsDir, taskId: ID })).toBeNull();
    });

    it.each([
      ["whose run has no scope", null, {}],
      ["whose scope cannot be shown to have ended", UNIT, { endsOn: null }]
    ])("%s is blocked with a note if it was set to ready", async (_label, unit, world) => {
      const t = await movedDuringStop({ unit, scope: makeScope(world), to: "ready" });

      await t.reaper.sweepOnce();
      await t.reaper.sweepOnce();

      const after = await t.raw.get(ID);
      expect(after.status).toBe("blocked");
      expect(after.body).toContain(unit ?? `recorded process id ${PID}`);
      expect([...t.activeCardIds]).toEqual([]);
    });

    it("and whose run has surely ended keeps the status ready", async () => {
      const t = await takenOver();
      await t.raw.update(ID, { status: "ready" });
      t.world.alive = false;
      t.scope.gone = true;
      await quietFor(HOUR);

      expect(await t.reaper.sweepOnce()).toEqual([]);

      expect((await t.raw.get(ID)).status).toBe("ready");
      expect([...t.activeCardIds]).toEqual([]);
    });

    it("while its run is healthy still counts as active, and nothing is stopped", async () => {
      const t = await takenOver();
      await t.raw.update(ID, { status: "review" });

      await t.reaper.sweepOnce();

      expect([...t.activeCardIds]).toEqual([ID]);
      expect(t.scope.stops).toEqual([]);
    });

    it("during the stop leaves no old run record behind", async () => {
      const t = await movedDuringStop({ scope: makeScope() });

      await t.reaper.sweepOnce();

      expect((await t.raw.get(ID)).status).toBe("review");
      expect([...t.activeCardIds]).toEqual([]);
      expect(await readRunState({ runsDir, taskId: ID })).toBeNull();
    });

    it("whose scope answers only on the second look is dealt with in that sweep", async () => {
      const t = await takenOver();
      await t.raw.update(ID, { status: "review" });
      await quietFor(HOUR);
      let looks = 0;
      t.scope.onList = () => looks++ > 0;

      await t.reaper.sweepOnce();

      expect(t.scope.stops).toEqual(["SIGTERM"]);
      expect([...t.activeCardIds]).toEqual([]);
    });

    it("whose scope cannot be read stops counting once the time limit is over, without a signal", async () => {
      const t = await takenOver();
      await t.raw.update(ID, { status: "ready" });
      t.scope.readable = false;
      await quietFor(HOUR);

      await t.reaper.sweepOnce();

      expect((await t.raw.get(ID)).status).toBe("blocked");
      expect([...t.activeCardIds]).toEqual([]);
      expect(t.scope.stops).toEqual([]);
    });

    it("and for which a new phase begins meanwhile is left alone", async () => {
      const t = await takenOver();
      await t.raw.update(ID, { status: "review" });
      await quietFor(HOUR);
      t.scope.onStop = () => writeRunState({ runsDir, taskId: ID, pid: 9999, runLogPath: log, scope: { unit: NEXT_UNIT } });

      await t.reaper.sweepOnce();

      expect([...t.activeCardIds]).toEqual([ID]);
      expect((await readRunState({ runsDir, taskId: ID })).scope).toEqual({ unit: NEXT_UNIT });
    });
  });
});

describe("T-0525 the time limits of the reaper's systemd calls", () => {
  /** A clock that moves only with waits and calls; each call takes as long as it is allowed to. */
  async function slowWorld() {
    let clock = Date.now();
    const calls = [];
    const slow = (name) => async (_record, { timeoutMs } = {}) => {
      calls.push({ name, at: clock, timeoutMs });
      clock += timeoutMs ?? 3000;
      return name === "stop" ? { state: "failed", error: new Error("timed out") } : null;
    };
    await recordRun({ quietMs: HOUR });
    const raw = new FsTaskStore(dir);
    await raw.create(card());
    const startedAt = clock;
    const make = (alive, limitMs) =>
      createOrphanReaper({
        store: raw,
        hub: { broadcast: vi.fn() },
        activeCardIds: new Set(),
        logger: { log: vi.fn(), error: vi.fn(), warn: vi.fn() },
        enabled: true,
        runsDir,
        graceMs: 0,
        taskStoreKind: "db",
        isPidAliveFn: () => alive,
        now: () => clock,
        delayFn: async (ms) => void (clock += ms),
        stopGraceMs: limitMs,
        stopLimitMs: limitMs,
        readRunStateFn: async (args) => {
          clock += 200; // reading a file takes time too
          return readRunState(args);
        },
        listScopeProcessesFn: slow("list"),
        isScopeActiveFn: slow("look"),
        stopRunScopeFn: slow("stop")
      });
    return { calls, make, elapsed: () => clock - startedAt, startedAt };
  }

  // 10 s is the real limit; the others end in the middle of a call.
  it.each([10_000, 8_000, 5_300])("looking again at a scope that cannot be read ends %i ms after the start of the first look", async (limitMs) => {
    const w = await slowWorld();

    expect(await w.make(true, limitMs).sweepOnce()).toEqual([ID]);

    const looks = w.calls.filter((c) => c.name === "list");
    expect(looks.length).toBeGreaterThan(1);
    for (const c of looks) {
      expect(c.timeoutMs).toBeGreaterThan(0);
      expect(c.at + c.timeoutMs - w.startedAt).toBeLessThanOrEqual(limitMs);
    }
    expect(w.calls).toEqual(looks); // no signal, no other call
  });

  it.each([10_000, 8_000, 5_300])("each of the two stops ends within its %i ms, the signal's own call included", async (limitMs) => {
    const w = await slowWorld();

    expect(await w.make(false, limitMs).sweepOnce()).toEqual([ID]);

    const stops = w.calls.filter((c) => c.name === "stop");
    expect(stops).toHaveLength(2);
    const looksBetween = w.calls.filter((c) => c.name === "look" && c.at > stops[0].at && c.at < stops[1].at);
    expect(looksBetween.length).toBeGreaterThan(0);
    expect(stops[1].at - stops[0].at).toBeGreaterThanOrEqual(limitMs); // SIGKILL only once the time is up
    expect(w.calls.at(-1).name).toBe("list"); // names what is left, for the note
    expect(w.calls.some((c) => c.name === "look" && c.at > stops[1].at)).toBe(true); // SIGKILL is waited for too
    expect(w.calls.at(-1).at).toBeGreaterThanOrEqual(stops[1].at + limitMs);
    for (const c of w.calls.slice(1, -1)) {
      const end = (c.at < stops[1].at ? stops[0].at : stops[1].at) + limitMs;
      expect(c.timeoutMs).toBeGreaterThan(0);
      expect(c.at + c.timeoutMs).toBeLessThanOrEqual(end);
    }
  });
});

describe("T-0525 the real server", () => {
  it("takes a living run over at startup, and blocks and releases it once it has died", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    // A process of this test's own, so that the real liveness check has something to look at.
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    const exited = new Promise((resolve) => child.once("exit", resolve));
    closers.push(async () => {
      child.kill("SIGKILL");
      await exited;
      vi.restoreAllMocks();
    });
    await new FsTaskStore(dir).create(card());
    await recordRun({ unit: null, pid: child.pid });
    const board = await startBoardServer({ tasksDir: dir, port: 0, taskStoreKind: "fs" });
    closers.unshift(() => board.close());
    expect([...board.orchestrator.activeCardIds]).toEqual([ID]);

    // The store the server hands to the reaper: it refuses a card the orchestrator owns.
    const { store } = handedToReaper.at(-1);
    await board.store.create(card({ id: "T-0002" }));
    board.orchestrator.activeCardIds.add("T-0002");
    await expect(store.update("T-0002", { status: "blocked" })).rejects.toThrow(/T-0002/);
    board.orchestrator.activeCardIds.delete("T-0002");
    await board.store.remove("T-0002");

    child.kill("SIGKILL");
    await exited;
    await quietFor(5 * MINUTE);
    const signals = recordSignals();
    const onIdle = vi.spyOn(board.orchestrator, "onIdle");

    expect(await board.orphanReaper.sweepOnce()).toEqual([ID]);
    expect(onIdle).toHaveBeenCalledTimes(1); // a restart that waits for the last run hears of it

    expect((await board.store.get(ID)).status).toBe("blocked");
    expect([...board.orchestrator.activeCardIds]).toEqual([]);
    expect(signals.sent).toEqual([]);
  });
});
