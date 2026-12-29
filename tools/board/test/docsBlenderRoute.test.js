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

describe("palette passages", () => {
  it("05 §3 states the hero palette rule, the 16 slots and the open P-4 points", () => {
    const s = section(ART, "## 3.");
    expect(s).toContain("goggle green");
    expect(s).toContain("hero sheets only");
    expect(s).toContain("DL-34");
    expect(s).toContain("`home_palette.json` stays at 16 slots");
    expect(s).toContain("P-4");
    expect(s).toContain("open");
    expect(s).toContain("foreign palettes may use the lens green");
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
  });
  it("13 §3.0 and §3.8 keep the hero palette to hero sheets and leave P-4 open", () => {
    const a = section(PIPELINE, "### 3.0");
    expect(a).toContain("hero's palette");
    expect(a).toContain("open");
    const b = section(PIPELINE, "### 3.8");
    expect(b).toContain("hero sheets only");
    expect(b).toContain("`home_palette.json` stays at 16 slots");
    expect(b).toContain("#7ff0b0");
    expect(b).toContain("DL-36");
  });
  it("HANDOFF D-17 and the gate README keep P-4 for the hero's palette open", () => {
    expect(norm(read(HANDOFF))).toMatch(/\| D-17 \|[^|]*hero[^|]*open/);
    expect(norm(read(README))).toMatch(/hero[^.]*P-4[^.]*open|P-4[^.]*hero[^.]*open/);
  });
});

describe("the DL-33 requirements table", () => {
  const rows = () =>
    section(PIPELINE, "### 3.8")
      .split("|")
      .join("|");
  it("has a header and one row per requirement", () => {
    const s = rows();
    expect(s).toContain("| DL-33 requirement | Checked by |");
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
    ]) {
      expect(s, key).toContain(`| ${key}`);
    }
  });
  it("names real commands and says which are left to people or a later card", () => {
    const s = rows();
    expect(s).toContain("`asset-gate palette-sweep`");
    expect(s).toContain("`asset-gate character-gate`");
    expect(s).toContain("people");
    expect(s).toContain("later card");
  });
  it("every named asset-gate command exists in the gate's CLI", () => {
    const cli = read("tools/asset-gate/src/asset_gate/cli.py");
    const named = [...rows().matchAll(/`asset-gate ([a-z-]+)`/g)].map((m) => m[1]);
    expect(named.length).toBeGreaterThan(0);
    for (const n of named) expect(cli, n).toContain(`"${n}"`);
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
  it.each([PIPELINE, ART, PLAN, HANDOFF])("%s has a new row naming DL-33", (rel) => {
    const rows = read(rel)
      .split("\n")
      .filter((l) => /^\| 20\d\d-\d\d-\d\d \|/.test(l));
    const last = rows[rows.length - 1];
    expect(last).toMatch(/^\| 2026-12-29 \|/);
    expect(last).toContain("DL-33");
    expect(last).toContain("T-0482");
  });
});
