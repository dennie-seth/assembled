import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { schedulePush } from "./autoPush.js";
import {
  artifactCacheRootFor,
  artifactPreservationEnabledFromEnv,
  preserveArtifacts,
  restoreArtifacts
} from "./artifactPreservation.js";

const execFileAsync = promisify(execFile);

async function git(args, cwd, env) {
  try {
    return await execFileAsync("git", args, { cwd, ...(env ? { env: { ...process.env, ...env } } : {}) });
  } catch (err) {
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

async function branchHasUniqueCommits({ repoRoot, branch, baseBranch }) {
  const { stdout } = await git(["rev-list", `${baseBranch}..${branch}`], repoRoot);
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
    await git(["worktree", "add", "-b", branch, worktreeDir, baseBranch], repoRoot);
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

/** File paths changed relative to baseBranch (develop), for reviewer path-rule resolution. */
export async function diffNames({ worktreeDir, baseBranch = "develop" }) {
  const { stdout } = await git(["diff", `${baseBranch}...HEAD`, "--name-only"], worktreeDir);
  return stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Pushes `branch` to origin. `force: true` uses `--force-with-lease` -- needed when
 * continuing a card whose worktree was reattached to an existing branch (see addWorktree's
 * `reused` case) and the implementer's new commits don't fast-forward from what's already
 * on origin (e.g. an amended commit). `--force-with-lease` still refuses to overwrite a
 * remote that moved in some way we didn't expect, unlike a bare `--force`.
 */
export async function push({ worktreeDir, branch, force = false }) {
  const args = force ? ["push", "--force-with-lease", "-u", "origin", branch] : ["push", "-u", "origin", branch];
  await git(args, worktreeDir);
}

/** Full SHA of the worktree's current HEAD, for persisting review metadata on a card. */
export async function getHeadCommit({ worktreeDir }) {
  const { stdout } = await git(["rev-parse", "HEAD"], worktreeDir);
  return stdout.trim();
}

/**
 * The tree object id of everything in the worktree right now: committed, staged, unstaged and
 * untracked. Git hashes the bytes itself, so binary files, symlinks (by target) and submodules (by
 * checked-out commit, not by edits inside them) need no special handling, nothing is truncated, and
 * `.gitignore` decides what counts as build or environment output. LFS files hash as their pointer,
 * which carries the content's sha256.
 *
 * Works on a throwaway copy of the index and a throwaway object directory, so the card's own index
 * and object store are left alone. Starting from a copy means unchanged files are not read again.
 */
async function readContentTree(worktreeDir) {
  const paths = await git(["rev-parse", "--path-format=absolute", "--git-path", "index", "--git-path", "objects"], worktreeDir);
  const [index, objects] = paths.stdout.trim().split("\n");
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "board-content-"));
  try {
    const env = {
      GIT_INDEX_FILE: path.join(scratch, "index"),
      GIT_OBJECT_DIRECTORY: path.join(scratch, "objects"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objects
    };
    await fs.mkdir(env.GIT_OBJECT_DIRECTORY);
    await fs.copyFile(index, env.GIT_INDEX_FILE);
    await git(["-c", "core.looseCompression=0", "add", "-A"], worktreeDir, env);
    return (await git(["write-tree"], worktreeDir, env)).stdout.trim();
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

/**
 * What a worktree currently holds, by content: `{ tree, content }`.
 *
 * - `tree`    -- HEAD's tree, i.e. the committed files. Kept apart from `content` so that
 *                committing finished work still reads as progress: the reviewer judges commits.
 * - `content` -- the tree of the whole worktree, see `readContentTree`.
 *
 * This is the basis for the retry loop's no-progress signature (failureSignature.js). The HEAD
 * commit id is not part of it, because an empty commit moves HEAD without changing anything, and
 * neither is `git status`, because it names changed paths without saying what is in them (T-0447).
 */
export async function readTreeState({ worktreeDir }) {
  const [tree, content] = await Promise.all([
    git(["rev-parse", "HEAD^{tree}"], worktreeDir),
    readContentTree(worktreeDir)
  ]);
  return { tree: tree.stdout.trim(), content };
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
export async function fetch({ worktreeDir }) {
  await git(["fetch", "origin"], worktreeDir);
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
export async function mergeDevelop({ worktreeDir, baseBranch = "develop" }) {
  const { stdout: beforeOut } = await git(["rev-parse", "HEAD"], worktreeDir);
  const before = beforeOut.trim();

  try {
    await git(["merge", "--no-edit", `origin/${baseBranch}`], worktreeDir);
  } catch (err) {
    const conflictedFiles = await mergeStatus({ worktreeDir });
    if (conflictedFiles.length === 0) {
      throw err;
    }
    const hunks = {};
    for (const file of conflictedFiles) {
      hunks[file] = await fs.readFile(path.join(worktreeDir, file), "utf8").catch(() => "");
    }
    return { conflicted: true, conflictedFiles, hunks };
  }

  const { stdout: afterOut } = await git(["rev-parse", "HEAD"], worktreeDir);
  const after = afterOut.trim();
  return { conflicted: false, changed: before !== after };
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

/**
 * Creates a symlink at `<worktreeDir>/tools/board/node_modules` pointing to
 * `<repoRoot>/tools/board/node_modules` so that verification agents can run
 * `npm test` in a fresh worktree without first running `npm install`.
 *
 * Best-effort: if the source doesn't exist yet (e.g. the main worktree hasn't
 * had `npm install` run yet) the call silently returns without creating the link.
 * Idempotent: if the destination already exists (symlink or real dir) it returns
 * without error.
 */
export async function linkBoardNodeModules({ worktreeDir, repoRoot }) {
  const src = path.join(repoRoot, "tools", "board", "node_modules");
  const dest = path.join(worktreeDir, "tools", "board", "node_modules");

  try {
    await fs.stat(src);
  } catch {
    return;
  }

  try {
    await fs.lstat(dest);
    return;
  } catch {
    // dest doesn't exist — proceed to create symlink
  }

  await fs.symlink(src, dest);
}
