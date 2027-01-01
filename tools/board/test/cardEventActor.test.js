import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DbTaskStore } from "../src/lib/db/dbTaskStore.js";
import { FsTaskStore } from "../src/lib/fsTaskStore.js";
import { IdAllocatorDb } from "../src/lib/db/idAllocatorDb.js";
import { IdAllocator } from "../src/lib/idAllocator.js";
import { startHttpServer } from "../src/server/httpApi.js";
import { recordedActorFromHeaders } from "../src/lib/approvalGate.js";
import { readAcceptanceEdit, findAcceptanceSection } from "../src/runner/acceptanceFreeze.js";
import { rmTemp } from "./helpers/rmTemp.js";
import { createTask, patchTask, addComment, uploadAttachment, removeAttachment, deleteTask } from "../src/client/api.js";

vi.mock("../src/runner/gitOps.js", () => ({
  pullDevelop: vi.fn().mockResolvedValue({ advanced: false, before: "aaa", after: "aaa" }),
  commitTaskFile: vi.fn().mockResolvedValue(undefined),
  commitPaths: vi.fn().mockResolvedValue(undefined),
  autoCommitCardsOnCreateFromEnv: vi.fn(() => false)
}));

// A real, valid 1x1 transparent PNG.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

let tmp;
let dataDir;
let store;
let server;
let baseUrl;

async function startServer(repoRoot) {
  server = await startHttpServer({
    store,
    idAllocator: new IdAllocatorDb(store.db),
    tasksDir: path.join(tmp, "tasks"),
    repoRoot,
    dataDir,
    taskStoreKind: "db",
    hub: { broadcast: vi.fn() },
    port: 0
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}

beforeEach(async () => {
  delete process.env.BOARD_HUMAN_ACTOR;
  process.env.BOARD_READY_TOKEN = "tok";
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), "board-event-actor-"));
  dataDir = path.join(tmp, "data");
  await fs.mkdir(dataDir, { recursive: true });
  store = new DbTaskStore(path.join(tmp, "board.db"));
  await startServer(undefined);
});

afterEach(async () => {
  delete process.env.BOARD_HUMAN_ACTOR;
  delete process.env.BOARD_READY_TOKEN;
  await new Promise((resolve) => server.close(resolve));
  store.close();
  await rmTemp(tmp);
});

const hdr = (actor) => ({ "Content-Type": "application/json", ...(actor === undefined ? {} : { "X-Board-Actor": actor }) });

async function create(actor, overrides = {}) {
  const res = await fetch(`${baseUrl}/api/tasks`, {
    method: "POST",
    headers: hdr(actor),
    body: JSON.stringify({ title: "T", phase: 1, ...overrides })
  });
  return res.json();
}

function events(id) {
  return store.db.prepare("SELECT action, actor FROM card_events WHERE task_id = ? ORDER BY id").all(id);
}
const lastActor = (id) => events(id).at(-1).actor;

