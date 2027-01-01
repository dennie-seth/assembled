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

// No pid by default, as with a real ENOENT. A test that gives it a number must replace process.kill.
function fakeChild() {
  const c = new EventEmitter();
  Object.assign(c, {
    pid: undefined,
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
      `--unit=${inv.scopeUnit}`,
      "--property=MemoryMax=20G",
      "--property=OOMPolicy=continue",
      "env",
      "-u",
      "XDG_RUNTIME_DIR",
      "-u",
      "DBUS_SESSION_BUS_ADDRESS",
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

  it("two concurrent runs build independent invocations that differ only in their unique --unit (T-0527)", () => {
    const r = runner();
    const a = r.buildInvocation(BASE);
    const b = r.buildInvocation({ ...BASE, task: { id: "T-0100" } });
    const strip = (inv) => inv.args.filter((x) => !x.startsWith("--unit="));
    expect(a.scopeUnit).not.toBe(b.scopeUnit);
    expect(strip(a)).toEqual(strip(b));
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
    // T-0527: these tests are about process groups; a run in a scope is stopped through the scope.
    scopeAvailable: () => false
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

// ---- Third round ----

describe("limit pattern: zero and over 100% are malformed", () => {
  it.each(["0", "0G", "0%", "101%", "999%"])("%s falls back to 20G with one warning", (bad) => {
    const logger = { warn: vi.fn() };
    const r = runner({ hostEnv: { ...USER_ENV, BOARD_RUN_MEMORY_MAX: bad }, logger });
    expect(r.buildInvocation(BASE).args).toContain("--property=MemoryMax=20G");
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it("100% and 512M are accepted", () => {
    for (const ok of ["100%", "512M"]) {
      const logger = { warn: vi.fn() };
      const r = runner({ hostEnv: { ...USER_ENV, BOARD_RUN_MEMORY_MAX: ok }, logger });
      expect(r.buildInvocation(BASE).args).toContain(`--property=MemoryMax=${ok}`);
      expect(logger.warn).not.toHaveBeenCalled();
    }
  });
});

function envDumpStandIn() {
  const s = standIn();
  const out = path.join(s.dir, "env.txt");
  fs.writeFileSync(s.fake, "#!/bin/bash\nenv > " + JSON.stringify(out) + "\n", { mode: 0o755 });
  return { ...s, out };
}

describe("the agent cannot see the user session (real child)", () => {
  it.each([
    ["with a user session", true],
    ["without a user session", false]
  ])("%s", async (_l, session) => {
    const s = envDumpStandIn();
    const hostEnv = { ...process.env, SECRET_TOKEN: "x" };
    delete hostEnv.XDG_RUNTIME_DIR;
    delete hostEnv.DBUS_SESSION_BUS_ADDRESS;
    if (session) {
      hostEnv.XDG_RUNTIME_DIR = "/run/user/1000";
      hostEnv.DBUS_SESSION_BUS_ADDRESS = "unix:path=/run/user/1000/bus";
    }
    const r = new ClaudeCliRunner({
      spawnFn: nodeSpawn,
      command: s.fake,
      systemdRunCommand: s.sysrun,
      hostEnv,
      logger: { warn() {} },
      scopeAvailable: () => session
    });
    // The stand-in systemd-run skips its --options and execs the rest, as the real one does.
    const run = await r.start({ ...BASE, worktreeDir: s.dir });
    await exitOf(run.child);
    const env = Object.fromEntries(
      fs
        .readFileSync(s.out, "utf8")
        .split("\n")
        .filter((l) => l.includes("="))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)])
    );
    expect(env).not.toHaveProperty("XDG_RUNTIME_DIR");
    expect(env).not.toHaveProperty("DBUS_SESSION_BUS_ADDRESS");
    expect(env).not.toHaveProperty("SECRET_TOKEN");
  });
});

function stubbornStandIn() {
  const s = standIn();
  // claude exits at once on SIGTERM; its grandchild ignores SIGTERM.
  fs.writeFileSync(
    s.fake,
    // The grandchild writes its number only once it ignores SIGTERM: a test that has the number can
    // signal at once.
    "#!/bin/bash\n(trap '' TERM; echo $BASHPID > " +
      JSON.stringify(path.join(s.dir, "grandchild.pid")) +
      "; exec sleep 300) &\nwait\n",
    { mode: 0o755 }
  );
  return s;
}

function grandchildPid(s) {
  const file = path.join(s.dir, "grandchild.pid");
  return waitFor(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").trim()).then(Number);
}

describe("a grandchild that ignores SIGTERM is still killed", () => {
  it("kill() sends SIGKILL to the group after the grace period even though claude exited first", async () => {
    const s = stubbornStandIn();
    const r = realRunner(s);
    const run = await r.start({ ...BASE, worktreeDir: s.dir });
    const gpid = await grandchildPid(s);
    r.kill(run, { escalationMs: 500 });
    await exitOf(run.child);
    expect(isAlive(gpid)).toBe(true);
    await waitFor(() => !isAlive(gpid), 4000);
  });

  it("stopAll() waits for the group, not only for claude", async () => {
    const s = stubbornStandIn();
    const r = realRunner(s);
    await r.start({ ...BASE, worktreeDir: s.dir });
    const gpid = await grandchildPid(s);
    await r.stopAll({ timeoutMs: 5000, escalationMs: 300 });
    expect(isAlive(gpid)).toBe(false);
    expect(r.activeCount()).toBe(0);
  });
});

describe("no new child during shutdown", () => {
  it("start() after stopAll() began refuses and does not spawn", async () => {
    const spawnFn = vi.fn(() => fakeChild());
    const r = runner({ spawnFn });
    const stopping = r.stopAll();
    const run = await r.start(BASE);
    await stopping;
    expect(spawnFn).not.toHaveBeenCalled();
    expect(run.child).toBeNull();
    expect(run.spawnError).toBeInstanceOf(Error);
    expect(run.spawnError.message).toMatch(/shutting down/);
  });

  it("board close() refuses a start that comes after it began, and stops a stubborn tree", async () => {
    const s = stubbornStandIn();
    const r = realRunner(s);
    const tasksDir = fs.mkdtempSync(path.join(os.tmpdir(), "t0486-tasks-"));
    tmpDirs.push(tasksDir);
    const board = await startBoardServer({ tasksDir, taskStoreKind: "fs", runner: r });
    await r.start({ ...BASE, worktreeDir: s.dir });
    const gpid = await grandchildPid(s);
    const closing = board.close();
    const late = await r.start({ ...BASE, task: { id: "T-0100" }, worktreeDir: s.dir });
    expect(late.child).toBeNull();
    await closing;
    expect(isAlive(gpid)).toBe(false);
  }, 20000);
});

describe("a failed child leaves the active list", () => {
  it("'error' then 'close' without 'exit' removes it and does not delay stopAll()", async () => {
    const child = fakeChild();
    const r = runner({ spawnFn: vi.fn(() => child) });
    await r.start(BASE);
    expect(r.activeCount()).toBe(1);
    child.emit("error", new Error("spawn failed"));
    child.emit("close");
    expect(r.activeCount()).toBe(0);
    const t0 = Date.now();
    await r.stopAll({ timeoutMs: 5000 });
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});

describe("stderr tail counts bytes", () => {
  it("keeps at most 8192 bytes of multi-byte output", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0486e-"));
    tmpDirs.push(dir);
    const sysrun = writeScript(dir, "systemd-run", 'for i in $(seq 1 6000); do printf "é€é€" >&2; done; echo END >&2; exit 1');
    const r = new ClaudeCliRunner({
      spawnFn: nodeSpawn,
      systemdRunCommand: sysrun,
      hostEnv: { ...process.env, XDG_RUNTIME_DIR: "/run/user/1000" },
      logger: { warn() {} },
      scopeAvailable: () => true
    });
    const run = await r.start({ ...BASE, worktreeDir: dir });
    run.child.stdout.resume();
    await Promise.race([run.closed, new Promise((res) => setTimeout(res, 3000))]);
    const tail = run.stderrTail();
    expect(Buffer.byteLength(tail)).toBeLessThanOrEqual(8192);
    expect(Buffer.byteLength(tail)).toBeGreaterThan(8000);
    expect(tail.endsWith("END\n")).toBe(true);
  });
});

describe("late output from a surviving grandchild", () => {
  it("does not reach a finished phase", async () => {
    const event = JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "late" }] } });
    const { appended } = await runPhaseWith(
      "(sleep 1; echo '" + event + "') &\necho \"" + SCOPE_FAIL + "\" >&2\nexit 1",
      { streamEndWaitMs: 200 }
    );
    await new Promise((r) => setTimeout(r, 1500));
    expect(appended).toHaveLength(0);
  });
});

describe("no foreign process is signalled (T-0486 round 4)", () => {
  function killSpyFor(pgid, { alive }) {
    return vi.spyOn(process, "kill").mockImplementation((target, sig) => {
      if (target !== -pgid) return true;
      if (sig === 0 && !alive()) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      return true;
    });
  }

  it("real processes: claude exits normally and leaves a SIGTERM-ignoring process; it dies without stopAll()", async () => {
    const s = stubbornStandIn();
    fs.writeFileSync(
      s.fake,
      "#!/bin/bash\n(trap '' TERM; exec sleep 300) &\necho $! > " +
        JSON.stringify(path.join(s.dir, "grandchild.pid")) +
        "\nsleep 0.3\nexit 0\n",
      { mode: 0o755 }
    );
    const r = new ClaudeCliRunner({
      spawnFn: nodeSpawn,
      command: s.fake,
      systemdRunCommand: s.sysrun,
      hostEnv: { ...process.env, XDG_RUNTIME_DIR: "/run/user/1000" },
      logger: { warn() {} },
      scopeAvailable: () => false,
      groupGraceMs: 300
    });
    const run = await r.start({ ...BASE, worktreeDir: s.dir });
    run.child.stdout.resume();
    const gpid = await grandchildPid(s);
    await exitOf(run.child);
    await waitFor(() => !isAlive(gpid), 4000);
    await waitFor(() => r.endingGroups.size === 0, 4000);
  }, 15000);

  it("real processes: stopAll() with its default limit finishes soon when the group ends a moment after claude", async () => {
    const s = stubbornStandIn();
    fs.writeFileSync(
      s.fake,
      "#!/bin/bash\n(trap 'sleep 0.3; exit 0' TERM; sleep 300 & wait) &\necho $! > " +
        JSON.stringify(path.join(s.dir, "grandchild.pid")) +
        "\nsleep 300\n",
      { mode: 0o755 }
    );
    const r = new ClaudeCliRunner({
      spawnFn: nodeSpawn,
      command: s.fake,
      systemdRunCommand: s.sysrun,
      hostEnv: { ...process.env, XDG_RUNTIME_DIR: "/run/user/1000" },
      logger: { warn() {} },
      scopeAvailable: () => false
    });
    const run = await r.start({ ...BASE, worktreeDir: s.dir });
    run.child.stdout.resume();
    const gpid = await grandchildPid(s);
    const t0 = Date.now();
    await r.stopAll();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(isAlive(gpid)).toBe(false);
    expect(r.endingGroups.size).toBe(0);
  }, 20000);

  it("a group that vanished during the grace period gets no SIGKILL and its entry is dropped", async () => {
    vi.useFakeTimers();
    let alive = true;
    const spy = killSpyFor(7001, { alive: () => alive });
    try {
      const child = fakeChild();
      child.pid = 7001;
      const r = runner({ scopeAvailable: () => false, spawnFn: vi.fn(() => child), groupGraceMs: 1000 });
      await r.start(BASE);
      child.emit("exit", 0, null);
      expect(spy).toHaveBeenCalledWith(-7001, "SIGTERM");
      expect(r.endingGroups.has(7001)).toBe(true);
      alive = false;
      await vi.advanceTimersByTimeAsync(1500);
      expect(spy.mock.calls.filter(([, sig]) => sig === "SIGKILL")).toHaveLength(0);
      expect(r.endingGroups.has(7001)).toBe(false);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a group that is already gone when claude exits is never signalled", async () => {
    const spy = vi.spyOn(process, "kill").mockImplementation((target, sig) => {
      if (sig === 0) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      return true;
    });
    try {
      const child = fakeChild();
      child.pid = 7002;
      const r = runner({ scopeAvailable: () => false, spawnFn: vi.fn(() => child), groupGraceMs: 10 });
      await r.start(BASE);
      child.emit("exit", 0, null);
      await new Promise((res) => setTimeout(res, 50));
      expect(spy.mock.calls.filter(([, sig]) => sig !== 0)).toHaveLength(0);
      expect(r.endingGroups.size).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("stopAll() ends cleanly (T-0486 round 4)", () => {
  // process.kill stays replaced until no timer of the runner is left.
  async function withFakeKill(pgid, body) {
    vi.useFakeTimers();
    const spy = vi.spyOn(process, "kill").mockImplementation(() => true);
    try {
      await body(spy);
      await vi.advanceTimersByTimeAsync(120000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      spy.mockRestore();
      vi.useRealTimers();
    }
    return pgid;
  }

  it("at the time limit: one SIGKILL for the group, then no check and no signal", async () => {
    await withFakeKill(7003, async (spy) => {
      const child = fakeChild();
      child.pid = 7003;
      const r = runner({ scopeAvailable: () => false, spawnFn: vi.fn(() => child) });
      await r.start(BASE);
      setTimeout(() => child.emit("exit", 0, null), 20); // claude is gone, the group never is
      const stopping = r.stopAll({ timeoutMs: 120, escalationMs: 5000 });
      await vi.advanceTimersByTimeAsync(119);
      expect(spy.mock.calls.filter(([, sig]) => sig === "SIGKILL")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(5);
      await stopping;
      expect(spy.mock.calls.filter(([t, sig]) => t === -7003 && sig === "SIGKILL")).toHaveLength(1);
      spy.mockClear();
      await vi.advanceTimersByTimeAsync(60000);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  it("a group already being ended when the shutdown began is killed once at the limit, then left alone", async () => {
    await withFakeKill(7005, async (spy) => {
      const child = fakeChild();
      child.pid = 7005;
      const r = runner({ scopeAvailable: () => false, spawnFn: vi.fn(() => child) });
      await r.start(BASE);
      child.emit("exit", 0, null);
      expect(r.endingGroups.has(7005)).toBe(true);
      const stopping = r.stopAll({ timeoutMs: 100 });
      await vi.advanceTimersByTimeAsync(101);
      await stopping;
      expect(spy.mock.calls.filter(([t, sig]) => t === -7005 && sig === "SIGKILL")).toHaveLength(1);
      expect(r.endingGroups.size).toBe(0);
      spy.mockClear();
      await vi.advanceTimersByTimeAsync(60000);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  it("a start that fails ('error' then 'close', no 'exit') after stopAll began does not use up the limit", async () => {
    const child = fakeChild(); // no pid, as with a real ENOENT: nothing to signal
    const r = runner({ spawnFn: vi.fn(() => child) });
    await r.start(BASE);
    const t0 = Date.now();
    const stopping = r.stopAll({ timeoutMs: 5000 });
    setTimeout(() => {
      child.emit("error", new Error("spawn failed"));
      child.emit("close");
    }, 100);
    await stopping;
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
