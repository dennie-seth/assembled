import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rmTemp } from "./helpers/rmTemp.js";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts/checkApprovalProvenanceDrift.js"
);
const BRANCH = "board/approval-data";

/**
 * End-to-end coverage for `checkApprovalProvenanceDrift.js` (T-0286 run-2 review, rewritten by
 * T-0521): drives the real script as a subprocess against a real fixture git repo, the same way CI
 * invokes it, with `BOARD_TASKS_DIR`/`BOARD_GIT_CWD` pointed at the fixture. The approval record comes
 * from the data branch `board/approval-data`: the fixture repo is its own `origin` and holds that
 * branch, written with git plumbing. No network.
 */
async function git(args, cwd, input) {
  const p = execFileAsync("git", args, { cwd });
  if (input !== undefined) p.child.stdin.end(input);
  return (await p).stdout.trim();
}

function task({ id, requiresApproval = false, approvedBy = null, approvedAt = null }) {
  return (
    `---\n` +
    `id: ${id}\n` +
    `title: Fixture card ${id}\n` +
    `status: ${approvedBy ? "done" : "review"}\n` +
    `priority: P2\n` +
    `phase: 6\n` +
    `agent: infra\n` +
    `depends_on: []\n` +
    `created: 2026-08-01\n` +
    `requires_approval: ${requiresApproval}\n` +
    `approved_by: ${approvedBy ? JSON.stringify(approvedBy) : "null"}\n` +
    `approved_at: ${approvedAt ? JSON.stringify(approvedAt) : "null"}\n` +
    `---\n\nFixture body.\n`
  );
}

const card = (id, extra = {}) => ({ id, requires_approval: false, approved_by: null, approved_at: null, ...extra });
const snapshotOf = (cards, generatedAt = new Date().toISOString()) => ({
  version: 1,
  generated_at: generatedAt,
  card_count: cards.length,
  removed_ids: [],
  cards
});

/** Adds one commit to the data branch of the fixture repo; returns its sha. */
async function publishSnapshot(cwd, snapshot) {
  const blob = await git(["hash-object", "-w", "--stdin"], cwd, JSON.stringify(snapshot));
  const tree = await git(["mktree"], cwd, `100644 blob ${blob}\tapproval-ledger.json\n`);
  let parent = [];
  try {
    parent = ["-p", await git(["rev-parse", "--verify", "-q", `refs/heads/${BRANCH}`], cwd)];
  } catch {
    // first publication
  }
  const commit = await git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit-tree", tree, ...parent, "-m", "publish"], cwd);
  await git(["update-ref", `refs/heads/${BRANCH}`, commit], cwd);
  return commit;
}

async function dropSnapshotBranch(cwd) {
  await git(["update-ref", "-d", `refs/heads/${BRANCH}`], cwd);
}

async function newFixtureRepo(prefix) {
  const repoDir = await mkdtemp(path.join(tmpdir(), prefix));
  await mkdir(path.join(repoDir, "tasks"), { recursive: true });
  await git(["init", "-q"], repoDir);
  await git(["config", "user.email", "test@example.com"], repoDir);
  await git(["config", "user.name", "Test"], repoDir);
  // The repository is its own origin, so the script's fetch of the data branch needs no network.
  await git(["remote", "add", "origin", repoDir], repoDir);
  return repoDir;
}

