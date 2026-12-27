import { describe, it, expect } from "vitest";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { loadRules } from "../../src/runner/configLoader.js";
import { resolveRulesForPaths, matchesPattern } from "../../src/runner/promptBuilder.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const RULES = loadRules({ rulesDir: path.join(REPO_ROOT, ".claude/rules") });

const tracked = execFileSync("git", ["ls-files", "-z"], {
  cwd: REPO_ROOT,
  maxBuffer: 256 * 1024 * 1024,
  stdio: ["ignore", "pipe", "inherit"]
})
  .toString("utf8")
  .split("\0")
  .filter(Boolean);

const names = (paths) => resolveRulesForPaths(paths, RULES).map((r) => r.name);

// The conversion as it was before T-0491, kept verbatim as a fixture.
function oldGlobToRegExp(pattern) {
  const PLACEHOLDER = " DOUBLESTAR ";
  const escaped = pattern
    .split("**")
    .join(PLACEHOLDER)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .split("*")
    .join("[^/]*")
    .split(PLACEHOLDER)
    .join(".*");
  return new RegExp(`^${escaped}$`);
}
function oldRulesFor(file) {
  return RULES.filter((rule) =>
    rule.paths.some((rp) => rp === "**" || oldGlobToRegExp(rp).test(file))
  ).map((r) => r.name);
}

const isScript = (f) => /\.(gd|tscn|tres)$/.test(f);

describe("rule glob matching against the real rule files", () => {
  it("loads the sql and godot rules", () => {
    expect(RULES.map((r) => r.name)).toEqual(expect.arrayContaining(["sql", "godot"]));
  });

  it("gives every tracked file in server/migrations/ the sql rule", () => {
    const files = tracked.filter((f) => /^server\/migrations\/[^/]+$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(names([f]), f).toContain("sql");
    }
  });

  it("gives every tracked script/scene/resource directly under client/ the godot rule", () => {
    const files = tracked.filter((f) => /^client\/[^/]+$/.test(f) && isScript(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      expect(names([f]), f).toContain("godot");
    }
  });

  it("still matches deeper folders", () => {
    expect(names(["server/db/migrations/001_x.sql"])).toContain("sql");
    expect(names(["client/signal_tower/a.gd"])).toContain("godot");
    expect(names(["client/signal_tower/a.tscn"])).toContain("godot");
    expect(names(["client/a/b/c.tres"])).toContain("godot");
  });

  it("refuses look-alikes", () => {
    for (const f of [
      "server/src/main.cpp",
      "server/old_migrations/001.sql",
      "server/migrations_old/001.sql",
      "tools/client/a.gd",
      "client-tools/a.gd"
    ]) {
      const got = names([f]);
      expect(got, f).not.toContain("sql");
      expect(got, f).not.toContain("godot");
    }
  });

  it("loses nothing and only adds sql for server/migrations/ and godot for top-level client/", () => {
    for (const f of tracked) {
      const before = oldRulesFor(f);
      const after = names([f]);
      for (const n of before) {
        expect(after, f).toContain(n);
      }
      const added = after.filter((n) => !before.includes(n));
      for (const n of added) {
        const allowed =
          (n === "sql" && /^server\/migrations\/[^/]+$/.test(f)) ||
          (n === "godot" && /^client\/[^/]+$/.test(f) && isScript(f));
        expect(allowed, `${f} unexpectedly gained ${n}`).toBe(true);
      }
    }
  });

  describe("edge cases", () => {
    it("a pattern that is only ** matches every path", () => {
      expect(matchesPattern("**", "a")).toBe(true);
      expect(matchesPattern("**", "a/b/c.txt")).toBe(true);
    });

    it("a single * does not cross a slash", () => {
      expect(matchesPattern("client/*.gd", "client/a.gd")).toBe(true);
      expect(matchesPattern("client/*.gd", "client/x/a.gd")).toBe(false);
    });

    it("a dot matches only a dot", () => {
      expect(matchesPattern("client/**/*.gd", "client/axgd")).toBe(false);
      expect(matchesPattern("client/**/*.gd", "client/sub/axgd")).toBe(false);
    });
  });
});
