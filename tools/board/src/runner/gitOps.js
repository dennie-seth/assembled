import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import path from "node:path";
import { schedulePush } from "./autoPush.js";
import {
  artifactCacheRootFor,
  artifactPreservationEnabledFromEnv,
  preserveArtifacts,
  restoreArtifacts
} from "./artifactPreservation.js";

const execFileAsync = promisify(execFile);

async function git(args, cwd, { timeoutMs } = {}) {
  try {
    return await execFileAsync("git", args, timeoutMs ? { cwd, timeout: timeoutMs, killSignal: "SIGKILL" } : { cwd });
  } catch (err) {
    if (timeoutMs && err.killed) throw new Error(`git ${args.join(" ")} timed out after ${timeoutMs}ms`);
    throw new Error(`git ${args.join(" ")} failed: ${err.stderr || err.message}`);
  }
}

async function pathExists(target) {
  try {
    await fs.stat(target);
    return true;
  } catch {
    return false;
  }
}

async function branchExists({ repoRoot, branch }) {
  try {
    await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repoRoot);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `branch` holds a commit of its own: one in neither the local `baseBranch` nor
 * `origin/<baseBranch>` (T-0508). A commit that exists only on the local develop is not the card's work.
 */
async function branchHasUniqueCommits({ repoRoot, branch, baseBranch }) {
  const not = [baseBranch];
  if (await revParse({ repoRoot, ref: `refs/remotes/origin/${baseBranch}` })) not.push(`origin/${baseBranch}`);
  const { stdout } = await git(["rev-list", branch, "--not", ...not], repoRoot);
  return stdout.trim().length > 0;
}

/** Default preservation cache for a card worktree: `<its worktrees dir>/.artifact-cache`. */
function defaultArtifactCacheRoot(worktreeDir) {
  return artifactCacheRootFor({ worktreesDir: path.dirname(worktreeDir) });
}

/**
 * Moves a card's resumable, untracked artifacts out of the way of an imminent
 * `git worktree remove --force`, which deletes the *entire* directory -- untracked and ignored
 * files included -- and so, before this existed, destroyed everything a run had generated but not
 * committed. `addWorktree` puts them back into the fresh checkout (see `restorePreservedArtifacts`).
 *
 * Deliberately non-throwing. Preservation is an optimisation on top of a reclaim that has to
 * happen either way: a failure here degrades to exactly the previous behaviour (artifacts lost)
 * rather than blocking the run that needed the worktree.
 */
async function preserveArtifactsBeforeRemoval({ worktreeDir, artifactCacheRoot }) {
  if (!artifactPreservationEnabledFromEnv()) return;
  try {
    const { preserved } = await preserveArtifacts({
      worktreeDir,
      cacheRoot: artifactCacheRoot ?? defaultArtifactCacheRoot(worktreeDir)
    });
    if (preserved.length > 0) {
      console.log(
        `Board: preserved ${preserved.length} untracked artifact file(s) from ${worktreeDir} across worktree removal`
      );
    }
  } catch (err) {
    console.warn(`Board: could not preserve untracked artifacts from ${worktreeDir}: ${err.message}`);
  }
}

/** Counterpart to `preserveArtifactsBeforeRemoval`, run once the fresh worktree exists. Non-throwing for the same reason. */
async function restorePreservedArtifacts({ worktreeDir, artifactCacheRoot }) {
  if (!artifactPreservationEnabledFromEnv()) return;
  try {
    const { restored, skippedTracked } = await restoreArtifacts({
      worktreeDir,
      cacheRoot: artifactCacheRoot ?? defaultArtifactCacheRoot(worktreeDir)
    });
    if (restored.length > 0) {
      console.log(`Board: restored ${restored.length} preserved artifact file(s) into ${worktreeDir}`);
    }
    if (skippedTracked.length > 0) {
      console.warn(
        `Board: left ${skippedTracked.length} preserved path(s) out of ${worktreeDir} -- the fresh checkout tracks them: ${skippedTracked.join(", ")}`
      );
    }
  } catch (err) {
    console.warn(`Board: could not restore preserved artifacts into ${worktreeDir}: ${err.message}`);
  }
}

/**
 * A dead/killed run -- or a card sent back for another pass after review -- can leave
 * `feature/T-XXXX` (and its worktree) behind, which makes every future addWorktree() for
 * that card fail on "branch already exists". A leftover branch with no commits beyond
 * baseBranch -- whether it never diverged or has since been merged -- is safe to discard
 * and retry fresh. One with real unique commits is real work (see T-0111): rather than
 * destroying it, reattach a worktree to the existing branch so the run continues on top of
 * it instead of starting over.
 */
async function reclaimOrDetectExisting({ repoRoot, worktreeDir, branch, baseBranch, artifactCacheRoot }) {
  if (!(await branchExists({ repoRoot, branch }))) {
    return false;
  }
  if (await pathExists(worktreeDir)) {
    // Must happen before the removal, not after: `remove --force` deletes the whole directory,
    // untracked and ignored files and all. T-0248 lost ~86 minutes of LoRA training here, its
    // per-epoch `--save_state` checkpoint dirs going down with the worktree so the re-run's
    // `find_resume_state` had nothing to resume from and retrained from step 0.
    await preserveArtifactsBeforeRemoval({ worktreeDir, artifactCacheRoot });
    try {
      await git(["worktree", "remove", "--force", worktreeDir], repoRoot);
    } catch {
      // administrative entry may already be broken (e.g. dir removed out-of-band); prune below clears it
    }
    await git(["worktree", "prune"], repoRoot);
  }
  if (!(await branchHasUniqueCommits({ repoRoot, branch, baseBranch }))) {
    await git(["branch", "-D", branch], repoRoot);
    return false;
  }
  return true;
}

async function revParse({ repoRoot, ref }) {
  try {
    const { stdout } = await git(["rev-parse", "--verify", "--quiet", ref], repoRoot);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** The branch repoRoot itself has checked out, or null when it is on a detached HEAD. */
async function currentBranch({ repoRoot }) {
  try {
    const { stdout } = await git(["symbolic-ref", "--quiet", "--short", "HEAD"], repoRoot);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * Whether some worktree *other than repoRoot* has `branch` checked out. Moving a ref out from
 * under a checked-out worktree desyncs its index against HEAD, so that case is reported rather
 * than forced.
 */
async function branchCheckedOutElsewhere({ repoRoot, branch }) {
  const { stdout } = await git(["worktree", "list", "--porcelain"], repoRoot);
  return stdout.split(/\n\s*\n/).some((entry) => {
    const dir = /^worktree (.*)$/m.exec(entry)?.[1];
    const head = /^branch (.*)$/m.exec(entry)?.[1];
    return head === `refs/heads/${branch}` && dir && path.resolve(dir) !== path.resolve(repoRoot);
  });
}

/**
 * Fast-forwards repoRoot's local `<branch>` ref to origin's, so that whatever is cut from it
 * next is the code that is actually deployed.
 *
 * Why this is needed at all: `addWorktree` cuts every card branch from the *local* `develop`
 * ref, and nothing in the board reliably advances that ref. `pullDevelop` and `mergeNoFF` both
 * act on repoRoot's *checked-out* branch, and `isBehindOrigin` compares `HEAD..origin/develop`
 * -- so a repoRoot parked on any other branch (a deploy or a hotfix left on `fix/...`, say)
 * keeps reporting "up to date" while `refs/heads/develop` silently stays wherever it was.
 *
 * That is not hypothetical. On 2026-08-23 the live board started T-0218 five minutes after PR
 * #240 merged: repoRoot's checkout was at #240's code -- so the runner read #240's agent
 * definitions and emitted its grants -- while `develop` was still at PR #221 from two days
 * earlier. #240 had replaced the `assets`/`audio` blanket `Bash(curl:*)` with
 * `Bash(node tools/board/scripts/agentCurl.js:*)`, and the worktree cut from the frozen ref did
 * not contain that file: "Cannot find module .../worktrees/T-0218/tools/board/scripts/
 * agentCurl.js". The card had no HTTP client at all and burned all five auto-retries reporting
 * ComfyUI unreachable.
 *
 * Deliberately non-throwing. A fetch failure (offline, no origin, a fixture repo with no
 * remote) degrades to "cut from whatever the local ref is" -- exactly the previous behaviour --
 * rather than stopping every run on the board. Divergence is likewise reported, never resolved:
 * merging is `pullDevelop`'s job, and doing it silently here could rewrite work.
 *
 * @returns {Promise<{status: "current"|"fast-forwarded"|"created"|"diverged"|"checked-out-elsewhere"|"unavailable",
 *                    before: string|null, after: string|null, reason: string|null}>}
 */
export async function syncBaseBranch({ repoRoot, branch = "develop" }) {
  const before = await revParse({ repoRoot, ref: `refs/heads/${branch}` });
  const unchanged = (status, reason) => ({ status, before, after: before, reason });

  try {
    await git(["fetch", "origin", branch], repoRoot);
  } catch (err) {
    return unchanged("unavailable", `fetch failed: ${err.message}`);
  }

  const originSha = await revParse({ repoRoot, ref: `refs/remotes/origin/${branch}` });
  if (!originSha) {
    return unchanged("unavailable", `origin/${branch} could not be resolved after fetch`);
  }
  if (before === originSha) {
    return { status: "current", before, after: originSha, reason: null };
  }

  if (before !== null) {
    const { stdout } = await git(
      ["rev-list", "--count", `${originSha}..refs/heads/${branch}`],
      repoRoot
    );
    if (Number(stdout.trim()) > 0) {
      return unchanged(
        "diverged",
        `local ${branch} has commits origin/${branch} does not; leaving it for pullDevelop to reconcile`
      );
    }
  }

  if ((await currentBranch({ repoRoot })) === branch) {
    try {
      await git(["merge", "--ff-only", `origin/${branch}`], repoRoot);
    } catch (err) {
      return unchanged("unavailable", `fast-forward of checked-out ${branch} failed: ${err.message}`);
    }
  } else if (await branchCheckedOutElsewhere({ repoRoot, branch })) {
    return unchanged(
      "checked-out-elsewhere",
      `${branch} is checked out in another worktree; not moving its ref`
    );
  } else {
    await git(["update-ref", `refs/heads/${branch}`, originSha], repoRoot);
  }

  return {
    status: before === null ? "created" : "fast-forwarded",
    before,
    after: originSha,
    reason: null
  };
}

/**
 * Creates a worktree for a card. If `branch` already exists with unique commits ahead of
 * baseBranch (a card being continued after review, or a resumed crashed run), reattaches a
 * worktree to that existing branch instead of cutting a fresh one -- returns `{ reused: true }`
 * so the caller can prompt the implementer to fix outstanding issues rather than start over.
 * Otherwise cuts a new branch from baseBranch as before -- returns `{ reused: false }`.
 *
 * baseBranch is fast-forwarded to origin first (see `syncBaseBranch`); the resulting
 * `{ baseSync }` says whether that succeeded, so a run cut from a lagging base is at least
 * visible rather than silent.
 *
 * Untracked/ignored artifacts a previous run left in this card's worktree -- LoRA training
 * checkpoints above all -- are carried across the reclaim and restored into the fresh checkout,
 * so a re-run resumes from them instead of regenerating them (see `artifactPreservation.js`, and
 * `restorePreservedArtifacts` for the rule that a tracked file in the new tree always wins).
 * `artifactCacheRoot` overrides where they are parked; it defaults to a `.artifact-cache` dir
 * alongside the card worktrees.
 */
export async function addWorktree({ repoRoot, worktreeDir, branch, baseBranch = "develop", artifactCacheRoot }) {
  const baseSync = await syncBaseBranch({ repoRoot, branch: baseBranch });
  if (baseSync.status !== "current" && baseSync.status !== "fast-forwarded" && baseSync.status !== "created") {
    // Not fatal -- the worktree is still cut, just from a base that may lag origin. Loud,
    // because a card silently running against stale code is what T-0218 spent five attempts on.
    console.warn(
      `Board: ${baseBranch} was not synced to origin before cutting ${branch} (${baseSync.status}): ${baseSync.reason}`
    );
  }
  const reused = await reclaimOrDetectExisting({ repoRoot, worktreeDir, branch, baseBranch, artifactCacheRoot });
  if (reused) {
    await git(["worktree", "add", worktreeDir, branch], repoRoot);
  } else {
    // T-0508: cut from origin's develop when there is one -- commits only on the local develop are
    // not the card's work -- and with --no-track, or git makes origin/develop the branch's upstream.
    const start = await resolveBaseRef({ worktreeDir: repoRoot, baseBranch });
    await git(["worktree", "add", "--no-track", "-b", branch, worktreeDir, start], repoRoot);
  }
  await restorePreservedArtifacts({ worktreeDir, artifactCacheRoot });
  return { reused, baseSync };
}

/**
 * Force-removes a worktree, even if it has uncommitted changes. Never deletes the branch.
 *
 * Preserves the card's untracked/ignored artifacts first, for the same reason the reclaim path
 * does: this is the *other* door onto the same wipe. The orchestrator calls this on a PASS (once
 * the branch is pushed and the PR opened) and on a cancel, so without it a card that passed
 * review once and was then re-run would still find its checkpoints gone -- the reclaim would have
 * nothing left to preserve, because this call already deleted them.
 */
export async function removeWorktree({ repoRoot, worktreeDir, artifactCacheRoot }) {
  await preserveArtifactsBeforeRemoval({ worktreeDir, artifactCacheRoot });
  await git(["worktree", "remove", "--force", worktreeDir], repoRoot);
}

export async function hasUncommittedChanges({ worktreeDir }) {
  const { stdout } = await git(["status", "--porcelain"], worktreeDir);
  return stdout.trim().length > 0;
}

/**
 * Stages and commits every change in the worktree. Returns false (no-op) if there's nothing to
 * commit -- the empty-worktree guard that keeps callers (e.g. the orchestrator's post-implementer
 * capture safety net) from ever creating an empty commit. `author`, when given, commits with that
 * identity (via `-c user.name=/-c user.email=`) instead of the ambient git config -- for commits
 * the board tool makes on an agent's behalf, not authored by the agent itself.
 */
export async function commitAll({ worktreeDir, message, author }) {
  if (!(await hasUncommittedChanges({ worktreeDir }))) {
    return false;
  }
  await git(["add", "-A"], worktreeDir);
  const commitArgs = author
    ? ["-c", `user.name=${author.name}`, "-c", `user.email=${author.email}`, "commit", "-m", message]
    : ["commit", "-m", message];
  await git(commitArgs, worktreeDir);
  return true;
}

/**
 * The ref a card's changes are measured against (T-0508): `origin/<baseBranch>` when that
 * remote-tracking ref exists, else `baseBranch` itself. The local `develop` can be older than
 * origin's during a run (the board moves it, not the run), so it must not be the base.
 */
export async function resolveBaseRef({ worktreeDir, baseBranch = "develop" }) {
  try {
    await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseBranch}`], worktreeDir);
    return `origin/${baseBranch}`;
  } catch {
    return baseBranch;
  }
}

/** Full SHA `ref` points at in the worktree's repository; rejects when it does not resolve. */
export async function resolveRef({ worktreeDir, ref }) {
  const { stdout } = await git(["rev-parse", "--verify", `${ref}^{commit}`], worktreeDir);
  return stdout.trim();
}

/** File paths that differ between two commits (`from..to`, a two-dot diff). */
export async function diffNamesBetween({ worktreeDir, from, to }) {
  const { stdout } = await git(["diff", "--name-only", from, to], worktreeDir);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The folder's name in any spelling: on a drive that ignores upper and lower case they are all the same folder. */
const inClaudeDir = (file) => file.toLowerCase().split("/").includes(".claude");

/** An untracked or ignored file that came with an installed package, such as `node_modules/x/.claude/y`. */
const fromPackage = (code, file) => {
  const parts = file.split("/");
  const at = parts.indexOf("node_modules");
  return (code === "??" || code === "!!") && at !== -1 && at < parts.findIndex((part) => part.toLowerCase() === ".claude");
};

/** True when `file` is a regular file in `root` and no folder on the way to it is a link. */
async function isPlainFile(root, file) {
  const parts = file.split("/");
  for (let n = 1; n <= parts.length; n += 1) {
    const stat = await fs.lstat(path.join(root, ...parts.slice(0, n))).catch(() => null);
    if (!(n < parts.length ? stat?.isDirectory() : stat?.isFile())) return false;
  }
  return true;
}

/**
 * Every path named `.claude` (in any spelling) or under a folder of that name that differs from baseBranch in the
 * branch's commits or on disk. Unlike `diffNames` it also sees what never reaches a diff or is
 * listed there under another name: both sides of a rename, names git would quote, untracked and
 * ignored files, and tracked files whose content on disk git does not look at or sees through a
 * filter. Rejects when the worktree is not on `branch`: that branch is what a push publishes.
 * During a merge of develop that is not committed yet, `merging` is the commit being merged: then
 * the folder must be exactly as it is there.
 */
export async function claudeDirChanges({ worktreeDir, baseBranch = "develop", branch, merging }) {
  // Ignored files below node_modules are listed too, so the lists can be far longer than Node's usual limit.
  const ask = (args) => execFileAsync("git", args, { cwd: worktreeDir, maxBuffer: 256 * 1024 * 1024 });
  const run = async (args) => (await ask(args)).stdout;
  const list = async (args) => (await run(args)).split("\0").filter(Boolean);
  const current = (await run(["symbolic-ref", "HEAD"])).trim();
  if (current !== `refs/heads/${branch}`) throw new Error(`the worktree is on ${current}, not on ${branch}`);

  let against = ["--cached", merging];
  if (!merging) {
    // Like resolveBaseRef, but only a ref that does not exist leads to the local base: git lists
    // nothing for it. For one that it can't read it lists nothing either, and complains.
    let ref = `refs/remotes/origin/${baseBranch}`;
    const { stdout: found, stderr: complaint } = await ask(["for-each-ref", "--format=%(refname)", ref]);
    if (complaint) throw new Error(complaint.trim());
    if (found.trim() !== ref) ref = `refs/heads/${baseBranch}`;
    against = [`${(await run(["rev-parse", "--verify", ref])).trim()}...HEAD`];
  }
  const specs = ["--", ":(top,glob,icase)**/.claude", ":(top,glob,icase)**/.claude/**"];
  const committed = await list(["diff", "--no-ext-diff", "--no-renames", "--name-only", "-z", ...against, ...specs]);

  // "XY path"; without renames there is no second path. An ignored folder that is a repository of
  // its own (a build's download) is listed as a whole, whatever the pathspec says.
  const status = ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored=traditional"];
  const onDisk = (await list(["-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", ...status, ...specs]))
    .map((entry) => [entry.slice(0, 2), entry.slice(3)])
    .filter(([code, file]) => inClaudeDir(file) && !fromPackage(code, file) && !(merging && code[1] === " "))
    .map(([, file]) => file);

  // "mode id stage<tab>path": each tracked file must be on disk byte for byte, not behind a link.
  const differing = [];
  for (const entry of await list(["ls-files", "-s", "-z", ...specs])) {
    const [meta, file] = [entry.slice(0, entry.indexOf("\t")), entry.slice(entry.indexOf("\t") + 1)];
    const [mode, id] = meta.split(" ");
    const plain = mode.startsWith("100") && (await isPlainFile(worktreeDir, file));
    const same = plain && (await run(["hash-object", "--no-filters", "--", path.join(worktreeDir, file)])).trim() === id;
    if (!same) differing.push(file);
  }
  return [...new Set([...committed, ...onDisk, ...differing])].sort();
}

/** File paths changed relative to baseBranch (develop; its origin ref when there is one), for reviewer path-rule resolution. */
export async function diffNames({ worktreeDir, baseBranch = "develop" }) {
  const base = await resolveBaseRef({ worktreeDir, baseBranch });
  const { stdout } = await git(["diff", `${base}...HEAD`, "--name-only"], worktreeDir);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * A push that origin refused or could not receive, with the reason worked out (T-0488).
 * `kind` is `"rewritten"` (a commit already on origin is no longer in the local branch),
 * `"moved"` (origin has commits the local branch does not) or `"network"` (origin unreachable).
 * The message always carries the original git output, so callers that match on git's own
 * "[rejected] ... (fetch first)" wording (autoPush.js) keep working.
 */
export class PushRefusedError extends Error {
  constructor({ kind, branch, remoteSha, localSha, worktreeDir, gitOutput, clearlyRejected = false }) {
    const where = `The local branch ${branch} (at ${localSha ?? "unknown"}) and its worktree ${worktreeDir} are untouched, so no work is lost.`;
    // Certain only when origin answered and refused. After a network failure the push may or may
    // not have arrived, so that note says so instead of claiming an outcome (T-0499). When git's
    // own status line shows the push was rejected and only the follow-up fetch failed, the push
    // was refused; only the current remote branch state is unknown (T-0506).
    const refusedUnreachable = kind === "network" && clearlyRejected;
    const policy =
      kind === "network"
        ? refusedUnreachable
          ? "The board does not force-push."
          : "The board does not force-push. It is unknown whether the push arrived."
        : "The board does not force-push; nothing was pushed and origin is unchanged.";
    let lead;
    if (kind === "rewritten") {
      lead =
        `push of ${branch} refused: published history was rewritten. origin/${branch} is at ${remoteSha}, ` +
        `which the local branch ${branch} (at ${localSha}) no longer contains -- a commit already on origin was amended or rebased.`;
    } else if (kind === "moved") {
      lead =
        `push of ${branch} refused: origin has commits the run does not have. origin/${branch} is at ${remoteSha}, ` +
        `local ${branch} is at ${localSha}.`;
    } else if (refusedUnreachable) {
      lead = "Git refused the push. The follow-up fetch could not reach origin, so the current remote branch state is unknown.";
    } else {
      lead = `push of ${branch} failed: origin could not be reached (network failure), so the current state of origin is not known.`;
    }
    super(`${lead} ${policy} ${where}\n${gitOutput ?? ""}`.trimEnd());
    this.name = "PushRefusedError";
    Object.assign(this, { kind, branch, remoteSha, localSha, worktreeDir });
  }
}

const NETWORK_FAILURE = /could not read from remote|could not resolve host|unable to access|does not appear to be a git repository|connection (refused|timed out|reset)|network is unreachable/i;
const REJECTED = /\[rejected\]|non-fast-forward|fetch first|failed to push some refs/i;

/**
 * True when git's own ref status line for `branch` shows `[rejected]` or `[remote rejected]`
 * (a line starting with `!`). A `[rejected]` inside a server message (`remote: ...`) does not
 * count, and neither does the general "failed to push some refs" line (T-0506).
 */
function showsClearRejection(rawMessage, branch) {
  return String(rawMessage)
    .split("\n")
    .some((line) => /^\s*!\s+\[(remote )?rejected\]/.test(line) && line.includes(branch));
}

async function revParseOrNull(ref, cwd) {
  try {
    return (await git(["rev-parse", "--verify", "--quiet", ref], cwd)).stdout.trim();
  } catch {
    return null;
  }
}

/** Works out why a plain push failed. Never changes anything but FETCH_HEAD / remote-tracking refs. */
async function explainPushFailure({ worktreeDir, branch, rawMessage }) {
  const base = { branch, worktreeDir, gitOutput: rawMessage };
  const localSha = (await revParseOrNull(`refs/heads/${branch}`, worktreeDir)) ?? (await revParseOrNull("HEAD", worktreeDir));
  if (NETWORK_FAILURE.test(rawMessage)) return new PushRefusedError({ ...base, kind: "network", localSha });
  if (!REJECTED.test(rawMessage)) return new Error(rawMessage);

  let remoteSha;
  try {
    await git(["fetch", "origin", branch], worktreeDir);
    remoteSha = await revParseOrNull("FETCH_HEAD", worktreeDir);
  } catch (err) {
    const msg = String(err.message);
    return NETWORK_FAILURE.test(msg)
      ? new PushRefusedError({ ...base, kind: "network", localSha, clearlyRejected: showsClearRejection(rawMessage, branch) })
      : new Error(rawMessage);
  }
  if (!remoteSha) return new Error(rawMessage);

  // Remote head is an ancestor of (or equal to) local: history is fine, so something else
  // refused the push (protected branch, server hook). Pass git's own message through.
  const isAncestor = async (x, y) => {
    try {
      await git(["merge-base", "--is-ancestor", x, y], worktreeDir);
      return true;
    } catch {
      return false;
    }
  };
  if (await isAncestor(remoteSha, localSha)) return new Error(rawMessage);

  // Local is strictly behind origin: someone else pushed -- origin moved on.
  const localIsBehind = await isAncestor(localSha, remoteSha);
  if (!localIsBehind) {
    // Diverged. If origin's head was once a tip of our own branch, we rewrote it; otherwise
    // origin has commits we never had.
    let ownTips = [];
    try {
      ownTips = (await git(["reflog", "show", "--format=%H", `refs/heads/${branch}`], worktreeDir)).stdout.split("\n");
    } catch {
      ownTips = [];
    }
    if (ownTips.includes(remoteSha)) return new PushRefusedError({ ...base, kind: "rewritten", remoteSha, localSha });
  }
  return new PushRefusedError({ ...base, kind: "moved", remoteSha, localSha });
}

/**
 * Pushes `branch` to origin with a plain `git push -u` and nothing else. The board never
 * forces (T-0488, docs/board-invariants.md §13): there is deliberately no `force` option, and
 * an unknown option is ignored. When origin refuses, the reason is worked out and thrown as a
 * `PushRefusedError` (`rewritten` | `moved` | `network`); any other failure is rethrown as git
 * reported it. Neither the local branch nor its worktree is touched.
 */
export async function push({ worktreeDir, branch }) {
  try {
    await execFileAsync("git", ["push", "-u", "origin", branch], { cwd: worktreeDir });
  } catch (err) {
    const rawMessage = `git push -u origin ${branch} failed: ${err.stderr || err.message}`;
    throw await explainPushFailure({ worktreeDir, branch, rawMessage });
  }
}

/**
 * Pushes the worktree's `localRef` (default HEAD) to a *different* branch name on origin, plain
 * and unforced, without touching the local branch's upstream (T-0504: the recovery branch).
 * Rejects with git's own error, so a caller can tell the push did not land.
 */
export async function pushRef({ worktreeDir, localRef = "HEAD", remoteBranch }) {
  await git(["push", "origin", `${localRef}:refs/heads/${remoteBranch}`], worktreeDir);
}

/** SHA of the best common ancestor of HEAD and `ref` (T-0504: the merge base with origin/develop). Rejects when there is none. */
export async function mergeBaseWith({ worktreeDir, ref }) {
  const { stdout } = await git(["merge-base", "HEAD", ref], worktreeDir);
  const sha = stdout.trim();
  if (!sha) throw new Error(`git merge-base HEAD ${ref} returned nothing`);
  return sha;
}

/** `filePath` as it is at `ref`, or null when the file does not exist there. Other failures reject. */
export async function readFileAtRef({ worktreeDir, ref, filePath }) {
  const { stdout: listing } = await git(["ls-tree", ref, "--", filePath], worktreeDir);
  if (!listing.trim()) return null;
  const { stdout } = await execFileAsync("git", ["show", `${ref}:${filePath}`], { cwd: worktreeDir, maxBuffer: 256 * 1024 * 1024 }).catch((err) => {
    throw new Error(`git show ${ref}:${filePath} failed: ${err.stderr || err.message}`);
  });
  return stdout;
}

/**
 * Whether `filePath` in the worktree (staged, unstaged or untracked changes included) differs
 * from its content at `ref`. A file missing on one side only counts as different (T-0504).
 */
export async function fileDiffersFromRef({ worktreeDir, ref, filePath }) {
  // Git's own content ids: `hash-object --path` applies the same line-ending and filter rules as
  // `add`, so a checkout with other line endings is no change, and an untracked file is seen.
  // A path missing at the ref (or in the worktree) is normal; every other git error rejects.
  const { stdout: listing } = await git(["ls-tree", ref, "--", filePath], worktreeDir);
  const idAtRef = listing.trim() ? (await git(["rev-parse", `${ref}:${filePath}`], worktreeDir)).stdout.trim() : null;
  let idNow = null;
  try {
    await fs.lstat(path.join(worktreeDir, filePath));
    idNow = (await git(["hash-object", `--path=${filePath}`, "--", filePath], worktreeDir)).stdout.trim();
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  return idAtRef !== idNow;
}

/**
 * Puts `filePath` back to its content at `ref` in the worktree and index, or removes it when it
 * does not exist there. Leaves the change uncommitted for `commitAll` -- which makes no commit
 * when the result equals HEAD (T-0504).
 */
export async function restoreFileToRef({ worktreeDir, ref, filePath }) {
  const atRef = await readFileAtRef({ worktreeDir, ref, filePath });
  if (atRef === null) {
    // Index back to HEAD for this path, then drop the file; `commitAll`'s `add -A` stages any deletion.
    await git(["reset", "-q", "--", filePath], worktreeDir).catch(() => {});
    await fs.rm(path.join(worktreeDir, filePath), { recursive: false, maxRetries: 0 }).catch((err) => {
      if (err.code !== "ENOENT") throw err;
    });
    return;
  }
  await git(["checkout", ref, "--", filePath], worktreeDir);
}

/** Full SHA of the worktree's current HEAD, for persisting review metadata on a card. */
export async function getHeadCommit({ worktreeDir }) {
  const { stdout } = await git(["rev-parse", "HEAD"], worktreeDir);
  return stdout.trim();
}

/**
 * A deterministic snapshot of what a worktree currently holds: `{ head, tree, dirty }`.
 *
 * - `head`  -- the HEAD commit sha
 * - `tree`  -- HEAD's tree object sha, so two different commits with identical content (a
 *              reworded or re-authored commit) still compare equal on content
 * - `dirty` -- `git status --porcelain`, catching staged/unstaged/untracked work that has not
 *              been committed yet
 *
 * This is the basis for the retry loop's no-progress signature (failureSignature.js): if all
 * three are unchanged across two attempts, the attempt left nothing behind and retrying it again
 * cannot help. Ignored files are deliberately excluded -- `--porcelain` without `--ignored` --
 * because the reviewer judges committed/tracked deliverables, and pulling in ignored build
 * output would make the signature churn on noise the gate does not care about.
 */
export async function readTreeState({ worktreeDir }) {
  const [head, tree, status] = await Promise.all([
    git(["rev-parse", "HEAD"], worktreeDir),
    git(["rev-parse", "HEAD^{tree}"], worktreeDir),
    git(["status", "--porcelain"], worktreeDir)
  ]);
  return {
    head: head.stdout.trim(),
    tree: tree.stdout.trim(),
    dirty: status.stdout.trim()
  };
}

/**
 * Pulls the latest commits for `branch` (default "develop") into repoRoot from origin. Reports
 * whether HEAD moved, so callers know whether there's new code to pick up.
 *
 * Delegates entirely to `mergeNoFF` (see below) plus before/after SHA tracking: fast-forwards
 * when repoRoot has nothing local to preserve, falling back to a real merge only for genuine
 * divergence -- card-on-create commits (see `commitTaskFile`) can leave repoRoot's local branch
 * with commits origin doesn't have yet, which is exactly that divergent case. Explicit `git
 * merge` calls, never `git pull`, so an ambient `pull.ff=only`/`pull.rebase=true`/`merge.ff=false`
 * global config on the machine this runs on can't turn a perfectly normal fast-forward into a
 * failed pull or a manufactured merge commit (T-0304 -- this is what was happening live).
 */
export async function pullDevelop({ repoRoot, branch = "develop" }) {
  const { stdout: beforeOut } = await git(["rev-parse", "HEAD"], repoRoot);
  const before = beforeOut.trim();

  await mergeNoFF({ repoRoot, branch });

  const { stdout: afterOut } = await git(["rev-parse", "HEAD"], repoRoot);
  const after = afterOut.trim();
  return { advanced: before !== after, before, after };
}

/**
 * Fetches `branch` from origin and reports whether origin has commits repoRoot's HEAD doesn't
 * have yet -- the cheap check the periodic auto-pull poller (autoPullPoller.js) runs every tick
 * before deciding whether `pullDevelop` is worth invoking at all. Deliberately a `rev-list
 * --count HEAD..origin/<branch>` (commits reachable from origin not reachable from HEAD), not a
 * plain SHA inequality check: repoRoot can be locally ahead of origin on its own (e.g. a
 * card-on-create commit that hasn't been auto-pushed yet, see `commitPaths`), and that alone is
 * not "behind" -- there's nothing new to pull. A truly diverged history (local ahead AND origin
 * ahead) still correctly reports true here, since `pullDevelop`'s merge is what's needed to
 * reconcile it.
 */
export async function isBehindOrigin({ repoRoot, branch = "develop" }) {
  await git(["fetch", "origin", branch], repoRoot);
  const { stdout } = await git(["rev-list", "--count", `HEAD..origin/${branch}`], repoRoot);
  return Number(stdout.trim()) > 0;
}

/**
 * Fetches `branch` from origin and merges `origin/<branch>` into repoRoot's checkout, preferring
 * a fast-forward and falling back to `--no-ff` only when repoRoot genuinely has commits
 * origin/<branch> doesn't (see `mergeOriginRef` below for the merge decision itself). Used both
 * by the deploy script's pre-restart sync step (via the `mergeOriginRef` CLI wrapper, since
 * deploy.sh fetches separately for its own distinct error message) and by the auto-push retry
 * path (`autoPush.js`) to reconcile before retrying a rejected push.
 *
 * Until T-0304 this unconditionally passed `--no-ff`, manufacturing a real merge commit even on
 * the common case (a repo whose local `develop` hasn't diverged from origin) where a plain
 * fast-forward would apply -- every idle auto-pull and every no-op deploy added one, and since
 * develop never actually caught up to origin's SHA the next tick saw the same "behind" state and
 * did it again, forever. `--no-ff` is still exactly right when local truly has unique commits to
 * preserve (the board's own runtime commits -- attachments, card-status writes); that path is
 * unchanged.
 */
export async function mergeNoFF({ repoRoot, branch = "develop" }) {
  await git(["fetch", "origin", branch], repoRoot);
  await mergeOriginRef({ repoRoot, branch });
}

/**
 * Merges an already-fetched `origin/<branch>` into repoRoot's checkout: fast-forward when
 * possible, falling back to a `--no-ff` merge commit only when repoRoot genuinely has commits
 * origin/<branch> doesn't. Explicit `git merge --ff-only` rather than checking `git rev-list
 * --count` first and branching in JS -- letting git itself decide is one fewer place for the
 * "is this actually a fast-forward" logic to drift out of sync with git's own definition of one.
 *
 * On conflict (only reachable via the --no-ff fallback -- a pure fast-forward can't conflict),
 * runs `merge --abort` before rethrowing -- the caller gets a clean, mergeable working tree back
 * either way, never one left mid-merge with conflict markers on disk. That property is what lets
 * the deploy script "abort loudly" instead of leaving a broken tree for `node --watch` (or the
 * next deploy attempt) to trip over.
 */
export async function mergeOriginRef({ repoRoot, branch = "develop" }) {
  try {
    await git(["merge", "--ff-only", `origin/${branch}`], repoRoot);
    return;
  } catch {
    // Not fast-forwardable -- repoRoot has commits origin/<branch> doesn't (a runtime commit
    // not yet auto-pushed, or genuine divergence). Fall through to a real merge below.
  }

  try {
    await git(["merge", "--no-ff", "--no-edit", `origin/${branch}`], repoRoot);
  } catch (err) {
    await git(["merge", "--abort"], repoRoot).catch(() => {
      // Best-effort cleanup -- if there was nothing to abort (e.g. the ref-resolution itself
      // failed before a merge ever started), that's fine; the original error below is what
      // matters to the caller.
    });
    throw err;
  }
}

/** Fetches `origin` into a card worktree, updating its remote-tracking refs without touching the working tree or branch. */
export const FETCH_TIMEOUT_MS = 60_000;

/** `timeoutMs` stops the git process itself (T-0508), so a hanging network cannot hold a run. */
export async function fetch({ worktreeDir, timeoutMs = FETCH_TIMEOUT_MS }) {
  await git(["fetch", "origin"], worktreeDir, { timeoutMs });
}

/** Whether a merge is in progress in the worktree (`MERGE_HEAD` exists). */
export async function mergeInProgress({ worktreeDir }) {
  try {
    await git(["rev-parse", "-q", "--verify", "MERGE_HEAD"], worktreeDir);
    return true;
  } catch {
    return false;
  }
}

/**
 * Merges `origin/<baseBranch>` into a card worktree's current branch -- the "merge develop into
 * my PR branch" enforcement step run right after a PR is opened (see runOrchestrator.js's
 * `_syncBranchWithDevelop`). Unlike `mergeNoFF`/`pullDevelop`, a real content conflict is
 * **never** auto-aborted: this always leaves the worktree exactly as `git merge` left it (mid-
 * merge, conflict markers on disk, `MERGE_HEAD` present) so the owning agent can resolve it in
 * place, rather than throwing the state away for a caller to retry blind.
 *
 * Returns `{ conflicted: false, changed }` on a clean merge (`changed` is false when the branch
 * already contained everything on `origin/<baseBranch>` -- nothing to commit or push), or
 * `{ conflicted: true, conflictedFiles, hunks }` when `git merge` stops on real conflicts --
 * `hunks` maps each conflicted file's relative path to its on-disk conflict-marked content
 * (`<<<<<<<`/`=======`/`>>>>>>>`), the same text an agent would see resolving it by hand, so the
 * conflict-resolution prompt can be built from it directly without a second round trip.
 *
 * A merge failure that leaves no unmerged paths (`baseBranch` doesn't exist on origin, `git
 * merge` itself errored before touching the tree) is not a conflict -- it rethrows instead of
 * misreporting `conflicted: true` for something no amount of manual resolution would fix.
 */
export async function mergeDevelop({ worktreeDir, baseBranch = "develop", commit }) {
  const { stdout: beforeOut } = await git(["rev-parse", "HEAD"], worktreeDir);
  const before = beforeOut.trim();
  // T-0508: worktrees share origin/develop, so another fetch can move it. Merge one commit, worked
  // out once (by the caller after its fetch, or here), and report that one.
  const target = commit ?? (await resolveRef({ worktreeDir, ref: `origin/${baseBranch}` }));
  const { stdout: branchOut } = await git(["rev-parse", "--abbrev-ref", "HEAD"], worktreeDir);
  const message = `Merge remote-tracking branch 'origin/${baseBranch}' into ${branchOut.trim()}`;

  try {
    await git(["merge", "--no-edit", "-m", message, target], worktreeDir);
  } catch (err) {
    const conflictedFiles = await mergeStatus({ worktreeDir });
    if (conflictedFiles.length === 0) {
      throw err;
    }
    const hunks = {};
    for (const file of conflictedFiles) {
      hunks[file] = await fs.readFile(path.join(worktreeDir, file), "utf8").catch(() => "");
    }
    return { conflicted: true, conflictedFiles, hunks, commit: target };
  }

  const { stdout: afterOut } = await git(["rev-parse", "HEAD"], worktreeDir);
  const after = afterOut.trim();
  return { conflicted: false, changed: before !== after, commit: target };
}

/** Relative paths of any currently-unmerged (conflicted) files in a worktree; empty once every conflict is resolved and staged. */
export async function mergeStatus({ worktreeDir }) {
  const { stdout } = await git(["diff", "--name-only", "--diff-filter=U"], worktreeDir);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Cleans up a worktree `mergeDevelop` deliberately left mid-merge (conflict markers on disk,
 * `MERGE_HEAD` present) for an agent to resolve, in the specific case where that resolution
 * phase never finished -- crashed, timed out, or the process spawning it failed outright
 * (runOrchestrator.js's `_syncBranchWithDevelop`, T-0291). Without this, T-0243 left exactly
 * that state on disk indefinitely: an unresolved `UU ASSET_PROVENANCE.md`, invisible until a
 * human happened to look.
 *
 * Rejects (does not swallow) when there is nothing to abort -- callers treat this as
 * best-effort cleanup, same posture as `mergeNoFF`'s own abort-on-failure branch.
 */
export async function abortMerge({ worktreeDir }) {
  await git(["merge", "--abort"], worktreeDir);
}

/** Identity for commits the board tool makes on an agent's behalf rather than authored by the agent (see `commitAll`'s `author` param and `commitTaskFile`). */
export const BOARD_COMMIT_AUTHOR = { name: "assembled-board", email: "board@localhost" };
const AUTO_COMMIT_DISABLE_VALUES = new Set(["0", "false", "off", "no"]);

/** AUTO_COMMIT_CARDS_ON_CREATE env var: default ON; set to "0"/"false"/"off"/"no" (any case) to disable committing card files as they're written. */
export function autoCommitCardsOnCreateFromEnv() {
  return !AUTO_COMMIT_DISABLE_VALUES.has((process.env.AUTO_COMMIT_CARDS_ON_CREATE ?? "").toLowerCase());
}

/**
 * Stages and commits one or more paths (relative to repoRoot) so they become part of tracked
 * history immediately, instead of sitting as untracked local state that a branch cut from
 * origin (or a sibling worktree started before this moment) can never see -- the root cause of
 * card-ID reuse this pairs with the git-aware `IdAllocator`. Scoped to `filePaths` via `commit
 * --` pathspec so it can never accidentally sweep up unrelated staged changes in repoRoot.
 * Uses `add -A` (not plain `add`) so a path that was deleted from the working tree -- e.g. an
 * attachment removed from disk -- is staged as a deletion rather than silently ignored. Returns
 * false (no-op) if nothing actually changed across those paths.
 *
 * On a real commit, also schedules an async push of `pushBranch` (default "develop") to origin
 * -- see `autoPush.js`. This is the single choke point every board-authored runtime commit goes
 * through (card create, comments, attachments), so wiring it in here means every caller gets
 * auto-push for free with zero changes at the call sites -- deliberately, so origin stops
 * drifting from repoRoot's `develop` without having to touch each route handler (notably the
 * attachment routes) individually. Pass `autoPush: false` to opt a specific call out; the
 * `AUTO_PUSH_ON_COMMIT` env var (see `autoPushOnCommitFromEnv`) is the global on/off switch.
 */
export async function commitPaths({
  repoRoot,
  filePaths,
  message,
  author = BOARD_COMMIT_AUTHOR,
  autoPush = true,
  pushBranch = "develop",
  logger = console
}) {
  await git(["add", "-A", "--", ...filePaths], repoRoot);
  try {
    await git(["diff", "--cached", "--quiet", "--", ...filePaths], repoRoot);
    return false;
  } catch {
    // non-zero exit from `diff --quiet` means there IS a staged change -- fall through to commit.
  }
  await git(
    [
      "-c",
      `user.name=${author.name}`,
      "-c",
      `user.email=${author.email}`,
      "commit",
      "-m",
      message,
      "--",
      ...filePaths
    ],
    repoRoot
  );
  if (autoPush) {
    schedulePush({ repoRoot, branch: pushBranch, git: { push, mergeNoFF }, logger });
  }
  return true;
}

/** Single-path convenience wrapper around `commitPaths` (see its docstring, including the auto-push behavior). */
export async function commitTaskFile({
  repoRoot,
  filePath,
  message,
  author = BOARD_COMMIT_AUTHOR,
  autoPush = true,
  pushBranch = "develop",
  logger = console
}) {
  return commitPaths({ repoRoot, filePaths: [filePath], message, author, autoPush, pushBranch, logger });
}

async function lstatOrNull(p) {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

/**
 * Throws unless `root` is a real directory and every symlink under it, resolved through the file
 * system (`realpath`), ends inside the real `root`. Absolute, broken and circular links all fail.
 */
async function assertLinksStayInside(root) {
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory()) throw new Error(`${root} is not a real directory (link or file)`);
  const realRoot = await fs.realpath(root);
  async function walk(dir) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await fs.readlink(full);
        if (path.isAbsolute(target)) {
          throw new Error(`link ${full} -> ${target} is absolute; it would lead outside the copy`);
        }
        let real;
        try {
          real = await fs.realpath(full);
        } catch (err) {
          throw new Error(`link ${full} -> ${target} is broken or circular (${err.code})`);
        }
        const rel = path.relative(realRoot, real);
        if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          throw new Error(`link ${full} -> ${target} would lead outside the copy`);
        }
      } else if (entry.isDirectory()) {
        await walk(full);
      }
    }
  }
  await walk(root);
}

/**
 * Gives a run its OWN copy of the live board's packages at
 * `<worktreeDir>/tools/board/node_modules` (T-0538). It used to be a symlink to the live folder,
 * and `npm ci` in a worktree emptied the live folder behind it (2026-12-30).
 *
 * - No `tools/board` in the worktree: nothing happens. If `tools` or `tools/board` is itself a
 *   link, throws (nothing is written through it).
 * - Whatever is at the destination is removed first, before the source is even looked at: a link
 *   only as the link (its target is untouched), a real folder without following any link in it.
 * - A missing or empty source: nothing is created, a warning names the live folder.
 * - The copy is made in `tools/board/.node_modules-copy/node_modules` (covered by the
 *   `node_modules` rule in .gitignore), checked, moved into place, and the staging folder removed.
 *   On any failure neither folder is left behind and the error is thrown.
 * - The source must be a real directory (a link throws). Only ENOENT/ENOTDIR count as missing;
 *   any other read error throws.
 * - Links are copied verbatim; each is resolved with realpath and must end inside the copy, both
 *   before and after the move. Absolute, broken and circular links fail it.
 * Async throughout so a 240 MB copy never blocks the server or its heartbeat.
 */
export async function copyBoardNodeModules({ worktreeDir, repoRoot, logger = console, cpFn = fs.cp }) {
  const toolsDir = path.join(worktreeDir, "tools");
  const boardDir = path.join(toolsDir, "board");
  for (const dir of [toolsDir, boardDir]) {
    const st = await lstatOrNull(dir);
    if (!st) return;
    if (st.isSymbolicLink()) {
      throw new Error(`${dir} is a link; refusing to write node_modules through it`);
    }
  }

  const src = path.join(repoRoot, "tools", "board", "node_modules");
  const dest = path.join(boardDir, "node_modules");
  const stagingDir = path.join(boardDir, ".node_modules-copy");
  const staged = path.join(stagingDir, "node_modules");

  const existing = await lstatOrNull(dest);
  if (existing) {
    if (existing.isSymbolicLink()) await fs.unlink(dest);
    else await fs.rm(dest, { recursive: true, force: true });
  }
  await fs.rm(stagingDir, { recursive: true, force: true });

  let entries;
  try {
    const srcStat = await fs.lstat(src);
    if (srcStat.isSymbolicLink()) {
      throw new Error(`live node_modules at ${src} is a link; refusing to copy it (the run would share the packages)`);
    }
    entries = await fs.readdir(src);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") entries = [];
    else throw err;
  }
  if (entries.length === 0) {
    logger.warn(`copyBoardNodeModules: live node_modules at ${src} is missing or empty; the run gets none`);
    return;
  }

  try {
    await fs.mkdir(stagingDir, { recursive: true });
    await cpFn(src, staged, { recursive: true, verbatimSymlinks: true, dereference: false });
    await assertLinksStayInside(staged); // also checks the staged folder is a real directory
    await fs.rename(staged, dest);
    // a relative link can leave the staging folder by its name and come back in: judge again
    await assertLinksStayInside(dest);
  } catch (err) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    await fs.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}
