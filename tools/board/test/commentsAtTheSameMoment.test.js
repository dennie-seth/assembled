import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FsTaskStore } from "../src/lib/fsTaskStore.js";
import { DbTaskStore } from "../src/lib/db/dbTaskStore.js";
import { IdAllocator } from "../src/lib/idAllocator.js";
import { IdAllocatorDb } from "../src/lib/db/idAllocatorDb.js";
import { startHttpServer } from "../src/server/httpApi.js";
import { RunOrchestrator } from "../src/runner/runOrchestrator.js";
import { ROUND_CAP } from "../src/lib/roundCap.js";
import { StaleWriteError } from "../src/lib/taskStore.js";
import { pullDevelop } from "../src/runner/gitOps.js";
import { approvalProvenanceStaleNotice } from "../src/lib/approvalProvenanceNotice.js";
import { rmTemp } from "./helpers/rmTemp.js";
import { makeTask } from "./taskStoreContract.js";

vi.mock("../src/runner/gitOps.js", () => ({
  pullDevelop: vi.fn().mockResolvedValue({ advanced: false, before: "aaa", after: "aaa" }),
  commitTaskFile: vi.fn().mockResolvedValue(undefined),
  commitPaths: vi.fn().mockResolvedValue(undefined),
  autoCommitCardsOnCreateFromEnv: vi.fn(() => false)
}));
vi.mock("../src/lib/approvalProvenanceNotice.js", () => ({
  approvalProvenanceStaleNotice: vi.fn().mockResolvedValue(null)
}));

/**
 * T-0564: no comment is lost when two are saved at the same moment, in either store.
 *
 * A race is arranged without waiting for any time: `holdWrite` pauses ONE caller after it has read
 * the card and before it enters the store's write (`update` or `addComment`), the other caller runs
 * to the end, then the held one is released. "Both orders" = each writer is the held one in turn.
 */

const HUMAN = { "Content-Type": "application/json", "X-Board-Actor": "board-ui" };
const AGENT = { "Content-Type": "application/json", "X-Board-Actor": "agent" };
const CLAUDE = { "Content-Type": "application/json", "X-Board-Actor": "claude" };
const named = (name) => ({ "Content-Type": "application/json", "X-Board-Actor": name });

/** Every write method a comment can go through; `addComment` only exists once the store has it. */
const WRITE_METHODS = ["update", "addComment"];

function writeCalls(store) {
  return WRITE_METHODS.filter((m) => typeof store[m] === "function");
}

/**
 * Holds the first write call that satisfies `matches(method, args)`. `reached` resolves when that
 * call arrived; `release()` lets it go on. Calls that don't match pass straight through.
 */
function holdWrite(store, matches) {
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let reach;
  const reached = new Promise((resolve) => (reach = resolve));
  let taken = false;
  for (const method of writeCalls(store)) {
    const original = store[method].bind(store);
    store[method] = async (...args) => {
      if (!taken && matches(method, args)) {
        taken = true;
        reach();
        await gate;
      }
      return original(...args);
    };
  }
  return { reached, release };
}

/** True when a write call carries `text` anywhere in its arguments (its comment). */
const carries = (text) => (_method, args) => JSON.stringify(args.slice(1)).includes(text);

async function settled(promise) {
  const res = await promise;
  return { status: res.status, body: await res.json().catch(() => null) };
}

const STORES = ["fs", "db"];

