import path from "node:path";
import { randomUUID } from "node:crypto";
import { NdjsonEventParser } from "./streamParser.js";
import { buildPrompt, buildPlannerPrompt, buildMergeConflictPrompt, resolveRulesForPaths } from "./promptBuilder.js";
import { buildReviewerPrompt } from "./reviewerPrompt.js";
import { extractVerdictFromEvents } from "./verdict.js";
import { crossCheckVerdict } from "./verdictCrossCheck.js";
import { loadAgentDef, loadRules } from "./configLoader.js";
import { resolveAllowedTools } from "./toolAllowlist.js";
import { createRunLog } from "./runLog.js";
import { writeRunState, clearRunState } from "./runState.js";
import { probeLivenessMtime, DEFAULT_LIVENESS_PROBE_INTERVAL_MS } from "./filesystemLiveness.js";
import { SCOPE_START_FAILURE_MARKER } from "./claudeCliRunner.js";
import * as gitOps from "./gitOps.js";
import * as githubOps from "./githubOps.js";
import {
  APPROVAL_LEDGER_RELATIVE_PATH,
  regenerateApprovalLedgerIfChanged,
  classifyBranchForLedger,
  restoreLedgerToMergeBase
} from "./approvalLedgerRegen.js";
import { promoteEvidenceForCard } from "../lib/evidencePromotion.js";
import { appendVerdictEntry, readVerdictEntries, buildVerdictDigest } from "../lib/verdictArchive.js";
import { buildPrTitle, buildPrBody, replaceBoardPart } from "./prBuilder.js";
import {
  materializePlannerFileView,
  cleanupPlannerFileView,
  diffPlannerFileView,
  applyPlannerFileViewDiff
} from "./plannerFileView.js";
import { eventsContainUsageLimitSignature, usageLimitSignatureForEvents } from "./usageLimitDetector.js";
import { recordAttemptUsage, ensureExecutionId, clearExecutionId, drainPendingUsageWrites } from "./usageLedger.js";
import { computeFailureSignature } from "./failureSignature.js";
import { buildBlockerReport, formatBlockerReportComment } from "./blockerReport.js";
import {
  findOpenRemediationCard,
  findRemediationCardsFor,
  findMostRecentClosedRemediationCard,
  isClosedRemediationStatus,
  draftRemediationCard
} from "../lib/escalationRemediation.js";
import { createCard as createCardDefault } from "./cardCreation.js";
import { checkAcceptancePreflight } from "./acceptancePreflight.js";
import { checkCapabilityPreflight } from "./capabilityPreflight.js";
import { checkImpossibleAcceptancePreflight } from "./impossibleAcceptancePreflight.js";
import { checkEdgeCasesPreflight } from "./edgeCasesPreflight.js";
import { checkHostStatePreflight } from "./hostStatePreflight.js";
import { KNOWN_HOST_ISSUES } from "./knownHostIssues.js";
import { assertRunnerMayApply, needsApproval, parkedForApprovalComment } from "../lib/approvalGate.js";
import { roundsSinceDeliverable, roundCapParkedComment, ROUND_CAP } from "../lib/roundCap.js";
import { TRANSITIONS } from "./lifecycle.js";
import { parseAcceptanceCriteria } from "../lib/acceptanceCriteria.js";
import { findAcceptanceSection, freezeAcceptance, substituteAcceptance, readAcceptanceEdit, editorSourceOf, acceptanceHash as acceptanceHashOf } from "./acceptanceFreeze.js";
import { quietHoursFromEnv, quietState, checkPhaseFits, formatBudapest } from "./quietHours.js";

/** T-0486: how long _runPhase waits, after an exit, for stdout/stderr to end before deciding why. */
export const DEFAULT_STREAM_END_WAIT_MS = 3000;

/**
 * Default hard cap on total implementer/reviewer runs a card can consume across its bounded
 * FAIL -> auto-retry -> FAIL -> ... loop before it's left `blocked` for a human. Persisted
 * per-card as the `attempts` frontmatter field (see taskParser.js); reset to 0 at the start
 * of every human/API-initiated runCard() call (see runCard's fresh-allowance reset) and on
 * PASS (see _handlePass), so a card that exhausts its auto-retries and gets manually re-run
 * always gets a full new allowance rather than staying permanently capped.
 *
 * T-0343: this is now only the DEFAULT, not the sole authority -- a card may carry its own
 * `max_attempts` frontmatter field (taskParser.js, 1-20) that overrides it. See
 * `_effectiveMaxAttempts`, the only place that reconciles the two: absent/non-integer
 * `max_attempts` (every card that predates this field) falls back to this constant unchanged,
 * which is the compatibility guarantee this field's acceptance criteria calls for.
 */
export const MAX_AUTO_RETRY_ATTEMPTS = 5;

/**
 * T-0343: resolves a card's own attempt budget, falling back to MAX_AUTO_RETRY_ATTEMPTS for
 * every card that carries no explicit override -- absent, null, or (defensively) anything not a
 * positive integer. taskParser.js's validateTask already rejects a malformed or out-of-range
 * value at the point a card is written, so this never needs to reject anything itself; it only
 * has to tell "an explicit override is present" apart from "it isn't".
 *
 * T-0370 (Codex review finding 7, 2026-09-14): exported standalone, not just as the class's own
 * `_effectiveMaxAttempts` method, so the shared launch boundary (`cardLaunch.js`) reserves
 * against the SAME retry allowance the runner's own auto-retry loop actually honours, instead of
 * a separately-hardcoded `MAX_AUTO_RETRY_ATTEMPTS` that silently drifts from a card's real
 * `max_attempts` override.
 */
export function effectiveMaxAttempts(task) {
  return Number.isInteger(task.max_attempts) && task.max_attempts > 0 ? task.max_attempts : MAX_AUTO_RETRY_ATTEMPTS;
}

/**
 * How often the owning run refreshes its liveness marker, for the whole runCard span and
 * independent of phase boundaries (fix-plan item #3,
 * docs/reviews/2026-09-03-run-lifecycle-state-management.md). Comfortably under runState.js's
 * DEFAULT_HEARTBEAT_STALE_MS (60s) so several beats are missed before anything judges the run
 * dead -- one slow write must never make a healthy run look abandoned.
 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 10_000;

/**
 * Wall-clock cap on a single run phase (implementer, reviewer, planner, or merge-conflict
 * resolution -- anything routed through `_runPhase`). Root-cause fix for T-0185: two
 * `godot --headless test_signal_tower.gd` subprocesses that never called `get_tree().quit()`
 * kept their parent `claude` child alive forever, so the plain `await child.once("exit")` this
 * used to be never resolved -- invisible to the orphan reaper too, since the card stayed in
 * `activeCardIds` the whole time (see orphanReaper.js's own wedged-run cross-check for the
 * complementary fix on that side). 40 minutes is deliberately generous: the longest legitimate
 * phases observed are `server-db-verify`'s from-scratch `cmake --build` and a Python package's
 * `pip install -e ".[dev]"` + `pytest` (verifyRouter.js), both well under 15 minutes; this
 * leaves a wide margin before ever cutting off real work.
 */
export const DEFAULT_PHASE_TIMEOUT_MS = 40 * 60 * 1000;

/**
 * Per-agent phase budgets, for agents whose legitimate work does not fit the default.
 * One entry per agent; adding or tuning one is a one-line change.
 *
 * `assets` (240 min) -- GPU generation and LoRA training. T-0228 (Arm A) was killed
 * twice at exactly 40 minutes while making steady progress: 1136 and 661 logged events,
 * max inter-event gap 120s / 287s (nowhere near the 8-minute inactivity threshold), and
 * 26/26 ComfyUI executions succeeded with no errors and no OOM. Its stack (SDXL + style
 * LoRA + IP-Adapter + OpenPose ControlNet) measured ~240s per generation, and the card's
 * own acceptance criteria mandate up to 8 attempts -- ~32 minutes of GPU alone, before
 * setup, tests, image inspection, descend/index and provenance. The card was
 * unsatisfiable inside the default bound.
 *
 * 120 was not enough. T-0229 (Arm B) trains a per-character LoRA before it generates, and
 * that was measured at ~7 min to load the 6.94 GB SDXL checkpoint (~32 MB/s over the WSL 9p
 * /mnt/f mount), ~3 min to build the network and cache latents, and ~117 min of training
 * (72 steps at ~98 s/step) -- ~127 min before generation starts, ~175 min for the whole arm.
 * It was killed at step 65/72. 240 clears that with ~65 min of slack, which matters because
 * the checkpoint read rate varies run to run; 180 would have left about five minutes.
 *
 * Raising the bound is much safer than it once was: §23-a's no-progress abort escalates
 * a repeating failure without burning the budget (and since T-0229 it compares the worktree's
 * git state rather than the reviewer's prose, so it actually fires), and
 * DEFAULT_INACTIVITY_TIMEOUT_MS still catches a genuine hang in 8 minutes regardless of what
 * this says. The phase timeout is no longer the load-bearing hang defence -- it is a cost
 * ceiling.
 *
 * Note this keys on the agent the PHASE runs as, not the card's agent: an assets card's
 * reviewer phase runs as `reviewer` and keeps the default, since it verifies output
 * rather than generating it.
 *
 * `client` (90 min) -- a Godot client card runs a `scons` build of the GDExtension plus a
 * full headless test suite on top of ordinary implementation and verification, which is
 * structurally longer than a server or infra phase. T-0403 (side-on tower level bugfixes)
 * was killed at exactly the 40-minute default while making steady progress -- 330 logged
 * events, its last line "Build succeeded. Now let's re-run test_main_scene_boot.gd and
 * test_main_scene_compiles.gd to confirm they're clean" -- and never came close to tripping
 * DEFAULT_INACTIVITY_TIMEOUT_MS (8 min). It was not stuck; the work was lost to the ceiling,
 * not a defect. 90 minutes leaves room for a full build-plus-suite cycle while staying far
 * under `assets`' 240 -- this is a cost ceiling like that entry, not the hang defence;
 * DEFAULT_INACTIVITY_TIMEOUT_MS still catches a genuine hang regardless of what this says.
 */
export const PHASE_TIMEOUT_MS_BY_AGENT = Object.freeze({
  assets: 240 * 60 * 1000,
  client: 90 * 60 * 1000
});

const PHASE_TIMEOUT_ENV_VAR = "PHASE_TIMEOUT_MS";

/**
 * Phase budget for *agent*, in precedence order:
 *   1. `override` -- the process-wide PHASE_TIMEOUT_MS escape hatch (or an injected
 *      value in tests). Applies to every agent, deliberately: it exists to override.
 *   2. `byAgent` -- the per-agent budget above.
 *   3. `fallback` -- DEFAULT_PHASE_TIMEOUT_MS.
 *
 * A non-positive or unparseable override is ignored rather than trusted, so a typo in the
 * env var cannot silently disable the watchdog.
 */
export function resolvePhaseTimeoutMs(
  agent,
  { override = null, byAgent = PHASE_TIMEOUT_MS_BY_AGENT, fallback = DEFAULT_PHASE_TIMEOUT_MS } = {}
) {
  const parsedOverride = Number(override);
  if (override !== null && override !== undefined && Number.isFinite(parsedOverride) && parsedOverride > 0) {
    return parsedOverride;
  }
  // Own-property check only: an agent literally named "constructor" or "toString" must
  // not pick up a function off Object.prototype and be compared as a number.
  const perAgent =
    typeof agent === "string" && byAgent && Object.prototype.hasOwnProperty.call(byAgent, agent)
      ? Number(byAgent[agent])
      : NaN;
  if (Number.isFinite(perAgent) && perAgent > 0) return perAgent;
  return fallback;
}

