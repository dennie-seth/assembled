// T-0529: after stop() a check under way makes no store call; drain() lets close() wait for a
// card write that has begun (but never for a read such as git fetch).
import { describe, it, expect, vi } from "vitest";
import { createApprovalLedgerWatch } from "../../src/runner/approvalLedgerWatch.js";

const T0 = Date.parse("2026-12-28T00:00:00Z");
const BAD_LEDGER = { ok: false, generatedAt: null, fetchFailed: false };

function build(over = {}) {
  const store = { list: vi.fn(async () => []), update: vi.fn(async () => ({})) };
  const createCardFn = vi.fn(async () => ({ id: "T-1" }));
  const watch = createApprovalLedgerWatch({
    store,
    idAllocator: {},
    now: () => new Date(T0),
    startedAt: new Date(T0 - 100 * 3600_000),
    readLedgerFn: async () => BAD_LEDGER,
    readLastRunFn: async () => ({ at: new Date(T0), result: "ok" }),
    createCardFn,
    logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
    enabled: true,
    ...over
  });
  return { store, createCardFn, watch };
}

describe("no store call after stop()", () => {
  it("stop() while the approval list is being read: no list, create or retire", async () => {
    let finish;
    const h = build({ readLedgerFn: () => new Promise((r) => (finish = r)) });
    const p = h.watch.tick();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    h.watch.stop();
    finish(BAD_LEDGER);
    await p;
    expect(h.store.list).not.toHaveBeenCalled();
    expect(h.createCardFn).not.toHaveBeenCalled();
    expect(h.store.update).not.toHaveBeenCalled();
  });

  it("stop() while the open alert is being looked up: no create afterwards", async () => {
    let finish;
    const h = build();
    h.store.list.mockImplementation(() => new Promise((r) => (finish = r)));
    const p = h.watch.tick();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    h.watch.stop();
    finish([]);
    await p;
    expect(h.createCardFn).not.toHaveBeenCalled();
  });
});

describe("drain()", () => {
  it("returns true at once when nothing is being written", async () => {
    expect(await build().watch.drain({ timeoutMs: 50 })).toBe(true);
  });

  it("waits for a card write that has begun", async () => {
    let finishCreate;
    const h = build();
    h.createCardFn.mockImplementation(
      () => new Promise((r) => (finishCreate = () => r({ id: "T-1" })))
    );
    const p = h.watch.tick();
    await vi.waitFor(() => expect(finishCreate).toBeTypeOf("function"));
    h.watch.stop();
    let drained = false;
    const d = h.watch.drain({ timeoutMs: 5000 }).then((v) => {
      drained = true;
      return v;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(drained).toBe(false);
    finishCreate();
    await p;
    expect(await d).toBe(true);
  });

  it("waits for a retire write that has begun", async () => {
    let finishUpdate;
    const alert = {
      id: "T-9",
      status: "ready",
      title: "Approval ledger on develop is stale or its refresh stopped running",
      agent: "dispatch",
      body: "<!-- approval-ledger-watch -->\n"
    };
    const h = build({ readLedgerFn: async () => ({ ok: true, generatedAt: new Date(T0), fetchFailed: false }) });
    h.store.list.mockResolvedValue([alert]);
    h.store.update.mockImplementation(() => new Promise((r) => (finishUpdate = () => r({}))));
    const p = h.watch.tick();
    await vi.waitFor(() => expect(finishUpdate).toBeTypeOf("function"));
    h.watch.stop();
    const d = h.watch.drain({ timeoutMs: 5000 });
    finishUpdate();
    await p;
    expect(await d).toBe(true);
  });

  it("gives up after its limit when the write never ends", async () => {
    const h = build();
    h.createCardFn.mockImplementation(() => new Promise(() => {}));
    h.watch.tick();
    await vi.waitFor(() => expect(h.createCardFn).toHaveBeenCalled());
    expect(await h.watch.drain({ timeoutMs: 30 })).toBe(false);
  });

  it("does not wait for a slow read (a running git fetch)", async () => {
    const h = build({ readLedgerFn: () => new Promise(() => {}) });
    h.watch.tick();
    h.watch.stop();
    expect(await h.watch.drain({ timeoutMs: 5000 })).toBe(true);
  });
});
