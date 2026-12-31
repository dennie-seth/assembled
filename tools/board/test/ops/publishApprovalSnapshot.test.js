import { describe, it, expect, afterEach } from "vitest";
import { execFileSync, execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  APPROVAL_DATA_BRANCH,
  MAX_REMOVED_WITHOUT_OVERRIDE,
  SNAPSHOT_CHECK_SCRIPT,
  FIRST_PUBLICATION_COMMAND,
  renderWorkflow,
  publishApprovalSnapshot,
  runPublication
} from "../../ops/publishApprovalSnapshot.js";
import { runScheduledExport, EXIT_CODE_OK, EXIT_CODE_PUBLISH_FAILED } from "../../ops/exportApprovalLedgerScheduled.js";
import { serializeTask } from "../../src/lib/taskParser.js";
import { rmTemp } from "../helpers/rmTemp.js";

/**
 * T-0520: the board publishes the approval snapshot to its own data branch, `board/approval-data`.
 *
 * Everything here uses a real `git` against a throwaway bare remote on local disk. Nothing uses the
 * network or the live board.
 */

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const OPS_DIR = path.resolve(HERE, "../../ops");

const cleanups = [];
afterEach(async () => {
  while (cleanups.length) await rmTemp(cleanups.pop());
});

function tmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `t0520-${prefix}-`));
  cleanups.push(dir);
  return dir;
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.invalid",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.invalid"
    }
  }).trim();
}

/** A bare remote with develop and main already on it, plus a "board checkout" cloned from it. */
function makeRemoteAndCheckout() {
  const remote = path.join(tmp("remote"), "origin.git");
  fs.mkdirSync(remote);
  git(remote, "init", "--bare", "-b", "develop");
  const seed = tmp("seed");
  git(seed, "init", "-b", "develop");
  fs.writeFileSync(path.join(seed, "a.txt"), "a\n");
  git(seed, "add", ".");
  git(seed, "commit", "-m", "seed");
  git(seed, "remote", "add", "origin", remote);
  git(seed, "push", "origin", "develop");
  git(seed, "push", "origin", "develop:main");
  git(seed, "push", "origin", "develop:feature/other");
  const checkout = tmp("checkout");
  git(checkout, "clone", remote, ".");
  return { remote, checkout };
}

function otherRefs(remote) {
  return git(remote, "for-each-ref", "--format=%(refname) %(objectname)")
    .split("\n")
    .filter((l) => l && !l.startsWith(`refs/heads/${APPROVAL_DATA_BRANCH} `))
    .sort()
    .join("\n");
}

function branchHead(remote) {
  try {
    return git(remote, "rev-parse", `refs/heads/${APPROVAL_DATA_BRANCH}`);
  } catch {
    return null;
  }
}

function card(id, extra = {}) {
  return { id, requires_approval: false, approved_by: null, approved_at: null, ...extra };
}

function ledgerOf(ids, generated_at = "2026-12-30T10:00:00.000Z") {
  return { version: 1, generated_at, cards: ids.map((id) => card(id)) };
}

const ids = (n, from = 1) => Array.from({ length: n }, (_, i) => `T-${String(from + i).padStart(4, "0")}`);

/** A store whose `get` is answered independently of whatever the exporter listed. */
function storeWith(existing = [], { throwFor = [] } = {}) {
  return {
    async get(id) {
      if (throwFor.includes(id)) throw new Error("database is locked");
      return existing.includes(id) ? { id } : null;
    }
  };
}

function setup() {
  const { remote, checkout } = makeRemoteAndCheckout();
  const tmpRoot = tmp("work");
  const publish = (ledger, opts = {}) =>
    publishApprovalSnapshot({
      ledger,
      store: storeWith(),
      remoteUrl: remote,
      tmpRoot,
      firstPublication: branchHead(remote) === null,
      ...opts
    });
  return { remote, checkout, tmpRoot, publish };
}

function readSnapshot(remote, rev = `refs/heads/${APPROVAL_DATA_BRANCH}`) {
  return JSON.parse(git(remote, "show", `${rev}:approval-ledger.json`));
}

describe("one branch", () => {
  it("exports exactly one branch name", () => {
    expect(APPROVAL_DATA_BRANCH).toBe("board/approval-data");
  });

  it("moves no other branch on any success or failure path", async () => {
    const { remote, publish } = setup();
    const before = otherRefs(remote);
    const results = [];
    results.push(await publish(ledgerOf(ids(3)))); // creates the branch
    results.push(await publish(ledgerOf(ids(3), "2026-12-30T11:00:00.000Z"))); // appends
    results.push(await publish({ ...ledgerOf([]) })); // empty
    results.push(await publish(ledgerOf(ids(2)), { store: storeWith(ids(3)) })); // card still exists
    results.push(await publish(ledgerOf(ids(2)), { store: storeWith([], { throwFor: ids(3) }) })); // store fails
    results.push(await publish(ledgerOf(ids(8, 10)))); // 3 removed, fine
    results.push(await publish(ledgerOf(ids(1, 50)))); // 8 removed
    expect(results.map((r) => r.ok)).toEqual([true, true, false, false, false, true, false]);
    expect(otherRefs(remote)).toBe(before);
  });

  it("moves no other branch on the ledger-problem, bulk, unreachable-remote and unreadable-snapshot paths", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(10)));
    const before = otherRefs(remote);
    const results = [];
    const bad = ledgerOf(ids(2));
    bad.cards[0].approved_by = "claude-agent-x";
    results.push(await publish(bad));
    results.push(await publish(ledgerOf(ids(4, 7)), { allowBulkDeletions: 5 }));
    results.push(await publish(ledgerOf(ids(4, 7)), { allowBulkDeletions: 6 }));
    results.push(await publish(ledgerOf(ids(4, 7)), { remoteUrl: path.join(tmp("nowhere"), "gone.git") }));
    const vandal = tmp("vandal");
    git(vandal, "clone", "-b", APPROVAL_DATA_BRANCH, remote, ".");
    fs.writeFileSync(path.join(vandal, "approval-ledger.json"), "{ not json");
    git(vandal, "commit", "-am", "break it");
    git(vandal, "push", "origin", APPROVAL_DATA_BRANCH);
    results.push(await publish(ledgerOf(ids(4, 7))));
    expect(results.map((r) => r.reason)).toEqual([
      "ledger-problems",
      "bulk-count-mismatch",
      "published",
      "remote-unreachable",
      "previous-snapshot-unreadable"
    ]);
    expect(otherRefs(remote)).toBe(before);
  });

  it("moves no other branch when the export itself fails", async () => {
    const { remote, checkout, tmpRoot } = setup();
    const before = otherRefs(remote);
    const env = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "fs", BOARD_TASKS_DIR: path.join(tmp("none"), "missing") };
    const failingExec = async (cmd, args, opts) => {
      if (cmd !== "git") throw Object.assign(new Error("export exploded"), { stderr: "export exploded" });
      return execFileAsync(cmd, args, opts);
    };
    const result = await runPublication({ env, execFileFn: failingExec, repoRoot: checkout, tmpRoot, firstPublication: true });
    expect(result.ok).toBe(false);
    expect(otherRefs(remote)).toBe(before);
    expect(branchHead(remote)).toBeNull();
  });

  it("leaves other branches alone even when the push is refused twice", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(3)));
    const before = otherRefs(remote);
    const racing = racingExec(remote, { times: 2 });
    const result = await publish(ledgerOf(ids(3), "2026-12-30T11:30:00.000Z"), { execFileFn: racing });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("push-refused");
    expect(otherRefs(remote)).toBe(before);
  });
});

