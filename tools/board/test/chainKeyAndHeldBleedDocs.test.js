/**
 * T-0493: one value for each rule. The chain-tear key is rare-tier (DL-13, standing per DL-14
 * and DL-17), and held items bleed in 60-75 minutes (DL-20). The documents and the comments in
 * `client/tear_node.gd` must say so; the exit condition still needs uniques.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const read = (...p) => fs.readFileSync(path.join(REPO_ROOT, ...p), "utf8");

const CHAIN_DOCS = [
  "01-vision.md",
  "12-tears.md",
  "14-vertical-slice.md",
  "19-vertical-slice-hospital.md",
];

describe("chain-tear key is rare-tier", () => {
  for (const name of CHAIN_DOCS) {
    describe(name, () => {
      const text = read("docs", "design", name);
      // Changelog rows are history; only the body has to carry the current rule.
      const body = text
        .split("\n")
        .filter((l) => !/^\| \d{4}-\d{2}-\d{2} \|/.test(l))
        .join("\n");
      it("says a chain tear needs a held rare-tier item and cites DL-13", () => {
        expect(text).toMatch(/rare-tier/);
        expect(text).toMatch(/DL-13/);
      });
      it("no longer says a chain tear is unique-keyed", () => {
        expect(body).not.toMatch(/chain tears?,? unlocked with a held unique/i);
        expect(body).not.toMatch(/a held unique — same/i);
        expect(body).not.toMatch(/unique-keyed (unlock|first-cross)/i);
        expect(body).not.toMatch(/\((Resonance Key|Release Order|key),? ?\)?unique/i);
        expect(body).not.toMatch(/\*\*(Resonance Key|Release Order)\*\* \| Unique/);
      });
      it("has a T-0493 changelog row", () => {
        expect(text).toMatch(/^\| 2026-12-28 \|[^\n]*T-0493/m);
      });
    });
  }

  it("keeps the exit condition on uniques", () => {
    expect(read("docs", "design", "01-vision.md")).toMatch(
      /several unique items held simultaneously/,
    );
  });

  it("Climax rooms stay as DL-17 describes them", () => {
    const slice = read("docs", "design", "14-vertical-slice.md");
    expect(slice).toMatch(/Climax Room/);
    expect(read("docs", "design", "19-vertical-slice-hospital.md")).toMatch(/Climax/);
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
