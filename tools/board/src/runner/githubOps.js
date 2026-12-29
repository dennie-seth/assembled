import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

async function gh(args, cwd) {
  return execFileAsync("gh", args, { cwd });
}

function errorText(err) {
  return `${err?.stderr ?? ""}\n${err?.message ?? ""}`;
}

// Matched first: an "already exists" response means a PR is already open for this branch --
// idempotent success, not a failure, and never worth retrying.
const ALREADY_EXISTS_RE = /pull request already exists/i;

// GitHub-side blips worth retrying: 5xx responses (the 2026-08-17 GraphQL outage that motivated
// this file was a bare "HTTP 503 ... api.github.com/graphql"), "no server currently available"
// (the GraphQL backend's own wording for the same kind of outage), and secondary/abuse rate
// limiting (which resolves on its own after a short wait). Deliberately does NOT match on a bare
// "403" -- that's also used for plain permission-denied responses, which are terminal.
const TRANSIENT_RE =
  /\bHTTP\s*(500|502|503|504)\b|(?:^|\D)(500|502|503|504)(?:\D|$)|no server is currently available|secondary rate limit|abuse detection|rate limit exceeded/i;

/**
 * Classifies a `gh` CLI failure so the caller can decide whether to retry:
 * - "already-exists": a PR for this branch is already open -- treat as success, look it up.
 * - "transient": a GitHub-side blip (5xx, GraphQL outage, rate limiting) -- worth retrying,
 *   or falling back from GraphQL (`gh pr create`) to the REST API if it keeps failing.
 * - "terminal": auth or validation failure -- retrying (or falling back to REST, which uses
 *   the same credentials) would just fail the same way again.
 */
export function classifyGhError(err) {
  const text = typeof err === "string" ? err : errorText(err);
  if (ALREADY_EXISTS_RE.test(text)) return "already-exists";
  if (TRANSIENT_RE.test(text)) return "transient";
  return "terminal";
}

function ghError(err) {
  const wrapped = err instanceof Error ? err : new Error(errorText(err));
  wrapped.ghClassification = classifyGhError(err);
  return wrapped;
}

/**
 * Whether the `gh` CLI can open a PR right now: installed AND authenticated.
 * Distinguishes the two so the caller can log an actionable, specific reason.
 */
export async function checkAvailability({ worktreeDir }) {
  try {
    await gh(["--version"], worktreeDir);
  } catch {
    return { available: false, reason: "not-installed" };
  }
  try {
    await gh(["auth", "status"], worktreeDir);
  } catch {
    return { available: false, reason: "not-authenticated" };
  }
  return { available: true, reason: null };
}

/**
 * True when a `gh pr view --json url,state,headRefName` result is actually a live PR for
 * `branch`: open, and its head is this branch (not just whatever PR gh happened to associate
 * with the branch name). See findExistingPr's docstring for why both checks matter.
 */
function isLivePr(pr, branch) {
  return typeof pr?.url === "string" && pr.state === "OPEN" && pr.headRefName === branch;
}

/**
 * URL of an already-open PR for `branch`, or null if none is live. `gh pr view <branch>` returns
 * whatever PR gh associates with the branch *regardless of state* -- a PR closed weeks ago (or
 * merged, or belonging to a different head branch gh happened to match) comes back with a real
 * url just like a currently-open one. Reusing that url produces a dead link: the card reports
 * success with a PR reference nobody can review (T-0287, PR #271 on T-0243). So every result is
 * checked for `state === "OPEN"` and a matching `headRefName` before its url is trusted; a
 * closed/merged/mismatched PR is treated exactly like no PR at all, and the caller opens a fresh
 * one.
 *
 * `gh pr view` goes through GraphQL: if it fails transiently (GraphQL down, per the 2026-08-17
 * incident) that's not proof no PR exists, so this falls back to the REST listing instead of
 * reporting a false negative. A genuine "not found" (or any other terminal failure) still just
 * returns null, unchanged from before.
 */
export async function findExistingPr({ worktreeDir, branch }) {
  try {
    const { stdout } = await gh(["pr", "view", branch, "--json", "url,state,headRefName"], worktreeDir);
    const data = JSON.parse(stdout);
    return isLivePr(data, branch) ? data.url : null;
  } catch (err) {
    if (classifyGhError(err) === "transient") {
      return findExistingPrRest({ worktreeDir, branch });
    }
    return null;
  }
}

/** REST-API equivalent of findExistingPr, used when GraphQL (`gh pr view`) is unavailable. */
export async function findExistingPrRest({ worktreeDir, branch }) {
  try {
    const { stdout } = await gh(["api", "--method", "GET", "repos/{owner}/{repo}/pulls", "-f", "state=open"], worktreeDir);
    const prs = JSON.parse(stdout);
    const match = Array.isArray(prs) ? prs.find((pr) => pr?.head?.ref === branch) : null;
    return match?.html_url ?? null;
  } catch {
    return null;
  }
}

