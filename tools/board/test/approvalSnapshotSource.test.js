// T-0521: CI and the board read the approval snapshot from the data branch `board/approval-data`
// and from nowhere else; nothing pushes the ledger to develop any more. No network, no live board:
// every remote here is a bare repository in a temporary directory.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { rmTemp } from "./helpers/rmTemp.js";

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOARD = path.resolve(HERE, "..");
const REPO = path.resolve(BOARD, "../..");
const BRANCH = "board/approval-data";
const HOUR = 3600_000;
const NOW = new Date("2026-12-31T12:00:00.000Z");

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@localhost.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@localhost.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null"
};
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd, env: GIT_ENV, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const card = (id, extra = {}) => ({ id, requires_approval: false, approved_by: null, approved_at: null, ...extra });
const snap = ({ cards = [card("T-0001"), card("T-0002")], ageHours = 1, removed = [], ...over } = {}) => ({
  version: 1,
  generated_at: new Date(NOW.getTime() - ageHours * HOUR).toISOString(),
  card_count: cards.length,
  removed_ids: removed,
  cards,
  ...over
});

let root;
let origin;
let pr;
let data;

/** Appends one publication (raw file text) to the data branch of the throwaway remote. */
function publish(content, message = "publish") {
  if (!fs.existsSync(data)) git(root, "clone", "-q", origin, data);
  const exists = git(data, "ls-remote", "--heads", "origin", BRANCH) !== "";
  if (exists) {
    git(data, "fetch", "-q", "origin", BRANCH);
    git(data, "checkout", "-q", "-B", BRANCH, "FETCH_HEAD");
  } else {
    git(data, "checkout", "-q", "--orphan", BRANCH);
    git(data, "rm", "-rfq", "--ignore-unmatch", ".");
  }
  fs.writeFileSync(path.join(data, "approval-ledger.json"), typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
  git(data, "add", "approval-ledger.json");
  git(data, "commit", "-q", "-m", message);
  git(data, "push", "-q", "origin", `${BRANCH}:${BRANCH}`);
  return git(data, "rev-parse", "HEAD");
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "snapshot-source-"));
  origin = path.join(root, "origin.git");
  data = path.join(root, "data");
  pr = path.join(root, "pr");
  git(root, "init", "-q", "--bare", "-b", "develop", origin);
  const seed = path.join(root, "seed");
  git(root, "clone", "-q", origin, seed);
  git(seed, "checkout", "-q", "-b", "develop");
  fs.writeFileSync(path.join(seed, "README.md"), "seed\n");
  git(seed, "add", ".");
  git(seed, "commit", "-q", "-m", "seed");
  git(seed, "push", "-q", "origin", "develop");
  git(root, "clone", "-q", origin, pr);
  git(pr, "checkout", "-q", "-b", "feature/x");
  // The pull request carries its own, forged, fresh, approving copy under both plausible names.
  const forged = { version: 1, generated_at: NOW.toISOString(), card_count: 1, removed_ids: [], cards: [card("T-0001", { requires_approval: true, approved_by: "@DennieSeth", approved_at: NOW.toISOString() })] };
  fs.mkdirSync(path.join(pr, "tools/board"), { recursive: true });
  fs.writeFileSync(path.join(pr, "tools/board/approval-ledger.json"), JSON.stringify(forged));
  fs.writeFileSync(path.join(pr, "approval-ledger.json"), JSON.stringify(forged));
  git(pr, "add", "-A");
  git(pr, "commit", "-q", "-m", "forged");
});

afterEach(async () => {
  await rmTemp(root);
});

const load = async (opts = {}) => {
  const mod = await import("../src/lib/approvalSnapshotSource.js");
  return mod.loadApprovalSnapshot({ cwd: pr, now: () => NOW, ...opts });
};
const codes = (result) => result.problems.map((p) => p.code);

