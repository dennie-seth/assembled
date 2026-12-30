// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  fetchTasks,
  patchTask,
  connectBoardSocket,
  runTask,
  cancelTask,
  createTask,
  deleteTask,
  fetchAgents,
  exportBacklog,
  exportDone,
  addComment,
  uploadAttachment,
  removeAttachment,
  attachmentDownloadUrl,
  fetchPollerStatus
} from "../../src/client/api.js";

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("fetchTasks", () => {
  it("GETs /api/tasks and returns the parsed JSON array", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => [{ id: "T-0001" }]
    });
    const tasks = await fetchTasks();
    expect(global.fetch).toHaveBeenCalledWith("/api/tasks");
    expect(tasks).toEqual([{ id: "T-0001" }]);
  });

  it("throws when the response is not ok", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    await expect(fetchTasks()).rejects.toThrow(/500/);
  });
});

// FIX ROUND 1 finding (b): "src/client consumes... the poller's getStatus().drain /
// nextReconsiderationAtMs (autoLaunchPoller.js:464-467)" -- this is the fetch that makes that data
// reachable from the client at all; app.js/gitStatusBar.js's own poll-and-render loop is the
// established shape this mirrors (see fetchGitStatus's sibling usage in app.js).
describe("fetchPollerStatus", () => {
  it("GETs /api/poller and returns the parsed JSON, including the drain map", async () => {
    const payload = { enabled: true, drain: { "T-0001": { status: "waiting", blockingWindow: "five_hour" } } };
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => payload });
    const status = await fetchPollerStatus();
    expect(global.fetch).toHaveBeenCalledWith("/api/poller");
    expect(status).toEqual(payload);
  });

  it("throws when the response is not ok", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    await expect(fetchPollerStatus()).rejects.toThrow(/500/);
  });
});

describe("patchTask", () => {
  it("PATCHes the task's own endpoint with a JSON body", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ id: "T-0001", status: "ready" })
    });
    const result = await patchTask("T-0001", { status: "ready" });
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/tasks/T-0001",
      expect.objectContaining({
        method: "PATCH",
        // The actor header identifies this as a human action to the server's approval gate
        // (src/lib/approvalGate.js) -- it is what makes a drag to Done count as an approval.
        headers: { "Content-Type": "application/json", "X-Board-Actor": "board-ui" },
        body: JSON.stringify({ status: "ready" })
      })
    );
    expect(result).toEqual({ id: "T-0001", status: "ready" });
  });

  it("throws the server-provided error message on failure", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: "bad status" })
    });
    await expect(patchTask("T-0001", { status: "bogus" })).rejects.toThrow("bad status");
  });
});

describe("runTask", () => {
  it("POSTs to the task's /run endpoint", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 202,
      json: async () => ({ id: "T-0001", status: "ready" })
    });
    const result = await runTask("T-0001");
    expect(global.fetch).toHaveBeenCalledWith("/api/tasks/T-0001/run", { method: "POST" });
    expect(result).toEqual({ id: "T-0001", status: "ready" });
  });

  it("throws the server-provided error message on failure", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: "already has an active run" })
    });
    await expect(runTask("T-0001")).rejects.toThrow("already has an active run");
  });
});

describe("cancelTask", () => {
  it("POSTs to the task's /cancel endpoint and returns the resulting task", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "T-0001", status: "blocked" })
    });
    const result = await cancelTask("T-0001");
    expect(global.fetch).toHaveBeenCalledWith("/api/tasks/T-0001/cancel", { method: "POST" });
    expect(result).toEqual({ id: "T-0001", status: "blocked" });
  });

  it("throws the server-provided error message on failure", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: "No active run for T-0001" })
    });
    await expect(cancelTask("T-0001")).rejects.toThrow("No active run for T-0001");
  });
});

