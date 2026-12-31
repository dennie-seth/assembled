#!/usr/bin/env node
/**
 * T-0520: publishes the approval snapshot to its own data branch, `board/approval-data`.
 *
 * The approval ledger is generated data, so it gets a branch of its own instead of living only on
 * `develop`. This module is the only code that writes to that branch, and that branch is the only
 * thing it writes to: every push goes to the one exported constant, `APPROVAL_DATA_BRANCH`.
 *
 * Properties (each is pinned by `test/ops/publishApprovalSnapshot.test.js`):
 *
 * - Append-only. A publication is one new commit on top of the branch's head on origin, pushed
 *   plainly. A refused push is fetched and tried once more, then reported. There is no force push,
 *   history rewrite or branch deletion anywhere in this code.
 * - Own history. The first publication creates the branch from nothing; it never shares history
 *   with develop and holds three files: the snapshot, a README and one workflow.
 * - The checkout is not touched. All git work happens in a temporary directory that is removed
 *   afterwards, also after a failure. The checkout is only asked for its remote URL.
 * - Every card that was in the previous snapshot and is not in the new export is asked for by id
 *   from the task store, separately from the export's list. Only a clear "does not exist" puts it
 *   in `removed_ids`; an existing card, or a failed question, publishes nothing.
 * - More than `MAX_REMOVED_WITHOUT_OVERRIDE` removals publish nothing, unless a person runs this
 *   module by hand with `--allow-bulk-deletions=<exact number>`. The timer never does.
 *
 * - The first publication is made by hand. The timer never creates the branch: when it is missing
 *   the publication does nothing and reports WAITING. A person creates it with `--first-publication`,
 *   which refuses once the branch exists (checked again on every attempt).
 * - Every attempt exports anew after its own fetch. The new tree is built from the three files alone
 *   in a throw-away index with the fetched commit as parent; the old tree is never checked out.
 *
 *   node tools/board/ops/publishApprovalSnapshot.js [--first-publication | --allow-bulk-deletions=N]
 */
import path from "node:path";
import fs from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { approvalLedgerProblems } from "../src/lib/approvalLedger.js";
import { APPROVAL_DATA_BRANCH, SNAPSHOT_FILE } from "../src/lib/approvalSnapshotSource.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const execFileAsync = promisify(execFileCb);

/** The one branch this module may push to. */
// Defined in src/lib/approvalSnapshotSource.js (T-0521), where the readers live too.
export { APPROVAL_DATA_BRANCH, SNAPSHOT_FILE };
/** More removals than this since the previous snapshot publish nothing without the manual override. */
export const MAX_REMOVED_WITHOUT_OVERRIDE = 5;

export const README_FILE = "README.md";
export const WORKFLOW_FILE = ".github/workflows/verify-approval-snapshot.yml";

const BRANCH_REF = `refs/heads/${APPROVAL_DATA_BRANCH}`;
const EXPORTER_PATH = path.resolve(HERE, "../scripts/exportApprovalLedger.js");
const DEFAULT_TASKS_DIR = path.resolve(HERE, "../../../tasks");
const MAX_PUSH_ATTEMPTS = 2;
/** Fixed buffer for everything read from git or the exporter: a snapshot can be well over 1 MB. */
const MAX_BUFFER = 64 * 1024 * 1024;

/** What a person runs to create the branch. The timer never does. */
export const FIRST_PUBLICATION_COMMAND = "cd tools/board && npm run publish:approval-snapshot -- --first-publication";

/**
 * Removes user names, passwords and tokens from every URL in a text (`scheme://user:pass@host` becomes
 * `scheme://***@host`). Everything that can reach a result, the console or a log goes through this,
 * because git copies the remote's URL into its error messages.
 */
export function redactSecrets(text) {
  return String(text ?? "").replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s'"]*@/gi, "$1***@");
}

const GIT_IDENTITY = {
  GIT_AUTHOR_NAME: "board-approval-publisher",
  GIT_AUTHOR_EMAIL: "board@localhost.invalid",
  GIT_COMMITTER_NAME: "board-approval-publisher",
  GIT_COMMITTER_EMAIL: "board@localhost.invalid"
};

