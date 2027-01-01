import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { ClaudeCliRunner } from "../../src/runner/claudeCliRunner.js";

// T-0527: once stopAll() has ended, in time or at its limit, nothing starts another signal. Each
// test ends it through stopAll() itself, with fake timers. process.kill is replaced, so no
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
    scopeActive: rest.scopeActive ?? vi.fn(async () => true),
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
    // It asks for less: 30 ms would end at 80 ms. The first deadline stays.
    const second = runner.stopAll({ timeoutMs: 30, escalationMs: 10 }).then(() => ended.push("second"));
    await vi.advanceTimersByTimeAsync(40);
    expect([runner.halted, ended]).toEqual([false, []]);
    expect(sent()).toEqual(atFirst); // the second call sends nothing of its own
    await vi.advanceTimersByTimeAsync(20); // 110 ms: past the first deadline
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
    ["process number 1", 1, false],
    ["a negative process number", -7801, false],
    ["a negative process number", -7801, true],
    ["a fractional process number", 7801.5, false],
    ["a fractional process number", 7801.5, true]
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

  it.each([
    ["with a scope", true],
    ["without a scope", false]
  ])("a stop that finds nothing left cancels the escalation of an older kill(), %s", async (_run, scope) => {
    const stopScope = vi.fn(async () => ({ state: "sent" }));
    const { child, runner } = await startRun({ scope, stopScope });
    runner.groupGraceMs = 100;
    runner.kill(child, { escalationMs: 10000 });
    exit(child);
    await vi.advanceTimersByTimeAsync(3000); // the cleanup gave up; the scope or group is still there
    expect([runner.activeCount(), runner.endingGroups.size]).toEqual([0, 0]);
    expect(runner.escalationTimers.size).toBe(1);

    await runner.stopAll({ timeoutMs: 3000 });
    const atStop = [stopScope.mock.calls.length, signals().length];
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20000);
    expect([stopScope.mock.calls.length, signals().length]).toEqual(atStop);
  });
});

