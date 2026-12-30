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
      now: () => new Date("2026-12-30T12:00:00.000Z"),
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
    const result = await runPublication({ env, execFileFn: failingExec, repoRoot: checkout, tmpRoot });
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
    const first = await runPublication({ env, execFileFn, repoRoot: checkout, tmpRoot: tmp("work") });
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
    expect((await runPublication({ env, execFileFn: execFileAsync, repoRoot: checkout, tmpRoot: tmp("work") })).ok).toBe(true);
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
    expect(workflow).toContain("BOARD_APPROVAL_LEDGER");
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

describe("independent results", () => {
  function run({ publishResult, developResult }) {
    const lines = [];
    const calls = [];
    return runScheduledExport({
      env: { BOARD_LEDGER_EXPORT_LOG_DIR: tmp("logs") },
      logFn: (l) => lines.push(l),
      publishFn: async () => (calls.push("publish"), publishResult),
      developFn: async () => (calls.push("develop"), developResult)
    }).then((result) => ({ result, lines: lines.join("\n"), calls }));
  }

  const okPublish = { ok: true, reason: "published" };
  const badPublish = { ok: false, reason: "no-cards", message: "the store returned no cards" };
  const okDevelop = { exitCode: EXIT_CODE_OK, reason: "committed" };
  const badDevelop = { exitCode: 2, reason: "push-failed" };

  it("a failed publication does not stop the push to develop", async () => {
    const { result, lines, calls } = await run({ publishResult: badPublish, developResult: okDevelop });
    expect(calls).toEqual(["publish", "develop"]);
    expect(result.exitCode).toBe(EXIT_CODE_PUBLISH_FAILED);
    expect(lines).toMatch(/publication to board\/approval-data FAILED/i);
    expect(lines).toMatch(/develop.*ok/i);
  });

  it("a failed push to develop does not stop the publication", async () => {
    const { result, lines, calls } = await run({ publishResult: okPublish, developResult: badDevelop });
    expect(calls).toContain("publish");
    expect(result.exitCode).toBe(2);
    expect(lines).toMatch(/push to develop FAILED/i);
  });

  it("a thrown error in one does not stop the other", async () => {
    const lines = [];
    const result = await runScheduledExport({
      env: { BOARD_LEDGER_EXPORT_LOG_DIR: tmp("logs") },
      logFn: (l) => lines.push(l),
      publishFn: async () => {
        throw new Error("boom");
      },
      developFn: async () => okDevelop
    });
    expect(result.exitCode).not.toBe(0);
    expect(lines.join("\n")).toContain("boom");
  });

  it("exits 0 only when both succeed", async () => {
    const { result } = await run({ publishResult: okPublish, developResult: okDevelop });
    expect(result.exitCode).toBe(0);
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
