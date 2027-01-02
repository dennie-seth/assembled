import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createApprovalLedgerWatch,
  evaluateLedgerWatch,
  parseLastRun,
  ALERT_MARKER,
  LEDGER_ALERT_AGE_HOURS,
  MISSED_RUN_HOURS
} from "../../src/runner/approvalLedgerWatch.js";

const HOUR = 3600_000;
const T0 = Date.parse("2026-12-28T00:00:00Z");

function makeStore() {
  const tasks = [];
  return {
    tasks,
    list: vi.fn(async () => tasks.map((t) => ({ ...t }))),
    update: vi.fn(async (id, updates) => {
      const t = tasks.find((x) => x.id === id);
      Object.assign(t, updates);
      return t;
    })
  };
}

function makeHarness({ startedAtMs = T0 - 100 * HOUR } = {}) {
  const clock = { ms: T0 };
  const world = {
    ledgerAt: T0,
    ledgerOk: true,
    fetchFailed: false,
    lastRunAt: T0,
    lastResult: "exit 0 refreshed",
    logMissing: false
  };
  const store = makeStore();
  let n = 0;
  const createCardFn = vi.fn(async ({ fields }) => {
    n += 1;
    const card = { id: `T-9${n}`, ...fields };
    store.tasks.push(card);
    return card;
  });
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const watch = createApprovalLedgerWatch({
    store,
    idAllocator: {},
    now: () => new Date(clock.ms),
    startedAt: new Date(startedAtMs),
    readLedgerFn: async () => ({
      ok: world.ledgerOk,
      generatedAt: world.ledgerOk ? new Date(world.ledgerAt) : null,
      fetchFailed: world.fetchFailed
    }),
    readLastRunFn: async () =>
      world.logMissing ? null : { at: new Date(world.lastRunAt), result: world.lastResult },
    createCardFn,
    logger,
    enabled: true
  });
  // One hour passes; the job (if `jobRuns`) logs a run on its 4-hourly schedule.
  const advance = async (hours = 1, { jobRuns = true } = {}) => {
    clock.ms += hours * HOUR;
    if (jobRuns && (clock.ms - T0) % (4 * HOUR) === 0) world.lastRunAt = clock.ms;
    return watch.tick();
  };
  return { clock, world, store, createCardFn, logger, watch, advance };
}

afterEach(() => vi.useRealTimers());

describe("constants", () => {
  it("matches the card: 18h ledger, 9h missed-run", () => {
    expect(LEDGER_ALERT_AGE_HOURS).toBe(18);
    expect(MISSED_RUN_HOURS).toBe(9);
  });
});

describe("evaluateLedgerWatch (pure)", () => {
  const base = { now: new Date(T0), startedAt: new Date(T0 - 100 * HOUR) };
  const ok = { ok: true, generatedAt: new Date(T0 - 5 * HOUR), fetchFailed: false };
  const run = { at: new Date(T0 - 2 * HOUR), result: "ok" };

  it("is healthy for a fresh ledger and a recent run", () => {
    expect(evaluateLedgerWatch({ ...base, ledger: ok, lastRun: run }).alert).toBe(false);
  });
  it("alerts above 18h, not at exactly 18h", () => {
    const at = (h) => ({ ok: true, generatedAt: new Date(T0 - h * HOUR) });
    expect(evaluateLedgerWatch({ ...base, ledger: at(18), lastRun: run }).alert).toBe(false);
    const r = evaluateLedgerWatch({ ...base, ledger: at(18.5), lastRun: run });
    expect(r.alert).toBe(true);
    expect(r.reasons).toContain("ledger-old");
  });
  it.each([
    ["missing", { ok: false, generatedAt: null }],
    ["future", { ok: true, generatedAt: new Date(T0 + 3 * HOUR) }]
  ])("counts a %s ledger as too old", (_n, ledger) => {
    expect(evaluateLedgerWatch({ ...base, ledger, lastRun: run }).alert).toBe(true);
  });
  it("alerts on a last run more than 9h ago", () => {
    const r = evaluateLedgerWatch({ ...base, ledger: ok, lastRun: { at: new Date(T0 - 9.5 * HOUR), result: "x" } });
    expect(r.alert).toBe(true);
    expect(r.reasons).toContain("missed-runs");
  });
  it("waits an hour after the board's own start before judging missed runs", () => {
    const startedAt = new Date(T0 - 30 * 60_000);
    const stale = { at: new Date(T0 - 20 * HOUR), result: "x" };
    expect(evaluateLedgerWatch({ now: base.now, startedAt, ledger: ok, lastRun: stale }).alert).toBe(false);
  });
  it("a missing log is a missed run only once the board has been up 9h", () => {
    const mk = (upH) =>
      evaluateLedgerWatch({ now: base.now, startedAt: new Date(T0 - upH * HOUR), ledger: ok, lastRun: null });
    expect(mk(8).alert).toBe(false);
    expect(mk(9.5).alert).toBe(true);
  });
});