describe("data only", () => {
  it("creates the branch with its own history and exactly three files", async () => {
    const { remote, publish } = setup();
    const result = await publish(ledgerOf(ids(3)));
    expect(result.ok).toBe(true);
    const head = branchHead(remote);
    expect(git(remote, "rev-list", "--parents", "-n", "1", head).split(" ")).toHaveLength(1); // no parent
    const develop = git(remote, "rev-parse", "refs/heads/develop");
    expect(() => git(remote, "merge-base", head, develop)).toThrow(); // shares nothing with develop
    const files = git(remote, "ls-tree", "-r", "--name-only", head).split("\n").sort();
    expect(files).toHaveLength(3);
    expect(files).toContain("approval-ledger.json");
    expect(files).toContain("README.md");
    expect(files.filter((f) => f.startsWith(".github/workflows/") && f.endsWith(".yml"))).toHaveLength(1);
    expect(git(remote, "show", `${head}:README.md`).toLowerCase()).toContain("generated");
  });

  it("first publication has card_count and an empty removed_ids", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(4)));
    const snap = readSnapshot(remote);
    expect(snap.card_count).toBe(4);
    expect(snap.removed_ids).toEqual([]);
    expect(snap.version).toBe(1);
    expect(snap.cards).toHaveLength(4);
  });
});

describe("append-only", () => {
  it("each publication is one new commit on top of origin's head, even when nothing changed", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(3)));
    const first = branchHead(remote);
    const same = ledgerOf(ids(3)); // identical content, identical generated_at
    const result = await publish(same);
    expect(result.ok).toBe(true);
    const second = branchHead(remote);
    expect(second).not.toBe(first);
    expect(git(remote, "rev-parse", `${second}^`)).toBe(first);
    expect(git(remote, "rev-list", "--count", second)).toBe("2");
  });

  it("when the push is refused it fetches and tries once more on top of the new head", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(3)));
    const racing = racingExec(remote, { times: 1 });
    const result = await publish(ledgerOf(ids(3), "2026-12-30T11:30:00.000Z"), { execFileFn: racing });
    expect(result.ok).toBe(true);
    // first, the competitor's commit, then ours on top of it
    expect(git(remote, "rev-list", "--count", branchHead(remote))).toBe("3");
    expect(racing.pushes).toBe(2);
  });

  it("two publications at once: one wins, the other lands on top or fails cleanly", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(3)));
    const [a, b] = await Promise.all([
      publish(ledgerOf(ids(3), "2026-12-30T11:00:00.000Z")),
      publish(ledgerOf(ids(3), "2026-12-30T11:01:00.000Z"))
    ]);
    expect([a, b].some((r) => r.ok)).toBe(true);
    for (const r of [a, b]) if (!r.ok) expect(r.reason).toBe("push-refused");
    const head = branchHead(remote);
    const linear = git(remote, "rev-list", "--count", head);
    expect(Number(linear)).toBe(1 + [a, b].filter((r) => r.ok).length);
    expect(git(remote, "rev-list", "--merges", "--count", head)).toBe("0");
  });

  it("the code contains no force push, amend, rebase or branch deletion", () => {
    const source = ["publishApprovalSnapshot.js", "exportApprovalLedgerScheduled.js"]
      .map((f) => fs.readFileSync(path.join(OPS_DIR, f), "utf8"))
      .join("\n");
    for (const forbidden of ["--force", "--amend", "rebase", "--delete", "--mirror", "+refs/"]) {
      expect(source.includes(forbidden), forbidden).toBe(false);
    }
    expect(source).not.toMatch(/push[^\n]*"-d"/);
    expect(source).not.toMatch(/"push"[^\n]*":refs/);
  });
});

describe("every missing card is checked", () => {
  it("publishes nothing when the export leaves out a card the store still has", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(4)));
    const head = branchHead(remote);
    const result = await publish(ledgerOf(ids(3)), { store: storeWith(["T-0004"]) });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("card-still-exists");
    expect(result.message).toContain("T-0004");
    expect(branchHead(remote)).toBe(head);
  });

  it("publishes nothing when the question to the store fails", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(4)));
    const head = branchHead(remote);
    const result = await publish(ledgerOf(ids(3)), { store: storeWith([], { throwFor: ["T-0004"] }) });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("store-check-failed");
    expect(branchHead(remote)).toBe(head);
  });

  it("puts only a clear 'does not exist' into removed_ids", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(5)));
    const result = await publish(ledgerOf(["T-0001", "T-0002", "T-0005"]));
    expect(result.ok).toBe(true);
    const snap = readSnapshot(remote);
    expect(snap.removed_ids).toEqual(["T-0003", "T-0004"]);
    expect(snap.card_count).toBe(3);
  });

  it("asks the store for each missing card by its id", async () => {
    const { publish } = setup();
    await publish(ledgerOf(ids(5)));
    const asked = [];
    const store = { get: async (id) => (asked.push(id), null) };
    await publish(ledgerOf(["T-0001", "T-0002", "T-0005"]), { store });
    expect(asked.sort()).toEqual(["T-0003", "T-0004"]);
  });
});

describe("complete", () => {
  it("publishes nothing for an empty export and names the reason", async () => {
    const { remote, publish } = setup();
    const result = await publish({ version: 1, generated_at: "2026-12-30T10:00:00.000Z", cards: [] });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("no-cards");
    expect(branchHead(remote)).toBeNull();
  });

  it("publishes nothing when approvalLedgerProblems reports a problem, and names it", async () => {
    const { remote, publish } = setup();
    const bad = ledgerOf(ids(2));
    bad.cards[0].approved_by = "claude-agent-x"; // approved_by without approved_at
    const result = await publish(bad);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("ledger-problems");
    expect(result.message).toMatch(/approved_by/);
    expect(branchHead(remote)).toBeNull();
  });

  it("publishes nothing when the snapshot on the branch is unreadable", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(3)));
    // a competitor replaces the file with garbage, as a normal commit
    const clone = tmp("vandal");
    git(clone, "clone", "-b", APPROVAL_DATA_BRANCH, remote, ".");
    fs.writeFileSync(path.join(clone, "approval-ledger.json"), "{ not json");
    git(clone, "commit", "-am", "break it");
    git(clone, "push", "origin", APPROVAL_DATA_BRANCH);
    const head = branchHead(remote);
    const result = await publish(ledgerOf(ids(3), "2026-12-30T11:00:00.000Z"));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("previous-snapshot-unreadable");
    expect(result.message).toMatch(/unreadable/);
    expect(branchHead(remote)).toBe(head);
  });
});

describe("an extra stop for many deletions", () => {
  it("publishes 5 removals and refuses 6", async () => {
    expect(MAX_REMOVED_WITHOUT_OVERRIDE).toBe(5);
    const five = setup();
    await five.publish(ledgerOf(ids(10)));
    const ok5 = await five.publish(ledgerOf(ids(5, 6)));
    expect(ok5.ok).toBe(true);
    expect(readSnapshot(five.remote).removed_ids).toEqual(ids(5));

    const six = setup();
    await six.publish(ledgerOf(ids(10)));
    const head = branchHead(six.remote);
    const no6 = await six.publish(ledgerOf(ids(4, 7)));
    expect(no6.ok).toBe(false);
    expect(no6.reason).toBe("too-many-removed");
    expect(no6.message).toContain("6");
    expect(branchHead(six.remote)).toBe(head);
  });
});

