/**
 * T-0482 — the design documents name the Blender route (DL-33 to DL-36) beside the
 * diffusion route (DL-30), without changing any decision.
 *
 * Pins the acceptance criteria of the card by whitespace-normalised substring, the same
 * technique `decisionLogDL30.test.js` uses (prose wraps at ~90 columns). Table rows are
 * split into columns and read inside §3.8 only; open questions are checked by topic and a
 * DL entry (DL-34 or later), never by a particular answer, so a later decision passes.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// DOCS_ROOT lets a scratch copy of the documents be tested (to prove the test fails on damage).
const REPO_ROOT =
  process.env.DOCS_ROOT ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const norm = (s) => s.replace(/\s+/g, " ");
const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");

const PIPELINE = "docs/design/13-asset-pipeline.md";
const ART = "docs/design/05-art-direction.md";
const PLAN = "docs/PLAN.md";
const HANDOFF = "docs/HANDOFF.md";
const README = "tools/asset-gate/README.md";
const ALL = [PIPELINE, ART, PLAN, HANDOFF, README];

/** Raw lines of the section whose heading line starts with `heading`, up to the next heading of the same or higher level. */
function sectionLines(rel, heading) {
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
  return lines.slice(start, end);
}

function section(rel, heading) {
  return norm(sectionLines(rel, heading).join("\n"));
}

/** Prose passages of a section (paragraphs and list items; table rows left out), whitespace normalised. */
function passages(rel, heading) {
  return sectionLines(rel, heading)
    .filter((l) => !l.startsWith("|"))
    .join("\n")
    .split(/\n\s*\n|\n(?=\s*- )/)
    .map(norm);
}

/** The sentence that grants the permission for #7ff0b0 ("allowed for the lamps ..."). */
function permissionSentence(text) {
  const hit = norm(text)
    .split(/(?<=\.)\s/)
    .find((x) => /allowed for/.test(x) && x.includes("lamps"));
  return hit ?? "";
}

/** The physical table row of D-17; whitespace is normalised only after the row is taken. */
function d17Row() {
  const line = read(HANDOFF)
    .split("\n")
    .find((l) => l.startsWith("| D-17 |"));
  if (!line) throw new Error("no D-17 row");
  return norm(line);
}

/** The three columns of the §3.8 table row whose first column starts with `key` (searched in §3.8 only). */
function row(key) {
  const line = sectionLines(PIPELINE, "### 3.8").find((l) => l.startsWith(`| ${key}`));
  if (!line) throw new Error(`no table row starting with ${key} in 3.8`);
  const cells = line
    .split("|")
    .slice(1, -1)
    .map((c) => norm(c).trim());
  if (cells.length !== 3) throw new Error(`row ${key}: expected 3 columns, got ${cells.length}`);
  return { req: cells[0], by: cells[1], left: cells[2] };
}

const LATER_DL = /DL-(3[4-9]|[4-9]\d|\d{3,})/;

