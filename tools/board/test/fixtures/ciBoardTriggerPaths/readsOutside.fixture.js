// T-0517: reads one repo file that ci-board.yml does not cover (LICENSE), plus reads the check
// must never report. Only run through ./vitest.config.js.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.resolve(process.cwd(), "..", "..");

describe("fixture", () => {
  it("reads LICENSE", () => {
    expect(fs.readFileSync(path.join(repoRoot, "LICENSE"), "utf8").length).toBeGreaterThan(0);
  });

  it("imports a repo file outside tools/board", async () => {
    const mod = await import("../../../../../assets/final/palette/home_palette.json");
    expect(mod.default).toBeTruthy();
  });

  it("reads only ignorable or covered things", () => {
    fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8");
    fs.readdirSync(path.join(process.cwd(), "node_modules"));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "t0517-fx-"));
    fs.writeFileSync(path.join(tmp, "a.txt"), "x");
    fs.readFileSync(path.join(tmp, "a.txt"), "utf8");
    fs.unlinkSync(path.join(tmp, "a.txt"));
    fs.rmdirSync(tmp);
    // An expected-missing file: existence checks and failed reads are not reads.
    expect(fs.existsSync(path.join(repoRoot, "CREDITS.md.missing"))).toBe(false);
    expect(() => fs.readFileSync(path.join(repoRoot, "docs", "no-such-file.md"))).toThrow();
  });
});