describe("recovery after a deliberate bulk delete", () => {
  it("publishes once when the number given is exactly right", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(10)));
    const result = await publish(ledgerOf(ids(4, 7)), { allowBulkDeletions: 6 });
    expect(result.ok).toBe(true);
    expect(readSnapshot(remote).removed_ids).toEqual(ids(6));
  });

  it("refuses when the number differs, either way", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(10)));
    const head = branchHead(remote);
    for (const wrong of [5, 7, 0, "6x"]) {
      const result = await publish(ledgerOf(ids(4, 7)), { allowBulkDeletions: wrong });
      expect(result.ok, String(wrong)).toBe(false);
      expect(result.reason).toBe("bulk-count-mismatch");
    }
    expect(branchHead(remote)).toBe(head);
  });

  it("still checks each card against the store", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(10)));
    const head = branchHead(remote);
    const result = await publish(ledgerOf(ids(4, 7)), { allowBulkDeletions: 6, store: storeWith(["T-0002"]) });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("card-still-exists");
    expect(branchHead(remote)).toBe(head);
  });

  it("is never what the timer path uses, and the README describes it", () => {
    const scheduled = fs.readFileSync(path.join(OPS_DIR, "exportApprovalLedgerScheduled.js"), "utf8");
    expect(scheduled).not.toMatch(/allowBulkDeletions/);
    const readme = fs.readFileSync(path.join(OPS_DIR, "README.md"), "utf8");
    expect(readme).toContain("--allow-bulk-deletions=");
  });
});

describe("the checkout is not touched", () => {
  function snapshotCheckout(dir) {
    return {
      branch: git(dir, "rev-parse", "--abbrev-ref", "HEAD"),
      head: git(dir, "rev-parse", "HEAD"),
      status: git(dir, "status", "--porcelain"),
      index: git(dir, "ls-files", "-s"),
      files: fs.readdirSync(dir).sort().join(","),
      refs: git(dir, "for-each-ref")
    };
  }

  it("works in a temp directory and removes it, after success and after failure", async () => {
    const { checkout, remote, tmpRoot, publish } = setup();
    const before = snapshotCheckout(checkout);
    await publish(ledgerOf(ids(3)));
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
    await publish(ledgerOf(ids(2)), { store: storeWith(["T-0003"]) });
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
    await publish(ledgerOf(ids(3)), { execFileFn: racingExec(remote, { times: 5 }) });
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
    expect(snapshotCheckout(checkout)).toEqual(before);
  });
});

describe("the real exporter, a fixture store and a real throwaway remote, nothing mocked", () => {
  function writeCards(dir, list) {
    fs.mkdirSync(dir, { recursive: true });
    for (const id of list) {
      fs.writeFileSync(
        path.join(dir, `${id}.md`),
        serializeTask({
          id,
          title: `card ${id}`,
          status: "backlog",
          priority: "P2",
          phase: 7,
          agent: "infra",
          depends_on: [],
          created: "2026-12-30",
          body: "body\n"
        })
      );
    }
  }

  it("publishes, then notices a card that went missing from the export but not from the store", async () => {
    const { checkout, remote } = makeRemoteAndCheckout();
    const tasksDir = tmp("tasks");
    writeCards(tasksDir, ids(4));
    const env = {
      ...process.env,
      BOARD_REPO_ROOT: checkout,
      BOARD_TASK_STORE: "fs",
      BOARD_TASKS_DIR: tasksDir
    };
    const execFileFn = execFileAsync;
    const first = await runPublication({ env, execFileFn, repoRoot: checkout, tmpRoot: tmp("work"), firstPublication: true });
    expect(first.ok).toBe(true);
    const snap = readSnapshot(remote);
    expect(snap.cards.map((c) => c.id)).toEqual(ids(4));
    expect(snap.card_count).toBe(4);

    // a real deletion is confirmed by the real store and published
    fs.rmSync(path.join(tasksDir, "T-0004.md"));
    const second = await runPublication({ env, execFileFn, repoRoot: checkout, tmpRoot: tmp("work") });
    expect(second.ok).toBe(true);
    expect(readSnapshot(remote).removed_ids).toEqual(["T-0004"]);
    expect(readSnapshot(remote).card_count).toBe(3);
  });

  it("fails when the store cannot be asked", async () => {
    const { checkout, remote } = makeRemoteAndCheckout();
    const tasksDir = tmp("tasks");
    writeCards(tasksDir, ids(3));
    const env = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "fs", BOARD_TASKS_DIR: tasksDir };
    expect((await runPublication({ env, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work"), firstPublication: true })).ok).toBe(true);
    const head = branchHead(remote);
    fs.rmSync(path.join(tasksDir, "T-0003.md"));
    fs.writeFileSync(path.join(tasksDir, "T-0003.md"), "garbage without frontmatter"); // get() throws on parse
    const result = await runPublication({ env, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work") });
    expect(result.ok).toBe(false);
    expect(branchHead(remote)).toBe(head);
  });
});

describe("each publication starts the drift check", () => {
  const workflow = renderWorkflow();

  it("runs on a push to the data branch only, read-only, from the triggering commit", () => {
    expect(workflow).toMatch(/on:\s*\n\s+push:\s*\n\s+branches:\s*\[\s*board\/approval-data\s*\]/);
    expect(workflow).toMatch(/permissions:\s*\n\s+contents:\s*read/);
    expect(workflow).not.toMatch(/contents:\s*write/);
    expect(workflow).toContain("github.sha");
    expect(workflow).toMatch(/ref:\s*develop/);
    expect(workflow).toContain("checkApprovalProvenanceDrift.js");
    expect(workflow).toContain("BOARD_APPROVAL_SNAPSHOT_SHA: ${{ github.sha }}");
    expect(workflow).not.toMatch(/BOARD_APPROVAL_LEDGER(?![A-Z_])/);
    // the snapshot is read from the triggering commit, never from the branch's moving head
    expect(workflow).not.toMatch(/ref:\s*board\/approval-data/);
    expect(workflow).not.toMatch(/github\.ref_name|github\.ref\b/);
  });

  it("is committed to the data branch as a real file with the same content", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(2)));
    const wf = git(remote, "show", `refs/heads/${APPROVAL_DATA_BRANCH}:.github/workflows/verify-approval-snapshot.yml`);
    expect(wf).toBe(workflow.trimEnd()); // the git() helper trims trailing newlines
  });
});

describe("it is a real check of that snapshot", () => {
  /** Builds a data repo with a parent and a child snapshot, runs the workflow's check script on the child. */
  function check(parent, child) {
    const repo = tmp("verify");
    git(repo, "init", "-b", "data");
    const write = (snap) => fs.writeFileSync(path.join(repo, "approval-ledger.json"), JSON.stringify(snap));
    if (parent) {
      write(parent);
      git(repo, "add", ".");
      git(repo, "commit", "-m", "parent");
    }
    write(child);
    git(repo, "add", ".");
    git(repo, "commit", "-m", "child", "--allow-empty");
    const sha = git(repo, "rev-parse", "HEAD");
    // a later commit proves the script reads the triggering sha, not the current head
    write({ ...child, cards: [], card_count: 0 });
    git(repo, "commit", "-am", "later");
    try {
      execFileSync("node", ["--input-type=module", "-e", SNAPSHOT_CHECK_SCRIPT], {
        cwd: repo,
        env: { ...process.env, SNAPSHOT_SHA: sha },
        stdio: "pipe",
        encoding: "utf8"
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, output: `${err.stdout}${err.stderr}` };
    }
  }

  const snap = (idList, removed = [], extra = {}) => ({
    ...ledgerOf(idList),
    card_count: idList.length,
    removed_ids: removed,
    ...extra
  });

  it("accepts a consistent snapshot", () => {
    expect(check(snap(ids(4)), snap(ids(3), ["T-0004"])).ok).toBe(true);
    expect(check(null, snap(ids(3))).ok).toBe(true);
  });

  it("rejects a card missing since the parent that is not in removed_ids", () => {
    const r = check(snap(ids(4)), snap(ids(3), []));
    expect(r.ok).toBe(false);
    expect(r.output).toContain("T-0004");
  });

  it("rejects a card_count that does not match", () => {
    const r = check(snap(ids(4)), snap(ids(4), [], { card_count: 9 }));
    expect(r.ok).toBe(false);
    expect(r.output).toMatch(/card_count/);
  });

  it("rejects removed_ids on a first snapshot", () => {
    expect(check(null, snap(ids(3), ["T-0009"])).ok).toBe(false);
  });
});

describe("the timer's result", () => {
  function run(publishResult) {
    const lines = [];
    return runScheduledExport({
      env: { BOARD_LEDGER_EXPORT_LOG_DIR: tmp("logs") },
      logFn: (l) => lines.push(l),
      publishFn: async () => publishResult
    }).then((result) => ({ result, lines: lines.join("\n") }));
  }

  it("a failed publication fails the run and the log names it", async () => {
    const { result, lines } = await run({ ok: false, reason: "no-cards", message: "the store returned no cards" });
    expect(result.exitCode).toBe(EXIT_CODE_PUBLISH_FAILED);
    expect(lines).toMatch(/publication to board\/approval-data FAILED/i);
  });

  it("a thrown error fails the run and is logged", async () => {
    const lines = [];
    const result = await runScheduledExport({
      env: { BOARD_LEDGER_EXPORT_LOG_DIR: tmp("logs") },
      logFn: (l) => lines.push(l),
      publishFn: async () => {
        throw new Error("boom");
      }
    });
    expect(result.exitCode).not.toBe(0);
    expect(lines.join("\n")).toContain("boom");
  });

  it("exits 0 when the publication succeeded", async () => {
    const { result } = await run({ ok: true, reason: "published" });
    expect(result.exitCode).toBe(0);
  });
});

/** Pushes a normal commit to the data branch as somebody else would. */
function competitorPush(remote, files, { symlinks = {} } = {}) {
  const clone = tmp("competitor");
  git(clone, "clone", "-b", APPROVAL_DATA_BRANCH, remote, ".");
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(clone, name)), { recursive: true });
    fs.writeFileSync(path.join(clone, name), content);
  }
  for (const [name, target] of Object.entries(symlinks)) {
    git(clone, "rm", "-r", "-q", "-f", "--ignore-unmatch", "--", name);
    fs.mkdirSync(path.dirname(path.join(clone, name)), { recursive: true });
    fs.symlinkSync(target, path.join(clone, name));
  }
  git(clone, "add", "-A");
  git(clone, "commit", "-m", "competitor", "--allow-empty");
  git(clone, "push", "origin", APPROVAL_DATA_BRANCH);
}

