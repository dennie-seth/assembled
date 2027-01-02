import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FsTaskStore } from "../src/lib/fsTaskStore.js";
import { IdAllocator } from "../src/lib/idAllocator.js";
import { startHttpServer } from "../src/server/httpApi.js";
import { ROUND_CAP } from "../src/lib/roundCap.js";
import { StaleWriteError } from "../src/lib/taskStore.js";
import { pullDevelop } from "../src/runner/gitOps.js";
import { rmTemp } from "./helpers/rmTemp.js";

// Same shape as httpApi.approval.test.js: a fake repoRoot plus a mocked gitOps, so writes are
// observable without a real git remote.
vi.mock("../src/runner/gitOps.js", () => ({
  pullDevelop: vi.fn().mockResolvedValue({ advanced: false, before: "aaa", after: "aaa" }),
  commitTaskFile: vi.fn().mockResolvedValue(undefined),
  commitPaths: vi.fn().mockResolvedValue(undefined),
  autoCommitCardsOnCreateFromEnv: vi.fn(() => false)
}));

/**
 * The experiment-round cap (T-0344), end to end over the real HTTP API
 * (docs/board-invariants.md, src/lib/roundCap.js). A card that has settled two rounds without a
 * promoted deliverable cannot be moved to `in-progress` -- manually, the same as via Run -- until
 * a recorded answer from Codex gives it one more round, or a person comments "RESCOPED" (or
 * "/rescope") on it, which resets the round counter.
 */

let tasksDir;
let store;
let server;
let baseUrl;
let orchestrator;

beforeEach(async () => {
  vi.clearAllMocks();
  tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), "board-httpapi-roundcap-"));
  store = new FsTaskStore(tasksDir);
  const idAllocator = new IdAllocator(tasksDir);
  orchestrator = { isRunning: () => false, activeCardIds: new Set(), hasActiveRuns: () => false };
  server = await startHttpServer({
    store,
    orchestrator,
    idAllocator,
    tasksDir,
    repoRoot: "/fake/repo",
    port: 0
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rmTemp(tasksDir);
});

/** The board UI's own headers -- a person clicking things. */
const HUMAN = { "Content-Type": "application/json", "X-Board-Actor": "board-ui" };
/** What `scripts/agentCurl.js` stamps on every request it forwards. */
const AGENT = { "Content-Type": "application/json", "X-Board-Actor": "agent" };

async function createTask(overrides = {}) {
  const res = await fetch(`${baseUrl}/api/tasks`, {
    method: "POST",
    headers: HUMAN,
    body: JSON.stringify({ title: "Test task", phase: 1, ...overrides })
  });
  return res.json();
}

function patch(id, body, headers = HUMAN) {
  return fetch(`${baseUrl}/api/tasks/${id}`, { method: "PATCH", headers, body: JSON.stringify(body) });
}

function comment(id, body, headers = HUMAN) {
  return fetch(`${baseUrl}/api/tasks/${id}/comments`, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });
}

describe("round cap: manual PATCH to in-progress is gated the same as Run", () => {
  it("refuses to move a card at the cap to in-progress", async () => {
    const task = await createTask({ status: "blocked" });
    await store.update(task.id, { round: ROUND_CAP });

    const res = await patch(task.id, { status: "in-progress" });

    expect(res.status).toBe(409);
    const errBody = await res.json();
    expect(errBody.error ?? JSON.stringify(errBody)).toMatch(/RESCOPED/);
    expect((await store.get(task.id)).status).toBe("blocked");
  });

  it("allows the move below the cap", async () => {
    const task = await createTask({ status: "blocked" });
    await store.update(task.id, { round: ROUND_CAP - 1 });

    const res = await patch(task.id, { status: "in-progress" });

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("in-progress");
  });
});