export const README_TEXT = `# board/approval-data

This branch is **generated**. It holds the board's approval snapshot, and nothing else is meant to
live here. Do not edit it by hand.

- \`${SNAPSHOT_FILE}\` is the approval ledger (\`id\`, \`requires_approval\`, \`approved_by\`,
  \`approved_at\` for every card), plus \`card_count\` and \`removed_ids\` (the cards that were in the
  previous snapshot and were confirmed deleted from the board's task store).
- Each publication is one new commit on top of the last. History is never rewritten, so every older
  snapshot can be read with \`git show <commit>:${SNAPSHOT_FILE}\`.
- \`${WORKFLOW_FILE}\` runs on every push to this branch and checks the new snapshot.

The branch is written by \`tools/board/ops/publishApprovalSnapshot.js\` on the board host.
`;

/** The check the workflow runs in its snapshot checkout. Reads only the commit named by SNAPSHOT_SHA. */
export const SNAPSHOT_CHECK_SCRIPT = `
import { execFileSync } from "node:child_process";
const sha = process.env.SNAPSHOT_SHA || "";
const problems = [];
if (!/^[0-9a-f]{40,64}$/.test(sha)) {
  console.error("SNAPSHOT_SHA is not a commit id: " + sha);
  process.exit(1);
}
function git(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}
function show(rev) {
  return JSON.parse(git(["show", rev + ":${SNAPSHOT_FILE}"]));
}
// The parent comes from the raw commit's header lines. rev-list and "sha^" hide it in a shallow clone, and a
// line of the message that starts with "parent" is not one of them (the header ends at the first blank line).
let parentSha = null;
for (const line of git(["cat-file", "commit", sha]).split("\\n\\n")[0].split("\\n")) {
  const match = /^parent ([0-9a-f]{40,64})$/.exec(line);
  if (match) {
    parentSha = match[1];
    break;
  }
}
const hasParent = parentSha !== null;
// Only a parent whose list has a non-empty cards list of objects with a text id can be compared with.
function parentCardIds() {
  let parsed;
  try {
    parsed = show(parentSha);
  } catch (error) {
    problems.push("the parent commit " + parentSha + " has no readable list: " + String(error.message).split("\\n")[0]);
    return null;
  }
  const cards = parsed && typeof parsed === "object" ? parsed.cards : null;
  if (!Array.isArray(cards) || cards.length === 0) {
    problems.push("the parent list of " + parentSha + " has no cards, so nothing can be compared with it");
    return null;
  }
  if (cards.some((card) => !card || typeof card.id !== "string" || card.id === "")) {
    problems.push("a card of the parent list of " + parentSha + " has no text id");
    return null;
  }
  return cards.map((card) => card.id);
}
const snapshot = show(sha);
if (!Array.isArray(snapshot.cards) || snapshot.cards.length === 0) {
  console.error("the snapshot has no cards");
  process.exit(1);
}
const ids = new Set(snapshot.cards.map((card) => card.id));
if (snapshot.card_count !== snapshot.cards.length) {
  problems.push("card_count is " + snapshot.card_count + " but the snapshot lists " + snapshot.cards.length + " cards");
}
if (!Array.isArray(snapshot.removed_ids)) {
  problems.push("removed_ids is not a list");
} else {
  const removed = new Set(snapshot.removed_ids);
  if (removed.size !== snapshot.removed_ids.length) {
    const seen = new Set();
    for (const id of snapshot.removed_ids) {
      if (seen.has(id)) problems.push(id + " is repeated in removed_ids");
      seen.add(id);
    }
  }
  if (!hasParent) {
    if (removed.size > 0) problems.push("a first snapshot has removed_ids: " + [...removed].join(", "));
  } else {
    const parentIds = parentCardIds();
    if (parentIds) {
      const missing = parentIds.filter((id) => !ids.has(id));
      for (const id of missing) {
        if (!removed.has(id)) problems.push(id + " is missing since the parent commit and is not in removed_ids");
      }
      for (const id of removed) {
        if (!missing.includes(id)) problems.push(id + " is in removed_ids but was not in the parent or is still present");
      }
    }
  }
}
if (problems.length > 0) {
  console.error(problems.join("\\n"));
  process.exit(1);
}
console.log("snapshot " + sha + " is consistent with its parent (" + snapshot.card_count + " cards)");
`.trimStart();

