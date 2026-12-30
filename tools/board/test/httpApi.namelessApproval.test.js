import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FsTaskStore } from "../src/lib/fsTaskStore.js";
import { IdAllocator } from "../src/lib/idAllocator.js";
import { startHttpServer } from "../src/server/httpApi.js";
import { assertCanMoveToInProgress, UnmetDependencyError } from "../src/lib/dependencyGuard.js";
import { DEFAULT_HUMAN_ACTOR, isNamelessActor } from "../src/lib/approvalGate.js";

vi.mock("../src/runner/gitOps.js", () => ({
  pullDevelop: vi.fn().mockResolvedValue({ advanced: false, before: "aaa", after: "aaa" }),
  commitTaskFile: vi.fn().mockResolvedValue(undefined),
  commitPaths: vi.fn().mockResolvedValue(undefined),
  autoCommitCardsOnCreateFromEnv: vi.fn(() => false)
}));

import { rmTemp } from "./helpers/rmTemp.js";

/**
 * AP-5 (extended, T-0495): a request with no usable name -- no `X-Board-Actor` header, a blank
 * one, or the literal `unknown` -- must not be able to approve a gated card, remove its gate,
 * or retire it. The gate guards against mistakes; it does not prove who sent a request.
 */

let tasksDir;
let store;
let server;
let baseUrl;

beforeEach(async () => {
  vi.clearAllMocks();
  tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), "board-httpapi-nameless-"));
  store = new FsTaskStore(tasksDir);
  server = await startHttpServer({
    store,
    idAllocator: new IdAllocator(tasksDir),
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

const JSON_CT = { "Content-Type": "application/json" };
const BOARD_UI = { ...JSON_CT, "X-Board-Actor": "board-ui" };
const NAMED = { ...JSON_CT, "X-Board-Actor": "Alice" };
const AGENT = { ...JSON_CT, "X-Board-Actor": "agent" };
const TWO_NAMES = { ...JSON_CT, "X-Board-Actor": "Alice" };
const NAMELESS = {
  "no header": { ...JSON_CT },
  "blank header": { ...JSON_CT, "X-Board-Actor": "" },
  "whitespace header": { ...JSON_CT, "X-Board-Actor": "   " },
  "literal unknown": { ...JSON_CT, "X-Board-Actor": "unknown" },
  "literal UNKNOWN": { ...JSON_CT, "X-Board-Actor": "UNKNOWN" }
};

async function createTask(overrides = {}) {
  const res = await fetch(`${baseUrl}/api/tasks`, {
    method: "POST",
    headers: BOARD_UI,
    body: JSON.stringify({ title: "Test task", phase: 1, ...overrides })
  });
  return res.json();
}

function patch(id, body, headers) {
  return fetch(`${baseUrl}/api/tasks/${id}`, { method: "PATCH", headers, body: JSON.stringify(body) });
}

function comment(id, body, headers) {
  return fetch(`${baseUrl}/api/tasks/${id}/comments`, {
    method: "POST",
    headers,
    body: JSON.stringify(body)
  });
}

async function dependenciesMet(id) {
  try {
    await assertCanMoveToInProgress(store, id);
    return true;
  } catch (err) {
    if (err instanceof UnmetDependencyError) return false;
    throw err;
  }
}

describe("isNamelessActor", () => {
  it.each([undefined, null, "", "   ", "unknown", "Unknown", " UNKNOWN "])("treats %j as nameless", (v) => {
    expect(isNamelessActor(v)).toBe(true);
  });

  it.each(["board-ui", "Alice", "@DennieSeth", "agent"])("treats %j as named", (v) => {
    expect(isNamelessActor(v)).toBe(false);
  });
});

describe.each(Object.entries(NAMELESS))("nameless caller (%s)", (_label, headers) => {
  it("is refused with 409 moving a gated, unapproved card to done, and nothing changes", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const res = await patch(task.id, { status: "done" }, headers);

    expect(res.status).toBe(409);
    const text = JSON.stringify(await res.json());
    expect(text).toMatch(/X-Board-Actor/);
    const after = await store.get(task.id);
    expect(after.status).toBe("review");
    expect(after.approved_by).toBe(null);
    expect(after.approved_at).toBe(null);
  });

  it("has its APPROVED comment stored as an ordinary comment, even naming an author", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    for (const text of ["APPROVED", "/approve"]) {
      const res = await comment(task.id, { author: "DennieSeth", text }, headers);
      expect(res.status).toBe(201);
    }
    const after = await store.get(task.id);
    expect(after.status).toBe("review");
    expect(after.approved_by).toBe(null);
    expect(after.comments.map((c) => c.text)).toEqual(expect.arrayContaining(["APPROVED", "/approve"]));
  });

  it("is refused with 409 clearing requires_approval on a gated card, and the flag stays", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const res = await patch(task.id, { requires_approval: false }, headers);

    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toMatch(/X-Board-Actor/);
    expect((await store.get(task.id)).requires_approval).toBe(true);
  });

  it("is refused with 409 retiring a gated, unapproved card; a dependent stays blocked", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const dependent = await createTask({ depends_on: [task.id] });
    const res = await patch(task.id, { status: "retired" }, headers);

    expect(res.status).toBe(409);
    expect((await store.get(task.id)).status).toBe("review");
    expect(await dependenciesMet(dependent.id)).toBe(false);
  });

  it("can still edit an ungated card, and other fields of a gated card", async () => {
    const ungated = await createTask({ status: "review" });
    expect((await patch(ungated.id, { title: "Renamed" }, headers)).status).toBe(200);
    expect((await patch(ungated.id, { status: "done" }, headers)).status).toBe(200);

    const gated = await createTask({ requires_approval: true, status: "review" });
    const res = await patch(gated.id, { title: "Renamed gated", priority: "P0" }, headers);
    expect(res.status).toBe(200);
    expect((await store.get(gated.id)).title).toBe("Renamed gated");
  });
});