describe("recordedActorFromHeaders", () => {
  const h = (v) => (v === undefined ? {} : { "x-board-actor": v });
  it("keeps one trimmed name as sent", () => {
    expect(recordedActorFromHeaders(h("  Alice B  "))).toBe("Alice B");
    expect(recordedActorFromHeaders(h("board-ui"))).toBe("board-ui");
  });
  it.each([undefined, "", "   ", "unknown", "UNKNOWN", "a, b", "a,b", ",", "system", "SYSTEM", "System", "importer", "Importer"])(
    "records %j as unknown",
    (v) => {
      expect(recordedActorFromHeaders(h(v))).toBe("unknown");
    }
  );
  it("cuts a long name to 100 characters", () => {
    expect(recordedActorFromHeaders(h("x".repeat(250)))).toBe("x".repeat(100));
  });
  it("checks the stored name: system plus many spaces and a letter is unknown", () => {
    expect(recordedActorFromHeaders(h(`system${" ".repeat(94)}x`))).toBe("unknown");
    expect(recordedActorFromHeaders(h(`importer${" ".repeat(150)}x`))).toBe("unknown");
  });
  it.each(["@DennieSeth", "dennieseth", "Dennie Seth", "  DENNIE-seth the great "])(
    "marks a name containing the operator's as self-reported: %j",
    (v) => {
      expect(recordedActorFromHeaders(h(v))).toBe(`${v.trim()} (self-reported)`);
    }
  );
  it("adds the mark once only", () => {
    expect(recordedActorFromHeaders(h("@DennieSeth (self-reported)"))).toBe("@DennieSeth (self-reported)");
  });
  it("keeps the mark, once, when the sent operator name already ends with it and is long", () => {
    const mark = " (self-reported)";
    const base = `@DennieSeth${"x".repeat(90)}`;
    const exact100 = `${"@DennieSeth".padEnd(100 - mark.length, "x")}${mark}`;
    expect(exact100.length).toBe(100);
    for (const sent of [`${base}${mark}`, `${base}${mark}${mark}`, exact100]) {
      const out = recordedActorFromHeaders(h(sent));
      expect(out.length).toBeLessThanOrEqual(100);
      expect(out.endsWith(mark)).toBe(true);
      expect(out.slice(0, -mark.length).includes(mark)).toBe(false);
    }
    expect(recordedActorFromHeaders(h(exact100))).toBe(exact100);
  });
  it("uses its own BOARD_HUMAN_ACTOR and ignores an operator with no letters or digits", () => {
    expect(recordedActorFromHeaders(h("Zed Q"), { BOARD_HUMAN_ACTOR: "@zedq" })).toBe("Zed Q (self-reported)");
    expect(recordedActorFromHeaders(h("@DennieSeth"), { BOARD_HUMAN_ACTOR: "@zedq" })).toBe("@DennieSeth");
    expect(recordedActorFromHeaders(h("Alice"), { BOARD_HUMAN_ACTOR: "@@--" })).toBe("Alice");
  });
  it("keeps the mark within 100 characters on a long name", () => {
    const out = recordedActorFromHeaders(h(`@DennieSeth${"y".repeat(200)}`));
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.endsWith(" (self-reported)")).toBe(true);
    // the need for the mark is decided on the full name, even when the cut loses the operator
    const late = recordedActorFromHeaders(h(`${"y".repeat(150)}DennieSeth`));
    expect(late.length).toBeLessThanOrEqual(100);
    expect(late.endsWith(" (self-reported)")).toBe(true);
  });
});

