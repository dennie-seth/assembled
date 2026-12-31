import { execFile as execFileCb } from "node:child_process";
import { promisify } from "node:util";
import { approvalLedgerProblems } from "./approvalLedger.js";

/**
 * T-0521: where CI and the board read the approval snapshot from.
 *
 * The one source is the data branch `board/approval-data` of this repository (written by
 * `ops/publishApprovalSnapshot.js`, T-0520). Nothing here reads a file of the working tree: a file
 * with the same name in a pull request is never looked at. See docs/design/approval-ledger-invariants.md.
 *
 * `loadApprovalSnapshot` fetches the branch once, works out the head's commit id once, and reads the
 * snapshot and its parent only by those two ids. A publication after the fetch cannot reach the job.
 */

export const APPROVAL_DATA_BRANCH = "board/approval-data";
export const SNAPSHOT_FILE = "approval-ledger.json";
/** How old a snapshot may be before CI refuses it. */
export const DEFAULT_MAX_AGE_HOURS = 24;

const HOUR_MS = 3600_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const SHA = /^[0-9a-f]{40,64}$/;
const execFileAsync = promisify(execFileCb);

const problem = (code, message) => ({ code, message });

/** The complete list of what is wrong with a snapshot, read against its parent (null: no parent). */
export function snapshotProblems({ snapshot, parent = null, now, maxAgeHours = DEFAULT_MAX_AGE_HOURS }) {
  const problems = approvalLedgerProblems(snapshot).map((m) => problem("invalid-ledger", m));
  if (problems.length > 0 && !Array.isArray(snapshot?.cards)) return problems;

  const generatedAt = Date.parse(snapshot.generated_at);
  if (!Number.isNaN(generatedAt)) {
    const ageHours = (now.getTime() - generatedAt) / HOUR_MS;
    if (ageHours < 0) problems.push(problem("future", `the snapshot is dated in the future (${snapshot.generated_at})`));
    else if (ageHours > maxAgeHours) {
      problems.push(problem("stale", `the snapshot is ${ageHours.toFixed(1)}h old, older than ${maxAgeHours}h (generated_at ${snapshot.generated_at})`));
    }
  }

  if (snapshot.card_count !== snapshot.cards.length) {
    problems.push(problem("incomplete", `card_count is ${snapshot.card_count} but the snapshot lists ${snapshot.cards.length} cards`));
  }
  if (!Array.isArray(snapshot.removed_ids)) {
    problems.push(problem("incomplete", "removed_ids is not a list"));
  } else if (parent && Array.isArray(parent.cards)) {
    const present = new Set(snapshot.cards.map((c) => c?.id));
    const removed = new Set(snapshot.removed_ids);
    for (const c of parent.cards) {
      if (c && !present.has(c.id) && !removed.has(c.id)) {
        problems.push(problem("incomplete", `${c.id} was in the parent commit's snapshot and is in neither cards nor removed_ids`));
      }
    }
  }
  return problems;
}

async function gitOut(execFileFn, cwd, args) {
  const { stdout } = await execFileFn("git", args, { cwd, maxBuffer: MAX_BUFFER });
  return String(stdout);
}

/** Reads `<sha>:approval-ledger.json` as a regular file. Throws `{ code: "missing" }` when absent. */
async function readSnapshotAt(execFileFn, cwd, sha) {
  const entry = (await gitOut(execFileFn, cwd, ["ls-tree", sha, "--", SNAPSHOT_FILE])).trim();
  if (!/^100(644|755) blob /.test(entry)) {
    const err = new Error(`${SNAPSHOT_FILE} is not in commit ${sha}`);
    err.code = "missing";
    throw err;
  }
  return gitOut(execFileFn, cwd, ["show", `${sha}:${SNAPSHOT_FILE}`]);
}

const UNAVAILABLE = "unavailable";

/**
 * Fetches the data branch and checks its head. Never throws: the result is
 * `{ ok, problems, info, ledger }`, with `info` holding what is known (`sha`, `parentSha`, `date`,
 * `ageHours`, `cardCount`; each `null` when unknown) so a failure can still be logged.
 */