describe.each(STORES)("comments at the same moment (%s store)", (kind) => {
  let dir;
  let store;
  let server;
  let baseUrl;
  let orchestrator;

  beforeEach(async () => {
    vi.clearAllMocks();
    pullDevelop.mockResolvedValue({ advanced: false, before: "aaa", after: "aaa" });
    approvalProvenanceStaleNotice.mockResolvedValue(null);
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-comments-same-moment-"));
    orchestrator = { isRunning: () => false, activeCardIds: new Set(), hasActiveRuns: () => false };
    const common = { orchestrator, repoRoot: dir, port: 0 };
    if (kind === "fs") {
      store = new FsTaskStore(path.join(dir, "tasks"));
      server = await startHttpServer({ ...common, store, idAllocator: new IdAllocator(path.join(dir, "tasks")), tasksDir: path.join(dir, "tasks") });
    } else {
      store = new DbTaskStore(":memory:");
      server = await startHttpServer({
        ...common,
        store,
        idAllocator: new IdAllocatorDb(store.db),
        tasksDir: path.join(dir, "tasks"),
        dataDir: dir,
        taskStoreKind: "db",
        hub: { broadcast: vi.fn() }
      });
    }
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (kind === "db") store.close();
    await rmTemp(dir);
  });

  async function createTask(overrides = {}) {
    const res = await fetch(`${baseUrl}/api/tasks`, {
      method: "POST",
      headers: HUMAN,
      body: JSON.stringify({ title: "Test task", phase: 1, ...overrides })
    });
    return res.json();
  }
  const comment = (id, body, headers = HUMAN) =>
    fetch(`${baseUrl}/api/tasks/${id}/comments`, { method: "POST", headers, body: JSON.stringify(body) });
  const patch = (id, body, headers = HUMAN) =>
    fetch(`${baseUrl}/api/tasks/${id}`, { method: "PATCH", headers, body: JSON.stringify(body) });
  const texts = (task) => task.comments.map((c) => c.text);
  const countOf = (task, text) => texts(task).filter((t) => t === text).length;
  const confirmations = (task, re) => task.comments.filter((c) => c.author === "assembled-board" && re.test(c.text));

  /**
   * Runs `held` (a function that starts a request) and `other` with `held` paused after its read,
   * in the given order: the paused request is released only after `other` has finished.
   */
  async function race(text, startHeld, startOther) {
    const hold = holdWrite(store, carries(text));
    const heldRequest = settled(startHeld());
    await hold.reached;
    const otherResult = await settled(startOther());
    hold.release();
    return { held: await heldRequest, other: otherResult };
  }

  it("two comments at the same moment are both kept", async () => {
    const task = await createTask({ status: "in-progress" });
    await comment(task.id, { author: "Ann", text: "before" });
    const { held, other } = await race(
      "first",
      () => comment(task.id, { author: "Ann", text: "first" }),
      () => comment(task.id, { author: "Bob", text: "second" })
    );
    expect([held.status, other.status]).toEqual([201, 201]);
    const after = await store.get(task.id);
    expect(texts(after).sort()).toEqual(["before", "first", "second"]);
  });

  describe.each([
    ["the ordinary comment is saved first", true],
    ["the approval is saved first", false]
  ])("an ordinary comment and an approval are both kept: %s", (_name, ordinaryHeld) => {
    it("an ordinary comment and an approval are both kept", async () => {
      const task = await createTask({ requires_approval: true, status: "review" });
      const ordinary = () => comment(task.id, { author: "Ann", text: "a plain note" });
      const approve = () => comment(task.id, { author: "DennieSeth", text: "APPROVED" }, named("DennieSeth"));
      const { held, other } = ordinaryHeld
        ? await race("a plain note", ordinary, approve)
        : await race("APPROVED", approve, ordinary);
      expect([held.status, other.status]).toEqual([201, 201]);
      const after = await store.get(task.id);
      expect(countOf(after, "a plain note")).toBe(1);
      expect(countOf(after, "APPROVED")).toBe(1);
      expect(confirmations(after, /^APPROVAL RECORDED/)).toHaveLength(1);
      expect(after.comments).toHaveLength(3);
      expect(after.status).toBe("done");
      expect(after.approved_by).toBe("DennieSeth");
      expect(after.approved_at).toBe(confirmations(after, /APPROVAL RECORDED/)[0].timestamp);
    });
  });

  describe.each([["the ordinary comment is held", true], ["the note is held", false]])(
    "an ordinary comment and the provenance note: %s",
    (_name, ordinaryHeld) => {
      it("an ordinary comment and the provenance note are both kept", async () => {
        approvalProvenanceStaleNotice.mockResolvedValue("PROVENANCE NOTE: the row still reads unapproved");
        const task = await createTask({ requires_approval: true, status: "review" });
        const ordinary = () => comment(task.id, { author: "Ann", text: "a plain note" });
        const approve = () => comment(task.id, { author: "DennieSeth", text: "APPROVED" }, named("DennieSeth"));
        let held;
        let other;
        if (ordinaryHeld) {
          // The approval is saved, then the note is being added while the ordinary comment waits.
          ({ held, other } = await race("a plain note", ordinary, approve));
        } else {
          // The note's own write is held after the approval was saved; the ordinary comment goes in.
          ({ held, other } = await race("PROVENANCE NOTE", approve, ordinary));
        }
        expect([held.status, other.status]).toEqual([201, 201]);
        const after = await store.get(task.id);
        expect(countOf(after, "a plain note")).toBe(1);
        expect(texts(after).filter((t) => t.startsWith("PROVENANCE NOTE"))).toHaveLength(1);
        expect(confirmations(after, /^APPROVAL RECORDED/)).toHaveLength(1);
        expect(after.status).toBe("done");
      });
    }
  );

  describe.each([["the ordinary comment is held", true], ["the answer is held", false]])(
    "an ordinary comment and a used answer: %s",
    (_name, ordinaryHeld) => {
      const answer = (id, ref = "review-2027-01-01/t0564-ANSWER-1.md") =>
        [
          "CODEX ANSWER",
          `Card: ${id}`,
          `Answer: ${ref}`,
          "Reason: The patch was read and is right; the last round never had it.",
          "Next round: Apply the patch as it is, tests first, and change nothing else."
        ].join("\n");

      it("an ordinary comment and the record of a used answer are both kept", async () => {
        const task = await createTask({ status: "blocked" });
        await store.update(task.id, { round: ROUND_CAP });
        const other2 = await createTask({ status: "blocked" });
        await store.update(other2.id, { round: ROUND_CAP });
        const ordinary = () => comment(task.id, { author: "Ann", text: "a plain note" });
        const lift = () => comment(task.id, { author: "claude", text: answer(task.id) }, CLAUDE);
        const { held, other } = ordinaryHeld
          ? await race("a plain note", ordinary, lift)
          : await race("CODEX ANSWER", lift, ordinary);
        expect([held.status, other.status]).toEqual([201, 201]);
        const after = await store.get(task.id);
        expect(countOf(after, "a plain note")).toBe(1);
        expect(after.comments.filter((c) => c.text.startsWith("CODEX ANSWER"))).toHaveLength(1);
        expect(confirmations(after, /^ROUND LIMIT LIFTED/)).toHaveLength(1);
        expect(after.comments).toHaveLength(3);
        expect(after.round).toBe(ROUND_CAP - 1);
        expect(after.rescoped_by).toBe("Codex's answer, recorded by claude");
        expect(after.rescoped_at).toBe(confirmations(after, /^ROUND LIMIT LIFTED/)[0].timestamp);
        // The same reference on another blocked card at its limit: used on the first card.
        const second = await comment(other2.id, { author: "claude", text: answer(other2.id) }, CLAUDE);
        expect(second.status).toBe(409);
        expect((await store.get(other2.id)).round).toBe(ROUND_CAP);
      });
    }
  );

  describe.each([["the ordinary comment is held", true], ["RESCOPED is held", false]])(
    "an ordinary comment and RESCOPED: %s",
    (_name, ordinaryHeld) => {
      it("an ordinary comment and a person's RESCOPED are both kept", async () => {
        const task = await createTask({ status: "blocked" });
        await store.update(task.id, { round: ROUND_CAP });
        const ordinary = () => comment(task.id, { author: "Ann", text: "a plain note" });
        const rescope = () => comment(task.id, { author: "DennieSeth", text: "RESCOPED" }, named("DennieSeth"));
        const { held, other } = ordinaryHeld
          ? await race("a plain note", ordinary, rescope)
          : await race("RESCOPED", rescope, ordinary);
        expect([held.status, other.status]).toEqual([201, 201]);
        const after = await store.get(task.id);
        expect(countOf(after, "a plain note")).toBe(1);
        expect(countOf(after, "RESCOPED")).toBe(1);
        const conf = confirmations(after, /^RESCOPE RECORDED/);
        expect(conf).toHaveLength(1);
        expect(after.comments).toHaveLength(3);
        expect(after.round).toBe(0);
        expect(after.rescoped_by).toBe("DennieSeth");
        expect(after.rescoped_at).toBe(conf[0].timestamp);
      });
    }
  );

  describe.each([["the person is held", true], ["the runner is held", false]])(
    "a person's comment and the runner's comment: %s",
    (_name, personHeld) => {
      it("a person's comment and the runner's comment are both kept", async () => {
        const task = await createTask({ status: "in-progress" });
        const runner = new RunOrchestrator({
          store,
          hub: { broadcast: vi.fn() },
          runner: {},
          repoRoot: dir,
          taskStoreKind: kind
        });
        const person = () => comment(task.id, { author: "Ann", text: "from a person" });
        const runs = () => runner._appendComment(task.id, "assembled-board", "from the runner");
        const hold = holdWrite(store, carries(personHeld ? "from a person" : "from the runner"));
        const heldWork = personHeld ? settled(person()) : runs();
        await hold.reached;
        if (personHeld) await runs();
        else expect((await settled(person())).status).toBe(201);
        hold.release();
        await heldWork;
        const after = await store.get(task.id);
        expect(texts(after).sort()).toEqual(["from a person", "from the runner"]);
      });
    }
  );

  it("an ordinary marker stays ordinary when the card changes", async () => {
    // APPROVED posted before the card enters gated review.
    const plain = await createTask({ status: "in-progress" });
    const hold = holdWrite(store, carries("APPROVED"));
    const approve = settled(comment(plain.id, { author: "DennieSeth", text: "APPROVED" }, named("DennieSeth")));
    await hold.reached;
    await store.update(plain.id, { requires_approval: true, status: "review" });
    hold.release();
    expect((await approve).status).toBe(201);
    const a = await store.get(plain.id);
    expect(texts(a)).toEqual(["APPROVED"]);
    expect([a.status, a.approved_by, a.approved_at]).toEqual(["review", null, null]);

    // RESCOPED posted before the card reaches its limit.
    const low = await createTask({ status: "blocked" });
    await store.update(low.id, { round: 1 });
    const hold2 = holdWrite(store, carries("RESCOPED"));
    const rescope = settled(comment(low.id, { author: "DennieSeth", text: "RESCOPED" }, named("DennieSeth")));
    await hold2.reached;
    await store.update(low.id, { round: ROUND_CAP });
    hold2.release();
    expect((await rescope).status).toBe(201);
    const b = await store.get(low.id);
    expect(texts(b)).toEqual(["RESCOPED"]);
    expect([b.round, b.rescoped_by, b.rescoped_at]).toEqual([ROUND_CAP, null, null]);
  });

  it("two drags to Done at the same moment record one approval", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const held = [];
    let arrived;
    const bothHere = new Promise((resolve) => (arrived = resolve));
    const original = store.update.bind(store);
    store.update = async (id, updates, ...rest) => {
      if (updates.status === "done") {
        await new Promise((resolve) => {
          held.push({ by: updates.approved_by, resolve });
          if (held.length === 2) arrived();
        });
      }
      return original(id, updates, ...rest);
    };
    const one = settled(patch(task.id, { status: "done" }, named("alice")));
    const two = settled(patch(task.id, { status: "done" }, named("bob")));
    await bothHere;
    const [first, second] = held;
    first.resolve();
    const firstResult = await (first.by === "alice" ? one : two);
    second.resolve();
    const secondResult = await (first.by === "alice" ? two : one);
    expect(firstResult.status).toBe(200);
    expect(secondResult.status).toBe(409);
    const after = await store.get(task.id);
    expect(after.approved_by).toBe(first.by);
    expect(after.approved_at).toBe(firstResult.body.approved_at);
    expect(after.comments).toHaveLength(0);
    expect(pullDevelop).toHaveBeenCalledTimes(1);
    // A later request that does not overlap behaves as before.
    expect((await patch(task.id, { title: "renamed" })).status).toBe(200);
    expect((await store.get(task.id)).approved_by).toBe(first.by);
  });

  it.each(["done", "retired"])("a gate added while a terminal move is waiting is respected (%s)", async (target) => {
    const task = await createTask({ status: "review" });
    const hold = holdWrite(store, (method, args) => args[1]?.status === target);
    const move = settled(patch(task.id, { status: target }, AGENT));
    await hold.reached;
    await store.update(task.id, { requires_approval: true });
    hold.release();
    const res = await move;
    expect(res.status).toBe(409);
    const after = await store.get(task.id);
    expect([after.status, after.requires_approval, after.approved_by, after.approved_at]).toEqual([
      "review",
      true,
      null,
      null
    ]);
  });

  it("conditions that contradict each other fail; none overwrites another", async () => {
    const task = await createTask({ status: "review" });
    const res = await fetch(`${baseUrl}/api/tasks/${task.id}`, {
      method: "PATCH",
      headers: { ...HUMAN, "X-Board-Expected-Fields": JSON.stringify({ requires_approval: true }) },
      body: JSON.stringify({ status: "done" })
    });
    expect(res.status).toBe(409);
    expect((await store.get(task.id)).status).toBe("review");
  });

  it("a comment that can't be added gives an error", async () => {
    const task = await createTask({ status: "in-progress" });
    await comment(task.id, { author: "Ann", text: "kept" });
    let attempts = 0;
    for (const method of writeCalls(store)) {
      const original = store[method].bind(store);
      store[method] = async (...args) => {
        if (JSON.stringify(args.slice(1)).includes("refused")) {
          attempts += 1;
          throw new StaleWriteError(task.id, {}, {}, ["comments"]);
        }
        return original(...args);
      };
    }
    const res = await comment(task.id, { author: "Ann", text: "refused" });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(attempts).toBeLessThanOrEqual(3);
    expect(texts(await store.get(task.id))).toEqual(["kept"]);
  });

  it("a failing provenance note is only a warning and the approval stays", async () => {
    approvalProvenanceStaleNotice.mockResolvedValue("PROVENANCE NOTE: broken");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const task = await createTask({ requires_approval: true, status: "review" });
    for (const method of writeCalls(store)) {
      const original = store[method].bind(store);
      store[method] = async (...args) => {
        if (JSON.stringify(args.slice(1)).includes("PROVENANCE NOTE")) throw new Error("disk full");
        return original(...args);
      };
    }
    const res = await comment(task.id, { author: "DennieSeth", text: "APPROVED" }, named("DennieSeth"));
    expect(res.status).toBe(201);
    const after = await store.get(task.id);
    expect(after.status).toBe("done");
    expect(after.approved_by).toBe("DennieSeth");
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  const NAMELESS = { "Content-Type": "application/json" };
  const gateOf = (card) => [card.status, card.requires_approval, card.approved_by, card.approved_at];

  describe.each([["a named human", HUMAN], ["a nameless caller", NAMELESS], ["an agent", AGENT]])("no gate on a finished card: %s", (_who, headers) => {
    it.each(["done", "retired"])("one request cannot add the gate and move the card to %s", async (status) => {
      const task = await createTask({ status: "review" });
      expect((await patch(task.id, { status, requires_approval: true }, headers)).status).toBe(409);
      expect(gateOf(await store.get(task.id))).toEqual(["review", false, null, null]);
    });
    it.each(["done", "retired"])("the gate cannot be added to a card that is already %s", async (status) => {
      const task = await createTask({ status });
      for (const body of [{ requires_approval: true }, { requires_approval: true, status }]) {
        expect((await patch(task.id, body, headers)).status).toBe(409);
      }
      expect(gateOf(await store.get(task.id))).toEqual([status, false, null, null]);
    });
    it.each(["done", "retired"])("a gated card cannot be created as %s", async (status) => {
      const before = (await store.list()).length;
      for (const record of [{}, { approved_by: "Ann", approved_at: "2027-01-01" }]) {
        const body = JSON.stringify({ title: "x", phase: 1, status, requires_approval: true, ...record });
        expect((await fetch(`${baseUrl}/api/tasks`, { method: "POST", headers, body })).status).toBe(409);
      }
      expect(await store.list()).toHaveLength(before);
    });
    it.each([1, 0, "true", "false", "", null, {}, []])("the flag must be true or false, not %j", async (value) => {
      const res = await fetch(`${baseUrl}/api/tasks`, { method: "POST", headers, body: JSON.stringify({ title: "x", phase: 1, requires_approval: value }) });
      expect(res.status).toBe(400);
      const task = await createTask({ status: "review", requires_approval: true });
      expect((await patch(task.id, { requires_approval: value }, headers)).status).toBe(headers === AGENT ? 409 : 400);
      expect(gateOf(await store.get(task.id))).toEqual(["review", true, null, null]);
    });
  });

  it("what was allowed with the gate stays allowed", async () => {
    const open = await createTask({ status: "review" });
    expect((await patch(open.id, { requires_approval: true })).status).toBe(200);
    expect((await patch(open.id, { requires_approval: true, status: "done" })).status).toBe(200);
    const approved = await store.get(open.id);
    expect([approved.status, Boolean(approved.approved_by), Boolean(approved.approved_at)]).toEqual(["done", true, true]);
    const retired = await createTask({ status: "review", requires_approval: true });
    expect((await patch(retired.id, { requires_approval: true, status: "retired" })).status).toBe(200);
    expect(gateOf(await store.get(retired.id))).toEqual(["retired", true, null, null]);
    const finished = await createTask({ status: "done" });
    expect((await patch(finished.id, { requires_approval: true, status: "review" })).status).toBe(200);
    expect(gateOf(await store.get(finished.id))).toEqual(["review", true, null, null]);
    const cleared = await createTask({ status: "review", requires_approval: true });
    expect((await patch(cleared.id, { requires_approval: false })).status).toBe(200);
    expect(gateOf(await store.get(cleared.id))).toEqual(["review", false, null, null]);
  });

  it("a nameless request that saw no gate cannot clear one that was set since", async () => {
    const task = await createTask({ status: "review" });
    const { held, other } = await race(
      '"requires_approval":false',
      () => patch(task.id, { requires_approval: false }, NAMELESS),
      () => patch(task.id, { requires_approval: true })
    );
    expect([held.status, other.status]).toEqual([409, 200]);
    expect(gateOf(await store.get(task.id))).toEqual(["review", true, null, null]);
  });

  it.each(["done", "retired"])("a gate for an open card is refused when the card is %s by then", async (status) => {
    const task = await createTask({ status: "review" });
    const { held, other } = await race(
      '"requires_approval":true',
      () => patch(task.id, { requires_approval: true }),
      () => patch(task.id, { status }, NAMELESS)
    );
    expect([held.status, other.status]).toEqual([409, 200]);
    expect(gateOf(await store.get(task.id))).toEqual([status, false, null, null]);
  });

  it("clearing the gate is refused when the card was approved by then, and the approval stays", async () => {
    const task = await createTask({ status: "review", requires_approval: true });
    const { held, other } = await race(
      '"requires_approval":false',
      () => patch(task.id, { requires_approval: false }),
      () => patch(task.id, { status: "done" }, named("DennieSeth"))
    );
    expect([held.status, other.status]).toEqual([409, 200]);
    const after = await store.get(task.id);
    expect([after.status, after.requires_approval, after.approved_by]).toEqual(["done", true, "DennieSeth"]);
  });

  it("a comment and a new title do not stop a change of the gate", async () => {
    const task = await createTask({ status: "review" });
    const { held, other } = await race(
      '"requires_approval":true',
      () => patch(task.id, { requires_approval: true }),
      async () => {
        await comment(task.id, { author: "Ann", text: "meanwhile" });
        return patch(task.id, { title: "renamed" });
      }
    );
    expect([held.status, other.status]).toEqual([200, 200]);
    const after = await store.get(task.id);
    expect([after.title, after.requires_approval, texts(after)]).toEqual(["renamed", true, ["meanwhile"]]);
  });

  it.each([
    ["done by an agent", { status: "done" }, AGENT],
    ["done by a person", { status: "done" }, HUMAN],
    ["retired by a nameless caller", { status: "retired" }, NAMELESS],
    ["cleared by a nameless caller", { requires_approval: false }, NAMELESS]
  ])("a card that is created after the read is not changed unchecked: %s", async (_what, body, headers) => {
    const get = store.get.bind(store);
    const update = store.update.bind(store);
    let blind = true;
    store.get = async (id) => (blind ? null : get(id));
    store.update = async (...args) => {
      blind = false;
      return update(...args);
    };
    await store.create(makeTask({ id: "T-9001", status: "review", requires_approval: true }));
    const res = await patch("T-9001", body, headers);
    blind = false;
    expect(res.status).toBe(404);
    expect(gateOf(await get("T-9001"))).toEqual(["review", true, null, null]);
  });

  it("a card that is deleted while a comment is written does not come back", async () => {
    const task = await createTask({ status: "in-progress" });
    const hold = holdWrite(store, carries("late"));
    const posted = settled(comment(task.id, { author: "Ann", text: "late" }));
    await hold.reached;
    await store.remove(task.id);
    hold.release();
    const res = await posted;
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await store.get(task.id)).toBe(null);
  });

  it("a status that changes while a comment is written stays", async () => {
    const task = await createTask({ status: "in-progress" });
    const hold = holdWrite(store, carries("late"));
    const posted = settled(comment(task.id, { author: "Ann", text: "late" }));
    await hold.reached;
    await store.update(task.id, { status: "blocked", title: "changed" });
    hold.release();
    expect((await posted).status).toBe(201);
    const after = await store.get(task.id);
    expect([after.status, after.title, texts(after)]).toEqual(["blocked", "changed", ["late"]]);
  });
});

