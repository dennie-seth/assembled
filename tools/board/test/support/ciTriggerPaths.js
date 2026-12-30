// T-0517: pure helpers behind test/ciBoardTriggerPaths.test.js -- parse the `paths` filters of
// ci-board.yml, match them the way GitHub Actions does, and judge a log of recorded fs reads
// against them. No fs access except readRecordLog.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "js-yaml";

/** `{ pull_request: string[], push: string[] }` from a workflow file's text. */
export function parseWorkflowPaths(text) {
  const doc = yaml.load(text);
  // A YAML 1.1 loader would read a bare `on` key as boolean true; js-yaml does not, but be safe.
  const on = doc.on ?? doc[true];
  return {
    pull_request: [...(on?.pull_request?.paths ?? [])],
    push: [...(on?.push?.paths ?? [])]
  };
}

/** GitHub filter-pattern glob: `**` crosses `/`, `*` and `?` do not. */
export function globMatches(pattern, file) {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        i++;
        if (pattern[i + 1] === "/") {
          i++;
          re += "(?:.*/)?";
        } else {
          re += ".*";
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${re}$`).test(file);
}

/**
 * Is `rel` covered by any pattern? A listed directory is covered when a file beneath it would be
 * (a change to such a file is what must start the job).
 */
export function matchesPaths(rel, patterns, { isDir = false } = {}) {
  return patterns.some((p) => {
    if (globMatches(p, rel)) return true;
    if (!isDir) return false;
    // A listing changes when a new file of any name appears directly in the folder, so the pattern
    // must match a name of every shape (`docs/design/*.md` does not: a new .png changes it too).
    const prefix = rel === "." ? "" : `${rel}/`;
    return LISTING_PROBES.every((name) => globMatches(p, prefix + name));
  });
}
const LISTING_PROBES = ["_", "_.md", "_.png", "_.js"];

/** Repo-relative POSIX path, or null for what the check never reports. */
export function repoRelative(absPath, repoRoot) {
  const abs = path.resolve(absPath);
  const root = path.resolve(repoRoot);
  const inside = (dir, p) => p === dir || p.startsWith(dir + path.sep);
  // The temp folder is ignored, unless the checkout itself lives in it.
  if (inside(path.resolve(os.tmpdir()), abs) && !inside(path.resolve(os.tmpdir()), root)) return null;
  const rel = path.relative(repoRoot, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const segs = rel === "" ? ["."] : rel.split(path.sep);
  if (segs.includes("node_modules") || segs.includes(".git")) return null;
  return segs.join("/");
}

/** Every record of the log. A missing log or a line that cannot be read is an error, not "no reads". */
export function readRecordLog(logPath) {
  if (!fs.existsSync(logPath)) throw new Error(`the read log is missing: ${logPath}`);
  return fs
    .readFileSync(logPath, "utf8")
    .split("\n")
    .map((text, i) => ({ text, line: i + 1 }))
    .filter((l) => l.text)
    .map(({ text, line }) => {
      try {
        return JSON.parse(text);
      } catch (e) {
        throw new Error(`the read log has a line that cannot be read (line ${line}): ${e.message}`);
      }
    });
}

/** A log without a single run marker means the recorder never ran: an error, not an empty result. */
export function requireRunMarker(records) {
  if (!records.some((r) => r.kind === "run")) {
    throw new Error("the read log has no test file marker: no test file ran with the recorder");
  }
}

/** Is this a run of every test file, with no test name filter? `reason` says why not. */
export function fullRunStatus({ ran, allFiles, testNamePattern }) {
  if (testNamePattern) {
    return { fullRun: false, reason: `a test name filter (-t ${testNamePattern}) is set` };
  }
  const missing = allFiles.filter((f) => !ran.has(f));
  if (missing.length > 0) {
    return { fullRun: false, reason: `only ${allFiles.length - missing.length} of ${allFiles.length} test files ran` };
  }
  return { fullRun: true, reason: null };
}

/** Test files that ran, from the `kind: "run"` markers the recorder writes once per test file. */
export function ranTestFiles(records) {
  return new Set(records.filter((r) => r.kind === "run").map((r) => r.testFile));
}

/** Reads of repo files that no pattern covers, as `{ test, testFile, file }`, deduplicated. */
export function readsOutsidePaths(reads, repoRoot, patterns) {
  const seen = new Map();
  for (const r of reads) {
    if (r.kind === "run") continue;
    const rel = repoRelative(r.file, repoRoot);
    if (rel === null) continue;
    if (matchesPaths(rel, patterns, { isDir: r.kind === "dir" })) continue;
    const key = `${r.testFile}\0${r.test}\0${rel}`;
    if (!seen.has(key)) seen.set(key, { test: r.test, testFile: r.testFile, file: rel });
  }
  return [...seen.values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

/** Patterns that cover none of the reads: an entry nothing actually needs. */
export function entriesWithoutReads(reads, repoRoot, patterns) {
  const rels = reads
    .filter((r) => r.kind !== "run")
    .map((r) => ({ rel: repoRelative(r.file, repoRoot), isDir: r.kind === "dir" }))
    .filter((r) => r.rel !== null);
  return patterns.filter((p) => !rels.some((r) => matchesPaths(r.rel, [p], { isDir: r.isDir })));
}

/**
 * Everything wrong with `triggers` ({ pull_request, push }) given the recorded `records`, as
 * human-readable lines; empty when fine. An entry no read needs is only reported for a `fullRun`
 * (every test file ran): a partial run cannot show that an entry is unused.
 */
export function evaluateCoverage({ records, repoRoot, triggers, fullRun }) {
  const problems = [];
  if (JSON.stringify(triggers.pull_request) !== JSON.stringify(triggers.push)) {
    problems.push("ci-board.yml: `pull_request` and `push` have different `paths`");
  }
  for (const r of readsOutsidePaths(records, repoRoot, triggers.pull_request)) {
    problems.push(
      `${r.testFile} > ${r.test} reads ${r.file}, which ci-board.yml \`paths\` does not cover`
    );
  }
  if (fullRun) {
    for (const p of entriesWithoutReads(records, repoRoot, triggers.pull_request)) {
      problems.push(`ci-board.yml \`paths\` entry "${p}" covers no file any board test reads`);
    }
  }
  return problems;
}
