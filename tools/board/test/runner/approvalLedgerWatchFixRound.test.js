import { describe, it, expect, vi, afterEach } from "vitest";
import { DbTaskStore } from "../../src/lib/db/dbTaskStore.js";
import { IdAllocatorDb } from "../../src/lib/db/idAllocatorDb.js";
import { createRunAwareTaskStore } from "../../src/lib/runAwareTaskStore.js";
import {
  createApprovalLedgerWatch,
  evaluateLedgerWatch,
  parseLastRun,
  readOriginLedger,
  ALERT_MARKER,
  ALERT_TITLE
} from "../../src/runner/approvalLedgerWatch.js";

// T-0505 fix round (PR 490 review): three-valued checks, strict card identity, independent
// inputs, sleep, future dates, ownership, stop-during-check, real store.

const HOUR = 3600_000;
const T0 = Date.parse("2026-12-28T00:00:00Z");

afterEach(() => vi.useRealTimers());

function makeStore(tasks = []) {
  const list = tasks.map((t) => ({ ...t }));
  return {
    tasks: list,
    list: vi.fn(async () => list.map((t) => ({ ...t }))),
    update: vi.fn(async (id, updates) => {
      const t = list.find((x) => x.id === id);
      Object.assign(t, updates);
      return { ...t };
    })
  };
}

const ALERT_CARD = {
  id: "T-9000",
  title: ALERT_TITLE,
  agent: "dispatch",
  status: "ready",
  body: `${ALERT_MARKER}\n\n## Context\n`
};