export async function loadApprovalSnapshot({
  cwd,
  remote = "origin",
  execFileFn = execFileAsync,
  now = () => new Date(),
  maxAgeHours = DEFAULT_MAX_AGE_HOURS
}) {
  const info = { sha: null, parentSha: null, date: null, ageHours: null, cardCount: null };
  const fail = (problems, ledger = null) => ({ ok: false, problems, info, ledger });
  const at = now();

  // A private ref per job: the head is fetched once, and read once.
  const ref = `refs/board-approval-snapshot/${process.pid}-${at.getTime()}`;
  try {
    await execFileFn("git", ["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${APPROVAL_DATA_BRANCH}:${ref}`], { cwd, maxBuffer: MAX_BUFFER });
  } catch (err) {
    const text = `${err.stderr ?? ""}${err.message ?? ""}`;
    if (/couldn't find remote ref/i.test(text)) {
      return fail([problem("missing", `${remote} has no ${APPROVAL_DATA_BRANCH} branch, so there is no approval snapshot`)]);
    }
    return fail([problem("fetch-failed", `could not fetch ${APPROVAL_DATA_BRANCH} from ${remote} (no other copy is used): ${String(err.message).split("\n")[0]}`)]);
  }

  let sha;
  try {
    sha = (await gitOut(execFileFn, cwd, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
    if (!SHA.test(sha)) throw new Error(`not a commit id: ${sha}`);
  } catch (err) {
    return fail([problem("fetch-failed", `could not resolve the fetched ${APPROVAL_DATA_BRANCH}: ${err.message}`)]);
  } finally {
    // The commit id is all that is used from here on.
    await execFileFn("git", ["update-ref", "-d", ref], { cwd }).catch(() => {});
  }
  info.sha = sha;

  let parentSha = null;
  try {
    const parts = (await gitOut(execFileFn, cwd, ["rev-list", "--parents", "-n", "1", sha])).trim().split(/\s+/);
    parentSha = parts[1] ?? null;
  } catch (err) {
    return fail([problem("fetch-failed", `could not read the parent of ${sha}: ${err.message}`)]);
  }
  info.parentSha = parentSha;

  let snapshot;
  try {
    snapshot = JSON.parse(await readSnapshotAt(execFileFn, cwd, sha));
  } catch (err) {
    if (err.code === "missing") return fail([problem("missing", `commit ${sha} on ${APPROVAL_DATA_BRANCH} has no ${SNAPSHOT_FILE}`)]);
    if (err instanceof SyntaxError) return fail([problem("invalid-json", `${SNAPSHOT_FILE} in ${sha} is not valid JSON: ${err.message}`)]);
    return fail([problem("fetch-failed", `could not read ${SNAPSHOT_FILE} in ${sha}: ${err.message}`)]);
  }

  if (snapshot && typeof snapshot === "object") {
    if (Array.isArray(snapshot.cards)) info.cardCount = snapshot.cards.length;
    const generated = Date.parse(snapshot.generated_at);
    if (!Number.isNaN(generated)) {
      info.date = new Date(generated).toISOString();
      info.ageHours = (at.getTime() - generated) / HOUR_MS;
    }
  }

  let parent = null;
  const extra = [];
  if (parentSha) {
    try {
      parent = JSON.parse(await readSnapshotAt(execFileFn, cwd, parentSha));
    } catch (err) {
      extra.push(problem("incomplete", `the parent commit ${parentSha} has no readable snapshot to compare with: ${err.message}`));
    }
  }

  const problems = [...snapshotProblems({ snapshot, parent, now: at, maxAgeHours }), ...extra];
  return { ok: problems.length === 0, problems, info, ledger: snapshot };
}

/** The lines a job logs about the snapshot: what is known, and "unavailable" for the rest. */
export function describeSnapshot(result) {
  const { info, problems } = result;
  const value = (v) => (v === null || v === undefined ? UNAVAILABLE : String(v));
  const lines = [
    "approval snapshot (board/approval-data):",
    `commit: ${value(info.sha)}`,
    `parent: ${info.sha ? (info.parentSha ?? "none (first commit)") : UNAVAILABLE}`,
    `date: ${value(info.date)}`,
    `age: ${info.ageHours === null ? UNAVAILABLE : `${info.ageHours.toFixed(1)}h`}`,
    `cards: ${value(info.cardCount)}`
  ];
  for (const p of problems) lines.push(`FAILED (${p.code}): ${p.message}`);
  return lines.join("\n");
}

/**
 * The snapshot a plain `git fetch` last left in the remote-tracking ref `origin/board/approval-data`,
 * or null when there is none (or it cannot be read). Does not fetch, and never reads the working tree.
 * For callers that only need an answer while the board is unreachable (checkApproval.js).
 */
export async function readFetchedSnapshot({ cwd, remote = "origin", execFileFn = execFileAsync }) {
  try {
    const sha = (await gitOut(execFileFn, cwd, ["rev-parse", "--verify", `refs/remotes/${remote}/${APPROVAL_DATA_BRANCH}^{commit}`])).trim();
    if (!SHA.test(sha)) return null;
    const parsed = JSON.parse(await readSnapshotAt(execFileFn, cwd, sha));
    return parsed && Array.isArray(parsed.cards) ? parsed : null;
  } catch {
    return null;
  }
}