/**
 * Opens a PR for `head` -> `base` via `gh pr create` (GraphQL) and returns its URL. A single
 * attempt -- no retry here, since retry policy (how many attempts, backoff, when to fall back to
 * REST) is the orchestrator's call, not this transport-level function's. Failures are thrown
 * with `.ghClassification` attached (see classifyGhError) so the caller can decide what to do.
 */
export async function createPr({ worktreeDir, base, head, title, body }) {
  try {
    const { stdout } = await gh(
      ["pr", "create", "--base", base, "--head", head, "--title", title, "--body", body],
      worktreeDir
    );
    const match = stdout.match(/https:\/\/\S+/);
    return match ? match[0] : stdout.trim();
  } catch (err) {
    throw ghError(err);
  }
}

/**
 * Current state of a PR, read directly from its URL (never a branch) -- T-0458's merge
 * reconciler calls this with `task.pr`, which is always a full URL (see `_handlePass` in
 * runOrchestrator.js), not a branch name. Deliberately does NOT take a branch: by the time a
 * card reaches `review`, `_handlePass` has already called `removeWorktree` on its feature
 * worktree, so there is no checked-out branch left to ask about -- `gh pr view <url>` only needs
 * *some* directory inside this repo's own git checkout to resolve `{owner}/{repo}` from the
 * remote, which is what `worktreeDir` (the main checkout) supplies here.
 *
 * Returns the parsed `{state, url, headRefName, number}` object as-is -- `state` is exactly
 * "OPEN" | "CLOSED" | "MERGED" per GitHub's own enum, so a PR closed without merging reads
 * "CLOSED", never "MERGED", regardless of whether it carried a merge commit. Throws (classified
 * via ghError, see classifyGhError) on any failure -- a missing/renamed PR, an auth problem, a
 * transient GitHub-side blip -- so the caller decides how to treat "could not be read" rather
 * than this function guessing a state on its behalf.
 */
export async function getPrState({ worktreeDir, prUrl }) {
  try {
    const { stdout } = await gh(["pr", "view", prUrl, "--json", "state,url,headRefName,number"], worktreeDir);
    return JSON.parse(stdout);
  } catch (err) {
    throw ghError(err);
  }
}

function prNumber(prUrl) {
  const m = String(prUrl).match(/\/pull\/(\d+)/);
  if (!m) throw new Error(`not a pull request address: ${prUrl}`);
  return m[1];
}

/** Current description of a PR, read over the REST API (T-0501). Throws a classified error. */
export async function getPrBody({ worktreeDir, prUrl }) {
  try {
    const { stdout } = await gh(
      ["api", "--method", "GET", `repos/{owner}/{repo}/pulls/${prNumber(prUrl)}`],
      worktreeDir
    );
    return JSON.parse(stdout).body ?? "";
  } catch (err) {
    throw ghError(err);
  }
}

/**
 * Replaces a PR description over the REST API. `gh pr edit` fails on this repository, so this is
 * `gh api --method PATCH` (T-0501). Touches the description only. The text is passed as one
 * argument; above about 128 KiB the call fails on Linux, the failure is logged by the caller,
 * and the old description stays.
 */
export async function updatePrBody({ worktreeDir, prUrl, body }) {
  try {
    await gh(
      ["api", "--method", "PATCH", `repos/{owner}/{repo}/pulls/${prNumber(prUrl)}`, "-f", `body=${body}`],
      worktreeDir
    );
  } catch (err) {
    throw ghError(err);
  }
}

/**
 * REST-API fallback for createPr, used when `gh pr create` (GraphQL) keeps failing transiently.
 * REST stayed available during the 2026-08-17 GraphQL-only outage that motivated this. Uses gh's
 * `{owner}/{repo}` placeholder expansion (resolved from the worktree's own git remote) rather
 * than a separate lookup call. Same single-attempt, classified-error contract as createPr.
 */
export async function createPrRest({ worktreeDir, base, head, title, body }) {
  try {
    const { stdout } = await gh(
      [
        "api",
        "--method",
        "POST",
        "repos/{owner}/{repo}/pulls",
        "-f",
        `title=${title}`,
        "-f",
        `head=${head}`,
        "-f",
        `base=${base}`,
        "-f",
        `body=${body}`
      ],
      worktreeDir
    );
    const data = JSON.parse(stdout);
    return data.html_url;
  } catch (err) {
    throw ghError(err);
  }
}
