/**
 * T-0493: one value for each rule. The chain-tear key is rare-tier (DL-13, standing per DL-14 and
 * DL-17), and held items bleed in 60-75 minutes (DL-20). The documents and the comments in
 * `client/tear_node.gd` must say so; the exit condition still needs uniques.
 *
 * T-0522: the chain-tear checks look at each passage by itself and never at the changelog rows,
 * so one passage going back to "unique" fails even while another passage (or a history row) still
 * says rare-tier.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (...p) => fs.readFileSync(path.join(REPO_ROOT, ...p), "utf8");

// Changelog rows are history; only the body has to carry the current rule.
const bodyLines = (name) =>
  read("docs", "design", name)
    .split("\n")
    .filter((l) => !/^\| \d{4}-\d{2}-\d{2} \|/.test(l));
const findLine = (name, re) => {
  const l = bodyLines(name).find((x) => re.test(x));
  expect(l, `${name}: no line matches ${re}`).toBeDefined();
  return l;
};
/** Lines from the heading matching `re` up to the next heading of the same or higher level. */
const sectionOf = (name, re) => {
  const all = bodyLines(name);
  const start = all.findIndex((l) => /^#{2,3} /.test(l) && re.test(l));
  expect(start, `${name}: no heading matches ${re}`).toBeGreaterThanOrEqual(0);
  const level = all[start].match(/^#+/)[0].length;
  const out = [all[start]];
  for (const l of all.slice(start + 1)) {
    const m = l.match(/^(#+) /);
    if (m && m[1].length <= level) break;
    out.push(l);
  }
  return out;
};
const lineIn = (lines, re) => {
  const l = lines.find((x) => re.test(x));
  expect(l, `no line matches ${re}`).toBeDefined();
  return l;
};
const isRareNotUnique = (l) => {
  expect(l).toMatch(/rare-tier|\| Rare \|/);
  expect(l).not.toMatch(/unique/i);
};

describe("chain-tear key is rare-tier — each passage by itself", () => {
  it("14 §5 reward heading of the Resonance Key", () => {
    const l = lineIn(sectionOf("14-vertical-slice.md", /^## 5\./), /^\*\*Reward — Resonance Key/);
    isRareNotUnique(l);
    expect(l).toMatch(/DL-13/);
  });
  it("19 §5 reward heading of the Release Order", () => {
    const l = lineIn(sectionOf("19-vertical-slice-hospital.md", /^## 5\./), /^\*\*Reward — Release Order/);
    isRareNotUnique(l);
    expect(l).toMatch(/DL-13/);
  });
  it("14 §6 cost row of the chain tear", () => {
    const l = lineIn(sectionOf("14-vertical-slice.md", /^## 6\./), /^\| Cost \|/);
    isRareNotUnique(l);
    expect(l).toMatch(/DL-13/);
  });
  it("19 §6 cost row of the chain tear", () => {
    const l = lineIn(sectionOf("19-vertical-slice-hospital.md", /^## 6\./), /^\| Cost \|/);
    isRareNotUnique(l);
    expect(l).toMatch(/DL-13/);
  });
  it("12 names the key as rare-tier in the crossing table and the chain row of §3a", () => {
    for (const re of [/^\| \*\*Cost\*\* \|/, /^\| \*\*Chain\*\* \|/]) {
      const l = findLine("12-tears.md", re);
      isRareNotUnique(l);
      expect(l).toMatch(/DL-13/);
    }
  });
  it("12 §3a body cites DL-13 for the key without calling it unique", () => {
    const l = lineIn(sectionOf("12-tears.md", /^### 3a\./), /^\*\*Chain-tear key semantics/);
    expect(l).toMatch(/DL-13/);
    expect(l).not.toMatch(/unique/i);
  });
  it("01 §7 line that names the key", () => {
    const l = findLine("01-vision.md", /^\*\*The 3 archetypes have a sequence/);
    isRareNotUnique(l);
    expect(l).toMatch(/DL-13/);
  });
  it("14 item-table row of the Resonance Key", () => {
    const l = findLine("14-vertical-slice.md", /^\| \*\*Resonance Key\*\* \|/);
    expect(l).toMatch(/\| Rare \|/);
    expect(l).not.toMatch(/unique/i);
  });
  it("19 item-table row of the Release Order", () => {
    const l = findLine("19-vertical-slice-hospital.md", /^\| \*\*Release Order\*\* \|/);
    expect(l).toMatch(/\| Rare \|/);
    expect(l).not.toMatch(/unique/i);
  });
  it("no passage says a chain tear is unique-keyed", () => {
    for (const name of [
      "01-vision.md",
      "12-tears.md",
      "14-vertical-slice.md",
      "19-vertical-slice-hospital.md",
    ]) {
      const body = bodyLines(name).join("\n");
      expect(body, name).not.toMatch(/chain tears?,? unlocked with a held unique/i);
      expect(body, name).not.toMatch(/a held unique — same/i);
      expect(body, name).not.toMatch(/unique-keyed (unlock|first-cross)/i);
      expect(body, name).not.toMatch(/\((Resonance Key|Release Order|key),? ?\)?unique/i);
      expect(body, name).not.toMatch(/\*\*(Resonance Key|Release Order)\*\* \| Unique/);
    }
  });
  it("each document still has a T-0493 changelog row", () => {
    for (const name of [
      "01-vision.md",
      "12-tears.md",
      "14-vertical-slice.md",
      "19-vertical-slice-hospital.md",
    ]) {
      expect(read("docs", "design", name), name).toMatch(/^\| 2026-12-28 \|[^\n]*T-0493/m);
    }
  });

  it("keeps the exit condition on uniques", () => {
    expect(bodyLines("01-vision.md").join("\n")).toMatch(
      /several unique items held simultaneously/,
    );
  });

  describe("DL-17: the room-table rows of the Climax rooms", () => {
    it("Records Room row is a Climax Room", () => {
      const l = findLine("14-vertical-slice.md", /^\| `signal_tower\.records_room` \|/);
      expect(l).toMatch(/Climax Room/);
      expect(l).toMatch(/DL-17/);
      expect(l).not.toMatch(/unique/i);
    });
    it("Nurses' Station row is Climax", () => {
      const l = findLine("19-vertical-slice-hospital.md", /^\| `hospital\.nurses_station` \|/);
      expect(l).toMatch(/Climax/);
      expect(l).toMatch(/DL-17/);
      expect(l).not.toMatch(/unique/i);
    });
  });
});

describe("held items bleed in 60-75 minutes", () => {
  const items = read("docs", "design", "07-items-economy.md");
  const handoff = read("docs", "HANDOFF.md");

  it("07 says 60–75 min in the timer table and the unique note, citing DL-20", () => {
    expect(items).toMatch(/\| \*\*Held\*\* \|[^\n]*\*\*60–75 min\*\*/);
    expect(items).toMatch(/A 60–75 min timer \(DL-20\) makes holding several/);
    expect(items).toMatch(/DL-20/);
    expect(items).not.toMatch(/\*\*60–90 min\*\*/);
    expect(items).not.toMatch(/A 60–90 min timer/);
  });
  it("07 has a T-0493 changelog row", () => {
    expect(items).toMatch(/^\| 2026-12-28 \|[^\n]*T-0493/m);
  });
  it("HANDOFF D-9 says 60–75 min and cites DL-20", () => {
    const row = handoff.split("\n").find((l) => l.startsWith("| D-9 "));
    expect(row).toMatch(/held bleed 60–75 min/);
    expect(row).toMatch(/DL-20/);
  });
});

describe("client/tear_node.gd comments", () => {
  const src = read("client", "tear_node.gd");
  const comments = src
    .split("\n")
    .filter((l) => l.trimStart().startsWith("##"))
    .join("\n")
    .replace(/req_unique/g, ""); // the parameter name stays; only the prose changes

  it("call the key a rare-tier item", () => {
    expect(comments).toMatch(/rare-tier/);
    expect(comments).not.toMatch(/unique/i);
  });
  it("keeps the variable names and behaviour", () => {
    expect(src).toMatch(/var _required_unique: String/);
    expect(src).toMatch(/req_unique: String = ""/);
    expect(src).toMatch(/inventory\.has\(_required_unique\)/);
  });
});