describe("DbTaskStore: a write brings back no older value", () => {
  it("a status saved between update()'s first read and its transaction stays", async () => {
    const store = new DbTaskStore(":memory:");
    try {
      await store.create(makeTask({ id: "T-9001", status: "in-progress" }));
      const originalGet = store.get.bind(store);
      let release;
      const gate = new Promise((resolve) => (release = resolve));
      let reach;
      const reached = new Promise((resolve) => (reach = resolve));
      let held = false;
      store.get = async (id) => {
        const card = await originalGet(id);
        if (!held) {
          held = true;
          reach();
          await gate;
        }
        return card;
      };
      const renamed = store.update("T-9001", { title: "renamed" });
      await reached;
      store.db.prepare("UPDATE tasks SET status = 'blocked' WHERE id = 'T-9001'").run();
      release();
      await renamed;
      store.get = originalGet;
      const after = await store.get("T-9001");
      expect([after.title, after.status]).toEqual(["renamed", "blocked"]);
    } finally {
      store.close();
    }
  });
});

describe.each(STORES)("addComment on the %s store", (kind) => {
  let dir;
  let store;
  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-addcomment-"));
    store = kind === "fs" ? new FsTaskStore(dir) : new DbTaskStore(":memory:");
    await store.create(
      makeTask({ id: "T-9002", status: "review", comments: [{ author: "a", text: "old", timestamp: "2027-01-01T00:00:00.000Z" }] })
    );
  });
  afterEach(async () => {
    if (kind === "db") store.close();
    await rmTemp(dir);
  });
  const note = (text) => ({ author: "x", text, timestamp: "2027-01-01T01:00:00.000Z" });

  it("appends to the comments as they are when it writes, with a patch, in one operation", async () => {
    const updated = await store.addComment("T-9002", [note("one"), note("two")], { patch: { status: "blocked" } });
    expect(updated.comments.map((c) => c.text)).toEqual(["old", "one", "two"]);
    expect(updated.status).toBe("blocked");
  });

  it("refuses, and saves nothing, when an expected field differs", async () => {
    await expect(store.addComment("T-9002", note("nope"), { expected: { status: "done" }, patch: { status: "done" } })).rejects.toBeInstanceOf(StaleWriteError);
    const after = await store.get("T-9002");
    expect([after.status, after.comments.length]).toEqual(["review", 1]);
  });

  it("refuses a card that does not exist", async () => {
    await expect(store.addComment("T-0000", note("x"))).rejects.toThrow(/not found/);
    expect(await store.get("T-0000")).toBe(null);
  });
});
