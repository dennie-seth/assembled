import { describe, it, expect, vi, afterEach } from "vitest";
import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeCliRunner, DEFAULT_ENV_ALLOWLIST } from "../../src/runner/claudeCliRunner.js";
import { startBoardServer } from "../../src/server/boardServer.js";
import { rmTemp } from "../helpers/rmTemp.js";

// T-0486: each agent child runs in its own memory-limited systemd scope. No test here allocates
// memory; the real-process tests use a stand-in for `systemd-run` that just execs the command.

const TASK = { id: "T-0099", agent: "infra" };
const BASE = { task: TASK, prompt: "do it", allowedTools: ["Read"], worktreeDir: "/tmp/wt" };
const USER_ENV = {
  PATH: "/usr/bin",
  HOME: "/home/x",
  XDG_RUNTIME_DIR: "/run/user/1000",
  DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus"
};

function runner(opts = {}) {
  return new ClaudeCliRunner({
    spawnFn: vi.fn(),
    hostEnv: USER_ENV,
    logger: { warn: vi.fn() },
    scopeAvailable: () => true,
    ...opts
  });
}

function fakeChild() {
  const c = new EventEmitter();
  Object.assign(c, {
    pid: 4242,
    stdout: {},
    stderr: {},
    stdin: { write: vi.fn(), end: vi.fn(), on: vi.fn() },
    kill: vi.fn()
  });
  return c;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const tmpDirs = [];
afterEach(async () => {
  for (const d of tmpDirs.splice(0)) await rmTemp(d);
});

describe("scope wrapping", () => {
  it("wraps the unchanged claude command in systemd-run with the exact argument list", () => {
    const plain = runner({ scopeAvailable: () => false }).buildInvocation(BASE);
    const inv = runner().buildInvocation(BASE);
    expect(inv.command).toBe("systemd-run");
    expect(inv.args).toEqual([
      "--user",
      "--scope",
      "--quiet",
      "--collect",
      "--property=MemoryMax=20G",
      "--property=OOMPolicy=continue",
      "claude",
      ...plain.args
    ]);
    expect(inv.prompt).toBe("do it");
    expect(inv.cwd).toBe("/tmp/wt");
  });

  it("honours BOARD_RUN_MEMORY_MAX", () => {
    const inv = runner({ hostEnv: { ...USER_ENV, BOARD_RUN_MEMORY_MAX: "8G" } }).buildInvocation(BASE);
    expect(inv.args).toContain("--property=MemoryMax=8G");
  });

  it("'off' starts the child exactly as before", () => {
    const off = runner({ hostEnv: { ...USER_ENV, BOARD_RUN_MEMORY_MAX: "off" } }).buildInvocation(BASE);
    const plain = runner({ scopeAvailable: () => false }).buildInvocation(BASE);
    expect(off.command).toBe("claude");
    expect(off.args).toEqual(plain.args);
    expect(off.env).toEqual(plain.env);
  });

  it("a malformed value falls back to 20G with exactly one warning", () => {
    const logger = { warn: vi.fn() };
    const r = runner({ hostEnv: { ...USER_ENV, BOARD_RUN_MEMORY_MAX: "lots" }, logger });
    expect(r.buildInvocation(BASE).args).toContain("--property=MemoryMax=20G");
    r.buildInvocation(BASE);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/BOARD_RUN_MEMORY_MAX/);
  });
});

