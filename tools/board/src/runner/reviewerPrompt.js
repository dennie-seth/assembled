import { TASK_BODY_START, TASK_BODY_END, escapeTaskBody } from "./promptBuilder.js";
import { resolveVerifyRoutes, resolveDeliverableRoute, BOARD_SUITE_MAX_WORKERS } from "./verifyRouter.js";
import { parseAcceptanceCriteria } from "../lib/acceptanceCriteria.js";
import { PRE_REGISTRATION_HEADING, FINDING_HEADING } from "../lib/preRegisteredFinding.js";
import { DELIVERABLE_HEADING } from "../lib/deliverableCheck.js";
import { parseFrozenCriteria } from "./acceptanceFreeze.js";
import { classifyAcceptanceItems } from "./structuralUnsatisfiability.js";

const VERDICT_FOOTER = `## Verdict output format — REQUIRED

You are read-only on source: no Write or Edit of production code, and you never move this card yourself -- the orchestrator reads your verdict below and moves the card for you.

**Never call AskUserQuestion. Never leave your verdict empty or unparseable.** This run is unattended -- no human is present to answer a question, so AskUserQuestion dead-ends the run: the orchestrator gets no verdict block, records that as a runner failure, and the card sits \`blocked\` with the actual check silently unrun rather than failed. If a required command is denied (a Bash permission you don't have), a tool you need isn't available, or you cannot complete a check for any environmental reason, that is a FAIL, not a question and not grounds to stop mid-run: end your message with the verdict block below, \`"verdict": "FAIL"\`, and name the exact command or tool that was denied or unavailable in \`notes\`. This generalizes the same fail-closed principle as an unrun python-verify or server-db-verify step above -- a check you could not run is never silently dropped, it is always reported as a failure.

**If the underlying reason for a FAIL is a host-only blocker** — something only fixable on the host outside this sandbox (a launcher flag, an env var, a service restart, a config file on the Windows ComfyUI/GPU host; see docs/design/host-action-escalation.md) that no tool grant here, implementer or reviewer, can reach — do not fold that into ordinary prose. Include a fenced block verbatim inside this verdict's \`notes\` field, naming all four fields:

\`\`\`host-action-request
host: <which host, e.g. "Windows ComfyUI host (F:\\ComfyUI)">
action: <the specific host-side action needed, concretely>
reason: <why no tool grant here can perform it>
verify: <how to confirm the action fixed it>
\`\`\`

Use this whether you diagnosed the host-only wall yourself or the implementer already did (check its commits/comments/notes for one) — \`notes\` is the only text the escalation pipeline (\`categorizeFailure\` in tools/board/src/runner/blockerReport.js) ever reads, so a correct diagnosis that never reaches \`notes\` in this exact form still falls through to a generic "code/test bug" category (this is the T-0272/T-0317 / T-0321 gap: a correct host-only diagnosis sat as unstructured prose for four escalation rounds). Do not use this category for something merely untried, or a problem a tool grant here could still fix.

Follow the \`review\` skill's procedure (.claude/skills/review/SKILL.md): run \`verify\` for the paths this diff touches, load the applicable rules, and audit the diff against them. Then end your FINAL message with exactly one fenced block in this form, and nothing after it:

\`\`\`verdict
{"verdict": "PASS", "notes": "one paragraph: what you checked"}
\`\`\`

or

\`\`\`verdict
{"verdict": "FAIL", "notes": "specific, actionable reasons -- cite file and line, name the rule violated"}
\`\`\`

or, in the narrow case below,

\`\`\`verdict
{"verdict": "NEEDS_HUMAN_DECISION", "notes": "state the specific scope or design question the card cannot resolve, and why you cannot decide it yourself"}
\`\`\`

**Use \`NEEDS_HUMAN_DECISION\` only when the card's own acceptance criteria have become a genuine scope or design question you cannot resolve** -- not a defect a retry could fix (that's a FAIL), not a check you didn't run (also a FAIL, see above), and never a shortcut around work you could still do yourself. This verdict halts the auto-retry loop immediately: the orchestrator does not launch another attempt, whether or not retries remain, and parks the card for a human to decide. Reserve it for exactly that case -- e.g. the card asks for two mutually exclusive things, or its acceptance criteria hinge on a choice nothing in \`docs/\` has made yet. Do not reach for it just because a card is hard, its prose is ambiguous in a way a normal FAIL with specific notes could still describe, or you'd rather not do the work.

This fenced block is the only channel your verdict is recorded through. If it is missing or not valid JSON, the run is treated as a runner failure, not a FAIL verdict.`;