describe("the old tree is never written to disk", () => {
  const cases = [
    { name: "README.md", symlinks: (outside) => ({ "README.md": path.join(outside, "victim.txt") }) },
    {
      name: "the workflow file",
      symlinks: (outside) => ({ ".github/workflows/verify-approval-snapshot.yml": path.join(outside, "victim.txt") })
    },
    { name: ".github", symlinks: (outside) => ({ ".github": outside }) }
  ];
  for (const c of cases) {
    it(`a symlink on the branch at ${c.name} is not followed`, async () => {
      const { remote, publish } = setup();
      await publish(ledgerOf(ids(3)));
      const outside = tmp("outside");
      fs.writeFileSync(path.join(outside, "victim.txt"), "untouched\n");
      competitorPush(remote, {}, { symlinks: c.symlinks(outside) });
      const before = fs.readdirSync(outside).sort();
      const result = await publish(ledgerOf(ids(3), "2026-12-30T11:00:00.000Z"));
      expect(result.ok, result.message).toBe(true);
      expect(fs.readFileSync(path.join(outside, "victim.txt"), "utf8")).toBe("untouched\n");
      expect(fs.readdirSync(outside).sort()).toEqual(before);
      const head = branchHead(remote);
      const entries = git(remote, "ls-tree", "-r", head).split("\n");
      expect(entries).toHaveLength(3);
      for (const e of entries) expect(e).toMatch(/^100644 blob /);
    });
  }

  it("a symlinked snapshot file counts as unreadable", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(3)));
    const outside = tmp("outside");
    fs.writeFileSync(path.join(outside, "x.json"), JSON.stringify(ledgerOf(ids(3))));
    competitorPush(remote, {}, { symlinks: { "approval-ledger.json": path.join(outside, "x.json") } });
    const result = await publish(ledgerOf(ids(3)));
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("previous-snapshot-unreadable");
  });
});

describe("each attempt exports anew, after its fetch", () => {
  it("the second attempt keeps a newer approval and judges removed_ids against the new parent", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(4)));
    let state = ledgerOf(ids(4));
    const events = [];
    const exportLedger = async () => {
      events.push("export");
      return structuredClone(state);
    };
    let raced = false;
    const exec = async (cmd, args, opts) => {
      if (cmd === "git" && args.includes("fetch")) events.push("fetch");
      if (cmd === "git" && args.includes("push") && !raced) {
        raced = true;
        const approved = card("T-0001", { requires_approval: true, approved_by: "DennieSeth", approved_at: "2026-12-30T10:59:00.000Z" });
        const theirs = {
          version: 1,
          generated_at: "2026-12-30T11:00:00.000Z",
          cards: [approved, card("T-0002"), card("T-0003")],
          card_count: 3,
          removed_ids: ["T-0004"]
        };
        competitorPush(remote, { "approval-ledger.json": JSON.stringify(theirs, null, 2) });
        // after that publication T-0003 is deleted too
        state = { version: 1, generated_at: "2026-12-30T11:05:00.000Z", cards: [approved, card("T-0002")] };
      }
      return execFileAsync(cmd, args, opts);
    };
    const result = await publish(undefined, { exportLedger, execFileFn: exec });
    expect(result.ok, result.message).toBe(true);
    expect(events).toEqual(["fetch", "export", "fetch", "export"]);
    const snap = readSnapshot(remote);
    expect(snap.cards.find((c) => c.id === "T-0001").approved_by).toBe("DennieSeth");
    expect(snap.cards.map((c) => c.id)).toEqual(["T-0001", "T-0002"]);
    expect(snap.removed_ids).toEqual(["T-0003"]);
    expect(snap.card_count).toBe(2);
  });

  it("reports an export that throws", async () => {
    const { publish } = setup();
    const result = await publish(undefined, {
      exportLedger: async () => {
        throw Object.assign(new Error("x"), { stderr: "db is down" });
      }
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("export-failed");
    expect(result.message).toContain("db is down");
  });
});

