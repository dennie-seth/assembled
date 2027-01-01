import fs from "node:fs";
const spec = fs.readFileSync(".t0522-spec.txt", "utf8").split("\n");
let file = null, mode = null, cur = null, buf = [];
const edits = {};
const flush = () => {
  if (!cur) return;
  cur.text = buf.join("\n");
  buf = [];
};
for (const l of spec) {
  if (l.startsWith("@@FILE ")) { file = l.slice(7).trim(); edits[file] = []; continue; }
  if (l === "@@OLD") { cur = { kind: "replace" }; edits[file].push(cur); mode = "old"; buf = []; continue; }
  if (l === "@@NEW") { cur.old = buf.join("\n"); buf = []; mode = "new"; continue; }
  if (l === "@@ROW" || l === "@@APPEND") { cur = { kind: l.slice(2).toLowerCase() }; edits[file].push(cur); mode = "one"; buf = []; continue; }
  if (l === "@@END") { cur.new = buf.join("\n"); cur = null; buf = []; continue; }
  buf.push(l);
}
const count = (s, sub) => s.split(sub).length - 1;
for (const [f, list] of Object.entries(edits)) {
  const p = "../../docs/" + f;
  let t = fs.readFileSync(p, "utf8");
  for (const e of list) {
    if (e.kind === "replace") {
      if (count(t, e.old) !== 1) throw new Error(f + ": old text occurs " + count(t, e.old) + "x: " + e.old.slice(0, 60));
      t = t.replace(e.old, () => e.new);
    } else if (e.kind === "row") {
      const ls = t.split("\n");
      const idx = ls.map((x, i) => (/^\| \d{4}-\d{2}-\d{2} \|/.test(x) && /T-0522/.test(x) && !/T-0493/.test(x) ? i : -1)).filter((i) => i >= 0);
      if (idx.length !== 1) throw new Error(f + ": " + idx.length + " T-0522 rows");
      const suf = " | Claude, rev. pending |";
      if (!ls[idx[0]].endsWith(suf)) throw new Error(f + ": row suffix");
      ls[idx[0]] = ls[idx[0]].slice(0, -suf.length) + e.new + suf;
      t = ls.join("\n");
    } else {
      t = t.replace(/\n*$/, "\n") + e.new + "\n";
    }
  }
  fs.writeFileSync(p, t);
}
// DL-38: replace to end of file
const p = "../../docs/decision-log.md";
let log = fs.readFileSync(p, "utf8");
const s = log.indexOf("## DL-38 ");
if (s < 0 || /^## DL-/m.test(log.slice(s + 1))) throw new Error("DL-38 not the last entry");
fs.writeFileSync(p, log.slice(0, s) + fs.readFileSync(".t0522-dl38.txt", "utf8"));
