// T-0538: each run gets its own COPY of the live board's node_modules, never a link to it.
// A symlink let `npm ci` in a worktree empty the live folder (2026-12-30 incident). Every test
// here works in temporary folders only.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { rmTemp } from "../helpers/rmTemp.js";
import { copyBoardNodeModules, addWorktree, removeWorktree } from "../../src/runner/gitOps.js";

const execFileAsync = promisify(execFile);
const git = (args, cwd) => execFileAsync("git", args, { cwd });

let tmpDir;
let repoRoot;
let worktreeDir;
let src;
let dest;
let stagingDir;
let logger;

async function snapshot(root) {
  const out = {};
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(root, full);
      if (entry.isSymbolicLink()) out[rel] = `link:${await fs.readlink(full)}`;
      else if (entry.isDirectory()) {
        out[rel] = "dir";
        await walk(full);
      } else {
        const st = await fs.stat(full);
        out[rel] = `file:${(await fs.readFile(full)).toString("base64")}:${st.mode & 0o777}`;
      }
    }
  }
  await walk(root);
  return out;
}

async function exists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch {
    return false;
  }
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "board-nm-copy-"));
  repoRoot = path.join(tmpDir, "repo");
  worktreeDir = path.join(tmpDir, "worktrees", "T-0001");
  src = path.join(repoRoot, "tools", "board", "node_modules");
  dest = path.join(worktreeDir, "tools", "board", "node_modules");
  stagingDir = path.join(worktreeDir, "tools", "board", ".node_modules-copy");
  logger = { warn: vi.fn(), log: vi.fn(), error: vi.fn() };

  await fs.mkdir(path.join(src, "pkg", "bin"), { recursive: true });
  await fs.mkdir(path.join(src, ".bin"), { recursive: true });
  await fs.writeFile(path.join(src, "pkg", "index.js"), "module.exports = 1;\n");
  await fs.writeFile(path.join(src, "pkg", "bin", "cli.js"), "#!/usr/bin/env node\n");
  await fs.chmod(path.join(src, "pkg", "bin", "cli.js"), 0o755);
  await fs.symlink("../pkg/bin/cli.js", path.join(src, ".bin", "cli"));
  await fs.mkdir(path.join(worktreeDir, "tools", "board"), { recursive: true });
});

afterEach(async () => {
  await rmTemp(tmpDir);
});

describe("copyBoardNodeModules — a real, independent copy", () => {
  it("makes a real folder (no link) with the same contents as the live one", async () => {
    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    expect((await fs.lstat(dest)).isSymbolicLink()).toBe(false);
    expect((await fs.lstat(dest)).isDirectory()).toBe(true);
    expect(await snapshot(dest)).toEqual(await snapshot(src));
  });

  it("shares no inode with the live folder and keeps executables executable", async () => {
    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    const a = await fs.stat(path.join(src, "pkg", "index.js"));
    const b = await fs.stat(path.join(dest, "pkg", "index.js"));
    expect(b.ino).not.toBe(a.ino);
    const exe = await fs.stat(path.join(dest, "pkg", "bin", "cli.js"));
    expect(exe.mode & 0o111).not.toBe(0);
  });

  it("keeps .bin-style links relative and ending inside the copy", async () => {
    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    const link = path.join(dest, ".bin", "cli");
    expect(await fs.readlink(link)).toBe("../pkg/bin/cli.js");
    expect((await fs.realpath(link)).startsWith(await fs.realpath(dest))).toBe(true);
  });

  it("fails, leaving nothing behind, when a link would lead outside the copy (relative)", async () => {
    await fs.symlink("../../../../outside", path.join(src, ".bin", "escape"));

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow(/outside/i);
    expect(await exists(dest)).toBe(false);
    expect(await exists(stagingDir)).toBe(false);
  });

  it("fails when a link leads back to the live folder (absolute)", async () => {
    await fs.symlink(path.join(src, "pkg"), path.join(src, ".bin", "back"));

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow(/outside/i);
    expect(await exists(dest)).toBe(false);
    expect(await exists(stagingDir)).toBe(false);
  });

  it("is blocked from reaching the live folder: deleting, changing and adding in the copy leaves the source as it was", async () => {
    const before = await snapshot(src);
    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    await fs.rm(path.join(dest, "pkg", "index.js"));
    await fs.writeFile(path.join(dest, "pkg", "bin", "cli.js"), "changed\n");
    await fs.writeFile(path.join(dest, "new.js"), "new\n");
    await rmTemp(path.join(dest, "pkg"));

    expect(await snapshot(src)).toEqual(before);
  });

  it("does not use a synchronous copy (returns a promise)", async () => {
    const p = copyBoardNodeModules({ worktreeDir, repoRoot, logger });
    expect(p).toBeInstanceOf(Promise);
    await p;
  });
});

