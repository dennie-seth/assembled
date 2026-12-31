import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { FsTaskStore } from "../src/lib/fsTaskStore.js";
import { IdAllocator } from "../src/lib/idAllocator.js";
import { startHttpServer } from "../src/server/httpApi.js";
import { rmTemp } from "./helpers/rmTemp.js";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../scripts/checkApproval.js");

/**
 * End-to-end coverage for `scripts/checkApproval.js` (T-0307): a real HTTP board server plus a
 * work directory with no fetched approval snapshot, driven exactly as an agent would invoke the script. Proves
 * the CLI wiring, not just the underlying `checkApproval()` unit -- BOARD_BASE_URL / BOARD_GIT_CWD
 * plumbing, exit codes, and stdout/stderr shape.
 */

let tasksDir;
let store;
let server;
let baseUrl;
let workDir;

beforeEach(async () => {
  tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), "board-checkapproval-e2e-"));
  store = new FsTaskStore(tasksDir);
  const idAllocator = new IdAllocator(tasksDir);
  server = await startHttpServer({ store, idAllocator, tasksDir, repoRoot: "/fake/repo", port: 0 });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  workDir = await fs.mkdtemp(path.join(os.tmpdir(), "board-checkapproval-ledger-"));
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rmTemp(tasksDir);
  await rmTemp(workDir);
});

async function createTask(overrides = {}) {
  const res = await fetch(`${baseUrl}/api/tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Board-Actor": "board-ui" },
    body: JSON.stringify({ title: "Fixture card", phase: 1, ...overrides })
  });
  return res.json();
}

function runScript(taskId) {
  return execFileAsync(process.execPath, [SCRIPT_PATH, taskId], {
    env: { ...process.env, BOARD_BASE_URL: baseUrl, BOARD_GIT_CWD: workDir }
  }).then(
    (r) => ({ code: 0, ...r }),
    (err) => ({ code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" })
  );
}

describe("checkApproval.js (end-to-end)", () => {
  it("exits 0 and reports approved when the live board is approved, with no fetched snapshot to contradict it", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });
    await fetch(`${baseUrl}/api/tasks/${task.id}`, {
      method: "PATCH",
      // T-0495: this used to approve with no actor header at all; the owner's page sends board-ui.
      headers: { "Content-Type": "application/json", "X-Board-Actor": "board-ui" },
      body: JSON.stringify({ status: "done" })
    });

    const { code, stdout } = await runScript(task.id);

    expect(code).toBe(0);
    const verdict = JSON.parse(stdout);
    expect(verdict.approved).toBe(true);
    expect(verdict.source).toBe("board-api");
  });

  it("exits 1 when the card genuinely is not approved yet", async () => {
    const task = await createTask({ requires_approval: true, status: "review" });

    const { code, stdout } = await runScript(task.id);

    expect(code).toBe(1);
    const verdict = JSON.parse(stdout);
    expect(verdict.approved).toBe(false);
    expect(verdict.verified).toBe(true);
  });

  it("exits 0 for a card that doesn't require approval, with no fetched snapshot at all", async () => {
    const task = await createTask();

    const { code, stdout } = await runScript(task.id);

    expect(code).toBe(0);
    const verdict = JSON.parse(stdout);
    expect(verdict.requiresApproval).toBe(false);
  });
});