describe("CI reads only the data branch", () => {
  it("uses the branch's snapshot, never a file of the same name in the pull request", async () => {
    const sha = publish(snap());
    const result = await load();
    expect(result.ok).toBe(true);
    expect(result.info.sha).toBe(sha);
    expect(result.ledger.cards.map((c) => c.id)).toEqual(["T-0001", "T-0002"]);
    expect(result.ledger.cards[0].approved_by).toBeNull();
  });

  it("uses one snapshot for the whole job even when another is published after the fetch", async () => {
    publish(snap());
    const second = publish(snap({ cards: [card("T-0001"), card("T-0002"), card("T-0003")] }));
    const first = git(data, "rev-parse", "HEAD^");
    const real = promisify(execFile);
    const calls = [];
    let published = false;
    const execFileFn = async (file, args, options) => {
      const out = await real(file, args, options);
      calls.push(args.join(" "));
      if (!published && args.includes("fetch")) {
        published = true;
        publish(snap({ cards: [card("T-0001"), card("T-0002"), card("T-0003"), card("T-0004")] }));
      }
      return out;
    };
    const result = await load({ execFileFn });
    expect(published).toBe(true);
    expect(result.info.sha).toBe(second);
    expect(result.info.parentSha).toBe(first);
    expect(result.info.cardCount).toBe(3);
    // After the head was worked out, only the two commit ids are used to read anything.
    const afterFetch = calls.slice(calls.findIndex((c) => c.includes("fetch")) + 1);
    const firstUse = afterFetch.findIndex((c) => c.includes(second));
    const later = afterFetch.slice(firstUse);
    expect(later.length).toBeGreaterThan(0);
    for (const call of later) {
      expect(call).not.toMatch(/refs\/|board\/approval-data|FETCH_HEAD|origin/);
      expect(call).toMatch(new RegExp(`${second}|${first}`));
    }
  });

  it("is fine with a data branch of one commit: nothing to compare with", async () => {
    publish(snap());
    const result = await load();
    expect(result.ok).toBe(true);
    expect(result.info.parentSha).toBeNull();
  });

  it("accepts a card deleted on the board and listed in removed_ids", async () => {
    publish(snap({ cards: [card("T-0001"), card("T-0002")] }));
    publish(snap({ cards: [card("T-0001")], removed: ["T-0002"] }));
    const result = await load();
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("the log records the snapshot", () => {
  it("gives the full sha, the parent, the date, the age and the number of cards", async () => {
    const first = publish(snap());
    const second = publish(snap({ ageHours: 2 }));
    const { describeSnapshot } = await import("../src/lib/approvalSnapshotSource.js");
    const text = describeSnapshot(await load());
    expect(text).toMatch(new RegExp(`^commit: ${second}$`, "m"));
    expect(text).toMatch(new RegExp(`^parent: ${first}$`, "m"));
    expect(text).toMatch(/^date: 2026-12-31T10:00:00\.000Z$/m);
    expect(text).toMatch(/^age: 2\.0h$/m);
    expect(text).toMatch(/^cards: 2$/m);
  });

  it("writes unavailable for the rest, and still fails, when the fetch fails", async () => {
    git(pr, "remote", "set-url", "origin", path.join(root, "nowhere.git"));
    const { describeSnapshot } = await import("../src/lib/approvalSnapshotSource.js");
    const result = await load();
    expect(result.ok).toBe(false);
    expect(codes(result)).toContain("fetch-failed");
    const text = describeSnapshot(result);
    for (const key of ["commit", "parent", "date", "age", "cards"]) expect(text).toMatch(new RegExp(`^${key}: unavailable$`, "m"));
    expect(text).toMatch(/fetch/i);
  });

  it("gives what is known when the file cannot be parsed", async () => {
    const sha = publish("this is not json");
    const { describeSnapshot } = await import("../src/lib/approvalSnapshotSource.js");
    const result = await load();
    expect(result.ok).toBe(false);
    expect(describeSnapshot(result)).toMatch(new RegExp(`^commit: ${sha}$`, "m"));
    expect(describeSnapshot(result)).toMatch(/^cards: unavailable$/m);
  });
});

describe("CI fails, with a reason, when the snapshot is", () => {
  it("missing: no data branch", async () => {
    const result = await load();
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(["missing"]);
  });

  it("missing: the commit has no snapshot file", async () => {
    publish(snap());
    git(data, "rm", "-q", "approval-ledger.json");
    fs.writeFileSync(path.join(data, "other.txt"), "x");
    git(data, "add", "other.txt");
    git(data, "commit", "-q", "-m", "no file");
    git(data, "push", "-q", "origin", `${BRANCH}:${BRANCH}`);
    expect(codes(await load())).toEqual(["missing"]);
  });

  it("not valid JSON", async () => {
    publish("{nope");
    expect(codes(await load())).toEqual(["invalid-json"]);
  });

  it("refused by approvalLedgerProblems", async () => {
    publish(snap({ version: 2 }));
    const result = await load();
    expect(codes(result)).toEqual(["invalid-ledger"]);
    expect(result.problems[0].message).toMatch(/version/);
  });

  it("dated in the future", async () => {
    publish(snap({ ageHours: -1 }));
    expect(codes(await load())).toContain("future");
  });

  it("older than 24 hours, even when no claim needed it", async () => {
    publish(snap({ ageHours: 24.5 }));
    expect(codes(await load())).toEqual(["stale"]);
  });

  it("exactly 24 hours old is still accepted", async () => {
    publish(snap({ ageHours: 24 }));
    expect((await load()).ok).toBe(true);
  });

  it("incomplete: card_count does not match", async () => {
    publish(snap({ card_count: 5 }));
    const result = await load();
    expect(codes(result)).toEqual(["incomplete"]);
    expect(result.problems[0].message).toMatch(/card_count/);
  });

  it("incomplete: a card of the parent is in neither cards nor removed_ids", async () => {
    publish(snap({ cards: [card("T-0001"), card("T-0002")] }));
    publish(snap({ cards: [card("T-0001")] }));
    const result = await load();
    expect(codes(result)).toEqual(["incomplete"]);
    expect(result.problems[0].message).toMatch(/T-0002/);
  });
});

describe("nothing is pushed to develop", () => {
  it("no longer has the code that commits and pushes the ledger", async () => {
    const mod = await import("../ops/exportApprovalLedgerScheduled.js");
    expect(mod.runLedgerExport).toBeUndefined();
    expect(mod.EXIT_CODE_GIT_FAILED).toBeUndefined();
  });

  it("leaves develop where it was on every path of the job", async () => {
    const { runScheduledExport } = await import("../ops/exportApprovalLedgerScheduled.js");
    const { publishApprovalSnapshot } = await import("../ops/publishApprovalSnapshot.js");
    const developBefore = git(origin, "rev-parse", "develop");
    const localBefore = git(pr, "rev-parse", "HEAD");
    const real = promisify(execFile);
    const calls = [];
    const execFileFn = (file, args, options) => {
      calls.push([file, ...args].join(" "));
      return real(file, args, options);
    };
    const env = {
      BOARD_REPO_ROOT: pr,
      BOARD_LEDGER_EXPORT_LOG_DIR: path.join(root, "log"),
      BOARD_TASK_STORE: "fs",
      BOARD_TASKS_DIR: path.join(root, "no-cards")
    };
    const developMoved = () => git(origin, "rev-parse", "develop") !== developBefore;
    const ledger = { ...snap(), version: 1 };

    // 1. the real publication path with no data branch: WAITING
    const waiting = await runScheduledExport({ env, execFileFn, logFn: () => {} });
    expect(waiting.exitCode).toBe(0);
    expect(developMoved()).toBe(false);
    // 2. the first publication, by hand
    const first = await runScheduledExport({
      env,
      execFileFn,
      logFn: () => {},
      publishFn: () => publishApprovalSnapshot({ ledger, store: { get: async () => null }, remoteUrl: origin, firstPublication: true, tmpRoot: root })
    });
    expect(first.publish, JSON.stringify(first.publish)).toMatchObject({ ok: true });
    expect(git(origin, "rev-parse", BRANCH)).toMatch(/^[0-9a-f]{40}$/);
    expect(developMoved()).toBe(false);
    // 3. a failing publication
    const failed = await runScheduledExport({ env, execFileFn, logFn: () => {}, publishFn: async () => ({ ok: false, reason: "x", message: "y" }) });
    expect(failed.exitCode).not.toBe(0);
    expect(developMoved()).toBe(false);
    // 4. a throwing publication
    const threw = await runScheduledExport({ env, execFileFn, logFn: () => {}, publishFn: async () => { throw new Error("boom"); } });
    expect(threw.exitCode).not.toBe(0);
    expect(developMoved()).toBe(false);

    expect(git(pr, "rev-parse", "HEAD")).toBe(localBefore);
    expect(calls.filter((c) => /\b(commit|push|add)\b/.test(c) && c.includes(pr))).toEqual([]);
  });
});

describe("nothing refreshes or recreates the old ledger copy", () => {
  it("the modules that refreshed or exported it are gone", () => {
    expect(fs.existsSync(path.join(BOARD, "src/runner/approvalLedgerRegen.js"))).toBe(false);
    expect(fs.existsSync(path.join(BOARD, "src/lib/approvalLedgerScheduleDecision.js"))).toBe(false);
  });

  it("a PASS neither restores nor refreshes a ledger on any branch", () => {
    const source = fs.readFileSync(path.join(BOARD, "src/runner/runOrchestrator.js"), "utf8");
    expect(source).not.toMatch(/approvalLedgerRegen|_scopeApprovalLedger|_refuseLedgerStep|regenerateApprovalLedgerIfChanged|restoreLedgerToMergeBase/);
  });

  it("the exporter script writes only where it is told to", async () => {
    const oldCopy = path.join(REPO, "tools/board/approval-ledger.json");
    const snapshot = () => (fs.existsSync(oldCopy) ? fs.readFileSync(oldCopy) : null);
    const before = snapshot();
    let failure;
    try {
      await execFileAsync("node", [path.join(BOARD, "scripts/exportApprovalLedger.js")], { cwd: root, env: { ...process.env, BOARD_TASKS_DIR: path.join(root, "none") } });
    } catch (err) {
      failure = err;
    }
    expect(failure?.code).toBe(1);
    const after = snapshot();
    expect(after === null ? null : after.toString("hex")).toBe(before === null ? null : before.toString("hex"));
  });

  it("an open branch that never changed the ledger merges cleanly into a develop without it", () => {
    const work = path.join(root, "merge");
    git(root, "clone", "-q", origin, work);
    git(work, "checkout", "-q", "develop");
    fs.mkdirSync(path.join(work, "tools/board"), { recursive: true });
    fs.writeFileSync(path.join(work, "tools/board/approval-ledger.json"), "{}\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "ledger on old develop");
    git(work, "checkout", "-q", "-b", "feature/open");
    fs.writeFileSync(path.join(work, "feature.txt"), "work\n");
    git(work, "add", "-A");
    git(work, "commit", "-q", "-m", "work");
    git(work, "checkout", "-q", "develop");
    git(work, "rm", "-q", "tools/board/approval-ledger.json");
    git(work, "commit", "-q", "-m", "this card: the ledger is gone");
    git(work, "checkout", "-q", "feature/open");
    git(work, "merge", "-q", "--no-edit", "develop");
    expect(fs.existsSync(path.join(work, "tools/board/approval-ledger.json"))).toBe(false);
    expect(fs.existsSync(path.join(work, "feature.txt"))).toBe(true);
  });
});

describe("checkApproval.js without the board", () => {
  const run = async (extraEnv = {}) => {
    try {
      const { stdout, stderr } = await execFileAsync("node", [path.join(BOARD, "scripts/checkApproval.js"), "T-0007"], {
        env: { ...process.env, BOARD_BASE_URL: "http://127.0.0.1:1", BOARD_GIT_CWD: pr, ...extraEnv },
        cwd: root
      });
      return { code: 0, verdict: JSON.parse(stdout), stderr };
    } catch (err) {
      return { code: err.code, verdict: JSON.parse(err.stdout), stderr: err.stderr };
    }
  };
  const gated = (approved, ageHours) =>
    snap({
      ageHours,
      cards: [card("T-0007", { requires_approval: true, ...(approved ? { approved_by: "@DennieSeth", approved_at: new Date().toISOString() } : {}) })]
    });
  const freshNow = (value) => ({ ...value, generated_at: new Date().toISOString() });

  it("says could not be verified, never approved, when no snapshot was fetched", async () => {
    const { code, verdict } = await run();
    expect(code).toBe(1);
    expect(verdict.approved).toBe(false);
    expect(verdict.verified).toBe(false);
  });

  it("uses the last fetched snapshot of the data branch while it is fresh", async () => {
    publish(freshNow(gated(true, 0)));
    git(pr, "fetch", "-q", "origin");
    const { code, verdict } = await run();
    expect(code).toBe(0);
    expect(verdict).toMatchObject({ approved: true, source: "ledger", verified: false });
  });

  it("applies the freshness rule to it", async () => {
    publish(gated(true, 3));
    git(pr, "fetch", "-q", "origin");
    const { code, verdict } = await run();
    expect(code).toBe(1);
    expect(verdict.approved).toBe(false);
  });

  // The list is fetched and fresh; only the one fault differs. Times are relative to the real clock.
  const approvedNow = (over = {}) => {
    const at = new Date().toISOString();
    return { ...snap({ cards: [card("T-0007", { requires_approval: true, approved_by: "@DennieSeth", approved_at: at })] }), generated_at: at, ...over };
  };
  const fetchedList = (list) => {
    publish(list);
    git(pr, "fetch", "-q", "origin");
  };

  it("approves with the same fresh list when it has no fault", async () => {
    fetchedList(approvedNow());
    const { code, verdict } = await run();
    expect(code).toBe(0);
    expect(verdict.approved).toBe(true);
  });

  for (const [name, mutate] of [
    ["approver without a date", (l) => ({ ...l, cards: [card("T-0007", { requires_approval: true, approved_by: "@DennieSeth", approved_at: null })] })],
    ["approval by an agent", (l) => ({ ...l, cards: [card("T-0007", { requires_approval: true, approved_by: "agent", approved_at: l.generated_at })] })],
    ["wrong version", (l) => ({ ...l, version: 2 })]
  ]) {
    it(`refuses a broken list: ${name}`, async () => {
      fetchedList(mutate(approvedNow()));
      const { code, verdict } = await run();
      expect(code).toBe(1);
      expect(verdict.approved).toBe(false);
      expect(verdict.verified).toBe(false);
    });
  }

  it("a valid 30-day-old list still says no approval needed", async () => {
    const at = new Date(Date.now() - 30 * 24 * HOUR).toISOString();
    fetchedList({ ...snap({ cards: [card("T-0007")] }), generated_at: at });
    const { code, verdict } = await run();
    expect(code).toBe(0);
    expect(verdict.requiresApproval).toBe(false);
    expect(verdict.source).toBe("ledger");
  });

  describe("freshness budget falls back to 5 minutes", () => {
    const listOfAge = (minutes) => {
      const at = new Date(Date.now() - minutes * 60_000).toISOString();
      return { ...snap({ cards: [card("T-0007", { requires_approval: true, approved_by: "@DennieSeth", approved_at: at })] }), generated_at: at };
    };
    for (const bad of ["Infinity", "0", "-1", "abc"]) {
      it(`for ${bad}`, async () => {
        fetchedList(listOfAge(2));
        const young = await run({ BOARD_APPROVAL_FRESHNESS_BUDGET_MS: bad });
        expect(young.code).toBe(0);
        expect(young.verdict.approved).toBe(true);
        expect(young.stderr).toContain("BOARD_APPROVAL_FRESHNESS_BUDGET_MS");
        publish(listOfAge(10));
        git(pr, "fetch", "-q", "origin");
        const old = await run({ BOARD_APPROVAL_FRESHNESS_BUDGET_MS: bad });
        expect(old.code).toBe(1);
        expect(old.verdict.approved).toBe(false);
      });
    }
    it("says nothing when the variable is not set", async () => {
      fetchedList(listOfAge(2));
      expect((await run()).stderr).not.toContain("BOARD_APPROVAL_FRESHNESS_BUDGET_MS");
    });
  });
});

describe("the drift check script", () => {
  const drift = async () => {
    const provenance = path.join(root, "ASSET_PROVENANCE.md");
    fs.writeFileSync(provenance, "# Provenance\n\nNothing here names a card.\n");
    try {
      const { stdout, stderr } = await execFileAsync("node", [path.join(BOARD, "scripts/checkApprovalProvenanceDrift.js"), provenance, "origin/develop"], {
        cwd: root,
        env: { ...process.env, BOARD_GIT_CWD: pr, BOARD_TASKS_DIR: path.join(root, "no-cards"), BOARD_TASK_STORE: "fs" }
      });
      return { code: 0, out: `${stdout}${stderr}` };
    } catch (err) {
      return { code: err.code, out: `${err.stdout}${err.stderr}` };
    }
  };
  beforeEach(() => fs.mkdirSync(path.join(root, "no-cards")));

  it("passes on a fresh snapshot and logs its commit", async () => {
    const sha = publish(snap({ ageHours: 0.001 }));
    // snapshots are judged against the real clock by the script
    const fresh = snap();
    fresh.generated_at = new Date().toISOString();
    const real = publish(fresh);
    const { code, out } = await drift();
    expect(code).toBe(0);
    expect(out).toContain(real);
    expect(out).toContain(sha);
  });

  it("fails on an old snapshot even though no claim needed it, and ignores the forged copy in the PR", async () => {
    publish(snap({ ageHours: 30 }));
    const { code, out } = await drift();
    expect(code).toBe(1);
    expect(out).toMatch(/stale|older than/i);
  });

  it("fails, and says so, when the data branch cannot be fetched", async () => {
    git(pr, "remote", "set-url", "origin", path.join(root, "nowhere.git"));
    const { code, out } = await drift();
    expect(code).toBe(1);
    expect(out).toMatch(/fetch/i);
    expect(out).toMatch(/unavailable/);
  });
});

describe("the monitor from T-0505", () => {
  it("fetches and reads the data branch, and never develop", async () => {
    const { readOriginLedger, LEDGER_RELATIVE_PATH } = await import("../src/runner/approvalLedgerWatch.js");
    // develop carries an old-style copy with another date; it must not be what is read.
    const dev = path.join(root, "dev");
    git(root, "clone", "-q", origin, dev);
    git(dev, "checkout", "-q", "develop");
    fs.mkdirSync(path.join(dev, "tools/board"), { recursive: true });
    fs.writeFileSync(path.join(dev, "tools/board/approval-ledger.json"), JSON.stringify({ generated_at: "2020-01-01T00:00:00.000Z", cards: [] }));
    git(dev, "add", "-A");
    git(dev, "commit", "-q", "-m", "old copy");
    git(dev, "push", "-q", "origin", "develop");
    publish(snap({ ageHours: 2 }));

    const real = promisify(execFile);
    const calls = [];
    const execFileFn = (file, args, options) => {
      calls.push(args.join(" "));
      return real(file, args, options);
    };
    const result = await readOriginLedger({ repoRoot: pr, execFileFn });
    expect(result.ok).toBe(true);
    expect(result.generatedAt.toISOString()).toBe(new Date(NOW.getTime() - 2 * HOUR).toISOString());
    expect(LEDGER_RELATIVE_PATH).toBe("approval-ledger.json");
    expect(calls.join("\n")).toContain(BRANCH);
    expect(calls.join("\n")).not.toMatch(/develop/);
  });

  it("falls back to the last fetched copy and flags a failed fetch", async () => {
    const { readOriginLedger } = await import("../src/runner/approvalLedgerWatch.js");
    publish(snap());
    git(pr, "fetch", "-q", "origin");
    git(pr, "remote", "set-url", "origin", path.join(root, "nowhere.git"));
    const result = await readOriginLedger({ repoRoot: pr });
    expect(result.fetchFailed).toBe(true);
    expect(result.ok).toBe(true);
  });

  const watchWith = async ({ open, ledgerAgeHours, created, updates, warnings }) => {
    const { createApprovalLedgerWatch } = await import("../src/runner/approvalLedgerWatch.js");
    return createApprovalLedgerWatch({
      store: { list: async () => (open ? [open] : []), update: async (id, patch) => { updates.push({ id, patch }); return { id, ...patch }; } },
      idAllocator: {},
      repoRoot: root,
      tasksDir: root,
      owned: true,
      enabled: true,
      now: () => NOW,
      startedAt: new Date(NOW.getTime() - 48 * HOUR),
      readLedgerFn: async () => ({ ok: true, generatedAt: new Date(NOW.getTime() - ledgerAgeHours * HOUR), fetchFailed: ledgerAgeHours === 99 }),
      readLastRunFn: async () => ({ at: new Date(NOW.getTime() - HOUR), result: "ok" }),
      createCardFn: async ({ fields }) => { created.push(fields); return { id: "T-9999", ...fields }; },
      logger: { log: () => {}, error: () => {}, warn: (m) => warnings.push(String(m)) }
    });
  };

  it("names the data branch, not develop, in the card's title, steps and acceptance", async () => {
    const { ALERT_TITLE, draftAlertCard, evaluateLedgerWatch } = await import("../src/runner/approvalLedgerWatch.js");
    expect(ALERT_TITLE).not.toMatch(/develop/i);
    const ledger = { ok: true, generatedAt: new Date(NOW.getTime() - 20 * HOUR), fetchFailed: true };
    const evaluation = evaluateLedgerWatch({ ledger, lastRun: null, now: NOW, startedAt: new Date(NOW.getTime() - 48 * HOUR) });
    const fields = draftAlertCard({ evaluation, ledger, lastRun: null, now: NOW, logDir: "/tmp/log" });
    expect(fields.title).toBe(ALERT_TITLE);
    expect(fields.body).not.toMatch(/develop/i);
    expect(fields.body).toContain(BRANCH);
  });

  it("still recognises, and retires, an open alert with the old title, creating no second one", async () => {
    const { ALERT_MARKER, isOwnAlertCard } = await import("../src/runner/approvalLedgerWatch.js");
    const legacy = { id: "T-0500", status: "ready", agent: "dispatch", title: "Approval ledger on develop is stale or its refresh stopped running", body: `${ALERT_MARKER}\n\nold` };
    expect(isOwnAlertCard(legacy)).toBe(true);
    const created = [];
    const updates = [];
    const healthy = await watchWith({ open: legacy, ledgerAgeHours: 1, created, updates, warnings: [] });
    await healthy.tick();
    expect(updates).toEqual([{ id: "T-0500", patch: { status: "retired" } }]);
    expect(created).toEqual([]);

    const created2 = [];
    const stale = await watchWith({ open: legacy, ledgerAgeHours: 30, created: created2, updates: [], warnings: [] });
    await stale.tick();
    expect(created2).toEqual([]);
  });

  it("warns about the data branch, not develop, when the fetch fails", async () => {
    const warnings = [];
    const watch = await watchWith({ open: null, ledgerAgeHours: 99, created: [], updates: [], warnings });
    await watch.tick();
    expect(warnings.join("\n")).toContain(BRANCH);
    expect(warnings.join("\n")).not.toMatch(/develop/);
  });
});

describe("the documents", () => {
  const read = (...p) => fs.readFileSync(path.join(REPO, ...p), "utf8");

  it("describe the new source and the unused old copy", () => {
    for (const text of [read("docs/design/approval-ledger-invariants.md"), read("tools/board/ops/README.md")]) {
      expect(text).toContain(BRANCH);
      expect(text).toMatch(/unused/i);
      expect(text).toMatch(/T-0547/);
      expect(text).not.toMatch(/approvalLedgerRegen|approvalLedgerScheduleDecision/);
    }
  });

  it("tells a branch that changed the ledger to accept the deletion", () => {
    expect(read("tools/board/ops/README.md")).toMatch(/accept the deletion/i);
  });

  it("name history.log and the triggering commit, and no longer latest.log or 16 hours", () => {
    const readme = read("tools/board/ops/README.md");
    expect(readme).toContain("history.log");
    expect(readme).not.toMatch(/latest\.log/);
    expect(readme).not.toMatch(/\b16h\b|16 hours/);
    expect(readme).toMatch(/triggering commit/);
    expect(readme).toContain("BOARD_APPROVAL_SNAPSHOT_SHA");
  });

  it("nothing sets or reads BOARD_APPROVAL_LEDGER", () => {
    for (const dir of ["src", "scripts", "ops"]) {
      const walk = (d) =>
        fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "node_modules" ? [] : walk(path.join(d, e.name))) : [path.join(d, e.name)]));
      for (const file of walk(path.join(BOARD, dir)).filter((f) => /\.(js|yml|md|sh)$/.test(f))) {
        expect(fs.readFileSync(file, "utf8"), file).not.toMatch(/BOARD_APPROVAL_LEDGER(?![A-Z_])/);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// T-0521 fix round 2: the shared check, the parent, removed_ids, a pinned commit, the limits.
// ---------------------------------------------------------------------------------------------

describe("a parent's list is never skipped", () => {
  const good = () => snap({ cards: [card("T-0001"), card("T-0002")] });
  const incompleteAbout = async (pattern) => {
    const result = await load();
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(["incomplete"]);
    expect(result.problems[0].message).toMatch(/parent/i);
    expect(result.problems[0].message).toMatch(pattern);
  };

  it("parent list is an empty object", async () => {
    publish("{}");
    publish(good());
    await incompleteAbout(/empty object/);
  });
  it("parent list is null", async () => {
    publish("null");
    publish(good());
    await incompleteAbout(/null/);
  });
  it("parent cards holds null", async () => {
    publish('{"cards":[null]}');
    publish(good());
    await incompleteAbout(/null/);
  });
  it("parent cards is empty", async () => {
    publish('{"cards":[]}');
    publish(good());
    await incompleteAbout(/empty/);
  });
  it("parent card has no text id", async () => {
    publish('{"cards":[{"id":7}]}');
    publish(good());
    await incompleteAbout(/text id/);
  });
  it("parent commit has no list file", async () => {
    publish(good());
    git(data, "rm", "-q", "approval-ledger.json");
    fs.writeFileSync(path.join(data, "other.txt"), "x");
    git(data, "add", "other.txt");
    git(data, "commit", "-q", "-m", "no file");
    git(data, "push", "-q", "origin", `${BRANCH}:${BRANCH}`);
    publish(good());
    await incompleteAbout(/no list file/);
  });
  it("parent list is not JSON", async () => {
    publish("nope");
    publish(good());
    await incompleteAbout(/not valid JSON/);
  });
  it("a parent with old fields but usable ids passes", async () => {
    publish({ version: 0, old_field: true, cards: [{ id: "T-0001", legacy: 1 }, { id: "T-0002" }] });
    publish(good());
    const result = await load();
    expect(result.problems).toEqual([]);
    expect(result.ok).toBe(true);
  });
  it("a first commit passes without a comparison", async () => {
    publish(good());
    expect((await load()).ok).toBe(true);
  });
  it("a first commit whose message has a line starting with parent passes", async () => {
    publish(good(), "publish\n\nparent 0000000000000000000000000000000000000000\nparent: nothing");
    const result = await load();
    expect(result.problems).toEqual([]);
    expect(result.info.parentSha).toBeNull();
  });
  it("a failed read of the raw commit is not a first commit", async () => {
    publish(good());
    const real = promisify(execFile);
    const execFileFn = (file, args, options) => (args.includes("cat-file") ? Promise.reject(new Error("cat-file broke")) : real(file, args, options));
    const result = await load({ execFileFn });
    expect(result.ok).toBe(false);
    const { describeSnapshot } = await import("../src/lib/approvalSnapshotSource.js");
    expect(describeSnapshot(result)).not.toMatch(/first commit/);
    expect(describeSnapshot(result)).toMatch(/^parent: unavailable$/m);
  });
});

describe("a shallow clone hides nothing", () => {
  it("shallow clone, parent available: the lost card is named", async () => {
    publish(snap({ cards: [card("T-0001"), card("T-0002")] }));
    const head = publish(snap({ cards: [card("T-0001")] }));
    git(pr, "fetch", "-q", "origin", `+refs/heads/${BRANCH}:refs/heads/data-copy`);
    fs.writeFileSync(path.join(pr, ".git/shallow"), `${head}\n`);
    const result = await load();
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.message).join("\n")).toMatch(/T-0002/);
  });
  it("shallow clone, parent not available: incomplete, and the parent's id is named", async () => {
    const parent = publish(snap({ cards: [card("T-0001"), card("T-0002")] }));
    publish(snap({ cards: [card("T-0001")] }));
    git(pr, "fetch", "-q", "--depth=1", `file://${origin}`, `+refs/heads/${BRANCH}:refs/heads/data-copy`);
    const result = await load();
    expect(result.ok).toBe(false);
    expect(codes(result)).toEqual(["incomplete"]);
    expect(result.problems[0].message).toContain(parent);
  });
});

describe("removed_ids is checked in CI too", () => {
  const only = async (pattern) => {
    const result = await load();
    expect(result.problems, "exactly one problem").toHaveLength(1);
    expect(codes(result)).toEqual(["incomplete"]);
    expect(result.problems[0].message).toMatch(pattern);
  };
  it("removed id is not text", async () => {
    publish(snap());
    publish(snap({ removed: [5] }));
    await only(/not text/);
  });
  it("removed id twice", async () => {
    publish(snap({ cards: [card("T-0001"), card("T-0002"), card("T-0003")] }));
    publish(snap({ cards: [card("T-0001"), card("T-0002")], removed: ["T-0003", "T-0003"] }));
    await only(/T-0003.*(twice|repeated)/);
  });
  it("removed id is still in cards", async () => {
    publish(snap());
    publish(snap({ removed: ["T-0002"] }));
    await only(/T-0002.*still in cards/);
  });
  it("removed id was not in the parent", async () => {
    publish(snap());
    publish(snap({ removed: ["T-0099"] }));
    await only(/T-0099.*not in the parent/);
  });
  it("first commit has removed ids", async () => {
    publish(snap({ removed: ["T-0009"] }));
    await only(/first commit.*removed/i);
  });
});

describe("one shared check reads a commit and its parent", () => {
  it("exports checkSnapshotCommit, which the CI loader and the watch both use", async () => {
    const mod = await import("../src/lib/approvalSnapshotSource.js");
    expect(typeof mod.checkSnapshotCommit).toBe("function");
    const watch = fs.readFileSync(path.join(BOARD, "src/runner/approvalLedgerWatch.js"), "utf8");
    expect(watch).toContain("checkSnapshotCommit");
    const sha = publish(snap());
    git(pr, "fetch", "-q", "origin", `+refs/heads/${BRANCH}:refs/heads/data-copy`);
    const result = await mod.checkSnapshotCommit({ cwd: pr, sha });
    expect(result.problems).toEqual([]);
    expect(result.snapshot.cards).toHaveLength(2);
  });
});

describe("the check script: a pinned commit, the age limit", () => {
  let binDir;
  let gitLog;
  beforeEach(() => {
    fs.mkdirSync(path.join(root, "no-cards"));
    binDir = path.join(root, "bin");
    gitLog = path.join(root, "git-calls.log");
    fs.mkdirSync(binDir);
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    fs.writeFileSync(path.join(binDir, "git"), `#!/bin/sh\necho "$@" >> "${gitLog}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  });
  const clean = () => {
    const env = { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH}` };
    for (const key of ["GITHUB_EVENT_NAME", "GITHUB_REF", "GITHUB_SHA", "BOARD_APPROVAL_SNAPSHOT_SHA", "BOARD_APPROVAL_LEDGER_STALE_HOURS"]) delete env[key];
    return env;
  };
  const drift = async (extra = {}) => {
    const provenance = path.join(root, "ASSET_PROVENANCE.md");
    fs.writeFileSync(provenance, "# Provenance\n\nNothing here names a card.\n");
    const env = { ...clean(), BOARD_GIT_CWD: pr, BOARD_TASKS_DIR: path.join(root, "no-cards"), BOARD_TASK_STORE: "fs", ...extra };
    try {
      const { stdout, stderr } = await execFileAsync("node", [path.join(BOARD, "scripts/checkApprovalProvenanceDrift.js"), provenance, "origin/develop"], { cwd: root, env });
      return { code: 0, out: `${stdout}${stderr}` };
    } catch (err) {
      return { code: err.code, out: `${err.stdout}${err.stderr}` };
    }
  };
  const calls = () => (fs.existsSync(gitLog) ? fs.readFileSync(gitLog, "utf8").trim().split("\n").filter(Boolean) : []);
  const freshList = (ageHours = 0.05) => ({ ...snap(), generated_at: new Date(Date.now() - ageHours * HOUR).toISOString() });

  describe("a pinned commit is never replaced by the head", () => {
    const refused = async (value) => {
      publish(freshList());
      const result = await drift({ BOARD_APPROVAL_SNAPSHOT_SHA: value });
      expect(result.code).toBe(1);
      expect(result.out).toContain("BOARD_APPROVAL_SNAPSHOT_SHA");
      expect(result.out).not.toMatch(/Approval provenance drift check passed/);
    };
    it("pinned commit is empty", () => refused(""));
    it("is a short id", async () => {
      const sha = publish(freshList());
      const result = await drift({ BOARD_APPROVAL_SNAPSHOT_SHA: sha.slice(0, 12) });
      expect(result.code).toBe(1);
      expect(result.out).toContain("BOARD_APPROVAL_SNAPSHOT_SHA");
    });
    it("is a branch name", () => refused(BRANCH));
    it("is the id of an annotated tag", async () => {
      publish(freshList());
      git(data, "tag", "-a", "v1", "-m", "tag", "HEAD");
      git(data, "push", "-q", "origin", "refs/tags/v1");
      git(pr, "fetch", "-q", "origin", "refs/tags/v1:refs/tags/v1");
      const tagId = git(pr, "rev-parse", "v1");
      expect(tagId).not.toBe(git(data, "rev-parse", "HEAD"));
      await refused(tagId);
    });
    it("does not exist", () => refused("1".repeat(40)));
    it("is not on the data branch", async () => {
      publish(freshList());
      fs.writeFileSync(path.join(pr, "approval-ledger.json"), JSON.stringify(freshList()));
      git(pr, "add", "approval-ledger.json");
      git(pr, "commit", "-q", "-m", "a valid, fresh list that is not on the branch");
      await refused(git(pr, "rev-parse", "HEAD"));
    });
    it("a pinned commit two behind the head is used", async () => {
      const first = publish(freshList());
      const second = publish(freshList());
      publish(freshList());
      publish(freshList());
      const result = await drift({ BOARD_APPROVAL_SNAPSHOT_SHA: second });
      expect(result.code, result.out).toBe(0);
      expect(result.out).toMatch(new RegExp(`^commit: ${second}$`, "m"));
      expect(result.out).toMatch(new RegExp(`^parent: ${first}$`, "m"));
    });
  });

  describe("a bad limit is refused", () => {
    for (const bad of ["24h", "NaN", "Infinity", "0", "-1"]) {
      it(`stale hours refused: ${bad}`, async () => {
        publish(freshList());
        const result = await drift({ BOARD_APPROVAL_LEDGER_STALE_HOURS: bad });
        expect(result.code).toBe(1);
        expect(result.out).toContain("BOARD_APPROVAL_LEDGER_STALE_HOURS");
        expect(result.out).toContain(bad);
        expect(calls()).toEqual([]);
      });
    }
    for (const [name, extra] of [["unset", {}], ["empty", { BOARD_APPROVAL_LEDGER_STALE_HOURS: "" }]]) {
      it(`stale hours ${name}: 24 applies`, async () => {
        publish(freshList(23));
        expect((await drift(extra)).code).toBe(0);
        publish(freshList(25));
        const old = await drift(extra);
        expect(old.code).toBe(1);
        expect(old.out).toMatch(/older than 24h/);
      });
    }
    it("snapshotProblems refuses a bad limit", async () => {
      const { snapshotProblems } = await import("../src/lib/approvalSnapshotSource.js");
      for (const maxAgeHours of [Infinity, NaN, 0, -1, "24", null]) {
        const problems = snapshotProblems({ snapshot: snap(), parent: null, now: NOW, maxAgeHours });
        expect(problems.map((p) => p.message).join("\n"), String(maxAgeHours)).toMatch(/limit/);
      }
    });
  });

  it("age is taken after the read", async () => {
    publish(snap({ ageHours: 0 }));
    const real = promisify(execFile);
    let clock = new Date(NOW.getTime() + 23 * HOUR);
    const execFileFn = async (file, args, options) => {
      const out = await real(file, args, options);
      if (args.includes("show")) clock = new Date(NOW.getTime() + 25 * HOUR);
      return out;
    };
    const mod = await import("../src/lib/approvalSnapshotSource.js");
    const result = await mod.loadApprovalSnapshot({ cwd: pr, now: () => clock, execFileFn });
    expect(codes(result)).toEqual(["stale"]);
    expect(mod.describeSnapshot(result)).toMatch(/^age: 25\.0h$/m);
  });

  it("a list with an unprintable date fails normally", async () => {
    const sha = publish('{"version":1,"generated_at":{"toString":null},"card_count":1,"removed_ids":[],"cards":[{"id":"T-0001","requires_approval":false,"approved_by":null,"approved_at":null}]}');
    const mod = await import("../src/lib/approvalSnapshotSource.js");
    const result = await load();
    expect(result.ok).toBe(false);
    expect(mod.describeSnapshot(result)).toMatch(new RegExp(`^commit: ${sha}$`, "m"));
    expect(mod.describeSnapshot(result)).toMatch(/FAILED/);
  });
});

describe("the watch sees a broken list", () => {
  const watchFor = async (readLedgerFn, { open = null, created = [], updates = [] } = {}) => {
    const { createApprovalLedgerWatch } = await import("../src/runner/approvalLedgerWatch.js");
    return createApprovalLedgerWatch({
      store: { list: async () => (open ? [open] : []), update: async (id, patch) => { updates.push({ id, patch }); return { id, ...patch }; } },
      idAllocator: {},
      repoRoot: root,
      tasksDir: root,
      owned: true,
      enabled: true,
      now: () => NOW,
      startedAt: new Date(NOW.getTime() - 48 * HOUR),
      readLedgerFn,
      readLastRunFn: async () => ({ at: new Date(NOW.getTime() - HOUR), result: "ok" }),
      createCardFn: async ({ fields }) => { created.push(fields); return { id: "T-9999", ...fields }; },
      logger: { log: () => {}, error: () => {}, warn: () => {} }
    });
  };
  const raised = async (reason) => {
    const { readOriginLedger } = await import("../src/runner/approvalLedgerWatch.js");
    const ledger = await readOriginLedger({ repoRoot: pr });
    expect(ledger.fetchFailed).toBe(false);
    expect(ledger.ok).toBe(false);
    expect(ledger.reason).toMatch(reason);
    const created = [];
    const watch = await watchFor(() => readOriginLedger({ repoRoot: pr }), { created });
    await watch.tick();
    expect(created).toHaveLength(1);
    expect(created[0].body).toMatch(reason);
  };

  it("approver without a date", async () => {
    publish(snap({ cards: [card("T-0001", { requires_approval: true, approved_by: "@DennieSeth", approved_at: null }), card("T-0002")] }));
    await raised(/approved_at|approved_by/);
  });
  it("card_count is wrong", async () => {
    publish(snap({ card_count: 9 }));
    await raised(/card_count/);
  });
  it("a card of the parent is lost", async () => {
    publish(snap());
    publish(snap({ cards: [card("T-0001")] }));
    await raised(/T-0002/);
  });

  describe("with a good, fresh copy already fetched", () => {
    const legacyOpen = async () => {
      const { ALERT_MARKER, ALERT_TITLE, ALERT_AGENT } = await import("../src/runner/approvalLedgerWatch.js");
      return { id: "T-0500", status: "ready", agent: ALERT_AGENT, title: ALERT_TITLE, body: `${ALERT_MARKER}\n\nopen` };
    };
    it("the branch is gone: alert", async () => {
      const { readOriginLedger } = await import("../src/runner/approvalLedgerWatch.js");
      publish(snap({ ageHours: 1 }));
      expect((await readOriginLedger({ repoRoot: pr })).ok).toBe(true);
      git(origin, "update-ref", "-d", `refs/heads/${BRANCH}`);
      const created = [];
      const watch = await watchFor(() => readOriginLedger({ repoRoot: pr }), { created });
      await watch.tick();
      expect(created).toHaveLength(1);
      expect(created[0].body).toMatch(/no board\/approval-data branch/);
    });
    it("a failed fetch keeps an open alert open", async () => {
      const { readOriginLedger } = await import("../src/runner/approvalLedgerWatch.js");
      publish(snap({ ageHours: 1 }));
      expect((await readOriginLedger({ repoRoot: pr })).ok).toBe(true);
      git(pr, "remote", "set-url", "origin", path.join(root, "nowhere.git"));
      const failed = await readOriginLedger({ repoRoot: pr });
      expect(failed.fetchFailed).toBe(true);
      expect(failed.ok).toBe(true);
      const updates = [];
      const open = await legacyOpen();
      const watch = await watchFor(() => readOriginLedger({ repoRoot: pr }), { open, updates });
      await watch.tick();
      expect(updates).toEqual([]);
      git(pr, "remote", "set-url", "origin", origin);
      await watch.tick();
      expect(updates).toEqual([{ id: "T-0500", patch: { status: "retired" } }]);
    });
  });
});

describe("the alert's texts", () => {
  it("the alert names history.log", async () => {
    const { draftAlertCard, evaluateLedgerWatch } = await import("../src/runner/approvalLedgerWatch.js");
    const ledger = { ok: true, generatedAt: new Date(NOW.getTime() - 20 * HOUR), fetchFailed: false };
    const evaluation = evaluateLedgerWatch({ ledger, lastRun: null, now: NOW, startedAt: new Date(NOW.getTime() - 48 * HOUR) });
    const { body } = draftAlertCard({ evaluation, ledger, lastRun: null, now: NOW, logDir: "/tmp/log" });
    expect(body).toContain("/tmp/log/history.log");
    expect(body).not.toMatch(/latest\.log/);
    expect(body).not.toMatch(/\b16h\b/);
  });
});