describe("copyBoardNodeModules — what is already there", () => {
  it("removes an old link first, keeping every file at the link's target", async () => {
    const target = path.join(tmpDir, "somewhere");
    await fs.mkdir(path.join(target, "keep"), { recursive: true });
    await fs.writeFile(path.join(target, "keep", "f.txt"), "x");
    await fs.symlink(target, dest);
    const before = await snapshot(target);

    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    expect(await snapshot(target)).toEqual(before);
    expect((await fs.lstat(dest)).isSymbolicLink()).toBe(false);
  });

  it("removes a link to the live folder itself without touching the live folder", async () => {
    const before = await snapshot(src);
    await fs.symlink(src, dest);

    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    expect(await snapshot(src)).toEqual(before);
    expect((await fs.lstat(dest)).isSymbolicLink()).toBe(false);
  });

  it("removes a dangling link, and does so even when the source is missing", async () => {
    await fs.rm(src, { recursive: true });
    await fs.symlink(path.join(tmpDir, "gone"), dest);

    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    expect(await exists(dest)).toBe(false);
  });

  it("does not trust a real folder already there: replaces it with a fresh copy, not following links inside", async () => {
    const victim = path.join(tmpDir, "victim");
    await fs.mkdir(victim);
    await fs.writeFile(path.join(victim, "precious.txt"), "keep");
    await fs.mkdir(dest, { recursive: true });
    await fs.writeFile(path.join(dest, "stale.js"), "stale");
    await fs.symlink(victim, path.join(dest, "trap"));

    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    expect(await fs.readFile(path.join(victim, "precious.txt"), "utf8")).toBe("keep");
    expect(await exists(path.join(dest, "stale.js"))).toBe(false);
    expect(await snapshot(dest)).toEqual(await snapshot(src));
  });
});

describe("copyBoardNodeModules — whole or not at all", () => {
  it("leaves neither the final folder nor the unfinished one when the copy fails half-way", async () => {
    const cpFn = vi.fn(async (_from, to) => {
      await fs.mkdir(to, { recursive: true });
      await fs.writeFile(path.join(to, "half.js"), "half");
      throw new Error("ENOSPC: no space left on device");
    });

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger, cpFn })).rejects.toThrow(/ENOSPC/);

    expect(await exists(dest)).toBe(false);
    expect(await exists(stagingDir)).toBe(false);
  });

  it("copies inside tools/board/.node_modules-copy/node_modules, then removes that folder", async () => {
    const seen = [];
    const cpFn = vi.fn(async (from, to, opts) => {
      seen.push(to);
      return fs.cp(from, to, opts);
    });

    await copyBoardNodeModules({ worktreeDir, repoRoot, logger, cpFn });

    expect(seen).toEqual([path.join(stagingDir, "node_modules")]);
    expect(await exists(stagingDir)).toBe(false);
    expect(await exists(dest)).toBe(true);
  });
});

describe("copyBoardNodeModules — missing or empty source, odd worktrees", () => {
  it("creates nothing and warns, naming the live folder, when the source is missing", async () => {
    await fs.rm(src, { recursive: true });

    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    expect(await exists(dest)).toBe(false);
    expect(await exists(stagingDir)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(src));
  });

  it("creates nothing and warns when the source is empty", async () => {
    await fs.rm(src, { recursive: true });
    await fs.mkdir(src);

    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    expect(await exists(dest)).toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(src));
  });

  it("does nothing and does not fail when the worktree has no tools/board", async () => {
    await fs.rm(path.join(worktreeDir, "tools"), { recursive: true });

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).resolves.not.toThrow();
    expect(await exists(path.join(worktreeDir, "tools"))).toBe(false);
  });

  it("refuses to write through tools/board when it is a link", async () => {
    const elsewhere = path.join(tmpDir, "elsewhere");
    await fs.mkdir(elsewhere);
    await fs.rm(path.join(worktreeDir, "tools", "board"), { recursive: true });
    await fs.symlink(elsewhere, path.join(worktreeDir, "tools", "board"));

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow(/link/i);
    expect(await fs.readdir(elsewhere)).toEqual([]);
  });

  it("refuses to write through tools when it is a link", async () => {
    const elsewhere = path.join(tmpDir, "elsewhere");
    await fs.mkdir(path.join(elsewhere, "board"), { recursive: true });
    await fs.rm(path.join(worktreeDir, "tools"), { recursive: true });
    await fs.symlink(elsewhere, path.join(worktreeDir, "tools"));

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow(/link/i);
    expect(await fs.readdir(path.join(elsewhere, "board"))).toEqual([]);
  });
});