function build({
  tasks = [],
  startedAtMs = T0 - 100 * HOUR,
  ledger = { ok: true, generatedAt: new Date(T0), fetchFailed: false },
  lastRun = { at: new Date(T0), result: "ok" },
  readLedgerFn,
  readLastRunFn,
  ...rest
} = {}) {
  const clock = { ms: T0 };
  const store = makeStore(tasks);
  const world = { ledger, lastRun };
  let n = 0;
  const createCardFn = vi.fn(async ({ fields }) => {
    n += 1;
    const card = { id: `T-8${n}`, ...fields };
    store.tasks.push(card);
    return card;
  });
  const logger = { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const watch = createApprovalLedgerWatch({
    store,
    idAllocator: {},
    now: () => new Date(clock.ms),
    startedAt: new Date(startedAtMs),
    readLedgerFn: readLedgerFn ?? (async () => world.ledger),
    readLastRunFn: readLastRunFn ?? (async () => world.lastRun),
    createCardFn,
    logger,
    enabled: true,
    ...rest
  });
  return { clock, store, world, createCardFn, logger, watch };
}

describe("three results per check (unknown is not good)", () => {
  it("a restart while the job is stopped keeps an open alert open and makes no second one", async () => {
    const h = build({
      tasks: [ALERT_CARD],
      startedAtMs: T0 - 5 * 60_000,
      lastRun: { at: new Date(T0 - 30 * HOUR), result: "x" }
    });
    await h.watch.tick();
    expect(h.store.update).not.toHaveBeenCalled();
    expect(h.createCardFn).not.toHaveBeenCalled();
  });

  it("a missing log before 9h is unknown: it keeps an open alert open", async () => {
    const h = build({ tasks: [ALERT_CARD], startedAtMs: T0 - 3 * HOUR, lastRun: null });
    await h.watch.tick();
    expect(h.store.update).not.toHaveBeenCalled();
  });

  it("retires when both checks are good", async () => {
    const h = build({ tasks: [ALERT_CARD] });
    await h.watch.tick();
    expect(h.store.update).toHaveBeenCalledWith("T-9000", { status: "retired" }, { expected: expect.any(Object) });
  });

  it("evaluate reports good / bad / unknown per check", () => {
    const base = { now: new Date(T0), startedAt: new Date(T0 - 100 * HOUR) };
    const fresh = { ok: true, generatedAt: new Date(T0 - HOUR) };
    const r = evaluateLedgerWatch({ ...base, ledger: fresh, lastRun: { at: new Date(T0 - HOUR), result: "" } });
    expect([r.ledger, r.lastRun, r.retire]).toEqual(["good", "good", true]);
    const g = evaluateLedgerWatch({ ...base, startedAt: new Date(T0 - 60_000), ledger: fresh, lastRun: null });
    expect([g.ledger, g.lastRun, g.alert, g.retire]).toEqual(["good", "unknown", false, false]);
    const bad = evaluateLedgerWatch({ ...base, ledger: { ok: false }, lastRun: { at: new Date(T0), result: "" } });
    expect([bad.ledger, bad.alert, bad.retire]).toEqual(["bad", true, false]);
  });
});

describe("which card is the alert's own", () => {
  const quoting = {
    id: "T-9100",
    title: "Something else",
    agent: "claude",
    status: "ready",
    body: `Discussion of the watch\n${ALERT_MARKER}\n`
  };

  it("a card that merely quotes the marker neither hides the alert nor is retired", async () => {
    const a = build({ tasks: [quoting], ledger: { ok: false } });
    await a.watch.tick();
    expect(a.createCardFn).toHaveBeenCalledTimes(1);
    const b = build({ tasks: [quoting] });
    await b.watch.tick();
    expect(b.store.update).not.toHaveBeenCalled();
  });

  it.each([
    ["wrong title", { ...ALERT_CARD, title: "Other" }],
    ["wrong agent", { ...ALERT_CARD, agent: "infra" }],
    ["marker not first line", { ...ALERT_CARD, body: `intro\n${ALERT_MARKER}\n` }],
    ["marker with trailing text", { ...ALERT_CARD, body: `${ALERT_MARKER} more\n` }]
  ])("does not treat a card with %s as its alert", async (_n, card) => {
    const h = build({ tasks: [card], ledger: { ok: false } });
    await h.watch.tick();
    expect(h.createCardFn).toHaveBeenCalledTimes(1);
  });

  it("accepts a CRLF first line", async () => {
    const h = build({ tasks: [{ ...ALERT_CARD, body: `${ALERT_MARKER}\r\n\r\nx` }], ledger: { ok: false } });
    await h.watch.tick();
    expect(h.createCardFn).not.toHaveBeenCalled();
  });

  it("the card it makes has the shared title, the dispatch agent and the marker first", async () => {
    const h = build({ ledger: { ok: false } });
    await h.watch.tick();
    const { fields } = h.createCardFn.mock.calls[0][0];
    expect(fields.title).toBe(ALERT_TITLE);
    expect(fields.agent).toBe("dispatch");
    expect(fields.body.split("\n")[0]).toBe(ALERT_MARKER);
  });
});

describe("the two checks do not depend on each other", () => {
  const unreadable = async () => {
    throw new Error("EACCES");
  };

  it("an unreadable job log still raises the alert for an old ledger and the card says so", async () => {
    const h = build({ ledger: { ok: true, generatedAt: new Date(T0 - 30 * HOUR) }, readLastRunFn: unreadable });
    await h.watch.tick();
    expect(h.logger.error).toHaveBeenCalled();
    expect(h.createCardFn).toHaveBeenCalledTimes(1);
    expect(h.createCardFn.mock.calls[0][0].fields.body).toMatch(/unavailable/i);
  });

  it("an unreadable log with a fresh ledger is unknown: no card, no retire", async () => {
    const h = build({ tasks: [ALERT_CARD], readLastRunFn: unreadable });
    await h.watch.tick();
    expect(h.createCardFn).not.toHaveBeenCalled();
    expect(h.store.update).not.toHaveBeenCalled();
  });

  it("a failing ledger read does not stop a missed-runs alert", async () => {
    const h = build({
      lastRun: { at: new Date(T0 - 30 * HOUR), result: "x" },
      readLedgerFn: async () => {
        throw new Error("boom");
      }
    });
    await h.watch.tick();
    expect(h.createCardFn).toHaveBeenCalledTimes(1);
  });
});

describe("dates in the future", () => {
  it("a last run dated in the future is no proof: the latest earlier entry counts", () => {
    const text = "2026-12-27T20:00:00.000Z a\n2026-12-27T22:00:00.000Z b\n2027-01-05T00:00:00.000Z c\n";
    expect(parseLastRun(text, new Date(T0)).at.toISOString()).toBe("2026-12-27T22:00:00.000Z");
  });

  it("only future entries means the log counts as missing", () => {
    expect(parseLastRun("2027-01-05T00:00:00.000Z c\n", new Date(T0))).toBeNull();
  });

  it("evaluate treats a future last run as missing", () => {
    const r = evaluateLedgerWatch({
      now: new Date(T0),
      startedAt: new Date(T0 - 100 * HOUR),
      ledger: { ok: true, generatedAt: new Date(T0 - HOUR) },
      lastRun: { at: new Date(T0 + 5 * HOUR), result: "x" }
    });
    expect(r.reasons).toContain("missed-runs");
  });

  it("a ledger dated in the future is called invalid, with no promised CI deadline", async () => {
    const h = build({ ledger: { ok: true, generatedAt: new Date(T0 + 3 * 24 * HOUR) } });
    await h.watch.tick();
    const body = h.createCardFn.mock.calls[0][0].fields.body;
    expect(body).toMatch(/in the future/i);
    expect(body).toMatch(/invalid/i);
    expect(body).toMatch(/may (be )?refus/i);
    expect(body).not.toContain(new Date(T0 + 4 * 24 * HOUR).toISOString());
  });
});

describe("sleep (a long gap between two checks)", () => {
  const fresh = (h) => {
    h.world.ledger = { ok: true, generatedAt: new Date(h.clock.ms) };
  };

  it("waits an hour again before judging missed runs", async () => {
    const h = build({ lastRun: { at: new Date(T0 - 30 * HOUR), result: "x" } });
    await h.watch.tick(); // long after the first grace: judged at once
    expect(h.createCardFn).toHaveBeenCalledTimes(1);
    h.store.tasks.length = 0;
    h.createCardFn.mockClear();
    h.clock.ms += 5 * HOUR;
    fresh(h);
    await h.watch.tick();
    expect(h.createCardFn).not.toHaveBeenCalled();
    h.clock.ms += HOUR;
    fresh(h);
    await h.watch.tick();
    expect(h.createCardFn).toHaveBeenCalledTimes(1);
  });

  it("still checks the ledger's age straight after a sleep, and an open alert stays", async () => {
    const h = build({});
    await h.watch.tick();
    h.clock.ms += 5 * HOUR;
    h.world.lastRun = { at: new Date(h.clock.ms), result: "x" };
    h.world.ledger = { ok: false };
    await h.watch.tick();
    expect(h.createCardFn).toHaveBeenCalledTimes(1);
    h.world.ledger = { ok: true, generatedAt: new Date(h.clock.ms) };
    h.clock.ms += 5 * HOUR; // sleep again, alert open
    await h.watch.tick();
    expect(h.store.update).not.toHaveBeenCalled(); // run is stale after the gap: unknown
  });

  it("does not restart the 9 hours for a missing log", async () => {
    const h = build({ lastRun: null });
    await h.watch.tick();
    expect(h.createCardFn).toHaveBeenCalledTimes(1);
    h.store.tasks.length = 0;
    h.clock.ms += 5 * HOUR;
    fresh(h);
    await h.watch.tick();
    h.clock.ms += HOUR;
    fresh(h);
    await h.watch.tick();
    expect(h.createCardFn).toHaveBeenCalledTimes(2);
  });
});

describe("ownership", () => {
  it("without ownership of the database it does not start and does not check", async () => {
    const readLedgerFn = vi.fn(async () => ({ ok: true, generatedAt: new Date(T0) }));
    const h = build({ owned: false, readLedgerFn });
    expect(await h.watch.tick()).toBeNull();
    h.watch.start();
    h.watch.stop();
    expect(readLedgerFn).not.toHaveBeenCalled();
  });
});

describe("the fetch", () => {
  it("logs a failed fetch on every check where it happens", async () => {
    const h = build({ ledger: { ok: true, generatedAt: new Date(T0), fetchFailed: true } });
    await h.watch.tick();
    await h.watch.tick();
    const fetchLogs = [...h.logger.warn.mock.calls, ...h.logger.error.mock.calls].filter((c) =>
      /fetch/i.test(String(c[0]))
    );
    expect(fetchLogs).toHaveLength(2);
    expect(String(fetchLogs[0][0])).toMatch(/last known/i);
  });

  it("fetches with --no-write-fetch-head", async () => {
    // The watch now reads through the shared check: the head, the raw commit, the file entry, the file.
    const sha = "a".repeat(40);
    const list = {
      version: 1,
      generated_at: new Date(T0).toISOString(),
      card_count: 1,
      removed_ids: [],
      cards: [{ id: "T-0001", requires_approval: false, approved_by: null, approved_at: null }]
    };
    const answers = {
      "rev-parse": `${sha}\n`,
      "cat-file": `tree ${"b".repeat(40)}\nauthor x\n\nfirst\n`,
      "ls-tree": `100644 blob ${"c".repeat(40)}\tapproval-ledger.json\n`,
      show: JSON.stringify(list)
    };
    const execFileFn = vi.fn(async (_cmd, args) => ({ stdout: answers[args[0]] ?? "" }));
    const r = await readOriginLedger({ repoRoot: "/nowhere", execFileFn });
    expect(r.ok).toBe(true);
    expect(execFileFn.mock.calls[0][1]).toEqual([
      "fetch",
      "--no-write-fetch-head",
      "origin",
      "+refs/heads/board/approval-data:refs/remotes/origin/board/approval-data"
    ]);
  });
});

describe("stopping during a check", () => {
  function gate() {
    let open;
    const promise = new Promise((r) => {
      open = r;
    });
    return { promise, open };
  }

  it("writes no card after stop()", async () => {
    const g = gate();
    const h = build({
      readLedgerFn: async () => {
        await g.promise;
        return { ok: false };
      }
    });
    const pending = h.watch.tick();
    h.watch.stop();
    g.open();
    await pending;
    expect(h.createCardFn).not.toHaveBeenCalled();
  });

  it("retires no card after stop()", async () => {
    const g = gate();
    const h = build({
      tasks: [ALERT_CARD],
      readLedgerFn: async () => {
        await g.promise;
        return { ok: true, generatedAt: new Date(T0) };
      }
    });
    const pending = h.watch.tick();
    h.watch.stop();
    g.open();
    await pending;
    expect(h.store.update).not.toHaveBeenCalled();
  });

  it("a later start() works again", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const h = build({
      readLedgerFn: async () => {
        calls += 1;
        return { ok: true, generatedAt: new Date() };
      }
    });
    h.watch.start();
    await vi.advanceTimersByTimeAsync(0);
    h.watch.stop();
    h.watch.start();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(calls).toBe(3);
    h.watch.stop();
  });
});