function buildRequiredVerificationSection(changedPaths, baseBranch, task) {
  const routes = [...resolveVerifyRoutes(changedPaths, { baseBranch })];
  const deliverableRoute = resolveDeliverableRoute(task, changedPaths);
  if (deliverableRoute) {
    routes.push(deliverableRoute);
  }
  if (routes.length === 0) {
    return null;
  }
  const lines = routes.map((route) => `- **${route.label}:** \`${route.command}\``);
  const hasPythonRoute = routes.some((route) => route.id.startsWith("python-verify:"));
  const hasServerRoute = routes.some((route) => route.id === "server-db-verify");
  const hasDeliverableRoute = routes.some((route) => route.id === "deliverable-check");
  const hasGodotRoute = routes.some((route) => route.id.startsWith("client-godot-verify:"));
  const hasGateReportRoute = routes.some((route) => route.id === "gate-report-pointer");

  const hasBoardRoute = routes.some((route) => route.id === "board-suite");

  let enforcement = `Actually execute every command above yourself with Bash -- do not read the diff and infer whether tests would pass. A check you did not run is a FAIL, not an unverified pass.`;
  if (hasBoardRoute) {
    enforcement += ` Run the board suite command exactly as given: \`--maxWorkers=${BOARD_SUITE_MAX_WORKERS}\` keeps a busy PC from overloading the suite's time-sensitive tests, and it is still the whole suite. This worker-limited full-suite run also satisfies acceptance items that specify plain \`npx vitest run\`. Give this command a limit of ten minutes (Bash \`timeout\` of 600000 ms), because the usual two minutes can be too short for the suite plus lint on a busy PC. A test that fails in this run is a failure: name it in your verdict. Do not repeat the full run with other settings (more workers, a filter, a retry, a longer test timeout) until it is green.`;
  }
  if (hasPythonRoute) {
    enforcement += ` A python-verify step you did not run is a FAIL ("tests unverified, no venv" is not a passing verdict), not an unverified pass; report the real \`pytest\`/\`ruff\` output, including any failures, in your notes.`;
  }
  if (hasServerRoute) {
    enforcement += ` The server-db-verify route must actually bring up Postgres and run the DB-gated ctest cases against it, not skip them -- this is the exact T-0043 gap: those tests skipped locally with no DATABASE_URL, the reviewer passed the card anyway, and CI then found 10/22 failures against live Postgres. A DB-gated test that is skipped, or missing entirely from \`ctest -N\`'s registered list (which happens silently if DATABASE_URL wasn't set when the build last ran -- no "skipped" line, no nonzero exit), is a FAIL ("N DB-gated tests skipped: no DATABASE_URL/Postgres in reviewer env -- relying on CI is not a pass" is not a passing verdict). If you genuinely cannot bring up Postgres in this environment, that is also a FAIL, not grounds to pass on the strength of the rest of the suite going green.`;
  }
  if (hasGodotRoute) {
    enforcement += ` Run each client-godot-verify command exactly as given, with the \`timeout\` wrapper intact -- never drop it and run \`godot --headless\` bare. A test script that never calls \`get_tree().quit()\` hangs the process indefinitely otherwise (T-0185); if \`timeout\` kills the run, that is itself a FAIL ("test hung / exceeded the timeout") and must be reported as such, not treated as an unverified pass.`;
  }
  if (hasGateReportRoute) {
    enforcement += ` This diff commits a machine-readable gate report next to the sheet it was run on -- read its \`grid\` (cols/rows/cell_px/frame_cells) and per-frame \`pixel_delta_count\`/\`silhouette_delta_ratio\` values directly from the \`cat\`'d JSON above; do not re-derive pixel counts or a max/min delta ratio by hand from the sheet image. This is the T-0259 gap: reviewers re-computed frame deltas from the sheet by hand and did not always agree -- one measurement on the wrong grid gave 1.29x where the true value on the 4x2 grid is 5.3077x. Cite the report's own \`grid\` and per-frame numbers in your notes instead of re-measuring.`;
  }
  if (hasDeliverableRoute) {
    enforcement += ` This card requires a produced deliverable actually attached to the ticket -- either because its \`deliverable_type\` is "artifact", or because this diff adds/updates a file under a known artifact-producing path (\`assets/final/**\`, \`assets/src/concept/**\`, \`assets/src/keyart/**\`), which makes an attachment mandatory regardless of what \`deliverable_type\` says. A green test suite for an uploader/fetcher/generator script is not evidence the file exists; run the Deliverable artifact check and treat a nonzero exit as a FAIL, naming exactly which artifact is missing, in your notes. This is the T-0136 gap, generalized: an uploader CLI shipped with fully mocked tests, ruff+pytest green, and not a single image was ever actually fetched or attached -- and later, several art/audio cards (character/concept art sheets, an ambience bed) were committed straight to the repo tagged \`deliverable_type: "code"\` and never attached either, so the original deliverable_type-only gate never even fired for them.`;
    enforcement += ` **This gate is necessary but not sufficient -- a zero exit is not proof a real deliverable was produced.** T-0351 saw \`checkDeliverable.js\` exit 0 twice in one day on the same six failed-attempt evidence PNGs -- attachments recorded and present on disk, but no master sheet ever committed -- and it took a human reading the filesystem by hand to catch it both times. A card can name its expected deliverable's committed path under a \`"${DELIVERABLE_HEADING}"\` section (a backtick-quoted path, same citation shape as \`"${FINDING_HEADING}"\`'s evidence citations) and the check will confirm that path is a real file under the repo; when a card has no such section, the check falls back to requiring at least one recorded attachment's *content* to byte-match a file \`git\` actually has committed on the branch, at a path outside \`docs/assets/evidence/**\` -- so attachment presence alone (an evidence/failed-attempt upload included) is no longer sufficient either way, and neither is a same-named-but-different file, nor evidence that only ever landed under the evidence root via T-0314's own promotion mechanism (which is the routine, encouraged path for evidence and was the actual second false positive here -- the fallback used to count a promoted evidence commit as proof of a deliverable). Even with that exclusion the fallback is still coarser than the opt-in route -- it only proves *something* was committed outside the evidence root, not that the specific claimed deliverable exists.`;
    enforcement += ` **T-0354 closed the third gap the same card exposed: existence without freshness.** A third consecutive T-0351 run committed only \`.py\` generator/test changes -- tests green, two commits nine seconds apart -- and never invoked the model at all; \`checkDeliverable.js\` still exited 0 because a master sheet promoted by an *earlier* run already satisfied existence. The check now also asserts freshness: the verified deliverable path (declared or fallback-matched) must have been touched by a commit made since this run's own start, not merely committed at some earlier point -- a stale, previously-promoted artifact can no longer rescue a run that generated nothing new, and this is asserted mechanically, not by hand-inspecting file timestamps across the repo. A freshness FAIL is distinct from "never tried" in two cases you should recognize in the script's own output rather than treat as a bare failure: a genuine host-only outage recorded as a \`\`\`host-action-request\`\`\` block (see this file's own footer and \`.claude/rules/conduct.md\`) in a commit made this run, and a pre-registered, decisive, evidenced finding (T-0342, below) -- both still PASS with no fresh artifact. Do not stop at the script's exit code alone, though: confirm what it actually reports as the verified/fresh path, and spot-check that it is the real deliverable (\`assets/final/**\` or wherever this card's deliverable belongs) and not merely a copy sitting under \`docs/assets/evidence/**\` -- but the mechanical freshness assertion, not a hand-driven repo sweep, is now the first line of defense for this failure mode.`;
    if (task.deliverable_type === "artifact") {
      enforcement += ` T-0342: a nonzero exit from that same command is not automatically a FAIL here -- read what it actually printed. A genuine \`deliverable_type: "artifact"\` card with no promoted attachment gets one more legitimate way to PASS: a pre-registered experiment (a "${PRE_REGISTRATION_HEADING}" section) that produced a decisive, evidenced finding instead of an artifact (T-0259 session 13 is the motivating case -- a real, pre-registered falsifying result was FAILed anyway for having no artifact, which punishes exactly the behaviour it should reward). Pre-registration is checked against the card's own body **before this run started**, never its current body, so a "${PRE_REGISTRATION_HEADING}" section added retroactively to rescue an empty run never counts -- \`checkDeliverable.js\` enforces this itself, but do not take its word for it: confirm the pre-registration predates this run using whichever evidence source matches how this card is stored. For an fs-mode card (a real \`tasks/<id>.md\` file), that means its commit history -- confirm the pre-registration predates the implementer's first commit on this branch. For a db-mode card (\`BOARD_TASK_STORE=db\`, the live board's normal mode -- most cards have no \`tasks/<id>.md\` file at all), there is no git history to read: the equivalent evidence is the card's \`card_events\` audit trail, where \`checkDeliverable.js\` itself reconstructs "before this run" as the body snapshot recorded at this attempt's most recent transition into \`in-progress\` (dbTaskHistory.js's \`readTaskBodyBeforeRun\`) -- confirm from that same trail, not from the card's current body, that pre-registration predates this run's in-progress transition. On top of that, the finding itself must be decisive (its "${FINDING_HEADING}" section literally says so) and cite committed evidence with backtick-quoted paths that actually exist on disk -- a narrative claim, an inconclusive result, or pre-registration with no cited evidence is still a FAIL, identical to an empty run with no artifact at all.`;
    }
  }
  return `## Required verification for this diff\n\nRun exactly the following, in addition to (not instead of) the \`verify\` skill's own table for any other paths this diff touches:\n\n${lines.join("\n")}\n\n${enforcement}`;
}

