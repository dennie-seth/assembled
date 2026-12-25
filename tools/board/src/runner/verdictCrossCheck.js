import { resolveVerifyRoutes, resolveDeliverableRoute } from "./verifyRouter.js";
import { checkClaudeDirWriteGuard } from "../lib/claudeDirWriteGuard.js";

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const ANSI_RE = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "g");
const VITEST_TOTALS_RE = /^(?:\d+[:-])?\s*Tests\s+(?:(\d+) failed\b)?[^\n]*$/gm;
const ESLINT_TOTALS_RE = /\u2716 \d+ problems? \((\d+) errors?/g;
const PIPED_RE = /[^|]\|[^|]/;
const BACKGROUND_ID_RE = /running in (?:the )?background with ID: ([\w-]+)/i;

function resultText(content) {
  if (typeof content === "string") return content.replace(ANSI_RE, "");
  if (!Array.isArray(content)) return "";
  return content.map((part) => (typeof part?.text === "string" ? part.text : "")).join("\n").replace(ANSI_RE, "");
}

/**
 * Whether vitest's or eslint's own closing totals report failures: `true`/`false`, or `null` when
 * the text has no totals. The exit code alone can't answer this for `npx vitest run | tail -40`
 * (it is `tail`'s) or for a backgrounded run (it is the launch's), and reviewers run the suite in
 * one of those two ways most of the time.
 */
function totalsShowFailure(command, text) {
  const totals = [];
  if (/\bvitest\b|\bnpm\s+(run\s+)?test\b/.test(command)) totals.push(...text.matchAll(VITEST_TOTALS_RE));
  if (/\beslint\b/.test(command)) totals.push(...text.matchAll(ESLINT_TOTALS_RE));
  if (totals.length === 0) return null;
  return totals.some((match) => Number(match[1] ?? 0) > 0);
}

/**
 * Pairs every Bash `tool_use` the reviewer issued with its `tool_result`, so each executed
 * command can be graded pass/fail. Correlates by `tool_use_id` the same way `runEvents.js`'s
 * `toolNamesById` map does -- stream-json only carries the tool name on the `tool_use` block,
 * not on the `tool_result` that answers it. Non-Bash tool_use/tool_result pairs are ignored:
 * only Bash is a "did the reviewer actually run the required command" signal.
 */
function extractBashInvocations(events) {
  const bashCommandsById = new Map();
  const toolInputsById = new Map();
  const backgroundRuns = new Map();
  const invocations = [];

  for (const event of events ?? []) {
    if (event?.type === "assistant" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === "tool_use" && typeof block.id === "string") {
          toolInputsById.set(block.id, JSON.stringify(block.input ?? {}));
        }
        if (block?.type === "tool_use" && block.name === "Bash" && typeof block.id === "string") {
          const command = typeof block.input?.command === "string" ? block.input.command : "";
          bashCommandsById.set(block.id, command);
        }
      }
    }
    if (event?.type === "user" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
          const text = resultText(block.content);
          // Output of an earlier background run, collected by any tool (cat, Read, BashOutput):
          // the call names the run's id, so its totals settle that run, not this one.
          for (const [backgroundId, run] of backgroundRuns) {
            if (!toolInputsById.get(block.tool_use_id)?.includes(backgroundId)) continue;
            const failed = totalsShowFailure(run.command, text);
            if (failed !== null) Object.assign(run, { ok: !failed, showedFailures: failed, confirmed: true });
          }
          const command = bashCommandsById.get(block.tool_use_id);
          if (command === undefined) continue;
          // `is_error` is the CLI's own verdict on the Bash call: false only when the command
          // exited 0. A `timeout`-killed command (see verifyRouter.js's client-godot-verify
          // route) exits non-zero from `timeout` itself, so it lands here as `ok: false` too --
          // no separate "killed" bookkeeping needed, it's already indistinguishable from any
          // other nonzero exit for grading purposes.
          const failed = totalsShowFailure(command, text);
          const backgroundId = BACKGROUND_ID_RE.exec(text)?.[1];
          const invocation = {
            command,
            ok: block.is_error !== true && failed !== true,
            showedFailures: failed === true,
            // False when neither the exit code nor any totals say how the run went.
            confirmed: failed !== null || (!backgroundId && !PIPED_RE.test(command))
          };
          invocations.push(invocation);
          if (backgroundId) backgroundRuns.set(backgroundId, invocation);
        }
      }
    }
  }

  return invocations;
}