describe("sender name reaches card_events over HTTP", () => {
  it("create, patch, ready, comment, attachments add/replace/remove, delete", async () => {
    const task = await create("Alice");
    expect(events(task.id)[0]).toEqual({ action: "create", actor: "Alice" });

    await fetch(`${baseUrl}/api/tasks/${task.id}`, { method: "PATCH", headers: hdr(" Bob "), body: JSON.stringify({ title: "T2" }) });
    expect(lastActor(task.id)).toBe("Bob");

    const ready = await fetch(`${baseUrl}/api/tasks/${task.id}/ready`, {
      method: "POST",
      headers: { ...hdr("Carol"), Authorization: "Bearer tok" },
      body: JSON.stringify({})
    });
    expect(ready.status).toBe(200);
    expect(lastActor(task.id)).toBe("Carol");

    await fetch(`${baseUrl}/api/tasks/${task.id}/comments`, { method: "POST", headers: hdr("Dave"), body: JSON.stringify({ text: "hi" }) });
    expect(lastActor(task.id)).toBe("Dave");

    const form = () => {
      const f = new FormData();
      f.append("file", new Blob([TINY_PNG], { type: "image/png" }), "a.png");
      return f;
    };
    const up = await fetch(`${baseUrl}/api/tasks/${task.id}/attachments`, { method: "POST", headers: { "X-Board-Actor": "Erin" }, body: form() });
    expect(up.status).toBe(201);
    expect(lastActor(task.id)).toBe("Erin");
    await fetch(`${baseUrl}/api/tasks/${task.id}/attachments`, { method: "POST", headers: { "X-Board-Actor": "Frank" }, body: form() });
    expect(lastActor(task.id)).toBe("Frank");
    const del = await fetch(`${baseUrl}/api/tasks/${task.id}/attachments/a.png`, { method: "DELETE", headers: { "X-Board-Actor": "Gina" } });
    expect(del.status).toBeLessThan(300);
    expect(lastActor(task.id)).toBe("Gina");

    const rm = await fetch(`${baseUrl}/api/tasks/${task.id}`, { method: "DELETE", headers: { "X-Board-Actor": "Hal" } });
    expect(rm.status).toBe(200);
    expect(events(task.id).at(-1)).toEqual({ action: "remove", actor: "Hal" });
  });

  it.each([
    ["missing", undefined],
    ["blank", "  "],
    ["unknown", "unknown"],
    ["several", "Alice, Bob"],
    ["system", "System"],
    ["importer", "IMPORTER"]
  ])("%s header is recorded as unknown, never the operator (also with BOARD_HUMAN_ACTOR)", async (_n, value) => {
    for (const operator of [undefined, "@Someone"]) {
      if (operator) process.env.BOARD_HUMAN_ACTOR = operator;
      const task = await create(value);
      expect(events(task.id)[0].actor).toBe("unknown");
      await fetch(`${baseUrl}/api/tasks/${task.id}`, { method: "PATCH", headers: hdr(value), body: JSON.stringify({ title: "x" }) });
      expect(lastActor(task.id)).toBe("unknown");
      await fetch(`${baseUrl}/api/tasks/${task.id}/comments`, { method: "POST", headers: hdr(value), body: JSON.stringify({ text: "c" }) });
      expect(lastActor(task.id)).toBe("unknown");
      for (const e of events(task.id)) expect(e.actor).not.toMatch(/@DennieSeth|@Someone/);
    }
  });

  it("records the UI as board-ui", async () => {
    const task = await create("board-ui");
    expect(events(task.id)[0].actor).toBe("board-ui");
  });

  it("cuts a name longer than 100 characters", async () => {
    const task = await create("n".repeat(300));
    expect(events(task.id)[0].actor).toBe("n".repeat(100));
  });

  it("a comment that also approves is one update with the sender's name", async () => {
    const task = await create("board-ui", { requires_approval: true, status: "review" });
    const before = events(task.id).length;
    const res = await fetch(`${baseUrl}/api/tasks/${task.id}/comments`, { method: "POST", headers: hdr("board-ui"), body: JSON.stringify({ text: "APPROVED" }) });
    expect(res.status).toBeLessThan(300);
    expect(events(task.id).slice(before)).toEqual([{ action: "update", actor: "board-ui" }]);
  });

  it("approving works as before when the sender uses the operator's name; the row carries the mark", async () => {
    for (const [env, sent, author] of [
      [undefined, "@DennieSeth", "DennieSeth"],
      ["@Ops Person", "ops person", "Ops Person"]
    ]) {
      if (env) process.env.BOARD_HUMAN_ACTOR = env;
      const task = await create("board-ui", { requires_approval: true, status: "review" });
      const before = events(task.id).length;
      const res = await fetch(`${baseUrl}/api/tasks/${task.id}/comments`, {
        method: "POST",
        headers: hdr(sent),
        body: JSON.stringify({ author, text: "APPROVED" })
      });
      expect(res.status).toBe(201);
      const updated = await res.json();
      expect(updated.status).toBe("done");
      expect(typeof updated.approved_at).toBe("string");
      expect(typeof updated.approved_by).toBe("string");
      expect(updated.approved_by).not.toContain("self-reported");
      expect(events(task.id).slice(before)).toEqual([{ action: "update", actor: `${sent} (self-reported)` }]);
      delete process.env.BOARD_HUMAN_ACTOR;
    }
  });

  it("a refused request writes no row", async () => {
    const task = await create("Alice", { status: "in-progress" });
    const before = events(task.id).length;
    const res = await fetch(`${baseUrl}/api/tasks/${task.id}`, { method: "DELETE", headers: { "X-Board-Actor": "Mallory" } });
    expect(res.status).toBe(409);
    expect(events(task.id).length).toBe(before);
  });
});

describe("the board's own changes stay system", () => {
  it("an update with no actor option (the orchestrator's way) is system", async () => {
    const task = await create("Alice");
    await store.update(task.id, { title: "by orchestrator" });
    expect(lastActor(task.id)).toBe("system");
  });

  it("the provenance notice update is system while the approval update has the sender", async () => {
    const task = await create("board-ui", { requires_approval: true, status: "review" });
    await fs.writeFile(path.join(tmp, "ASSET_PROVENANCE.md"), `| sheet.png (${task.id} -- not yet approved) | MIT | ... |\n`);
    await new Promise((resolve) => server.close(resolve));
    await startServer(tmp);
    const before = events(task.id).length;
    const res = await fetch(`${baseUrl}/api/tasks/${task.id}`, { method: "PATCH", headers: hdr("board-ui"), body: JSON.stringify({ status: "done" }) });
    expect(res.status).toBe(200);
    expect(events(task.id).slice(before)).toEqual([
      { action: "update", actor: "board-ui" },
      { action: "update", actor: "system" }
    ]);
  });
});

describe("file store ignores the name", () => {
  it("works as before", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-event-actor-fs-"));
    const srv = await startHttpServer({ store: new FsTaskStore(dir), idAllocator: new IdAllocator(dir), tasksDir: dir, port: 0 });
    const url = `http://127.0.0.1:${srv.address().port}`;
    const res = await fetch(`${url}/api/tasks`, { method: "POST", headers: hdr("Alice"), body: JSON.stringify({ title: "T", phase: 1 }) });
    expect(res.status).toBe(201);
    const t = await res.json();
    const p = await fetch(`${url}/api/tasks/${t.id}`, { method: "PATCH", headers: hdr("Alice"), body: JSON.stringify({ title: "U" }) });
    expect(p.status).toBe(200);
    await new Promise((resolve) => srv.close(resolve));
    await rmTemp(dir);
  });
});

