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
 * `checkSnapshotCommit` is the one check of a commit and its parent: it reads both from the local git
 * objects and returns everything that is wrong with the list except its age (each caller judges the
 * age against its own clock and limit). CI's `loadApprovalSnapshot` and the board's watch both use it.
 *
 * `loadApprovalSnapshot` fetches the branch once, works out the head's commit id once (or checks the
 * pinned one), and reads the snapshot and its parent only by those ids. A publication after the fetch
 * cannot reach the job.
 */

export const APPROVAL_DATA_BRANCH = "board/approval-data";
export const SNAPSHOT_FILE = "approval-ledger.json";
/** How old a snapshot may be before CI refuses it. */
export const DEFAULT_MAX_AGE_HOURS = 24;
export const STALE_HOURS_VARIABLE = "BOARD_APPROVAL_LEDGER_STALE_HOURS";
export const PINNED_SHA_VARIABLE = "BOARD_APPROVAL_SNAPSHOT_SHA";

const HOUR_MS = 3600_000;
const MAX_BUFFER = 64 * 1024 * 1024;
const SHA = /^[0-9a-f]{40,64}$/;
const execFileAsync = promisify(execFileCb);

const problem = (code, message) => ({ code, message });
const isTextId = (v) => typeof v === "string" && v !== "";
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** `BOARD_APPROVAL_LEDGER_STALE_HOURS`: unset or empty is 24; anything else must be a finite number above 0. */
export function parseStaleHours(raw) {
  if (raw === undefined || raw === null || raw === "") return { ok: true, hours: DEFAULT_MAX_AGE_HOURS };
  const text = String(raw).trim();
  const hours = /^\d+(\.\d+)?$/.test(text) ? Number(text) : Number.NaN;
  if (Number.isFinite(hours) && hours > 0) return { ok: true, hours };
  return { ok: false, message: `${STALE_HOURS_VARIABLE} is "${raw}"; it must be a finite number of hours above 0 (unset or empty means ${DEFAULT_MAX_AGE_HOURS})` };
}

const validLimit = (hours) => typeof hours === "number" && Number.isFinite(hours) && hours > 0;

/** The problems of the age alone: a limit that is not usable, a future date, a date past the limit. */
export function ageProblems({ snapshot, now, maxAgeHours = DEFAULT_MAX_AGE_HOURS }) {
  if (!validLimit(maxAgeHours)) return [problem("bad-limit", `the age limit (${String(maxAgeHours)}) is not a finite number of hours above 0`)];
  if (!isObject(snapshot) || typeof snapshot.generated_at !== "string") return [];
  const generatedAt = Date.parse(snapshot.generated_at);
  if (Number.isNaN(generatedAt)) return [];
  const ageHours = (now.getTime() - generatedAt) / HOUR_MS;
  if (ageHours < 0) return [problem("future", `the snapshot is dated in the future (${snapshot.generated_at})`)];
  if (ageHours > maxAgeHours) {
    return [problem("stale", `the snapshot is ${ageHours.toFixed(1)}h old, older than ${maxAgeHours}h (generated_at ${snapshot.generated_at})`)];
  }
  return [];
}

/**
 * What the parent commit's list must be for a comparison: an object whose `cards` is a non-empty list of
 * objects with a text `id`. Nothing else about it is judged. Returns `{ ids }` or `{ message }`.
 */
export function parentCardIds(parsed) {
  if (parsed === null) return { message: "the parent list is null" };
  if (!isObject(parsed)) return { message: "the parent list is not an object" };
  if (Object.keys(parsed).length === 0) return { message: "the parent list is an empty object" };
  if (!Array.isArray(parsed.cards)) return { message: "the parent list has no cards list" };
  if (parsed.cards.length === 0) return { message: "the parent cards list is empty" };
  const ids = [];
  for (const card of parsed.cards) {
    if (card === null || card === undefined) return { message: "the parent cards list holds null" };
    if (!isObject(card)) return { message: "the parent cards list holds an entry that is not an object" };
    if (!isTextId(card.id)) return { message: "a parent card has no text id" };
    ids.push(card.id);
  }
  return { ids };
}

