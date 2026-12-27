import { describe, it, expect, vi, afterEach } from "vitest";
import { spawn as nodeSpawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ClaudeCliRunner, DEFAULT_ENV_ALLOWLIST } from "../../src/runner/claudeCliRunner.js";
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

  it("stopAll() with nothing active resolves immediately", async () => {
    await expect(runner().stopAll()).resolves.toBeUndefined();
  });
});
