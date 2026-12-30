// T-0529: close() waits for a ledger-watch write that has begun, for at most its limit.
import { describe, it, expect } from "vitest";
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

  it("stops waiting after its limit when the write never ends", async () => {
    const { board, tasksDir } = await start({ ledgerWatchDrainTimeoutMs: 50 });
    board.approvalLedgerWatch.drain = () => new Promise(() => {});
    const t0 = Date.now();
    await board.close();
    expect(Date.now() - t0).toBeLessThan(3000);
    await rmTemp(tasksDir);
  });
});
