import { describe, it, expect, vi, afterEach } from "vitest";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { ClaudeCliRunner } from "../../src/runner/claudeCliRunner.js";
import { rmTemp } from "../helpers/rmTemp.js";
import { stopRunScope, isScopeActive, scopeUnitName } from "../../src/runner/runScope.js";

// T-0527: a run is stopped through its own systemd scope, never through a number that may be reused.
// Except for the one real-scope test, nothing here signals a process it did not start: a made-up
// number is only used while process.kill is replaced.

const TASK = { id: "T-0099", agent: "infra" };
const BASE = { task: TASK, prompt: "do it", allowedTools: ["Read"], worktreeDir: "/tmp/wt" };
const USER_ENV = {
  PATH: "/usr/bin",
  HOME: "/home/x",
  XDG_RUNTIME_DIR: "/run/user/1000",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus"
};

function fakeChild(pid) {
  const c = new EventEmitter();
  Object.assign(c, {
    pid,
    exitCode: null,
    signalCode: null,
    stdout: {},
    stderr: {},
    stdin: { write: vi.fn(), end: vi.fn(), on: vi.fn() },
    kill: vi.fn()
  });
  return c;
}

function makeRunner(opts = {}) {
  return new ClaudeCliRunner({
    spawnFn: vi.fn(),
    hostEnv: USER_ENV,
    logger: { warn: vi.fn() },
    scopeAvailable: () => false,
    ...opts
  });
}

const errno = (code) => Object.assign(new Error(code), { code });
const signalsTo = (spy, target) => spy.mock.calls.filter(([t, s]) => t === target && s !== 0);