/** The workflow file committed on the data branch. */
export function renderWorkflow() {
  const script = SNAPSHOT_CHECK_SCRIPT.trimEnd()
    .split("\n")
    .map((line) => (line === "" ? "" : `          ${line}`))
    .join("\n");
  return `name: verify-approval-snapshot

# Generated by tools/board/ops/publishApprovalSnapshot.js (T-0520). Runs on every publication to
# this branch: checks the snapshot of the triggering commit against its parent, then runs develop's
# own drift check with that snapshot. The snapshot always comes from the commit that triggered the
# run, never from wherever the branch has moved to since.
on:
  push:
    branches: [${APPROVAL_DATA_BRANCH}]

permissions:
  contents: read

concurrency:
  group: verify-approval-snapshot-\${{ github.sha }}
  cancel-in-progress: false

jobs:
  verify:
    name: approval snapshot vs its parent and develop's drift check
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with:
          ref: develop
          fetch-depth: 0
          path: develop

      - uses: actions/checkout@v4
        with:
          ref: \${{ github.sha }}
          fetch-depth: 2
          path: snapshot

      - uses: actions/setup-node@v4
        with:
          node-version: "20"
          cache: "npm"
          cache-dependency-path: develop/tools/board/package-lock.json

      - run: npm ci
        working-directory: develop/tools/board

      - name: Compare the snapshot with its parent
        working-directory: snapshot
        env:
          SNAPSHOT_SHA: \${{ github.sha }}
        run: |
          node --input-type=module - <<'SNAPSHOT_CHECK'
${script}
          SNAPSHOT_CHECK

      - name: Run develop's drift check with the new snapshot
        working-directory: develop
        env:
          BOARD_APPROVAL_SNAPSHOT_SHA: \${{ github.sha }}
        run: node tools/board/scripts/checkApprovalProvenanceDrift.js "$GITHUB_WORKSPACE/develop/ASSET_PROVENANCE.md" "origin/develop"
`;
}

async function run(execFileFn, cwd, args, env) {
  return execFileFn("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    maxBuffer: MAX_BUFFER,
    env: { ...process.env, ...GIT_IDENTITY, ...env }
  });
}

function fail(reason, message) {
  return { ok: false, reason, message: redactSecrets(message) };
}

function validateLedger(ledger) {
  if (!ledger || !Array.isArray(ledger.cards) || ledger.cards.length === 0) {
    return fail("no-cards", "the export has no cards -- nothing is published");
  }
  const problems = approvalLedgerProblems(ledger);
  if (problems.length > 0) {
    return fail("ledger-problems", `the export is not a valid ledger -- nothing is published: ${problems.join("; ")}`);
  }
  return null;
}

/** Previous snapshot's card ids, or a failure result when it cannot be read. */
async function readPreviousIds(execFileFn, dir, commit) {
  try {
    // Only a regular file counts: a link on the branch is never followed.
    const { stdout: entry } = await run(execFileFn, dir, ["ls-tree", commit, "--", SNAPSHOT_FILE]);
    if (!/^100(644|755) blob /.test(entry)) throw new Error(`${SNAPSHOT_FILE} is not a regular file`);
    const { stdout } = await run(execFileFn, dir, ["show", `${commit}:${SNAPSHOT_FILE}`]);
    const parsed = JSON.parse(stdout);
    if (!parsed || !Array.isArray(parsed.cards) || parsed.cards.length === 0 || parsed.cards.some((c) => !c || typeof c.id !== "string" || c.id === "")) {
      throw new Error("no usable cards list");
    }
    return { ids: parsed.cards.map((c) => c.id) };
  } catch (err) {
    return {
      failure: fail(
        "previous-snapshot-unreadable",
        `the snapshot on ${APPROVAL_DATA_BRANCH} is unreadable (${err.message}) -- nothing is published`
      )
    };
  }
}