describe("readAcceptanceEdit", () => {
  const body = (ac, hist = "h") => `## Context\n\nc\n\n## Acceptance\n\n${ac}\n\n## History\n\n${hist}\n`;

  it("returns the named editor and time; later edits elsewhere do not change it; stale text is null", async () => {
    const task = await create("Alice", { body: body("- [ ] one") });
    await fetch(`${baseUrl}/api/tasks/${task.id}`, { method: "PATCH", headers: hdr("Bob"), body: JSON.stringify({ body: body("- [ ] two") }) });
    const editRow = store.db.prepare("SELECT created_at FROM card_events WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(task.id);
    await fetch(`${baseUrl}/api/tasks/${task.id}`, { method: "PATCH", headers: hdr("Carol"), body: JSON.stringify({ body: body("- [ ] two", "h2") }) });

    const live = findAcceptanceSection((await store.get(task.id)).body).text;
    const edit = await readAcceptanceEdit(store, task.id, live);
    expect(edit).toEqual({ actor: "Bob", at: editRow.created_at });

    expect(await readAcceptanceEdit(store, task.id, "- [ ] not the current section")).toBeNull();
  });
});

describe("the UI client's own functions are recorded as board-ui", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("createTask, patchTask, addComment, uploadAttachment, removeAttachment and deleteTask", async () => {
    const realFetch = globalThis.fetch;
    // The client uses relative paths; the wrapper only adds the server's address, no header.
    vi.stubGlobal("fetch", (url, init) => realFetch(typeof url === "string" && url.startsWith("/") ? baseUrl + url : url, init));
    const task = await createTask({ title: "T", phase: 1 });
    expect(events(task.id)[0]).toEqual({ action: "create", actor: "board-ui" });
    await patchTask(task.id, { title: "T2" });
    expect(lastActor(task.id)).toBe("board-ui");
    await addComment(task.id, "hi");
    expect(lastActor(task.id)).toBe("board-ui");
    await uploadAttachment(task.id, new File([TINY_PNG], "b.png", { type: "image/png" }));
    expect(lastActor(task.id)).toBe("board-ui");
    await removeAttachment(task.id, "b.png");
    expect(lastActor(task.id)).toBe("board-ui");
    await deleteTask(task.id);
    expect(events(task.id).at(-1)).toEqual({ action: "remove", actor: "board-ui" });
  });
});

describe("a trailing mark is stripped again after the cut", () => {
  const mark = " (self-reported)";
  const h = (v) => ({ "x-board-actor": v });
  it.each([1, 2])("a cut that ends right behind %i mark(s) in the middle stores the mark once", (n) => {
    const sent = "@DennieSeth".padEnd(68, "x") + mark.repeat(n) + "extra";
    const out = recordedActorFromHeaders(h(sent));
    expect(out.length).toBeLessThanOrEqual(100);
    expect(out.endsWith(mark)).toBe(true);
    expect(out.slice(0, -mark.length).includes(mark)).toBe(false);
  });
});

it("records who recorded an answer from Codex that lifts a round limit", async () => {
  const task = await create("claude", { status: "blocked" });
  await store.update(task.id, { round: 2 });
  const text =
    `CODEX ANSWER\nCard: ${task.id}\nAnswer: review/ANSWER-1.md\n` +
    "Reason: One test was missing.\nNext round: Add that test first.";
  const res = await fetch(`${baseUrl}/api/tasks/${task.id}/comments`, {
    method: "POST",
    headers: hdr("claude"),
    body: JSON.stringify({ author: "claude", text })
  });
  expect(res.status).toBe(201);
  const event = store.db.prepare("SELECT actor, changed FROM card_events WHERE task_id = ? ORDER BY id DESC").get(task.id);
  expect(event.actor).toBe("claude");
  expect(JSON.parse(event.changed)).toEqual(expect.arrayContaining(["comments", "round", "rescoped_by", "rescoped_at"]));
});

it("RESCOPED typed on the board's own page lifts a round limit, under the operator's name", async () => {
  const task = await create("claude", { status: "blocked" });
  await store.update(task.id, { round: 2 });
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", (url, init) => realFetch(typeof url === "string" && url.startsWith("/") ? baseUrl + url : url, init));
  try {
    const updated = await addComment(task.id, "RESCOPED"); // what the page calls; it sends its own header
    expect(updated.round).toBe(0);
    expect(updated.rescoped_by).toBe("@DennieSeth");
  } finally {
    vi.unstubAllGlobals();
  }
});