describe("no new wait after the limit of stopAll()", () => {
  it("a first SIGTERM of the cleanup that answers after the limit starts no wait", async () => {
    let answer;
    const stopScope = vi.fn((_unit, { signal }) =>
      signal === "SIGTERM" ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({ state: "sent" })
    );
    const { child, runner } = await startRun({ scope: true, stopScope });
    child.exitCode = 0;
    child.emit("exit", 0, null);
    const stopping = runner.stopAll({ timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(150);
    await stopping;
    expect(runner.halted).toBe(true);

    answer({ state: "sent" });
    await vi.advanceTimersByTimeAsync(0);
    expect([runner.sleepers.size, vi.getTimerCount()]).toEqual([0, 0]);
  });

  it.each([
    ["with a scope", true],
    ["without a scope", false]
  ])("a wait that the limit ends is not followed by another one, %s", async (_run, scope) => {
    const { child, runner } = await startRun({ scope, stopScope: vi.fn(async () => ({ state: "sent" })) });
    child.exitCode = 0;
    child.emit("exit", 0, null);
    const stopping = runner.stopAll({ timeoutMs: 100 });
    await vi.advanceTimersByTimeAsync(90);
    expect(runner.sleepers.size).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(10);
    await stopping;
    await vi.advanceTimersByTimeAsync(0);
    expect(runner.halted).toBe(true);
    expect([runner.sleepers.size, vi.getTimerCount()]).toEqual([0, 0]);
  });
});

describe("nothing signals after a stop that ended without its limit", () => {
  const RUNS = [
    ["nothing left", "with a scope", true],
    ["nothing left", "without a scope", false],
    ["all ended in time", "with a scope", true],
    ["all ended in time", "without a scope", false]
  ];
  const exit = (child) => {
    child.exitCode = 0;
    child.emit("exit", 0, null);
  };
  /** Ends a run whose scope or group stays there, by the named kind of stop. */
  async function stop(end, { child, runner, before = () => {} }) {
    runner.groupGraceMs = 100;
    before();
    if (end === "nothing left") {
      exit(child);
      await vi.advanceTimersByTimeAsync(3000);
    }
    const stopping = runner.stopAll({ timeoutMs: 9000, escalationMs: 20000 });
    if (end !== "nothing left") exit(child);
    await vi.advanceTimersByTimeAsync(3000);
    await stopping;
    expect([runner.halted, runner.endingGroups.size]).toEqual([false, 0]);
  }
  const sent = (child, stopScope) => [
    ...stopScope.mock.calls.map(([, { signal }]) => `scope ${signal}`),
    ...child.kill.mock.calls.map(([signal]) => `child ${signal}`),
    ...killSpy.mock.calls.filter(([, signal]) => signal !== 0).map(([, signal]) => `group ${signal}`)
  ];

  it.each(RUNS)("%s, %s: a later kill() sends nothing and starts no timer", async (end, _run, scope) => {
    const stopScope = vi.fn(async () => ({ state: "sent" }));
    const started = await startRun({ scope, stopScope });
    const { child, runner } = started;
    await stop(end, started);
    const atStop = sent(child, stopScope);
    for (const gone of [false, true]) {
      runner.targets.get(child).gone = gone;
      runner.kill(child, { escalationMs: 10 });
      runner.kill(fakeChild(7802), { escalationMs: 10 }); // also for a child it does not know
      expect([runner.escalationTimers.size, vi.getTimerCount()]).toEqual([0, 0]);
    }
    await vi.advanceTimersByTimeAsync(20000);
    expect(sent(child, stopScope)).toEqual(atStop);
  });

  it.each(
    RUNS.filter(([, , scope]) => scope).flatMap(([end]) => [
      [end, "SIGTERM"],
      [end, "SIGKILL"]
    ])
  )("%s: a %s of kill() that answers only after the stop is not repeated", async (end, held) => {
    let answer;
    const stopScope = vi.fn((_unit, { signal }) => {
      if (signal !== held || answer) return Promise.resolve({ state: "sent" });
      return new Promise((resolve) => { answer = resolve; });
    });
    const started = await startRun({ scope: true, stopScope });
    started.runner.kill(started.child, { escalationMs: 20 }); // the leader is alive when it asks
    await vi.advanceTimersByTimeAsync(30);
    expect(answer).toBeTypeOf("function");
    await stop(end, started);
    const atStop = sent(started.child, stopScope);

    answer({ state: "gone" }); // the leader ended meanwhile, so the runner would ask again
    await vi.advanceTimersByTimeAsync(20000);
    expect(sent(started.child, stopScope)).toEqual(atStop);
  });

  it.each(RUNS)("%s, %s: an escalation that a timer of its own can't cancel sends nothing", async (end, _run, scope) => {
    const stopScope = vi.fn(async () => ({ state: "sent" }));
    const started = await startRun({ scope, stopScope });
    let fire;
    // A child that still lives when the stop ends, so only the end of the stop can hold it back.
    const other = fakeChild(7803);
    await stop(end, { child: started.child, runner: started.runner, before: () => {
      if (scope) started.runner.kill(started.child, { setTimeoutFn: (fn) => { fire = fn; return {}; } });
      else started.runner.kill(other, { setTimeoutFn: (fn) => { fire = fn; return {}; } });
    } });
    const atStop = sent(started.child, stopScope);
    fire();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(started.child, stopScope)).toEqual(atStop);
  });
});

describe("a scope call that throws counts as a failed one", () => {
  const fail = [
    ["rejects", async () => { throw new Error("no bus"); }],
    ["throws at once", () => { throw new Error("no bus"); }]
  ];

  it.each(fail)("the state of the scope can't be read, the call %s: the stop ends, no timer is left", async (_how, bad) => {
    const { child, runner } = await startRun({ scope: true, stopScope: vi.fn(async () => ({ state: "sent" })), scopeActive: vi.fn(bad) });
    runner.groupGraceMs = 100;
    const stopping = runner.stopAll({ timeoutMs: 5000, escalationMs: 20000 });
    child.exitCode = 0;
    child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(3000);
    await stopping;
    expect([runner.halted, vi.getTimerCount()]).toEqual([false, 0]);
  });

  it.each(fail)("the signal can't be sent, the call %s: the limit is still reached", async (_how, bad) => {
    const { runner } = await startRun({ scope: true, stopScope: vi.fn(bad) });
    const stopping = runner.stopAll({ timeoutMs: 100, escalationMs: 20000 });
    await vi.advanceTimersByTimeAsync(200);
    await stopping;
    expect([runner.halted, vi.getTimerCount()]).toEqual([true, 0]);
    // Both times the live leader's own group gets the signal instead, and the failure is logged.
    expect(killSpy.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([[-7801, "SIGTERM"], [-7801, "SIGKILL"]]);
    expect(runner.logger.warn).toHaveBeenCalledTimes(2);
  });

  it.each(fail)("the first SIGTERM of the cleanup %s: the SIGKILL still follows", async (_how, bad) => {
    const signals = [];
    const stopScope = vi.fn((_unit, { signal }) => {
      signals.push(signal);
      return signal === "SIGTERM" ? bad() : Promise.resolve({ state: "sent" });
    });
    const { child, runner } = await startRun({ scope: true, stopScope });
    runner.groupGraceMs = 100;
    child.exitCode = 0;
    child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(3000);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  });
});

describe("an escalation that the end of a stop cancels", () => {
  it.each([
    ["failed", ["SIGTERM", "SIGTERM", "SIGKILL", "SIGKILL"]],
    ["sent", ["SIGTERM", "SIGTERM", "SIGKILL"]]
  ])("the cleanup's SIGKILL was %s: the scope gets %j and no more", async (state, expected) => {
    const signals = [];
    const stopScope = vi.fn(async (_unit, { signal }) => {
      signals.push(signal);
      const first = signals.filter((one) => one === "SIGKILL").length === 1;
      return signal === "SIGKILL" && first ? { state, error: new Error("busy") } : { state: "sent" };
    });
    const { child, runner } = await startRun({ scope: true, stopScope });
    runner.groupGraceMs = 100;
    runner.kill(child, { escalationMs: 10000 });
    child.exitCode = 0;
    child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(3000); // the cleanup gave up; the scope is still there
    await runner.stopAll({ timeoutMs: 3000 });
    expect([signals, vi.getTimerCount()]).toEqual([expected, 0]);
    await vi.advanceTimersByTimeAsync(20000);
    expect(signals).toEqual(expected);
  });

  it.each([
    ["failed", 2],
    ["sent", 1]
  ])("the same when another run takes the stop to its limit: a SIGKILL that was %s makes %i", async (state, kills) => {
    const calls = [];
    const stopScope = vi.fn(async ({ unit }, { signal }) => {
      calls.push([unit, signal]);
      const first = calls.filter(([, one]) => one === "SIGKILL").length === 1;
      return signal === "SIGKILL" && first ? { state, error: new Error("busy") } : { state: "sent" };
    });
    const { child, runner } = await startRun({ scope: true, stopScope });
    runner.groupGraceMs = 100;
    runner.kill(child, { escalationMs: 10000 });
    child.exitCode = 0;
    child.emit("exit", 0, null);
    await vi.advanceTimersByTimeAsync(3000); // its cleanup gave up; its scope is still there
    const other = fakeChild(7802); // this one never ends
    runner.spawnFn.mockReturnValueOnce(other);
    await runner.start(BASE);

    const stopping = runner.stopAll({ timeoutMs: 100, escalationMs: 20000 });
    await vi.advanceTimersByTimeAsync(100);
    await stopping;
    const of = (one) => calls.filter(([unit]) => unit === runner.targets.get(one).unit).map(([, signal]) => signal);
    const atLimit = [of(child).filter((signal) => signal === "SIGKILL").length, of(other)];
    expect([runner.halted, vi.getTimerCount()]).toEqual([true, 0]);
    expect(atLimit).toEqual([kills, ["SIGTERM", "SIGKILL"]]);
    const all = calls.length;
    await vi.advanceTimersByTimeAsync(20000);
    expect(calls).toHaveLength(all);
  });
});