describe("each passage names the Blender route or points to DL-33", () => {
  it("13 §1 keeps the diffusion rule and adds Blender as the second origin", () => {
    const s = section(PIPELINE, "## 1.");
    expect(s).toContain(
      "**On the diffusion route, every shipped pixel originates from a diffusion sample.**",
    );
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
    expect(d17Row()).toContain("DL-33");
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
  it("05 §3 states the hero palette rule and the 16 slots", () => {
    const s = section(ART, "## 3.");
    expect(s).toContain("goggle green");
    expect(s).toContain("hero sheets only");
    expect(s).toContain("`home_palette.json` stays at 16 slots");
  });
  it("05 §3 states the green #7ff0b0 as DL-35 and DL-36 have it", () => {
    const s = section(ART, "## 3.");
    expect(s).toContain("#7ff0b0");
    expect(s).toContain("outside the 16 slots");
    expect(s).toContain("accepted exceptions");
    expect(s).toContain("being pale is never by itself a reason to refuse a colour");
    expect(s).toContain("not indexed");
  });
  it.each([
    ["05 §3", () => section(ART, "## 3.")],
    ["13 §3.8", () => section(PIPELINE, "### 3.8")],
    ["the gate README", () => read(README).split("### Blender renders")[1] ?? ""],
  ])("the permission sentence for #7ff0b0 in %s names the four uses and DL-35, DL-36", (_n, get) => {
    const sent = permissionSentence(get());
    expect(sent, "no permission sentence").not.toBe("");
    for (const k of [
      "lamps",
      "tear",
      "emitted light",
      "reflections",
      "resonance key",
      "occupied locker",
      "DL-35",
      "DL-36",
    ]) {
      expect(sent, k).toContain(k);
    }
  });
  it("13 §3.8 keeps the hero palette to hero sheets, 16 slots, and the citation rule", () => {
    const b = section(PIPELINE, "### 3.8");
    expect(b).toContain("hero sheets only");
    expect(b).toContain("`home_palette.json` stays at 16 slots");
    expect(b).toContain("#7ff0b0");
    expect(b).toContain("not indexed");
    expect(b).toContain(
      "The record cites DL-36 when its uses include the occupied locker slot, and DL-35 otherwise.",
    );
  });
  it.each([
    ["05 §3", ART, "## 3."],
    ["13 §3.0", PIPELINE, "### 3.0"],
    ["13 §3.8", PIPELINE, "### 3.8"],
  ])("%s addresses the hero's palette together with P-4 in one passage", (_n, rel, h) => {
    const hit = passages(rel, h).find(
      (x) => x.includes("hero's palette") && x.includes("P-4") && LATER_DL.test(x),
    );
    expect(hit, "passage").toBeDefined();
  });
  it("13 §3.0 addresses the hero's palette with the palette swap", () => {
    const hit = passages(PIPELINE, "### 3.0").find(
      (x) =>
        x.includes("hero's palette") && x.includes("P-4") && /swap/.test(x) && LATER_DL.test(x),
    );
    expect(hit, "passage").toBeDefined();
  });
  it.each([
    ["05 §3", ART, "## 3."],
    ["13 §3.8", PIPELINE, "### 3.8"],
  ])("%s addresses foreign palettes together with the lens green", (_n, rel, h) => {
    const hit = passages(rel, h).find(
      (x) => /foreign palettes?/i.test(x) && /lens green/.test(x) && LATER_DL.test(x),
    );
    expect(hit, "passage").toBeDefined();
  });
  it("HANDOFF D-17 and the gate README address P-4 for the hero's palette", () => {
    const d17 = d17Row();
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
  it("the conditions for project drawings and the lens limit are present in 3.8", () => {
    const s = section(PIPELINE, "### 3.8");
    expect(s).toMatch(/project drawings[^.]*author or script is recorded[^.]*accepted/);
    expect(s).toMatch(/only the goggle lens may use the green/);
  });
});

describe("the DL-33 requirements table", () => {
  const rows = () => section(PIPELINE, "### 3.8");
  const LENS = "Lens green only on the goggle lens; `#7ff0b0` only on its allowed uses";
  it("has a header and one row per requirement", () => {
    expect(rows()).toContain("| DL-33 requirement | Checked by |");
    for (const key of [
      "Clean rebuild",
      "Credits",
      "Ancestry",
      "Workflow contents",
      "Character checks",
      "Lens green",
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
  it.each([
    ["Credits", "palette-sweep"],
    ["Ancestry", "palette-sweep"],
    ["Workflow contents", "palette-sweep"],
    ["Character checks", "character-gate"],
    [LENS, "palette-sweep"],
    ["Committed generator", "palette-sweep"],
    ["Accepted references", "palette-sweep"],
    ["Motion source", "palette-sweep"],
    ["Palette and index meaning", "palette-sweep"],
    ["Transparency", "transparency-sweep"],
    ["Visibility", "visibility-sweep"],
  ])("row %s: its command stands in the Checked by column", (key, cmd) => {
    const r = row(key);
    expect(r.by).toContain(`\`asset-gate ${cmd}\``);
    for (const other of ["palette-sweep", "character-gate", "transparency-sweep", "visibility-sweep"]) {
      if (other !== cmd) expect(r.by, other).not.toContain(`\`asset-gate ${other}\``);
    }
  });
  it("the lens row's first column is the requirement itself", () => {
    expect(row("Lens green").req).toBe(LENS);
  });
  it.each(["Clean rebuild", "Cell fit", "P-4 for", "Human approval"])(
    "row %s says No command in the Checked by column",
    (key) => {
      expect(row(key).by).toMatch(/^No command/);
    },
  );
  it("Cell fit names check_cell_fit and a later card", () => {
    expect(row("Cell fit").by).toContain("check_cell_fit");
    expect(row("Cell fit").left).toContain("later card");
  });
  it("the ASSET_PROVENANCE.md row has no command, and palette-sweep checks the sidecar", () => {
    const r = row("`ASSET_PROVENANCE.md` row");
    expect(r.by).toMatch(/^No command/);
    expect(r.left).toContain("`asset-gate palette-sweep`");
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
  it("the README says palette-sweep checks both greens and people check where they appear", () => {
    const r = norm(read(README));
    expect(r).toContain("`palette-sweep` checks both greens against the register and the record");
    expect(r).toContain("People check that `#00b004` appears only on the goggle lens");
    expect(r).toContain("including whether a locker is occupied");
    expect(r).not.toMatch(/the lens material, the `ASSET_PROVENANCE.md`/);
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
    const rows = read(rel)
      .split("\n")
      .filter((l) => /^\| 20\d\d-\d\d-\d\d \|/.test(l) && l.includes("T-0482"));
    expect(rows.length, "row naming T-0482").toBeGreaterThan(0);
    expect(rows.some((r) => r.startsWith("| 2026-12-29 |") && r.includes("DL-33"))).toBe(true);
  });
});