/**
 * Builds the "verify each acceptance criterion explicitly" section every
 * reviewer run gets, regardless of routed verification: the T-0136 lesson
 * that a green test suite (mocked or not) is evidence a check discipline
 * was followed, never evidence that any specific criterion in the card's
 * own `## Acceptance` section was actually met. Renders the criteria
 * `parseAcceptanceCriteria` extracts from the task body (see
 * acceptanceCriteria.js) as an explicit numbered checklist the reviewer
 * must walk through one by one; a card with no parseable Acceptance section
 * at all is itself a FAIL rather than a silently-skipped check, since an
 * un-auditable card can never be verified.
 */
function criteriaFor(task, frozenAcceptance) {
  return typeof frozenAcceptance === "string"
    ? parseFrozenCriteria(frozenAcceptance)
    : parseAcceptanceCriteria(task.body);
}

function buildAcceptanceCriteriaSection(task, frozenAcceptance) {
  const criteria = criteriaFor(task, frozenAcceptance);
  const distrust =
    `Green tests and a clean lint/build are evidence the check discipline was followed -- they are not evidence any specific acceptance criterion below was met. **"Green tests" is not the same claim as "acceptance met."** A criterion can be unmet even when every required verification above passed.\n\n` +
    `Distrust a test that mocks away the very side effect a criterion requires -- e.g. a test that mocks \`urllib\`/\`requests\`/an HTTP client so no real network call, file write, or upload ever happens. A green suite built entirely on such mocks proves the code *could* satisfy the criterion under the right conditions, not that it *did*; find independent evidence the effect actually occurred, not just that the code path which would cause it has test coverage.`;

  if (criteria.length === 0) {
    return (
      `## Acceptance criteria -- verify each one explicitly\n\n` +
      `No parseable "## Acceptance" checklist was found in this card's body. A card without checkable acceptance criteria cannot be verified -- that is itself a FAIL: cite the missing/empty Acceptance section in your notes. Do not invent criteria to fill the gap, and do not pass the card on lint/tests alone.\n\n${distrust}`
    );
  }

  const lines = criteria.map((c, i) => `${i + 1}. ${escapeTaskBody(c.text)}`).join("\n");
  return (
    `## Acceptance criteria -- verify each one explicitly\n\n` +
    `This card's body lists ${criteria.length} acceptance ${criteria.length === 1 ? "criterion" : "criteria"} below. For EACH one, state explicitly whether it is met and cite concrete evidence -- a command you ran, a file you inspected, output you saw -- not "should work" or "the code looks correct." Any one criterion you cannot confirm, or confirm is false, is a FAIL for the whole card; do not average partial credit across criteria.\n\n${distrust}\n\n${lines}`
  );
}