describe("addComment", () => {
  it("POSTs to the task's /comments endpoint with a JSON body and returns the updated task", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ id: "T-0001", comments: [{ author: "Anonymous", text: "hi", timestamp: "t" }] })
    });
    const result = await addComment("T-0001", "hi");
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/tasks/T-0001/comments",
      expect.objectContaining({
        method: "POST",
        // Same actor header as patchTask: an "APPROVED" comment only approves when the server
        // can see it came from a human (src/lib/approvalGate.js).
        headers: { "Content-Type": "application/json", "X-Board-Actor": "board-ui" },
        body: JSON.stringify({ text: "hi" })
      })
    );
    expect(result).toEqual({ id: "T-0001", comments: [{ author: "Anonymous", text: "hi", timestamp: "t" }] });
  });

  it("throws the server-provided error message on failure", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: "text is required and must be a non-empty string" })
    });
    await expect(addComment("T-0001", "")).rejects.toThrow(/text is required/);
  });
});

describe("uploadAttachment", () => {
  it("POSTs FormData with the file to the task's /attachments endpoint and returns the updated task", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ id: "T-0001", attachments: [{ filename: "a.png" }] })
    });
    const file = new File(["hello"], "a.png", { type: "image/png" });

    const result = await uploadAttachment("T-0001", file);

    expect(global.fetch).toHaveBeenCalledWith(
      "/api/tasks/T-0001/attachments",
      expect.objectContaining({ method: "POST" })
    );
    const [, options] = global.fetch.mock.calls[0];
    expect(options.body).toBeInstanceOf(FormData);
    expect(options.body.get("file")).toBe(file);
    expect(options.body.has("uploaded_by")).toBe(false);
    expect(result).toEqual({ id: "T-0001", attachments: [{ filename: "a.png" }] });
  });

  it("includes uploaded_by in the form data when provided", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, status: 201, json: async () => ({}) });
    const file = new File(["hello"], "a.png", { type: "image/png" });

    await uploadAttachment("T-0001", file, "Dennie");

    const [, options] = global.fetch.mock.calls[0];
    expect(options.body.get("uploaded_by")).toBe("Dennie");
  });

  it("throws the server-provided error message on failure", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 415,
      json: async () => ({ error: "Attachment type is not allowed" })
    });
    const file = new File(["<svg></svg>"], "evil.svg", { type: "image/svg+xml" });
    await expect(uploadAttachment("T-0001", file)).rejects.toThrow(/not allowed/);
  });
});

describe("removeAttachment", () => {
  it("DELETEs the task's attachment endpoint with the filename URI-encoded", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "T-0001", attachments: [] })
    });

    const result = await removeAttachment("T-0001", "a b.png");

    expect(global.fetch).toHaveBeenCalledWith("/api/tasks/T-0001/attachments/a%20b.png", {
      method: "DELETE",
      headers: { "X-Board-Actor": "board-ui" }
    });
    expect(result).toEqual({ id: "T-0001", attachments: [] });
  });

  it("throws the server-provided error message on failure", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Attachment "a.png" not found on T-0001' })
    });
    await expect(removeAttachment("T-0001", "a.png")).rejects.toThrow(/not found/);
  });
});

describe("attachmentDownloadUrl", () => {
  it("builds the download URL with the filename URI-encoded", () => {
    expect(attachmentDownloadUrl("T-0001", "a b.png")).toBe("/api/tasks/T-0001/attachments/a%20b.png");
  });
});

describe("createTask", () => {
  it("POSTs to /api/tasks with a JSON body and returns the created task", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({ id: "T-0001", title: "New task" })
    });
    const result = await createTask({ title: "New task", phase: 1 });
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/tasks",
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Board-Actor": "board-ui" },
        body: JSON.stringify({ title: "New task", phase: 1 })
      })
    );
    expect(result).toEqual({ id: "T-0001", title: "New task" });
  });

  it("throws the server-provided error message on failure", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      json: async () => ({ error: "title is required" })
    });
    await expect(createTask({ phase: 1 })).rejects.toThrow("title is required");
  });
});

