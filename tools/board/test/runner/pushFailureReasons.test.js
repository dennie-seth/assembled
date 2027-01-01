/**
 * T-0499: when a push fails, the board gives the true reason and does not guess the outcome.
 * Refines PUSH-3, PUSH-4 and PUSH-6 in docs/board-invariants.md §13.
 *
 * Real temporary repositories with a bare origin -- no mocking of git itself.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { rmTemp } from "../helpers/rmTemp.js";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import * as gitOps from "../../src/runner/gitOps.js";

const { addWorktree, commitAll, push } = gitOps;
const execFileAsync = promisify(execFile);
const git = (args, cwd) => execFileAsync("git", args, { cwd });
const sha = async (ref, cwd) => (await git(["rev-parse", ref], cwd)).stdout.trim();

const BRANCH = "feature/T-0499";
const REASON = "BLOCKED-BY-POLICY: protected branch, ask an admin";

let tmpDir;
let originDir;
let repoRoot;
let worktreeDir;
let savedPath;

async function commitFile(dir, name, content, message) {
  await fs.writeFile(path.join(dir, name), content, "utf8");
  await commitAll({ worktreeDir: dir, message });
}

async function installRefusingHook() {
  const hook = path.join(originDir, "hooks", "pre-receive");
  await fs.mkdir(path.dirname(hook), { recursive: true });
  await fs.writeFile(hook, `#!/bin/sh\necho "${REASON}" >&2\nexit 1\n`, { mode: 0o755 });
}

async function expectUntouched(localSha) {
  expect(await sha(`refs/heads/${BRANCH}`, repoRoot)).toBe(localSha);
  expect(await sha("HEAD", worktreeDir)).toBe(localSha);
  expect((await git(["status", "--porcelain"], worktreeDir)).stdout.trim()).toBe("");
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "board-pushreasons-"));
  originDir = path.join(tmpDir, "origin.git");
  repoRoot = path.join(tmpDir, "repo");
  await fs.mkdir(originDir, { recursive: true });
  await git(["init", "--bare", "-b", "main"], originDir);
  await fs.mkdir(repoRoot, { recursive: true });
  await git(["init", "-b", "main"], repoRoot);
  await git(["config", "user.email", "test@example.com"], repoRoot);
  await git(["config", "user.name", "Test"], repoRoot);
  await fs.writeFile(path.join(repoRoot, "README.md"), "hello\n", "utf8");
  await git(["add", "README.md"], repoRoot);
  await git(["commit", "-m", "initial"], repoRoot);
  await git(["remote", "add", "origin", originDir], repoRoot);
  await git(["push", "-u", "origin", "main"], repoRoot);
  await git(["checkout", "-b", "develop"], repoRoot);
  await git(["push", "-u", "origin", "develop"], repoRoot);

  worktreeDir = path.join(tmpDir, "worktrees", "T-0499");
  await addWorktree({ repoRoot, worktreeDir, branch: BRANCH, baseBranch: "develop" });
  savedPath = process.env.PATH;
});

afterEach(async () => {
  process.env.PATH = savedPath;
  await rmTemp(tmpDir);
});

describe("a rejection for another reason is passed through", () => {
  it("remote head is an ancestor of local: git's own message is in the error, no rewritten/moved claim", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    await push({ worktreeDir, branch: BRANCH });
    await commitFile(worktreeDir, "b.txt", "2\n", "feat: two");
    const localSha = await sha("HEAD", worktreeDir);
    const remoteBefore = await sha(`refs/heads/${BRANCH}`, originDir);
    await installRefusingHook();

    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain(REASON);
    expect(err.message).not.toMatch(/published history was rewritten/i);
    expect(err.message).not.toMatch(/origin has commits the run does not have/i);
    expect(err.kind).not.toBe("rewritten");
    expect(err.kind).not.toBe("moved");
    expect(await sha(`refs/heads/${BRANCH}`, originDir)).toBe(remoteBefore);
    await expectUntouched(localSha);
  });

  it("the branch does not exist on origin (hook refuses new branches): git's message is passed through", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    const localSha = await sha("HEAD", worktreeDir);
    await installRefusingHook();

    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);
    expect(err.message).toContain(REASON);
    expect(err.message).not.toMatch(/rewritten/i);
    expect(err.message).not.toMatch(/origin has commits the run does not have/i);
    await expectUntouched(localSha);
  });
});

describe('"rewritten" and "moved" appear only when true', () => {
  it("a remote head the branch once had and no longer contains is rewritten", async () => {
    await commitFile(worktreeDir, "a.txt", "v1\n", "feat: v1");
    await push({ worktreeDir, branch: BRANCH });
    const remoteBefore = await sha(`refs/heads/${BRANCH}`, originDir);
    await fs.writeFile(path.join(worktreeDir, "a.txt"), "v2\n", "utf8");
    await git(["add", "-A"], worktreeDir);
    await git(["commit", "--amend", "-m", "feat: v2"], worktreeDir);
    const localSha = await sha("HEAD", worktreeDir);

    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);
    expect(err.kind).toBe("rewritten");
    expect(err.message).toMatch(/published history was rewritten/i);
    expect(err.message).toMatch(/nothing was pushed/i);
    expect(err.message).toMatch(/origin is unchanged/i);
    await expectUntouched(localSha);
    expect(await sha(`refs/heads/${BRANCH}`, originDir)).toBe(remoteBefore);
  });

  it("a commit on origin the branch never had is moved, with the certain wording", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    await push({ worktreeDir, branch: BRANCH });
    const other = path.join(tmpDir, "other");
    await git(["clone", "-b", BRANCH, originDir, other], tmpDir);
    await git(["config", "user.email", "o@example.com"], other);
    await git(["config", "user.name", "Other"], other);
    await fs.writeFile(path.join(other, "theirs.txt"), "x\n", "utf8");
    await git(["add", "-A"], other);
    await git(["commit", "-m", "someone else"], other);
    await git(["push", "origin", BRANCH], other);

    await commitFile(worktreeDir, "b.txt", "2\n", "feat: two");
    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);
    expect(err.kind).toBe("moved");
    expect(err.message).toMatch(/origin has commits the run does not have/i);
    expect(err.message).toMatch(/nothing was pushed/i);
    expect(err.message).toMatch(/origin is unchanged/i);
    expect(err.message).not.toMatch(/rewritten/i);
  });
});

describe("a network failure leaves the outcome open", () => {
  it("says origin could not be reached and that it is unknown whether the push arrived", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    const localSha = await sha("HEAD", worktreeDir);
    await git(["remote", "set-url", "origin", path.join(tmpDir, "does-not-exist.git")], repoRoot);

    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);
    expect(err).toBeInstanceOf(gitOps.PushRefusedError);
    expect(err.kind).toBe("network");
    expect(err.message).toMatch(/origin could not be reached/i);
    expect(err.message).toMatch(/unknown whether the push (arrived|reached)/i);
    expect(err.message).not.toMatch(/nothing was pushed/i);
    expect(err.message).not.toMatch(/origin is unchanged/i);
    expect(err.message).not.toMatch(/rewritten/i);
    await expectUntouched(localSha);
  });

  it("a rejected push whose follow-up fetch cannot reach origin keeps the rejection and claims no remote head", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    await push({ worktreeDir, branch: BRANCH });
    await commitFile(worktreeDir, "b.txt", "2\n", "feat: two");
    const localSha = await sha("HEAD", worktreeDir);
    await installRefusingHook();

    // git shim: `fetch` fails as an unreachable origin would; everything else is real git.
    const binDir = path.join(tmpDir, "shim");
    await fs.mkdir(binDir);
    const realGit = (await execFileAsync("which", ["git"])).stdout.trim();
    await fs.writeFile(
      path.join(binDir, "git"),
      `#!/bin/sh\nif [ "$1" = fetch ]; then echo "fatal: unable to access 'origin': Could not resolve host" >&2; exit 128; fi\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 }
    );
    process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;

    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);
    expect(err.message).toContain(REASON);
    expect(err.message).toMatch(
      /^Git refused the push\. The follow-up fetch could not reach origin, so the current remote branch state is unknown\./
    );
    expect(err.message).not.toMatch(/unknown whether the push (arrived|reached)/i);
    expect(err.message).not.toMatch(/nothing was pushed|origin is unchanged/i);
    expect(err.message).not.toMatch(/origin\/\S+ is at/i);
    expect(err.message).not.toMatch(/rewritten/i);
    expect(err.message).not.toMatch(/origin has commits the run does not have/i);
    await expectUntouched(localSha);
  });

  // git shim whose `push` fails with `pushStderr` and whose `fetch` cannot reach origin.
  async function shimPushAndFetch(pushStderr) {
    const binDir = path.join(tmpDir, "shim2");
    await fs.mkdir(binDir);
    const realGit = (await execFileAsync("which", ["git"])).stdout.trim();
    const errFile = path.join(binDir, "push-stderr.txt");
    await fs.writeFile(errFile, pushStderr, "utf8");
    await fs.writeFile(
      path.join(binDir, "git"),
      `#!/bin/sh\nif [ "$1" = push ]; then cat "${errFile}" >&2; exit 1; fi\nif [ "$1" = fetch ]; then echo "fatal: unable to access 'origin': Could not resolve host" >&2; exit 128; fi\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 }
    );
    process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
  }

  it("only the general 'failed to push some refs' line and an unreachable origin: it is unknown whether the push arrived", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    const localSha = await sha("HEAD", worktreeDir);
    await shimPushAndFetch("error: failed to push some refs to 'origin'\n");

    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);
    expect(err.message).toMatch(/unknown whether the push (arrived|reached)/i);
    expect(err.message).not.toMatch(/Git refused the push/);
    expect(err.message).not.toMatch(/origin\/\S+ is at/i);
    await expectUntouched(localSha);
  });

  it("'[rejected]' only in a server hook message (remote: line) is not a clear rejection", async () => {
    await commitFile(worktreeDir, "a.txt", "1\n", "feat: one");
    const localSha = await sha("HEAD", worktreeDir);
    await shimPushAndFetch(
      "remote: hook says [rejected] by policy\nerror: failed to push some refs to 'origin'\n"
    );

    const err = await push({ worktreeDir, branch: BRANCH }).catch((e) => e);
    expect(err.message).toMatch(/unknown whether the push (arrived|reached)/i);
    expect(err.message).not.toMatch(/Git refused the push/);
    await expectUntouched(localSha);
  });
});