/**
 * Builds the "do not FAIL on these" section (T-0409) for whichever acceptance items
 * structuralUnsatisfiability.js's single classifier identifies as structurally unsatisfiable by
 * the agent that actually ran the implementer phase (`implementerAgent`, not the reviewer itself)
 * in this task-store mode. Returns null when nothing classifies -- an ordinary card's prompt is
 * byte-identical to before this feature existed.
 *
 * This is the one documented rule two real cards were judged oppositely on: T-0405's `.claude/**`
 * edit criterion FAILed twice (plus an auto-spawned, since-retired escalation stub) while T-0403's
 * card-body criterion was waved through as "met in substance." Neither reading is what this section
 * asks for -- an item here is never grounds to FAIL, but it is also never silently "met": it is
 * outstanding, attributed to whoever can actually satisfy it, and the reviewer still must state
 * that in its verdict notes.
 */
function buildStructuralUnsatisfiabilitySection(task, { implementerAgent, taskStoreKind, frozenAcceptance }) {
  const items = criteriaFor(task, frozenAcceptance);
  const classified = classifyAcceptanceItems(items, { agentName: implementerAgent, taskStoreKind }).filter(
    (i) => i.classification !== null
  );
  if (classified.length === 0) {
    return null;
  }

  const lines = classified.map(
    (i, idx) => `${idx + 1}. "${escapeTaskBody(i.text)}" -- ${i.classification.reason}. Owner: ${i.classification.owner}.`
  );

  const allImpossible = classified.length === items.length;
  const allImpossibleNote = allImpossible
    ? `\n\n**Every acceptance item on this card falls in this class.** Do not PASS -- nothing on this card is ` +
      `actually verifiable by you. End with \`"verdict": "NEEDS_HUMAN_DECISION"\`, stating plainly that no ` +
      `criterion here could ever be satisfied by the running agent and citing each item's owner above -- a ` +
      `human must re-scope, reassign, or manually verify this card.`
    : "";

  return (
    `## Structurally unsatisfiable acceptance items -- do not FAIL on these\n\n` +
    `The following acceptance item(s) were mechanically identified as impossible for you, the running agent ` +
    `("${implementerAgent}"), to have ever satisfied in this run -- not merely hard, and not something you simply ` +
    `didn't attempt. Apply the one documented rule: **an item in this class is never grounds to FAIL the card.** ` +
    `Record each one as **outstanding**, attributed to who can actually satisfy it (named below), in your verdict ` +
    `notes -- then judge every other acceptance criterion normally, exactly as before.\n\n${lines.join("\n")}\n\n` +
    `This exemption is narrow and stays that way: it applies ONLY to the exact reasoning cited above for each ` +
    `item, never to an item you find merely difficult or didn't get to -- that is an ordinary unmet criterion and ` +
    `still FAILs the card like any other. If a listed item also bundles a clause independent of the cited reason ` +
    `(part satisfiable, part not), judge that other clause normally and say so explicitly -- do not wave the whole ` +
    `item through untouched.${allImpossibleNote}`
  );
}

