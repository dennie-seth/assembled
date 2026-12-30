// T-0529: two starters at the same moment must never both own the board.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { acquireBoardOwnership } from "../../src/runner/boardOwnership.js";
import { rmTemp } from "../helpers/rmTemp.js";

const STARTER = fileURLToPath(new URL("./fixtures/ownershipStarter.mjs", import.meta.url));
const quiet = () => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let dir;
let lockPath;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-owner-race-"));
  lockPath = path.join(dir, "board.db.owner.json");
});
afterEach(async () => {
  await rmTemp(dir);
});

/**
 * Wraps the read so that a starter's read is held until the other starter has also read -- or,
 * if the code serialises the starters so the other can never read first, for a short wait. On
 * code that reads and then writes unconditionally, both reads land before either write.
 */
function gatedReads() {
  let reads = 0;
  let release;
  const both = new Promise((r) => {
    release = r;
  });
  return async (p) => {
    let value;
    let failure = null;
    try {
      value = await fs.readFile(p, "utf8");
    } catch (err) {
      failure = err;
    }
    // A failed read (ENOENT, no lock) counts and is held at the barrier too, then passed on.
    reads += 1;
    if (reads >= 2) release();
    await Promise.race([both, sleep(300)]);
    if (failure) throw failure;
    return value;
  };
}

async function deadPid() {
  const child = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  await new Promise((r) => child.on("exit", r));
  return child.pid;
}

function twoStarters() {
  const readFileFn = gatedReads();
  const run = (pid) =>
    acquireBoardOwnership({
      lockPath,
      pid,
      readFileFn,
      isPidAliveFn: (p) => p === 1111 || p === 2222,
      logger: quiet()
    });
  return Promise.all([run(1111), run(2222)]);
}

describe("two starters in one process, both read before either writes", () => {
  it("no lock: exactly one owner, the loser names the winner and the record is the winner's", async () => {
    const [a, b] = await twoStarters();
    expect([a.owned, b.owned].filter(Boolean)).toHaveLength(1);
    const loser = a.owned ? b : a;
    const winnerPid = a.owned ? 1111 : 2222;
    expect(loser.heldBy).toBe(winnerPid);
    expect(JSON.parse(await fs.readFile(lockPath, "utf8")).pid).toBe(winnerPid);
  });

  it("old lock of an ended process: exactly one takes over", async () => {
    await fs.writeFile(lockPath, JSON.stringify({ pid: await deadPid(), acquiredAt: "2026-01-01T00:00:00Z" }));
    const [a, b] = await twoStarters();
    expect([a.owned, b.owned].filter(Boolean)).toHaveLength(1);
    const winnerPid = a.owned ? 1111 : 2222;
    expect(JSON.parse(await fs.readFile(lockPath, "utf8")).pid).toBe(winnerPid);
  });

  it("unparseable lock: exactly one takes over", async () => {
    await fs.writeFile(lockPath, "{not json");
    const [a, b] = await twoStarters();
    expect([a.owned, b.owned].filter(Boolean)).toHaveLength(1);
  });
});

describe("unreadable lock, guard problems", () => {
  for (const code of ["EACCES", "EIO", "ENOTDIR"]) {
    it(`a read error ${code} on a living owner's lock: not owner, record unchanged, no write`, async () => {
      const old = JSON.stringify({ pid: 777, acquiredAt: "2001-01-01T00:00:00Z" });
      await fs.writeFile(lockPath, old);
      const writeFileFn = vi.fn();
      const logger = quiet();
      const res = await acquireBoardOwnership({
        lockPath,
        pid: 1,
        isPidAliveFn: (p) => p === 777,
        readFileFn: async () => {
          throw Object.assign(new Error(code), { code });
        },
        writeFileFn,
        logger
      });
      expect(res.owned).toBe(false);
      expect(writeFileFn).not.toHaveBeenCalled();
      expect(logger.log).toHaveBeenCalledTimes(1);
      expect(await fs.readFile(lockPath, "utf8")).toBe(old);
    });
  }

  it("a damaged guard file: not owner, the log names the .guard file, record unchanged", async () => {
    const old = JSON.stringify({ pid: 777, acquiredAt: "2001-01-01T00:00:00Z" });
    await fs.writeFile(lockPath, old);
    await fs.writeFile(`${lockPath}.guard`, "this is not a sqlite file, just text padding ".repeat(50));
    const logger = quiet();
    const res = await acquireBoardOwnership({ lockPath, pid: 1, isPidAliveFn: () => false, logger });
    expect(res.owned).toBe(false);
    expect(logger.log).toHaveBeenCalledTimes(1);
    expect(String(logger.log.mock.calls[0][0])).toContain(`${lockPath}.guard`);
    expect(await fs.readFile(lockPath, "utf8")).toBe(old);
  });

  it("an error while the guard is released is logged, never thrown, and the answer stays", async () => {
    const logger = quiet();
    const res = await acquireBoardOwnership({
      lockPath,
      pid: 1,
      isPidAliveFn: () => true,
      logger,
      guardFactory: async () => () => {
        throw new Error("rollback failed");
      }
    });
    expect(res.owned).toBe(true);
    expect(logger.log.mock.calls.some((c) => /rollback failed/.test(String(c[0])))).toBe(true);
  });
});