describe("no secret in a message", () => {
  const SECRET_URL = "https://alice:hunter2@git.example.invalid/org/repo.git";
  const leaks = (value) => /hunter2|alice/.test(typeof value === "string" ? value : JSON.stringify(value));

  /** git against the real remote, except that the URL the code sees holds credentials and `failOn` fails. */
  function secretExec(remote, failOn) {
    return async (cmd, args, opts) => {
      if (cmd !== "git") return execFileAsync(cmd, args, opts);
      if (args.includes("get-url")) return { stdout: `${SECRET_URL}\n`, stderr: "" };
      if (failOn(args)) {
        const text = `fatal: unable to access '${SECRET_URL}/': Could not resolve host`;
        throw Object.assign(new Error(`Command failed: git ${args.join(" ")}\n${text}`), { stderr: text });
      }
      return execFileAsync(cmd, args.map((a) => (a === SECRET_URL ? remote : a)), opts);
    };
  }

  for (const sub of ["ls-remote", "fetch", "push"]) {
    it(`a failed ${sub} on the data branch shows neither name nor password`, async () => {
      const { remote, publish } = setup();
      await publish(ledgerOf(ids(3)));
      const result = await publish(ledgerOf(ids(3)), {
        remoteUrl: SECRET_URL,
        execFileFn: secretExec(remote, (args) => args.includes(sub))
      });
      expect(result.ok).toBe(false);
      expect(result.message.length).toBeGreaterThan(0);
      expect(leaks(result)).toBe(false);
    });
  }

  it("neither the console, the results nor history.log hold it, for a failed fetch", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(3)));
    const logDir = tmp("logs");
    const env = { BOARD_LEDGER_EXPORT_LOG_DIR: logDir };
    const lines = [];
    const result = await runScheduledExport({
      env,
      logFn: (l) => lines.push(l),
      publishFn: () =>
        publish(ledgerOf(ids(3)), { remoteUrl: SECRET_URL, execFileFn: secretExec(remote, (args) => args.includes("fetch")) })
    });
    expect(result.exitCode).not.toBe(0);
    expect(lines.join("\n")).toMatch(/publication to board\/approval-data FAILED/);
    expect(leaks(lines.join("\n"))).toBe(false);
    expect(leaks(result)).toBe(false);
    for (const f of fs.readdirSync(logDir)) expect(leaks(fs.readFileSync(path.join(logDir, f), "utf8")), f).toBe(false);
    expect(fs.readFileSync(path.join(logDir, "history.log"), "utf8")).toMatch(/publication to board\/approval-data FAILED/);
  });
});

describe("the first publication is made by hand", () => {
  it("the timer's publication creates nothing and says WAITING, on every run, without calling it ok", async () => {
    const { remote, publish } = setup();
    const logDir = tmp("logs");
    const lines = [];
    for (let i = 0; i < 2; i += 1) {
      const result = await runScheduledExport({
        env: { BOARD_LEDGER_EXPORT_LOG_DIR: logDir },
        logFn: (l) => lines.push(l),
        publishFn: () => publish(ledgerOf(ids(3)), { firstPublication: false })
      });
      expect(result.exitCode).toBe(EXIT_CODE_OK);
    }
    expect(branchHead(remote)).toBeNull();
    const out = lines.join("\n");
    expect(out.match(/WAITING/g)).toHaveLength(2);
    expect(out).toContain(FIRST_PUBLICATION_COMMAND);
    expect(out).toContain("--first-publication");
    expect(out).not.toMatch(/publication to board\/approval-data ok/);
    const history = fs.readFileSync(path.join(logDir, "history.log"), "utf8");
    expect(history.match(/WAITING/g)).toHaveLength(2);
    expect(history).toContain(FIRST_PUBLICATION_COMMAND);
    expect(history).not.toMatch(/approval-data ok/);
  });

  it("the timer path (runPublication without the flag) publishes nothing when the branch is missing", async () => {
    const { checkout, remote } = makeRemoteAndCheckout();
    const tasksDir = tmp("tasks");
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(
      path.join(tasksDir, "T-0001.md"),
      serializeTask({ id: "T-0001", title: "c", status: "backlog", priority: "P2", phase: 7, agent: "infra", depends_on: [], created: "2026-12-30", body: "b\n" })
    );
    const env = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "fs", BOARD_TASKS_DIR: tasksDir };
    const result = await runPublication({ env, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work") });
    expect(result.reason).toBe("waiting-for-first-publication");
    expect(result.waiting).toBe(true);
    expect(branchHead(remote)).toBeNull();
  });

  it("the scheduled module has no first-publication switch", () => {
    const scheduled = fs.readFileSync(path.join(OPS_DIR, "exportApprovalLedgerScheduled.js"), "utf8");
    expect(scheduled).not.toMatch(/firstPublication/);
  });

  it("creates the branch with the flag, with an empty removed_ids", async () => {
    const { remote, publish } = setup();
    const result = await publish(ledgerOf(ids(3)), { firstPublication: true });
    expect(result.ok).toBe(true);
    expect(readSnapshot(remote).removed_ids).toEqual([]);
  });

  it("publishes nothing with the flag once the branch exists", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(3)));
    const head = branchHead(remote);
    const result = await publish(ledgerOf(ids(3)), { firstPublication: true });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("branch-exists");
    expect(branchHead(remote)).toBe(head);
  });

  it("of two first publications at the same time exactly one succeeds", async () => {
    const { remote, publish } = setup();
    const results = await Promise.all([
      publish(ledgerOf(ids(3), "2026-12-30T11:00:00.000Z"), { firstPublication: true }),
      publish(ledgerOf(ids(3), "2026-12-30T11:01:00.000Z"), { firstPublication: true })
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok).reason).toBe("branch-exists");
    expect(git(remote, "rev-list", "--count", branchHead(remote))).toBe("1");
  });

  it("re-checks on the second attempt: a competitor who creates the branch in between wins", async () => {
    const { remote, publish } = setup();
    let raced = false;
    const exec = async (cmd, args, opts) => {
      if (cmd === "git" && args.includes("push") && !raced) {
        raced = true;
        const other = tmp("first");
        git(other, "init", "-b", APPROVAL_DATA_BRANCH);
        fs.writeFileSync(path.join(other, "approval-ledger.json"), JSON.stringify({ ...ledgerOf(ids(3)), card_count: 3, removed_ids: [] }));
        git(other, "add", ".");
        git(other, "commit", "-m", "first");
        git(other, "push", remote, APPROVAL_DATA_BRANCH);
      }
      return execFileAsync(cmd, args, opts);
    };
    const result = await publish(ledgerOf(ids(3)), { firstPublication: true, execFileFn: exec });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("branch-exists");
  });
});

