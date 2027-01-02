/**
 * T-0522: the chain-tear keys are rewards of their room's puzzle, not of what a universe hosts
 * (DL-13, DL-14, DL-17 and DL-38). Every check reads the text without the
 * changelog rows, because changelog rows are history and may still say "unique".
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const readDoc = (...p) => fs.readFileSync(path.join(REPO_ROOT, "docs", ...p), "utf8");
const isChangelogRow = (l) => /^\| \d{4}-\d{2}-\d{2} \|/.test(l);
const body = (text) =>
  text
    .split("\n")
    .filter((l) => !isChangelogRow(l))
    .join("\n");
const design = (name) => readDoc("design", name);
const lines = (text) => body(text).split("\n");
const line = (text, re) => lines(text).find((l) => re.test(l)) ?? "";
/** Text from the heading matching `re` up to the next heading of the same or higher level. */
const section = (text, re) => {
  const all = lines(text);
  const start = all.findIndex((l) => /^#{2,3} /.test(l) && re.test(l));
  if (start < 0) return "";
  const level = all[start].match(/^#+/)[0].length;
  let end = all.length;
  for (let i = start + 1; i < all.length; i++) {
    const m = all[i].match(/^(#+) /);
    if (m && m[1].length <= level) {
      end = i;
      break;
    }
  }
  return all.slice(start, end).join("\n");
};

/** The text of DL-38: up to the next "## DL-" heading, or the end of the file. */
const dl38 = (log) => {
  const start = log.indexOf("## DL-38 ");
  const next = log.slice(start + 1).search(/^## DL-/m);
  return next < 0 ? log.slice(start) : log.slice(start, start + 1 + next);
};

const DOCS = {
  "01": "01-vision.md",
  "03": "03-net-protocol.md",
  10: "10-time-and-progression.md",
  12: "12-tears.md",
  14: "14-vertical-slice.md",
  16: "16-level-design.md",
  19: "19-vertical-slice-hospital.md",
};

describe("Resonance Key — 14", () => {
  const text = design(DOCS[14]);
  const s5 = section(text, /^## 5\./);
  const s6 = section(text, /^## 6\./);
  it("§5 says solving the Records Room puzzle grants a rare-tier key from the capped pool", () => {
    expect(s5).toMatch(/Solving the Records Room puzzle grants the Resonance Key/);
    expect(s5).toMatch(/rare-tier item/);
    expect(s5).toMatch(/DL-13/);
    expect(s5).toMatch(/`11` §6/);
    expect(s5).toMatch(/capped spawn pool/);
  });
  it("§5 does not tie the key to a hosted unique, T-0107 or the old justification", () => {
    expect(s5).not.toMatch(/unique/i);
    expect(s5).not.toMatch(/hosted/i);
    expect(s5).not.toMatch(/T-0107/);
    expect(s5).not.toMatch(/deliberate, not an oversight/i);
    expect(s5).not.toMatch(/social gate/i);
  });
  it("§5 keeps the Climax slot separate from the key (DL-17)", () => {
    expect(s5).toMatch(/Climax room/i);
    expect(s5).toMatch(/`11` §7/);
    expect(s5).toMatch(/separate from the key/);
    expect(s5).toMatch(/DL-17/);
  });
  it("§5 and §6 point at 12 §3a for the transfer and the duration", () => {
    expect(s5).toMatch(/`12` §3a/);
    expect(s6).toMatch(/`12` §3a/);
  });
  it("§6 cost row names a rare-tier Resonance Key", () => {
    const row = line(s6, /^\| Cost \|/);
    expect(row).toMatch(/Resonance Key/);
    expect(row).toMatch(/rare-tier/);
    expect(row).toMatch(/DL-13/);
    expect(row).not.toMatch(/unique/i);
  });
  it("item table: rare, source is the puzzle reward of the Records Room", () => {
    const row = line(text, /^\| \*\*Resonance Key\*\* \|/);
    expect(row).toMatch(/\| Rare \|/);
    expect(row).toMatch(/Puzzle reward, Records Room/);
    expect(row).not.toMatch(/unique|Climax/i);
  });
  it("room table: Records Room is the Climax room by DL-17, slot separate from the key", () => {
    const row = line(text, /^\| `signal_tower\.records_room` \|/);
    expect(row).toMatch(/Climax Room/);
    expect(row).toMatch(/`11` §7/);
    expect(row).toMatch(/DL-17/);
    expect(row).toMatch(/separate from the key/);
    expect(row).not.toMatch(/unique/i);
  });
  it("the entry circularity sentence no longer calls the room the source of a unique", () => {
    expect(body(text)).not.toMatch(/source\* of a unique/);
    expect(body(text)).not.toMatch(/T-0107/);
    expect(body(text)).not.toMatch(/depends on a unique/i);
  });
});

describe("Release Order — 19", () => {
  const text = design(DOCS[19]);
  const s5 = section(text, /^## 5\./);
  const s6 = section(text, /^## 6\./);
  it("§5 says solving the Nurses' Station puzzle grants a rare-tier key from the capped pool", () => {
    expect(s5).toMatch(/Solving the Nurses' Station puzzle grants the Release Order/);
    expect(s5).toMatch(/rare-tier item/);
    expect(s5).toMatch(/DL-13/);
    expect(s5).toMatch(/`11` §6/);
    expect(s5).toMatch(/capped spawn pool/);
  });
  it("§5 does not tie the key to a hosted unique", () => {
    expect(s5).not.toMatch(/unique/i);
    expect(s5).not.toMatch(/hosted/i);
    expect(s5).not.toMatch(/social gate/i);
  });
  it("§5 keeps the Climax slot separate from the key (DL-17)", () => {
    expect(s5).toMatch(/Climax room/i);
    expect(s5).toMatch(/`11` §7/);
    expect(s5).toMatch(/separate from the key/);
    expect(s5).toMatch(/DL-17/);
  });
  it("§5 and §6 point at 12 §3a for the transfer and the duration", () => {
    expect(s5).toMatch(/`12` §3a/);
    expect(s6).toMatch(/`12` §3a/);
  });
  it("§6 cost row names a rare-tier Release Order", () => {
    const row = line(s6, /^\| Cost \|/);
    expect(row).toMatch(/Release Order/);
    expect(row).toMatch(/rare-tier/);
    expect(row).toMatch(/DL-13/);
    expect(row).not.toMatch(/unique/i);
  });
  it("item table: rare, source is the puzzle reward of the Nurses' Station", () => {
    const row = line(text, /^\| \*\*Release Order\*\* \|/);
    expect(row).toMatch(/\| Rare \|/);
    expect(row).toMatch(/Puzzle reward, Nurses' Station/);
    expect(row).not.toMatch(/unique|Climax/i);
  });
  it("room table: Nurses' Station says the same, with the Climax slot separate (DL-17)", () => {
    const row = line(text, /^\| `hospital\.nurses_station` \|/);
    expect(row).toMatch(/Climax/);
    expect(row).toMatch(/puzzle grants/);
    expect(row).toMatch(/Release Order/);
    expect(row).toMatch(/rare-tier/);
    expect(row).toMatch(/DL-17/);
    expect(row).toMatch(/separate from the key/);
    expect(row).not.toMatch(/unique/i);
  });
});

describe("12 — Tears", () => {
  const text = design(DOCS[12]);
  const s3a = section(text, /^### 3a\./);
  const s4 = section(text, /^## 4\./);
  it("§3a states transfer, never destroy, and about one week per identity and variant", () => {
    expect(s3a).toMatch(/`transfer`, never `destroy`/);
    expect(s3a).toMatch(/about one week/);
    expect(s3a).toMatch(/identity and variant/);
    expect(s3a).toMatch(/not only for this run/);
    expect(s3a).toMatch(/DL-13/);
  });
  it("§3a keeps the tear open until a run under way ends, unless the universe collapses", () => {
    expect(s3a).toMatch(/If the week ends during a run, the tear stays open until that run ends/);
    expect(s3a).toMatch(/unless the universe collapses first/);
  });
  it("§3a no longer says the tear stays open for the rest of the run", () => {
    expect(body(text)).not.toMatch(/rest of the run/);
  });
  it("§3a names the key as a rare-tier item without a unique", () => {
    expect(s3a).not.toMatch(/unique/i);
  });
  it("§4 no longer says tears are always crossable", () => {
    expect(s4).not.toMatch(/always crossable/i);
    expect(s4).toMatch(/pocket tear can always be crossed/);
    expect(s4).toMatch(/chain tear needs its key while it is not open/);
  });
  it("§4 keeps that another player's trace is no hard gate", () => {
    expect(s4).toMatch(/thematic, not a hard gate/);
  });
});

describe("16 — Level Design", () => {
  const l = line(design(DOCS[16]), /^- \*\*Tear — exactly one per archetype/);
  it("says a chain tear is opened with a rare-tier key (DL-13)", () => {
    expect(l).toMatch(/opened with a rare-tier key/);
    expect(l).toMatch(/DL-13/);
    expect(l).not.toMatch(/unique-keyed/);
  });
  it("keeps the rest of the line", () => {
    expect(l).toMatch(/exactly 3 archetypes per run/);
    expect(l).toMatch(/free pocket tear/);
    expect(l).toMatch(/chain crossings stay home-palette/);
  });
});

describe("10 — Time and progression", () => {
  const text = design(DOCS[10]);
  const s3 = section(text, /^## 3\./);
  const s4 = section(text, /^## 4\./);
  it("§3 keeps the three tiers and adds a chain-tear row", () => {
    expect(line(s3, /^\| \*\*Tactical\*\* \| minutes/)).not.toBe("");
    expect(line(s3, /^\| \*\*Session\*\* \| hours – days/)).not.toBe("");
    expect(line(s3, /^\| \*\*Unique-keyed\*\* \| \*\*~1 week\*\*/)).not.toBe("");
    const row = line(s3, /^\| \*\*Chain tear\*\*/);
    expect(row).toMatch(/rare-tier key/);
    expect(row).toMatch(/about one week/);
    expect(row).toMatch(/until the end of a run that is under way/);
    expect(row).toMatch(/DL-13/);
  });
  it("§3 no longer claims only unique-keyed unlocks accumulate or survive", () => {
    expect(s3).not.toMatch(/The only thing that accumulates/);
    expect(s3).not.toMatch(/Nothing else survives/);
    expect(s3).toMatch(/chain-tear unlocks/);
  });
  it("§4 limits the race to locks that a unique opened", () => {
    expect(s4).toMatch(/only locks that a unique opened, not chain tears/);
    expect(s4).toMatch(/does not replace the exit condition in `01` §5/);
    expect(s4).toMatch(/several uniques held at the same time/);
  });
});

describe("01 — Vision", () => {
  const l = line(design(DOCS["01"]), /^\*\*The 3 archetypes have a sequence/);
  it("says the key is a rare-tier puzzle reward, not a social gate", () => {
    expect(l).toMatch(/rare-tier puzzle reward/);
    expect(l).toMatch(/DL-13/);
    expect(l).not.toMatch(/social gate/);
    expect(l).not.toMatch(/exit-condition/);
  });
  it("keeps the exit condition on uniques", () => {
    expect(body(design(DOCS["01"]))).toMatch(/several unique items held simultaneously/);
  });
});

describe("DESIGN.md — the open question is closed", () => {
  const text = readDoc("DESIGN.md");
  const row = line(text, /Settle the chain-tear key/);
  it("marks the row closed by DL-13 with both answers", () => {
    expect(row).toMatch(/closed by DL-13/i);
    expect(row).toMatch(/about one week for each identity and variant/);
    expect(row).toMatch(/rare-tier key/);
  });
  it("leaves the other rows alone", () => {
    expect(text).toMatch(/\| 2 \| \*\*Clean up two self-contradictions in `12`\*\*/);
    expect(text).toMatch(/\| 4 \| \*\*A-3 estimate\*\*/);
  });
});

describe("03 — the protocol carries the rules", () => {
  const text = design(DOCS["03"]);
  const b = body(text);
  it("POST /v1/unlocks needs transfer_id exactly when via_item_id is present", () => {
    expect(b).toMatch(/POST\s+\/v1\/unlocks\s+\{[^}]*via_item_id\?[^}]*transfer_id\?/);
    expect(b).toMatch(/`transfer_id` exactly when `via_item_id` is present/);
    expect(b).toMatch(/transfer of the kind `use`/);
    expect(b).toMatch(/An unlock without an item carries none/);
  });
  it("the receipt of such a transfer carries the expires_at of the unlock", () => {
    expect(b).toMatch(/receipt[^\n]*`expires_at` of the unlock/);
  });
  it("3006 ALREADY_UNLOCKED is in the error table: lost, key and expiry unchanged", () => {
    const row = line(text, /^\| 3006 \|/);
    expect(row).toMatch(/`ALREADY_UNLOCKED`/);
    expect(row).toMatch(/`lost`/);
    expect(row).toMatch(/key and expiry unchanged/);
  });
});

describe("decision log — DL-38 holds the four rules", () => {
  const log = readDoc("decision-log.md");
  const heads = [...log.matchAll(/^## (DL-\d+) /gm)].map((m) => m[1]);
  const entry = dl38(log);
  it("comes directly after DL-37, with the next free number", () => {
    expect(heads.indexOf("DL-38")).toBe(heads.indexOf("DL-37") + 1);
    expect(heads.filter((h) => h === "DL-38")).toHaveLength(1);
  });
  it("names Claude and Codex, the date and the basis", () => {
    expect(entry).toMatch(/\*\*Decided by:\*\* Claude and Codex/);
    expect(entry).toMatch(/\*\*Date:\*\* 2026-12-29/);
    expect(entry).toMatch(/DL-13/);
  });
  it("holds rule 1: the tear stays open until the run ends; a collapse ends it at once", () => {
    expect(entry).toMatch(/until that run ends/);
    expect(entry).toMatch(/collapse of the universe still ends it at once/);
  });
  it("holds rule 2: chain tears are not part of the final race", () => {
    expect(entry).toMatch(/Chain tears do not count towards the final race/);
    expect(entry).toMatch(/`10` section 4/);
    expect(entry).toMatch(/`01` section 5/);
  });
  it("holds rule 3: a key on an open lock is refused", () => {
    expect(entry).toMatch(/already open is refused/);
    expect(entry).toMatch(/keeps the key/);
    expect(entry).toMatch(/keeps its expiry time/);
  });
  it("holds rule 4: an unlock that spends an item carries a transfer_id", () => {
    expect(entry).toMatch(/spends an item is a transfer/);
    expect(entry).toMatch(/`transfer_id`/);
  });
});

describe("decision log — DL-38 rules 5 to 9 (1 January 2027)", () => {
  const entry = dl38(readDoc("decision-log.md"));
  it("has rules 5 to 9, each by Claude and Codex on 1 January 2027, reversible by Dennie", () => {
    for (const n of [5, 6, 7, 8, 9]) {
      expect(entry, "rule " + n).toMatch(new RegExp("^" + n + "\\. ", "m"));
    }
    const marks = entry.match(/Claude and Codex, 1 January 2027\. Dennie can reverse it\./g) ?? [];
    expect(marks, "each of rules 5 to 9 carries the mark").toHaveLength(5);
  });
  it("has the paragraphs on farming and on what is not built", () => {
    expect(entry).toMatch(/What limits farming, and what does not\./);
    expect(entry).toMatch(/Not built yet\./);
  });
  it("rule 5 makes the puzzle always deliver, as the only exception to INV-6", () => {
    expect(entry).toMatch(/always delivers its chain-tear key/);
    expect(entry).toMatch(/only exception\s+to INV-6/);
  });
  it("rule 4 ties use, unlock and receipt into one transaction through /v1/unlocks only", () => {
    expect(entry).toMatch(/one\s+transaction/);
    expect(entry).toMatch(/`POST \/v1\/unlocks` only/);
  });
});

describe("03 — use, unlock and receipt (1 January 2027)", () => {
  const text = design(DOCS["03"]);
  const b = body(text);
  it("POST /v1/unlocks answers 201 for a new unlock and 200 for an item use", () => {
    expect(b).toMatch(/-> 201 \{ expires_at \}\s+\(no item\)/);
    expect(b).toMatch(/-> 200 <receipt>\s+\(via_item_id\)/);
  });
  it("expires_at is in the receipt's code block", () => {
    const m = b.match(/### Receipt[\s\S]*?```[\s\S]*?```/);
    expect(m?.[0] ?? "").toMatch(/"expires_at"/);
  });
  it("the kinds of POST /v1/transfers do not contain use", () => {
    const kindLine = b.split("\n").find((l) => /"kind": "leave"/.test(l)) ?? "";
    expect(kindLine).not.toMatch(/"use"/);
  });
  it("2005 INVALID_TRANSFER_KIND is in the error table", () => {
    expect(line(text, /^\| 2005 \|/)).toMatch(/INVALID_TRANSFER_KIND/);
  });
  it("§5 returns a stored receipt first and makes use, unlock and receipt one transaction", () => {
    const s5 = section(text, /^## 5\./);
    expect(s5).toMatch(/only way to use an item on a lock/);
    expect(s5).toMatch(/one transaction/);
    expect(s5).toMatch(/stored receipt[^\n]*is returned first, before the server asks whether the lock is open/);
  });
});

describe("04 — data model (1 January 2027)", () => {
  const text = design("04-data-model.md");
  it("transfer_receipt has expires_at", () => {
    const m = body(text).match(/transfer_receipt\s*\([\s\S]*?\n\);/);
    expect(m?.[0] ?? "").toMatch(/expires_at\s+TIMESTAMPTZ NULL/);
  });
  it("§6 says a successful unlock that spends an item is one transaction", () => {
    expect(section(text, /^## 6\./)).toMatch(/successful unlock that spends an item is one transaction/);
  });
});

describe("the puzzle always delivers its key (DL-38)", () => {
  it("07 §4 names the exception", () => {
    const s = section(design("07-items-economy.md"), /^## 4\./);
    expect(s).toMatch(/chain-tear key/);
    expect(s).toMatch(/DL-38/);
    expect(s).toMatch(/exception/i);
  });
  it("08 INV-6 names the exception", () => {
    const row = line(design("08-invariants.md"), /^\| \*\*INV-6\*\*/);
    expect(row).toMatch(/One named exception:\*\* a chain-tear puzzle always delivers its key/);
    expect(row).toMatch(/DL-38/);
  });
  it("11 §6 names the exception and when a solve grants none", () => {
    const s = section(design("11-moment-to-moment.md"), /^## 6\./);
    expect(s).toMatch(/chain-tear key is always delivered \(DL-38\)/);
    expect(s).toMatch(/grants none while the tear is open/);
  });
  it("11 §7 says the exception never applies to the Climax slot", () => {
    const s = section(design("11-moment-to-moment.md"), /^## 7\./);
    expect(s).toMatch(/exception for chain-tear keys in §6 never applies to this slot/);
  });
  it("14 §5 and 19 §5 name the exception and DL-38", () => {
    for (const k of [14, 19]) {
      const s = section(design(DOCS[k]), /^## 5\./);
      expect(s, String(k)).toMatch(/delivers it anyway/);
      expect(s, String(k)).toMatch(/DL-38/);
    }
  });
  it("14 §11 is true again when P is 1", () => {
    expect(section(design(DOCS[14]), /^## 11\./)).toMatch(/even when P is 1 \(DL-38\)/);
  });
  it("19 §5 and both vial rows say the vials belong to the puzzle", () => {
    const text = design(DOCS[19]);
    expect(section(text, /^## 5\./)).toMatch(/They belong to the puzzle/);
    for (const re of [/^\| \*\*Sedative Vial\*\* \|/, /^\| \*\*Antiseptic Vial\*\* \|/]) {
      expect(line(text, re)).toMatch(/puzzle part/);
    }
  });
});

// Missing until the review of PR 526 on 1 January 2027 (ANSWER-112): these passages were there, untested.
describe("the limits of the chain-tear key (DL-38, rules 6 to 9)", () => {
  const entry = dl38(readDoc("decision-log.md"));
  const section6 = section(design("11-moment-to-moment.md"), /^## 6\./);
  it("rule 6: at most one key in each decay period, for each identity and variant", () => {
    expect(entry).toMatch(/At most one key in each decay period of the puzzle \(`11` section 6\), for each\s+identity and variant/);
    expect(section6).toMatch(/at most once in each decay period of the puzzle, for each identity and variant/);
  });
  it("rule 6: none while the solver holds a key of this type", () => {
    expect(entry).toMatch(/none while the\s+solver holds a key of this type/);
    expect(section6).toMatch(/or while the solver already holds a key of this type/);
    expect(section(design(DOCS[19]), /^## 5\./)).toMatch(/or the solver already holds this key/);
  });
  it("rule 7: a key that bleeds while its type is above its cap does not land", () => {
    expect(entry).toMatch(/bleeds while its type is above its\s+cap does not land/);
    expect(section(design("07-items-economy.md"), /^## 4\./)).toMatch(/bleeds while its type is above its cap never lands \(DL-38\)/);
    expect(line(design("04-data-model.md"), /^\*\*On bleed, the sweep/)).toMatch(/bleeds while its type is above its cap never gets one \(DL-38\)/);
  });
  it("rule 8: a solo player's used key lands in their own universe", () => {
    expect(entry).toMatch(/If there is no other player, a used chain-tear key lands in the\s+user's own universe/);
    expect(line(design("07-items-economy.md"), /^\| \*\*Use\*\* \|/)).toMatch(/If there is no other player, a used chain-tear key lands in your own universe \(DL-38\)/);
    expect(section(design(DOCS[12]), /^### 3a/)).toMatch(/if there is no other player, it lands in the user's own universe, DL-38/);
  });
  it("rule 9: the two vials are always there while the puzzle is unsolved", () => {
    expect(entry).toMatch(/They are always there while it is unsolved/);
    const text = design(DOCS[19]);
    expect(section(text, /^## 5\./)).toMatch(/are always there while it is unsolved/);
    expect(line(text, /^\| \*\*Sedative Vial\*\* \|/)).toMatch(/Always in Ward North/);
    expect(line(text, /^\| \*\*Antiseptic Vial\*\* \|/)).toMatch(/Always in the Stairwell/);
  });
  const invariant = (n) => line(design("08-invariants.md"), new RegExp(`^\\| \\*\\*INV-${n}\\*\\* \\|`));
  it("08 INV-3 counts a bleed that doesn't land, the transmute sink, and a puzzle's key as a spawn", () => {
    expect(invariant(3)).toMatch(/spawns − unlanded_bleeds − transmute_sink/);
    expect(invariant(3)).toMatch(/A chain-tear key from its puzzle counts as a spawn/);
  });
  it("08 INV-7 excepts chain-tear keys from the floor and names their guarantee", () => {
    expect(invariant(7)).toMatch(/∈ gating_set`, except chain-tear keys:/);
    expect(invariant(7)).toMatch(/its puzzle delivers it even when none exists and the cap is 0 \(DL-38\)/);
  });
  it("08 INV-8 tests a chain-tear key by its puzzle, not by the network", () => {
    expect(invariant(8)).toMatch(/test instead that its puzzle delivers it without help from another player/);
    expect(invariant(8)).toMatch(/earning a lost key again can take longer than the universe has left \(DL-38\)/);
  });
});

describe("custody_depth counts changes of custody, not universes", () => {
  const items = design("07-items-economy.md");
  it("07 §1 says so at the field and at the lore line", () => {
    expect(line(items, /^ {2}custody_depth /)).toMatch(/how many times it changed custody/);
    expect(line(items, /^- `custody_depth` is free lore/)).toMatch(/counts changes of custody, not different universes/);
  });
  it("08 INV-5 holds for a used key that lands in the same universe", () => {
    const row = line(design("08-invariants.md"), /^\| \*\*INV-5\*\*/);
    expect(row).toMatch(/strictly increases on transfer\. Never decreases, never resets\./);
    expect(row).toMatch(/counts changes of custody, so it also rises when a used key lands in the same universe \(DL-38\)/);
  });
});

it("DESIGN.md states no number of DL-38's rules, which would go stale", () => {
  const row = line(readDoc("DESIGN.md"), /Settle the chain-tear key/);
  expect(row).toMatch(/follow-up rules are DL-38/);
  expect(row).not.toMatch(/(two|three|four|five|six|seven|eight|nine|\d+) follow-up rules/i);
});

describe("changelog rows", () => {
  for (const key of ["01", "03", "10", "12", "14", "16", "19"]) {
    it(`${DOCS[key]} has one new row naming T-0522, DL-13 and DL-17`, () => {
      const rows = design(DOCS[key])
        .split("\n")
        .filter((l) => isChangelogRow(l) && /T-0522/.test(l) && !/T-0493/.test(l));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatch(/DL-13/);
      expect(rows[0]).toMatch(/DL-17/);
    });
  }
  it("T-0493's row in 14 points at T-0522 instead of the open question", () => {
    const row = design(DOCS[14])
      .split("\n")
      .find((l) => /^\| 2026-12-28 \|[^\n]*T-0493/.test(l));
    expect(row).not.toMatch(/Open question for @DennieSeth/);
    expect(row).toMatch(/T-0522 settles/);
  });
});