describe("retiring a gated, unapproved card", () => {
  it("is refused with 409 for a known agent", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const dependent = await createTask({ depends_on: [task.id] });
    const res = await patch(task.id, { status: "retired" }, AGENT);

    expect(res.status).toBe(409);
    expect((await store.get(task.id)).status).toBe("review");
    expect(await dependenciesMet(dependent.id)).toBe(false);
  });

  it("still works for board-ui and for a named caller, recording no approval", async () => {
    for (const headers of [BOARD_UI, NAMED]) {
      const task = await createTask({ requires_approval: true, status: "review" });
      const res = await patch(task.id, { status: "retired" }, headers);
      expect(res.status).toBe(200);
      const after = await store.get(task.id);
      expect(after.status).toBe("retired");
      expect(after.approved_by).toBe(null);
      expect(after.approved_at).toBe(null);
    }
  });

  it("is allowed for a nameless caller once the card is already approved", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    expect((await patch(task.id, { status: "done" }, BOARD_UI)).status).toBe(200);
    const res = await patch(task.id, { status: "retired" }, { ...JSON_CT });
    expect(res.status).toBe(200);
    expect((await store.get(task.id)).status).toBe("retired");
  });
});

describe("clearing the flag and moving to done/retired in one request", () => {
  const callers = {
    "board-ui": BOARD_UI,
    "a named caller": NAMED,
    "a known agent": AGENT,
    "a nameless caller": { ...JSON_CT }
  };

  describe.each(Object.entries(callers))("from %s", (_label, headers) => {
    it.each(["done", "retired"])("is refused as a whole with 409 (status %s)", async (status) => {
      const task = await createTask({ requires_approval: true, status: "review" });
      const res = await patch(task.id, { requires_approval: false, status }, headers);

      expect(res.status).toBe(409);
      const after = await store.get(task.id);
      expect(after.status).toBe("review");
      expect(after.requires_approval).toBe(true);
      expect(after.approved_by).toBe(null);
    });
  });
});

describe("clearing the flag and moving on, on an already approved gated card", () => {
  it.each(["done", "retired"])("is refused with 409 for board-ui (status %s)", async (status) => {
    const task = await createTask({ requires_approval: true, status: "review" });
    expect((await patch(task.id, { status: "done" }, BOARD_UI)).status).toBe(200);
    const res = await patch(task.id, { requires_approval: false, status }, BOARD_UI);
    expect(res.status).toBe(409);
    expect((await store.get(task.id)).requires_approval).toBe(true);
  });

  it("board-ui can still retire an approved gated card in a plain request", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    expect((await patch(task.id, { status: "done" }, BOARD_UI)).status).toBe(200);
    expect((await patch(task.id, { status: "retired" }, BOARD_UI)).status).toBe(200);
    expect((await store.get(task.id)).status).toBe("retired");
  });
});

describe("a sender header with no usable name", () => {
  it.each([",", ", ", " , ,", "unknown, ", "unknown,unknown"])("%j is nameless", (v) => {
    expect(isNamelessActor(v)).toBe(true);
  });

  it.each(["agent", "Alice, Bob", "agent, @DennieSeth"])("%j is not nameless", (v) => {
    expect(isNamelessActor(v)).toBe(false);
  });

  it("two blank X-Board-Actor headers arrive as ', ' and a move to done gets 409", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const headers = new Headers(JSON_CT);
    headers.append("X-Board-Actor", "");
    headers.append("X-Board-Actor", "");
    const res = await patch(task.id, { status: "done" }, headers);
    expect(res.status).toBe(409);
    const after = await store.get(task.id);
    expect(after.status).toBe("review");
    expect(after.approved_by).toBe(null);
  });
});

describe("the owner's page still works (board-ui)", () => {
  it("moving to done approves and records the configured owner", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const res = await patch(task.id, { status: "done" }, BOARD_UI);
    expect(res.status).toBe(200);
    const after = await store.get(task.id);
    expect(after.status).toBe("done");
    expect(after.approved_by).toBe(DEFAULT_HUMAN_ACTOR);
  });

  it("an APPROVED comment approves and records the configured owner", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const res = await comment(task.id, { text: "APPROVED" }, BOARD_UI);
    expect(res.status).toBe(201);
    const after = await store.get(task.id);
    expect(after.status).toBe("done");
    expect(after.approved_by).toBe(DEFAULT_HUMAN_ACTOR);
  });

  it("clearing the flag on its own works and records no approval", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const res = await patch(task.id, { requires_approval: false }, BOARD_UI);
    expect(res.status).toBe(200);
    const after = await store.get(task.id);
    expect(after.requires_approval).toBe(false);
    expect(after.approved_by).toBe(null);
  });
});

describe("edge cases", () => {
  it("a request with two sender names is still treated as an agent", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    const res = await patch(task.id, { status: "done" }, { ...TWO_NAMES, "X-Board-Actor": "agent, @DennieSeth" });
    expect(res.status).toBe(409);
    expect((await store.get(task.id)).approved_by).toBe(null);
  });

  it("a named caller can still add the gate to an ungated card", async () => {
    const task = await createTask();
    expect((await patch(task.id, { requires_approval: true }, { ...JSON_CT })).status).toBe(200);
    expect((await store.get(task.id)).requires_approval).toBe(true);
  });
});