/**
 * Everything wrong with a list apart from its age. `parent` is `{ kind: "first" }` (a commit without a
 * parent), `{ kind: "ids", ids }` or `{ kind: "unknown" }` (the parent's own problem is reported by the
 * caller, so nothing is compared with it).
 */
export function contentProblems({ snapshot, parent }) {
  let found;
  try {
    found = approvalLedgerProblems(snapshot).map((m) => problem("invalid-ledger", m));
  } catch (err) {
    return [problem("invalid-ledger", `the list could not be examined: ${err.message}`)];
  }
  if (!isObject(snapshot) || !Array.isArray(snapshot.cards)) return found;

  if (snapshot.card_count !== snapshot.cards.length) {
    found.push(problem("incomplete", `card_count is ${snapshot.card_count} but the snapshot lists ${snapshot.cards.length} cards`));
  }
  if (!Array.isArray(snapshot.removed_ids)) {
    found.push(problem("incomplete", "removed_ids is not a list"));
    return found;
  }
  const removed = snapshot.removed_ids;
  const textIds = removed.filter(isTextId);
  if (textIds.length !== removed.length) {
    found.push(problem("incomplete", `removed_ids holds ${removed.length - textIds.length} entry(ies) that are not text`));
  }
  const present = new Set(snapshot.cards.map((c) => c?.id));
  const seen = new Set();
  const twice = new Set();
  for (const id of textIds) {
    if (seen.has(id)) twice.add(id);
    seen.add(id);
  }
  for (const id of twice) found.push(problem("incomplete", `${id} is in removed_ids twice`));
  for (const id of seen) {
    if (present.has(id)) found.push(problem("incomplete", `${id} is in removed_ids but is still in cards`));
  }
  if (parent.kind === "first") {
    if (seen.size > 0) found.push(problem("incomplete", `a first commit has removed_ids: ${[...seen].join(", ")}`));
  } else if (parent.kind === "ids") {
    const before = new Set(parent.ids);
    for (const id of seen) {
      if (!before.has(id)) found.push(problem("incomplete", `${id} is in removed_ids but was not in the parent commit's snapshot`));
    }
    for (const id of parent.ids) {
      if (!present.has(id) && !seen.has(id)) {
        found.push(problem("incomplete", `${id} was in the parent commit's snapshot and is in neither cards nor removed_ids`));
      }
    }
  }
  return found;
}

