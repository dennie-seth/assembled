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
  return patterns.some(
    (p) => globMatches(p, rel) || (isDir && globMatches(p, `${rel === "." ? "" : `${rel}/`}_`))
  );
}

/** Repo-relative POSIX path, or null for what the check never reports. */
export function repoRelative(absPath, repoRoot) {
  const abs = path.resolve(absPath);
  const tmp = path.resolve(os.tmpdir());
  if (abs === tmp || abs.startsWith(tmp + path.sep)) return null;
  const rel = path.relative(repoRoot, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  const segs = rel === "" ? ["."] : rel.split(path.sep);
  if (segs.includes("node_modules") || segs.includes(".git")) return null;
  return segs.join("/");
}

export function readRecordLog(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** Reads of repo files that no pattern covers, as `{ test, testFile, file }`, deduplicated. */
export function readsOutsidePaths(reads, repoRoot, patterns) {
  const seen = new Map();
  for (const r of reads) {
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
    .map((r) => ({ rel: repoRelative(r.file, repoRoot), isDir: r.kind === "dir" }))
    .filter((r) => r.rel !== null);
  return patterns.filter((p) => !rels.some((r) => matchesPaths(r.rel, [p], { isDir: r.isDir })));
}