describe("snapshots of more than 1 MB", () => {
  const big = (n, at = "2026-12-30T10:00:00.000Z") => ledgerOf(ids(n), at);

  it("are published, read back as the previous snapshot, and published again", async () => {
    const { remote, publish } = setup();
    expect((await publish(big(9000))).ok).toBe(true);
    expect(Buffer.byteLength(git(remote, "show", `refs/heads/${APPROVAL_DATA_BRANCH}:approval-ledger.json`))).toBeGreaterThan(1024 * 1024);
    const second = await publish(big(8998, "2026-12-30T11:00:00.000Z"));
    expect(second.ok, second.message).toBe(true);
    expect(readSnapshot(remote).removed_ids).toEqual(["T-8999", "T-9000"]);
  });

  it("are read by the workflow's check", () => {
    const repo = tmp("bigverify");
    git(repo, "init", "-b", "data");
    const write = (snap) => fs.writeFileSync(path.join(repo, "approval-ledger.json"), JSON.stringify(snap, null, 2));
    write({ ...big(9000), card_count: 9000, removed_ids: [] });
    git(repo, "add", ".");
    git(repo, "commit", "-m", "parent");
    write({ ...big(8999), card_count: 8999, removed_ids: ["T-9000"] });
    git(repo, "commit", "-am", "child");
    const sha = git(repo, "rev-parse", "HEAD");
    const out = execFileSync("node", ["--input-type=module", "-e", SNAPSHOT_CHECK_SCRIPT], {
      cwd: repo,
      env: { ...process.env, SNAPSHOT_SHA: sha },
      encoding: "utf8"
    });
    expect(out).toContain("consistent");
  });

  it("use a fixed 64 MB buffer, in the publication and in the workflow's check", () => {
    const source = fs.readFileSync(path.join(OPS_DIR, "publishApprovalSnapshot.js"), "utf8");
    expect(source).toMatch(/64 \* 1024 \* 1024/);
    expect(SNAPSHOT_CHECK_SCRIPT).toMatch(/maxBuffer: 64 \* 1024 \* 1024/);
  });
});

describe("the check rejects a repeated id in removed_ids", () => {
  it("fails and names the id", () => {
    const repo = tmp("dup");
    git(repo, "init", "-b", "data");
    const write = (snap) => fs.writeFileSync(path.join(repo, "approval-ledger.json"), JSON.stringify(snap));
    write({ ...ledgerOf(ids(4)), card_count: 4, removed_ids: [] });
    git(repo, "add", ".");
    git(repo, "commit", "-m", "parent");
    write({ ...ledgerOf(ids(3)), card_count: 3, removed_ids: ["T-0004", "T-0004"] });
    git(repo, "commit", "-am", "child");
    const sha = git(repo, "rev-parse", "HEAD");
    let output;
    try {
      execFileSync("node", ["--input-type=module", "-e", SNAPSHOT_CHECK_SCRIPT], { cwd: repo, env: { ...process.env, SNAPSHOT_SHA: sha }, stdio: "pipe", encoding: "utf8" });
      output = "passed";
    } catch (err) {
      output = `${err.stdout}${err.stderr}`;
    }
    expect(output).not.toBe("passed");
    expect(output).toMatch(/T-0004.*repeated/);
  });
});

describe("the docs", () => {
  const readme = fs.readFileSync(path.join(OPS_DIR, "README.md"), "utf8");
  const section = readme.slice(readme.indexOf("(T-0520)"));

  it("name the permission the first publication needs", () => {
    expect(section).toMatch(/`workflow` scope/);
    expect(section).toMatch(/fine-grained/i);
    expect(section).toMatch(/SSH/);
  });

  it("describe the manual first publication and what is not covered", () => {
    expect(section).toContain("--first-publication");
    expect(section).toContain("WAITING");
    expect(section).toMatch(/deleted between (the )?fetch and (the )?push/i);
  });

  it("describe recovery from an unreadable snapshot without rewriting history", () => {
    expect(section).toMatch(/unreadable/i);
    expect(section).toMatch(/new commit on top/i);
    expect(section).toMatch(/parent is unreadable/i);
  });

  it("have the shell wrapper name the publication and exit code 3", () => {
    const sh = fs.readFileSync(path.join(OPS_DIR, "board-ledger-export.sh"), "utf8");
    expect(sh).toMatch(/board\/approval-data/);
    expect(sh).toMatch(/3 \(EXIT_CODE_PUBLISH_FAILED\)/);
  });
});

/**
 * An execFile that behaves like the real one, except that just before the first `times` pushes it
 * lets a competitor push a commit to the data branch, so the push is refused.
 */
function racingExec(remote, { times }) {
  let raced = 0;
  const fn = async (cmd, args, opts) => {
    if (cmd === "git" && args.includes("push") && raced < times) {
      raced += 1;
      const clone = fs.mkdtempSync(path.join(os.tmpdir(), "t0520-racer-"));
      try {
        try {
          git(clone, "clone", "-b", APPROVAL_DATA_BRANCH, remote, ".");
        } catch {
          git(clone, "init", "-b", APPROVAL_DATA_BRANCH);
          git(clone, "remote", "add", "origin", remote);
        }
        fs.writeFileSync(path.join(clone, "racer.txt"), `${raced}\n`);
        git(clone, "add", ".");
        git(clone, "commit", "-m", "competitor");
        git(clone, "push", "origin", APPROVAL_DATA_BRANCH);
      } finally {
        await rmTemp(clone);
      }
    }
    if (cmd === "git" && args.includes("push")) fn.pushes += 1;
    return execFileAsync(cmd, args, opts);
  };
  fn.pushes = 0;
  return fn;
}