async function runScript({ cwd, provenancePath, baseRef, env = {} }) {
  try {
    const { stdout, stderr } = await execFileAsync("node", [SCRIPT_PATH, provenancePath, baseRef], {
      cwd,
      env: {
        ...process.env,
        BOARD_TASK_STORE: "fs",
        BOARD_TASKS_DIR: path.join(cwd, "tasks"),
        BOARD_GIT_CWD: cwd,
        ...env
      }
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

describe("checkApprovalProvenanceDrift.js (end-to-end)", () => {
  let repoDir;
  let tasksDir;
  let provenancePath;
  let baseRef;

  beforeAll(async () => {
    repoDir = await newFixtureRepo("board-drift-e2e-");
    tasksDir = path.join(repoDir, "tasks");
    provenancePath = path.join(repoDir, "ASSET_PROVENANCE.md");

    // Base: one gated card, approved on the board, provenance row already correct; one
    // pre-existing row referencing a card this fixture's tasks/ dir has never heard of --
    // proves history is never re-flagged just because a later PR is unrelated.
    await writeFile(path.join(tasksDir, "T-0001.md"), task({ id: "T-0001" }));
    await writeFile(provenancePath, "| a.png (T-0001) | MIT | ... |\n" + "| old.png (T-8888 -- not yet approved) | MIT | ... |\n");
    await git(["add", "-A"], repoDir);
    await git(["commit", "-q", "-m", "base"], repoDir);
    baseRef = await git(["rev-parse", "HEAD"], repoDir);
    await publishSnapshot(repoDir, snapshotOf([card("T-0001")]));
  });

  afterAll(async () => {
    await rmTemp(repoDir);
  });

  it("passes clean when nothing has drifted", async () => {
    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("passed");
  });

  it("reproduces the T-0243 scenario end-to-end: approved on the board, provenance row newly added but stale", async () => {
    await writeFile(path.join(tasksDir, "T-0257.md"), task({ id: "T-0257", requiresApproval: true, approvedBy: "Anonymous", approvedAt: "2026-08-30T22:06:35.073Z" }));
    await writeFile(
      provenancePath,
      "| a.png (T-0001) | MIT | ... |\n" +
        "| old.png (T-8888 -- not yet approved) | MIT | ... |\n" +
        "| signal_tower.png (T-0257 -- not yet approved) | MIT | ... |\n"
    );
    await git(["add", "-A"], repoDir);
    await git(["commit", "-q", "-m", "add stale T-0257 row"], repoDir);

    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain("T-0257");
    expect(result.stdout + result.stderr).toContain("stale-unapproved-claim");

    // Clean up so later tests in this suite diff from a clean HEAD again.
    await git(["revert", "--no-edit", "HEAD"], repoDir);
  });

  it("is loud, not a silent pass, when a newly-added row claims approval for a card the data source cannot resolve", async () => {
    await writeFile(
      provenancePath,
      "| a.png (T-0001) | MIT | ... |\n" +
        "| old.png (T-8888 -- not yet approved) | MIT | ... |\n" +
        "| brand_new.png (T-9999 -- not yet approved) | MIT | ... |\n"
    );
    await git(["add", "-A"], repoDir);
    await git(["commit", "-q", "-m", "add unresolvable T-9999 row"], repoDir);

    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain("T-9999");
    expect(result.stdout + result.stderr).toContain("unverifiable-approval-claim");
    // The pre-existing T-8888 row is untouched by this diff and must stay silent.
    expect(result.stdout + result.stderr).not.toContain("T-8888");

    await git(["revert", "--no-edit", "HEAD"], repoDir);
  });

  it("T-0521: an old snapshot fails the gate even though the live store resolved every id and nothing needed it", async () => {
    const old = await publishSnapshot(repoDir, snapshotOf([card("T-0001")], "2020-01-01T00:00:00.000Z"));

    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain(old);
    expect(result.stdout + result.stderr).toMatch(/stale/i);
    await publishSnapshot(repoDir, snapshotOf([card("T-0001")]));
  });
});

/**
 * T-0292: the suite above proves the script still fails closed when a card is unresolvable, but it
 * never exercises the snapshot fallback that `checkApprovalProvenanceDrift.js` actually wires in for CI,
 * where every db-mode card (T-0223+) is invisible to the live store. The snapshot is read from the data
 * branch (T-0521), never from a file.
 */
describe("checkApprovalProvenanceDrift.js (end-to-end): the snapshot fallback", () => {
  let repoDir;
  let provenancePath;
  let baseRef;

  beforeAll(async () => {
    repoDir = await newFixtureRepo("board-drift-ledger-e2e-");
    provenancePath = path.join(repoDir, "ASSET_PROVENANCE.md");

    // No tasks/*.md at all -- reproduces CI's fs-mode reality where every db-mode card (T-0223+)
    // is invisible to the live store, so every id in this suite can only resolve via the snapshot.
    await writeFile(provenancePath, "| base.png (no id here) | MIT | ... |\n");
    await git(["add", "-A"], repoDir);
    await git(["commit", "-q", "-m", "base"], repoDir);
    baseRef = await git(["rev-parse", "HEAD"], repoDir);
  });

  afterAll(async () => {
    await rmTemp(repoDir);
  });

  async function addProvenanceLine(line) {
    const current = await git(["show", `HEAD:${path.basename(provenancePath)}`], repoDir);
    await writeFile(provenancePath, `${current}\n${line}\n`);
    await git(["add", "-A"], repoDir);
    await git(["commit", "-q", "-m", `add row: ${line}`], repoDir);
  }

  async function resetToBase() {
    await git(["reset", "-q", "--hard", baseRef], repoDir);
    await dropSnapshotBranch(repoDir);
  }

  it("resolves a db-mode-only id via the snapshot and passes -- the #315 fix, end-to-end", async () => {
    await publishSnapshot(repoDir, snapshotOf([card("T-9001", { requires_approval: true, approved_by: "Anonymous", approved_at: "2026-09-01T00:00:00.000Z" })]));
    await addProvenanceLine("| new_asset.png (T-9001 -- APPROVED) | MIT | ... |");

    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("passed");
    expect(result.stdout).toContain("snapshot supplied");
    await resetToBase();
  });

  it("still reports unverifiable-approval-claim when the snapshot does not resolve the id either", async () => {
    await publishSnapshot(repoDir, snapshotOf([card("T-0001")]));
    await addProvenanceLine("| unknown.png (T-9002 -- APPROVED) | MIT | ... |");

    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain("T-9002");
    expect(result.stdout + result.stderr).toContain("unverifiable-approval-claim");
    await resetToBase();
  });

  it("still catches real drift resolved through the snapshot, and logs the snapshot's commit, date and age", async () => {
    const generatedAt = new Date().toISOString();
    const sha = await publishSnapshot(repoDir, snapshotOf([card("T-9003", { requires_approval: true })], generatedAt));
    await addProvenanceLine("| unapproved_but_claimed.png (T-9003 -- APPROVED) | MIT | ... |");

    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(1);
    const output = result.stdout + result.stderr;
    expect(output).toContain("T-9003");
    expect(output).toContain("unsubstantiated-approved-claim");
    expect(output).toContain(sha);
    expect(output).toContain(generatedAt);
    expect(output).toMatch(/age: \d+(\.\d+)?h/);
    await resetToBase();
  });

  it("reports a missing data branch distinctly, and still fails closed rather than passing", async () => {
    await addProvenanceLine("| unknown.png (T-9004 -- APPROVED) | MIT | ... |");

    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toContain("missing");
    expect(result.stdout + result.stderr).toContain(BRANCH);
    await resetToBase();
  });

  it("FAILS on a stale snapshot -- the exact T-0273 shape that cost five T-0274 runs", async () => {
    const sha = await publishSnapshot(repoDir, snapshotOf([card("T-9005", { requires_approval: true, approved_by: "Anonymous", approved_at: "2020-01-01T00:00:00.000Z" })], "2020-01-01T00:00:00.000Z"));
    await addProvenanceLine("| stale_but_resolvable.png (T-9005 -- APPROVED) | MIT | ... |");

    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(1);
    const output = result.stdout + result.stderr;
    expect(output).toContain(sha);
    expect(output).toContain("2020-01-01T00:00:00.000Z");
    expect(output).toMatch(/stale/i);
    await resetToBase();
  });

  it("FAILS on a snapshot dated in the future -- a wrong date is not extra freshness", async () => {
    await publishSnapshot(repoDir, snapshotOf([card("T-9006", { requires_approval: true, approved_by: "Anonymous", approved_at: "2026-09-01T00:00:00.000Z" })], "2099-01-01T00:00:00.000Z"));
    await addProvenanceLine("| future_dated.png (T-9006 -- APPROVED) | MIT | ... |");

    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toMatch(/future/);
    await resetToBase();
  });

  it("FAILS on an old snapshot even when nothing was supplied from it -- staleness alone is an error now", async () => {
    await publishSnapshot(repoDir, snapshotOf([card("T-0001")], "2020-01-01T00:00:00.000Z"));
    await addProvenanceLine("| unrelated.png (no id here, nothing to resolve) | MIT | ... |");

    const result = await runScript({ cwd: repoDir, provenancePath, baseRef });

    expect(result.code).toBe(1);
    expect(result.stdout + result.stderr).toMatch(/stale/i);
    await resetToBase();
  });
});
