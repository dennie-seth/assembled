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
      logger.warn.mockClear(); // the line about the missing systemd scope belongs to start()
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(1000);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn.mock.calls[0][0]).toContain("T-0099");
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
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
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
      const looksBefore = scopeActive.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60000);
      expect(stopScope).not.toHaveBeenCalled();
      expect(scopeActive).toHaveBeenCalledTimes(looksBefore);
      killSpy.mockClear();
      await vi.advanceTimersByTimeAsync(60000);
      expect(killSpy).not.toHaveBeenCalled();
    } finally {
      killSpy.mockRestore();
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

  const show = (ls, as, cg) =>
    vi.fn(async () => ({ stdout: `LoadState=${ls}\nActiveState=${as}\nControlGroup=${cg}\n`, stderr: "" }));

  it("isScopeActive reads LoadState, ActiveState and ControlGroup; only a really empty scope is gone", async () => {
    const rec = { unit: "a.scope" };
    const cg = "/user.slice/a.scope";
    expect(await isScopeActive(rec, { execFileFn: show("not-found", "inactive", "") })).toBe(false);
    expect(await isScopeActive(rec, { execFileFn: show("loaded", "active", cg) })).toBe(true);
    expect(await isScopeActive(rec, { execFileFn: show("loaded", "deactivating", cg) })).toBe(true);
    expect(await isScopeActive(rec, { execFileFn: show("loaded", "failed", cg) })).toBe(true);
    expect(await isScopeActive(rec, { execFileFn: show("loaded", "failed", "") })).toBe(false);
    expect(await isScopeActive(rec, { execFileFn: show("loaded", "inactive", "") })).toBe(false);
    expect(await isScopeActive(rec, { execFileFn: show("loaded", "deactivating", "") })).toBe(true);
  });

  it("isScopeActive: an unreadable answer is unknown, never gone", async () => {
    const rec = { unit: "a.scope" };
    const garbage = vi.fn(async () => ({ stdout: "garbage", stderr: "" }));
    const partial = vi.fn(async () => ({ stdout: "LoadState=loaded\n", stderr: "" }));
    const threw = vi.fn(async () => {
      throw Object.assign(new Error("x"), { code: 3 });
    });
    expect(await isScopeActive(rec, { execFileFn: garbage })).toBeNull();
    expect(await isScopeActive(rec, { execFileFn: partial })).toBeNull();
    expect(await isScopeActive(rec, { execFileFn: threw })).toBeNull();
  });

  it("isScopeActive asks `systemctl --user show` with LC_ALL=C", async () => {
    const execFileFn = show("loaded", "active", "/x");
    await isScopeActive({ unit: "a.scope" }, { execFileFn, env: USER_ENV });
    const [, args, opts] = execFileFn.mock.calls[0];
    expect(args.slice(0, 2)).toEqual(["--user", "show"]);
    expect(args).toContain("a.scope");
    expect(opts.env.LC_ALL).toBe("C");
  });

  describe("only a message about this very unit means gone", () => {
    const fail = (code, stderr) =>
      vi.fn(async () => {
        throw Object.assign(new Error(stderr || "failed"), { code, stderr });
      });
    const run = (execFileFn) => stopRunScope({ unit: "a-b.scope" }, { execFileFn });
    it("exit 1 with 'Unit a-b.scope not loaded.' is gone", async () => {
      expect((await run(fail(1, "Failed to kill unit: Unit a-b.scope not loaded."))).state).toBe("gone");
    });
    it("exit 5 without such a message is a failure", async () => {
      expect((await run(fail(5, ""))).state).toBe("failed");
    });
    it("the message about another unit is a failure", async () => {
      expect((await run(fail(1, "Unit other.scope not loaded."))).state).toBe("failed");
    });
    it("'not found' about something else is a failure", async () => {
      expect((await run(fail(1, "Failed to connect to bus; systemctl not found"))).state).toBe("failed");
    });
    it("calls systemctl with LC_ALL=C", async () => {
      const execFileFn = ok();
      await stopRunScope({ unit: "a-b.scope" }, { execFileFn, env: USER_ENV });
      expect(execFileFn.mock.calls[0][2].env.LC_ALL).toBe("C");
    });
  });
});

