import { describe, it, expect, vi, afterEach } from "vitest";
import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { CodexCliRunner } from "../../src/runner/codexCliRunner.js";

/**
 * Real, small child processes started by these tests themselves (never a real `codex`). The
 * runner always builds `codex exec ...` argv, so each test hands it a spawnFn that swaps in
 * `node -e <script>` while keeping the runner's own spawn options (detached, stdio, env).
 * Tests only ever signal processes they started.
 */
const TASK = { id: "T-0460" };
const started = [];

function nodeSpawnFn(script) {
  return (_cmd, _args, options) => {
    const child = nodeSpawn(process.execPath, ["-e", script], options);
    started.push(child);
    return child;
  };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

afterEach(() => {
  // last-resort cleanup of groups this test file started
  for (const child of started.splice(0)) {
    if (typeof child.pid === "number" && child.pid > 1) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
});

function newRunner(script, extra = {}) {
  return new CodexCliRunner({ spawnFn: nodeSpawnFn(script), hostEnv: { PATH: process.env.PATH }, ...extra });
}

describe("CodexCliRunner -- output and failures are not lost", () => {
  it("keeps output that arrives between exit and close (a leftover child still holds the pipe)", async () => {
    // leader exits at once; a grandchild sharing stdout writes 'late' 300ms later
    const script = `
      const { spawn } = require("node:child_process");
      spawn(process.execPath, ["-e", "setTimeout(()=>{process.stdout.write('late-output')},300)"], { stdio: ["ignore", "inherit", "inherit"] });
      process.stdout.write("early-output;");
    `;
    const runner = newRunner(script, { closeGraceMs: 5000 });
    const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: process.cwd(), timeoutMs: 0 });
    const closed = await run.closed;
    expect(closed.exitCode).toBe(0);
    expect(run.stdout).toContain("early-output;");
    expect(run.stdout).toContain("late-output");
    expect(run.closeTimedOut).toBe(false);
    await runner.terminateGroup(run);
  });

  it("reads a very fast child completely", async () => {
    const runner = newRunner(`process.stdout.write("x".repeat(500000)); process.stderr.write("e".repeat(1000));`);
    const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: process.cwd(), timeoutMs: 0 });
    const closed = await run.closed;
    expect(closed.exitCode).toBe(0);
    expect(run.stdout.length).toBe(500000);
    expect(run.stderr.length).toBe(1000);
    await runner.terminateGroup(run);
  });

  it("forwards stdout chunks to onStdout, attached in the same tick as the spawn", async () => {
    const chunks = [];
    const runner = newRunner(`process.stdout.write("hello")`);
    const run = await runner.start({
      task: TASK,
      prompt: "x",
      worktreeDir: process.cwd(),
      timeoutMs: 0,
      onStdout: (c) => chunks.push(c.toString())
    });
    await run.closed;
    expect(chunks.join("")).toBe("hello");
    await runner.terminateGroup(run);
  });

  it("a missing program ends as a settled run with spawnError (ENOENT) -- it does not hang", async () => {
    const runner = new CodexCliRunner({ command: "/nonexistent-dir/definitely-not-codex", hostEnv: {} });
    const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: process.cwd(), timeoutMs: 0 });
    const closed = await Promise.race([run.closed, new Promise((resolve) => setTimeout(() => resolve("HUNG"), 5000))]);
    expect(closed).not.toBe("HUNG");
    expect(run.spawnError).toBeTruthy();
    expect(run.spawnError.code).toBe("ENOENT");
  });

  it("if close does not follow exit within the grace time, the run settles with closeTimedOut and the group can be ended", async () => {
    const script = `
      const { spawn } = require("node:child_process");
      const c = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: ["ignore", "inherit", "inherit"] });
      c.unref();
      process.stdout.write(String(c.pid) + "\\n");
    `;
    // At the grace limit the runner itself signals the group and then settles the run, so afterwards
    // the grandchild may already be gone. Whether it still held the pipe is recorded right before
    // the first SIGTERM.
    let run = null;
    let aliveAtFirstSignal = null;
    const grandchild = () => Number(run.stdout.trim().split("\n")[0]);
    const killFn = (pid, signal) => {
      if (signal === "SIGTERM" && aliveAtFirstSignal === null) aliveAtFirstSignal = alive(grandchild());
      return process.kill(pid, signal);
    };
    const runner = newRunner(script, { closeGraceMs: 200, killFn });
    run = await runner.start({ task: TASK, prompt: "x", worktreeDir: process.cwd(), timeoutMs: 0 });
    const closed = await run.closed;
    expect(run.closeTimedOut).toBe(true);
    expect(closed.closeTimedOut).toBe(true);
    const grandchildPid = grandchild();
    expect(grandchildPid).toBeGreaterThan(1);
    expect(aliveAtFirstSignal).toBe(true);
    const result = await runner.terminateGroup(run, { escalationMs: 300 });
    expect(result.gone).toBe(true);
    expect(alive(grandchildPid)).toBe(false);
  });
});