/** PHASE_TIMEOUT_MS env var: a global override across every agent, or null when unset/invalid. */
export function phaseTimeoutOverrideFromEnv() {
  const raw = process.env[PHASE_TIMEOUT_ENV_VAR];
  const parsed = Number(raw);
  return raw && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Finer-grained belt-and-suspenders companion to DEFAULT_PHASE_TIMEOUT_MS, sized specifically for
 * the stdin-hang bug (T-0117: a live run wedged 30+ minutes). Root cause, confirmed by inspecting
 * the installed `@anthropic-ai/claude-code` CLI bundle (v2.1.78) directly: every Bash-tool command
 * the agent runs is spawned by the CLI's own internal shell-execution code as
 * `stdio: isNested ? ["pipe","pipe","pipe"] : ["pipe", snapshotFd, snapshotFd]` -- stdin is always
 * a fresh, unwritten, never-closed OS pipe, never "ignore"/"inherit". A bare `grep pattern`,
 * `read`, or `cat` with no input redirect blocks on that pipe forever. This is entirely internal
 * to the CLI's own tool-execution machinery -- the board only spawns the outer `claude -p` process
 * once per phase (see ClaudeCliRunner.start()'s own stdio: ["ignore", ...], which only prevents
 * *that* process's own startup stdin probe from hanging) and has no spawn-option reach into what
 * the CLI does internally per tool call. See `.claude/rules/conduct.md` for the agent-facing
 * convention (`</dev/null` on any command that might read stdin) this can't itself enforce.
 *
 * Since the board can't close that inner stdin, this instead watches for the run going completely
 * silent -- re-armed on every raw stdout chunk (see _runPhase) -- and treats
 * inactivityTimeoutMs of dead air as wedged, killing the process group well under
 * DEFAULT_PHASE_TIMEOUT_MS's 40-minute ceiling. 8 minutes is deliberately generous relative to
 * legitimate quiet stretches observed in this repo's phases (verifyRouter.js's from-scratch
 * `cmake --build` / `pip install -e ".[dev]"` are both well under that with no output gap anywhere
 * near this size) while still being far tighter than the phase timeout. Unlike a phase timeout
 * (always a hard block, see DEFAULT_PHASE_TIMEOUT_MS), an inactivity timeout during the
 * implementer or reviewer phase is treated as a retryable FAIL -- see _runAttempt -- since a
 * stdin-hang is a one-off incident in a single tool call, not evidence the whole approach is stuck
 * the way exceeding the full phase budget is.
 */
export const DEFAULT_INACTIVITY_TIMEOUT_MS = 8 * 60 * 1000;

/**
 * Per-agent inactivity budgets (T-0309), a structural copy of PHASE_TIMEOUT_MS_BY_AGENT --
 * see resolveInactivityTimeoutMs for the shared override -> byAgent -> fallback precedence.
 *
 * `assets` (20 min) -- DEFAULT_INACTIVITY_TIMEOUT_MS's own docstring justifies 8 minutes
 * against this repo's `cmake --build` / `pip install -e ".[dev]"` quiet stretches; it never
 * considered GPU training. T-0229 (see PHASE_TIMEOUT_MS_BY_AGENT's docstring) measured a
 * ~7-minute SDXL checkpoint load (6.94 GB at ~32 MB/s over the WSL 9p /mnt/f mount) before
 * training -- or generation -- even starts, and noted the checkpoint read rate varies run to
 * run. That is close enough to the unmodified 8-minute default that a slower-than-usual load
 * alone could trip the watchdog on a run that was never stuck, purely from disk I/O variance
 * unrelated to any hang. Once training is underway the ~98s/step cadence (T-0229) keeps the
 * default well fed regardless -- it's specifically the monolithic, no-progress-signal load
 * phase this widens for.
 *
 * 20 minutes leaves ~13 minutes of headroom above the measured ~7-minute load -- real slack
 * for read-rate variance, not a token bump -- while staying an order of magnitude under
 * PHASE_TIMEOUT_MS_BY_AGENT.assets (240 min), so a genuinely wedged assets run is still
 * caught in well under a third of its phase budget.
 *
 * This is a cost ceiling, same spirit as PHASE_TIMEOUT_MS_BY_AGENT -- not the hang defence.
 * The mtime-liveness card is what actually tells a working run apart from a wedged one (see
 * probeLivenessMtime / the filesystem-liveness reprieve in _runPhase, which already re-arms
 * this same deadline on observed disk progress); this only sizes the residual silent-stdout
 * budget per agent class once that evidence is available. Nothing stops a future per-agent
 * entry here from exceeding that same agent's PHASE_TIMEOUT_MS_BY_AGENT entry -- the two
 * budgets are independent axes (one bounds silence, the other bounds wall-clock), so that
 * would be an unusual configuration, not an invalid one.
 *
 * Note this keys on the agent the PHASE runs as, not the card's agent, exactly like
 * PHASE_TIMEOUT_MS_BY_AGENT: an assets card's reviewer phase runs as `reviewer` and keeps
 * the default.
 */
export const INACTIVITY_TIMEOUT_MS_BY_AGENT = Object.freeze({
  assets: 20 * 60 * 1000
});

const INACTIVITY_TIMEOUT_ENV_VAR = "INACTIVITY_TIMEOUT_MS";

/**
 * Inactivity budget for *agent*, in precedence order -- identical shape to
 * resolvePhaseTimeoutMs:
 *   1. `override` -- the process-wide INACTIVITY_TIMEOUT_MS escape hatch (or an injected
 *      value in tests). Applies to every agent, deliberately: it exists to override.
 *   2. `byAgent` -- the per-agent budget above.
 *   3. `fallback` -- DEFAULT_INACTIVITY_TIMEOUT_MS.
 *
 * A non-positive or unparseable override is ignored rather than trusted, so a typo in the
 * env var cannot silently disable the watchdog.
 */
export function resolveInactivityTimeoutMs(
  agent,
  { override = null, byAgent = INACTIVITY_TIMEOUT_MS_BY_AGENT, fallback = DEFAULT_INACTIVITY_TIMEOUT_MS } = {}
) {
  const parsedOverride = Number(override);
  if (override !== null && override !== undefined && Number.isFinite(parsedOverride) && parsedOverride > 0) {
    return parsedOverride;
  }
  // Own-property check only: an agent literally named "constructor" or "toString" must
  // not pick up a function off Object.prototype and be compared as a number.
  const perAgent =
    typeof agent === "string" && byAgent && Object.prototype.hasOwnProperty.call(byAgent, agent)
      ? Number(byAgent[agent])
      : NaN;
  if (Number.isFinite(perAgent) && perAgent > 0) return perAgent;
  return fallback;
}

/** INACTIVITY_TIMEOUT_MS env var: a global override across every agent, or null when unset/invalid. */
function inactivityTimeoutOverrideFromEnv() {
  const raw = process.env[INACTIVITY_TIMEOUT_ENV_VAR];
  const parsed = Number(raw);
  return raw && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Bounded retry window for `gh pr create` (GraphQL) on a PASS, before falling back to the REST
 * API -- sized off the 2026-08-17 incident where GraphQL alone returned "HTTP 503 ...
 * api.github.com/graphql" for several minutes while REST stayed reachable (reviewer PASSed
 * T-0117, PR-open failed, and the failure was silently swallowed -- a human had to notice the
 * card stuck in `review` with no PR). 4 attempts, doubling from PR_OPEN_BACKOFF_BASE_MS and
 * capped at PR_OPEN_BACKOFF_MAX_MS, totals at most ~1+2+4=7s of backoff -- long enough to ride
 * out a brief blip, short enough not to hang a run over a real outage before trying REST.
 */
export const PR_OPEN_GRAPHQL_MAX_ATTEMPTS = 4;
export const PR_OPEN_BACKOFF_BASE_MS = 1000;
export const PR_OPEN_BACKOFF_MAX_MS = 8000;

/**
 * Smaller retry budget for the REST fallback itself -- REST stayed up throughout the incident
 * that motivated this, so this is just insurance against a brief blip in REST too, not a second
 * full retry cycle.
 */
export const PR_OPEN_REST_MAX_ATTEMPTS = 2;

const AUTO_OPEN_PR_DISABLE_VALUES = new Set(["0", "false", "off", "no"]);

/** AUTO_OPEN_PR env var: default ON; set to "0"/"false"/"off"/"no" (any case) to disable auto-PR on PASS. */
function autoOpenPrFromEnv() {
  return !AUTO_OPEN_PR_DISABLE_VALUES.has((process.env.AUTO_OPEN_PR ?? "").toLowerCase());
}

const AUTO_CAPTURE_UNCOMMITTED_DISABLE_VALUES = new Set(["0", "false", "off", "no"]);

/**
 * AUTO_CAPTURE_UNCOMMITTED_WORK env var: default ON; set to "0"/"false"/"off"/"no" (any case) to
 * disable the post-implementer capture safety net (see `_captureUncommittedImplementerWork`).
 */
function autoCaptureUncommittedFromEnv() {
  return !AUTO_CAPTURE_UNCOMMITTED_DISABLE_VALUES.has((process.env.AUTO_CAPTURE_UNCOMMITTED_WORK ?? "").toLowerCase());
}

/** Appends a timestamped `## <heading>` note to a task body -- how validation results are recorded on the card. */
export function appendNote(body, heading, text) {
  const timestamp = new Date().toISOString();
  const trimmed = body.replace(/\n+$/, "");
  const prefix = trimmed.length > 0 ? `${trimmed}\n\n` : "";
  return `${prefix}## ${heading} (${timestamp})\n\n${text}\n`;
}

/**
 * Ties the slice-B runner engine to the board: on runCard, cuts a worktree for the card,
 * runs the implementer, hands off to the read-only reviewer, and applies the reviewer's
 * verdict -- PASS pushes the branch and moves the card to `review`; FAIL automatically
 * re-runs the implementer on the same worktree/branch (with the FAIL notes + comments
 * injected into its prompt, the same resume mechanics a manual re-run uses) for up to
 * MAX_AUTO_RETRY_ATTEMPTS total runs, and only lands the card on `blocked` once that cap
 * is consumed. Any runner failure (crash, missing verdict) blocks it immediately instead of
 * guessing or retrying. Never issues a transition that reaches `done`.
 */
export class RunOrchestrator {
  constructor({
    store,
    hub,
    runner,
    git = gitOps,
    github = githubOps,
    autoOpenPr = autoOpenPrFromEnv(),
    autoCaptureUncommitted = autoCaptureUncommittedFromEnv(),
    phaseTimeoutMs = phaseTimeoutOverrideFromEnv(),
    phaseTimeoutsByAgent = PHASE_TIMEOUT_MS_BY_AGENT,
    inactivityTimeoutMs = inactivityTimeoutOverrideFromEnv(),
    inactivityTimeoutsByAgent = INACTIVITY_TIMEOUT_MS_BY_AGENT,
    livenessProbeIntervalMs = DEFAULT_LIVENESS_PROBE_INTERVAL_MS,
    streamEndWaitMs = DEFAULT_STREAM_END_WAIT_MS,
    probeLivenessMtimeFn = probeLivenessMtime,
    repoRoot,
    worktreesDir = path.join(repoRoot, "worktrees"),
    runsDir = path.join(repoRoot, "tasks", ".runs"),
    tasksDir = path.join(repoRoot, "tasks"),
    agentsDir = path.join(repoRoot, ".claude", "agents"),
    rulesDir = path.join(repoRoot, ".claude", "rules"),
    baseBranch = "develop",
    taskStoreKind = "fs",
    idAllocator,
    loadAgentDefFn = loadAgentDef,
    loadRulesFn = loadRules,
    resolveAllowedToolsFn = resolveAllowedTools,
    buildPromptFn = buildPrompt,
    buildPlannerPromptFn = buildPlannerPrompt,
    buildReviewerPromptFn = buildReviewerPrompt,
    buildMergeConflictPromptFn = buildMergeConflictPrompt,
    extractVerdictFn = extractVerdictFromEvents,
    crossCheckVerdictFn = crossCheckVerdict,
    readVerdictEntriesFn = readVerdictEntries,
    appendVerdictEntryFn = appendVerdictEntry,
    recordAttemptUsageFn = recordAttemptUsage,
    ensureExecutionIdFn = ensureExecutionId,
    clearExecutionIdFn = clearExecutionId,
    drainPendingUsageWritesFn = drainPendingUsageWrites,
    generateInvocationIdFn = randomUUID,
    buildVerdictDigestFn = buildVerdictDigest,
    createRunLogFn = createRunLog,
    writeRunStateFn = writeRunState,
    heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS,
    clearRunStateFn = clearRunState,
    createCardFn = createCardDefault,
    hostIssueRegistry = KNOWN_HOST_ISSUES,
    now = () => new Date(),
    quietHours = quietHoursFromEnv(),
    sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    readAcceptanceEditFn = readAcceptanceEdit,
    onIdle = () => {}
  }) {
    /** T-0449: who/when edited the live Acceptance text (db card_events); null when unknown. */
    this.readAcceptanceEditFn = readAcceptanceEditFn;
    /** T-0449: taskId -> the Acceptance section frozen for the run in flight (memory only). */
    this._freezes = new Map();
    /** T-0485: the 00:00-10:00 Europe/Budapest window; see quietHours.js. */
    this.quietHours = quietHours;
    /** taskId -> launch trigger of the run in flight ("auto" unless the Run button started it). */
    this._runTriggers = new Map();
    this.store = store;
    this.hub = hub;
    this.runner = runner;
    this.git = git;
    this.github = github;
    this.autoOpenPr = autoOpenPr;
    this.autoCaptureUncommitted = autoCaptureUncommitted;
    // Global escape hatch (PHASE_TIMEOUT_MS, or injected). null = defer to the per-agent map.
    this.phaseTimeoutOverrideMs = phaseTimeoutMs ?? null;
    this.phaseTimeoutsByAgent = phaseTimeoutsByAgent;
    // Same shape (INACTIVITY_TIMEOUT_MS, or injected). null = defer to the per-agent map.
    this.inactivityTimeoutMs = inactivityTimeoutMs ?? null;
    this.inactivityTimeoutsByAgent = inactivityTimeoutsByAgent;
    this.livenessProbeIntervalMs = livenessProbeIntervalMs;
    this.streamEndWaitMs = streamEndWaitMs;
    this.probeLivenessMtimeFn = probeLivenessMtimeFn;
    this.repoRoot = repoRoot;
    this.worktreesDir = worktreesDir;
    this.runsDir = runsDir;
    this.tasksDir = tasksDir;
    this.agentsDir = agentsDir;
    this.rulesDir = rulesDir;
    this.baseBranch = baseBranch;
    this.taskStoreKind = taskStoreKind;
    this.idAllocator = idAllocator;
    this.loadAgentDefFn = loadAgentDefFn;
    this.loadRulesFn = loadRulesFn;
    this.resolveAllowedToolsFn = resolveAllowedToolsFn;
    this.buildPromptFn = buildPromptFn;
    this.buildPlannerPromptFn = buildPlannerPromptFn;
    this.buildReviewerPromptFn = buildReviewerPromptFn;
    this.buildMergeConflictPromptFn = buildMergeConflictPromptFn;
    this.extractVerdictFn = extractVerdictFn;
    this.crossCheckVerdictFn = crossCheckVerdictFn;
    this.readVerdictEntriesFn = readVerdictEntriesFn;
    this.appendVerdictEntryFn = appendVerdictEntryFn;
    this.recordAttemptUsageFn = recordAttemptUsageFn;
    this.ensureExecutionIdFn = ensureExecutionIdFn;
    this.clearExecutionIdFn = clearExecutionIdFn;
    this.drainPendingUsageWritesFn = drainPendingUsageWritesFn;
    this.generateInvocationIdFn = generateInvocationIdFn;
    /** taskId -> the current runCard() span's unique execution id (usageLedger.js). */
    this._executionIds = new Map();
    this.buildVerdictDigestFn = buildVerdictDigestFn;
    this.createRunLogFn = createRunLogFn;
    this.writeRunStateFn = writeRunStateFn;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    /** taskId -> {pid, runLogPath} most recently recorded, so the heartbeat can rewrite them. */
    this._lastRunMarker = new Map();
    /** taskIds whose branch a successful PASS already pushed, so the finally block does not re-push. */
    this._branchPushed = new Set();
    /** taskIds whose PR branch must not be pushed by the finally block: a refused ledger step sent the work to a recovery branch (T-0504). */
    this._recoveryHeld = new Set();
    /** T-0508: taskId -> { head, developCommit } the reviewer last tested (memory only). */
    this._reviewedStates = new Map();
    this.clearRunStateFn = clearRunStateFn;
    this.createCardFn = createCardFn;
    this.hostIssueRegistry = hostIssueRegistry;
    this.now = now;
    this.sleepFn = sleepFn;
    this.onIdle = onIdle;
    this.activeRuns = new Map();
    // Tracks the full span of runCard() (worktree setup through cleanup), unlike
    // activeRuns above which is only set while a phase's child process is actually
    // alive -- it goes empty between phases (e.g. implementer exited, reviewer not
    // yet spawned). Anything gating "is it safe to restart the service" needs the
    // wider window: killing the process between phases would still orphan the run.
    this.activeCardIds = new Set();
  }

  isRunning(taskId) {
    return this.activeRuns.has(taskId);
  }

  /** True while any card run (from worktree setup through final cleanup) is in flight. */
  hasActiveRuns() {
    return this.activeCardIds.size > 0;
  }

  /**
   * Writes a task update and broadcasts it over the board socket in the same
   * tick -- the board must not depend solely on the tasks/*.md file watcher
   * (which is debounced by chokidar's atomic-write detection) to learn that
   * a run changed a card's status.
   *
   * Also commits the card file to repoRoot, the same way handlePatchTask/comments/
   * attachments do (see httpApi.js) -- every in-run status flip (ready -> in-progress ->
   * validation -> review, or -> blocked) used to leave repoRoot's working tree dirty, which
   * is exactly what made the Done-triggered `pullDevelop` abort with "local changes would be
   * overwritten by merge" the moment origin touched the same card file. Best-effort: a commit
   * failure (e.g. a lock collision with a concurrent pull) must never fail the run itself, so
   * it's caught and logged -- the card falls back to the old drift-until-next-write behavior
   * for that one write, same as handlePatchTask's matching fallback.
   *
   * In db mode (`taskStoreKind === "db"`), the commit step is skipped entirely -- there is no
   * tasks/*.md file to commit, card state lives only in SQLite (docs/design/cards-to-database.md,
   * Phase 2). The broadcast above already fires unconditionally, so the board's live view never
   * depended on the commit in the first place.
   */
  async _updateAndBroadcast(taskId, patch) {
    // The runner half of the human direction-approval gate (approvalGate.js): no automated
    // write may complete a card whose deliverable a human still has to sign off on. This is
    // the chokepoint every orchestrator write passes through, which is why the check lives
    // here rather than at each call site -- a future run path that sets `done` gets the guard
    // for free instead of having to remember it. See docs/board-invariants.md AP-2.
    if (patch && patch.status === "done") {
      assertRunnerMayApply(await this.store.get(taskId), patch);
    }

    const updated = await this.store.update(taskId, patch);
    this.hub.broadcast({ type: "changed", id: taskId, task: updated });

    if (this.taskStoreKind !== "db" && this.repoRoot && this.tasksDir && this.git.autoCommitCardsOnCreateFromEnv()) {
      try {
        const relativePath = path.relative(this.repoRoot, path.join(this.tasksDir, `${taskId}.md`));
        const changedFields = Object.keys(patch).filter((key) => key !== "id");
        const message =
          changedFields.length > 0
            ? `chore(board): update card ${taskId} (${changedFields.join(", ")})`
            : `chore(board): update card ${taskId}`;
        await this.git.commitTaskFile({ repoRoot: this.repoRoot, filePath: relativePath, message });
      } catch (err) {
        console.warn(`Board: failed to commit run-status update for ${taskId} (leaving it untracked):`, err.message);
      }
    }

    return updated;
  }

  /**
   * Fix-plan item #3. Refreshes the run's liveness marker every `heartbeatIntervalMs` for the
   * whole runCard span -- crucially including the gaps BETWEEN phases, where no child process
   * exists and nothing appends to the run log, and where a healthy run therefore used to look
   * dead to anything reading the filesystem. Returns a stop function; the timer is unref'd so it
   * can never hold the process open, and every write is best-effort for the same reason
   * writeRunState itself is: liveness bookkeeping must never fail a run.
   */
  _startHeartbeat(taskId) {
    if (!this.heartbeatIntervalMs || this.heartbeatIntervalMs <= 0) return () => {};
    const beat = () => {
      const marker = this._lastRunMarker.get(taskId) ?? { pid: null, runLogPath: null };
      Promise.resolve(
        this.writeRunStateFn({
          runsDir: this.runsDir,
          taskId,
          pid: marker.pid,
          runLogPath: marker.runLogPath,
          now: this.now
        })
      ).catch(() => {});
    };
    beat();
    const timer = setInterval(beat, this.heartbeatIntervalMs);
    if (typeof timer.unref === "function") timer.unref();
    return () => {
      clearInterval(timer);
      this._lastRunMarker.delete(taskId);
    };
  }

  /**
   * Best-effort push so committed work outlives the worktree. Never throws, never re-blocks.
   *
   * Skips the push entirely when `branch` carries no commits ahead of `this.baseBranch` -- the
   * same "no commits on branch" signal `_runAttempt` already uses via `diffNames` (T-0299 edge
   * case: an empty branch on origin is noise, not a rescue). This covers both a run that crashed
   * before its first commit and the explicit no-commits block, without having to distinguish
   * them here.
   */
  async _preserveBranch(taskId, worktreeDir, branch) {
    // T-0504: a card with a PR whose PASS was refused already put its work on a recovery branch.
    // The PR's own branch on origin must not move, so nothing is pushed here.
    if (this._recoveryHeld?.delete(taskId)) {
      console.log(`assembled-board: not pushing ${branch} for ${taskId} -- its work went to a recovery branch`);
      return;
    }
    try {
      const changedPaths = await this.git.diffNames({ worktreeDir, baseBranch: this.baseBranch });
      if (changedPaths.length === 0) {
        console.log(`assembled-board: nothing to preserve for ${taskId} -- ${branch} has no commits ahead of ${this.baseBranch}`);
        return;
      }
      await this.git.push({ worktreeDir, branch });
      console.log(`assembled-board: preserved ${taskId} -- pushed ${branch} after a non-PASS outcome`);
    } catch (err) {
      console.warn(`assembled-board: could not preserve ${taskId} by pushing ${branch}: ${err.message}`);
    }
  }

  async runCard(taskId, { trigger = "auto" } = {}) {
    const task = await this.store.get(taskId);
    if (!task) {
      throw new Error(`Task ${taskId} not found`);
    }
    if (task.status !== "ready" && task.status !== "review" && task.status !== "blocked") {
      throw new Error(`Cannot run ${taskId}: status is "${task.status}", expected "ready", "review", or "blocked"`);
    }
    // "dispatch" is the escalation flow's non-executable sentinel (see escalationRemediation.js
    // / taskParser.js's ASSIGNABLE_AGENT_NAMES comment): this is the pick-up loop's chokepoint --
    // every run, manual or automated, passes through runCard() -- so refusing it here is what
    // guarantees a remediation card surfaces in `ready` for a human/Dispatch to grab and never
    // gets auto-run.
    if (task.agent === "dispatch") {
      throw new Error(`Cannot run ${taskId}: assigned to "dispatch" -- awaiting human/Dispatch pickup, not eligible for automated runs`);
    }
    // Guards re-entrancy across the whole runCard span, including the auto-retry loop's
    // FAIL -> next-attempt gap where the phase-level activeRuns map is momentarily empty
    // (see _runPhase) but the card is still very much in flight -- activeRuns alone would
    // let a concurrent call slip through in that window.
    if (this.activeCardIds.has(taskId)) {
      throw new Error(`Task ${taskId} already has an active run`);
    }

    const branch = `feature/${taskId}`;
    const worktreeDir = path.join(this.worktreesDir, taskId);

    this.activeCardIds.add(taskId);
    // T-0485: a run started by the Run button is exempt from quiet hours (a person pressed it).
    this._runTriggers.set(taskId, trigger);
    if (trigger === "manual" && quietState(this.now().getTime(), this.quietHours).quiet) {
      console.log(`assembled-board: ${taskId} is running in quiet hours (manual trigger -- exempt)`);
    }
    // T-0367 fix round (Codex review 2026-09-12, P1): minted/persisted before ANY process is
    // spawned (worktree setup, planner, implementer, reviewer, merge-conflict all follow this),
    // so every usage-ledger entry this run produces carries the SAME id -- a rerun of this same
    // card starts a fresh execution id rather than colliding with a previous launch's attempt-1
    // ledger files. `ensureExecutionIdFn` reuses a persisted id instead of minting a new one only
    // when one is already on disk -- i.e. a genuine replay/recovery of a run whose own cleanup
    // never got to finish (see the `finally` block below, which clears it on every normal exit).
    const executionId = await this.ensureExecutionIdFn({ runsDir: this.runsDir, cardId: taskId });
    this._executionIds.set(taskId, executionId);
    let worktreeReady = false;
    const stopHeartbeat = this._startHeartbeat(taskId);
    try {
      // Human/API-initiated run: always grants a fresh auto-retry allowance, even if the
      // card was previously blocked for exhausting all MAX_AUTO_RETRY_ATTEMPTS auto-retries.
      await this._updateAndBroadcast(taskId, { attempts: 0 });

      // Fix-plan item #4: the status write comes BEFORE worktree setup. It used to sit after
      // addWorktree + copyBoardNodeModules, so a run that was already tracked in activeCardIds
      // still displayed as `ready` for the whole of a cold worktree creation -- and `ready` is
      // exactly what the auto-launch poller selects, which is what defeated its second idle
      // condition. The card must never be launchable-looking once this run owns it.
      await this._updateAndBroadcast(taskId, { status: "in-progress" });

      let reused = false;
      try {
        const result = await this.git.addWorktree({ repoRoot: this.repoRoot, worktreeDir, branch, baseBranch: this.baseBranch });
        reused = Boolean(result && result.reused);
        worktreeReady = true;
      } catch (err) {
        await this._blocked(taskId, `worktree creation failed: ${err.message}`);
        return;
      }

      // T-0538: a per-run COPY, never a link to the live folder (a link let `npm ci` in a
      // worktree empty the live board's packages). A failed copy stops the run before any agent.
      try {
        await this.git.copyBoardNodeModules({ worktreeDir, repoRoot: this.repoRoot });
      } catch (err) {
        await this._blocked(taskId, `node_modules copy failed: ${err.message}`);
        return;
      }

      const runLog = await this.createRunLogFn({ runsDir: this.runsDir, taskId, now: this.now });
      try {
        await this._runCardInWorktree(taskId, task, worktreeDir, branch, runLog, reused);
      } finally {
        await runLog.close();
      }
    } finally {
      stopHeartbeat();
      // Data-loss fix (docs/reviews/... section 4.0a; T-0299): persist committed work on ANY
      // terminal outcome, not only PASS. _handlePass pushes (and only it opens a PR -- see its
      // own git.push call above _openPullRequest -- so pushing here never implies "ready for
      // review"); every other ending -- a FAIL that exhausts retries, a crash, a phase timeout --
      // previously left the commits only in a worktree a later re-run is free to reclaim. On
      // 2026-09-03 that stranded 1047 lines on T-0288 and 253 on T-0290, both recovered by hand.
      // This `await` completing before runCard() returns, combined with the activeCardIds
      // re-entrancy guard at the top of runCard(), is what guarantees the push always lands
      // before either reclamation call site a later run of the same card could hit:
      // gitOps.addWorktree()'s reclaimOrDetectExisting (discards a branch with no commits beyond
      // baseBranch) and gitOps.removeWorktree (force-deletes the whole worktree directory).
      // Best-effort by design: preservation must never change a run's outcome.
      if (worktreeReady && !this._branchPushed.delete(taskId)) {
        await this._preserveBranch(taskId, worktreeDir, branch);
      }
      this.activeCardIds.delete(taskId);
      this._freezes.delete(taskId);
      this._runTriggers.delete(taskId);
      this._reviewedStates.delete(taskId);
      // Best-effort: the orphan reaper only ever trusts a *present* runstate file, so once
      // there's no more span of runCard() left to protect, clearing it (rather than leaving a
      // stale pid behind) keeps a future restart's liveness check from having to reason about
      // a runstate written by a run that's already fully finished.
      await this.clearRunStateFn({ runsDir: this.runsDir, taskId });
      // T-0367 fix round (Codex review 2026-09-12, P2): every usage-ledger write this run
      // dispatched was fire-and-forget (`void this._recordUsage(...)`) so it never added latency
      // to the run itself -- but that also means one could still be in flight right here. Drain
      // them before this runCard() span is considered over, so the run's own terminal write is
      // guaranteed to have reached disk rather than racing the process's own exit. Best-effort:
      // wrapped so a drain failure can never fail the run it's instrumenting.
      await this.drainPendingUsageWritesFn().catch(() => {});
      // Same posture as clearRunStateFn above: this run's own span is over, so the next
      // runCard() call for this card (a genuinely new launch) must mint a fresh execution id
      // rather than reusing this one. Only a runCard() call whose OWN cleanup never got to run
      // (e.g. the whole board process died mid-run) leaves the persisted id behind for
      // ensureExecutionIdFn to recover on the next call.
      this._executionIds.delete(taskId);
      await this.clearExecutionIdFn({ runsDir: this.runsDir, cardId: taskId });
      if (this.activeCardIds.size === 0) {
        this.onIdle();
      }
    }
  }

  /**
   * Runs the implementer -> reviewer cycle, looping on reviewer FAIL up to
   * MAX_AUTO_RETRY_ATTEMPTS total attempts (see the class docstring). The retry itself is a
   * plain in-process loop -- not a fresh call to the public runCard() -- so it stays inside
   * this single runCard() invocation's activeCardIds span the whole time: the orphanReaper
   * (which only reaps cards absent from activeCardIds) and the restart coordinator's
   * hasActiveRuns() guard both see one continuous in-flight run across every retry, exactly
   * like a live run today, instead of a card that repeatedly looks idle between attempts.
   * Each attempt is a full sequential implementer+reviewer cycle -- never parallel, never a
   * tight loop, since each iteration blocks on real `claude` child processes.
   *
   * This is also what fixes the pre-#63 dead end: that version set the FAIL status to
   * `in-progress`, a status runCard()'s own guard rejects, so nothing could ever act on it
   * again. Driving the retry as a direct in-process call here means it never depends on a
   * status a human (or the HTTP API) would have to click "Run" on.
   */
  async _runCardInWorktree(taskId, task, worktreeDir, branch, runLog, reused = false) {
    // Unassigned cards run planner first to expand the spec, then a generic implementer.
    if (task.agent === null) {
      if (await this._stopForQuietHours(taskId, "planning", "planner", runLog)) return;
      const plannerOk = await this._planUnassignedCard(taskId, task, worktreeDir, runLog);
      if (!plannerOk) return;
    }
    const effectiveAgent = task.agent ?? "generic";

    // Pre-flight: verify the card has a parseable ## Acceptance checklist before running an
    // implementer. For agent:null cards this runs after the planner has expanded the spec; for
    // pre-assigned cards it runs immediately. Root cause from T-0186: 6 of 16 sampled rework
    // cycles were caused solely by a missing Acceptance section — implementation correct but
    // reviewer FAILed on the absent checklist. Catching this here saves one implementer LLM
    // call + one reviewer LLM call per underspecified card (see acceptancePreflight.js).
    //
    // Skip for blocked re-runs: the card was already validated once; blocking it again on a
    // missing Acceptance section would prevent legitimate recovery runs (the Blocked note
    // appended to the body doesn't add an Acceptance section, so a previously-valid card
    // that was blocked mid-run would be permanently un-runnable).
    let startCopy = null;
    if (task.status !== "blocked") {
      const preFlightTask = await this.store.get(taskId);
      startCopy = preFlightTask;
      const preflight = checkAcceptancePreflight(preFlightTask);
      if (!preflight.ok) {
        await this._blocked(taskId, preflight.message);
        return;
      }

      // Pre-flight (HANDOFF §23-b): checks the AC's actionable claims against the assigned
      // agent's tool grants and against external capabilities/resources it names (a ComfyUI
      // checkpoint/LoRA/custom node, a service endpoint) -- before the implementer child process
      // is spawned. Precedents this exists to catch before burning implementer/GPU time: T-0212
      // (assets.md tilde-vs-absolute python grant gap), T-0222 (AC required "open a PR", never
      // satisfiable by any implementer agent), T-0193 (ten FAILs on a missing reviewer grant).
      // Same fail-fast/blocked path as the acceptance-checklist preflight above -- a capability
      // gap is exactly as much a genuine blocker as a missing Acceptance section is.
      const capabilityPreflight = checkCapabilityPreflight(preFlightTask, effectiveAgent, {
        agentsDir: this.agentsDir,
        resolveAllowedToolsFn: this.resolveAllowedToolsFn
      });
      if (!capabilityPreflight.ok) {
        await this._blocked(taskId, capabilityPreflight.message);
        return;
      }

      // Preflight (T-0323): a card whose assigned agent matches a *known, already-diagnosed*
      // unresolved host-side blocker (docs/design/host-action-escalation.md; ComfyUI determinism
      // flags from T-0272/T-0317 are the worked example) is told immediately instead of spending
      // MAX_AUTO_RETRY_ATTEMPTS rediscovering a wall someone already hit. Routes through the same
      // structured-report/remediation-card machinery retry-exhaustion escalation uses, via
      // _blockOnHostAction, so a human/Dispatch gets the identical actionable handoff either way.
      const hostStatePreflight = checkHostStatePreflight(preFlightTask, effectiveAgent, {
        registry: this.hostIssueRegistry
      });
      if (!hostStatePreflight.ok) {
        await this._blockOnHostAction(taskId, preFlightTask, hostStatePreflight, runLog);
        return;
      }

      // Warn-only pre-flight (T-0300): flags likely-agent-impossible AC phrasings -- a human-only
      // observation, an ungranted ops/browser-driver tool, PR/CI-green circularity, named-human
      // approval circularity, or an external reference-source "all must succeed" requirement (see
      // impossibleAcceptancePreflight.js). Deliberately never blocks, unlike the two preflights
      // above: these are heuristics over freeform English, not a definite grant lookup, so a false
      // positive here must never stop a legitimate card from running (T-0300's own explicit
      // acceptance criterion). Surfaced as a card comment and a run-log event for a human to read.
      const impossibleAcceptance = checkImpossibleAcceptancePreflight(preFlightTask, effectiveAgent, {
        agentsDir: this.agentsDir,
        resolveAllowedToolsFn: this.resolveAllowedToolsFn,
        taskStoreKind: this.taskStoreKind
      });
      if (impossibleAcceptance.warnings.length > 0) {
        await this._logImpossibleAcceptanceWarning(taskId, runLog, impossibleAcceptance.warnings);
      }

      // Warn-only pre-flight (T-0365): flags a card whose ## Acceptance section has no bold
      // **Edge cases:** block (planner.md's convention, unenforced by design -- see
      // edgeCasesPreflight.js). This is a planning-warning experiment, not a demonstrated fix:
      // T-0065/T-0120/T-0122 (the rework-rate evidence this card was proposed against) do all
      // predate that convention, but their own archived FAIL/Blocked notes each name a different
      // cause unrelated to a missing checklist -- see edgeCasesPreflight.js's header comment and
      // tasks/T-0365.md's "FIX ROUND 1" section for the quoted notes. The rework-rate root cause
      // remains unidentified; this warning only surfaces the (unenforced) missing-block convention
      // on the unverified hope that doing so helps. Deliberately never blocks, same reasoning as
      // the impossible-acceptance preflight above: this is a heuristic over freeform structure,
      // not a definite grant lookup.
      const edgeCasesPreflight = checkEdgeCasesPreflight(preFlightTask);
      if (edgeCasesPreflight.warnings.length > 0) {
        await this._logEdgeCasesWarning(taskId, runLog, edgeCasesPreflight.warnings);
      }
    }

    // T-0449: freeze the Acceptance section from the same copy the start checks passed (or, for a
    // blocked card that skipped them, a copy read now, after planning). Never later than this.
    if (!(await this._freezeAcceptance(taskId, startCopy ?? (await this.store.get(taskId)), runLog))) return;

    let currentReused = reused;
    const attemptRecords = [];
    // T-0343: this card's own attempt budget, falling back to MAX_AUTO_RETRY_ATTEMPTS when the
    // card carries no explicit override -- see _effectiveMaxAttempts.
    const maxAttempts = this._effectiveMaxAttempts(task);
    // Tracks the previous attempt's failure signature (§23-a) so two consecutive attempts that
    // fail for the identical, unfixable reason abort the loop immediately instead of burning the
    // remaining maxAttempts slots on repeats -- see _handleFailValidation/
    // _escalateIfGenuineBlocker below for how the abort is surfaced.
    let previousSignature = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // Re-fetch: a prior attempt in this same loop may have appended a FAIL note to the
      // body (read by the implementer's "continuing existing work" prompt on the retry).
      const liveTask = await this.store.get(taskId);
      await this._updateAndBroadcast(taskId, { attempts: attempt });

      const attemptResult = await this._runAttempt(
        taskId,
        liveTask,
        effectiveAgent,
        worktreeDir,
        branch,
        runLog,
        currentReused,
        attempt
      );
      if (attemptResult.stop) return;
      const { events } = attemptResult;
      // T-0449: attach what was judged to the verdict before any branch below handles it.
      const verdict = this._withJudgment(taskId, attemptResult.verdict);

      if (verdict.verdict === "PASS") {
        await this._handlePass(taskId, liveTask, worktreeDir, branch, verdict, runLog, currentReused, effectiveAgent);
        return;
      }

      // NEEDS_HUMAN_DECISION (T-0341, §23-b): the card's own acceptance criteria have become a
      // scope or design question the reviewer cannot resolve -- not a fixable defect, so retrying
      // cannot help. Halts unconditionally, before any signature/no-progress bookkeeping and
      // regardless of attempts remaining -- this is the exact fix for the 2026-09-08 incident,
      // where a reviewer's FAIL notes said outright "this must NOT be auto-retried" and the
      // harness retried anyway because a FAIL verdict was a FAIL verdict.
      if (verdict.verdict === "NEEDS_HUMAN_DECISION") {
        await this._handleNeedsHumanDecision(taskId, verdict, attempt, maxAttempts);
        return;
      }

      // Inactivity timeouts are excluded from signature comparison (see _inactivityVerdict's
      // `synthetic` docstring): their reason text is generic by construction, so two in a row
      // isn't evidence of a repeating, unfixable blocker the way a genuine reviewer FAIL is.
      //
      // The signature is computed from the worktree's git state, not the reviewer's notes --
      // see failureSignature.js for why (T-0229 burned all five slots on eight FAILs the
      // reviewer itself called byte-identical, because its notes carry an attempt counter).
      const treeState = verdict.synthetic ? null : await this._readTreeState(worktreeDir);
      const signature = computeFailureSignature({
        phase: verdict.phase,
        verdict: verdict.verdict,
        state: treeState
      });
      const noProgress = signature !== null && previousSignature !== null && signature === previousSignature;
      attemptRecords.push({ attempt, notes: verdict.notes, events, signature });

      const isFinalAttempt = attempt >= maxAttempts;
      const stopping = isFinalAttempt || noProgress;
      await this._handleFailValidation(taskId, verdict, attempt, /* retrying */ !stopping, { noProgress, signature, maxAttempts });
      if (stopping) {
        await this._escalateIfGenuineBlocker(taskId, attemptRecords, runLog, { noProgress, repeatedSignature: noProgress ? signature : null });
        return;
      }

      // Every attempt after the first resumes the same worktree/branch, regardless of
      // whether addWorktree itself had to reuse it (a first attempt can start fresh).
      currentReused = true;
      if (signature !== null) previousSignature = signature;
    }
  }

  /**
   * Worktree git state for the no-progress signature, or null if it cannot be read.
   *
   * Never throws: a git failure here must not take down an otherwise-fine run. Returning null
   * makes the signature null, which is never compared -- so the loop falls back to running the
   * full retry cap rather than risking a false abort on a card that might be progressing.
   */
  async _readTreeState(worktreeDir) {
    if (typeof this.git.readTreeState !== "function") return null;
    try {
      return await this.git.readTreeState({ worktreeDir });
    } catch {
      return null;
    }
  }

  /**
   * T-0508: merges `origin/<base>` into the worktree just before the reviewer starts, with a normal
   * merge and no push, so the reviewer tests the branch together with current develop.
   *
   * Returns `{ stop: true }` when the run was cancelled meanwhile (nothing further may start), else
   * `{ contains, merged }`: `contains` is whether the branch now holds origin's develop (merged, or
   * already level), `merged` whether a merge commit was made. Never throws and never blocks the
   * card: a fetch failure, uncommitted changes or a conflict only skip the step, with a line in the
   * run log, and the review goes on as before (after a PASS, `_syncBranchWithDevelop` resolves a
   * conflict). A conflicting merge is aborted, so the worktree is as it was.
   *
   * The merge registers in `activeRuns` (no child process) so `cancelRun` waits for it to finish
   * instead of removing the worktree under it.
   */
  async _mergeDevelopBeforeReview({ taskId, worktreeDir, runLog }) {
    const g = this.git;
    if (typeof g.fetch !== "function" || typeof g.mergeDevelop !== "function") {
      return { contains: false, merged: false, skipReason: "the merge before the review is not available" };
    }
    const entry = { phase: "merge-before-review", run: null, worktreeDir, cancelled: false };
    let settle;
    entry.settled = new Promise((resolve) => {
      settle = resolve;
    });
    this.activeRuns.set(taskId, entry);
    try {
      let outcome;
      try {
        outcome = await this._mergeDevelopStep({ taskId, worktreeDir, runLog, entry });
      } catch (err) {
        await this._abortMergeBestEffort(worktreeDir);
        outcome = await this._skipMergeBeforeReview(taskId, runLog, err.message);
      }
      // One check for every way out, after the last log entry: a cancel that arrived while a log
      // entry was written (or during any git call) must not let the reviewer start.
      return entry.cancelled ? { stop: true } : outcome;
    } finally {
      if (this.activeRuns.get(taskId) === entry) this.activeRuns.delete(taskId);
      settle();
    }
  }

  /** A log entry that must not change what the step decided: an error from it is swallowed. */
  async _logFinalizeQuietly(taskId, runLog, message) {
    try {
      await this._logFinalize(taskId, runLog, message);
    } catch {
      // The log is a record, not part of the merge.
    }
  }

  async _skipMergeBeforeReview(taskId, runLog, why) {
    await this._logFinalizeQuietly(taskId, runLog, `merge before review skipped: ${why}; the review goes on without develop merged in.`);
    return { contains: false, merged: false, skipReason: why };
  }

  /** The body of the step; `_mergeDevelopBeforeReview` adds the single cancel check around it. */
  async _mergeDevelopStep({ taskId, worktreeDir, runLog, entry }) {
    const g = this.git;
    const base = this.baseBranch;
    if (await g.hasUncommittedChanges({ worktreeDir })) {
      return this._skipMergeBeforeReview(taskId, runLog, "the worktree still has uncommitted changes");
    }
    try {
      await g.fetch({ worktreeDir });
    } catch (err) {
      return this._skipMergeBeforeReview(taskId, runLog, `git fetch failed: ${err.message}`);
    }
    if (entry.cancelled) return { stop: true };
    // The commit is worked out once, here, and that commit is merged: another worktree's fetch can
    // move the shared origin ref at any moment.
    let developCommit;
    if (typeof g.resolveRef === "function") {
      try {
        developCommit = await g.resolveRef({ worktreeDir, ref: `origin/${base}` });
      } catch (err) {
        return this._skipMergeBeforeReview(taskId, runLog, `origin/${base} could not be resolved: ${err.message}`);
      }
    }
    const headBefore = await g.getHeadCommit({ worktreeDir });
    let result;
    try {
      result = await g.mergeDevelop({ worktreeDir, baseBranch: base, ...(developCommit ? { commit: developCommit } : {}) });
    } catch (err) {
      const bad = await this._abortAndVerify(worktreeDir, headBefore);
      if (bad) return this._blockAfterFailedAbort(taskId, worktreeDir, headBefore, bad, entry, runLog);
      return this._skipMergeBeforeReview(taskId, runLog, `git merge failed: ${err.message}`);
    }
    if (result.conflicted) {
      const bad = await this._abortAndVerify(worktreeDir, headBefore);
      if (bad) return this._blockAfterFailedAbort(taskId, worktreeDir, headBefore, bad, entry, runLog);
      const files = result.conflictedFiles.join(", ");
      await this._logFinalizeQuietly(
        taskId,
        runLog,
        `merge before review: origin/${base} conflicts in ${files}; merge aborted, worktree unchanged, the review goes on without develop merged in.`
      );
      return { contains: false, merged: false, skipReason: `origin/${base} conflicts in ${files}` };
    }
    if (result.changed) {
      await this._logFinalizeQuietly(taskId, runLog, `merge before review: merged origin/${base} into the branch (not pushed).`);
    }
    return { contains: true, merged: Boolean(result.changed), developCommit: result.commit ?? developCommit };
  }

  /**
   * Aborts a merge and checks the worktree itself, not git's answer: an error from `merge --abort`
   * alone is no problem (there may have been nothing to abort). Returns null when the state is the
   * one before the merge (same head, no `MERGE_HEAD`, nothing uncommitted), else what is wrong.
   */
  async _abortAndVerify(worktreeDir, headBefore) {
    await this._abortMergeBestEffort(worktreeDir);
    try {
      const problems = [];
      const head = await this.git.getHeadCommit({ worktreeDir });
      if (head !== headBefore) problems.push(`the head is ${head}, not ${headBefore}`);
      if (typeof this.git.mergeInProgress === "function" && (await this.git.mergeInProgress({ worktreeDir }))) {
        problems.push("a merge is still in progress (MERGE_HEAD exists)");
      }
      if (await this.git.hasUncommittedChanges({ worktreeDir })) problems.push("there are uncommitted changes");
      return problems.length > 0 ? problems.join("; ") : null;
    } catch (err) {
      return `the state could not be checked: ${err.message}`;
    }
  }

  /** The abort did not restore the worktree: block the card with what to do there, and start no reviewer. */
  async _blockAfterFailedAbort(taskId, worktreeDir, headBefore, problem, entry, runLog) {
    if (!entry.cancelled) {
      try {
        await this._blocked(
          taskId,
          `merge before review: the merge of origin/${this.baseBranch} was aborted but the worktree is not as before (${problem}). ` +
            `No reviewer was started. Open ${worktreeDir}, run \`git merge --abort\` (or \`git reset --hard ${headBefore}\` once nothing there is needed), ` +
            `check \`git status\`, then start the card again.`
        );
      } catch (err) {
        // The worktree is known to be bad, so no reviewer starts whether or not the block was recorded.
        // No repair and no second try: the reaper blocks a card that is left without a run.
        const line = `merge before review: ${taskId}: the worktree ${worktreeDir} is not as before the merge (${problem}); the card could not be recorded as blocked: ${err.message}`;
        console.error(line);
        await this._logFinalizeQuietly(taskId, runLog, line);
      }
    }
    return { stop: true };
  }

  /**
   * T-0508: the base ref the reviewer's prompt and cross-check use (`origin/<base>` when it exists),
   * plus -- when the branch holds origin's develop -- the note for the prompt. Also remembers which
   * head the reviewer is about to test, for the comment `_handlePass` may post.
   */
  async _noteReviewedState(taskId, worktreeDir, developStep) {
    let baseRef = this.baseBranch;
    let developMerge = null;
    try {
      if (typeof this.git.resolveBaseRef === "function") baseRef = await this.git.resolveBaseRef({ worktreeDir, baseBranch: this.baseBranch });
      if (baseRef.startsWith("origin/")) {
        if (developStep.contains) {
          const commit = developStep.developCommit ?? (await this.git.resolveRef({ worktreeDir, ref: baseRef }));
          developMerge = { ref: baseRef, commit };
        }
        const head = await this.git.getHeadCommit({ worktreeDir });
        this._reviewedStates.set(taskId, {
          head,
          developCommit: developMerge ? developMerge.commit : null,
          skipReason: developMerge ? null : developStep.skipReason ?? "the merge before the review did not happen"
        });
      }
    } catch {
      // Instrumentation only: without it the prompt names no merged commit and no comment is posted.
    }
    return { baseRef, developMerge };
  }

  /**
   * T-0508: after a PASS pushed a newer develop (clean or resolved), the text of the one comment
   * saying the reviewer has not tested that combination -- or null when there is nothing to say (the
   * review state is unknown, or only the approval ledger came in, which T-0504 ended as a source of
   * surprise). Two texts: develop moved during the review, or the reviewer tested without develop
   * because the merge before the review was skipped. `developCommit` is the commit that was merged.
   */
  async _untestedMergeComment(worktreeDir, reviewed, headBeforeSync, developCommit) {
    if (!reviewed || typeof this.git.diffNamesBetween !== "function") return null;
    try {
      const pushedHead = await this.git.getHeadCommit({ worktreeDir });
      if (!pushedHead || pushedHead === headBeforeSync) return null;
      const brought = await this.git.diffNamesBetween({ worktreeDir, from: headBeforeSync, to: pushedHead });
      const ledger = APPROVAL_LEDGER_RELATIVE_PATH.split(path.sep).join("/");
      if (brought.every((file) => file === ledger)) return null;
      const merged = developCommit ?? (await this.git.resolveRef({ worktreeDir, ref: `origin/${this.baseBranch}` }));
      const base = this.baseBranch;
      const tail = "The reviewer has not tested this combination; CI on the pull request must be green for it.";
      if (reviewed.developCommit) {
        return (
          `develop moved during the review. The reviewer tested \`${reviewed.head}\` (with origin/${base} at \`${reviewed.developCommit}\`); ` +
          `the pushed head is \`${pushedHead}\`, which also contains origin/${base} at \`${merged}\`. ${tail}`
        );
      }
      return (
        `The reviewer tested \`${reviewed.head}\` without develop merged in, because ${reviewed.skipReason}. ` +
        `The pushed head is \`${pushedHead}\`, which contains origin/${base} at \`${merged}\`. ${tail}`
      );
    } catch {
      return null;
    }
  }

  /** Runs one implementer+reviewer cycle. Returns `{stop: true}` once the card has already been left in a terminal state (crash/blocked/cancelled) -- the caller must not act further -- or `{stop: false, verdict}` for the caller to grade. */
  async _runAttempt(taskId, task, effectiveAgent, worktreeDir, branch, runLog, reused, attempt) {
    // T-0508: what an earlier attempt's reviewer tested says nothing about this one.
    this._reviewedStates.delete(taskId);
    const agentDef = this.loadAgentDefFn(effectiveAgent, { agentsDir: this.agentsDir });
    const rules = this.loadRulesFn({ rulesDir: this.rulesDir });
    const allowedTools = this.resolveAllowedToolsFn(effectiveAgent, { agentsDir: this.agentsDir });
    const verdictEntries = await this.readVerdictEntriesFn(this.tasksDir, taskId);
    // T-0449: the card as the agents see it (frozen section, plus a notice if the live one was edited).
    const view = await this._acceptanceView(taskId, task, runLog);
    if (view.stop) return { stop: true };
    task = view.promptTask;
    const prompt = this.buildPromptFn({
      task: { ...task, agent: effectiveAgent },
      agentDef,
      rules,
      continuing: reused,
      comments: task.comments ?? [],
      verdictDigest: this.buildVerdictDigestFn(verdictEntries),
      // T-0396: this run's own id, so an implementer that generates assets can find
      // attemptRecorder.js's BOARD_RUN_ID-driven mechanism instead of re-deriving it.
      runId: runLog.runId
    });

    if (await this._stopForQuietHours(taskId, "implementer", effectiveAgent, runLog)) {
      return { stop: true };
    }

    const implementerResult = await this._runPhase({
      taskId,
      task,
      phase: "implementer",
      agent: effectiveAgent,
      prompt,
      allowedTools,
      worktreeDir,
      model: agentDef.model,
      runLog,
      attempt
    });
    if (implementerResult.cancelled) {
      return { stop: true };
    }
    if (implementerResult.timedOut) {
      if (implementerResult.timeoutKind === "inactivity") {
        return {
          stop: false,
          verdict: this._inactivityVerdict("implementer", effectiveAgent),
          events: implementerResult.events
        };
      }
      await this._blocked(taskId, this._timeoutReason("implementer", "phase", effectiveAgent));
      return { stop: true };
    }
    if (implementerResult.exitCode !== 0) {
      await this._blocked(taskId, this._crashReason("implementer", implementerResult));
      return { stop: true };
    }

    // T-0367: the implementer phase ran to completion. The only further classification this
    // phase alone can carry is a genuine 429 quota stop mid-stream (usageLimitDetector.js) --
    // distinct from `success` because its result event still carries a real cumulative total,
    // not a lower bound (see docs/usage-telemetry.md). Fire-and-forget: instrumentation only,
    // never a reason to add latency to the retry loop's own progress.
    void this._recordUsage(taskId, {
      attempt,
      phase: "implementer",
      invocationId: implementerResult.invocationId,
      events: implementerResult.events,
      outcome: eventsContainUsageLimitSignature(implementerResult.events) ? "quota_stop" : "success",
      complete: true,
      sourceLogPath: runLog.path
    });

    if (this.autoCaptureUncommitted) {
      await this._captureUncommittedImplementerWork(taskId, worktreeDir, runLog);
    }

    // T-0508: the reviewer tests the branch together with current develop. Nothing is pushed here.
    const developStep = await this._mergeDevelopBeforeReview({ taskId, worktreeDir, runLog });
    if (developStep.stop) return { stop: true };

    const changedPaths = await this.git.diffNames({ worktreeDir, baseBranch: this.baseBranch }).catch(() => []);

    if (changedPaths.length === 0) {
      const note =
        "no commits on branch — skipping validation; the implementer phase produced no committed changes relative to develop";
      await this._logCapture(taskId, runLog, note);
      await this._blocked(taskId, note);
      return { stop: true };
    }

    if (await this._stopForQuietHours(taskId, "reviewer", "reviewer", runLog)) {
      return { stop: true };
    }

    await this._updateAndBroadcast(taskId, { status: "validation" });
    const reviewerAgentDef = this.loadAgentDefFn("reviewer", { agentsDir: this.agentsDir });
    const reviewerRules = resolveRulesForPaths(changedPaths, this.loadRulesFn({ rulesDir: this.rulesDir }));
    const reviewerAllowedTools = this.resolveAllowedToolsFn("reviewer", { agentsDir: this.agentsDir });
    // T-0508: the base is origin/develop (the local develop can be older), and the reviewer is told
    // which develop commit is in the branch it tests; remembered for the note after the PASS.
    const review = await this._noteReviewedState(taskId, worktreeDir, developStep);
    const reviewerPrompt = this.buildReviewerPromptFn({
      task,
      agentDef: reviewerAgentDef,
      rules: reviewerRules,
      changedPaths,
      baseBranch: review.baseRef,
      ...(review.developMerge ? { developMerge: review.developMerge } : {}),
      // T-0409: which agent's actions the reviewer is auditing, and in which task-store mode --
      // structuralUnsatisfiability.js's classifier needs both to tell a genuinely unsatisfiable
      // acceptance item from an ordinary unmet one.
      implementerAgent: effectiveAgent,
      taskStoreKind: this.taskStoreKind,
      ...(view.frozenSection === undefined ? {} : { frozenAcceptance: view.frozenSection })
    });

    const reviewerResult = await this._runPhase({
      taskId,
      task,
      phase: "reviewer",
      agent: "reviewer",
      prompt: reviewerPrompt,
      allowedTools: reviewerAllowedTools,
      worktreeDir,
      model: reviewerAgentDef.model,
      runLog,
      attempt
    });
    if (reviewerResult.cancelled) {
      return { stop: true };
    }
    if (reviewerResult.timedOut) {
      if (reviewerResult.timeoutKind === "inactivity") {
        return {
          stop: false,
          verdict: this._inactivityVerdict("reviewer", "reviewer"),
          events: [...implementerResult.events, ...reviewerResult.events]
        };
      }
      await this._blocked(taskId, this._timeoutReason("reviewer", "phase", "reviewer"));
      return { stop: true };
    }
    if (reviewerResult.exitCode !== 0) {
      await this._blocked(taskId, this._crashReason("reviewer", reviewerResult));
      return { stop: true };
    }

    const selfReportedVerdict = this.extractVerdictFn(reviewerResult.events);
    if (!selfReportedVerdict) {
      await this._blocked(taskId, "reviewer did not produce a machine-readable verdict");
      return { stop: true };
    }

    const verdict = this.crossCheckVerdictFn({
      verdict: selfReportedVerdict,
      events: reviewerResult.events,
      changedPaths,
      task,
      baseBranch: review.baseRef
    });
    if (verdict.downgraded) {
      await this._logCrossCheck(taskId, runLog, verdict.notes);
    }

    // T-0367: reviewer_fail covers every non-PASS verdict (FAIL and NEEDS_HUMAN_DECISION alike)
    // -- both are a completed, real reviewer verdict, not a truncation, so complete stays true.
    // A quota-stop signature takes priority over the verdict itself: a self-reported PASS/FAIL
    // alongside a 429 in the same event stream is still a quota stop, not a graded verdict.
    // Fire-and-forget, same reasoning as the implementer's own record above.
    void this._recordUsage(taskId, {
      attempt,
      phase: "reviewer",
      invocationId: reviewerResult.invocationId,
      events: reviewerResult.events,
      outcome: eventsContainUsageLimitSignature(reviewerResult.events)
        ? "quota_stop"
        : verdict.verdict === "PASS"
          ? "success"
          : "reviewer_fail",
      complete: true,
      sourceLogPath: runLog.path
    });

    return { stop: false, verdict: { ...verdict, phase: verdict.phase ?? "reviewer" }, events: [...implementerResult.events, ...reviewerResult.events] };
  }

  /**
   * Runs the planner phase for an unassigned card. Returns true if planning succeeded, false if
   * cancelled/failed (already blocked).
   *
   * In db mode, wraps the run with the "ephemeral file view" (docs/design/cards-to-database.md,
   * "The planner problem"): materializes the DB's cards to `<worktreeDir>/tasks/*.md` before the
   * planner runs, so its unmodified Read/Edit/Write workflow has real files to act on, then
   * reconciles whatever it wrote back into the DB (enforcing the same status-unchanged/
   * no-delete guardrails `plannerDiffGuard.js` enforces via git diff in fs mode, just applied to
   * two in-memory snapshots instead) and deletes the scratch directory before returning -- the
   * implementer phase that follows must never see it. In fs mode this whole block is a no-op:
   * the planner edits the real tasks/*.md file in the card's worktree. The planner has no git, so
   * it does not commit; the file is left as the planner saved it.
   */
  async _planUnassignedCard(taskId, task, worktreeDir, runLog) {
    this.hub.broadcast({
      type: "run-status",
      id: taskId,
      phase: "planning",
      message: "Card is unassigned — invoking planner to expand spec before implementation"
    });

    const fileView =
      this.taskStoreKind === "db" ? await materializePlannerFileView({ store: this.store, worktreeDir }) : null;

    const plannerDef = this.loadAgentDefFn("planner", { agentsDir: this.agentsDir });
    const rules = this.loadRulesFn({ rulesDir: this.rulesDir });
    const plannerAllowedTools = this.resolveAllowedToolsFn("planner", { agentsDir: this.agentsDir });
    const plannerPrompt = this.buildPlannerPromptFn({
      task,
      agentDef: plannerDef,
      rules,
      comments: task.comments ?? []
    });

    const plannerResult = await this._runPhase({
      taskId,
      task,
      phase: "planning",
      prompt: plannerPrompt,
      allowedTools: plannerAllowedTools,
      worktreeDir,
      model: plannerDef.model,
      runLog
    });

    if (plannerResult.cancelled) {
      if (fileView) await cleanupPlannerFileView({ worktreeDir, hiddenPaths: fileView.hiddenPaths });
      return false;
    }
    if (plannerResult.timedOut) {
      if (fileView) await cleanupPlannerFileView({ worktreeDir, hiddenPaths: fileView.hiddenPaths });
      await this._blocked(taskId, this._timeoutReason("planner", plannerResult.timeoutKind));
      return false;
    }
    if (plannerResult.exitCode !== 0) {
      if (fileView) await cleanupPlannerFileView({ worktreeDir, hiddenPaths: fileView.hiddenPaths });
      await this._blocked(taskId, this._crashReason("planner", plannerResult));
      return false;
    }

    // T-0367: the planner's own success/failure, keyed at attempt 0 -- it runs once, before the
    // implementer/reviewer attempt loop even starts, so it never carries a loop attempt number.
    // Fire-and-forget, same reasoning as the implementer/reviewer records above.
    void this._recordUsage(taskId, {
      attempt: 0,
      phase: "planning",
      invocationId: plannerResult.invocationId,
      events: plannerResult.events,
      outcome: eventsContainUsageLimitSignature(plannerResult.events) ? "quota_stop" : "success",
      complete: true,
      sourceLogPath: runLog.path
    });

    if (fileView) {
      const plan = await diffPlannerFileView({ tasksDir: fileView.tasksDir, before: fileView.before });
      await cleanupPlannerFileView({ worktreeDir, hiddenPaths: fileView.hiddenPaths });
      if (!plan.ok) {
        const summary = plan.violations.map((v) => `${v.file}: ${v.message}`).join("; ");
        await this._blocked(taskId, `planner guardrail violation: ${summary}`);
        return false;
      }
      const { createdIds, updatedIds } = await applyPlannerFileViewDiff({ store: this.store, plan });
      for (const id of createdIds) {
        const created = await this.store.get(id);
        this.hub.broadcast({ type: "added", id, task: created });
      }
      for (const id of updatedIds) {
        const updated = await this.store.get(id);
        this.hub.broadcast({ type: "changed", id, task: updated });
      }
    }
    return true;
  }

  /**
   * Safety net for the implementer's own workflow ("implement to green, self-verify, commit your
   * work locally, then stop"): an agent that gets absorbed in self-verification -- or hits a
   * denied/unavailable tool mid-check -- can reach `end_turn` without ever running that final
   * commit. The work is real and tested, but it sits as unstaged/untracked changes that the
   * reviewer's git-history-based checks (`git diff base...HEAD`, `git log`) can't see, so it
   * FAILs on "implementation not committed" even though the implementation is done (observed live
   * on T-0129, T-0131, T-0132 -- config.py/engine.py/types.py, invariants.py, and run_round3.py
   * respectively, all uncommitted after the implementer phase ended cleanly).
   *
   * Runs after the implementer phase and before the reviewer is ever spawned, so the reviewer's
   * diff reflects the complete work. Attributed to the board, not the agent, since the agent
   * never authored a commit for it. `commitAll` no-ops (returns false) on an already-clean
   * worktree, so this never creates an empty commit.
   */
  async _captureUncommittedImplementerWork(taskId, worktreeDir, runLog) {
    const message = [
      `chore(${taskId}): capture uncommitted implementer changes`,
      "",
      "Auto-captured by the Agent Runner orchestrator: the implementer phase ended with " +
        "changes still uncommitted in the worktree. The content originates from that phase, " +
        "not from this commit's author.",
      "",
      "Co-authored-by: Claude <noreply@anthropic.com>"
    ].join("\n");
    const captured = await this.git.commitAll({
      worktreeDir,
      message,
      author: gitOps.BOARD_COMMIT_AUTHOR
    });
    if (captured) {
      await this._logCapture(
        taskId,
        runLog,
        "Captured uncommitted implementer changes before review -- the worktree was not clean after the implementer phase finished."
      );
    }
    return captured;
  }

  async _logCapture(taskId, runLog, message) {
    const event = { type: "capture", message };
    await runLog.append(event);
    this.hub.broadcast({ type: "run-event", id: taskId, phase: "capture", event });
  }

  /**
   * Logs a filesystem-liveness reprieve (T-0308): the inactivity deadline was just re-armed
   * because `observed.path` grew since the last check, even though stdout may have been silent
   * the whole time. Names the path and its age so an incident is readable from the journal alone
   * -- exactly the T-0274 gap this card exists to close.
   */
  async _logLivenessReprieve(taskId, runLog, phase, observed) {
    const ageMs = Math.max(0, this.now().getTime() - observed.mtimeMs);
    const message =
      `${phase} inactivity deadline re-armed: ${observed.path} grew ${Math.round(ageMs / 1000)}s ago -- ` +
      `filesystem progress, not stdout, is what kept this run alive (T-0308).`;
    const event = { type: "liveness-reprieve", phase, message };
    await runLog.append(event);
    this.hub.broadcast({ type: "run-event", id: taskId, phase, event });
  }

  /**
   * Logs what the filesystem-liveness probe last observed at the moment an inactivity kill
   * fires, so a human reading the run log afterward never has to guess whether this was a
   * genuine stdin-hang (no evidence anywhere) or a run that simply stopped producing filesystem
   * progress one budget ago (see `_logLivenessReprieve`'s docstring for the re-arm side).
   */
  async _logLivenessAtKill(taskId, runLog, phase, lastObserved) {
    const message = lastObserved
      ? `${phase} inactivity kill: last filesystem progress was ${lastObserved.path}, ` +
        `${Math.round(Math.max(0, this.now().getTime() - lastObserved.mtimeMs) / 1000)}s before the kill -- ` +
        `older than the inactivity budget, treated as wedged.`
      : `${phase} inactivity kill: no filesystem progress was ever observed on the watched set ` +
        `(worktree/run log missing or never written) -- stdout was the only possible evidence and it went silent.`;
    const event = { type: "liveness-kill", phase, message };
    await runLog.append(event);
    this.hub.broadcast({ type: "run-event", id: taskId, phase, event });
  }

  /**
   * Logs a harness-side verdict downgrade (crossCheckVerdictFn caught a self-reported PASS that
   * the reviewer's own required commands don't back up). The downgraded verdict's `notes` --
   * which already explain the mismatch -- flow into the card body through the normal FAIL path
   * (`_handleFailValidation`/`_blocked`) right after this call, so this is purely for run-log/
   * console visibility, not the only place the reason is surfaced.
   */
  async _logCrossCheck(taskId, runLog, message) {
    const event = { type: "crosscheck", message };
    await runLog.append(event);
    this.hub.broadcast({ type: "run-event", id: taskId, phase: "crosscheck", event });
  }

  /**
   * Surfaces impossibleAcceptancePreflight.js's warnings (T-0300) in both places a human would
   * look: the run log (for whoever is watching the run live) and a card comment (for whoever
   * reads it later, the same "assembled-board" author convention formatBlockerReportComment and
   * parkedForApprovalComment already use). Never calls _blocked -- a false positive here must
   * never stop a legitimate card from running.
   */
  async _logImpossibleAcceptanceWarning(taskId, runLog, warnings) {
    const message =
      `Unsatisfiable-AC preflight (T-0300) flagged ${warnings.length} acceptance ` +
      `criterion/criteria as likely agent-impossible -- this is a warning, not a block; ` +
      `the implementer still runs:\n` +
      warnings.map((w) => `- ${w}`).join("\n");
    const event = { type: "impossible-acceptance-warning", message };
    await runLog.append(event);
    this.hub.broadcast({ type: "run-event", id: taskId, phase: "preflight-warning", event });
    await this._appendComment(taskId, "assembled-board", message);
  }

  /**
   * Surfaces edgeCasesPreflight.js's warnings (T-0365) the same way the impossible-acceptance
   * preflight does: run log for a live watcher, card comment for whoever reads it later. Never
   * calls _blocked -- a card missing an Edge cases block is still runnable, this just flags the
   * gap that historically turned into several reviewer rounds instead of one.
   */
  async _logEdgeCasesWarning(taskId, runLog, warnings) {
    const message =
      `Edge-cases preflight (T-0365) flagged this card's Acceptance section -- this is a ` +
      `warning, not a block; the implementer still runs:\n` +
      warnings.map((w) => `- ${w}`).join("\n");
    const event = { type: "edge-cases-warning", message };
    await runLog.append(event);
    this.hub.broadcast({ type: "run-event", id: taskId, phase: "preflight-warning", event });
    await this._appendComment(taskId, "assembled-board", message);
  }

  /**
   * Single chokepoint for T-0367's idempotent usage ledger (usageLedger.js): every call
   * recomputes and overwrites the one sidecar for this (card, attempt, phase, retry) key, so
   * an incremental mid-run call and a later terminal call for the same key never double-count --
   * they simply overwrite with a fuller/more accurate picture. `retry` defaults to 0: this
   * orchestrator has no sub-retry loop within a single phase execution today (see
   * docs/usage-telemetry.md's "out of scope" section), only the outer attempt loop.
   *
   * Best-effort by design, same posture as `_preserveBranch`/the heartbeat: a usage-ledger
   * write failure (disk full, permissions) is instrumentation, not a run outcome, and must
   * never fail or alter the run it's recording.
   */
  async _recordUsage(taskId, { attempt, phase, retry = 0, invocationId = null, events, outcome, complete, sourceLogPath = null }) {
    try {
      await this.recordAttemptUsageFn({
        runsDir: this.runsDir,
        cardId: taskId,
        executionId: this._executionIds.get(taskId) ?? null,
        invocationId,
        attempt,
        phase,
        retry,
        events,
        outcome,
        complete,
        sourceLogPath,
        now: this.now
      });
    } catch (err) {
      console.warn(`Board: failed to record usage ledger entry for ${taskId} (attempt ${attempt}, phase ${phase}, outcome ${outcome}): ${err.message}`);
    }
  }

  _crashReason(phase, result) {
    if (result.spawnError) {
      return `${phase} failed to start: ${result.spawnError.message}`;
    }
    const signalSuffix = result.signal ? ` (signal ${result.signal})` : "";
    return `${phase} process exited with code ${result.exitCode ?? "null"}${signalSuffix}`;
  }

  async _runPhase({ taskId, task, phase, agent, prompt, allowedTools, worktreeDir, model, runLog, attempt = 0 }) {
    // T-0367 fix round (Codex review 2, 2026-09-12, finding 2): minted fresh for every NEWLY
    // SPAWNED phase process, distinct from the card's own executionId. After a board crash, a
    // restarted card reuses its persisted executionId (see ensureExecutionIdFn) -- that's what
    // "recovery" means, the interrupted work is still logically the same launch -- but the
    // restarted phase is a brand-new child process, and without a distinct id here it would
    // silently overwrite the interrupted phase's own (executionId, attempt, phase, retry) ledger
    // entry instead of leaving it in place alongside its own. Every `_recordUsage` call this
    // phase's own run produces (the incremental one below, and the terminal one the caller makes
    // once it knows the fuller classification) carries this SAME id, since they all describe one
    // process's consumption.
    const invocationId = this.generateInvocationIdFn();
    // T-0396: boardRunId lands on the child as BOARD_RUN_ID (see ClaudeCliRunner.buildInvocation)
    // for every phase -- implementer, reviewer, planner, merge-conflict alike, since they all
    // flow through this one call site. A reviewer/planner phase simply never calls the
    // asset-generation helpers that read it, so this never produces a stray attempt commit
    // outside an implementer's own generation work.
    const run = await this.runner.start({ task, prompt, allowedTools, worktreeDir, model, boardRunId: runLog.runId });
    const entry = { phase, run, worktreeDir, cancelled: false };
    this.activeRuns.set(taskId, entry);
    // run.child is null when start() itself failed to spawn (e.g. a synchronous E2BIG -- see
    // ClaudeCliRunner.start()); run.spawnError carries the reason in that case, and the exitPromise
    // check below resolves from it immediately without ever touching `child`.
    const pid = run.child ? run.child.pid : null;
    // Persisted so the orphan reaper can tell a genuinely-dead run from one whose detached
    // `claude` child (see claudeCliRunner.js) survived a board restart with the same pid --
    // overwritten on every phase since the implementer and reviewer are separate child
    // processes within one runCard() span.
    this._lastRunMarker.set(taskId, { pid, runLogPath: runLog.path });
    await this.writeRunStateFn({ runsDir: this.runsDir, taskId, pid, runLogPath: runLog.path, now: this.now });

    const events = [];
    let appendChain = Promise.resolve();
    const parser = new NdjsonEventParser({
      onEvent: (event) => {
        // T-0367 fix round (Codex review 2026-09-12, P1): a `rate_limit_event` carries no
        // wall-clock field of its own, so `usageTelemetry.js`'s freshness check needs one
        // stamped on arrival -- this is the instant the board actually saw the event, which
        // `readWindowUsage` then trusts over the containing log file's mtime (a later, unrelated
        // write to the same log otherwise makes an old reading look fresh; see
        // docs/usage-telemetry.md).
        if (event.type === "rate_limit_event" && typeof event.receivedAtMs !== "number") {
          event.receivedAtMs = this.now().getTime();
        }
        events.push(event);
        appendChain = appendChain.then(() => runLog.append(event));
        this.hub.broadcast({ type: "run-event", id: taskId, phase, event });
        // T-0367 incremental usage recording: fired on every assistant turn (where token usage
        // actually grows), never awaited -- a slow/failing ledger write must not add latency to
        // the phase's own event loop. `complete: false` marks this a lower bound, overwritten by
        // the terminal record below once the phase actually ends; if the process is killed by
        // something this orchestrator never sees (a board crash, an OOM-kill), this is the most
        // recent recorded figure and is what keeps that case from silently recording as zero.
        if (event.type === "assistant") {
          void this._recordUsage(taskId, { attempt, phase, invocationId, events, outcome: "in_progress", complete: false, sourceLogPath: runLog.path });
        }
      }
    });

    const child = run.child;

    // Inactivity watchdog (T-0117 stdin-hang hardening): re-armed on every raw stdout chunk, so a
    // run that goes completely silent for inactivityTimeoutMs is treated as wedged and killed
    // minutes in, rather than waiting out the full DEFAULT_PHASE_TIMEOUT_MS ceiling -- see that
    // constant's docstring for the confirmed root cause (the CLI's own Bash-tool child processes
    // always get a stdin pipe the board can't close). A no-arg armInactivityTimer() call always
    // clears any previous timer first, so only the most recent chunk's deadline is ever live.
    let inactivityTimer;
    let resolveInactivity;
    const inactivityPromise = new Promise((resolve) => {
      resolveInactivity = resolve;
    });
    const armInactivityTimer = () => {
      if (inactivityTimer) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        resolveInactivity({ exitCode: null, signal: null, spawnError: null, timedOut: true, timeoutKind: "inactivity" });
      }, this._inactivityTimeoutMsFor(agent));
      if (typeof inactivityTimer.unref === "function") inactivityTimer.unref();
    };
    armInactivityTimer();

    const onStdoutData = (chunk) => {
      armInactivityTimer();
      parser.push(chunk);
    };
    let unsubscribeStdout = null;
    if (typeof run.onStdout === "function") {
      // The runner has held stdout since the spawn tick (T-0486); this replays it.
      unsubscribeStdout = run.onStdout(onStdoutData);
    } else if (child && child.stdout && typeof child.stdout.on === "function") {
      child.stdout.on("data", onStdoutData);
    }
    const detachStdout = () => {
      if (unsubscribeStdout) {
        unsubscribeStdout();
      } else if (child && child.stdout && typeof child.stdout.off === "function") {
        child.stdout.off("data", onStdoutData);
      }
    };

    // Filesystem-progress companion to the stdout-only watchdog above (T-0308): a subagent-owned
    // tool call doesn't forward the CLI's `tool_progress` heartbeat up the parent stream, so a
    // long subagent job (e.g. LoRA training, checkpointing every ~95s) can leave stdout silent
    // for its entire span while still visibly alive on disk -- this is what killed T-0274's
    // attempt 2. Polls the explicit, bounded watched set (filesystemLiveness.js: the worktree
    // root, each artifact output subdir one level deep, and this phase's own run log -- never a
    // recursive walk of the whole checkout) on a fixed cadence and, on observed mtime growth,
    // re-arms the SAME deadline armInactivityTimer() already manages. This only ever extends the
    // deadline, never kills on its own -- a run that stops producing filesystem progress is still
    // caught by the unmodified deadline timer above, one full inactivityTimeoutMs after the last
    // real progress (stdout or mtime), so the hang defence for a genuine stdin-hang (no stdout,
    // no filesystem writes) is unweakened.
    //
    // Deliberately fire-and-forget, never awaited in this function's own control flow: the probe
    // is real (async) filesystem I/O, and gating the exit/timeout race on it here would delay
    // every single phase of every run by at least one I/O round-trip for no benefit. `lastLiveness`
    // starts `null` (no evidence yet, same sentinel `probeLivenessMtimeFn` itself returns for "no
    // evidence"). A tick that observes nothing (the watched output dir doesn't exist yet, e.g.)
    // leaves `lastLiveness` exactly as it was -- it must NOT be latched to null, or every later
    // tick's `!lastLiveness` check would treat that as "no baseline yet" forever and filesystem
    // liveness would be permanently disabled for the rest of the phase the first time a probe
    // came up empty (T-0308 review: the "output dir does not exist yet when the phase starts"
    // edge case). The first REAL (non-null) observation only establishes a baseline (nothing to
    // compare growth against yet, so no re-arm) -- otherwise the worktree's pre-existing mtime
    // from setup would look like "growth" the instant the phase starts.
    let lastLiveness = null;
    const livenessProbeTimer = setInterval(() => {
      Promise.resolve(this.probeLivenessMtimeFn({ worktreeDir, runLogPath: runLog.path }))
        .then(async (observed) => {
          if (!observed) return;
          if (!lastLiveness) {
            lastLiveness = observed;
            return;
          }
          if (observed.mtimeMs <= lastLiveness.mtimeMs) return;
          armInactivityTimer();
          await this._logLivenessReprieve(taskId, runLog, phase, observed);
          // T-0308 review round 2: runLogPath is itself part of the watched set, and the
          // reprieve log line just written above bumps its mtime to ~now. Baselining on the
          // pre-write `observed` here would make that self-inflicted bump look like fresh
          // external growth on the very next tick -- re-arm, append, repeat -- a loop with zero
          // real filesystem progress that never lets the inactivity deadline expire again.
          // Re-probe AFTER the write and baseline off THAT instead, so the watchdog's own log
          // entry is folded into the baseline rather than mistaken for new evidence.
          const after = await Promise.resolve(
            this.probeLivenessMtimeFn({ worktreeDir, runLogPath: runLog.path })
          ).catch(() => null);
          lastLiveness = after ?? observed;
        })
        .catch(() => {});
    }, this.livenessProbeIntervalMs);
    if (typeof livenessProbeTimer.unref === "function") livenessProbeTimer.unref();

    // Root-cause fix for T-0185: a hung grandchild (e.g. a headless Godot test that never calls
    // `get_tree().quit()`) previously kept this `await` pending forever, since the parent
    // `claude` child stays alive right along with it -- see DEFAULT_PHASE_TIMEOUT_MS's docstring.
    let timeoutTimer;
    const exitPromise = new Promise((resolve) => {
      // A spawn failure (e.g. ENOENT) can fire before we get here -- the writeRunStateFn
      // await above is a real window for it -- in which case ClaudeCliRunner.start() has
      // already captured it onto `run.spawnError` (its own synchronous 'error' listener
      // never misses it). Check that first so a fast failure doesn't wait for an 'error'
      // event that already came and went.
      if (run.spawnError) {
        resolve({ exitCode: null, signal: null, spawnError: run.spawnError, timedOut: false });
        return;
      }
      // Same for the exit: the runner records it in the tick of the spawn (T-0486).
      if (run.exitInfo) {
        resolve({ exitCode: run.exitInfo.code, signal: run.exitInfo.signal, spawnError: null, timedOut: false });
        return;
      }
      child.once("exit", (code, sig) => resolve({ exitCode: code, signal: sig, spawnError: null, timedOut: false }));
      child.once("error", (err) => resolve({ exitCode: null, signal: null, spawnError: err, timedOut: false }));
    });
    const timeoutPromise = new Promise((resolve) => {
      timeoutTimer = setTimeout(
        () => resolve({ exitCode: null, signal: null, spawnError: null, timedOut: true, timeoutKind: "phase" }),
        this._phaseTimeoutMsFor(agent)
      );
      if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
    });

    const result = await Promise.race([exitPromise, timeoutPromise, inactivityPromise]);
    clearTimeout(timeoutTimer);
    clearTimeout(inactivityTimer);
    clearInterval(livenessProbeTimer);

    if (result.timedOut) {
      // Stop streaming further output into an event log for a phase that's already being
      // treated as over -- the kill below may take a moment (TERM-then-KILL escalation, see
      // ClaudeCliRunner.kill) and the child can keep writing to stdout in the meantime.
      detachStdout();
      if (result.timeoutKind === "inactivity") {
        await this._logLivenessAtKill(taskId, runLog, phase, lastLiveness);
      }
      this.runner.kill(run);
    }

    // T-0486: a child started through `systemd-run` that exited non-zero may be a failed scope
    // start rather than an agent crash. Decide only after stdout and stderr have ended, so a fast
    // exit hides neither the last events nor the error line; the wait is bounded so a surviving
    // grandchild that keeps a stream open cannot hold the run up.
    const maybeScopeFailure =
      run.scoped &&
      !result.timedOut &&
      !result.spawnError &&
      result.exitCode !== null &&
      result.exitCode !== 0 &&
      !entry.cancelled;
    if (!result.timedOut && run.closed) {
      let waitTimer;
      await Promise.race([
        run.closed,
        new Promise((resolve) => {
          waitTimer = setTimeout(resolve, this.streamEndWaitMs);
          if (typeof waitTimer.unref === "function") waitTimer.unref();
        })
      ]);
      clearTimeout(waitTimer);
    }

    // The phase is over: nothing a surviving grandchild writes later may reach it (no event, no log
    // line) or re-arm the inactivity timer.
    detachStdout();
    clearTimeout(inactivityTimer);
    parser.end();
    await appendChain;

    if (maybeScopeFailure && events.length === 0 && typeof run.stderrTail === "function") {
      const line = run
        .stderrTail()
        .split("\n")
        .find((l) => l.includes(SCOPE_START_FAILURE_MARKER));
      if (line) result.spawnError = new Error(line.trim());
    }

    this.activeRuns.delete(taskId);

    // T-0367: the three outcomes decidable here, without any verdict/classification the caller
    // alone has (PASS/FAIL, quota-stop). A clean exit (exitCode 0) is deliberately NOT recorded
    // here -- the caller (implementer/reviewer/planner/merge-conflict-specific code) records that
    // case once it knows the fuller classification (success vs quota_stop vs reviewer_fail), so
    // this phase's key ends up with exactly one terminal entry, not two disagreeing ones.
    //
    // Fire-and-forget, like the incremental record above: this is instrumentation, and must
    // never add real disk-I/O latency to the phase-completion path a phase timeout/cancellation
    // is already on (the run's own retry loop must not wait on a usage-ledger write to proceed).
    if (entry.cancelled) {
      void this._recordUsage(taskId, { attempt, phase, invocationId, events, outcome: "cancelled", complete: false, sourceLogPath: runLog.path });
    } else if (result.timedOut) {
      void this._recordUsage(taskId, { attempt, phase, invocationId, events, outcome: "phase_timeout", complete: false, sourceLogPath: runLog.path });
    } else if (result.exitCode !== 0) {
      void this._recordUsage(taskId, { attempt, phase, invocationId, events, outcome: "crashed", complete: false, sourceLogPath: runLog.path });
    }

    return { ...result, events, cancelled: entry.cancelled, invocationId };
  }

  /** Public phase budget lookup -- the auto-launch poller sums these to decide whether a card fits before quiet hours. */
  phaseTimeoutMsFor(agent) {
    return this._phaseTimeoutMsFor(agent);
  }

  /**
   * T-0485: null when `agent`'s next phase may start now, else the `checkPhaseFits` result
   * explaining why not. A manually launched run is always exempt.
   */
  _quietBlock(taskId, agent) {
    if (this._runTriggers.get(taskId) === "manual") return null;
    const fit = checkPhaseFits(this.now().getTime(), this._phaseTimeoutMsFor(agent), this.quietHours);
    return fit.fits ? null : fit;
  }

  _quietReason(phase, agent, fit) {
    const mins = Math.round(this._phaseTimeoutMsFor(agent) / 60_000);
    const why = fit.quiet
      ? `it is inside quiet hours (until ${formatBudapest(fit.resumeMs)})`
      : `its ${mins}-minute budget would end at or after the quiet start at ${formatBudapest(fit.nextStartMs)}`;
    return `quiet hours: the ${phase} phase was not started because ${why}; automatic runs resume after ${formatBudapest(fit.resumeMs)}`;
  }

  /**
   * T-0485: if the next phase of an automatic run cannot finish before quiet hours, stop the run
   * between phases -- committed work is kept (runCard's finally pushes it), the card goes back to
   * `ready` with a note naming the reason and resume time. Deliberately NOT a FAIL: no round, no
   * escalation, no verdict. Returns true when the caller must stop.
   */
  async _stopForQuietHours(taskId, phase, agent, runLog) {
    const fit = this._quietBlock(taskId, agent);
    if (!fit) return false;
    const reason = this._quietReason(phase, agent, fit);
    const current = await this.store.get(taskId);
    await this._updateAndBroadcast(taskId, {
      status: TRANSITIONS["in-progress"].quiet_stop,
      body: appendNote(current?.body ?? "", "Quiet Hours", reason)
    });
    await this._logFinalize(taskId, runLog, reason);
    return true;
  }

  /** Phase budget for the agent this phase runs as -- see resolvePhaseTimeoutMs for precedence. */
  _phaseTimeoutMsFor(agent) {
    return resolvePhaseTimeoutMs(agent, {
      override: this.phaseTimeoutOverrideMs,
      byAgent: this.phaseTimeoutsByAgent
    });
  }

  /** Inactivity budget for the agent this phase runs as -- see resolveInactivityTimeoutMs for precedence. */
  _inactivityTimeoutMsFor(agent) {
    return resolveInactivityTimeoutMs(agent, {
      override: this.inactivityTimeoutMs,
      byAgent: this.inactivityTimeoutsByAgent
    });
  }

  /** Human-readable reason for a phase terminated by the phase timeout or the inactivity watchdog. */
  _timeoutReason(phase, kind = "phase", agent = null) {
    if (kind === "inactivity") {
      const minutes = Math.round(this._inactivityTimeoutMsFor(agent) / 60_000);
      const forAgent = agent ? ` for the ${agent} agent` : "";
      return `${phase} run went silent for ${minutes} minute${minutes === 1 ? "" : "s"}${forAgent} with no new output and was terminated -- likely a stdin-hang or other hung child process (e.g. a bare grep/read/cat with no input redirect). If this agent's legitimate work needs longer quiet stretches, raise its entry in INACTIVITY_TIMEOUT_MS_BY_AGENT.`;
    }
    // Deliberately does NOT claim a hang. The phase watchdog fires on elapsed wall-clock
    // alone and cannot tell a slow-but-progressing run from a stuck one -- T-0228 was
    // killed twice as a "likely hung subprocess" while 26/26 of its GPU generations were
    // succeeding, and that wording is what sent the diagnosis down the wrong path. The
    // inactivity watchdog above and §23-a's no-progress abort are the hang defences; this
    // one is a budget ceiling, so it reports the budget and leaves the cause open.
    const minutes = Math.round(this._phaseTimeoutMsFor(agent) / 60_000);
    const forAgent = agent ? ` for the ${agent} agent` : "";
    return `${phase} run exceeded its ${minutes}-minute phase budget${forAgent} and was terminated. This is a budget ceiling, not a diagnosis -- the run may simply need longer than the budget allows. Check the run log for steady output before assuming it was stuck; if the work legitimately needs more time, raise this agent's entry in PHASE_TIMEOUT_MS_BY_AGENT.`;
  }

  /**
   * Synthetic FAIL verdict for an inactivity-timed-out implementer/reviewer phase -- feeds the
   * normal auto-retry loop instead of hard-blocking, since a stdin-hang is a one-off tool-call
   * incident, not evidence the whole attempt is unrecoverable. `synthetic: true` opts this out of
   * §23-a's no-progress signature comparison (see _runCardInWorktree): its reason text is the
   * same generic string every time by construction (same phase + same configured timeout), so
   * treating repeats as "no progress" would defeat the whole point of retrying it -- a stdin-hang
   * is exactly the kind of flaky, non-reproducible failure that's likely to clear on a plain
   * retry, unlike a deterministic reviewer FAIL repeating the same finding.
   */
  _inactivityVerdict(phase, agent = null) {
    return { verdict: "FAIL", notes: this._timeoutReason(phase, "inactivity", agent), phase, synthetic: true };
  }

  async cancelRun(taskId) {
    const entry = this.activeRuns.get(taskId);
    if (!entry) {
      throw new Error(`No active run for ${taskId}`);
    }
    entry.cancelled = true;
    if (entry.run) {
      const child = entry.run.child;

      const exited = new Promise((resolve) => {
        // A claude that a signal ended has exitCode null: the recorded exit (or signalCode) says the
        // 'exit' event already fired and will not come again.
        if ((child.exitCode !== null && child.exitCode !== undefined) || entry.run.exitInfo || child.signalCode) {
          resolve();
          return;
        }
        child.once("exit", () => resolve());
      });

      this.runner.kill(entry.run);
      await exited;
    } else {
      // T-0508: the merge before the review has no child process; wait until it has finished (or
      // aborted itself) so the worktree is not removed from under a running git command.
      await entry.settled;
    }

    try {
      await this.git.removeWorktree({ repoRoot: this.repoRoot, worktreeDir: entry.worktreeDir });
    } catch {
      // best-effort cleanup -- the card is already headed to blocked either way
    }

    const current = await this.store.get(taskId);
    await this._updateAndBroadcast(taskId, {
      status: "blocked",
      body: appendNote(current.body, "Cancelled", "Run cancelled by user; worktree removed, branch left intact for investigation.")
    });
  }

  /**
   * T-0449: freezes the card's Acceptance section for this run and records it as the run log's
   * first entry. Returns false (card blocked, no implementer starts) when that entry cannot be
   * written; true otherwise, including for a card with no Acceptance section (handled as before).
   */
  async _freezeAcceptance(taskId, card, runLog) {
    const frozen = freezeAcceptance(card?.body);
    if (!frozen) {
      // No section to freeze. A card without any items is handled as on develop; a card whose
      // items the shared parser finds but whose section cannot be frozen must never run unfrozen.
      if (parseAcceptanceCriteria(card?.body).length === 0) return true;
      await this._blocked(
        taskId,
        "no Acceptance section could be frozen although the card has acceptance items " +
          "(its only Acceptance heading is probably inside a code block); fix the card and start it again"
      );
      return false;
    }
    if (frozen.unclosedFence) {
      await this._blocked(
        taskId,
        "a code block inside the Acceptance section is never closed, so the items after it would silently " +
          "not be judged; close the code block and start the card again"
      );
      return false;
    }
    try {
      await runLog.append({
        type: "acceptance-frozen",
        runId: runLog.runId,
        section: frozen.section,
        hash: frozen.hash,
        at: this.now().toISOString()
      });
    } catch (err) {
      await this._blocked(taskId, `acceptance freeze could not be recorded in the run log: ${err.message}`);
      return false;
    }
    this._freezes.set(taskId, {
      runId: runLog.runId,
      section: frozen.section,
      hash: frozen.hash,
      lastSeen: frozen.section,
      editor: "unknown",
      differed: false
    });
    return true;
  }

  /**
   * T-0449: what this attempt's agents see. The card as it is now with the frozen section in
   * place of the live one (and a quoted notice after it when the live one differs), plus the
   * frozen section alone for the judged list. Never writes to the store. Every change of the live
   * section seen here, including a change back, gets its own run-log entry.
   */
  async _acceptanceView(taskId, task, runLog) {
    const freeze = this._freezes.get(taskId);
    if (!freeze) return { promptTask: task, frozenSection: undefined };
    const live = findAcceptanceSection(task.body)?.text ?? "";
    if (live !== freeze.lastSeen) {
      let edit = null;
      try {
        edit = await this.readAcceptanceEditFn(this.store, taskId, live);
      } catch {
        edit = null;
      }
      const editor = edit?.actor ?? "unknown";
      try {
        await runLog.append({
          type: "acceptance-edit",
          seenAt: this.now().toISOString(),
          editor,
          editorSource: editorSourceOf(editor),
          editedAt: edit?.at ?? null,
          text: live,
          hash: live === "" ? null : acceptanceHashOf(live)
        });
      } catch (err) {
        // An edit missing from the log is not acceptable, and retrying next attempt could miss it
        // (the card may have been changed back by then): stop the run here.
        await this._blocked(taskId, `acceptance edit could not be recorded in the run log: ${err.message}`);
        return { stop: true };
      }
      freeze.editor = editor;
      freeze.editorSource = editorSourceOf(editor);
      freeze.lastSeen = live;
    }
    freeze.differed = live !== freeze.section;
    const promptTask = freeze.differed
      ? { ...task, body: substituteAcceptance(task.body, freeze, { editor: freeze.editor, editorSource: freeze.editorSource }) }
      : task;
    return { promptTask, frozenSection: freeze.section };
  }

  /** T-0449: attaches the run id and acceptance hash this verdict was judged against. */
  _withJudgment(taskId, verdict) {
    const freeze = this._freezes.get(taskId);
    if (!freeze) return verdict;
    return { ...verdict, judgedAgainst: { runId: freeze.runId, hash: freeze.hash, differed: freeze.differed } };
  }

  /** The stored-text line naming what was judged -- recorded by the runner, not the reviewer. */
  _judgedSuffix(verdict) {
    const j = verdict?.judgedAgainst;
    if (!j) return "";
    return (
      `\n\n(Recorded by the runner, not stated by the reviewer: judged against run ${j.runId}, ` +
      `acceptance hash ${j.hash}.` +
      (j.differed ? " The live Acceptance section differed from the frozen one at this attempt." : "") +
      ")"
    );
  }

  async _blocked(taskId, reason) {
    const current = await this.store.get(taskId);
    await this._updateAndBroadcast(taskId, { status: "blocked", body: appendNote(current.body, "Blocked", reason) });
  }

  /** Delegates to the module-level `effectiveMaxAttempts` -- see its own docstring (T-0370). */
  _effectiveMaxAttempts(task) {
    return effectiveMaxAttempts(task);
  }

  /**
   * Records a NEEDS_HUMAN_DECISION verdict (T-0341): parks the card `blocked` -- the same status
   * every other human-actionable stop uses -- under its own note heading, "Needs Human Decision",
   * so a human scanning the card can tell this apart at a glance from "Validation: FAIL" (retries
   * exhausted or no-progress-aborted, see `_failNoteText`) and from "Blocked"/"Run Failed" (a
   * crash, see `_blocked`/`_crashReason`/`cardLaunch.js`). Never routes through
   * `_escalateIfGenuineBlocker`: that machinery drafts a blocker report and remediation card for a
   * genuine bug or environmental blocker, which this deliberately is not -- the reviewer already
   * named the open question in `verdict.notes`, and a human reading the card is the entire
   * resolution path, not another auto-retry attempt or an escalation card.
   */
  async _handleNeedsHumanDecision(taskId, verdict, attempt, maxAttempts = MAX_AUTO_RETRY_ATTEMPTS) {
    const current = await this.store.get(taskId);
    await this._updateAndBroadcast(taskId, {
      status: "blocked",
      body: appendNote(
        current.body,
        "Needs Human Decision",
        `${verdict.notes}\n\n(run ${attempt} of ${maxAttempts}) Reviewer verdict: NEEDS_HUMAN_DECISION -- this is a scope or design question for a human, not a fixable FAIL. Auto-retry loop halted immediately; no further attempt was made.${this._judgedSuffix(verdict)}`
      )
    });
    await this._recordRoundWithoutDeliverable(taskId);
  }

  /**
   * Records that this run's round -- the full re-launch that just settled `blocked`, not the
   * intra-run `attempts` loop -- ended without a promoted deliverable (T-0344, roundCap.js).
   * Called exactly once per settled run from the two places a run can end blocked with no
   * deliverable: `_handleFailValidation`'s stopping branch (exhausted retries or a no-progress
   * abort) and `_handleNeedsHumanDecision`. Deliberately NOT called from preflight refusals
   * (`_blocked` for a capability/host-state preflight, a push failure, etc.) -- those never even
   * started an attempt, so they are not a round in this sense; and NOT called from a retrying
   * FAIL, which leaves the card `in-progress` for the loop's own next attempt, not settled.
   *
   * Composes with the intra-run attempts loop and NEEDS_HUMAN_DECISION without double-counting:
   * each is a distinct, mutually exclusive way a single run can settle, so each fires this
   * exactly once per run, and the `round` counter -- unlike `attempts` -- persists across
   * separate re-launches until a PASS or a human re-scope resets it.
   */
  async _recordRoundWithoutDeliverable(taskId) {
    const current = await this.store.get(taskId);
    const round = roundsSinceDeliverable(current) + 1;
    await this._updateAndBroadcast(taskId, { round });
    if (round >= ROUND_CAP) {
      await this._appendComment(taskId, "assembled-board", roundCapParkedComment(taskId, round));
    }
  }

  /**
   * `(run N of MAX)` suffix on every FAIL note -- the attempt-count visibility the auto-retry loop
   * needs on the card. `noProgress` (§23-a) takes priority over the plain cap-reached suffix: it
   * names the repeated failure signature and states outright that the loop stopped itself early,
   * not because attempts ran out -- distinct wording from the exhausted-cap case on purpose, so a
   * human reading the card never has to guess which one happened.
   */
  _failNoteText(verdict, attempt, capped, { noProgress = false, signature, maxAttempts = MAX_AUTO_RETRY_ATTEMPTS } = {}) {
    const progress = `(run ${attempt} of ${maxAttempts})`;
    let suffix = "";
    if (noProgress) {
      suffix =
        ` Auto-retry loop aborted: no progress -- this attempt's failure signature (${signature}) matches ` +
        "the previous attempt's. Blocked for human review; retries were not exhausted.";
    } else if (capped) {
      suffix = " Auto-retry limit reached -- blocked for human review.";
    }
    return `${verdict.notes}\n\n${progress}${suffix}`;
  }

  /**
   * Records a FAIL verdict. `retrying` (true for every attempt but the last, and false for a
   * no-progress abort regardless of attempt count) keeps the card at `status: "in-progress"` --
   * the same status a live run shows -- since the auto-retry loop is about to re-invoke the
   * implementer itself; a stopping attempt instead moves the card to `blocked` for a human, with
   * a note explaining why the loop stopped (cap reached, or no progress -- see `_failNoteText`).
   */
  async _handleFailValidation(taskId, verdict, attempt, retrying, { noProgress = false, signature, maxAttempts = MAX_AUTO_RETRY_ATTEMPTS } = {}) {
    // T-0345: the reviewer's FAIL notes are archived (see verdictArchive.js), not appended to
    // the body -- appendNote's old unbounded-growth behavior is exactly what fed a monotonically
    // growing prompt back into every subsequent run and once crashed a run outright (spawn
    // E2BIG, T-0243).
    await this.appendVerdictEntryFn(this.tasksDir, taskId, {
      heading: "Validation: FAIL",
      timestamp: this.now().toISOString(),
      text: this._failNoteText(verdict, attempt, !retrying, { noProgress, signature, maxAttempts }) + this._judgedSuffix(verdict)
    });
    await this._updateAndBroadcast(taskId, { status: retrying ? "in-progress" : "blocked" });
    if (!retrying) {
      await this._recordRoundWithoutDeliverable(taskId);
    }
  }

  /**
   * Escalation step, fired once at the exhaustion boundary of the auto-retry loop (the 5th
   * consecutive FAIL that just set the card to `blocked` -- see docs/design/escalation-workflow.md).
   * Also fires early, before the cap is reached, when the retry loop detects no progress (§23-a):
   * two consecutive attempts hashed to the identical failure signature (`noProgress`/
   * `repeatedSignature`, threaded through from `_runCardInWorktree`) -- buildBlockerReport folds
   * that into the report's `abortReason` so the comment/remediation card name the repeated
   * signature and say explicitly the loop stopped for no progress, not exhaustion.
   *
   * First checks whether the run(s) failed because of an Anthropic token/usage/weekly/rate limit
   * -- a transient environmental stop, not a genuine blocker -- by scanning every attempt's raw
   * NDJSON events for a usage-limit signature (usageLimitDetector.js). If so, this is a no-op:
   * no report, no remediation card, the card is simply left `blocked` for a normal later re-run.
   *
   * Otherwise, deterministically builds a structured blocker report from the reviewer FAIL
   * verdicts the card actually accumulated across its exhausted attempts (blockerReport.js -- no
   * extra `claude` invocation; see that module's docstring for why), appends it to the card as a
   * comment, then hands off to remediation-card creation: de-dupes against an already-OPEN
   * remediation card for this same blocked card (escalationRemediation.js's
   * `findOpenRemediationCard` -- status, not mere existence, is the dedupe key; see T-0310). A
   * `done` or especially `retired` remediation card is never re-linked -- retiring it was the
   * explicit human call that it wasn't the way forward, and reviving it as a live gate would
   * invert that. When the only matches are closed, a fresh remediation card is created in `ready`
   * status owned by the non-executable `agent: "dispatch"` sentinel, carrying the *current*
   * blocker report and naming the most recent closed card it supersedes (reusing cardCreation.js's
   * `createCard`, the same direct-to-store path flow-stats self-improvement uses -- not a live
   * planner agent run, since that would require its own worktree/branch/PR and could never land a
   * `ready` card on the live board immediately). Either way the original card's `depends_on` is
   * wired to the winning remediation card, with any stale closed-card entry replaced rather than
   * left alongside it (idempotent).
   *
   * Best-effort end to end: any failure here (a missing store.list in a lightweight caller, a
   * create failure) is caught and logged, never rethrown -- the card is already correctly
   * `blocked` by the time this runs, and escalation is additive, not load-bearing for that.
   */
  async _escalateIfGenuineBlocker(taskId, attemptRecords, runLog, { noProgress = false, repeatedSignature = null } = {}) {
    const allEvents = attemptRecords.flatMap((r) => r.events ?? []);
    const usageLimitSignature = usageLimitSignatureForEvents(allEvents);
    if (usageLimitSignature) {
      await this._logEscalation(
        taskId,
        runLog,
        `Escalation skipped: usage/rate-limit signature detected in the run output (${usageLimitSignature}) -- treated as a transient stop, card left blocked for a normal later re-run.`
      );
      return;
    }

    const task = await this.store.get(taskId);
    const report = buildBlockerReport({ task, attemptRecords, attemptCount: attemptRecords.length, noProgress, repeatedSignature });
    await this._recordBlockerReport(taskId, task, report, runLog, attemptRecords.length);
  }

  /**
   * Fires when checkHostStatePreflight (T-0323) finds a known, unresolved host-side blocker
   * before the implementer is ever even spawned -- the preflight half of the host-action
   * escalation category (docs/design/host-action-escalation.md). Blocks the card immediately, the
   * same as checkCapabilityPreflight, then routes through the identical structured-report/
   * remediation-card machinery `_escalateIfGenuineBlocker` uses at retry exhaustion, via
   * `_recordBlockerReport` -- the whole point is never spending a single auto-retry attempt on a
   * wall someone already diagnosed.
   */
  async _blockOnHostAction(taskId, task, preflight, runLog) {
    await this._blocked(taskId, preflight.message);
    const report = {
      attempted: `${taskId} (${task.title}) failed host-state preflight before any implementer attempt was spent.`,
      failureSignature: `Preflight: ${preflight.message}`,
      lacks: { category: "host-action", detail: preflight.hostAction.reason, hostAction: preflight.hostAction },
      noProgress: false,
      repeatedSignature: null,
      abortReason: "Preflight detected a known, unresolved host-state blocker (knownHostIssues.js) -- no implementer attempt was spent.",
      preflight: true
    };
    await this._recordBlockerReport(taskId, task, report, runLog, 0);
  }

  /**
   * Shared tail of both escalation paths (retry-exhaustion `_escalateIfGenuineBlocker` and
   * preflight `_blockOnHostAction`): appends the structured blocker-report comment, de-dupes
   * against an already-OPEN remediation card for this same blocked card
   * (escalationRemediation.js's `findOpenRemediationCard` -- status, not mere existence, is the
   * dedupe key; see T-0310). A `done` or especially `retired` remediation card is never re-linked
   * -- retiring it was the explicit human call that it wasn't the way forward, and reviving it as
   * a live gate would invert that. When the only matches are closed, a fresh remediation card is
   * created in `ready` status owned by the non-executable `agent: "dispatch"` sentinel, carrying
   * the *current* blocker report and naming the most recent closed card it supersedes (reusing
   * cardCreation.js's `createCard`, the same direct-to-store path flow-stats self-improvement uses
   * -- not a live planner agent run, since that would require its own worktree/branch/PR and could
   * never land a `ready` card on the live board immediately). Either way the original card's
   * `depends_on` is wired to the winning remediation card, with any stale closed-card entry
   * replaced rather than left alongside it (idempotent).
   *
   * Best-effort end to end: any failure here (a missing store.list in a lightweight caller, a
   * create failure) is caught and logged, never rethrown -- the card is already correctly
   * `blocked` by the time this runs, and escalation is additive, not load-bearing for that.
   */
  async _recordBlockerReport(taskId, task, report, runLog, attemptCount) {
    try {
      await this._appendComment(taskId, "assembled-board", formatBlockerReportComment(report));

      const tasks = await this.store.list();
      const priorRemediationCards = findRemediationCardsFor(tasks, taskId);
      const openRemediation = findOpenRemediationCard(tasks, taskId);
      let remediation;

      if (openRemediation) {
        remediation = openRemediation;
        await this._logEscalation(
          taskId,
          runLog,
          `Escalation: remediation card ${remediation.id} for ${taskId} is still open (status: ${remediation.status}) -- re-linking it, no new card created.`
        );
      } else {
        const priorClosed = findMostRecentClosedRemediationCard(tasks, taskId);
        const fields = draftRemediationCard({
          task,
          report,
          attemptCount,
          now: this.now,
          supersedes: priorClosed ? { id: priorClosed.id, status: priorClosed.status } : null
        });
        remediation = await this.createCardFn({
          store: this.store,
          idAllocator: this.idAllocator,
          repoRoot: this.repoRoot,
          tasksDir: this.tasksDir,
          fields,
          taskStoreKind: this.taskStoreKind,
          hub: this.hub
        });
        await this._logEscalation(
          taskId,
          runLog,
          priorClosed
            ? `Escalation: prior remediation card ${priorClosed.id} for ${taskId} is ${priorClosed.status} (closed) -- superseded it with new remediation card ${remediation.id} (agent: dispatch) and linked it as the dependency.`
            : `Escalation: created remediation card ${remediation.id} (agent: dispatch) and linked it as a dependency.`
        );
      }

      await this._linkDependsOn(taskId, remediation.id, priorRemediationCards);
    } catch (err) {
      // Escalation is additive -- the card is already `blocked` by the time this runs -- so a
      // failure here must not throw and take the run down with it. But it must never be quiet
      // either: T-0301 was exactly this failure firing repeatedly (the tasks.agent CHECK
      // rejected the 'dispatch' sentinel, so no remediation card could ever be written) while
      // the only outward sign was a warn line carrying `err.message` alone. Log the full error
      // OBJECT at error level so the stack survives -- a bare message is what made this take so
      // long to place -- and never discard a failure to record the failure.
      console.error(
        `Board: escalation failed for ${taskId} (card remains blocked, no report/remediation created):`,
        err
      );
      await this._logEscalation(taskId, runLog, `Escalation failed: ${err.message}`).catch((logErr) => {
        console.error(
          `Board: also failed to record the escalation failure for ${taskId} to the run log -- ` +
            `the original escalation error above is the one that matters:`,
          logErr
        );
      });
    }
  }

  async _appendComment(taskId, author, text) {
    const current = await this.store.get(taskId);
    const comments = [...(current.comments ?? []), { author, text, timestamp: this.now().toISOString() }];
    return this._updateAndBroadcast(taskId, { comments });
  }

  /**
   * Wires `taskId`'s `depends_on` to `dependencyId`. `staleRemediationCandidates` (any other
   * remediation cards previously filed against this same `taskId`) is used to drop entries that
   * point at one of THOSE cards once it's closed -- a card superseding a retired/done remediation
   * card must replace the stale dependency, never leave the parent depending on it alongside the
   * new one (T-0310).
   */
  async _linkDependsOn(taskId, dependencyId, staleRemediationCandidates = []) {
    const current = await this.store.get(taskId);
    const existing = current.depends_on ?? [];
    const staleClosedIds = new Set(
      staleRemediationCandidates.filter((card) => card.id !== dependencyId && isClosedRemediationStatus(card.status)).map((card) => card.id)
    );
    const next = existing.filter((id) => !staleClosedIds.has(id));
    if (!next.includes(dependencyId)) next.push(dependencyId);
    if (next.length === existing.length && next.every((id, i) => id === existing[i])) return current;
    return this._updateAndBroadcast(taskId, { depends_on: next });
  }

  async _logEscalation(taskId, runLog, message) {
    const event = { type: "escalation", message };
    await runLog.append(event);
    this.hub.broadcast({ type: "run-event", id: taskId, phase: "escalation", event });
  }

  async _handlePass(taskId, task, worktreeDir, branch, verdict, runLog, _reused = false, effectiveAgent = task.agent ?? "generic") {
    const ledgerStep = await this._scopeApprovalLedger(taskId, worktreeDir, branch);
    if (!ledgerStep.ok) {
      await this._refuseLedgerStep(taskId, task, worktreeDir, branch, ledgerStep.reason);
      return;
    }
    await this._promoteEvidence(taskId, worktreeDir);

    let commit;
    try {
      await this.git.commitAll({
        worktreeDir,
        message: `feat: ${taskId} ${task.title}\n\nCo-authored-by: Claude <noreply@anthropic.com>`
      });
      // T-0488: always a plain push, reused branch or not. If the implementer rewrote history
      // already on origin, gitOps.push throws a PushRefusedError and the card blocks with the
      // reason -- the board never forces. (`reused` stays in the signature for callers.)
      await this.git.push({ worktreeDir, branch });
      // Tells runCard's finally that the work is already on origin, so the terminal-outcome
      // preservation push below does not repeat it.
      this._branchPushed.add(taskId);
      commit = await this.git.getHeadCommit({ worktreeDir });
    } catch (err) {
      await this._blocked(taskId, `push to review failed: ${err.message}`);
      return;
    }

    const freeze = this._freezes?.get(taskId);
    const prTask = freeze ? { ...task, body: substituteAcceptance(task.body, freeze, { notice: false }) } : task;
    const prUrl = await this._openPullRequest({ taskId, task: prTask, worktreeDir, branch, verdict, runLog, commit });

    // Persist the PASS verdict, PR link, commit and branch NOW -- before the develop-sync step
    // below, which spawns yet another agent process and can fail for reasons that have nothing
    // to do with whether review itself succeeded. T-0243: a spawn crash inside that step
    // previously propagated uncaught all the way out of runCard(), discarding an
    // already-pushed, already-reviewed PASS and a freshly-opened PR with nothing on the card to
    // show for it -- a human had to read a stack trace out of the journal to learn any of this
    // had happened. Everything the reviewer actually verified is durable on the card before any
    // further risk is taken; the develop-sync step below can only ever downgrade this, never
    // erase it.
    const preSync = await this.store.get(taskId);
    // T-0345: archived, not appended to the body -- see _handleFailValidation's note above.
    await this.appendVerdictEntryFn(this.tasksDir, taskId, {
      heading: "Validation: PASS",
      timestamp: this.now().toISOString(),
      text: verdict.notes + this._judgedSuffix(verdict)
    });
    // PASS clears the auto-retry counter -- the card is starting a clean slate for review,
    // not carrying over how many attempts a previous round of FAILs consumed. It also clears the
    // round cap (T-0344): a promoted deliverable is exactly what the cap exists to force a human
    // look-up before, so reaching one resets the count of rounds settled without one.
    const passPatch = { status: "review", branch, commit, body: preSync.body, attempts: 0, round: 0 };
    if (prUrl) {
      passPatch.pr = prUrl;
      passPatch.body = appendNote(preSync.body, "PR", prUrl);
    }
    await this._updateAndBroadcast(taskId, passPatch);

    // Every card/flow that ends up with an open PR must keep that branch in sync with
    // origin/develop before it's left for a human -- see _syncBranchWithDevelop's docstring.
    // Scoped to prUrl truthy (a PR actually exists, whether freshly opened or reused) since a
    // card with no PR (gh unavailable, autoOpenPr disabled) has nothing to keep in sync yet.
    //
    // Wrapped here too, on top of _syncBranchWithDevelop's own internal handling of expected
    // failure modes: this catches whatever THAT can't anticipate -- most notably a spawn-time
    // exception thrown straight out of the merge-conflict-resolution phase's runner.start()
    // call (T-0243's actual failure) -- so it can only ever downgrade the PASS state just
    // persisted above, never discard it by escaping this method uncaught.
    let syncOutcome;
    const pushState = { pushed: false }; // set as soon as the develop merge has reached origin
    try {
      syncOutcome = prUrl
        ? await this._syncBranchWithDevelop({ taskId, task, effectiveAgent, worktreeDir, branch, runLog, pushState })
        : { ok: true };
    } catch (err) {
      await this._abortMergeBestEffort(worktreeDir);
      syncOutcome = { ok: false, reason: `develop-sync crashed unexpectedly: ${err.message}` };
    }

    if (syncOutcome.skip) {
      // A cancel fired mid conflict-resolution phase -- cancelRun() already finalized the
      // card's status and removed the worktree; nothing further to do here.
      return;
    }

    // T-0504: merging develop can add a commit (clean, or resolved after a conflict). The card's
    // `commit` is the head of the branch on origin, so record the head as it is now.
    // Also when the sync reports a failure: the merge may have been pushed and only a later step
    // (the log entry) failed, and then origin has moved on all the same.
    let headFailure = null;
    // Only when the merge was pushed: a local merge commit that never reached origin is not the head.
    if (prUrl && pushState.pushed) headFailure = await this._recordFinalHead(taskId, worktreeDir, commit);

    // T-0508: develop moved after the reviewer started and the step above brought it in -- the
    // combination pushed is one the reviewer has not tested. Said once on the card, below.
    const reviewed = this._reviewedStates.get(taskId);
    this._reviewedStates.delete(taskId);
    const untestedComment =
      prUrl && pushState.pushed ? await this._untestedMergeComment(worktreeDir, reviewed, commit, pushState.developCommit) : null;

    try {
      await this.git.removeWorktree({ repoRoot: this.repoRoot, worktreeDir });
    } catch {
      // best-effort cleanup -- the branch is already pushed, review can proceed regardless
    }

    if (syncOutcome.ok && headFailure) {
      await this._blocked(taskId, headFailure);
      return;
    }

    if (!syncOutcome.ok) {
      if (headFailure) syncOutcome = { ...syncOutcome, reason: `${syncOutcome.reason} (${headFailure})` };
      // The PR exists but the branch could not be brought in sync with develop -- surface it
      // explicitly rather than silently settling the card into review with a stale/conflicted
      // branch (see docs/design and the "many cards bounce back stale" motivation for this step).
      const beforeBlock = await this.store.get(taskId);
      await this._updateAndBroadcast(taskId, {
        status: "blocked",
        body: appendNote(beforeBlock.body, "Blocked", `develop sync: ${syncOutcome.reason}`)
      });
      await this._appendComment(
        taskId,
        "assembled-board",
        `Merge-develop enforcement could not complete automatically for ${branch}: ${syncOutcome.reason} ` +
          `The PR (${prUrl ?? "n/a"}) is still open but its branch has unresolved conflicts against origin/${this.baseBranch} -- manual resolution required before this card can proceed to review.`
      );
      return;
    }

    if (untestedComment) {
      try {
        await this._appendComment(taskId, "assembled-board", untestedComment);
      } catch (err) {
        console.error(`Board: could not post the untested-merge comment for ${taskId}: ${err.message}`);
      }
    }

    // Human direction-approval gate (approvalGate.js, docs/board-invariants.md AP-1/AP-3): a
    // card flagged `requires_approval` has now produced its artifact and passed review, but
    // "produced" is not "approved". `review` is already where a PASS settles -- what was
    // missing is any signal that this particular card is *parked* on a human verdict rather
    // than waiting on a PR merge, and any record of the verdict when it comes. The comment is
    // that signal, and it names both exits so a human never has to go looking for the ritual.
    //
    // Only reached once the card has actually settled into `review` (develop-sync succeeded,
    // or never applied) -- a card that ended up `blocked` above has a different, more urgent
    // thing to say, and is not parked on anything.
    if (needsApproval(preSync)) {
      await this._appendComment(taskId, "assembled-board", parkedForApprovalComment(taskId));
    }
  }

  /**
   * T-0504: the card's `commit` is the head of the branch on origin. Reads the head and records it
   * when it differs from `commit`; each of the two steps is tried at most three times in all.
   * Returns null on success, or the reason to block the card with.
   */
  async _recordFinalHead(taskId, worktreeDir, commit) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const finalHead = await this.git.getHeadCommit({ worktreeDir });
        if (finalHead && finalHead !== commit) await this._updateAndBroadcast(taskId, { commit: finalHead });
        return null;
      } catch (err) {
        lastError = err;
      }
    }
    return (
      `could not record the head of the branch after the develop merge (${lastError.message}); ` +
      `the card still shows commit ${commit}, but origin has moved on.`
    );
  }

  /**
   * The approval-ledger step of a PASS (T-0313, narrowed by T-0504). See approvalLedgerRegen.js.
   *
   * - exempt branch (`LEDGER_REFRESH_BRANCH`): nothing is done.
   * - provenance branch (`ASSET_PROVENANCE.md` differs from its merge base with origin/develop,
   *   uncommitted work included): the ledger is refreshed from the live store, as before.
   *   A failed refresh or a store with no cards is a refusal -- develop's copy can be hours old,
   *   so a provenance PR must never go out without a good refresh.
   * - every other branch: the ledger is put back to its merge-base version, so the branch carries
   *   no change to it. Whether the store has cards is irrelevant here.
   *
   * Nothing here commits or pushes; `_handlePass` commits afterwards (a restore equal to HEAD
   * makes no commit). Returns `{ ok: true }` or `{ ok: false, reason }` -- a refusal.
   */
  async _scopeApprovalLedger(taskId, worktreeDir, branch) {
    let classified;
    try {
      // A short network problem must not cost a PASS: three tries, a short wait in between.
      for (let attempt = 1; ; attempt += 1) {
        try {
          await this.git.fetch({ worktreeDir });
          break;
        } catch (err) {
          if (attempt >= 3) throw err;
          await this.sleepFn(1000 * attempt);
        }
      }
      classified = await classifyBranchForLedger({
        git: this.git,
        worktreeDir,
        branch,
        baseRef: `origin/${this.baseBranch}`
      });
    } catch (err) {
      return { ok: false, reason: `approval ledger step: could not work out whether ${branch} is a provenance branch: ${err.message}` };
    }

    if (classified.kind === "exempt") return { ok: true };

    if (classified.kind === "ordinary") {
      try {
        await restoreLedgerToMergeBase({ git: this.git, worktreeDir, mergeBase: classified.mergeBase });
      } catch (err) {
        return { ok: false, reason: `approval ledger step: restoring the ledger to its merge-base version failed: ${err.message}` };
      }
      return { ok: true };
    }

    try {
      const tasks = await this.store.list();
      const result = await regenerateApprovalLedgerIfChanged({ worktreeDir, tasks });
      if (result.skipped) {
        return { ok: false, reason: "approval ledger step: the refresh failed -- the live store returned no cards" };
      }
      if (result.changed) console.log(`Board: regenerated approval ledger for ${taskId} (${result.path})`);
    } catch (err) {
      return { ok: false, reason: `approval ledger step: the refresh failed: ${err.message}` };
    }
    return { ok: true };
  }

  /**
   * A refused ledger step blocks the card and pushes nothing from this PASS: no push of the card
   * branch, no PR. When the card already has a PR, its committed work goes to a new branch
   * `recovery/<card id>-<short head>` instead, so the PR's branch on origin does not move; the
   * local card branch is kept and the next run continues from it. Without a PR, preserving work
   * stays as it is (`_preserveBranch` in the run's finally block).
   */
  async _refuseLedgerStep(taskId, task, worktreeDir, branch, reason) {
    // The hold comes first: nothing below may let `_preserveBranch` push the PR's branch. A card
    // that cannot be read is treated as one with a PR -- a recovery branch too many does no harm.
    this._recoveryHeld.add(taskId);
    let hasPr = true;
    try {
      const live = await this.store.get(taskId);
      hasPr = Boolean(live?.pr ?? task.pr);
    } catch (err) {
      console.error(`assembled-board: could not read ${taskId} to see whether it has a PR (${err.message}); treating it as having one`);
    }
    if (!hasPr) this._recoveryHeld.delete(taskId);
    let message = `PASS not pushed: ${reason}.`;
    if (hasPr) {
      let recovery = null;
      try {
        const head = await this.git.getHeadCommit({ worktreeDir });
        recovery = `recovery/${taskId}-${head.slice(0, 7)}`;
        await this.git.pushRef({ worktreeDir, localRef: "HEAD", remoteBranch: recovery });
        message += ` The committed work is on origin as ${recovery}; ${branch} on origin was not moved, and the local ${branch} is kept.`;
      } catch (err) {
        message +=
          ` Pushing the recovery branch${recovery ? ` ${recovery}` : ""} failed (${err.message}), so the work is only on this machine, in the local ${branch}.` +
          ` ${branch} on origin was not moved.`;
      }
    }
    try {
      await this._blocked(taskId, message);
    } catch (err) {
      // The hold and the recovery push stand; the reason at least goes to the board's log.
      console.error(`assembled-board: could not block ${taskId} (${err.message}). Reason: ${message}`);
    }
  }

  /**
   * Commits an asset run's decisive attempt frames into `docs/assets/evidence/<card>/` from
   * inside this card's own worktree, before `commitAll` below -- so the promoted files ride the
   * same commit/PR and survive `removeWorktree` a few lines further down `_handlePass` (T-0314;
   * see evidencePromotion.js and docs/assets/evidence-promotion.md). Runs unconditionally on
   * every PASS rather than only for cards assigned to `assets`/`audio`: discovery itself is
   * already the cheap no-op for every other card (no `ARM_*_ATTEMPT_LOG_*.md` anywhere under
   * `assets/src/` and no `assets/out/` tree to find), so gating on `task.agent` would only add a second thing that
   * could drift out of sync with the discovery convention.
   *
   * Best-effort, unlike the approval-ledger step above (which refuses): a discovery or
   * copy failure (a locked file, a full disk, a malformed log) is logged and swallowed rather
   * than costing an otherwise-good PASS -- evidence that fails to promote is exactly the T-0272
   * data loss this exists to prevent, not a reason to add a new one.
   */
  async _promoteEvidence(taskId, worktreeDir) {
    try {
      const result = await promoteEvidenceForCard({ repoRoot: worktreeDir, cardId: taskId });
      if (result.promoted.length > 0) {
        console.log(
          `Board: promoted ${result.promoted.length} evidence frame(s) for ${taskId} into ${path.relative(worktreeDir, result.evidenceDir)}`
        );
      }
    } catch (err) {
      console.error(`Board: evidence promotion failed for ${taskId}, continuing without it: ${err.message}`);
    }
  }

  /**
   * Best-effort `git merge --abort` for a worktree a crashed/timed-out merge-conflict-resolution
   * phase may have left mid-merge (T-0291: `_syncBranchWithDevelop`'s own crash/timeout branches,
   * and `_handlePass`'s outer catch for a failure that escapes it entirely). Swallows its own
   * failure -- there may be nothing to abort (the crash happened before `mergeDevelop` ever ran),
   * and either way the failure is already being recorded on the card by the caller; this is
   * purely additional cleanup, never the only thing standing between a human and a silent
   * conflict.
   */
  async _abortMergeBestEffort(worktreeDir) {
    if (typeof this.git.abortMerge !== "function") return;
    try {
      await this.git.abortMerge({ worktreeDir });
    } catch {
      // Nothing to abort, or git itself unreachable -- best-effort, see docstring.
    }
  }

  /**
   * Enforcement step: every card that reaches an open PR must have origin/${this.baseBranch}
   * merged into its branch before it's left for a human, so a card doesn't bounce back to
   * in-progress purely because its branch went stale against develop while it sat in review.
   * Runs in the same worktree `_handlePass` is about to remove, right after the PR is opened.
   *
   * A clean merge (or a no-op when the branch already has everything on develop) just pushes
   * the result (or doesn't, if nothing changed) and returns `{ ok: true }`.
   *
   * A real conflict is never resolved mechanically -- no automatic take-ours/take-theirs, no
   * discarding either side. Instead it's handed back to the same agent that implemented the
   * card (`effectiveAgent`) as one more run phase, with the conflicted files and their conflict
   * markers in the prompt (see buildMergeConflictPromptFn / gitOps.mergeDevelop's conflict
   * shape). Only once that phase exits cleanly *and* a fresh check confirms every conflict is
   * actually resolved and committed does this push and return `{ ok: true }`; a crash, or an
   * agent that stops without fully resolving, returns `{ ok: false, reason }` instead -- the
   * caller surfaces that on the card rather than pushing a broken merge.
   *
   * Git-level failures unrelated to a real conflict (fetch/merge erroring for some other reason,
   * e.g. network trouble) degrade gracefully: logged and treated as best-effort skip (`{ ok:
   * true }`), the same "never fail the run over an infra hiccup" posture `_updateAndBroadcast`'s
   * commit step and `_openPullRequest` already take -- only a genuine, detected conflict (or a
   * failure to resolve one) is a reason to hold the card back.
   */
  async _syncBranchWithDevelop({ taskId, task, effectiveAgent, worktreeDir, branch, runLog, pushState = {} }) {
    let mergeResult;
    try {
      await this.git.fetch({ worktreeDir });
      // T-0508: the commit is worked out once after the fetch and that commit is merged.
      const commit =
        typeof this.git.resolveRef === "function" ? await this.git.resolveRef({ worktreeDir, ref: `origin/${this.baseBranch}` }) : undefined;
      mergeResult = await this.git.mergeDevelop({ worktreeDir, baseBranch: this.baseBranch, ...(commit ? { commit } : {}) });
    } catch (err) {
      await this._logFinalize(taskId, runLog, `develop sync skipped: git fetch/merge failed: ${err.message}`);
      return { ok: true };
    }
    pushState.developCommit = mergeResult.commit;

    if (!mergeResult.conflicted) {
      if (!mergeResult.changed) {
        await this._logFinalize(taskId, runLog, `${branch} already up to date with origin/${this.baseBranch}.`);
        return { ok: true };
      }
      try {
        await this.git.push({ worktreeDir, branch });
      } catch (err) {
        return { ok: false, reason: `merged origin/${this.baseBranch} cleanly but push failed: ${err.message}` };
      }
      pushState.pushed = true;
      await this._logFinalize(taskId, runLog, `Merged origin/${this.baseBranch} into ${branch} (clean) and pushed.`);
      return { ok: true };
    }

    await this._logFinalize(
      taskId,
      runLog,
      `Merge conflicts against origin/${this.baseBranch} in: ${mergeResult.conflictedFiles.join(", ")} -- handing back to ${effectiveAgent} for resolution.`
    );

    // T-0485: a conflict resolution needs an agent phase. If it does not fit before quiet hours,
    // follow the existing "sync failed" path instead of starting it.
    const quietFit = this._quietBlock(taskId, effectiveAgent);
    if (quietFit) {
      await this._abortMergeBestEffort(worktreeDir);
      return { ok: false, reason: this._quietReason("merge-conflict resolution", effectiveAgent, quietFit) };
    }

    const agentDef = this.loadAgentDefFn(effectiveAgent, { agentsDir: this.agentsDir });
    const allowedTools = this.resolveAllowedToolsFn(effectiveAgent, { agentsDir: this.agentsDir });
    const prompt = this.buildMergeConflictPromptFn({
      task,
      agentDef,
      baseBranch: this.baseBranch,
      branch,
      conflictedFiles: mergeResult.conflictedFiles,
      hunks: mergeResult.hunks
    });

    const result = await this._runPhase({
      taskId,
      task,
      phase: "merge-conflict",
      agent: effectiveAgent,
      prompt,
      allowedTools,
      worktreeDir,
      model: agentDef.model,
      runLog
    });

    if (result.cancelled) {
      return { ok: true, skip: true };
    }
    if (result.timedOut) {
      // The phase never got a chance to finish resolving -- clean the mid-merge state
      // (MERGE_HEAD/conflict markers) back up rather than leaving it on disk indefinitely
      // (T-0291/T-0243). Best-effort: the failure is recorded on the card either way below.
      await this._abortMergeBestEffort(worktreeDir);
      return { ok: false, reason: `${effectiveAgent} agent's ${this._timeoutReason("merge-conflict resolution", result.timeoutKind, effectiveAgent)}` };
    }
    if (result.exitCode !== 0) {
      // Same reasoning as the timeout branch above -- a crashed (or never-spawned, e.g.
      // spawn E2BIG) resolution phase leaves nothing behind that's safe to keep mid-merge.
      await this._abortMergeBestEffort(worktreeDir);
      return { ok: false, reason: `${effectiveAgent} agent's ${this._crashReason("merge-conflict resolution", result)}` };
    }

    // T-0367: the merge-conflict phase ran to completion, same classification the
    // implementer/reviewer/planner phases already record right after their own `_runPhase`
    // call -- this is the phase's OWN process finishing cleanly, not yet the business-level
    // "did it actually resolve everything" verdict checked below. Keyed at attempt 0, same as
    // the planner: it runs once per develop-sync, outside the implementer/reviewer retry loop.
    // Fire-and-forget, same reasoning as every other phase's own record.
    void this._recordUsage(taskId, {
      attempt: 0,
      phase: "merge-conflict",
      invocationId: result.invocationId,
      events: result.events,
      outcome: eventsContainUsageLimitSignature(result.events) ? "quota_stop" : "success",
      complete: true,
      sourceLogPath: runLog.path
    });

    const stillUnresolved = await this.git.mergeStatus({ worktreeDir });
    const dirty = await this.git.hasUncommittedChanges({ worktreeDir });
    if (stillUnresolved.length > 0 || dirty) {
      const detail = stillUnresolved.length > 0 ? stillUnresolved.join(", ") : "uncommitted merge state";
      return {
        ok: false,
        reason: `merge conflicts against origin/${this.baseBranch} were not fully resolved (${detail}) -- left for manual resolution, branch not pushed.`
      };
    }

    try {
      await this.git.push({ worktreeDir, branch });
    } catch (err) {
      return { ok: false, reason: `merge conflicts resolved but push failed: ${err.message}` };
    }
    pushState.pushed = true;
    await this._logFinalize(taskId, runLog, `Resolved merge conflicts against origin/${this.baseBranch} and pushed.`);
    return { ok: true };
  }

  /**
   * Finalize step: opens (or reuses) a GitHub PR for the just-pushed branch via the `gh` CLI.
   * gh missing/unauthenticated, or a disabled autoOpenPr flag, just skip PR creation and log why
   * (unchanged from before -- these are environment/config states, not GitHub outages). A `gh pr
   * create` (GraphQL) failure is classified (see githubOps.classifyGhError): "already-exists"
   * resolves via findExistingPr instead of erroring; "transient" (5xx, GraphQL outage, rate
   * limiting) retries with backoff and then falls back to the REST API, which stayed up during
   * the 2026-08-17 GraphQL-only outage that motivated this; "terminal" (auth/validation) fails
   * immediately since retrying or falling back would just fail the same way. If every avenue is
   * exhausted, this never returns silently -- see _recordPrOpenFailure. Never fails the run or
   * blocks the card either way. Returns the PR URL on success, or null when no PR was opened.
   */
  async _openPullRequest({ taskId, task, worktreeDir, branch, verdict, runLog, commit }) {
    if (!this.autoOpenPr) {
      await this._logFinalize(taskId, runLog, "PR not opened: auto-open-pr disabled (AUTO_OPEN_PR)");
      return null;
    }

    const availability = await this.github.checkAvailability({ worktreeDir });
    if (!availability.available) {
      const message =
        availability.reason === "not-installed"
          ? "PR not opened: gh CLI not installed -- install gh and run 'gh auth login' to enable auto-PR"
          : "PR not opened: gh not authenticated -- run 'gh auth login' to enable auto-PR";
      await this._logFinalize(taskId, runLog, message);
      return null;
    }

    const existing = await this.github.findExistingPr({ worktreeDir, branch });
    if (existing) {
      await this._logFinalize(taskId, runLog, `PR already exists, reusing: ${existing}`);
      await this._refreshPrDescription({ taskId, task, worktreeDir, verdict, runLog, prUrl: existing });
      return existing;
    }

    const title = buildPrTitle({ task });
    const body = buildPrBody({ task, verdict });
    const createArgs = { worktreeDir, base: this.baseBranch, head: branch, title, body };
    // Wraps _resolveAlreadyExists so an "already exists" answer refreshes the description too.
    const resolveExisting = async (err) => {
      const resolved = await this._resolveAlreadyExists({ taskId, worktreeDir, branch, runLog, err });
      if (resolved) await this._refreshPrDescription({ taskId, task, worktreeDir, verdict, runLog, prUrl: resolved });
      return resolved;
    };

    try {
      const url = await this._createPrWithRetry({ taskId, runLog, ...createArgs });
      await this._logFinalize(taskId, runLog, `Opened PR: ${url}`);
      return url;
    } catch (graphqlErr) {
      const resolved = await resolveExisting(graphqlErr);
      if (resolved !== undefined) return resolved;

      if (graphqlErr.ghClassification !== "transient") {
        return this._recordPrOpenFailure({ taskId, branch, commit, runLog, reason: graphqlErr.message });
      }

      await this._logFinalize(
        taskId,
        runLog,
        `gh pr create exhausted ${PR_OPEN_GRAPHQL_MAX_ATTEMPTS} attempts (${graphqlErr.message}) -- falling back to the REST API.`
      );

      try {
        const url = await this._createPrRestWithRetry({ taskId, runLog, ...createArgs });
        await this._logFinalize(taskId, runLog, `Opened PR via REST fallback: ${url}`);
        return url;
      } catch (restErr) {
        const resolvedRest = await resolveExisting(restErr);
        if (resolvedRest !== undefined) return resolvedRest;

        return this._recordPrOpenFailure({
          taskId,
          branch,
          commit,
          runLog,
          reason: `GraphQL failed (${graphqlErr.message}); REST fallback also failed (${restErr.message})`
        });
      }
    }
  }

  /**
   * After a PASS on a card whose PR is already open, rewrites the board-written part of the
   * description (T-0501). Description only: no commit, no push. Refuses (and logs why) when the
   * board's heading or closing line is missing; any failure is logged, never thrown.
   */
  async _refreshPrDescription({ taskId, task, worktreeDir, verdict, runLog, prUrl }) {
    try {
      const current = await this.github.getPrBody({ worktreeDir, prUrl });
      const next = buildPrBody({ task, verdict });
      const r = replaceBoardPart({ current, next, taskId });
      if (!r.ok) {
        await this._logFinalize(taskId, runLog, `PR description not refreshed (${prUrl}): ${r.reason}`);
        return;
      }
      if (r.body === current) return;
      await this.github.updatePrBody({ worktreeDir, prUrl, body: r.body });
      await this._logFinalize(taskId, runLog, `Refreshed PR description: ${prUrl}`);
    } catch (err) {
      await this._logFinalize(taskId, runLog, `PR description not refreshed (${prUrl}): ${err.message}`);
    }
  }

  /** Retries `gh pr create` (GraphQL) through transient failures; throws the classified error once attempts are exhausted or the failure isn't transient. */
  async _createPrWithRetry({ taskId, runLog, worktreeDir, base, head, title, body }) {
    let lastErr;
    for (let attempt = 1; attempt <= PR_OPEN_GRAPHQL_MAX_ATTEMPTS; attempt++) {
      try {
        return await this.github.createPr({ worktreeDir, base, head, title, body });
      } catch (err) {
        lastErr = err;
        if (err.ghClassification !== "transient" || attempt === PR_OPEN_GRAPHQL_MAX_ATTEMPTS) throw err;
        const delay = Math.min(PR_OPEN_BACKOFF_BASE_MS * 2 ** (attempt - 1), PR_OPEN_BACKOFF_MAX_MS);
        await this._logFinalize(
          taskId,
          runLog,
          `gh pr create failed transiently (attempt ${attempt}/${PR_OPEN_GRAPHQL_MAX_ATTEMPTS}): ${err.message} -- retrying in ${delay}ms.`
        );
        await this.sleepFn(delay);
      }
    }
    throw lastErr;
  }

  /** Same retry shape as _createPrWithRetry, scoped to the smaller REST fallback budget. */
  async _createPrRestWithRetry({ taskId, runLog, worktreeDir, base, head, title, body }) {
    let lastErr;
    for (let attempt = 1; attempt <= PR_OPEN_REST_MAX_ATTEMPTS; attempt++) {
      try {
        return await this.github.createPrRest({ worktreeDir, base, head, title, body });
      } catch (err) {
        lastErr = err;
        if (err.ghClassification !== "transient" || attempt === PR_OPEN_REST_MAX_ATTEMPTS) throw err;
        const delay = Math.min(PR_OPEN_BACKOFF_BASE_MS * 2 ** (attempt - 1), PR_OPEN_BACKOFF_MAX_MS);
        await this._logFinalize(
          taskId,
          runLog,
          `REST PR-open fallback failed transiently (attempt ${attempt}/${PR_OPEN_REST_MAX_ATTEMPTS}): ${err.message} -- retrying in ${delay}ms.`
        );
        await this.sleepFn(delay);
      }
    }
    throw lastErr;
  }

  /**
   * When a createPr/createPrRest call fails with ghClassification "already-exists", gh has told
   * us a PR is already open for this branch -- idempotent success, not an error. Looks it up
   * (findExistingPr already falls back to REST itself if GraphQL is what's down) and returns its
   * URL. Returns `undefined` (not null -- null is a valid "genuinely couldn't find it" outcome)
   * when `err` isn't an already-exists error at all, so the caller can tell "not applicable" apart
   * from "looked, found nothing".
   */
  async _resolveAlreadyExists({ taskId, worktreeDir, branch, runLog, err }) {
    if (err.ghClassification !== "already-exists") return undefined;
    const found = await this.github.findExistingPr({ worktreeDir, branch });
    if (found) {
      await this._logFinalize(taskId, runLog, `gh reported the PR already exists; reusing: ${found}`);
      return found;
    }
    return null;
  }

  /**
   * Ultimate PR-open failure: GraphQL retries (and, for transient failures, the REST fallback)
   * are both exhausted. Root-cause fix for the T-0117 incident -- the old behavior just logged
   * `gh pr create failed` to the run log and left the card in `review` with `pr: null`, with
   * nothing on the card itself to say why, so a human had to go dig through run logs to notice.
   * This still leaves the card in `review` (unchanged status/pr shape from before) -- `review`
   * is one of runCard()'s own accepted starting statuses, so a later re-run retries PR-open
   * without any new machinery -- but now appends a comment identifying exactly what happened
   * (reviewer PASSed, branch pushed at `commit`, PR-open failed and why) so it's never a silent
   * dead end.
   */
  async _recordPrOpenFailure({ taskId, branch, commit, runLog, reason }) {
    await this._logFinalize(taskId, runLog, `PR not opened: gh pr create failed after retries + REST fallback: ${reason}`);
    await this._appendComment(
      taskId,
      "assembled-board",
      `Reviewer PASSed and \`${branch}\` was pushed at \`${commit}\`, but PR-open failed after retries and the REST ` +
        `fallback (${reason}). This looks like a GitHub outage or transient failure, not a problem with the card's ` +
        `work -- re-running this card will retry PR-open, or open it manually with ` +
        `\`gh pr create --base ${this.baseBranch} --head ${branch}\`.`
    );
    return null;
  }

  async _logFinalize(taskId, runLog, message) {
    const event = { type: "finalize", message };
    await runLog.append(event);
    this.hub.broadcast({ type: "run-event", id: taskId, phase: "finalize", event });
  }
}