describe("parseLastRun", () => {
  it("reads the timestamp and summary from the last history line", () => {
    const text =
      "2026-12-28T00:00:00.000Z board-ledger-export 2026-12-28T00:00:00.000Z: skipped\n" +
      "2026-12-28T04:00:00.000Z board-ledger-export x: committed\n";
    const r = parseLastRun(text);
    expect(r.at.toISOString()).toBe("2026-12-28T04:00:00.000Z");
    expect(r.result).toContain("committed");
  });
  it("returns null for empty or unparseable text", () => {
    expect(parseLastRun("")).toBeNull();
    expect(parseLastRun("garbage line\n")).toBeNull();
  });
});

describe("tick over a fake clock", () => {
  it("a 16-hour-old list with recent runs makes no card", async () => {
    const h = makeHarness();
    for (let i = 1; i <= 16; i++) await h.advance(1);
    expect(h.createCardFn).not.toHaveBeenCalled();
  });

  it("repeated failed refreshes (job still running) make one card after 18h, quoting the last result", async () => {
    const h = makeHarness();
    h.world.lastResult = "exit 2 git push failed";
    for (let i = 1; i <= 24; i++) {
      await h.advance(1);
      if (i <= 18) expect(h.createCardFn).not.toHaveBeenCalled();
    }
    expect(h.createCardFn).toHaveBeenCalledTimes(1);
    const { fields } = h.createCardFn.mock.calls[0][0];
    expect(fields.agent).toBe("dispatch");
    expect(fields.body).toContain(ALERT_MARKER);
    expect(fields.body).toContain("exit 2 git push failed");
    expect(fields.body).toMatch(/refus/i);
  });

  it("a stopped timer makes one card after 9h, even with a young ledger", async () => {
    const h = makeHarness();
    for (let i = 1; i <= 12; i++) {
      h.world.ledgerAt = h.clock.ms; // ledger stays fresh
      await h.advance(1, { jobRuns: false });
      if (i <= 9) expect(h.createCardFn).not.toHaveBeenCalled();
    }
    expect(h.createCardFn).toHaveBeenCalledTimes(1);
    expect(h.createCardFn.mock.calls[0][0].fields.body).toMatch(/timer|missed/i);
  });

  it("makes no second card while one is open", async () => {
    const h = makeHarness();
    h.world.lastRunAt = T0 - 30 * HOUR;
    await h.advance(1, { jobRuns: false });
    await h.advance(1, { jobRuns: false });
    await h.advance(1, { jobRuns: false });
    expect(h.createCardFn).toHaveBeenCalledTimes(1);
  });

  it("retires the card when both checks are good again, and a relapse makes a fresh one", async () => {
    const h = makeHarness();
    h.world.lastRunAt = T0 - 30 * HOUR;
    await h.advance(1, { jobRuns: false });
    const id = h.store.tasks[0].id;
    h.world.lastRunAt = h.clock.ms;
    h.world.ledgerAt = h.clock.ms;
    await h.advance(1, { jobRuns: false });
    expect(h.store.update).toHaveBeenCalledWith(id, { status: "retired" }, { expected: expect.any(Object) });
    h.world.lastRunAt = h.clock.ms - 30 * HOUR;
    await h.advance(1, { jobRuns: false });
    expect(h.createCardFn).toHaveBeenCalledTimes(2);
  });

  // T-0564
  describe("an alert that a person gated", () => {
    async function recoveredWithOpenAlert() {
      const h = makeHarness();
      h.world.ledgerAt = T0 - 19 * HOUR;
      await h.watch.tick();
      expect(h.store.tasks).toHaveLength(1);
      h.world.ledgerAt = h.clock.ms;
      return h;
    }
    it("stays open without an approval, and is retired with one", async () => {
      const { store, watch } = await recoveredWithOpenAlert();
      Object.assign(store.tasks[0], { requires_approval: true, approved_by: null, approved_at: null });
      await watch.tick();
      expect(store.tasks[0].status).not.toBe("retired");
      Object.assign(store.tasks[0], { approved_by: "DennieSeth", approved_at: "2026-12-28T00:00:00Z" });
      await watch.tick();
      expect(store.tasks[0].status).toBe("retired");
    });
    it("retires only the card as it was read", async () => {
      const { store, watch } = await recoveredWithOpenAlert();
      const { status } = store.tasks[0];
      Object.assign(store.tasks[0], { requires_approval: false, approved_by: null, approved_at: null });
      await watch.tick();
      expect(store.update).toHaveBeenCalledWith(
        store.tasks[0].id,
        { status: "retired" },
        { expected: { status, requires_approval: false, approved_by: null, approved_at: null } }
      );
    });
  });
  it("does not retire while only one of the checks has recovered", async () => {
    const h = makeHarness();
    h.world.lastRunAt = T0 - 30 * HOUR;
    h.world.ledgerAt = T0 - 30 * HOUR;
    await h.advance(1, { jobRuns: false });
    h.world.lastRunAt = h.clock.ms;
    await h.advance(1, { jobRuns: false });
    expect(h.store.update).not.toHaveBeenCalled();
  });

  it("says so in the card when the fetch failed and the last known copy was used", async () => {
    const h = makeHarness();
    h.world.ledgerAt = T0 - 40 * HOUR;
    h.world.fetchFailed = true;
    await h.advance(1);
    expect(h.createCardFn.mock.calls[0][0].fields.body).toMatch(/fetch failed|last known copy/i);
  });

  it("a failing check is logged and never throws; the next tick tries again", async () => {
    const h = makeHarness();
    let calls = 0;
    const w = createApprovalLedgerWatch({
      store: h.store,
      idAllocator: {},
      now: () => new Date(h.clock.ms),
      startedAt: new Date(T0 - 50 * HOUR),
      readLedgerFn: async () => {
        calls += 1;
        if (calls === 1) throw new Error("boom");
        return { ok: true, generatedAt: new Date(h.clock.ms), fetchFailed: false };
      },
      readLastRunFn: async () => ({ at: new Date(h.clock.ms), result: "ok" }),
      createCardFn: h.createCardFn,
      logger: h.logger,
      enabled: true
    });
    await w.tick(); // a failed ledger read is "unknown": logged, never thrown
    expect(h.logger.error).toHaveBeenCalled();
    await w.tick();
    expect(calls).toBe(2);
  });

  it("a failure creating the card is logged, not thrown, and the next tick retries", async () => {
    const h = makeHarness();
    h.createCardFn.mockRejectedValueOnce(new Error("db down"));
    h.world.lastRunAt = T0 - 30 * HOUR;
    await expect(h.advance(1, { jobRuns: false })).resolves.toBeDefined();
    expect(h.logger.error).toHaveBeenCalled();
    await h.advance(1, { jobRuns: false });
    expect(h.createCardFn).toHaveBeenCalledTimes(2);
  });
});

describe("start/stop", () => {
  it("checks once after start and then once an hour", async () => {
    vi.useFakeTimers();
    const h = makeHarness();
    let calls = 0;
    const w = createApprovalLedgerWatch({
      store: h.store,
      idAllocator: {},
      readLedgerFn: async () => {
        calls += 1;
        return { ok: true, generatedAt: new Date(), fetchFailed: false };
      },
      readLastRunFn: async () => ({ at: new Date(), result: "ok" }),
      createCardFn: h.createCardFn,
      logger: h.logger,
      enabled: true
    });
    w.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(calls).toBe(4);
    w.stop();
    await vi.advanceTimersByTimeAsync(3 * HOUR);
    expect(calls).toBe(4);
  });

  it("does nothing when disabled", async () => {
    const h = makeHarness();
    const w = createApprovalLedgerWatch({ store: h.store, idAllocator: {}, enabled: false, logger: h.logger });
    expect(await w.tick()).toBeNull();
    w.start();
    w.stop();
  });
});