/** Asks the store for every missing card. Returns removed ids, or a failure result. */
async function confirmRemoved(store, missing) {
  const removed = [];
  for (const id of missing) {
    let found;
    try {
      found = await store.get(id);
    } catch (err) {
      return { failure: fail("store-check-failed", `could not ask the task store for ${id}: ${err.message} -- nothing is published`) };
    }
    if (found) {
      return { failure: fail("card-still-exists", `${id} is missing from the export but the task store still has it -- nothing is published`) };
    }
    removed.push(id);
  }
  return { removed };
}

function checkDeletionCount(removed, allowBulkDeletions) {
  if (allowBulkDeletions !== undefined && allowBulkDeletions !== removed.length) {
    return fail(
      "bulk-count-mismatch",
      `${removed.length} card(s) are gone since the previous snapshot, not ${allowBulkDeletions} -- nothing is published`
    );
  }
  if (removed.length > MAX_REMOVED_WITHOUT_OVERRIDE && allowBulkDeletions === undefined) {
    return fail(
      "too-many-removed",
      `${removed.length} cards are gone since the previous snapshot (limit ${MAX_REMOVED_WITHOUT_OVERRIDE}) -- ` +
        `nothing is published. After a deliberate bulk delete run: node tools/board/ops/publishApprovalSnapshot.js --allow-bulk-deletions=${removed.length}`
    );
  }
  return null;
}

/**
 * One publication. Never throws for an expected failure; returns `{ ok, reason, message, ... }`.
 *
 * @param {object} p
 * @param {object} [p.ledger] exported ledger (`buildApprovalLedger` shape), used when no `exportLedger`
 * @param {() => Promise<object>} [p.exportLedger] exports anew; called once per attempt, after its fetch
 * @param {{get: (id: string) => Promise<object|null>}} [p.store] asked for each missing card by id
 * @param {() => Promise<{get: Function}>} [p.openStore] used instead of `store`: called once per attempt,
 *   after the branch check and before the export; throws when the store is missing
 * @param {string} p.remoteUrl where the data branch lives
 * @param {number} [p.allowBulkDeletions] the exact number of removals a person accepts (manual only)
 * @param {boolean} [p.firstPublication] manual only: create the branch; refused once it exists
 */
