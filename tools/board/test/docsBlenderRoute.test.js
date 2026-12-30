/**
 * T-0482 — the design documents name the Blender route (DL-33 to DL-36) beside the
 * diffusion route (DL-30), without changing any decision.
 *
 * Pins the acceptance criteria of the card by whitespace-normalised substring, the same
 * technique `decisionLogDL30.test.js` uses (prose wraps at ~90 columns).
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const norm = (s) => s.replace(/\s+/g, " ");
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

const PIPELINE = "docs/design/13-asset-pipeline.md";
const ART = "docs/design/05-art-direction.md";
const PLAN = "docs/PLAN.md";
const HANDOFF = "docs/HANDOFF.md";
const README = "tools/asset-gate/README.md";
const ALL = [PIPELINE, ART, PLAN, HANDOFF, README];

/** Text of the section whose heading line starts with `heading`, up to the next heading of the same or higher level. */
function section(rel, heading) {
  const lines = read(rel).split("\n");
  const start = lines.findIndex((l) => l.startsWith(heading));
  if (start < 0) throw new Error(`${rel}: no heading ${heading}`);
  const level = heading.match(/^#+/)[0].length;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = lines[i].match(/^(#+) /);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }
  return norm(lines.slice(start, end).join("\n"));
}

describe("each passage names the Blender route or points to DL-33", () => {
  it("13 §1 keeps the diffusion rule and adds Blender as the second origin", () => {
    const s = section(PIPELINE, "## 1.");
    expect(s).toContain("Every shipped pixel originates from a diffusion sample");
    expect(s).toContain("DL-33");
    expect(s).toContain("second permitted origin");
    expect(s).toContain("Blender");
  });
  it("13 §2, §3.0 and §3.1 mention DL-33", () => {
    for (const h of ["## 2.", "### 3.0", "### 3.1"]) {
      const s = section(PIPELINE, h);
      expect(s, h).toContain("DL-33");
      expect(s, h).toContain("Blender");
    }
  });
  it("13 §3.1 keeps the diffusion descent chain", () => {
    const s = section(PIPELINE, "### 3.1");
    expect(s).toContain("generate (SDXL + style LoRA");
    expect(s).toContain("Dithering is off");
  });
  it("05 §3, PLAN Licensing, HANDOFF D-17 and the gate README point to DL-33", () => {
    expect(section(ART, "## 3.")).toContain("DL-33");
    expect(norm(read(PLAN))).toMatch(/\*\*Licensing\*\*.*DL-33/);
    expect(norm(read(HANDOFF))).toMatch(/\| D-17 \|[^|]*DL-33/);
    expect(norm(read(README))).toContain("DL-33");
  });
});

describe("the two licence rules are stated apart", () => {
  it.each([PIPELINE, PLAN])("%s states both", (rel) => {
    const t = norm(read(rel));
    expect(t).toContain("MIT for pictures used directly");
    expect(t).toContain("MIT, CC0, CC-BY or CC-BY-SA with credits for LoRA training");
  });
});

describe("DL-33 exceptions are described as DL-33 has them, not as general permissions", () => {
  const s = () => section(PIPELINE, "### 3.8");
  it("names the material sheet, the two model files and project drawings", () => {
    expect(s()).toContain("signal_tower_material_sheet.png");
    expect(s()).toContain("without a LoRA");
    expect(s()).toContain("ip-adapter-plus_sdxl_vit-h.safetensors");
    expect(s()).toContain("CLIP-ViT-H-14-laion2B-s32B-b79K.safetensors");
    expect(s()).toContain("project drawings");
    expect(s()).toContain("not general permissions");
  });
});

const LATER_DL = /DL-(3[4-9]|[4-9]\d|\d{3,})/;

/** The table row of 3.8 whose first column starts with `key`. */
function row(key) {
  const line = read(PIPELINE)
    .split("\n")
    .find((l) => l.startsWith(`| ${key}`));
  if (!line) throw new Error(`no table row starting with ${key}`);
  return norm(line);
}

describe("palette passages", () => {
  it("05 §3 states the hero palette rule, the 16 slots and the palette questions", () => {
    const s = section(ART, "## 3.");
    expect(s).toContain("goggle green");
    expect(s).toContain("hero sheets only");
    expect(s).toContain("`home_palette.json` stays at 16 slots");
    expect(s).toMatch(LATER_DL);
    expect(s).toContain("P-4");
    expect(s).toMatch(/foreign palettes?/i);
  });
  it("05 §3 states the green #7ff0b0 as DL-35 and DL-36 have it", () => {
    const s = section(ART, "## 3.");
    expect(s).toContain("#7ff0b0");
    expect(s).toContain("DL-35");
    expect(s).toContain("DL-36");
    expect(s).toContain("occupied locker");
    expect(s).toContain("outside the 16 slots");
    expect(s).toContain("accepted exceptions");
    expect(s).toContain("being pale is never by itself a reason to refuse a colour");
    expect(s).toContain("not indexed");
    expect(s).toContain("reflections");
  });
  it("13 §3.0 and §3.8 keep the hero palette to hero sheets and address P-4 and foreign palettes", () => {
    const a = section(PIPELINE, "### 3.0");
    expect(a).toContain("hero's palette");
    expect(a).toContain("P-4");
    expect(a).toMatch(LATER_DL);
    const b = section(PIPELINE, "### 3.8");
    expect(b).toContain("hero sheets only");
    expect(b).toContain("`home_palette.json` stays at 16 slots");
    expect(b).toContain("#7ff0b0");
    expect(b).toContain("DL-36");
    expect(b).toMatch(/foreign palettes?/i);
    expect(b).toContain("P-4");
    expect(b).toMatch(LATER_DL);
    expect(b).toContain("not indexed");
    expect(b).toContain(
      "The record cites DL-36 when its uses include the occupied locker slot, and DL-35 otherwise.",
    );
  });
  it("HANDOFF D-17 and the gate README address P-4 for the hero's palette", () => {
    const d17 = norm(read(HANDOFF)).match(/\| D-17 \|[^\n]*/)[0];
    expect(d17).toMatch(/hero/);
    expect(d17).toContain("P-4");
    expect(d17).toMatch(LATER_DL);
    expect(d17).toContain("not indexed");
    const r = norm(read(README));
    expect(r).toMatch(/hero[^.]*P-4|P-4[^.]*hero/);
    expect(r).toMatch(LATER_DL);
    expect(r).toContain("not indexed");
  });
  it("PLAN Licensing itself names Blender and DL-33", () => {
    const lines = read(PLAN).split("\n");
    const start = lines.findIndex((l) => l.startsWith("**Licensing**"));
    let end = start + 1;
    while (end < lines.length && lines[end].trim() !== "" && !lines[end].startsWith("---")) end++;
    const s = norm(lines.slice(start, end).join("\n"));
    expect(s).toContain("Blender");
    expect(s).toContain("DL-33");
  });
  it("the four uses of #7ff0b0 stand in one passage with DL-35 and DL-36", () => {
    const s = section(PIPELINE, "### 3.8");
    const para = s.split(/(?<=\.)\s(?=- )/).find((x) => x.includes("#7ff0b0")) ?? "";
    for (const k of ["lamps", "tear", "resonance key", "occupied locker", "DL-35", "DL-36"]) {
      expect(para, k).toContain(k);
    }
  });
  it("the conditions for project drawings and the lens limit are present in 3.8", () => {
    const s = section(PIPELINE, "### 3.8");
    expect(s).toMatch(/project drawings[^.]*author or script is recorded[^.]*accepted/);
    expect(s).toMatch(/only the goggle lens may use the green/);
  });
});

describe("the DL-33 requirements table", () => {
  const rows = () => section(PIPELINE, "### 3.8");
  it("has a header and one row per requirement", () => {
    expect(rows()).toContain("| DL-33 requirement | Checked by |");
    for (const key of [
      "Clean rebuild",
      "Credits",
      "Ancestry",
      "Workflow contents",
      "Character checks",
      "Lens material",
      "P-4",
      "Human approval",
      "`ASSET_PROVENANCE.md` row",
      "Committed generator",
      "Accepted references",
      "Motion source",
      "Palette and index meaning",
      "Transparency",
      "Visibility",
      "Cell fit",
    ]) {
      expect(() => row(key), key).not.toThrow();
    }
  });
  it("each row's own command stands in that row", () => {
    expect(row("Character checks")).toContain("`asset-gate character-gate`");
    expect(row("Workflow contents")).toContain("`asset-gate palette-sweep`");
    expect(row("Committed generator")).toContain("`asset-gate palette-sweep`");
    expect(row("Accepted references")).toContain("`asset-gate palette-sweep`");
    expect(row("Motion source")).toContain("`asset-gate palette-sweep`");
    expect(row("Palette and index meaning")).toContain("`asset-gate palette-sweep`");
    expect(row("Transparency")).toContain("`asset-gate transparency-sweep`");
    expect(row("Visibility")).toContain("`asset-gate visibility-sweep`");
    expect(row("Lens material")).toContain(
      "Lens green only on the goggle lens; `#7ff0b0` only on its allowed uses",
    );
    expect(row("Cell fit")).toContain("later card");
    expect(row("Cell fit")).toContain("check_cell_fit");
    expect(row("Clean rebuild")).toMatch(/No command/);
  });
  it("names which are left to people or a later card", () => {
    expect(rows()).toContain("People");
    expect(rows()).toContain("later card");
  });
  it("every named asset-gate command exists in the gate's CLI", () => {
    const cli = read("tools/asset-gate/src/asset_gate/cli.py");
    const named = [...rows().matchAll(/`asset-gate ([a-z-]+)`/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    for (const n of named) expect(cli, n).toContain(`"${n}"`);
  });
  it("does not claim Blender sheets pass the same gate today (§2, §3.1)", () => {
    expect(section(PIPELINE, "## 2.")).not.toMatch(/pass the same gate/);
    expect(section(PIPELINE, "### 3.1")).not.toMatch(/pass the same gate/);
    expect(section(PIPELINE, "### 3.1")).toContain("they must meet the same requirements (§2)");
    expect(section(PIPELINE, "## 2.")).toContain("must meet the same requirements");
  });
  it("3.8 states the ordinary route before the exceptions", () => {
    const s = section(PIPELINE, "### 3.8");
    const ord =
      "Generated references are made in ComfyUI with SDXL and a LoRA trained for this purpose, except for the named material sheet below. Every image fed into generation must itself be an accepted reference and be recorded.";
    expect(s).toContain(ord);
    expect(s.indexOf(ord)).toBeLessThan(s.indexOf("Exceptions"));
  });
  it("the README says what character-gate covers and lists cell fit as left over", () => {
    const r = norm(read(README));
    expect(r).toMatch(/character-gate[^.]*character-class/);
    expect(r).toMatch(/[Cc]ell fit/);
    expect(r).toContain("later card");
  });
});

describe("edge cases", () => {
  it.each(ALL)("%s never says a script may draw into a sprite", (rel) => {
    const sentences = norm(read(rel)).split(/(?<=[.;])\s/);
    for (const sent of sentences) {
      if (/draw\w*\s+(\w+\s+){0,3}(directly\s+)?into\s+a\s+sprite/i.test(sent)) {
        expect(sent).toMatch(/\b(not|never|forbidden|no)\b/i);
      }
    }
  });
  it("13 says the Blender licence rules do not extend to the 2D pipeline", () => {
    expect(section(PIPELINE, "### 3.8")).toContain("do not extend to the 2D pipeline");
  });
  it("a script drawing directly into a sprite is stated as still forbidden in 13", () => {
    expect(section(PIPELINE, "### 3.8")).toContain("still forbidden");
  });
});

describe("changelogs", () => {
  it.each([PIPELINE, ART, PLAN, HANDOFF])("%s has a row naming T-0482 and DL-33", (rel) => {
    const r = read(rel)
      .split("\n")
      .find((l) => /^\| 20\d\d-\d\d-\d\d \|/.test(l) && l.includes("T-0482"));
    expect(r, "row naming T-0482").toBeDefined();
    expect(r).toMatch(/^\| 2026-12-29 \|/);
    expect(r).toContain("DL-33");
  });
});