describe("on a real store", () => {
  it("creates the alert through createCard and retires it through the guarded store; the hub sees both", async () => {
    const db = new DbTaskStore(":memory:");
    try {
      const idAllocator = new IdAllocatorDb(db.db);
      const guarded = createRunAwareTaskStore({ store: db, isRunLive: () => false });
      const hub = { broadcast: vi.fn() };
      const world = { ledger: { ok: false, generatedAt: null, fetchFailed: false } };
      const watch = createApprovalLedgerWatch({
        store: guarded,
        idAllocator,
        repoRoot: "/nonexistent",
        tasksDir: "/nonexistent/tasks",
        taskStoreKind: "db",
        hub,
        now: () => new Date(T0),
        startedAt: new Date(T0 - 100 * HOUR),
        readLedgerFn: async () => world.ledger,
        readLastRunFn: async () => ({ at: new Date(T0), result: "ok" }),
        logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
        enabled: true
      });
      await watch.tick();
      const alerts = (await guarded.list()).filter((t) => t.title === ALERT_TITLE);
      expect(alerts).toHaveLength(1);
      const [open] = alerts;
      expect(open.status).toBe("ready");
      expect(open.agent).toBe("dispatch");
      expect(hub.broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: "added", id: open.id }));

      await watch.tick(); // still bad: no second card
      expect((await guarded.list()).filter((t) => t.title === ALERT_TITLE)).toHaveLength(1);

      world.ledger = { ok: true, generatedAt: new Date(T0), fetchFailed: false };
      await watch.tick();
      expect((await guarded.get(open.id)).status).toBe("retired");
      expect(hub.broadcast).toHaveBeenCalledWith(
        expect.objectContaining({ type: "changed", id: open.id, task: expect.objectContaining({ status: "retired" }) })
      );
    } finally {
      db.close();
    }
  });
});