/**
 * Required-fragment groups per route: every regex in a group must match a single Bash command
 * for that group to count as "ran"; every group in the list must be satisfied (by some command,
 * not necessarily the same one) for the route as a whole to count as run. Matches on the
 * distinguishing script path / binary / target of the route's generated command rather than the
 * full string, so equivalent forms (different cwd prefix, `npm run test` vs `npm test`, extra
 * flags) still count -- see verdictCrossCheck.test.js's "equivalent forms" cases. `board-suite`
 * is the one route that bundles two independently-runnable checks (test suite + lint) under a
 * single id, so it gets two groups instead of one.
 */
function requirementGroupsForRoute(route) {
  if (route.id === "backlog-validate") {
    return [[/tools\/board\/scripts\/validateBacklog\.js/]];
  }
  if (route.id === "planner-diff-guard") {
    return [[/tools\/board\/scripts\/checkPlannerDiffGuard\.js/]];
  }
  if (route.id === "board-suite") {
    return [[/\bnpm\s+(run\s+)?test\b|\bnpx\s+vitest\b/], [/\beslint\b/]];
  }
  if (route.id === "server-db-verify") {
    return [[/\bctest\b/, /--output-on-failure\b/]];
  }
  if (route.id.startsWith("python-verify:")) {
    // Two independent groups, not one group requiring both regexes on the same command line.
    // The Bash tool's shell persists cwd across calls within a session (like any interactive
    // shell), so a reviewer who `cd`s into pkgDir once and then pokes around (ls, cat
    // pyproject.toml, python3 --version) before running a bare `pytest` is following completely
    // normal, expected shell usage -- that `pytest` invocation's command text never repeats
    // pkgDir. The old single-group-with-both-regexes shape scored that as "not_run" even though
    // pytest genuinely ran against the right package, and was actively hostile to a reviewer who
    // tried to recover by re-cd'ing: from inside pkgDir, re-issuing the router's own relative
    // `cd ${pkgDir} && ...` command hunts for a nonexistent nested pkgDir/pkgDir and fails with
    // "No such file or directory" (observed live blocking T-0203 3 runs in a row post-#214).
    // Splitting into two groups -- pytest ran successfully *somewhere*, and pkgDir was
    // referenced in *some* command -- keeps the original disambiguation signal (proves the
    // reviewer was actually in/near this package, not just running an unrelated pytest) without
    // requiring both facts to land on one command line. Mirrors board-suite's existing
    // independent-groups shape above.
    const pkgDir = route.id.slice("python-verify:".length);
    return [[/\bpytest\b/], [new RegExp(escapeRegExp(pkgDir))]];
  }
  if (route.id.startsWith("client-godot-verify:")) {
    const testPath = route.id.slice("client-godot-verify:".length);
    const fileName = testPath.split("/").pop();
    return [[/\bgodot\b/, /--headless\b/, new RegExp(escapeRegExp(fileName))]];
  }
  if (route.id === "deliverable-check") {
    // Extract the task id from the token right after `checkDeliverable.js` specifically --
    // not the command's last token -- because a diff-triggered route (see
    // verifyRouter.js's resolveDeliverableRoute) appends a trailing `--require-artifact`
    // flag, which `.pop()` would wrongly capture as "the task id" and make this check
    // task-id-agnostic (any checkDeliverable.js invocation would satisfy it).
    const match = /checkDeliverable\.js\s+(\S+)/.exec(route.command);
    const taskId = match?.[1] ?? "";
    return [[/checkDeliverable\.js/, new RegExp(escapeRegExp(taskId))]];
  }
  // Unknown future route id: fall back to matching on the command's first token (the binary/
  // interpreter) rather than silently treating it as satisfied.
  return [[new RegExp(escapeRegExp(route.command.trim().split(/\s+/)[0] ?? ""))]];
}

/** For `board-suite`, which of its two halves never ran, so the next round knows what was missed. */
function missingHalf(route, invocations) {
  if (route.id !== "board-suite") return "";
  const names = ["npx vitest run", "npx eslint ."];
  const missing = requirementGroupsForRoute(route)
    .map((group, index) => (invocations.some((inv) => group.every((re) => re.test(inv.command))) ? null : names[index]))
    .filter(Boolean);
  return missing.length === 1 ? ` (missing: \`${missing[0]}\`)` : "";
}

