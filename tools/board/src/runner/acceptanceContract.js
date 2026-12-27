import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { parseAcceptanceCriteria, ACCEPTANCE_HEADING_RE } from "../lib/acceptanceCriteria.js";

/**
 * T-0449: a frozen, versioned acceptance contract per run.
 *
 * What is stored: `tasks/.contracts/<taskId>/<runId>.json` =
 *   { schema, taskId, runId, versions: [{version, hash, criteria[], frozenAt, frozenBy, title, source}],
 *     amendments: [{id, by, at, fromVersion, fromHash, toHash, criteria[], added[], removed[], status, ...}] }
 * The criteria text is copied into the file, so the contract resolves with no reference to the
 * card's current title or body (a rename / re-scope mid-run cannot orphan it).
 *
 * A mid-run edit of the card's Acceptance section never mutates a version: it is recorded as an
 * amendment (`pending`) with its own id, author, time and diff. Nothing is deleted -- versions and
 * amendments are append-only history; an amendment's status moves from `pending` to `adopted`
 * (an operator re-froze onto it), `superseded` (a later edit replaced it) or `withdrawn` (the card
 * went back to the frozen wording). An operator makes a run pick an amendment up deliberately with
 * `refreezeContract` (CLI: tools/board/scripts/refreezeContract.js).
 *
 * Concurrency: every read-change-write (freeze, record, re-freeze) runs under a lock file created
 * with O_EXCL, so it also excludes the other process (the board vs. refreezeContract.js). Each
 * write goes to its own uniquely named temporary file and is renamed into place.
 * See docs/acceptance-contract.md.
 */

const SCHEMA = 1;
const CONTRACTS_DIR = ".contracts";
const LOCK_WAIT_MS = 5000;
const LOCK_STALE_MS = 60_000;
const LOCK_POLL_MS = 20;

/** The contract file could not be read, parsed or written. `file` names it. */
export class ContractStorageError extends Error {
  constructor(message, file, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = "ContractStorageError";
    this.file = file;
  }
}

/** The per-run contract lock could not be taken within the bounded wait. */
export class ContractLockError extends ContractStorageError {
  constructor(message, file) {
    super(message, file);
    this.name = "ContractLockError";
  }
}

export function contractPath(tasksDir, taskId, runId) {
  return path.join(tasksDir, CONTRACTS_DIR, taskId, `${runId}.json`);
}

function hashCriteria(criteria) {
  return createHash("sha256").update(JSON.stringify(criteria)).digest("hex").slice(0, 12);
}

function criteriaOf(task) {
  return parseAcceptanceCriteria(task.body).map((c) => c.text);
}