describe("one shared mark for 'gone'", () => {
  it("kill() sees the group vanish; the number comes back; the stopAll limit sends nothing", async () => {
    vi.useFakeTimers();
    let sigtermSeen = false;
    const spy = vi.spyOn(process, "kill").mockImplementation((t, sig) => {
      if (sig === "SIGTERM" && !sigtermSeen) {
        sigtermSeen = true;
        throw errno("ESRCH");
      }
      return true; // the number exists again
    });
    try {
      const child = fakeChild(7101);
      const r = makeRunner({ spawnFn: vi.fn(() => child) });
      await r.start(BASE);
      r.kill(child, { escalationMs: 10 });
      spy.mockClear();
      const stopping = r.stopAll({ timeoutMs: 50, escalationMs: 10 });
      await vi.advanceTimersByTimeAsync(200);
      await stopping;
      await vi.advanceTimersByTimeAsync(60000);
      expect(signalsTo(spy, -7101)).toHaveLength(0);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a wait of _endGroup that is running does not signal once kill() marked the group gone", async () => {
    vi.useFakeTimers();
    let phase = "alive";
    const spy = vi.spyOn(process, "kill").mockImplementation((t, sig) => {
      if (phase === "gone" && sig !== 0 && sig !== undefined) throw errno("ESRCH");
      return true;
    });
    try {
      const child = fakeChild(7102);
      const r = makeRunner({ spawnFn: vi.fn(() => child), groupGraceMs: 1000 });
      await r.start(BASE);
      child.exitCode = 0;
      child.emit("exit", 0, null); // _endGroup starts, SIGTERM sent
      phase = "gone";
      r.kill(child, { escalationMs: 100000 }); // ESRCH: the shared mark is set
      phase = "back"; // same number, new owner
      spy.mockClear();
      await vi.advanceTimersByTimeAsync(5000);
      expect(signalsTo(spy, -7102)).toHaveLength(0);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("a failed SIGTERM", () => {
  it("ESRCH drops the entry at once", async () => {
    const spy = vi.spyOn(process, "kill").mockImplementation((t, sig) => {
      if (sig === "SIGTERM") throw errno("ESRCH");
      return true;
    });
    try {
      const child = fakeChild(7103);
      const r = makeRunner({ spawnFn: vi.fn(() => child), groupGraceMs: 100000 });
      await r.start(BASE);
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await new Promise((res) => setImmediate(res));
      expect(r.endingGroups.size).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("another error logs one line naming the run and SIGKILL still follows the grace period", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation((t, sig) => {
      if (sig === "SIGTERM") throw errno("EPERM");
      return true;
    });
    try {
      const child = fakeChild(7104);
      const logger = { warn: vi.fn() };
      const r = makeRunner({ spawnFn: vi.fn(() => child), groupGraceMs: 200, logger });
      await r.start(BASE);
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(1000);
      const lines = logger.warn.mock.calls.filter(([m]) => m.includes("T-0099"));
      expect(lines).toHaveLength(1);
      expect(signalsTo(spy, -7104).filter(([, s]) => s === "SIGKILL")).toHaveLength(1);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("a run with a scope is stopped through its scope", () => {
  function scoped(opts = {}) {
    const stopScope = vi.fn(async () => ({ state: "sent" }));
    const scopeActive = vi.fn(async () => false);
    const child = fakeChild(7201);
    const r = makeRunner({
      spawnFn: vi.fn(() => child),
      scopeAvailable: () => true,
      stopScope,
      scopeActive,
      groupGraceMs: 100,
      ...opts
    });
    return { r, child, stopScope, scopeActive };
  }

  it("the invocation names a unique unit per run, also for the same card twice", () => {
    const r = makeRunner({ scopeAvailable: () => true });
    const a = r.buildInvocation(BASE);
    const b = r.buildInvocation(BASE);
    expect(a.scopeUnit).toMatch(/^[A-Za-z0-9:_.-]+\.scope$/);
    expect(a.scopeUnit).toContain("T-0099");
    expect(a.scopeUnit).not.toBe(b.scopeUnit);
    expect(a.args).toContain(`--unit=${a.scopeUnit}`);
    expect(scopeUnitName("T-1")).not.toBe(scopeUnitName("T-1"));
  });

  it("a run without a scope has no unit", () => {
    const inv = makeRunner().buildInvocation(BASE);
    expect(inv.scopeUnit).toBeUndefined();
    expect(inv.args.some((x) => x.startsWith("--unit"))).toBe(false);
  });

  it("start() records only the unit on the run", async () => {
    const { r } = scoped();
    const run = await r.start(BASE);
    expect(run.scope).toEqual({ unit: run.invocation.scopeUnit });
  });

  it("kill(): SIGTERM then SIGKILL go to the scope, never to a group number", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const { r, stopScope } = scoped();
      const run = await r.start(BASE);
      r.kill(run, { escalationMs: 100 });
      await vi.advanceTimersByTimeAsync(500);
      expect(stopScope.mock.calls.map(([rec, o]) => [rec.unit, o.signal])).toEqual([
        [run.scope.unit, "SIGTERM"],
        [run.scope.unit, "SIGKILL"]
      ]);
      expect(spy.mock.calls.filter(([t]) => t < 0)).toHaveLength(0);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("the leftovers of a finished run are ended through the scope", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const { r, child, stopScope, scopeActive } = scoped();
      scopeActive.mockResolvedValue(true);
      const run = await r.start(BASE);
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(1000);
      expect(stopScope.mock.calls.map(([, o]) => o.signal)).toEqual(["SIGTERM", "SIGKILL"]);
      expect(stopScope.mock.calls[0][0].unit).toBe(run.scope.unit);
      expect(spy.mock.calls.filter(([t]) => t < 0)).toHaveLength(0);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a scope that is already gone is not signalled again", async () => {
    vi.useFakeTimers();
    try {
      const { r, child, stopScope } = scoped();
      stopScope.mockResolvedValue({ state: "gone" });
      await r.start(BASE);
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(2000);
      expect(stopScope).toHaveBeenCalledTimes(1);
      expect(r.endingGroups.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stopAll(): all end on SIGTERM, finishes quickly, nothing more is called afterwards", async () => {
    const { r, child, stopScope } = scoped();
    child.kill = vi.fn(() => child.emit("exit", 0, "SIGTERM"));
    stopScope.mockImplementation(async () => {
      child.exitCode = 0;
      child.emit("exit", 0, "SIGTERM");
      return { state: "sent" };
    });
    await r.start(BASE);
    const t0 = Date.now();
    await r.stopAll();
    expect(Date.now() - t0).toBeLessThan(2000);
    stopScope.mockClear();
    await new Promise((res) => setTimeout(res, 300));
    expect(stopScope.mock.calls.filter(([, o]) => o.signal === "SIGKILL")).toHaveLength(0);
  });

  it("stopAll() at its limit: one SIGKILL to the scope, then nothing", async () => {
    vi.useFakeTimers();
    try {
      const { r, stopScope, scopeActive } = scoped();
      scopeActive.mockResolvedValue(true);
      await r.start(BASE);
      const stopping = r.stopAll({ timeoutMs: 100, escalationMs: 5000 });
      await vi.advanceTimersByTimeAsync(101);
      await stopping;
      const kills = stopScope.mock.calls.filter(([, o]) => o.signal === "SIGKILL");
      expect(kills).toHaveLength(1);
      stopScope.mockClear();
      await vi.advanceTimersByTimeAsync(60000);
      expect(stopScope).not.toHaveBeenCalled();
      expect(scopeActive).toHaveBeenCalledTimes(scopeActive.mock.calls.length);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failing scope call is logged once and does not extend the limits", async () => {
    vi.useFakeTimers();
    // The live leader's number is the fallback here; process.kill is replaced so nothing is signalled.
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const logger = { warn: vi.fn() };
      const { r, stopScope } = scoped({ logger });
      stopScope.mockResolvedValue({ state: "failed", error: new Error("bus down") });
      const run = await r.start(BASE);
      r.kill(run, { escalationMs: 100 });
      await vi.advanceTimersByTimeAsync(1000);
      const lines = logger.warn.mock.calls.filter(([m]) => /scope/.test(m));
      expect(lines).toHaveLength(1);
      expect(lines[0][0]).toContain("T-0099");
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("a scoped run never falls back to a number that may be reused", () => {
  function scopedRunner(opts = {}) {
    const child = fakeChild(7301);
    const r = makeRunner({
      spawnFn: vi.fn(() => child),
      scopeAvailable: () => true,
      groupGraceMs: 100,
      ...opts
    });
    return { r, child };
  }
  const hung = () => {
    const h = {};
    h.fn = vi.fn(
      () =>
        new Promise((resolve) => {
          h.fail = () => resolve({ state: "failed", error: new Error("hung") });
        })
    );
    return h;
  };

  it("the leader exits while stopScope is pending and then fails: no signal to -pgid", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const h = hung();
      const { r, child } = scopedRunner({ stopScope: h.fn, scopeActive: vi.fn(async () => null) });
      const run = await r.start(BASE);
      r.kill(run, { escalationMs: 100000 });
      child.exitCode = 0; // reaped during the hung call
      h.fail();
      await vi.advanceTimersByTimeAsync(50);
      expect(spy.mock.calls.filter(([t]) => t < 0)).toHaveLength(0);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a halted runner does not fall back either", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const h = hung();
      const { r } = scopedRunner({ stopScope: h.fn });
      const run = await r.start(BASE);
      r.kill(run, { escalationMs: 100000 });
      r.halted = true;
      h.fail();
      await vi.advanceTimersByTimeAsync(50);
      expect(spy.mock.calls.filter(([t]) => t < 0)).toHaveLength(0);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("an unreadable scope state in the wait loop is logged once, naming the run", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const logger = { warn: vi.fn() };
      const { r, child } = scopedRunner({
        stopScope: vi.fn(async () => ({ state: "sent" })),
        scopeActive: vi.fn(async () => null),
        logger
      });
      await r.start(BASE);
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(3000);
      const lines = logger.warn.mock.calls.filter(([m]) => /scope/.test(m) && /T-0099/.test(m));
      expect(lines).toHaveLength(1);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a normal exit does not wait for any scope call", async () => {
    const never = () => new Promise(() => {});
    const { r, child } = scopedRunner({ stopScope: vi.fn(never), scopeActive: vi.fn(never) });
    const run = await r.start(BASE);
    child.exitCode = 0;
    child.emit("exit", 0, null);
    child.emit("close");
    await expect(run.closed).resolves.toBeUndefined();
    r.halted = true;
  });
});

describe("stopRunScope / isScopeActive", () => {
  const ok = () => vi.fn(async () => ({ stdout: "", stderr: "" }));

  it("asks systemctl --user to kill the whole scope with the signal", async () => {
    const execFileFn = ok();
    const res = await stopRunScope({ unit: "a-b.scope" }, { signal: "SIGKILL", execFileFn, env: USER_ENV });
    expect(res.state).toBe("sent");
    const [file, args] = execFileFn.mock.calls[0];
    expect(file).toBe("systemctl");
    expect(args).toEqual(["--user", "kill", "--signal=SIGKILL", "--kill-whom=all", "a-b.scope"]);
  });

  it("does nothing when the scope no longer exists", async () => {
    const execFileFn = vi.fn(async () => {
      throw Object.assign(new Error("Unit a-b.scope not loaded."), { code: 5, stderr: "Unit a-b.scope not loaded." });
    });
    expect((await stopRunScope({ unit: "a-b.scope" }, { execFileFn })).state).toBe("gone");
  });

  it("a hung or failing call is a 'failed' result, never an exception, within its limit", async () => {
    const hung = vi.fn(() => new Promise(() => {}));
    const t0 = Date.now();
    const res = await stopRunScope({ unit: "a-b.scope" }, { execFileFn: hung, timeoutMs: 50 });
    expect(res.state).toBe("failed");
    expect(Date.now() - t0).toBeLessThan(1000);
    const bad = vi.fn(async () => {
      throw Object.assign(new Error("boom"), { code: 1, stderr: "boom" });
    });
    expect((await stopRunScope({ unit: "a-b.scope" }, { execFileFn: bad })).state).toBe("failed");
  });

  it("refuses a record without a safe unit name and runs nothing", async () => {
    const execFileFn = ok();
    for (const rec of [undefined, {}, { unit: "--help" }, { unit: "x y.scope" }, { unit: "x.service" }]) {
      expect((await stopRunScope(rec, { execFileFn })).state).toBe("failed");
    }
    expect(execFileFn).not.toHaveBeenCalled();
  });

  it("isScopeActive follows the exit code of is-active", async () => {
    expect(await isScopeActive({ unit: "a.scope" }, { execFileFn: ok() })).toBe(true);
    const inactive = vi.fn(async () => {
      throw Object.assign(new Error("inactive"), { code: 3 });
    });
    expect(await isScopeActive({ unit: "a.scope" }, { execFileFn: inactive })).toBe(false);
  });
});

const hasUserSession = (() => {
  if (!process.env.XDG_RUNTIME_DIR) return false;
  return spawnSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "true"], {
    stdio: "ignore",
    timeout: 5000
  }).status === 0;
})();

describe.skipIf(!hasUserSession)("real scope (needs a systemd user session)", () => {
  it("stops a child that started a process group of its own", async () => {
    const dir = fs.mkdtempSync("/tmp/t0527-");
    const pidFile = `${dir}/pid`;
    const fake = `${dir}/fake-claude`;
    fs.writeFileSync(fake, `#!/bin/bash\nsetsid sleep 300 &\necho $! > ${pidFile}\nwait\n`, { mode: 0o755 });
    const r = new ClaudeCliRunner({
      spawnFn: nodeSpawn,
      command: fake,
      hostEnv: process.env,
      logger: { warn() {} }
    });
    const run = await r.start({ ...BASE, worktreeDir: dir });
    run.child.stdout.resume();
    const end = Date.now() + 5000;
    while (!fs.existsSync(pidFile) && Date.now() < end) await new Promise((res) => setTimeout(res, 50));
    const gpid = Number(fs.readFileSync(pidFile, "utf8"));
    await r.stopAll();
    let alive = true;
    try {
      process.kill(gpid, 0);
    } catch {
      alive = false;
    }
    await rmTemp(dir);
    expect(alive).toBe(false);
  }, 20000);
});

afterEach(() => vi.restoreAllMocks());
