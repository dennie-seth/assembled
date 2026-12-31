import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, resolve, relative } from "node:path";
import { fileURLToPath } from "node:url";

// The two current design documents. No instruction anywhere may order them deleted.
const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const PROTECTED_FILES = ["docs/design/03-net-protocol.md", "docs/design/04-data-model.md"];
const SCANNED_ROOTS = ["docs", ".claude"];

const NAMES = /03-net-protocol|04-data-model|`0[34]`/;
// `delete` / `rm` as a word. "deleted", "deleting", "deletes" are not orders.
const ORDER = /\b(delete|rm)\b/i;
// A delete word inside a quotation is a warning quoting the old instruction.
// Complete quotations (straight or curly) are found left to right; each one
// that contains an order is masked. A quote that is never closed masks nothing.
const QUOTE_OPEN = /["\u201c]/;
const QUOTE_CLOSE = /["\u201d]/;

function maskQuotedOrders(line) {
  let out = "";
  let pos = 0;
  while (pos < line.length) {
    const rest = line.slice(pos);
    const open = rest.search(QUOTE_OPEN);
    if (open < 0) break;
    const close = rest.slice(open + 1).search(QUOTE_CLOSE);
    if (close < 0) break;
    const end = open + 1 + close + 1;
    const quotation = rest.slice(open, end);
    out += rest.slice(0, open) + (ORDER.test(quotation) ? " " : quotation);
    pos += end;
  }
  return out + line.slice(pos);
}

function findDeleteOrders(text) {
  const hits = [];
  text.split("\n").forEach((line, i) => {
    // The file name is looked for in the whole line, the order only outside masked quotations.
    if (!NAMES.test(line) || !ORDER.test(maskQuotedOrders(line))) return;
    hits.push({ line: i + 1, text: line });
  });
  return hits;
}

function markdownUnder(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...markdownUnder(p));
    else if (name.endsWith(".md")) out.push(p);
  }
  return out;
}

describe("findDeleteOrders (the detector can fail)", () => {
  it("reports the old handoff wording", () => {
    for (const l of [
      "| `03-net-protocol.md` | **written** | Repo copy is wrong — delete it and commit this |",
      "**The repo's `03` and `04` are not merely stale.** Delete, do not edit.",
      "1. **Commit `03` and `04`** — Delete the repo's wrong copies first; do not merge them.",
      "**Rescope to: delete the repo's wrong copies, commit `03`, `04`, and `17`.**"
    ]) expect(findDeleteOrders(l)).toHaveLength(1);
  });

  it("reports the old design overview wording", () => {
    expect(findDeleteOrders("| 7 | **Commit `03`, `04`, `17`** | Delete the repo's `03`/`04` first |")).toHaveLength(1);
  });

  it("reports the old index wording", () => {
    expect(findDeleteOrders("4. **Delete** the repo's `03-net-protocol.md` and `04-data-model.md` and commit the versions")).toHaveLength(1);
  });

  it("does not report the archived index warning that quotes the old instruction", () => {
    const l = '> - **§3 step 4** says *"Delete `03-net-protocol.md` and `04-data-model.md`, then rewrite."* True on 08-02. Following this deletes good work.';
    expect(findDeleteOrders(l)).toEqual([]);
  });

  it("reports a line with a quoted old instruction followed by a real order", () => {
    const l = 'Step 4 said *"Delete `03-net-protocol.md` and rewrite."* Do that: delete `04-data-model.md` now.';
    expect(findDeleteOrders(l)).toHaveLength(1);
  });

  it("does not report a line whose only order is inside the quotation", () => {
    const l = "Step 4 said \u201cDelete `03-net-protocol.md` first\u201d, which was wrong for `04`.";
    expect(findDeleteOrders(l)).toEqual([]);
  });

  it("finds an order after a quotation whose closing quote could be mistaken for an opening one", () => {
    expect(findDeleteOrders('"Old text" delete `04` now')).toHaveLength(1);
  });

  it("does not report an order that sits wholly inside a quotation", () => {
    expect(findDeleteOrders('"Please delete `04` now"')).toEqual([]);
  });

  it("reports a real order after a quotation that ends in a full stop", () => {
    expect(findDeleteOrders('Step 4 said "Delete `03`." Do that: delete it.')).toHaveLength(1);
  });

  it("reports an order whose file name is in quotes", () => {
    expect(findDeleteOrders('delete "04-data-model.md"')).toHaveLength(1);
  });

  it("masks nothing for a quote that is never closed", () => {
    expect(findDeleteOrders('"Delete `03` first')).toHaveLength(1);
  });

  it("does not report deleting rows or a deleted radius query", () => {
    expect(findDeleteOrders("The sweep worker in `04` deletes expired rows.")).toEqual([]);
    expect(findDeleteOrders("The radius query in `03` was deleted.")).toEqual([]);
  });
});

describe("repository docs", () => {
  it.each(PROTECTED_FILES)("%s exists", (f) => {
    expect(existsSync(join(REPO, f))).toBe(true);
  });

  it("no Markdown file under docs/ or the agent config dir orders either document deleted", () => {
    const offenders = [];
    for (const root of SCANNED_ROOTS) {
      for (const file of markdownUnder(join(REPO, root))) {
        for (const h of findDeleteOrders(readFileSync(file, "utf8"))) {
          offenders.push(`${relative(REPO, file)}:${h.line}: ${h.text.trim().slice(0, 100)}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