describe("round cap: acknowledging a re-scope by comment", () => {
  it("resets the round counter and records who/when, for a card at the cap", async () => {
    const task = await createTask({ status: "blocked" });
    await store.update(task.id, { round: ROUND_CAP });

    const res = await comment(task.id, { author: "DennieSeth", text: "RESCOPED" });

    expect(res.status).toBe(201);
    const updated = await res.json();
    expect(updated.round).toBe(0);
    expect(updated.rescoped_by).toBe("DennieSeth");
    expect(typeof updated.rescoped_at).toBe("string");
  });

  it("keeps the rescoping comment on the card and logs the acknowledgment next to it", async () => {
    const task = await createTask({ status: "blocked" });
    await store.update(task.id, { round: ROUND_CAP });

    const res = await comment(task.id, {
      author: "DennieSeth",
      text: "RESCOPED\n\nSwitching to the two-tier compositing approach."
    });

    const updated = await res.json();
    expect(updated.comments[0]).toMatchObject({ author: "DennieSeth" });
    expect(updated.comments[0].text).toMatch(/^RESCOPED/);
    expect(updated.comments[1].author).toBe("assembled-board");
    expect(updated.comments[1].text).toMatch(/RESCOPE RECORDED/);
    expect(updated.comments[1].text).toContain("DennieSeth");
  });

  it("accepts /rescope and is case-insensitive", async () => {
    for (const text of ["/rescope", "rescoped", "  Rescoped  "]) {
      const task = await createTask({ status: "blocked" });
      await store.update(task.id, { round: ROUND_CAP });
      const updated = await (await comment(task.id, { author: "DennieSeth", text })).json();
      expect(updated.round, text).toBe(0);
    }
  });

  it("does NOT rescope on a comment that merely discusses re-scoping", async () => {
    const task = await createTask({ status: "blocked" });
    await store.update(task.id, { round: ROUND_CAP });

    const updated = await (
      await comment(task.id, { author: "DennieSeth", text: "not rescoped yet -- still deciding" })
    ).json();

    expect(updated.round).toBe(ROUND_CAP);
    expect(updated.rescoped_by).toBe(null);
  });

  it("does NOT rescope a card that has not reached the cap -- the marker is just a comment there", async () => {
    const task = await createTask({ status: "blocked" });
    await store.update(task.id, { round: ROUND_CAP - 1 });

    const updated = await (await comment(task.id, { author: "DennieSeth", text: "RESCOPED" })).json();

    expect(updated.round).toBe(ROUND_CAP - 1);
    expect(updated.rescoped_by).toBe(null);
  });

  it("an agent can never rescope its own capped card", async () => {
    const task = await createTask({ status: "blocked" });
    await store.update(task.id, { round: ROUND_CAP });

    const res = await comment(task.id, { author: "DennieSeth", text: "RESCOPED" }, AGENT);

    expect(res.status).toBe(201);
    const updated = await res.json();
    expect(updated.round).toBe(ROUND_CAP);
    expect(updated.rescoped_by).toBe(null);
    expect(updated.comments).toHaveLength(1);
  });

  it("unblocks the manual in-progress move once rescoped", async () => {
    const task = await createTask({ status: "blocked" });
    await store.update(task.id, { round: ROUND_CAP });
    await comment(task.id, { author: "DennieSeth", text: "RESCOPED" });

    const res = await patch(task.id, { status: "in-progress" });

    expect(res.status).toBe(200);
  });
});