/**
 * Builds the prompt handed to `claude -p` for the reviewer's VALIDATION run:
 * task identity, the reviewer's own agent definition, whichever rules match
 * the diff's actually-changed paths, an explicit routed-verification section
 * when the diff matches a code-enforced route (tasks/** -> backlog
 * validator + planner diff guard, tools/board/** -> board suite, a Python
 * package root -> a per-package python-verify step (venv + pip install +
 * pytest + ruff), server/** or shared/** -> server-db-verify (live-Postgres
 * ctest run, fail-closed if the DB-gated tests skip or never register --
 * see verifyRouter.js), a task-driven (not diff-driven) deliverable-check
 * route when the card's own `deliverable_type` is "artifact" (see
 * resolveDeliverableRoute), an explicit acceptance-criteria audit section
 * (buildAcceptanceCriteriaSection -- every criterion in the card's own
 * `## Acceptance` list must be individually confirmed with evidence, green
 * tests are not sufficient, and a card with no parseable Acceptance section
 * is itself a FAIL), a structurally-unsatisfiable-items section when any
 * criterion is impossible for the agent that ran the implementer phase to
 * have ever satisfied (buildStructuralUnsatisfiabilitySection, T-0409 --
 * omitted entirely for an ordinary card), the task body verbatim, and the
 * required machine-readable verdict format. The routed section also spells out that
 * these commands must actually be run, not inferred from reading the diff
 * -- an unrun check is a FAIL, not an "unverified" pass. This closes the
 * T-0136 gap: an uploader CLI shipped with fully mocked tests, ruff+pytest
 * green, and the card's own acceptance checkbox never got checked because
 * nothing in VALIDATION at the time evaluated acceptance criteria or
 * artifact existence directly, only whether the surrounding code compiled
 * and had (mocked) coverage. The verdict footer additionally forbids
 * AskUserQuestion outright (this run is unattended -- a question dead-ends
 * it with no verdict, and the card ends up silently `blocked` instead of
 * correctly `FAIL`ed) and requires that a denied command or unavailable
 * tool be reported as an explicit FAIL naming what was denied, never an
 * empty or missing verdict.
 */