/** The complete list of what is wrong with a snapshot, read against its parent's list (null: no parent). */
export function snapshotProblems({ snapshot, parent = null, now, maxAgeHours = DEFAULT_MAX_AGE_HOURS }) {
  let parentState = { kind: "first" };
  const extra = [];
  if (parent !== null) {
    const ids = parentCardIds(parent);
    if (ids.ids) parentState = { kind: "ids", ids: ids.ids };
    else {
      parentState = { kind: "unknown" };
      extra.push(problem("incomplete", ids.message));
    }
  }
  return [...contentProblems({ snapshot, parent: parentState }), ...ageProblems({ snapshot, now, maxAgeHours }), ...extra];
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

/** The first parent named in a raw commit's header lines (everything before the first blank line). */
function parentOfRawCommit(raw) {
  const header = raw.split("\n\n", 1)[0];
  for (const line of header.split("\n")) {
    const m = /^parent ([0-9a-f]{40,64})$/.exec(line);
    if (m) return m[1];
  }
  return null;
}

async function parentProblem(execFileFn, cwd, parentSha) {
  let text;
  try {
    text = await readSnapshotAt(execFileFn, cwd, parentSha);
  } catch (err) {
    if (err.code === "missing") return { message: `the parent commit ${parentSha} has no list file (${SNAPSHOT_FILE})` };
    return { message: `the parent commit ${parentSha} cannot be read here (a shallow clone without it?): ${String(err.message).split("\n")[0]}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { message: `the parent list in ${parentSha} is not valid JSON` };
  }
  const result = parentCardIds(parsed);
  return result.ids ? result : { message: `${result.message} (parent commit ${parentSha})` };
}

/**
 * Reads commit `sha` and its parent from the local git objects and returns everything wrong with the
 * list except its age: `{ snapshot, parentSha, firstCommit, problems }`. The parent comes from the raw
 * commit, never from `rev-list` (which hides it in a shallow clone), and a failed read of the raw commit is
 * a failure, never "first commit". Only a commit without a parent skips the comparison.
 */
export async function checkSnapshotCommit({ cwd, sha, execFileFn = execFileAsync }) {
  const result = { snapshot: null, parentSha: null, firstCommit: null, problems: [] };
  let raw;
  try {
    raw = await gitOut(execFileFn, cwd, ["cat-file", "commit", sha]);
  } catch (err) {
    result.problems.push(problem("fetch-failed", `could not read commit ${sha}: ${String(err.message).split("\n")[0]}`));
    return result;
  }
  result.parentSha = parentOfRawCommit(raw);
  result.firstCommit = result.parentSha === null;

  try {
    result.snapshot = JSON.parse(await readSnapshotAt(execFileFn, cwd, sha));
  } catch (err) {
    if (err.code === "missing") result.problems.push(problem("missing", `commit ${sha} on ${APPROVAL_DATA_BRANCH} has no ${SNAPSHOT_FILE}`));
    else if (err instanceof SyntaxError) result.problems.push(problem("invalid-json", `${SNAPSHOT_FILE} in ${sha} is not valid JSON: ${err.message}`));
    else result.problems.push(problem("fetch-failed", `could not read ${SNAPSHOT_FILE} in ${sha}: ${String(err.message).split("\n")[0]}`));
    return result;
  }

  let parent = { kind: "first" };
  const extra = [];
  if (result.parentSha) {
    const found = await parentProblem(execFileFn, cwd, result.parentSha);
    if (found.ids) parent = { kind: "ids", ids: found.ids };
    else {
      parent = { kind: "unknown" };
      extra.push(problem("incomplete", found.message));
    }
  }
  result.problems.push(...contentProblems({ snapshot: result.snapshot, parent }), ...extra);
  return result;
}

const UNAVAILABLE = "unavailable";

/** The text for a person, whatever the value is. Never throws. */
function safeText(value) {
  try {
    return String(value);
  } catch {
    return UNAVAILABLE;
  }
}

/**
 * Fetches the data branch and checks its head, or the pinned commit. Never throws: the result is
 * `{ ok, problems, info, ledger }`, with `info` holding what is known (`sha`, `parentSha`, `firstCommit`,
 * `date`, `ageHours`, `cardCount`; each `null` when unknown) so a failure can still be logged.
 *
 * `pinnedSha`, when not undefined, must be the full id of a commit that is the fetched head or one of its
 * ancestors; anything else (also an empty text) fails, and the head is never used in its place.
 */
export async function loadApprovalSnapshot({
  cwd,
  remote = "origin",
  execFileFn = execFileAsync,
  now = () => new Date(),
  maxAgeHours = DEFAULT_MAX_AGE_HOURS,
  pinnedSha
}) {
  const info = { sha: null, parentSha: null, firstCommit: null, date: null, ageHours: null, cardCount: null };
  const fail = (problems, ledger = null) => ({ ok: false, problems, info, ledger });
  try {
    return await loadInner();
  } catch (err) {
    return fail([problem("invalid-ledger", `the snapshot could not be examined: ${safeText(err?.message)}`)]);
  }

  async function loadInner() {
    if (!validLimit(maxAgeHours)) return fail(ageProblems({ snapshot: null, now: now(), maxAgeHours }));
    if (pinnedSha !== undefined && !(typeof pinnedSha === "string" && SHA.test(pinnedSha))) {
      return fail([problem("bad-pin", `${PINNED_SHA_VARIABLE} is "${safeText(pinnedSha)}", which is not the full id of a commit; the head is not used in its place`)]);
    }

    // A private ref per job: the head is fetched once, and read once.
    const ref = `refs/board-approval-snapshot/${process.pid}-${Date.now()}`;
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
      const head = (await gitOut(execFileFn, cwd, ["rev-parse", "--verify", `${ref}^{commit}`])).trim();
      if (!SHA.test(head)) throw new Error(`not a commit id: ${head}`);
      sha = head;
      if (pinnedSha !== undefined) {
        const pinError = await pinProblem(pinnedSha, head);
        if (pinError) return fail([problem("bad-pin", pinError)]);
        sha = pinnedSha;
      }
    } catch (err) {
      return fail([problem("fetch-failed", `could not resolve the fetched ${APPROVAL_DATA_BRANCH}: ${safeText(err.message).split("\n")[0]}`)]);
    } finally {
      // The commit id is all that is used from here on.
      await execFileFn("git", ["update-ref", "-d", ref], { cwd }).catch(() => {});
    }
    info.sha = sha;

    const checked = await checkSnapshotCommit({ cwd, sha, execFileFn });
    info.parentSha = checked.parentSha;
    info.firstCommit = checked.firstCommit;
    const snapshot = checked.snapshot;

    // The age is taken after the read: a slow read must not make an old list look young.
    const at = now();
    if (isObject(snapshot)) {
      if (Array.isArray(snapshot.cards)) info.cardCount = snapshot.cards.length;
      const generated = typeof snapshot.generated_at === "string" ? Date.parse(snapshot.generated_at) : Number.NaN;
      if (!Number.isNaN(generated)) {
        info.date = new Date(generated).toISOString();
        info.ageHours = (at.getTime() - generated) / HOUR_MS;
      }
    }
    const problems = [...checked.problems, ...ageProblems({ snapshot, now: at, maxAgeHours })];
    return { ok: problems.length === 0, problems, info, ledger: snapshot };
  }

  async function pinProblem(pinned, head) {
    let resolved;
    try {
      resolved = (await gitOut(execFileFn, cwd, ["rev-parse", "--verify", `${pinned}^{commit}`])).trim();
    } catch {
      return `${PINNED_SHA_VARIABLE} is ${pinned}, which is not a commit here; the head is not used in its place`;
    }
    if (resolved !== pinned) {
      return `${PINNED_SHA_VARIABLE} is ${pinned}, which is not itself a commit id (it names ${resolved}); the head is not used in its place`;
    }
    try {
      await execFileFn("git", ["merge-base", "--is-ancestor", pinned, head], { cwd, maxBuffer: MAX_BUFFER });
    } catch {
      return `${PINNED_SHA_VARIABLE} is ${pinned}, which is not on ${APPROVAL_DATA_BRANCH} (the fetched head is ${head}); the head is not used in its place`;
    }
    return null;
  }
}

/** The lines a job logs about the snapshot: what is known, and "unavailable" for the rest. */
export function describeSnapshot(result) {
  const { info, problems } = result;
  const value = (v) => (v === null || v === undefined ? UNAVAILABLE : safeText(v));
  let parent = UNAVAILABLE;
  if (info.sha) {
    if (info.parentSha) parent = info.parentSha;
    else if (info.firstCommit === true) parent = "none (first commit)";
  }
  const lines = [
    "approval snapshot (board/approval-data):",
    `commit: ${value(info.sha)}`,
    `parent: ${parent}`,
    `date: ${value(info.date)}`,
    `age: ${info.ageHours === null ? UNAVAILABLE : `${info.ageHours.toFixed(1)}h`}`,
    `cards: ${value(info.cardCount)}`
  ];
  for (const p of problems) lines.push(`FAILED (${p.code}): ${p.message}`);
  return lines.join("\n");
}

/**
 * The snapshot a plain `git fetch` last left in the remote-tracking ref `origin/board/approval-data`,
 * or null when there is none, it cannot be read, or `approvalLedgerProblems` refuses it. Does not fetch,
 * and never reads the working tree. For callers that only need an answer while the board is unreachable
 * (checkApproval.js). A valid list of any age is returned; the caller applies the freshness rule.
 */
export async function readFetchedSnapshot({ cwd, remote = "origin", execFileFn = execFileAsync }) {
  try {
    const sha = (await gitOut(execFileFn, cwd, ["rev-parse", "--verify", `refs/remotes/${remote}/${APPROVAL_DATA_BRANCH}^{commit}`])).trim();
    if (!SHA.test(sha)) return null;
    const parsed = JSON.parse(await readSnapshotAt(execFileFn, cwd, sha));
    if (!parsed || !Array.isArray(parsed.cards)) return null;
    return approvalLedgerProblems(parsed).length === 0 ? parsed : null;
  } catch {
    return null;
  }
}