export async function publishApprovalSnapshot({
  ledger,
  exportLedger = async () => ledger,
  store: givenStore,
  openStore,
  remoteUrl,
  allowBulkDeletions,
  firstPublication = false,
  tmpRoot = os.tmpdir(),
  execFileFn = execFileAsync
}) {
  const work = await fs.mkdtemp(path.join(tmpRoot, "approval-publish-"));
  try {
    let lastRefusal = "";
    for (let attempt = 1; attempt <= MAX_PUSH_ATTEMPTS; attempt += 1) {
      const dir = path.join(work, `attempt-${attempt}`);
      await fs.mkdir(dir);
      await run(execFileFn, dir, ["init", "-q", "-b", "publish"]);

      let head;
      try {
        const { stdout } = await run(execFileFn, dir, ["ls-remote", remoteUrl, BRANCH_REF]);
        head = stdout.trim().split(/\s+/)[0] || null;
      } catch (err) {
        return fail("remote-unreachable", `could not list ${APPROVAL_DATA_BRANCH} on the remote: ${err.message}`);
      }

      // Checked on every attempt: the branch may have appeared (or not) since the last one.
      if (head && firstPublication) {
        return fail("branch-exists", `${APPROVAL_DATA_BRANCH} already exists -- --first-publication publishes nothing`);
      }
      if (!head && !firstPublication) {
        return {
          ok: true,
          waiting: true,
          reason: "waiting-for-first-publication",
          message: `${APPROVAL_DATA_BRANCH} does not exist yet; a person creates it with: ${FIRST_PUBLICATION_COMMAND}`
        };
      }

      let parent = null;
      let previousIds = [];
      if (head) {
        try {
          await run(execFileFn, dir, ["fetch", "-q", remoteUrl, BRANCH_REF]);
        } catch (err) {
          return fail("fetch-failed", `could not fetch ${APPROVAL_DATA_BRANCH}: ${err.message}`);
        }
        parent = (await run(execFileFn, dir, ["rev-parse", "FETCH_HEAD^{commit}"])).stdout.trim();
        const previous = await readPreviousIds(execFileFn, dir, parent);
        if (previous.failure) return previous.failure;
        previousIds = previous.ids;
      }

      // The store is looked for only now: WAITING and a refused flag never needed it. A missing store
      // publishes nothing, before the exporter or the store opens it (both would create a database).
      let store = givenStore;
      if (!store) {
        try {
          store = await openStore();
        } catch (err) {
          return fail("store-check-failed", `the task store is not usable: ${err.message}`);
        }
      }

      // Export only now, so the data put on top is never older than the parent it sits on.
      let exported;
      try {
        exported = await exportLedger();
      } catch (err) {
        return fail("export-failed", `the export failed: ${err.stderr || err.message}`);
      }
      const invalid = validateLedger(exported);
      if (invalid) return invalid;

      const exportedIds = new Set(exported.cards.map((c) => c.id));
      const missing = previousIds.filter((id) => !exportedIds.has(id)).sort();
      const confirmed = await confirmRemoved(store, missing);
      if (confirmed.failure) return confirmed.failure;
      const removedIds = confirmed.removed;
      const countProblem = checkDeletionCount(removedIds, allowBulkDeletions);
      if (countProblem) return countProblem;

      // The new tree holds three regular files and nothing else. It is built in a throw-away index, so
      // neither the old tree nor anything from it is ever written to disk.
      const snapshot = { ...exported, card_count: exported.cards.length, removed_ids: removedIds };
      const files = new Map([
        [SNAPSHOT_FILE, `${JSON.stringify(snapshot, null, 2)}\n`],
        [README_FILE, README_TEXT],
        [WORKFLOW_FILE, renderWorkflow()]
      ]);
      const blobDir = path.join(work, `blobs-${attempt}`);
      await fs.mkdir(blobDir);
      const indexEnv = { GIT_INDEX_FILE: path.join(work, `index-${attempt}`) };
      let n = 0;
      for (const [name, content] of files) {
        const blobPath = path.join(blobDir, `${(n += 1)}.blob`);
        await fs.writeFile(blobPath, content, "utf8");
        const { stdout: blob } = await run(execFileFn, dir, ["hash-object", "-w", "--", blobPath]);
        await run(execFileFn, dir, ["update-index", "--add", "--cacheinfo", `100644,${blob.trim()},${name}`], indexEnv);
      }
      const tree = (await run(execFileFn, dir, ["write-tree"], indexEnv)).stdout.trim();
      const message = `[auto] approval snapshot (${snapshot.card_count} card(s), ${removedIds.length} removed)\n\nAutomated-by: publishApprovalSnapshot.js`;
      const commitArgs = ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message];
      const commit = (await run(execFileFn, dir, commitArgs)).stdout.trim();

      try {
        await run(execFileFn, dir, ["push", "-q", remoteUrl, `${commit}:${BRANCH_REF}`]);
      } catch (err) {
        lastRefusal = err.stderr || err.message;
        continue; // the branch moved under us: fetch it again and build on top of it
      }
      return { ok: true, reason: "published", commit, removedIds, cardCount: snapshot.card_count };
    }
    return fail("push-refused", `the push to ${APPROVAL_DATA_BRANCH} was refused twice: ${String(lastRefusal).trim()}`);
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}

/**
 * Works out, once, which store the export and the check of missing cards both use: its kind and its
 * absolute path, from the given `env` only. A relative path counts from the repository root.
 */
async function resolveStore(env, repoRoot) {
  const kind = env.BOARD_TASK_STORE || "db";
  if (kind === "db") {
    const { DEFAULT_DB_PATH } = await import("../src/lib/db/connection.js");
    const target = env.BOARD_DB_PATH ? path.resolve(repoRoot, env.BOARD_DB_PATH) : DEFAULT_DB_PATH;
    return { kind, target, envPatch: { BOARD_TASK_STORE: kind, BOARD_DB_PATH: target } };
  }
  const target = env.BOARD_TASKS_DIR ? path.resolve(repoRoot, env.BOARD_TASKS_DIR) : DEFAULT_TASKS_DIR;
  return { kind, target, envPatch: { BOARD_TASK_STORE: kind, BOARD_TASKS_DIR: target } };
}