describe("the export and the check of missing cards use one store", () => {
  const taskOf = (id) => ({
    id,
    title: `card ${id}`,
    status: "backlog",
    priority: "P2",
    phase: 7,
    agent: "infra",
    depends_on: [],
    created: "2026-12-30",
    body: "body\n"
  });

  function writeFsCards(dir, list) {
    fs.mkdirSync(dir, { recursive: true });
    for (const id of list) fs.writeFileSync(path.join(dir, `${id}.md`), serializeTask(taskOf(id)));
  }

  async function withDb(file, fn) {
    const { openDb } = await import("../../src/lib/db/connection.js");
    const { DbTaskStore } = await import("../../src/lib/db/dbTaskStore.js");
    const db = openDb(file);
    try {
      await fn(new DbTaskStore(db));
    } finally {
      db.close();
    }
  }

  const makeDb = (file, list) =>
    withDb(file, async (store) => {
      for (const id of list) await store.create(taskOf(id));
    });

  async function withProcessEnv(patch, fn) {
    const saved = {};
    for (const k of Object.keys(patch)) saved[k] = process.env[k];
    Object.assign(process.env, patch);
    try {
      return await fn();
    } finally {
      for (const k of Object.keys(patch)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  }

  const recordingExec = (calls) => (cmd, ...rest) => {
    calls.push(cmd);
    return execFileAsync(cmd, ...rest);
  };

  it("db: reads only the database named by the given env, not process.env's", async () => {
    const { checkout, remote } = makeRemoteAndCheckout();
    const dbDir = tmp("db");
    const mine = path.join(dbDir, "mine.db");
    const other = path.join(dbDir, "other.db");
    await makeDb(mine, ids(4));
    await makeDb(other, ids(4));
    const env = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "db", BOARD_DB_PATH: mine };
    const args = { env, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work") };
    expect((await runPublication({ ...args, firstPublication: true })).ok).toBe(true);
    await withDb(mine, (store) => store.remove("T-0004"));

    // process.env points at a store that still has T-0004; only the given env may count
    const result = await withProcessEnv({ BOARD_DB_PATH: other, BOARD_TASK_STORE: "db" }, () => runPublication(args));
    expect(result.ok).toBe(true);
    expect(readSnapshot(remote).removed_ids).toEqual(["T-0004"]);
  });

  it("fs: reads only the folder named by the given env, not process.env's", async () => {
    const { checkout, remote } = makeRemoteAndCheckout();
    const mine = tmp("mine");
    const other = tmp("other");
    writeFsCards(mine, ids(4));
    writeFsCards(other, ids(4));
    const env = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "fs", BOARD_TASKS_DIR: mine };
    const args = { env, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work") };
    expect((await runPublication({ ...args, firstPublication: true })).ok).toBe(true);
    fs.rmSync(path.join(mine, "T-0004.md"));
    const result = await withProcessEnv({ BOARD_TASKS_DIR: other, BOARD_TASK_STORE: "fs" }, () => runPublication(args));
    expect(result.ok).toBe(true);
    expect(readSnapshot(remote).removed_ids).toEqual(["T-0004"]);
  });

  it("a relative BOARD_TASKS_DIR counts from the repository root, not from the folder the command starts in", async () => {
    const { checkout, remote } = makeRemoteAndCheckout();
    writeFsCards(path.join(checkout, "rel-tasks"), ids(4));
    const env = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "fs", BOARD_TASKS_DIR: "rel-tasks" };
    const args = { env, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work") };
    expect((await runPublication({ ...args, firstPublication: true })).ok).toBe(true);
    fs.rmSync(path.join(checkout, "rel-tasks", "T-0004.md"));
    const result = await runPublication(args);
    expect(result.ok).toBe(true);
    expect(readSnapshot(remote).removed_ids).toEqual(["T-0004"]);
  });

  it("a relative BOARD_DB_PATH counts from the repository root", async () => {
    const { checkout, remote } = makeRemoteAndCheckout();
    await makeDb(path.join(checkout, "rel.db"), ids(4));
    const env = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "db", BOARD_DB_PATH: "rel.db" };
    const args = { env, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work") };
    expect((await runPublication({ ...args, firstPublication: true })).ok).toBe(true);
    await withDb(path.join(checkout, "rel.db"), (store) => store.remove("T-0004"));
    const result = await runPublication(args);
    expect(result.ok).toBe(true);
    expect(readSnapshot(remote).removed_ids).toEqual(["T-0004"]);
    expect(fs.existsSync(path.resolve("rel.db"))).toBe(false);
  });

  it("a missing database is found before anything opens it: store-check-failed with the path, no exporter, nothing created", async () => {
    const { checkout, remote } = makeRemoteAndCheckout();
    const mine = path.join(tmp("db"), "mine.db");
    await makeDb(mine, ids(3));
    const base = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "db" };
    const first = await runPublication({ env: { ...base, BOARD_DB_PATH: mine }, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work"), firstPublication: true });
    expect(first.ok).toBe(true);
    const head = branchHead(remote);

    const missing = path.join(tmp("nodb"), "gone.db");
    const calls = [];
    const result = await runPublication({ env: { ...base, BOARD_DB_PATH: missing }, execFileFn: recordingExec(calls), repoRoot: checkout, tmpRoot: tmp("work") });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("store-check-failed");
    expect(result.message).toContain(missing);
    expect(fs.existsSync(missing)).toBe(false);
    expect(calls).not.toContain("node");
    expect(branchHead(remote)).toBe(head);
  });

  it("a missing card folder is found before anything opens it", async () => {
    const { checkout, remote } = makeRemoteAndCheckout();
    const mine = tmp("mine");
    writeFsCards(mine, ids(3));
    const base = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "fs" };
    const first = await runPublication({ env: { ...base, BOARD_TASKS_DIR: mine }, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work"), firstPublication: true });
    expect(first.ok).toBe(true);
    const head = branchHead(remote);
    const missing = path.join(tmp("nodir"), "no-tasks");
    const calls = [];
    const result = await runPublication({ env: { ...base, BOARD_TASKS_DIR: missing }, execFileFn: recordingExec(calls), repoRoot: checkout, tmpRoot: tmp("work") });
    expect(result.reason).toBe("store-check-failed");
    expect(result.message).toContain(missing);
    expect(fs.existsSync(missing)).toBe(false);
    expect(calls).not.toContain("node");
    expect(branchHead(remote)).toBe(head);
  });

  it("with no branch and no --first-publication the answer is WAITING even if the database is missing", async () => {
    const { checkout, remote } = makeRemoteAndCheckout();
    const missing = path.join(tmp("nodb"), "gone.db");
    const env = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "db", BOARD_DB_PATH: missing };
    const result = await runPublication({ env, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work") });
    expect(result.waiting).toBe(true);
    expect(result.reason).toBe("waiting-for-first-publication");
    expect(fs.existsSync(missing)).toBe(false);
    expect(branchHead(remote)).toBeNull();
  });

  it("with no branch and no flag, an unreadable database is still WAITING", async () => {
    const { checkout } = makeRemoteAndCheckout();
    const bad = path.join(tmp("db"), "bad.db");
    fs.writeFileSync(bad, "this is not a database");
    const env = { ...process.env, BOARD_REPO_ROOT: checkout, BOARD_TASK_STORE: "db", BOARD_DB_PATH: bad };
    const result = await runPublication({ env, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work") });
    expect(result.waiting).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------
// T-0521 fix round 2
// ---------------------------------------------------------------------------------------------

const REPO_ROOT = path.resolve(HERE, "../../../..");
const BOARD_SCRIPT = "tools/board/scripts/checkApprovalProvenanceDrift.js";

function freshLedger({ approved }) {
  const now = new Date().toISOString();
  return {
    version: 1,
    generated_at: now,
    cards: [
      card("T-0001", { requires_approval: true, ...(approved ? { approved_by: "@DennieSeth", approved_at: now } : {}) }),
      card("T-0002")
    ]
  };
}

/** A workspace like the workflow's: `develop` is a clone of the remote, with the real tools folder linked in. */
function makeWorkspace(remote) {
  const ws = tmp("ws");
  git(ws, "clone", "-q", remote, "develop");
  const develop = path.join(ws, "develop");
  fs.symlinkSync(path.join(REPO_ROOT, "tools"), path.join(develop, "tools"));
  fs.writeFileSync(path.join(develop, "ASSET_PROVENANCE.md"), "| T-0001 | APPROVED 2026-12-30 |\n");
  const tasks = path.join(ws, "no-cards");
  fs.mkdirSync(tasks);
  return { ws, develop, tasks };
}

/** Runs a shell command the way the workflow's step would, with the three GitHub variables absent unless given. */
function runStep(command, { ws, develop, tasks }, env) {
  const clean = { ...process.env, GITHUB_WORKSPACE: ws, BOARD_GIT_CWD: develop, BOARD_TASKS_DIR: tasks, BOARD_TASK_STORE: "fs" };
  for (const key of ["GITHUB_EVENT_NAME", "GITHUB_REF", "GITHUB_SHA", "BOARD_APPROVAL_SNAPSHOT_SHA", "BOARD_APPROVAL_LEDGER_STALE_HOURS"]) delete clean[key];
  try {
    const out = execFileSync("bash", ["-c", command], { cwd: develop, env: { ...clean, ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return { ok: true, output: out };
  } catch (err) {
    return { ok: false, output: `${err.stdout}${err.stderr}` };
  }
}

describe("the check of a publication reads that publication", () => {
  async function twoPublications() {
    const { remote } = setup();
    const a = await publishApprovalSnapshot({ ledger: freshLedger({ approved: false }), store: storeWith(), remoteUrl: remote, tmpRoot: tmp("work"), firstPublication: true });
    expect(a.ok, JSON.stringify(a)).toBe(true);
    const b = await publishApprovalSnapshot({ ledger: freshLedger({ approved: true }), store: storeWith(), remoteUrl: remote, tmpRoot: tmp("work") });
    expect(b.ok, JSON.stringify(b)).toBe(true);
    return { remote, a: a.commit, b: b.commit, workspace: makeWorkspace(remote) };
  }

  /** The last step of the generated workflow: its variables (with the commit id put in) and its command. */
  function lastStep(workspace, commit) {
    const step = renderWorkflow().split(/\n {6}- /).pop();
    const run = /^ {8}run: (.+)$/m.exec(step)[1];
    const env = {};
    for (const m of step.matchAll(/^ {10}([A-Z_]+): (.+)$/gm)) {
      env[m[1]] = m[2].replace("${{ github.sha }}", commit).replace("${{ github.workspace }}", workspace.ws);
    }
    return { run, env };
  }

  it("A is checked against A while B is the head", async () => {
    const { a, b, workspace } = await twoPublications();
    const { run, env } = lastStep(workspace, a);
    expect(env.BOARD_APPROVAL_SNAPSHOT_SHA).toBe(a);
    const result = runStep(run, workspace, env);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("unsubstantiated-approved-claim");
    expect(result.output).toContain("T-0001");
    expect(result.output).toMatch(new RegExp(`^commit: ${a}$`, "m"));
    expect(result.output).toMatch(/^parent: none \(first commit\)$/m);
    expect(result.output).not.toContain(b);
  });

  it("B is checked against B", async () => {
    const { a, b, workspace } = await twoPublications();
    const { run, env } = lastStep(workspace, b);
    const result = runStep(run, workspace, env);
    expect(result.output).toContain("Approval provenance drift check passed");
    expect(result.ok).toBe(true);
    expect(result.output).toMatch(new RegExp(`^commit: ${b}$`, "m"));
    expect(result.output).toMatch(new RegExp(`^parent: ${a}$`, "m"));
  });

  describe("the old workflow file, without the new variable", () => {
    const old = `node ${BOARD_SCRIPT} "$GITHUB_WORKSPACE/develop/ASSET_PROVENANCE.md" "origin/develop"`;
    it("a workflow without the new variable still checks its own commit", async () => {
      const { a, workspace } = await twoPublications();
      const result = runStep(old, workspace, { GITHUB_SHA: a, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/board/approval-data" });
      expect(result.ok).toBe(false);
      expect(result.output).toMatch(new RegExp(`^commit: ${a}$`, "m"));
      expect(result.output).toContain("unsubstantiated-approved-claim");
    });
    it("a push to develop reads the head", async () => {
      const { a, b, workspace } = await twoPublications();
      const result = runStep(old, workspace, { GITHUB_SHA: a, GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/develop" });
      expect(result.ok, result.output).toBe(true);
      expect(result.output).toMatch(new RegExp(`^commit: ${b}$`, "m"));
    });
  });
});

describe("the workflow's own check and the publisher refuse a parent without a usable list", () => {
  const snapOf = (idList, extra = {}) => ({ ...ledgerOf(idList), card_count: idList.length, removed_ids: [], ...extra });
  const runCheck = (repo, sha) => {
    try {
      const out = execFileSync("node", ["--input-type=module", "-e", SNAPSHOT_CHECK_SCRIPT], { cwd: repo, env: { ...process.env, SNAPSHOT_SHA: sha }, stdio: "pipe", encoding: "utf8" });
      return { ok: true, output: out };
    } catch (err) {
      return { ok: false, output: `${err.stdout}${err.stderr}` };
    }
  };
  const commit = (repo, snap, message) => {
    fs.writeFileSync(path.join(repo, "approval-ledger.json"), JSON.stringify(snap));
    git(repo, "add", ".");
    git(repo, "commit", "-m", message);
    return git(repo, "rev-parse", "HEAD");
  };

  it("generated check refuses an empty parent list", () => {
    const repo = tmp("empty-parent");
    git(repo, "init", "-b", "data");
    commit(repo, snapOf([]), "parent");
    const sha = commit(repo, snapOf(ids(3)), "child");
    const result = runCheck(repo, sha);
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/parent/i);
  });

  it("generated check sees the parent in a shallow clone", () => {
    const repo = tmp("shallow");
    git(repo, "init", "-b", "data");
    commit(repo, snapOf(ids(4)), "parent");
    const sha = commit(repo, snapOf(ids(3)), "child");
    fs.writeFileSync(path.join(repo, ".git/shallow"), `${sha}\n`);
    const result = runCheck(repo, sha);
    expect(result.ok).toBe(false);
    expect(result.output).toContain("T-0004");
  });

  it("generated check does not take a line of the message for the parent", () => {
    const repo = tmp("message");
    git(repo, "init", "-b", "data");
    const sha = commit(repo, snapOf(ids(3)), "first\n\nparent 0000000000000000000000000000000000000000");
    expect(runCheck(repo, sha).ok).toBe(true);
  });

  /** A person's commit on top of the data branch, pushed plainly. */
  function handCommit(remote, snap) {
    const clone = tmp("hand");
    git(clone, "clone", "-q", remote, ".");
    git(clone, "checkout", "-q", "-B", "hand", `origin/${APPROVAL_DATA_BRANCH}`);
    const sha = commit(clone, snap, "by hand");
    git(clone, "push", "-q", "origin", `hand:refs/heads/${APPROVAL_DATA_BRANCH}`);
    return sha;
  }

  it("publisher refuses an empty previous list", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(3)));
    handCommit(remote, snapOf([]));
    const head = branchHead(remote);
    const result = await publishApprovalSnapshot({ ledger: ledgerOf(ids(3)), store: storeWith(), remoteUrl: remote, tmpRoot: tmp("work") });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe("previous-snapshot-unreadable");
    expect(branchHead(remote)).toBe(head);
  });

  it("broken list, repair by hand, next publication", async () => {
    const { remote, publish } = setup();
    await publish(ledgerOf(ids(3)));
    handCommit(remote, snapOf([]));
    const repair = handCommit(remote, snapOf(ids(3)));
    const next = await publishApprovalSnapshot({ ledger: ledgerOf(ids(3)), store: storeWith(), remoteUrl: remote, tmpRoot: tmp("work") });
    expect(next.ok, JSON.stringify(next)).toBe(true);

    const clone = tmp("verify-clone");
    git(clone, "clone", "-q", remote, ".");
    git(clone, "fetch", "-q", "origin", APPROVAL_DATA_BRANCH);
    expect(runCheck(clone, repair).ok).toBe(false); // its parent is the broken list
    const after = runCheck(clone, next.commit);
    expect(after.ok, after.output).toBe(true);
  });
});