describe("degrades safely", () => {
  it("without systemd-run / a user session, starts as before and warns once", () => {
    const logger = { warn: vi.fn() };
    const r = runner({ scopeAvailable: () => false, logger });
    const a = r.buildInvocation(BASE);
    r.buildInvocation(BASE);
    expect(a.command).toBe("claude");
    expect(a.args[0]).toBe("-p");
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn.mock.calls[0][0]).toMatch(/no memory limit/);
  });

  it("the default probe is false when XDG_RUNTIME_DIR is absent (CI)", () => {
    const logger = { warn: vi.fn() };
    const r = new ClaudeCliRunner({ spawnFn: vi.fn(), hostEnv: { PATH: process.env.PATH }, logger });
    expect(r.buildInvocation(BASE).command).toBe("claude");
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("no warning when the limit is switched off deliberately", () => {
    const logger = { warn: vi.fn() };
    runner({
      hostEnv: { ...USER_ENV, BOARD_RUN_MEMORY_MAX: "off" },
      logger,
      scopeAvailable: () => false
    }).buildInvocation(BASE);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("environment allowlist", () => {
  it("adds only XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS, and only when scoped", () => {
    const host = { ...USER_ENV, SECRET_TOKEN: "x", BOARD_RUN_MEMORY_MAX: "20G", LANG: "C" };
    const scoped = runner({ hostEnv: host }).buildInvocation(BASE).env;
    const plain = runner({ hostEnv: host, scopeAvailable: () => false }).buildInvocation(BASE).env;
    expect(Object.keys(scoped).sort()).toEqual(
      [...Object.keys(plain), "DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"].sort()
    );
    expect(scoped).not.toHaveProperty("SECRET_TOKEN");
    expect(scoped).not.toHaveProperty("BOARD_RUN_MEMORY_MAX");
    expect(plain).not.toHaveProperty("XDG_RUNTIME_DIR");
    expect(DEFAULT_ENV_ALLOWLIST).not.toContain("XDG_RUNTIME_DIR");
  });
});

describe("start()", () => {
  it("still sends the prompt through stdin", async () => {
    const child = fakeChild();
    const r = runner({ spawnFn: vi.fn(() => child) });
    const run = await r.start(BASE);
    expect(r.spawnFn.mock.calls[0][0]).toBe("systemd-run");
    expect(r.spawnFn.mock.calls[0][2].detached).toBe(true);
    expect(child.stdin.write).toHaveBeenCalledWith("do it");
    expect(run.child).toBe(child);
  });

  it("a spawn error from systemd-run surfaces as run.spawnError", async () => {
    const child = fakeChild();
    const r = runner({ spawnFn: vi.fn(() => child) });
    const run = await r.start(BASE);
    const err = new Error("spawn systemd-run ENOENT");
    child.emit("error", err);
    expect(run.spawnError).toBe(err);
  });

  it("a synchronous throw is reported as spawnError, not thrown", async () => {
    const err = new Error("boom");
    const r = runner({
      spawnFn: vi.fn(() => {
        throw err;
      })
    });
    const run = await r.start(BASE);
    expect(run.spawnError).toBe(err);
    expect(run.child).toBeNull();
  });

  it("two concurrent runs build independent invocations (scope names are systemd-generated, no fixed --unit)", () => {
    const r = runner();
    const a = r.buildInvocation(BASE);
    const b = r.buildInvocation({ ...BASE, task: { id: "T-0100" } });
    expect(a.args.some((x) => x.startsWith("--unit"))).toBe(false);
    expect(a.args).toEqual(b.args);
  });
});

function standIn() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0486-"));
  tmpDirs.push(dir);
  const sysrun = path.join(dir, "systemd-run");
  // Skips systemd-run's own options, then replaces itself with the command (same pid).
  fs.writeFileSync(
    sysrun,
    '#!/bin/bash\nwhile [[ "$1" == --* ]]; do shift; done\nexec "$@"\n',
    { mode: 0o755 }
  );
  const fake = path.join(dir, "fake-claude");
  fs.writeFileSync(
    fake,
    "#!/bin/bash\nsleep 300 &\necho $! > " + JSON.stringify(path.join(dir, "grandchild.pid")) + "\nwait\n",
    { mode: 0o755 }
  );
  return { dir, sysrun, fake };
}

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timeout");
}

function exitOf(child) {
  return new Promise((resolve) => (child.exitCode !== null ? resolve() : child.once("exit", resolve)));
}

function realRunner({ sysrun, fake }) {
  return new ClaudeCliRunner({
    spawnFn: nodeSpawn,
    command: fake,
    systemdRunCommand: sysrun,
    hostEnv: { ...process.env, XDG_RUNTIME_DIR: "/run/user/1000" },
    logger: { warn() {} },
    scopeAvailable: () => true
  });
}

describe("kill and shutdown with a real process tree", () => {
  it("kill() stops the child and its own child, and the recorded pid is the group leader", async () => {
    const s = standIn();
    const r = realRunner(s);
    const run = await r.start({ ...BASE, worktreeDir: s.dir });
    const gpidFile = path.join(s.dir, "grandchild.pid");
    const gpid = Number(await waitFor(() => fs.existsSync(gpidFile) && fs.readFileSync(gpidFile, "utf8").trim()));
    expect(isAlive(gpid)).toBe(true);
    expect(process.kill(-run.child.pid, 0)).toBe(true); // pid leads its own group
    r.kill(run, { escalationMs: 2000 });
    await exitOf(run.child);
    await waitFor(() => !isAlive(gpid));
    expect(isAlive(run.child.pid)).toBe(false);
  });

  it("stopAll() stops every active child, including grandchildren, and forgets them", async () => {
    const s = standIn();
    const r = realRunner(s);
    const run = await r.start({ ...BASE, worktreeDir: s.dir });
    const gpidFile = path.join(s.dir, "grandchild.pid");
    const gpid = Number(await waitFor(() => fs.existsSync(gpidFile) && fs.readFileSync(gpidFile, "utf8").trim()));
    await r.stopAll({ timeoutMs: 3000 });
    expect(isAlive(run.child.pid)).toBe(false);
    await waitFor(() => !isAlive(gpid));
    expect(r.activeCount()).toBe(0);
  });

  it("closing the board server stops the active runs through its runner", async () => {
    const s = standIn();
    const r = realRunner(s);
    const tasksDir = fs.mkdtempSync(path.join(os.tmpdir(), "t0486-tasks-"));
    tmpDirs.push(tasksDir);
    const board = await startBoardServer({ tasksDir, taskStoreKind: "fs", runner: r });
    const run = await r.start({ ...BASE, worktreeDir: s.dir });
    const gpidFile = path.join(s.dir, "grandchild.pid");
    const gpid = Number(await waitFor(() => fs.existsSync(gpidFile) && fs.readFileSync(gpidFile, "utf8").trim()));
    await board.close();
    expect(isAlive(run.child.pid)).toBe(false);
    await waitFor(() => !isAlive(gpid));
    expect(r.activeCount()).toBe(0);
  });

  it("stopAll() with nothing active resolves immediately", async () => {
    await expect(runner().stopAll()).resolves.toBeUndefined();
  });
});

// ---- Second round: systemd-run fails to create the scope (start failure vs agent crash) ----

const SCOPE_FAIL = "Failed to start transient scope unit: Access denied";

function writeScript(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "#!/bin/bash\n" + body + "\n", { mode: 0o755 });
  return file;
}

async function runPhaseWith(sysrunBody, opts = {}) {
  const { writeDelayMs = 0, streamEndWaitMs } = opts;
  const { RunOrchestrator } = await import("../../src/runner/runOrchestrator.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0486b-"));
  tmpDirs.push(dir);
  const sysrun = writeScript(dir, "systemd-run", sysrunBody);
  const r = new ClaudeCliRunner({
    spawnFn: nodeSpawn,
    command: "claude",
    systemdRunCommand: sysrun,
    hostEnv: { ...process.env, XDG_RUNTIME_DIR: "/run/user/1000" },
    logger: { warn() {} },
    scopeAvailable: () => true
  });
  const o = new RunOrchestrator({
    store: {},
    hub: { broadcast: vi.fn() },
    runner: r,
    git: {},
    github: {},
    repoRoot: "/repo",
    worktreesDir: "/repo/worktrees",
    runsDir: "/repo/tasks/.runs",
    writeRunStateFn: async () => {
      if (writeDelayMs) await new Promise((res) => setTimeout(res, writeDelayMs));
    },
    ...(streamEndWaitMs !== undefined ? { streamEndWaitMs } : {})
  });
  const appended = [];
  const t0 = Date.now();
  const result = await o._runPhase({
    taskId: "T-0099",
    task: TASK,
    phase: "implementer",
    agent: "infra",
    prompt: "do it",
    allowedTools: ["Read"],
    worktreeDir: dir,
    runLog: { runId: "run-1", path: path.join(dir, "run.jsonl"), append: async (e) => appended.push(e) }
  });
  return { o, result, appended, elapsed: Date.now() - t0, dir };
}

describe("systemd-run cannot create the scope", () => {
  it("runner keeps only the last 8 KB of stderr and records the exit without a caller listener", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0486c-"));
    tmpDirs.push(dir);
    const sysrun = writeScript(dir, "systemd-run", 'head -c 20000 /dev/zero | tr "\\0" x >&2; echo END >&2; exit 1');
    const r = new ClaudeCliRunner({
      spawnFn: nodeSpawn,
      systemdRunCommand: sysrun,
      hostEnv: { ...process.env, XDG_RUNTIME_DIR: "/run/user/1000" },
      logger: { warn() {} },
      scopeAvailable: () => true
    });
    const run = await r.start({ ...BASE, worktreeDir: dir });
    expect(run.scoped).toBe(true);
    run.child.stdout.resume();
    await Promise.race([run.closed, new Promise((res) => setTimeout(res, 3000))]);
    expect(run.exitInfo).toEqual({ code: 1, signal: null });
    expect(run.stderrTail().length).toBe(8192);
    expect(run.stderrTail().endsWith("END\n")).toBe(true);
  });

  it("reports '<phase> failed to start: <line>' even when writing run state is slow", async () => {
    const { o, result, elapsed } = await runPhaseWith('echo "' + SCOPE_FAIL + '" >&2\nexit 1', { writeDelayMs: 300 });
    expect(result.spawnError?.message).toBe(SCOPE_FAIL);
    expect(o._crashReason("implementer", result)).toBe("implementer failed to start: " + SCOPE_FAIL);
    expect(elapsed).toBeLessThan(2500);
  });

  it("an agent that sent an event and then exits 1 stays an exit with code 1", async () => {
    const event = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "hi" }] } });
    const { o, result, appended } = await runPhaseWith(
      "echo '" + event + "'\necho \"" + SCOPE_FAIL + "\" >&2\nexit 1",
      { writeDelayMs: 300 }
    );
    expect(result.spawnError).toBeFalsy();
    expect(appended).toHaveLength(1);
    expect(o._crashReason("implementer", result)).toBe("implementer process exited with code 1");
  });

  it("a plain exit 1 without the scope message stays an exit with code 1", async () => {
    const { o, result } = await runPhaseWith('echo "some other error" >&2\nexit 1');
    expect(o._crashReason("implementer", result)).toBe("implementer process exited with code 1");
  });

  it("a surviving grandchild holding the streams open does not hold the run up", async () => {
    const dir0 = fs.mkdtempSync(path.join(os.tmpdir(), "t0486d-"));
    tmpDirs.push(dir0);
    const pidFile = path.join(dir0, "sleep.pid");
    const { result, elapsed } = await runPhaseWith(
      "sleep 30 &\necho $! > " + JSON.stringify(pidFile) + "\necho \"" + SCOPE_FAIL + "\" >&2\nexit 1",
      { streamEndWaitMs: 300 }
    );
    try {
      expect(result.spawnError?.message).toBe(SCOPE_FAIL);
      expect(elapsed).toBeLessThan(3000);
    } finally {
      if (fs.existsSync(pidFile)) {
        try {
          process.kill(Number(fs.readFileSync(pidFile, "utf8")), "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });
});