/** The database file or card folder must exist before anything opens it; opening would create it. */
async function assertStoreExists({ kind, target }) {
  try {
    const stat = await fs.stat(target);
    if (kind === "db" ? !stat.isFile() : !stat.isDirectory()) throw new Error("wrong kind of path");
  } catch {
    throw new Error(`the ${kind === "db" ? "database file" : "card folder"} does not exist: ${target}`);
  }
}

/** Opens the resolved store, returning something that can answer `get(id)`. */
async function openTaskStore({ kind, target }) {
  if (kind === "db") {
    const { openDb } = await import("../src/lib/db/connection.js");
    const { DbTaskStore } = await import("../src/lib/db/dbTaskStore.js");
    const db = openDb(target);
    return { get: (id) => new DbTaskStore(db).get(id), close: () => db.close() };
  }
  const { FsTaskStore } = await import("../src/lib/fsTaskStore.js");
  const store = new FsTaskStore(target);
  return { get: (id) => store.get(id), close: () => {} };
}

/**
 * Export now, then publish. The export runs the unchanged exporter into a temporary directory
 * (never the checkout); the store is then asked about missing cards separately.
 */
export async function runPublication({
  env = process.env,
  execFileFn = execFileAsync,
  repoRoot = env.BOARD_REPO_ROOT ? path.resolve(env.BOARD_REPO_ROOT) : path.resolve(HERE, "../../.."),
  tmpRoot = os.tmpdir(),
  allowBulkDeletions,
  firstPublication = false
} = {}) {
  const remote = env.BOARD_LEDGER_EXPORT_REMOTE || "origin";
  const exportDir = await fs.mkdtemp(path.join(tmpRoot, "approval-export-"));
  let store;
  try {
    let remoteUrl;
    try {
      remoteUrl = (await execFileFn("git", ["-C", repoRoot, "remote", "get-url", remote])).stdout.trim();
    } catch (err) {
      return fail("remote-unknown", `could not read the URL of remote '${remote}': ${err.message}`);
    }

    const resolved = await resolveStore(env, repoRoot);
    const out = path.join(exportDir, "ledger.json");
    // Runs once per attempt, after that attempt's fetch (see publishApprovalSnapshot).
    const exportLedger = async () => {
      await execFileFn("node", [EXPORTER_PATH, out], { cwd: repoRoot, maxBuffer: MAX_BUFFER, env: { ...env, ...resolved.envPatch } });
      return JSON.parse(await fs.readFile(out, "utf8"));
    };
    // Called after the branch check, before every export: look first, open (once) second.
    const openStore = async () => {
      await assertStoreExists(resolved);
      store ??= await openTaskStore(resolved);
      return store;
    };
    return await publishApprovalSnapshot({ exportLedger, openStore, remoteUrl, allowBulkDeletions, firstPublication, tmpRoot, execFileFn });
  } finally {
    try {
      store?.close();
    } catch {
      // closing a store that never opened cleanly is not a second failure
    }
    await fs.rm(exportDir, { recursive: true, force: true });
  }
}

const isMainModule = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMainModule) {
  const flag = process.argv.slice(2).find((a) => a.startsWith("--allow-bulk-deletions="));
  let allowBulkDeletions;
  if (flag) {
    const value = flag.slice("--allow-bulk-deletions=".length);
    if (!/^\d+$/.test(value)) {
      console.error("publishApprovalSnapshot: --allow-bulk-deletions needs the exact number of deleted cards, e.g. --allow-bulk-deletions=12");
      process.exit(1);
    }
    allowBulkDeletions = Number(value);
  }
  const firstPublication = process.argv.slice(2).includes("--first-publication");
  runPublication({ allowBulkDeletions, firstPublication }).then((result) => {
    const line = !result.ok || result.waiting
      ? `${result.reason}: ${result.message}`
      : `published ${result.commit} (${result.cardCount} cards, ${result.removedIds.length} removed)`;
    console.log(redactSecrets(line));
    // WAITING is not a published snapshot: by hand it is an error, the person asked for a publication.
    process.exitCode = result.ok && !result.waiting ? 0 : 1;
  });
}