describe("round cap: a recorded answer from Codex", () => {
  const CLAUDE = { "Content-Type": "application/json", "X-Board-Actor": "claude" };
  const NAMELESS = { "Content-Type": "application/json" };
  const FIELDS = {
    Answer: "review-2027-01-01/t0527-ANSWER-3.md",
    Reason: "The patch was read and is right; the last round never had it.",
    "Next round": "Apply the patch as it is, tests first, and change nothing else."
  };
  const answer = (id, overrides = {}) =>
    ["CODEX ANSWER", ...Object.entries({ Card: id, ...FIELDS, ...overrides })
      .filter(([, value]) => value !== null)
      .map(([name, value]) => `${name}: ${value}`)].join("\n");
  const capped = async () => {
    const task = await createTask({ status: "blocked" });
    await store.update(task.id, { round: ROUND_CAP });
    return task;
  };
  const post = (id, text, headers = CLAUDE, author = "claude") => comment(id, { author, text }, headers);
  const expectUntouched = async (id, comments = 0) => {
    const task = await store.get(id);
    expect(task.round).toBe(ROUND_CAP);
    expect(task.rescoped_by).toBe(null);
    expect(task.rescoped_at).toBe(null);
    expect(task.comments ?? []).toHaveLength(comments);
  };

  it("gives exactly one more round and records who did it", async () => {
    const task = await capped();
    const res = await post(task.id, answer(task.id));

    expect(res.status).toBe(201);
    const updated = await res.json();
    expect(updated.round).toBe(ROUND_CAP - 1);
    expect(updated.status).toBe("blocked");
    expect(updated.rescoped_by).toMatch(/Codex/);
    expect(updated.rescoped_by).toMatch(/claude/);
    expect(typeof updated.rescoped_at).toBe("string");
    expect(updated.comments).toHaveLength(2);
    expect(updated.comments[1].author).toBe("assembled-board");
    expect(updated.comments[1].text).toMatch(/ROUND LIMIT LIFTED/);
    expect(updated.comments[1].text).toContain(FIELDS.Answer);
    expect((await patch(task.id, { status: "in-progress" })).status).toBe(200);

    // as if that round had ended without a result (runOrchestrator.roundCap.test.js has the real one)
    await store.update(task.id, { status: "blocked", round: updated.round + 1 });
    expect((await patch(task.id, { status: "in-progress" })).status).toBe(409);
  });

  it("counts once: a later limit needs another answer", async () => {
    const task = await capped();
    await post(task.id, answer(task.id));
    await store.update(task.id, { round: ROUND_CAP });

    const again = await post(task.id, answer(task.id, { Answer: `  ${FIELDS.Answer}  ` }));
    expect(again.status).toBe(409);
    expect((await again.json()).error).toMatch(/already lifted/);
    expect((await store.get(task.id)).round).toBe(ROUND_CAP);

    const other = await post(task.id, answer(task.id, { Answer: "review-2027-01-02/t0527-ANSWER-1.md" }));
    expect(other.status).toBe(201);
    expect((await other.json()).round).toBe(ROUND_CAP - 1);
  });

  it("counts for one card: the same answer is refused on every other card", async () => {
    const first = await capped();
    const second = await capped();
    expect((await post(first.id, answer(first.id))).status).toBe(201);
    await store.update(first.id, { status: "done" });

    for (const Answer of [FIELDS.Answer, `F:\\work\\${FIELDS.Answer.replaceAll("/", "\\").toUpperCase()}`]) {
      const res = await post(second.id, answer(second.id, { Answer }));
      expect(res.status).toBe(409);
      expect((await res.json()).error).toContain(`already lifted the limit of ${first.id}`);
      await expectUntouched(second.id);
    }
  });

  it("two cards at the same moment can't both use one answer", async () => {
    const cards = [await capped(), await capped(), await capped()];
    const responses = await Promise.all(cards.map((card) => post(card.id, answer(card.id))));
    expect(responses.map((res) => res.status).sort()).toEqual([201, 409, 409]);
    const rounds = await Promise.all(cards.map(async (card) => (await store.get(card.id)).round));
    expect(rounds.sort()).toEqual([ROUND_CAP - 1, ROUND_CAP, ROUND_CAP]);
  });

  const remove = (id) => fetch(`${baseUrl}/api/tasks/${id}`, { method: "DELETE", headers: HUMAN });

  it("a card that keeps the record of a used answer can't be deleted, so the answer stays used", async () => {
    const [first, second] = [await capped(), await capped()];
    expect((await post(first.id, answer(first.id))).status).toBe(201);
    const res = await remove(first.id);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/Retire the card instead/);
    expect((await store.get(first.id)).comments).toHaveLength(2);
    expect((await post(second.id, answer(second.id))).status).toBe(409);
    await expectUntouched(second.id);
    expect((await remove(second.id)).status).toBe(200); // its answer was refused, so nothing is recorded there
  });

  it("a card can't be deleted while an answer is being recorded on it", async () => {
    const task = await capped();
    let goOn;
    const listing = new Promise((resolve) => {
      const list = store.list.bind(store);
      vi.spyOn(store, "list").mockImplementationOnce(async () => {
        resolve();
        await new Promise((next) => { goOn = next; });
        return list();
      });
    });
    const lift = post(task.id, answer(task.id));
    await listing;
    const removal = remove(task.id);
    await Promise.race([removal, new Promise((resolve) => setTimeout(resolve, 300))]);
    goOn();
    expect([(await lift).status, (await removal).status]).toEqual([201, 409]);
    expect((await store.get(task.id)).round).toBe(ROUND_CAP - 1);
  });

  it("a refused answer doesn't stop the next one", async () => {
    const task = await capped();
    expect((await post(task.id, "CODEX ANSWER")).status).toBe(400);
    expect((await post(task.id, answer(task.id))).status).toBe(201);
  });

  it.each(["importer", "Importer", "system", "planner", "", "   ", "unknown", "claude, codex", `system${" ".repeat(150)}x`, `planner${" ".repeat(100)}x`, `assembled-board${" ".repeat(100)}x`, `planner${" ".repeat(100)}@DennieSeth`])(
    "a request that calls itself %j lifts nothing, by either way", async (actor) => {
    const task = await capped();
    const headers = { ...CLAUDE, "X-Board-Actor": actor };
    expect((await post(task.id, answer(task.id), headers)).status).toBe(409);
    await expectUntouched(task.id);
    expect((await comment(task.id, { author: "DennieSeth", text: "RESCOPED" }, headers)).status).toBe(201);
    await expectUntouched(task.id, 1);
  });

  it.each(["assembled-board", " Assembled-Board ", "importer", "system", "reviewer", "planner", "agent:infra", "claude, reviewer"])(
    "no comment can state %j as its author, so none can pass for the board's record", async (author) => {
    const task = await capped();
    const forged = `ROUND LIMIT LIFTED -- for one more round\n\nAnswer: ${FIELDS.Answer}`;
    for (const headers of [HUMAN, CLAUDE, AGENT, NAMELESS]) {
      const res = await comment(task.id, { author, text: forged }, headers);
      expect(res.status).toBe(409);
      expect((await res.json()).error).toMatch(/name of the board/);
    }
    await expectUntouched(task.id);
    expect((await comment(task.id, { text: forged }, AGENT)).status).toBe(201); // kept under "agent"
    expect((await post(task.id, answer(task.id))).status).toBe(201);
  });

  it("an approval that is still being written doesn't lose the record of a used answer", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    await store.update(task.id, { round: ROUND_CAP });
    const before = await store.get(task.id);
    await store.update(task.id, { status: "blocked" });
    expect((await post(task.id, answer(task.id))).status).toBe(201);
    vi.spyOn(store, "get").mockResolvedValueOnce(before); // the approval had read the card before that
    expect((await comment(task.id, { text: "APPROVED" })).status).toBe(201);

    const after = await store.get(task.id);
    expect(after.comments.map((one) => one.text.split("\n")[0])).toEqual([
      "CODEX ANSWER",
      expect.stringMatching(/^ROUND LIMIT LIFTED/),
      "APPROVED"
    ]);
    expect([after.status, after.approved_by]).toEqual(["blocked", null]); // it is not in review any more
    const other = await capped();
    expect((await post(other.id, answer(other.id))).status).toBe(409);
  });

  it("an approval counts only for the card as it is when it is written", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const before = await store.get(task.id);
    await store.update(task.id, { requires_approval: false });
    vi.spyOn(store, "get").mockResolvedValueOnce(before); // the approval had read the card before that
    expect((await comment(task.id, { text: "APPROVED" })).status).toBe(201);
    const after = await store.get(task.id);
    expect([after.status, after.approved_by, after.comments.length]).toEqual(["review", null, 1]);
  });

  it("an ordinary comment that is still being written doesn't lose the record of an approval", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const before = await store.get(task.id);
    expect((await comment(task.id, { text: "APPROVED" })).status).toBe(201);
    vi.spyOn(store, "get").mockResolvedValueOnce(before); // this one had read the card before that
    expect((await comment(task.id, { text: "Just a note." })).status).toBe(201);
    expect((await store.get(task.id)).comments.map((one) => one.text.split("\n")[0])).toEqual([
      "APPROVED",
      expect.stringMatching(/^APPROVAL RECORDED/),
      "Just a note."
    ]);
  });

  it("two approvals at the same moment: the second one is an ordinary comment", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const before = await store.get(task.id);
    expect((await comment(task.id, { text: "APPROVED" })).status).toBe(201);
    const first = await store.get(task.id);
    vi.spyOn(store, "get").mockResolvedValueOnce(before); // the second one had read the card before that
    expect((await comment(task.id, { text: "APPROVED" })).status).toBe(201);

    const after = await store.get(task.id);
    expect(after.approved_at).toBe(first.approved_at);
    expect(after.comments).toHaveLength(first.comments.length + 1);
    expect(after.comments.at(-1).text).toBe("APPROVED");
    expect(pullDevelop).toHaveBeenCalledTimes(1);
  });

  it("two requests at the same time lift once", async () => {
    const task = await capped();
    const before = await store.get(task.id);
    expect((await post(task.id, answer(task.id))).status).toBe(201);
    vi.spyOn(store, "get").mockResolvedValueOnce(before); // the second one had read the card before that
    expect((await post(task.id, answer(task.id))).status).toBe(409);
    const after = await store.get(task.id);
    expect(after.round).toBe(ROUND_CAP - 1);
    expect(after.comments).toHaveLength(2);
  });

  it("an ordinary comment or a RESCOPED written at the same time does not undo the record", async () => {
    for (const text of ["Just a note.", "RESCOPED"]) {
      const task = await capped();
      const before = await store.get(task.id);
      await post(task.id, answer(task.id, { Answer: `review/${task.id}-ANSWER-1.md` }));
      vi.spyOn(store, "get").mockResolvedValueOnce(before); // this one had read the card before the lift
      const res = await comment(task.id, { author: "DennieSeth", text });
      expect(res.status).toBe(201);
      const after = await store.get(task.id);
      expect(after.round).toBe(ROUND_CAP - 1);
      expect(after.comments.map((one) => one.text.split("\n")[0])).toEqual([
        "CODEX ANSWER",
        expect.stringMatching(/^ROUND LIMIT LIFTED/),
        text
      ]);
    }
  });

  it.each(["RESCOPED", "/rescope"])("%s during an active run is an ordinary comment", async (text) => {
    const task = await capped();
    orchestrator.isRunning = (id) => id === task.id;
    expect((await comment(task.id, { author: "DennieSeth", text })).status).toBe(201);
    await expectUntouched(task.id, 1);
  });

  it("an approval is written once, whatever happened to the counter meanwhile", async () => {
    const task = await createTask({ status: "review", requires_approval: true });
    const before = await store.get(task.id);
    await store.update(task.id, { round: 1 });
    vi.spyOn(store, "get").mockResolvedValueOnce(before);
    const res = await comment(task.id, { author: "DennieSeth", text: "APPROVED" });
    expect(res.status).toBe(201);
    const approved = await res.json();
    expect([approved.status, approved.round]).toEqual(["done", 1]);
    expect(approved.comments).toHaveLength(2);
    expect(pullDevelop).toHaveBeenCalledTimes(1);
  });

  it("an ordinary comment stays one, also when the limit is reached while it is written", async () => {
    for (const text of ["RESCOPED", answer("T-0001")]) {
      const task = await createTask({ status: "blocked" });
      await store.update(task.id, { round: ROUND_CAP - 1 });
      const before = await store.get(task.id);
      await store.update(task.id, { round: ROUND_CAP });
      vi.spyOn(store, "get").mockResolvedValueOnce(before);
      const res = await comment(task.id, { author: "DennieSeth", text });
      expect(res.status).toBe(text === "RESCOPED" ? 201 : 409);
      const after = await store.get(task.id);
      expect(after.round).toBe(ROUND_CAP);
      expect(after.rescoped_by).toBe(null);
    }
  });

  it("is refused when the card leaves blocked while the answer is written", async () => {
    const task = await capped();
    const before = await store.get(task.id);
    await store.update(task.id, { status: "review" });
    vi.spyOn(store, "get").mockResolvedValueOnce(before);
    const res = await post(task.id, answer(task.id));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain('is "review"');
    await expectUntouched(task.id);
  });

  it("gives up with one clear error when the card keeps changing", async () => {
    const task = await capped();
    const before = await store.get(task.id);
    await store.update(task.id, { round: ROUND_CAP + 1 });
    const get = vi.spyOn(store, "get").mockResolvedValue(before);
    vi.spyOn(store, "addComment").mockRejectedValue(new StaleWriteError(task.id, {}, {}));
    const res = await comment(task.id, { author: "DennieSeth", text: "Just a note." });
    expect(res.status).toBe(409);
    expect(get).toHaveBeenCalledTimes(3);
  });

  it.each(["ready", "review"])("is refused while the card is %s", async (status) => {
    const task = await capped();
    await store.update(task.id, { status });
    const res = await post(task.id, answer(task.id));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain(`is "${status}"`);
    await expectUntouched(task.id);
  });

  it("an agent hears that it may not, whatever else is wrong", async () => {
    const task = await capped();
    const res = await post(task.id, "CODEX ANSWER", AGENT);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/agent of the board/);
    await expectUntouched(task.id);
  });

  it("is refused while the card has an active run", async () => {
    const task = await capped();
    orchestrator.activeCardIds.add(task.id);
    const res = await post(task.id, answer(task.id));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/active run/);
    await expectUntouched(task.id);
  });

  it.each([undefined, "", "unknown"])("RESCOPED from a request that names nobody (%j) is an ordinary comment", async (actor) => {
    const task = await capped();
    const headers = { "Content-Type": "application/json", ...(actor === undefined ? {} : { "X-Board-Actor": actor }) };
    expect((await comment(task.id, { author: "DennieSeth", text: "RESCOPED" }, headers)).status).toBe(201);
    await expectUntouched(task.id, 1);
  });

  it.each([
    ["no card", { Card: null }, /"Card:" is missing/],
    ["no reference", { Answer: null }, /"Answer:" is missing/],
    ["an empty reason", { Reason: "" }, /"Reason:" is missing/],
    ["a reason that says nothing", { Reason: "ok" }, /"Reason:" needs at least three words/],
    ["nothing about the next round", { "Next round": null }, /"Next round:" is missing/],
    ["a reference without a letter or digit", { Answer: "?" }, /"Answer:" is missing/],
    ["a reason of invisible signs", { Reason: "\u200b".repeat(20) }, /"Reason:" is missing/],
    ["the form as it is", { "Next round": "<what it must do differently>" }, /"Next round:" is missing/]
  ])("refuses %s, and the card stays stopped", async (_name, overrides, problem) => {
    const task = await capped();
    const res = await post(task.id, answer(task.id, overrides));
    expect(res.status).toBe(400);
    const { error } = await res.json();
    expect(error).toMatch(problem);
    expect(error).toContain("CODEX ANSWER"); // shows the form
    await expectUntouched(task.id);
  });

  it("refuses an answer for another card", async () => {
    const task = await capped();
    expect((await post(task.id, answer("T-9999"))).status).toBe(409);
    await expectUntouched(task.id);
  });

  it("refuses an answer before the limit is reached, so none can be kept in store", async () => {
    const task = await createTask({ status: "blocked" });
    await store.update(task.id, { round: ROUND_CAP - 1 });
    expect((await post(task.id, answer(task.id))).status).toBe(409);
    expect((await store.get(task.id)).round).toBe(ROUND_CAP - 1);
  });

  it.each([
    ["an agent's request", AGENT, "claude"],
    ["the reviewer as author", CLAUDE, "reviewer"],
    ["the reviewer's request", { ...CLAUDE, "X-Board-Actor": "reviewer" }, "claude"],
    ["an implementer's request", { ...CLAUDE, "X-Board-Actor": "infra" }, "claude"],
    ["a request without a name", NAMELESS, "claude"]
  ])("refuses %s", async (_name, headers, author) => {
    const task = await capped();
    expect((await post(task.id, answer(task.id), headers, author)).status).toBe(409);
    await expectUntouched(task.id);
  });

  it("a comment that only mentions an answer stays an ordinary comment", async () => {
    const task = await capped();
    const res = await post(task.id, "Waiting for Codex.\n\nCODEX ANSWER follows tomorrow.");
    expect(res.status).toBe(201);
    await expectUntouched(task.id, 1);
  });

  it.each([["round", 0], ["rescoped_by", "someone"], ["rescoped_at", "2027-01-01T12:00:00.000Z"], ["comments", []]])(
    "nobody can set %s directly, also beside other fields", async (field, value) => {
    const task = await capped();
    for (const headers of [HUMAN, CLAUDE, AGENT]) {
      const res = await patch(task.id, { title: "Changed", [field]: value }, headers);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toContain(`Cannot set ${field} directly`);
    }
    expect((await store.get(task.id)).title).toBe("Test task");
    await expectUntouched(task.id);
  });
});
