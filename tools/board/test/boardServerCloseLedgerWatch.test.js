// T-0529: close() waits for a ledger-watch write that has begun, for at most its limit.
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { startBoardServer } from "../src/server/boardServer.js";
import { rmTemp } from "./helpers/rmTemp.js";

async function start(opts) {
  const tasksDir = await fs.mkdtemp(path.join(os.tmpdir(), "board-close-ledger-"));
  const board = await startBoardServer({ tasksDir, port: 0, taskStoreKind: "fs", ...opts });
  return { board, tasksDir };
}

describe("close() and the approval-ledger watch's write", () => {
  it("does not finish until a write that has begun has ended", async () => {
    const { board, tasksDir } = await start();
    let end;
    board.approvalLedgerWatch.drain = () => new Promise((r) => (end = () => r(true)));
    let closed = false;
    const closing = board.close().then(() => {
      closed = true;
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toBe(false);
    end();
    await closing;
    expect(closed).toBe(true);
    await rmTemp(tasksDir);
  });

  it("passes its limit to drain() and logs one line when drain answers false", async () => {
    const { board, tasksDir } = await start({ ledgerWatchDrainTimeoutMs: 50 });
    let seen;
    board.approvalLedgerWatch.drain = async (o) => {
      seen = o;
      return false;
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await board.close();
    const lines = warn.mock.calls.filter((c) => /ledger/i.test(String(c[0])));
    warn.mockRestore();
    expect(seen).toEqual({ timeoutMs: 50 });
    expect(lines).toHaveLength(1);
    await rmTemp(tasksDir);
  });

  it("logs one line when drain fails, and still closes", async () => {
    const { board, tasksDir } = await start();
    board.approvalLedgerWatch.drain = async () => {
      throw new Error("boom");
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await board.close();
    const lines = warn.mock.calls.filter((c) => /ledger/i.test(String(c[0])));
    warn.mockRestore();
    expect(lines).toHaveLength(1);
    await rmTemp(tasksDir);
  });
});