describe("CodexCliRunner.terminateGroup -- no process of a review survives it unnoticed", () => {
  const leaderScript = `
    const { spawn } = require("node:child_process");
    const c = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); process.stdout.write('ready\\\\n'); setInterval(()=>{},1000)"], { stdio: ["ignore", "pipe", "ignore"] });
    c.stdout.on("data", () => process.stdout.write(String(c.pid) + "\\n"));
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1000);
  `;

  it("a leader that exits on SIGTERM does not cancel SIGKILL: the child that ignores SIGTERM is gone after the existing delay", async () => {
    const killCalls = [];
    const killFn = (pid, sig) => {
      killCalls.push([pid, sig]);
      return process.kill(pid, sig);
    };
    const runner = newRunner(leaderScript, { killFn });
    const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: process.cwd(), timeoutMs: 0 });
    // wait for the grandchild pid to be printed
    const deadline = Date.now() + 5000;
    while (!/\n/.test(run.stdout) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const grandchildPid = Number(run.stdout.trim().split("\n")[0]);
    expect(alive(grandchildPid)).toBe(true);

    const result = await runner.terminateGroup(run, { escalationMs: 400 });

    expect(result.gone).toBe(true);
    expect(alive(grandchildPid)).toBe(false);
    expect(killCalls.some(([, sig]) => sig === "SIGKILL")).toBe(true);
    // once ESRCH proved the group empty (from a probe or from a signal), nothing is signalled
    // again (the number could be reused): the last call is the one that got ESRCH
    expect(killCalls.length).toBeGreaterThan(0);
    const before = killCalls.length;
    await runner.terminateGroup(run);
    expect(killCalls.length).toBe(before);
  });

  it("is safe to call twice: the second call shares the first's outcome and signals nothing extra", async () => {
    const killFn = vi.fn((pid, sig) => process.kill(pid, sig));
    const runner = newRunner(`setInterval(()=>{},1000)`, { killFn });
    const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: process.cwd(), timeoutMs: 0 });
    const [a, b] = await Promise.all([runner.terminateGroup(run, { escalationMs: 300 }), runner.terminateGroup(run, { escalationMs: 300 })]);
    expect(a).toEqual(b);
    expect(a.gone).toBe(true);
    const terms = killFn.mock.calls.filter(([, sig]) => sig === "SIGTERM");
    expect(terms).toHaveLength(1);
  });

  it("reports gone:false (never guesses) when ESRCH is never observed within the wait after SIGKILL", async () => {
    const calls = [];
    const killFn = (pid, sig) => {
      calls.push([pid, sig]); // nothing ever throws: the group always looks populated
    };
    const child = { pid: 424242, kill: vi.fn(), once: vi.fn(), on: vi.fn(), stdout: null, stderr: null, stdin: null };
    const runner = new CodexCliRunner({ spawnFn: () => child, hostEnv: {}, killFn, killWaitMs: 100, pollMs: 10 });
    const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: "/wt", timeoutMs: 0 });
    const result = await runner.terminateGroup(run, { escalationMs: 50 });
    expect(result.gone).toBe(false);
    expect(calls.some(([pid, sig]) => pid === -424242 && sig === "SIGKILL")).toBe(true);
  });

  it("case 12: every invalid pid, without a spawn error, is gone:false and no group is signalled", async () => {
    for (const pid of [undefined, null, 0, 1, -5, NaN, 1.5, "123"]) {
      const killFn = vi.fn();
      const child = { pid, kill: vi.fn(), once: vi.fn(), on: vi.fn(), stdout: null, stderr: null, stdin: null };
      const runner = new CodexCliRunner({ spawnFn: () => child, hostEnv: {}, killFn, killWaitMs: 20, pollMs: 5 });
      const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: "/wt", timeoutMs: 0 });
      const result = await runner.terminateGroup(run, { escalationMs: 20 });
      expect(result.gone).toBe(false);
      expect(killFn).not.toHaveBeenCalled();
    }
  });

  it("a spawn confirmed to have failed counts as gone: no child at all, or no pid plus a spawn error (err.syscall starts with 'spawn')", async () => {
    const killFn = vi.fn();
    const throwing = new CodexCliRunner({
      spawnFn: () => {
        throw new Error("spawn exploded");
      },
      hostEnv: {},
      killFn
    });
    const noChild = await throwing.start({ task: TASK, prompt: "x", worktreeDir: "/wt", timeoutMs: 0 });
    expect((await throwing.terminateGroup(noChild)).gone).toBe(true);

    const missing = new CodexCliRunner({ command: "/nonexistent-dir/definitely-not-codex", hostEnv: {}, killFn });
    const run = await missing.start({ task: TASK, prompt: "x", worktreeDir: process.cwd(), timeoutMs: 0 });
    await run.closed;
    expect(run.spawnError.syscall).toMatch(/^spawn/);
    expect((await missing.terminateGroup(run)).gone).toBe(true);
    expect(killFn).not.toHaveBeenCalled();
  });

  it("a spawnError that is not a spawn failure is no proof: no pid + an 'error' event with another syscall stays gone:false", async () => {
    const handlers = {};
    const child = { pid: undefined, kill: vi.fn(), once: vi.fn(), on: vi.fn((ev, fn) => (handlers[ev] = fn)), stdout: null, stderr: null, stdin: null };
    const runner = new CodexCliRunner({ spawnFn: () => child, hostEnv: {}, killFn: vi.fn() });
    const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: "/wt", timeoutMs: 0 });
    handlers.error(Object.assign(new Error("write EPIPE"), { syscall: "write" }));
    expect(run.spawnError).toBeTruthy();
    expect((await runner.terminateGroup(run)).gone).toBe(false);
  });

  it("case 13: stdin.write throwing after the spawn: start() returns the run with setupError, the group is ended, run.closed settles", async () => {
    const killFn = vi.fn((pid, sig) => process.kill(pid, sig));
    const spawnFn = (_cmd, _args, options) => {
      const child = nodeSpawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], options);
      started.push(child);
      child.stdin.write = () => {
        throw new Error("simulated stdin failure");
      };
      return child;
    };
    const runner = new CodexCliRunner({ spawnFn, hostEnv: { PATH: process.env.PATH }, killFn });
    const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: process.cwd(), timeoutMs: 0 });
    expect(run.setupError).toBeInstanceOf(Error);
    expect(run.setupError.message).toBe("simulated stdin failure");
    const closed = await Promise.race([run.closed, new Promise((resolve) => setTimeout(() => resolve("HUNG"), 8000))]);
    expect(closed).not.toBe("HUNG");
    expect((await runner.terminateGroup(run)).gone).toBe(true);
    expect(alive(run.child.pid)).toBe(false);
  }, 15000);

  // T-0460 round 8 ----------------------------------------------------------------------------

  /** A pretended child: pid above 1, a fake killFn is ALWAYS paired with it. */
  function pretended(pid = 424242) {
    const child = new EventEmitter();
    child.pid = pid;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout.destroy = vi.fn();
    child.stderr.destroy = vi.fn();
    child.stdin = { on: vi.fn(), write: vi.fn(), end: vi.fn(), destroy: vi.fn() };
    child.kill = vi.fn();
    child.unref = vi.fn();
    return child;
  }

  describe("case 8: waits use performance.now(), so a jumping Date.now() cannot lengthen or shorten them", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    const ESC = 150;
    const WAIT = 250;
    it.each([
      ["an hour back", -3600000, 50, "escalation delay"],
      ["an hour forward", 3600000, 50, "escalation delay"],
      ["an hour back", -3600000, 220, "wait after SIGKILL"],
      ["an hour forward", 3600000, 220, "wait after SIGKILL"]
    ])("Date.now() jumps %s during the %s starting at %ims", async (_label, jump, jumpAtMs) => {
      const real = Date.now.bind(Date);
      let offset = 0;
      vi.spyOn(Date, "now").mockImplementation(() => real() + offset);
      const t0 = performance.now();
      setTimeout(() => {
        offset = jump;
      }, jumpAtMs);
      const stamps = [];
      const killFn = (_pid, sig) => {
        stamps.push([sig, performance.now() - t0]); // nothing ever throws: the group never goes away
      };
      const runner = new CodexCliRunner({ spawnFn: () => pretended(), hostEnv: {}, killFn, killWaitMs: WAIT, pollMs: 10, escalationMs: ESC });
      const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: "/wt", timeoutMs: 0 });
      const result = await runner.terminateGroup(run);
      const finished = performance.now() - t0;
      const at = (sig) => stamps.find(([s]) => s === sig)[1];
      expect(result.gone).toBe(false);
      expect(at("SIGTERM")).toBeLessThan(30);
      expect(at("SIGKILL")).toBeGreaterThanOrEqual(ESC - 15);
      expect(at("SIGKILL")).toBeLessThan(ESC + 120);
      expect(finished).toBeGreaterThanOrEqual(ESC + WAIT - 15);
      expect(finished).toBeLessThan(ESC + WAIT + 200); // before the ending's own time limit
    }, 8000);
  });

  describe("case 9: ESRCH from a signal proves the group is gone", () => {
    it("the first probe succeeds and SIGTERM fails with ESRCH: gone:true, and killFn is not called again", async () => {
      const calls = [];
      const killFn = (_pid, sig) => {
        calls.push(sig);
        if (sig === "SIGTERM") throw Object.assign(new Error("gone"), { code: "ESRCH" });
      };
      const runner = new CodexCliRunner({ spawnFn: () => pretended(), hostEnv: {}, killFn, killWaitMs: 100, pollMs: 5, escalationMs: 50 });
      const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: "/wt", timeoutMs: 0 });
      const result = await runner.terminateGroup(run);
      expect(result.gone).toBe(true);
      await new Promise((r) => setTimeout(r, 150));
      expect(calls).toEqual([0, "SIGTERM"]);
    });

    it("a SIGKILL that is really reached and fails with ESRCH: gone:true, and killFn is not called again", async () => {
      const calls = [];
      const killFn = (_pid, sig) => {
        calls.push(sig);
        if (sig === "SIGKILL") throw Object.assign(new Error("gone"), { code: "ESRCH" });
      };
      const runner = new CodexCliRunner({ spawnFn: () => pretended(), hostEnv: {}, killFn, killWaitMs: 100, pollMs: 5, escalationMs: 40 });
      const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: "/wt", timeoutMs: 0 });
      const result = await runner.terminateGroup(run);
      expect(result.gone).toBe(true);
      expect(calls[calls.length - 1]).toBe("SIGKILL");
      const before = calls.length;
      await new Promise((r) => setTimeout(r, 150));
      expect(calls.length).toBe(before);
    });
  });

  describe("case 10: an error event on a pipe after a successful start", () => {
    it.each(["stdout", "stderr"])("%s: nothing is thrown, run.setupError holds it, the group is ended once, run.closed settles; a second error changes nothing", async (pipe) => {
      const child = pretended();
      const calls = [];
      const killFn = (_pid, sig) => {
        calls.push(sig);
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      };
      const runner = new CodexCliRunner({ spawnFn: () => child, hostEnv: {}, killFn, closeGraceMs: 0 });
      const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: "/wt", timeoutMs: 0 });
      const boom = new Error(`${pipe} broke`);
      expect(() => child[pipe].emit("error", boom)).not.toThrow();
      const closed = await Promise.race([run.closed, new Promise((resolve) => setTimeout(() => resolve("HUNG"), 3000))]);
      expect(closed).not.toBe("HUNG");
      expect(run.setupError).toBe(boom);
      expect(calls).toEqual([0]);
      expect(() => child.stdout.emit("error", new Error("late"))).not.toThrow();
      expect(() => child.stderr.emit("error", new Error("late"))).not.toThrow();
      expect(run.setupError).toBe(boom);
      expect(calls).toEqual([0]);
    });
  });

  it("the SIGKILL timer keeps the process alive until it fires (the timer is not unref'd)", async () => {
    const unref = vi.fn();
    const setTimeoutFn = vi.fn((fn, ms) => {
      const t = setTimeout(fn, ms);
      t.unref = unref;
      return t;
    });
    const killFn = vi.fn((pid, sig) => {
      if (sig === 0 && killFn.mock.calls.some(([, s]) => s === "SIGKILL")) {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      }
    });
    const child = { pid: 5151, kill: vi.fn(), once: vi.fn(), on: vi.fn(), stdout: null, stderr: null, stdin: null };
    const runner = new CodexCliRunner({ spawnFn: () => child, hostEnv: {}, killFn, setTimeoutFn, pollMs: 5, killWaitMs: 200 });
    const run = await runner.start({ task: TASK, prompt: "x", worktreeDir: "/wt", timeoutMs: 0 });
    const result = await runner.terminateGroup(run, { escalationMs: 30 });
    expect(result.gone).toBe(true);
    expect(unref).not.toHaveBeenCalled();
  });
});