describe("copyBoardNodeModules — the source itself must be a real folder", () => {
  async function nothingLeft() {
    expect(await exists(dest)).toBe(false);
    expect(await exists(stagingDir)).toBe(false);
  }

  it("throws and leaves nothing when the live node_modules is a relative link", async () => {
    const real = path.join(repoRoot, "tools", "board", "real-nm");
    await fs.rename(src, real);
    await fs.symlink("real-nm", src);

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow(/link/i);
    await nothingLeft();
  });

  it("throws and leaves nothing when the live node_modules is an absolute link", async () => {
    const real = path.join(tmpDir, "real-nm");
    await fs.rename(src, real);
    await fs.symlink(real, src);

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow(/link/i);
    await nothingLeft();
  });

  it("throws when the copy step leaves a link where the staged folder should be", async () => {
    const cpFn = vi.fn(async (from, to) => {
      await fs.symlink(from, to);
    });

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger, cpFn })).rejects.toThrow(/real directory|link/i);
    await nothingLeft();
  });

  it("throws, rather than warning, on an error other than ENOENT/ENOTDIR (EACCES)", async () => {
    if (typeof process.getuid === "function" && process.getuid() === 0) return; // root ignores modes
    await fs.chmod(src, 0o000);
    try {
      await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow(/EACCES/);
      expect(logger.warn).not.toHaveBeenCalled();
      await nothingLeft();
    } finally {
      await fs.chmod(src, 0o755);
    }
  });

  it("treats ENOTDIR (source is a plain file) as missing: warns, creates nothing", async () => {
    await fs.rm(src, { recursive: true });
    await fs.writeFile(src, "not a folder");

    await copyBoardNodeModules({ worktreeDir, repoRoot, logger });

    await nothingLeft();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(src));
  });
});

describe("copyBoardNodeModules — links are judged by where they really end", () => {
  async function nothingLeft() {
    expect(await exists(dest)).toBe(false);
    expect(await exists(stagingDir)).toBe(false);
  }

  it("fails on pkg/up -> .. with escape -> pkg/up/../package.json", async () => {
    await fs.writeFile(path.join(repoRoot, "tools", "board", "package.json"), "{}");
    await fs.symlink("..", path.join(src, "pkg", "up"));
    await fs.symlink("pkg/up/../package.json", path.join(src, "escape"));

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow();
    await nothingLeft();
  });

  it("fails on a broken link", async () => {
    await fs.symlink("../pkg/missing.js", path.join(src, ".bin", "broken"));

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow();
    await nothingLeft();
  });

  it("fails on two links that point at each other", async () => {
    await fs.symlink("b", path.join(src, "a"));
    await fs.symlink("a", path.join(src, "b"));

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow();
    await nothingLeft();
  });

  it("fails on an absolute link, also one into the staging folder", async () => {
    await fs.symlink(path.join(stagingDir, "node_modules", "pkg"), path.join(src, ".bin", "abs"));

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow(/absolute/i);
    await nothingLeft();
  });

  it("fails after the move for a relative link that goes through the name .node_modules-copy, leaving nothing", async () => {
    // inside the staged folder this resolves to staged/pkg; after the move the name leads nowhere
    await fs.symlink("../../.node_modules-copy/node_modules/pkg", path.join(src, "sneaky"));

    await expect(copyBoardNodeModules({ worktreeDir, repoRoot, logger })).rejects.toThrow();
    await nothingLeft();
  });
});

describe("copyBoardNodeModules — with a real git repository", () => {
  let repo;
  let wt;

  beforeEach(async () => {
    repo = path.join(tmpDir, "gitrepo");
    wt = path.join(tmpDir, "gitworktrees", "T-0002");
    await fs.mkdir(path.join(repo, "tools", "board", "node_modules", "pkg"), { recursive: true });
    await fs.writeFile(path.join(repo, "tools", "board", "node_modules", "pkg", "i.js"), "1");
    await git(["init", "-b", "develop"], repo);
    await git(["config", "user.email", "t@example.com"], repo);
    await git(["config", "user.name", "T"], repo);
    await fs.writeFile(path.join(repo, ".gitignore"), "node_modules\n");
    await fs.writeFile(path.join(repo, "tools", "board", "package.json"), "{}\n");
    await git(["add", "-A"], repo);
    await git(["commit", "-m", "init"], repo);
  });

  it("git add -A stages neither the copy nor an unfinished one", async () => {
    await addWorktree({ repoRoot: repo, worktreeDir: wt, branch: "feature/T-0002", baseBranch: "develop" });
    await copyBoardNodeModules({ worktreeDir: wt, repoRoot: repo, logger });
    // an unfinished staging folder, as a crashed copy would leave
    await fs.mkdir(path.join(wt, "tools", "board", ".node_modules-copy", "node_modules"), { recursive: true });
    await fs.writeFile(path.join(wt, "tools", "board", ".node_modules-copy", "node_modules", "x.js"), "x");

    await git(["add", "-A"], wt);
    const { stdout } = await git(["status", "--porcelain"], wt);
    expect(stdout.trim()).toBe("");
  });

  it("removing the worktree removes the copy and leaves the live folder as it was", async () => {
    const live = path.join(repo, "tools", "board", "node_modules");
    const before = await snapshot(live);
    await addWorktree({ repoRoot: repo, worktreeDir: wt, branch: "feature/T-0002", baseBranch: "develop" });
    await copyBoardNodeModules({ worktreeDir: wt, repoRoot: repo, logger });

    await removeWorktree({ repoRoot: repo, worktreeDir: wt });

    expect(await exists(wt)).toBe(false);
    expect(await snapshot(live)).toEqual(before);
  });
});