describe("claim mechanics", () => {
  it("leaves only the lock file and its guard, never a temp file", async () => {
    await acquireBoardOwnership({ lockPath, pid: 1, isPidAliveFn: () => true, logger: quiet() });
    const names = (await fs.readdir(dir)).filter((n) => !n.startsWith("board.db.owner.json.guard"));
    expect(names).toEqual(["board.db.owner.json"]);
    JSON.parse(await fs.readFile(lockPath, "utf8"));
  });

  it("a lock of a living pid is never replaced, however old", async () => {
    const old = JSON.stringify({ pid: 777, acquiredAt: "2001-01-01T00:00:00Z" });
    await fs.writeFile(lockPath, old);
    const res = await acquireBoardOwnership({ lockPath, pid: 1, isPidAliveFn: (p) => p === 777, logger: quiet() });
    expect(res).toMatchObject({ owned: false, heldBy: 777 });
    expect(await fs.readFile(lockPath, "utf8")).toBe(old);
  });

  it("the same process asking twice stays the owner", async () => {
    const opts = { lockPath, pid: 5, isPidAliveFn: () => true, logger: quiet() };
    await acquireBoardOwnership(opts);
    expect(await acquireBoardOwnership(opts)).toMatchObject({ owned: true, reason: "reacquired" });
  });

  it("a starter that ended earlier (guard file left behind) does not lock the board out", async () => {
    await acquireBoardOwnership({ lockPath, pid: 1, isPidAliveFn: () => false, logger: quiet() });
    await fs.rm(lockPath);
    const res = await acquireBoardOwnership({ lockPath, pid: 2, isPidAliveFn: () => false, logger: quiet() });
    expect(res.owned).toBe(true);
  });

  it("a failure other than a held lock answers not-owner with one log line", async () => {
    const logger = quiet();
    const res = await acquireBoardOwnership({
      lockPath: path.join(dir, "missing-dir", "x.owner.json"),
      pid: 1,
      logger
    });
    expect(res.owned).toBe(false);
    expect(logger.log).toHaveBeenCalledTimes(1);
  });
});

describe("real processes started together on one lock file", () => {
  async function round(variant) {
    const lock = path.join(dir, `${variant}-${Math.random().toString(36).slice(2)}.owner.json`);
    if (variant === "dead") {
      await fs.writeFile(lock, JSON.stringify({ pid: await deadPid(), acquiredAt: "2026-01-01T00:00:00Z" }));
    }
    if (variant === "corrupt") await fs.writeFile(lock, "\u0000garbage");
    const startAt = Date.now() + 700;
    const kids = Array.from({ length: 6 }, () =>
      spawn(process.execPath, [STARTER, lock, String(startAt)], { stdio: ["pipe", "pipe", "inherit"] })
    );
    const results = await Promise.all(
      kids.map(
        (k) =>
          new Promise((resolve, reject) => {
            let buf = "";
            k.stdout.on("data", (d) => {
              buf += d;
              if (buf.includes("\n")) resolve(JSON.parse(buf.split("\n")[0]));
            });
            k.on("error", reject);
            k.on("exit", () => reject(new Error(`starter exited early: ${buf}`)));
          })
      )
    );
    const recorded = JSON.parse(await fs.readFile(lock, "utf8")).pid;
    for (const k of kids) k.stdin.end();
    await Promise.all(kids.map((k) => new Promise((r) => (k.exitCode !== null ? r() : k.on("exit", r)))));
    return { results, recorded };
  }

  for (const variant of ["none", "dead", "corrupt"]) {
    it(`${variant} lock: exactly one owner every time (6 rounds x 6 processes)`, async () => {
      for (let i = 0; i < 6; i += 1) {
        const { results, recorded } = await round(variant);
        const owners = results.filter((r) => r.owned);
        expect(owners).toHaveLength(1);
        expect(recorded).toBe(owners[0].pid);
        for (const r of results.filter((x) => !x.owned)) expect(r.heldBy).toBe(owners[0].pid);
      }
    }, 60_000);
  }
});