export function buildReviewerPrompt({
  task,
  agentDef,
  rules = [],
  changedPaths = [],
  baseBranch = "develop",
  implementerAgent,
  taskStoreKind = "fs",
  frozenAcceptance,
  developMerge
}) {
  if (!task || typeof task.body !== "string") {
    throw new Error("buildReviewerPrompt requires a task with a body");
  }
  const effectiveImplementerAgent = implementerAgent ?? task.agent ?? "generic";

  const sections = [];
  sections.push(`# Agent Runner Validation ${task.id}: ${task.title}`);
  sections.push(
    `You are the "reviewer" agent for the assembled project, running the VALIDATION gate for a card an implementer agent just finished.`
  );

  if (agentDef) {
    sections.push(`## Your agent definition (${agentDef.name})\n\n${agentDef.body.trim()}`);
  }

  for (const rule of rules) {
    sections.push(`## Rule: ${rule.name}\n\n${rule.body.trim()}`);
  }

  if (developMerge?.ref) {
    // T-0508: the branch under review already contains develop, merged just before this review.
    sections.push(
      `## Base of this review\n\nThe orchestrator merged \`${developMerge.ref}\`${developMerge.commit ? ` (at \`${developMerge.commit}\`)` : ""} into this branch before your review started, so the code you test is the branch together with current develop -- the same combination a pull request is tested as. The card's own changes are \`git diff ${developMerge.ref}...HEAD\`; changes from develop are not the card's work. Do not FAIL the card for them, and do not judge the diff or the acceptance criteria by them. If the combination is red (a failure that only appears together with what develop brought in), that is a FAIL: say which develop change interacts with the card's work.`
    );
  }

  const requiredVerification = buildRequiredVerificationSection(changedPaths, baseBranch, task);
  if (requiredVerification) {
    sections.push(requiredVerification);
  }

  sections.push(buildAcceptanceCriteriaSection(task, frozenAcceptance));

  const structuralSection = buildStructuralUnsatisfiabilitySection(task, {
    implementerAgent: effectiveImplementerAgent,
    taskStoreKind,
    frozenAcceptance
  });
  if (structuralSection) {
    sections.push(structuralSection);
  }

  sections.push(
    `## Task card ${task.id}\n\n${TASK_BODY_START}\n${escapeTaskBody(task.body)}\n${TASK_BODY_END}`
  );

  sections.push(VERDICT_FOOTER);

  return sections.join("\n\n");
}