/** `"passed"` | `"failed"` | `"not_run"` for one route against the reviewer's actual Bash invocations. */
function evaluateRoute(route, invocations) {
  let anyGroupFailed = false;
  for (const group of requirementGroupsForRoute(route)) {
    const matches = invocations.filter((inv) => group.every((re) => re.test(inv.command)));
    if (matches.length === 0) {
      return "not_run";
    }
    // Any matching invocation wins -- if any pass, the group is satisfied. This covers both the
    // retry case (first run flaky, second clean) and the equivalent-command case (npx vitest
    // passed, later npm test permission-denied): a subsequent blocked attempt doesn't erase a
    // prior passing run of an equivalent command.
    // The exception: a run whose outcome nobody saw (totals cut off by `tail`, background output
    // never read) can't outvote one that visibly printed failures.
    const showedFailures = matches.some((inv) => inv.showedFailures);
    if (!matches.some((inv) => inv.ok && (inv.confirmed || !showedFailures))) {
      anyGroupFailed = true;
    }
  }
  return anyGroupFailed ? "failed" : "passed";
}

/**
 * Harness-side authority over the reviewer's self-reported verdict: never trusts free-text PASS
 * claims alone. Recomputes the same required verify routes `reviewerPrompt.js` told the reviewer
 * to run (`resolveVerifyRoutes` + `resolveDeliverableRoute`, over the same `changedPaths`/`task`/
 * `baseBranch` the prompt builder used) and cross-checks each one against the reviewer's actual
 * Bash `tool_use`/`tool_result` events. A self-reported PASS is downgraded to FAIL if any required
 * route was never run, exited non-zero, or was killed (e.g. by verifyRouter.js's `timeout` wrapper
 * on client-godot-verify) -- fail closed, per the #183 lesson that a confused/non-compliant
 * reviewer can claim PASS without ever having run the check. A self-reported FAIL is always left
 * as FAIL: the cross-check only ever downgrades, never upgrades. When there are no required
 * routes for this diff (nothing under a code-enforced prefix, the task isn't
 * `deliverable_type: "artifact"`, and the diff doesn't touch a known artifact-producing path
 * either -- see `resolveDeliverableRoute`'s diff-triggered backstop), the reviewer's verdict
 * passes through unchanged -- there is nothing here for the harness to verify independently.
 */
export function crossCheckVerdict({ verdict, events, changedPaths = [], task, baseBranch = "develop" }) {
  if (!verdict || verdict.verdict !== "PASS") {
    return verdict;
  }

  // T-0411: this function is only ever invoked from runOrchestrator.js's own review pipeline, on
  // a run the orchestrator itself launched -- see claudeDirWriteGuard.js's header for why that
  // makes "board-run" provenance here a structural fact rather than something a run could spoof.
  // Checked before (and independent of) the required-routes logic below: a .claude/ write must
  // fail the run even when the diff triggers no other required verify route at all.
  const claudeDirGuard = checkClaudeDirWriteGuard({ changedPaths, branchOrigin: "board-run" });
  if (!claudeDirGuard.ok) {
    const files = claudeDirGuard.violations.map((v) => v.file).join(", ");
    return {
      verdict: "FAIL",
      notes:
        `Self-reported PASS downgraded by harness verdict cross-check: this run's diff writes ` +
        `under .claude/ (${files}) -- a board-run branch must never do that (T-0411); the ` +
        `sanctioned route is a human applying the change directly, out-of-band. ` +
        `Reviewer's own notes: ${verdict.notes}`,
      downgraded: true,
      claudeDirViolations: claudeDirGuard.violations
    };
  }

  const routes = [...resolveVerifyRoutes(changedPaths, { baseBranch })];
  const deliverableRoute = resolveDeliverableRoute(task, changedPaths);
  if (deliverableRoute) {
    routes.push(deliverableRoute);
  }
  if (routes.length === 0) {
    return verdict;
  }

  const invocations = extractBashInvocations(events);
  const failures = [];
  for (const route of routes) {
    const status = evaluateRoute(route, invocations);
    if (status !== "passed") {
      failures.push({ route, status });
    }
  }

  if (failures.length === 0) {
    return verdict;
  }

  const reasons = failures.map(({ route, status }) =>
    status === "not_run"
      ? `required command for "${route.label}" (\`${route.command}\`) was not run${missingHalf(route, invocations)}`
      : `required command for "${route.label}" (\`${route.command}\`) ran but exited non-zero (or was killed)`
  );

  return {
    verdict: "FAIL",
    notes:
      `Self-reported PASS downgraded by harness verdict cross-check: ${reasons.join("; ")}. ` +
      `Reviewer's own notes: ${verdict.notes}`,
    downgraded: true,
    crossCheckFailures: failures.map(({ route, status }) => ({
      id: route.id,
      label: route.label,
      command: route.command,
      status
    }))
  };
}