describe("deleteTask", () => {
  it("DELETEs the task's own endpoint", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: "T-0001", deleted: true })
    });
    const result = await deleteTask("T-0001");
    expect(global.fetch).toHaveBeenCalledWith("/api/tasks/T-0001", { method: "DELETE", headers: { "X-Board-Actor": "board-ui" } });
    expect(result).toEqual({ id: "T-0001", deleted: true });
  });

  it("throws the server-provided error message on failure", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'Cannot delete T-0001: status is "in-progress" (active run)' })
    });
    await expect(deleteTask("T-0001")).rejects.toThrow(/active run/);
  });
});

describe("fetchAgents", () => {
  it("GETs /api/agents and returns the parsed JSON array", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ["infra", "server"]
    });
    const agents = await fetchAgents();
    expect(global.fetch).toHaveBeenCalledWith("/api/agents");
    expect(agents).toEqual(["infra", "server"]);
  });

  it("throws when the response is not ok", async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: false, status: 500 });
    await expect(fetchAgents()).rejects.toThrow(/500/);
  });
});

describe("connectBoardSocket", () => {
  let originalWebSocket;

  beforeEach(() => {
    originalWebSocket = global.WebSocket;
  });

  afterEach(() => {
    global.WebSocket = originalWebSocket;
  });

  it("opens a ws:// connection to /ws/board on the current host and forwards parsed messages", () => {
    const instances = [];
    global.WebSocket = vi.fn().mockImplementation(function FakeWebSocket(url) {
      this.url = url;
      this.listeners = {};
      this.addEventListener = (type, cb) => {
        this.listeners[type] = cb;
      };
      instances.push(this);
    });

    const onMessage = vi.fn();
    const ws = connectBoardSocket(onMessage);

    expect(ws.url).toMatch(/^ws:\/\/.*\/ws\/board$/);
    ws.listeners.message({ data: JSON.stringify({ type: "changed", id: "T-0001" }) });
    expect(onMessage).toHaveBeenCalledWith({ type: "changed", id: "T-0001" });
  });

  it("silently ignores malformed message payloads", () => {
    global.WebSocket = vi.fn().mockImplementation(function FakeWebSocket(url) {
      this.url = url;
      this.listeners = {};
      this.addEventListener = (type, cb) => {
        this.listeners[type] = cb;
      };
    });

    const onMessage = vi.fn();
    const ws = connectBoardSocket(onMessage);
    expect(() => ws.listeners.message({ data: "{not json" })).not.toThrow();
    expect(onMessage).not.toHaveBeenCalled();
  });
});

describe("exportBacklog", () => {
  it("calls navigateTo with /api/tasks/export/backlog", () => {
    const navigateTo = vi.fn();
    exportBacklog(navigateTo);
    expect(navigateTo).toHaveBeenCalledWith("/api/tasks/export/backlog");
  });

  it("uses window.location.assign as the default navigateTo", () => {
    const originalAssign = window.location.assign;
    window.location.assign = vi.fn();
    try {
      exportBacklog();
      expect(window.location.assign).toHaveBeenCalledWith("/api/tasks/export/backlog");
    } finally {
      window.location.assign = originalAssign;
    }
  });
});

describe("exportDone", () => {
  it("calls navigateTo with /api/tasks/export/done", () => {
    const navigateTo = vi.fn();
    exportDone(navigateTo);
    expect(navigateTo).toHaveBeenCalledWith("/api/tasks/export/done");
  });

  it("uses window.location.assign as the default navigateTo", () => {
    const originalAssign = window.location.assign;
    window.location.assign = vi.fn();
    try {
      exportDone();
      expect(window.location.assign).toHaveBeenCalledWith("/api/tasks/export/done");
    } finally {
      window.location.assign = originalAssign;
    }
  });
});
