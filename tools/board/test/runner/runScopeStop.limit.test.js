import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCliRunner } from "../../src/runner/claudeCliRunner.js";

// T-0527: once the time limit of stopAll() is reached, nothing starts another signal. Each test
// reaches the limit through stopAll() itself, with fake timers. process.kill is replaced, so no
// real process is signalled.

const BASE = {
  task: { id: "T-0099", agent: "infra" },
  prompt: "do it",
  allowedTools: ["Read"],
  worktreeDir: "/tmp/wt"
};
const USER_ENV = {
  PATH: "/usr/bin",
  HOME: "/home/x",
  XDG_RUNTIME_DIR: "/run/user/1000",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus"
};

function fakeChild(pid) {
  return Object.assign(new EventEmitter(), {
    pid,
    exitCode: null,
    signalCode: null,
    stdout: {},
    stderr: {},
    stdin: { write: vi.fn(), end: vi.fn(), on: vi.fn() },
    kill: vi.fn()
  });
}

async function startRun({ scope, stopScope, ...rest }) {
  const child = fakeChild("pid" in rest ? rest.pid : 7801);
  const runner = new ClaudeCliRunner({
    spawnFn: vi.fn(() => child),
    hostEnv: USER_ENV,
    logger: { warn: vi.fn() },
    scopeAvailable: () => scope,
    scopeActive: vi.fn(async () => true),
    stopScope
  });
  await runner.start(BASE);
  return { child, runner };
}

let killSpy;
beforeEach(() => {
  vi.useFakeTimers();
  killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
});
afterEach(() => {
  killSpy.mockRestore();
  vi.useRealTimers();
});

describe("a stopScope() call that is held across the limit of stopAll()", () => {
  it.each(["SIGTERM", "SIGKILL"])(
    "the %s call of kill() answers after the limit: no further signal",
    async (held) => {
      const answers = [];
      const signals = [];
      const stopScope = vi.fn((_unit, { signal }) => {
        signals.push(signal);
        if (signal !== held) return Promise.resolve({ state: "sent" });
        return new Promise((resolve) => answers.push(resolve));
      });
      const { child, runner } = await startRun({ scope: true, stopScope });

      // The leader is alive when kill() makes the call that is held.
      runner.kill(child, { escalationMs: 50 });
      await vi.advanceTimersByTimeAsync(held === "SIGKILL" ? 60 : 1);
      expect(signals).toContain(held);

      const stopping = runner.stopAll({ timeoutMs: 100, escalationMs: 5000 });
      await vi.advanceTimersByTimeAsync(1500);
      expect(runner.halted).toBe(true);
      const atLimit = [...signals];

      // The leader ends, and only then does the held call answer.
      child.exitCode = 0;
      answers.forEach((answer) => answer({ state: "gone" }));
      await vi.advanceTimersByTimeAsync(20000);
      await stopping;
      expect(signals).toEqual(atLimit);
    }
  );
});

describe("a new call after the limit of stopAll()", () => {
  it.each([
    ["kill()", "with a scope", true],
    ["a second stopAll()", "with a scope", true],
    ["kill()", "without a scope", false],
    ["a second stopAll()", "without a scope", false]
  ])("%s sends nothing for a run %s", async (call, _run, scope) => {
    const stopScope = vi.fn(async () => ({ state: "sent" }));
    const { child, runner } = await startRun({ scope, stopScope });
    const sent = () => ({
      scope: stopScope.mock.calls.length,
      child: child.kill.mock.calls.length,
      process: killSpy.mock.calls.filter(([, signal]) => signal !== 0).length
    });

    const stopping = runner.stopAll({ timeoutMs: 100, escalationMs: 5000 });
    await vi.advanceTimersByTimeAsync(1500);
    await stopping;
    expect(runner.halted).toBe(true);
    const atLimit = sent();
    expect(atLimit.scope + atLimit.child + atLimit.process).toBeGreaterThan(0);

    if (call === "kill()") {
      runner.kill(child, { escalationMs: 10 });
    } else {
      const again = runner.stopAll({ timeoutMs: 50, escalationMs: 10 });
      await vi.advanceTimersByTimeAsync(500);
      await again;
    }
    await vi.advanceTimersByTimeAsync(20000);
    expect(sent()).toEqual(atLimit);
  });
});

