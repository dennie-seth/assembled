import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { parseAcceptanceCriteria, ACCEPTANCE_HEADING_RE } from "../lib/acceptanceCriteria.js";

/**
 * T-0449: a frozen, versioned acceptance contract per run.
 *
 * What is stored: `tasks/.contracts/<taskId>/<runId>.json` =
 *   { schema, taskId, runId, versions: [{version, hash, criteria[], frozenAt, frozenBy, title, source}],
 *     amendments: [{id, by, at, fromVersion, fromHash, toHash, criteria[], added[], removed[], status, adopted*}] }
 * The criteria text is copied into the file, so the contract resolves with no reference to the
 * card's current title or body (a rename / re-scope mid-run cannot orphan it).
 *
 * A mid-run edit of the card's Acceptance section never mutates a version: it is recorded as an
 * amendment (`pending`) with its own id, author, time and diff. Nothing is deleted -- versions and
 * amendments are append-only history. An operator makes a run pick an amendment up deliberately
 * with `refreezeContract` (CLI: tools/board/scripts/refreezeContract.js), which appends a new
 * version and marks the pending amendments `adopted`.
 */

const SCHEMA = 1;
const CONTRACTS_DIR = ".contracts";

export function contractPath(tasksDir, taskId, runId) {
  return path.join(tasksDir, CONTRACTS_DIR, taskId, `${runId}.json`);
}

function hashCriteria(criteria) {
  return createHash("sha256").update(JSON.stringify(criteria)).digest("hex").slice(0, 12);
}

function criteriaOf(task) {
  return parseAcceptanceCriteria(task.body).map((c) => c.text);
}

export async function readContractState(tasksDir, taskId, runId) {
  let raw;
  try {
    raw = await fs.readFile(contractPath(tasksDir, taskId, runId), "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  return JSON.parse(raw);
}

async function writeState(tasksDir, state) {
  const file = contractPath(tasksDir, state.taskId, state.runId);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  await fs.rename(tmp, file);
}

export function currentContract(state) {
  return state ? state.versions[state.versions.length - 1] : null;
}

/** Amendments in deterministic order: by time, then id. */
export function orderedAmendments(state) {
  return [...(state?.amendments ?? [])].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function pendingAmendments(state) {
  return orderedAmendments(state).filter((a) => a.status === "pending");
}

/** Freezes the card's acceptance at launch. Idempotent per run; refuses a card with no acceptance. */
export async function freezeContract({ tasksDir, task, runId, by = "board", now = () => new Date() }) {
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
}

/**
 * Compares the live card against the run's contract. If its acceptance differs from the frozen
 * current version, records (once per distinct edit) a pending amendment and returns it; the
 * contract in force is NOT changed. Returns null when nothing differs or the run has no contract.
 */
export async function recordAmendmentIfChanged({ tasksDir, task, runId, by = "unknown", now = () => new Date() }) {
  const state = await readContractState(tasksDir, task.id, runId);
  if (!state) return null;
  const current = currentContract(state);
  const criteria = criteriaOf(task);
  if (criteria.length === 0) return null; // an emptied section is not a contract; preflight handles it
  const toHash = hashCriteria(criteria);
  if (toHash === current.hash) return null;
  const id = `AM-${createHash("sha256").update(`${state.taskId}:${toHash}`).digest("hex").slice(0, 8)}`;
  const known = state.amendments.find((a) => a.id === id && a.status === "pending");
  if (known) return known;
  const amendment = {
    id,
    by,
    at: now().toISOString(),
    fromVersion: current.version,
    fromHash: current.hash,
    toHash,
    criteria,
    added: criteria.filter((c) => !current.criteria.includes(c)),
    removed: current.criteria.filter((c) => !criteria.includes(c)),
    status: "pending"
  };
  state.amendments.push(amendment);
  await writeState(tasksDir, state);
  return amendment;
}

/**
 * Operator action: adopt the pending amendments as a new contract version. The latest pending
 * amendment (time, then id -- deterministic) supplies the criteria; every pending amendment is
 * marked adopted. This is how a run deliberately picks up a correction to a defective criterion.
 */
export async function refreezeContract({ tasksDir, taskId, runId, by = "operator", now = () => new Date() }) {
  const state = await readContractState(tasksDir, taskId, runId);
  if (!state) return { ok: false, reason: "no-contract" };
  const pending = pendingAmendments(state);
  if (pending.length === 0) {
    return { ok: true, changed: false, contract: currentContract(state) };
  }
  const winner = pending[pending.length - 1];
  const at = now().toISOString();
  const contract = {
    version: currentContract(state).version + 1,
    hash: winner.toHash,
    criteria: winner.criteria,
    frozenAt: at,
    frozenBy: by,
    title: currentContract(state).title,
    source: `amendment:${winner.id}`
  };
  state.versions.push(contract);
  for (const a of state.amendments) {
    if (a.status === "pending") {
      a.status = "adopted";
      a.adoptedBy = by;
      a.adoptedAt = at;
      a.adoptedAsVersion = contract.version;
    }
  }
  await writeState(tasksDir, state);
  return { ok: true, changed: true, contract };
}

/** The `{current, pending}` shape the prompt builders take, or undefined without a contract. */
export async function loadPromptContract(tasksDir, taskId, runId) {
  const state = await readContractState(tasksDir, taskId, runId);
  if (!state) return undefined;
  return { current: currentContract(state), pending: pendingAmendments(state) };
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

const ROUND_HEADING_RE = /^##\s+(?:Validation:|Fix round|Blocked|Superseded|Prior round|Round \d+|Amendment)/i;

/**
 * The card body as the implementer sees it when a contract is supplied: the Acceptance section is
 * dropped (the contract section carries it) and accumulated round/validation sections are dropped
 * (they stay in the stored card and in tasks/.verdicts/<id>.jsonl). Pure -- never touches storage.
 */
export function conciseTaskBody(bodyText) {
  const lines = bodyText.split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const t = line.trim();
    if (/^#{1,6}\s/.test(t)) {
      skipping = ACCEPTANCE_HEADING_RE.test(t) || ROUND_HEADING_RE.test(t);
    }
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