/** Hash of a card body's current Acceptance wording, or null when it has none. */
export function acceptanceHashOfBody(body) {
  const criteria = criteriaOf({ body });
  return criteria.length === 0 ? null : hashCriteria(criteria);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

async function lockIsStale(lockFile, staleMs) {
  let holder = null;
  try {
    holder = JSON.parse(await fs.readFile(lockFile, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return false; // released meanwhile: just retry
  }
  if (holder && Number.isInteger(holder.pid)) {
    if (!processIsAlive(holder.pid)) return true;
    return typeof holder.at === "number" && Date.now() - holder.at > staleMs;
  }
  try {
    const st = await fs.stat(lockFile);
    return Date.now() - st.mtimeMs > staleMs; // unreadable holder: only a long-idle lock is stale
  } catch {
    return false;
  }
}

/**
 * Runs `fn` while holding the run's lock file (`<contract>.lock`, created with O_EXCL so it also
 * excludes other processes). A lock whose holder process is dead (or older than `lockStaleMs`) is
 * removed; otherwise waiting is bounded by `lockTimeoutMs` and then fails with ContractLockError,
 * leaving the contract file untouched.
 */
async function withLock(file, { lockTimeoutMs = LOCK_WAIT_MS, lockStaleMs = LOCK_STALE_MS } = {}, fn) {
  await fs.mkdir(path.dirname(file), { recursive: true }).catch((err) => {
    throw new ContractStorageError(`cannot create the folder for contract ${file}: ${err.message}`, file, err);
  });
  const lockFile = `${file}.lock`;
  const token = JSON.stringify({ pid: process.pid, at: Date.now(), nonce: randomBytes(6).toString("hex") });
  const deadline = Date.now() + lockTimeoutMs;
  for (;;) {
    try {
      await fs.writeFile(lockFile, token, { flag: "wx" });
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw new ContractStorageError(`cannot create lock ${lockFile}: ${err.message}`, file, err);
    }
    if (await lockIsStale(lockFile, lockStaleMs)) {
      await fs.rm(lockFile, { force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new ContractLockError(
        `contract lock ${lockFile} is held by another writer; gave up after ${lockTimeoutMs}ms (contract ${file} unchanged)`,
        file
      );
    }
    await sleep(LOCK_POLL_MS);
  }
  try {
    return await fn();
  } finally {
    // Only remove the lock if it is still ours (someone else's stale-break must not be undone).
    try {
      if ((await fs.readFile(lockFile, "utf8")) === token) await fs.rm(lockFile, { force: true });
    } catch {
      /* already gone */
    }
  }
}

export async function readContractState(tasksDir, taskId, runId) {
  const file = contractPath(tasksDir, taskId, runId);
  let raw;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw new ContractStorageError(`cannot read contract ${file}: ${err.message}`, file, err);
  }
  let state;
  try {
    state = JSON.parse(raw);
  } catch (err) {
    throw new ContractStorageError(`contract ${file} is not valid JSON: ${err.message}`, file, err);
  }
  if (!state || !Array.isArray(state.versions) || state.versions.length === 0 || !Array.isArray(state.amendments)) {
    throw new ContractStorageError(`contract ${file} has an unexpected shape (needs versions[] and amendments[])`, file);
  }
  return state;
}

async function writeState(tasksDir, state) {
  const file = contractPath(tasksDir, state.taskId, state.runId);
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw new ContractStorageError(`cannot write contract ${file}: ${err.message}`, file, err);
  }
}

export function currentContract(state) {
  return state ? state.versions[state.versions.length - 1] : null;
}

/** Amendments in the order they were recorded (the file appends them, so this is stable). */
export function orderedAmendments(state) {
  return [...(state?.amendments ?? [])];
}

export function pendingAmendments(state) {
  return orderedAmendments(state).filter((a) => a.status === "pending");
}

/** Freezes the card's acceptance at launch. Idempotent per run; refuses a card with no acceptance. */
export async function freezeContract({ tasksDir, task, runId, by = "board", now = () => new Date(), ...lockOpts }) {
  const file = contractPath(tasksDir, task.id, runId);
  return withLock(file, lockOpts, async () => {
    const existing = await readContractState(tasksDir, task.id, runId);
    if (existing) {
      return { ok: true, contract: currentContract(existing), reused: true };
    }
    const criteria = criteriaOf(task);
    if (criteria.length === 0) {
      // Not masked: the existing acceptance preflight owns the refusal; we just don't invent a contract.
      return { ok: false, reason: "no-acceptance" };
    }
    const contract = {
      version: 1,
      hash: hashCriteria(criteria),
      criteria,
      frozenAt: now().toISOString(),
      frozenBy: by,
      title: task.title ?? null,
      source: "launch"
    };
    await writeState(tasksDir, { schema: SCHEMA, taskId: task.id, runId, versions: [contract], amendments: [] });
    return { ok: true, contract, reused: false };
  });
}

/**
 * Applies one observation of the live card to `state` (mutating it). Returns the pending amendment
 * now standing for the card's wording (or null) and whether `state` changed.
 *  - same wording as the pending amendment: nothing new;
 *  - back to the frozen wording: pending amendments become `withdrawn`;
 *  - anything else: a NEW amendment with its own id, and a previous pending one becomes `superseded`.
 * Every step stays in `amendments`; a replaced or withdrawn one is never `adopted`.
 */
function observe(state, task, by, now) {
  const current = currentContract(state);
  const criteria = criteriaOf(task);
  if (criteria.length === 0) return { amendment: null, changed: false }; // an emptied section is not a contract; preflight handles it
  const toHash = hashCriteria(criteria);
  const pending = pendingAmendments(state);
  const latest = pending[pending.length - 1];
  const observed = latest ? latest.toHash : current.hash;
  if (toHash === observed) return { amendment: latest ?? null, changed: false };
  const at = now().toISOString();
  if (toHash === current.hash) {
    for (const a of pending) {
      a.status = "withdrawn";
      a.withdrawnAt = at;
    }
    return { amendment: null, changed: true };
  }
  const id = `AM-${createHash("sha256").update(`${state.taskId}:${toHash}:${state.amendments.length}`).digest("hex").slice(0, 8)}`;
  const amendment = {
    id,
    by,
    at,
    fromVersion: current.version,
    fromHash: current.hash,
    toHash,
    criteria,
    added: criteria.filter((c) => !current.criteria.includes(c)),
    removed: current.criteria.filter((c) => !criteria.includes(c)),
    status: "pending"
  };
  for (const a of pending) {
    a.status = "superseded";
    a.supersededBy = id;
    a.supersededAt = at;
  }
  state.amendments.push(amendment);
  return { amendment, changed: true };
}

/**
 * Compares the live card against the run's contract. Records (once per distinct edit) a pending
 * amendment and returns it; the contract in force is NOT changed. Returns null when nothing
 * differs or the run has no contract. `by` names who made the card edit (default `unknown`).
 */
export async function recordAmendmentIfChanged({ tasksDir, task, runId, by = "unknown", now = () => new Date(), ...lockOpts }) {
  const file = contractPath(tasksDir, task.id, runId);
  if (!(await readContractState(tasksDir, task.id, runId))) return null;
  return withLock(file, lockOpts, async () => {
    const state = await readContractState(tasksDir, task.id, runId);
    if (!state) return null;
    const { amendment, changed } = observe(state, task, by, now);
    if (changed) await writeState(tasksDir, state);
    return amendment;
  });
}

/**
 * Operator action: adopt what the card says now as a new contract version. Pass the live `task`
 * to record its current wording first. The latest pending amendment is adopted; earlier pending
 * ones (older files may hold several) are marked `superseded`. If the card has gone back to the
 * frozen wording, nothing is adopted. This is how a run deliberately picks up a corrected criterion.
 */
export async function refreezeContract({ tasksDir, taskId, runId, task, by = "operator", now = () => new Date(), ...lockOpts }) {
  const file = contractPath(tasksDir, taskId, runId);
  if (!(await readContractState(tasksDir, taskId, runId))) return { ok: false, reason: "no-contract" };
  return withLock(file, lockOpts, async () => {
    const state = await readContractState(tasksDir, taskId, runId);
    if (!state) return { ok: false, reason: "no-contract" };
    let dirty = false;
    if (task) dirty = observe(state, task, by, now).changed;
    const pending = pendingAmendments(state);
    if (pending.length === 0) {
      if (dirty) await writeState(tasksDir, state);
      return { ok: true, changed: false, contract: currentContract(state) };
    }
    const winner = pending[pending.length - 1];
    const at = now().toISOString();
    const before = currentContract(state);
    for (const a of pending) {
      if (a !== winner) {
        a.status = "superseded";
        a.supersededBy = winner.id;
        a.supersededAt = at;
      }
    }
    if (winner.toHash === before.hash) {
      winner.status = "withdrawn";
      winner.withdrawnAt = at;
      await writeState(tasksDir, state);
      return { ok: true, changed: false, contract: before };
    }
    const contract = {
      version: before.version + 1,
      hash: winner.toHash,
      criteria: winner.criteria,
      frozenAt: at,
      frozenBy: by,
      title: before.title,
      source: `amendment:${winner.id}`
    };
    state.versions.push(contract);
    winner.status = "adopted";
    winner.adoptedBy = by;
    winner.adoptedAt = at;
    winner.adoptedAsVersion = contract.version;
    await writeState(tasksDir, state);
    return { ok: true, changed: true, contract };
  });
}

/** The `{current, pending}` shape the prompt builders take, or undefined without a contract. */
export async function loadPromptContract(tasksDir, taskId, runId) {
  const state = await readContractState(tasksDir, taskId, runId);
  if (!state) return undefined;
  return { current: currentContract(state), pending: pendingAmendments(state) };
}

/**
 * The reviewer must report the contract version it judged. A PASS is only accepted when it names
 * the version in force; the runner never fills a version in. Returns a new verdict carrying
 * `contractVersionReported` (the number, or "not reported") and `contractVersionInForce`. With no
 * contract in force the verdict is returned unchanged.
 */
export function judgeContractVersion({ verdict, reported, inForce }) {
  if (inForce === undefined || inForce === null) return verdict;
  const { contractVersion: _selfReported, ...rest } = verdict;
  const shown = Number.isInteger(reported) ? reported : "not reported";
  const out = { ...rest, contractVersionReported: shown, contractVersionInForce: inForce };
  if (verdict.verdict === "PASS" && reported !== inForce) {
    out.verdict = "FAIL";
    out.notes =
      `Acceptance contract version check: the reviewer reported ${typeof shown === "number" ? `version ${shown}` : "no contract version"} ` +
      `but version ${inForce} is in force for this run, so the PASS is not accepted. ` +
      `Reviewer notes: ${verdict.notes ?? ""}`.trim();
  }
  return out;
}

/** Prefix for archived verdict text: which contract version was reported and which was in force. */
export function contractVersionTag(verdict) {
  const inForce = verdict?.contractVersionInForce;
  if (inForce === undefined || inForce === null) return "";
  const rep = verdict.contractVersionReported;
  return `[acceptance contract: reported ${typeof rep === "number" ? `v${rep}` : "not reported"}, in force v${inForce}] `;
}

/** Concise text for the implementer: current criteria plus a pointer to any pending amendment. */
export function renderConciseContract(current, pending = []) {
  const lines = [
    `## Acceptance contract (version ${current.version}, frozen ${current.frozenAt}, hash ${current.hash})`,
    "",
    "This is the CURRENT contract for this run -- the only acceptance statement in force. Earlier rounds' wording is superseded and archived, not repeated.",
    "",
    ...current.criteria.map((c) => `- [ ] ${c}`)
  ];
  for (const a of pending) {
    lines.push(
      "",
      `Pending amendment ${a.id} (by ${a.by}, ${a.at}) -- not in force for this run unless an operator re-freezes:`,
      ...a.added.map((c) => `  + ${c}`),
      ...a.removed.map((c) => `  - ${c}`)
    );
  }
  return lines.join("\n");
}

// Only sections the board itself wrote: the archived verdict heading and the timestamped Blocked
// note (appendNote). A hand-written "## Amendment", "## Fix round" or "## Round 2" is a current
// human instruction and stays.
const BOARD_HEADING_RE = /^##\s+(?:Validation:|Blocked \(\d{4}-\d{2}-\d{2}T[^)]*\))/;

/**
 * The card body as the implementer sees it when a contract is supplied: the Acceptance section is
 * dropped (the contract section carries it) and so are the board's own Validation:/Blocked
 * sections (they stay in the stored card and in tasks/.verdicts/<id>.jsonl). Pure -- never touches storage.
 */
export function conciseTaskBody(bodyText) {
  const lines = bodyText.split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const t = line.trim();
    if (/^#{1,6}\s/.test(t)) {
      skipping = ACCEPTANCE_HEADING_RE.test(t) || BOARD_HEADING_RE.test(t);
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