describe("overlapping calls of stopAll()", () => {
  it.each([
    ["with a scope", true],
    ["without a scope", false]
  ])("the second call joins the first: one set of signals and one deadline, %s", async (_run, scope) => {
    const stopScope = vi.fn(async () => ({ state: "sent" }));
    const { child, runner } = await startRun({ scope, stopScope });
    const sent = () => [
      ...stopScope.mock.calls.map(([, { signal }]) => `scope ${signal}`),
      ...child.kill.mock.calls.map(([signal]) => `child ${signal}`),
      ...killSpy.mock.calls.filter(([, signal]) => signal !== 0).map(([, signal]) => `group ${signal}`)
    ];
    const ended = [];
    const first = runner.stopAll({ timeoutMs: 100, escalationMs: 5000 }).then(() => ended.push("first"));
    await vi.advanceTimersByTimeAsync(50);
    const atFirst = sent();
    const second = runner.stopAll({ timeoutMs: 100, escalationMs: 5000 }).then(() => ended.push("second"));
    await vi.advanceTimersByTimeAsync(40);
    expect(sent()).toEqual(atFirst); // the second call sends nothing of its own
    await vi.advanceTimersByTimeAsync(20); // 110 ms: past the first deadline, before a second one
    expect(runner.halted).toBe(true);
    expect(ended).toEqual(["first", "second"]);
    const atLimit = sent();
    expect(atLimit.length).toBeGreaterThan(atFirst.length);
    await vi.advanceTimersByTimeAsync(20000);
    await Promise.all([first, second]);
    expect(sent()).toEqual(atLimit);
  });

  it("the limit works once, also when it is reached twice", async () => {
    const { child, runner } = await startRun({ scope: false, stopScope: vi.fn() });
    runner._haltAtLimit([child]);
    const calls = killSpy.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    runner._haltAtLimit([child]);
    expect(killSpy.mock.calls).toHaveLength(calls);
  });
});

describe("a child that never started", () => {
  // kill(0) and kill(-0) are the board's own group, kill(-1) is every process of the user.
  it.each([
    ["no process number", undefined, false],
    ["no process number", undefined, true],
    ["process number 0", 0, false],
    ["process number 1", 1, false]
  ])("%s (%s), scope %s: process.kill is never called, its close comes after the limit", async (_n, pid, scope) => {
    const stopScope = vi.fn(async () => ({ state: "sent" }));
    const { child, runner } = await startRun({ scope, stopScope, pid });
    const stopping = runner.stopAll({ timeoutMs: 100, escalationMs: 20 });
    await vi.advanceTimersByTimeAsync(1500);
    await stopping;
    expect(runner.halted).toBe(true);
    child.emit("close", -2, null);
    await vi.advanceTimersByTimeAsync(20000);
    expect(killSpy).not.toHaveBeenCalled();
  });

  it("its exit without a number starts no cleanup of a group", async () => {
    const { child, runner } = await startRun({ scope: false, stopScope: vi.fn(), pid: undefined });
    child.exitCode = 1;
    child.emit("exit", 1, null);
    runner.kill(child, { escalationMs: 10 });
    await vi.advanceTimersByTimeAsync(20000);
    expect(killSpy).not.toHaveBeenCalled();
  });
});

describe("no late signal from an older wait", () => {
  const signals = () => killSpy.mock.calls.filter(([, signal]) => signal !== 0);
  const exit = (child) => {
    child.exitCode = 0;
    child.emit("exit", 0, null);
  };

  it("a new run with the same number ends the cleanup of the older one", async () => {
    const { child: older, runner } = await startRun({ scope: false, stopScope: vi.fn() });
    runner.groupGraceMs = 100;
    exit(older);
    await vi.advanceTimersByTimeAsync(10);
    const newer = fakeChild(7801);
    runner.spawnFn.mockReturnValueOnce(newer);
    await runner.start(BASE);
    killSpy.mockClear();
    await vi.advanceTimersByTimeAsync(5000);
    expect(signals()).toEqual([]); // the older cleanup would have sent SIGKILL to the new group

    exit(newer); // and the newer run gets a cleanup of its own
    await vi.advanceTimersByTimeAsync(10);
    expect(signals()).toEqual([[-7801, "SIGTERM"]]);
  });

  it("the older cleanup does not remove the newer entry", async () => {
    const { child: older, runner } = await startRun({ scope: false, stopScope: vi.fn() });
    runner.groupGraceMs = 100;
    exit(older);
    await vi.advanceTimersByTimeAsync(10);
    const newer = fakeChild(7801);
    runner.spawnFn.mockReturnValueOnce(newer);
    await runner.start(BASE);
    exit(newer); // before the older cleanup looks again
    await vi.advanceTimersByTimeAsync(60);
    expect(runner.endingTargets.get(7801)).toBe(runner.targets.get(newer));
  });

  it("a group signal that was under way at the limit is not sent", async () => {
    const { child, runner } = await startRun({ scope: false, stopScope: vi.fn() });
    const late = Promise.resolve().then(() => runner._signalTarget(runner.targets.get(child), "SIGKILL"));
    runner._haltAtLimit([child]);
    const atLimit = killSpy.mock.calls.length;
    await late;
    expect(killSpy.mock.calls).toHaveLength(atLimit);
  });

  it("a stop that ends in time leaves no escalation behind", async () => {
    const stopScope = vi.fn(async () => ({ state: "sent" }));
    const { child, runner } = await startRun({ scope: true, stopScope });
    runner.groupGraceMs = 100;
    const stopping = runner.stopAll({ timeoutMs: 3000, escalationMs: 5000 });
    exit(child);
    await vi.advanceTimersByTimeAsync(1500);
    await stopping;
    expect(runner.halted).toBe(false);
    const calls = stopScope.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20000);
    expect(stopScope.mock.calls).toHaveLength(calls);
  });
});
