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

async function startRun({ scope, stopScope }) {
  const child = fakeChild(7801);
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