describe("a stop during the start reaches the run", () => {
  function setup() {
    const child = fakeChild(7501);
    let up = false;
    const stopScope = vi.fn(async (rec, { signal }) => {
      if (!up) {
        up = true; // the scope appears after the first call
        return { state: "gone" };
      }
      child.exitCode = 0;
      child.emit("exit", 0, signal);
      return { state: "sent" };
    });
    const r = makeRunner({
      spawnFn: vi.fn(() => child),
      scopeAvailable: () => true,
      stopScope,
      scopeActive: vi.fn(async () => true),
      groupGraceMs: 100
    });
    return { r, child, stopScope };
  }

  it("cancel: 'not loaded' with a live leader marks nothing, the leader's group gets SIGTERM, the run ends", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const { r, child, stopScope } = setup();
      const run = await r.start(BASE);
      r.kill(run, { escalationMs: 100 });
      await vi.advanceTimersByTimeAsync(500);
      // The scope is not there for the first SIGTERM, so the live leader's own group gets it. The
      // escalation then reaches the scope, and the end of the leader starts the usual cleanup.
      expect(signalsTo(spy, -7501).map(([, s]) => s)).toEqual(["SIGTERM"]);
      expect(stopScope.mock.calls.map(([, { signal }]) => signal)).toEqual([
        "SIGTERM",
        "SIGKILL",
        "SIGTERM",
        "SIGKILL"
      ]);
      expect(child.exitCode).toBe(0);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stopAll(): the same, and it finishes before its limit", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const { r, child } = setup();
      await r.start(BASE);
      const stopping = r.stopAll({ timeoutMs: 5000, escalationMs: 100 });
      await vi.advanceTimersByTimeAsync(3000);
      await stopping;
      expect(r.halted).toBe(false);
      expect(child.exitCode).toBe(0);
      expect(signalsTo(spy, -7501).map(([, s]) => s)).toContain("SIGTERM");
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("the leader ends while an early 'not loaded' is on its way: no mark, asked again, the child is stopped", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const child = fakeChild(7502);
      let release;
      let calls = 0;
      const stopScope = vi.fn(() => {
        calls += 1;
        if (calls === 1) return new Promise((resolve) => (release = () => resolve({ state: "gone" })));
        return Promise.resolve({ state: "sent" });
      });
      const r = makeRunner({
        spawnFn: vi.fn(() => child),
        scopeAvailable: () => true,
        stopScope,
        scopeActive: vi.fn(async () => true),
        groupGraceMs: 100000
      });
      const run = await r.start(BASE);
      r.kill(run, { escalationMs: 100000 });
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(10);
      release();
      await vi.advanceTimersByTimeAsync(10);
      expect(r.targets.get(child).gone).toBe(false);
      expect(stopScope.mock.calls.length).toBeGreaterThanOrEqual(3);
      expect(stopScope.mock.calls.every(([, o]) => o.signal === "SIGTERM")).toBe(true);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("ESRCH from the group never marks a run with a scope as gone", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw errno("ESRCH");
    });
    try {
      const child = fakeChild(7503);
      const stopScope = vi.fn(async () => ({ state: "failed", error: new Error("bus down") }));
      const r = makeRunner({
        spawnFn: vi.fn(() => child),
        scopeAvailable: () => true,
        stopScope,
        scopeActive: vi.fn(async () => true)
      });
      const run = await r.start(BASE);
      r.kill(run, { escalationMs: 100 });
      await vi.advanceTimersByTimeAsync(500);
      expect(r.targets.get(child).gone).toBe(false);
      expect(stopScope.mock.calls.map(([, o]) => o.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("a SIGKILL timer sends nothing after its group is marked gone (no scope)", () => {
  it("the exit handler marks a run gone when its group is already absent", async () => {
    const spy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw errno("ESRCH");
    });
    try {
      const child = fakeChild(7401);
      const r = makeRunner({ spawnFn: vi.fn(() => child) });
      await r.start(BASE);
      child.exitCode = 0;
      child.emit("exit", 0, null);
      expect(r.targets.get(child).gone).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("A's timer fires after B got the same number: no signal for A", async () => {
    vi.useFakeTimers();
    let groupThere = false;
    const spy = vi.spyOn(process, "kill").mockImplementation(() => {
      if (!groupThere) throw errno("ESRCH");
      return true;
    });
    try {
      const a = fakeChild(7401);
      const b = fakeChild(7401);
      const spawnFn = vi.fn().mockReturnValueOnce(a).mockReturnValueOnce(b);
      const r = makeRunner({ spawnFn, groupGraceMs: 100000 });
      const runA = await r.start(BASE);
      r.kill(runA, { escalationMs: 100 });
      a.exitCode = 0;
      a.emit("exit", 0, null); // A ends without leftovers
      groupThere = true; // the number comes back as B's group
      await r.start({ ...BASE, task: { id: "T-0100", agent: "infra" } });
      b.exitCode = 0;
      b.emit("exit", 0, null); // B ends with a living child: B's group is being ended
      spy.mockClear();
      await vi.advanceTimersByTimeAsync(200); // A's timer fires
      expect(signalsTo(spy, -7401).filter(([, s]) => s === "SIGKILL")).toHaveLength(0);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("a late timer checks whose entry it is (no scope)", () => {
  it("A's _endGroup gave up on a living group; B got the number; A's timer sends nothing", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true); // the group always exists
    try {
      const a = fakeChild(7411);
      const b = fakeChild(7411);
      const spawnFn = vi.fn().mockReturnValueOnce(a).mockReturnValueOnce(b);
      const r = makeRunner({ spawnFn, groupGraceMs: 3000 });
      const runA = await r.start(BASE);
      r.kill(runA, { escalationMs: 4500 });
      a.exitCode = 0;
      a.emit("exit", 0, null); // A leaves a member: _endGroup SIGTERM, SIGKILL at 3 s, gives up ~4 s
      await vi.advanceTimersByTimeAsync(4100);
      expect(r.endingGroups.size).toBe(0);
      await r.start({ ...BASE, task: { id: "T-0100", agent: "infra" } });
      b.exitCode = 0;
      b.emit("exit", 0, null); // B's own ending is under way under the same number
      await vi.advanceTimersByTimeAsync(300);
      expect(r.endingGroups.has(7411)).toBe(true);
      expect(r.endingTargets.has(7411)).toBe(true);
      spy.mockClear();
      await vi.advanceTimersByTimeAsync(300); // A's timer fires at 4500
      expect(signalsTo(spy, -7411)).toHaveLength(0);
      // B's own ending goes on: its entry stays and its SIGKILL follows after its grace period
      expect(r.endingGroups.has(7411)).toBe(true);
      expect(r.endingTargets.has(7411)).toBe(true);
      await vi.advanceTimersByTimeAsync(3000);
      expect(signalsTo(spy, -7411).filter(([, s]) => s === "SIGKILL").length).toBeGreaterThan(0);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("the grace period before SIGKILL is bounded by the clock (scope)", () => {
  for (const [name, slow] of [
    ["a look takes 2 seconds", () => new Promise((res) => setTimeout(() => res(true), 2000))],
    ["a look never answers", () => new Promise(() => {})]
  ]) {
    it(name, async () => {
      vi.useFakeTimers();
      try {
        const child = fakeChild(7621);
        let looks = 0;
        const sigs = [];
        const scopeActive = vi.fn(() => (++looks === 1 ? Promise.resolve(true) : slow()));
        const r = makeRunner({
          spawnFn: vi.fn(() => child),
          scopeAvailable: () => true,
          stopScope: vi.fn(async (_t, { signal }) => {
            sigs.push([signal, Date.now()]);
            return { state: "sent" };
          }),
          scopeActive,
          groupGraceMs: 3000
        });
        const t0 = Date.now();
        await r.start(BASE);
        child.exitCode = 0;
        child.emit("exit", 0, null);
        await vi.advanceTimersByTimeAsync(3200);
        const kill = sigs.find(([s]) => s === "SIGKILL");
        expect(kill).toBeDefined();
        expect(kill[1] - t0).toBeLessThanOrEqual(3100);
      } finally {
        vi.useRealTimers();
      }
    });
  }
});

describe("the wait after SIGKILL is one second by the clock (scope)", () => {
  for (const [name, slow] of [
    ["each look takes 2 seconds", () => new Promise((res) => setTimeout(() => res(true), 2000))],
    ["a look never answers", () => new Promise(() => {})]
  ]) {
    it(name, async () => {
      vi.useFakeTimers();
      try {
        const child = fakeChild(7611);
        let killed = false;
        const scopeActive = vi.fn(() => (killed ? slow() : Promise.resolve(true)));
        const r = makeRunner({
          spawnFn: vi.fn(() => child),
          scopeAvailable: () => true,
          stopScope: vi.fn(async (_t, { signal }) => {
            if (signal === "SIGKILL") killed = true;
            return { state: "sent" };
          }),
          scopeActive,
          groupGraceMs: 100
        });
        await r.start(BASE);
        child.exitCode = 0;
        child.emit("exit", 0, null);
        await vi.advanceTimersByTimeAsync(600); // SIGKILL has returned by now
        expect(killed).toBe(true);
        await vi.advanceTimersByTimeAsync(1100);
        expect(r.endingGroups.size).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });
  }
});

describe("limits of a scoped run", () => {
  it("after SIGKILL, _endGroup stops waiting after 1 second even if the scope always answers 'active'", async () => {
    vi.useFakeTimers();
    try {
      const child = fakeChild(7601);
      const scopeActive = vi.fn(async () => true);
      const r = makeRunner({
        spawnFn: vi.fn(() => child),
        scopeAvailable: () => true,
        stopScope: vi.fn(async () => ({ state: "sent" })),
        scopeActive,
        groupGraceMs: 100
      });
      await r.start(BASE);
      child.exitCode = 0;
      child.emit("exit", 0, null);
      await vi.advanceTimersByTimeAsync(1500);
      expect(r.endingGroups.size).toBe(0);
      const looks = scopeActive.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10000);
      expect(scopeActive).toHaveBeenCalledTimes(looks);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a failed last SIGKILL at the limit is logged and promises no further SIGKILL", async () => {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const child = fakeChild(7602);
      const logger = { warn: vi.fn() };
      const r = makeRunner({
        spawnFn: vi.fn(() => child),
        scopeAvailable: () => true,
        stopScope: vi.fn(async () => ({ state: "failed", error: new Error("bus down") })),
        scopeActive: vi.fn(async () => true),
        logger
      });
      await r.start(BASE);
      const stopping = r.stopAll({ timeoutMs: 100, escalationMs: 5000 });
      await vi.advanceTimersByTimeAsync(500);
      await stopping;
      const lines = logger.warn.mock.calls.map(([m]) => m).filter((m) => m.includes("T-0099"));
      expect(lines.some((m) => m.includes("SIGKILL to the scope"))).toBe(true);
      for (const m of lines.filter((l) => l.includes("SIGKILL to the"))) expect(m).not.toMatch(/will still try/);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });
});

describe("after the limit of stopAll() nothing starts a new signal", () => {
  it("a held scope call answers 'not loaded' after the halt: no further stopScope call", async () => {
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const child = fakeChild(7701);
      let release;
      const stopScope = vi.fn(() => new Promise((resolve) => (release = resolve)));
      const r = makeRunner({ spawnFn: vi.fn(() => child), scopeAvailable: () => true, stopScope });
      await r.start(BASE);
      r.kill(child, { escalationMs: 100000 }); // call 1 is held, asked while the leader lives
      expect(stopScope).toHaveBeenCalledTimes(1);
      r.halted = true; // the limit hit; _haltAtLimit ended the leader
      child.exitCode = 0;
      release({ state: "gone" });
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(stopScope).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("kill() after the limit sends nothing", async () => {
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const child = fakeChild(7702);
      const stopScope = vi.fn(async () => ({ state: "sent" }));
      const r = makeRunner({ spawnFn: vi.fn(() => child), scopeAvailable: () => true, stopScope });
      await r.start(BASE);
      r.halted = true;
      r.kill(child, { escalationMs: 10 });
      expect(stopScope).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      expect(signalsTo(spy, -7702)).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
  });

  it("a second stopAll() after the limit sends nothing", async () => {
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      const child = fakeChild(7703);
      const stopScope = vi.fn(async () => ({ state: "sent" }));
      const r = makeRunner({ spawnFn: vi.fn(() => child), scopeAvailable: () => true, stopScope });
      await r.start(BASE);
      r.halted = true;
      await r.stopAll({ timeoutMs: 10, escalationMs: 10 });
      expect(stopScope).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
      expect(signalsTo(spy, -7703)).toHaveLength(0);
    } finally {
      spy.mockRestore();
    }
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

  it("a launcher that waits 300 ms before systemd-run, and a cancel right after the spawn", async () => {
    const dir = fs.mkdtempSync("/tmp/t0527-");
    const pidFile = `${dir}/pid`;
    const fake = `${dir}/fake-claude`;
    const slow = `${dir}/slow-systemd-run`;
    fs.writeFileSync(fake, `#!/bin/bash\nsetsid sleep 300 &\necho $! > ${pidFile}\nwait\n`, { mode: 0o755 });
    fs.writeFileSync(slow, `#!/bin/bash\nsleep 0.3\nexec systemd-run "$@"\n`, { mode: 0o755 });
    const r = new ClaudeCliRunner({
      spawnFn: nodeSpawn,
      command: fake,
      systemdRunCommand: slow,
      hostEnv: process.env,
      logger: { warn() {} },
      scopeAvailable: () => true
    });
    const run = await r.start({ ...BASE, worktreeDir: dir });
    run.child.stdout.resume();
    r.kill(run, { escalationMs: 500 });
    await new Promise((res) => setTimeout(res, 2500));
    await r.stopAll();
    let alive = false;
    if (fs.existsSync(pidFile)) {
      try {
        process.kill(Number(fs.readFileSync(pidFile, "utf8")), 0);
        alive = true;
      } catch {
        alive = false;
      }
    }
    await rmTemp(dir);
    expect(alive).toBe(false);
  }, 20000);
});

afterEach(() => vi.restoreAllMocks());
