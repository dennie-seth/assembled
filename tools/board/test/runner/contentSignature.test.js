import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { readTreeState } from "../../src/runner/gitOps.js";
import { computeFailureSignature, failureIdentifier } from "../../src/runner/failureSignature.js";
import { rmTemp } from "../helpers/rmTemp.js";

// T-0447: the no-progress signature follows content. Real repositories throughout, because both
// defects lived in what git reports, which a mocked state cannot show.

const execFileAsync = promisify(execFile);
let dir;
const git = async (...args) => (await execFileAsync("git", args, { cwd: dir })).stdout;
const write = (name, data) => fs.writeFile(path.join(dir, name), data);
const porcelain = () => git("status", "--porcelain");

async function sign(verdict = { verdict: "FAIL", phase: "reviewer" }) {
  return computeFailureSignature({
    phase: verdict.phase,
    verdict: verdict.verdict,
    failure: failureIdentifier(verdict),
    state: await readTreeState({ worktreeDir: dir })
  });
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-content-sig-"));
  await git("init", "-q", "-b", "develop");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await write(".gitignore", ".venv/\n");
  await write("a.txt", "one\n");
  await git("add", "-A");
  await git("commit", "-qm", "initial");
});

afterEach(() => rmTemp(dir));

describe("content identity", () => {
  it("does not change on an empty commit", async () => {
    const before = await sign();
    await git("commit", "-q", "--allow-empty", "-m", "nothing");
    expect(await sign()).toBe(before);
  });

  it.each([
    ["a tracked file", "a.txt"],
    ["an untracked file", "new.txt"]
  ])("changes when %s has different bytes under the same status", async (_label, name) => {
    await write(name, "first\n");
    const [status, before] = [await porcelain(), await sign()];
    await write(name, "other\n");
    expect(await porcelain()).toBe(status);
    expect(await sign()).not.toBe(before);
  });

  it("changes when a file inside an untracked directory changes", async () => {
    await fs.mkdir(path.join(dir, "out"));
    await write("out/x.txt", "first\n");
    const [status, before] = [await porcelain(), await sign()];
    await write("out/x.txt", "other\n");
    expect(await porcelain()).toBe(status);
    expect(await sign()).not.toBe(before);
  });

  it("still matches when nothing changed, even if a file was rewritten with the same bytes", async () => {
    await write("a.txt", "dirty\n");
    const before = await sign();
    await write("a.txt", "dirty\n");
    await fs.utimes(path.join(dir, "a.txt"), new Date(), new Date(Date.now() + 60_000));
    expect(await sign()).toBe(before);
  });

  it("treats committing the work as progress, because the reviewer judges committed files", async () => {
    await write("a.txt", "fixed\n");
    const before = await sign();
    await git("commit", "-qam", "commit the fix");
    expect(await sign()).not.toBe(before);
  });

  it("does not care whether the same change is staged", async () => {
    await write("a.txt", "dirty\n");
    const before = await sign();
    await git("add", "a.txt");
    expect(await sign()).toBe(before);
  });
});

describe("edge cases", () => {
  it("ignores gitignored environment output", async () => {
    const before = await sign();
    await fs.mkdir(path.join(dir, ".venv"));
    await write(".venv/marker", String(Math.random()));
    expect(await sign()).toBe(before);
  });

  it("hashes binary files by content", async () => {
    await write("b.bin", Buffer.from([0, 255, 254, 0, 1]));
    const before = await sign();
    await write("b.bin", Buffer.from([0, 255, 254, 0, 2]));
    expect(await sign()).not.toBe(before);
  });

  it("sees a one-byte change at the end of a large file", async () => {
    const big = Buffer.alloc(24 * 1024 * 1024, 7);
    await write("big.bin", big);
    const before = await sign();
    big[big.length - 1] = 8;
    await write("big.bin", big);
    expect(await sign()).not.toBe(before);
  });

  it("compares a symlink by its target and does not follow it", async () => {
    await fs.symlink("a.txt", path.join(dir, "link"));
    const before = await sign();
    await fs.unlink(path.join(dir, "link"));
    await fs.symlink("missing.txt", path.join(dir, "link"));
    expect(await sign()).not.toBe(before);
  });

  it("counts a rename as progress", async () => {
    const before = await sign();
    await fs.rename(path.join(dir, "a.txt"), path.join(dir, "b.txt"));
    expect(await sign()).not.toBe(before);
  });

  it("leaves the real index, status and object store untouched", async () => {
    await write("a.txt", "dirty\n");
    await write("new.txt", "new\n");
    const [status, objects] = [await porcelain(), await git("count-objects")];
    await sign();
    expect(await porcelain()).toBe(status);
    expect(await git("count-objects")).toBe(objects);
  });

  it("works from a linked worktree, which is where cards run", async () => {
    const linked = `${dir}-linked`;
    await git("worktree", "add", "-q", "-b", "card", linked);
    try {
      await fs.writeFile(path.join(linked, "a.txt"), "first\n");
      const first = await readTreeState({ worktreeDir: linked });
      await fs.writeFile(path.join(linked, "a.txt"), "other\n");
      const second = await readTreeState({ worktreeDir: linked });
      expect(second.tree).toBe(first.tree);
      expect(second.content).not.toBe(first.content);
    } finally {
      await rmTemp(linked);
    }
  });
});

describe("failure identity", () => {
  const crossCheck = (id, status) => ({ verdict: "FAIL", phase: "reviewer", crossCheckFailures: [{ id, status }] });

  it("separates different failures, and phases, at identical content", async () => {
    const all = await Promise.all([
      sign(),
      sign({ verdict: "FAIL", phase: "implementer" }),
      sign(crossCheck("board", "failed")),
      sign(crossCheck("board", "not_run")),
      sign(crossCheck("client-godot", "failed")),
      sign({ verdict: "FAIL", phase: "reviewer", claudeDirViolations: [{ file: ".claude/x.md" }] })
    ]);
    expect(new Set(all).size).toBe(all.length);
  });

  it("does not depend on the order failures are listed in", () => {
    const [a, b] = [{ id: "a", status: "failed" }, { id: "b", status: "not_run" }];
    expect(failureIdentifier({ crossCheckFailures: [a, b] })).toBe(failureIdentifier({ crossCheckFailures: [b, a] }));
  });

  it("leaves log text and timestamps out", async () => {
    const at = (time) => sign({ verdict: "FAIL", phase: "reviewer", notes: `failed at ${time}` });
    expect(await at("2026-10-09T10:00:00Z")).toBe(await at("2026-10-09T10:01:00Z"));
  });

  it("gives no signature when the content could not be read", () => {
    expect(computeFailureSignature({ phase: "reviewer", verdict: "FAIL", state: { tree: "t" } })).toBeNull();
  });
});
