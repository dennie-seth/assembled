/**
 * `docs/design/working-agreement.md`, v3: the merge rule and the quiet hours that are in force,
 * plus the sprint agreement that is not active yet.
 *
 * T-0461 committed v2 and pinned it to the exact bytes of the file attached to that card. v3 is
 * edited in the repo, so this checks what the document has to say instead of its hash.
 */
import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const AGREEMENT_DOC = path.join(REPO_ROOT, "docs", "design", "working-agreement.md");

describe("docs/design/working-agreement.md is the v3 working agreement", () => {
  let buf;
  let text;
  beforeAll(() => {
    buf = fs.existsSync(AGREEMENT_DOC) ? fs.readFileSync(AGREEMENT_DOC) : Buffer.alloc(0);
    text = buf.toString("utf8");
  });

  it("exists on the branch head", () => {
    expect(fs.existsSync(AGREEMENT_DOC), `missing file: ${AGREEMENT_DOC}`).toBe(true);
  });

  it("is UTF-8 with no BOM and no CRLF line endings", () => {
    expect(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf).toBe(false);
    expect(text.includes("\r")).toBe(false);
  });

  it("names Codex on the first line (not the earlier draft's 'Chat')", () => {
    const firstLine = text.split("\n")[0];
    expect(firstLine).toContain("Codex");
    expect(firstLine).not.toContain("Chat");
  });

  it("says which parts are in force and that the sprint loop is not", () => {
    expect(text).toContain("Status: v3, 27 December 2026");
    expect(text).toContain("are in force now");
    expect(text).toContain("The sprint loop is not active");
    expect(text).not.toContain("Nothing here is active");
  });

  it("names `develop` as the integration branch and says there is no `dev`", () => {
    expect(text).toContain("**`develop`** is the integration branch");
    expect(text).toContain("there is no `dev`");
  });

  it("states the merge rule for develop", () => {
    expect(text).toContain("reviewed by **both Claude and Codex on the exact head SHA**");
    expect(text).toContain("A new commit needs both reviews again");
    expect(text).toContain("Claude may then merge without asking Dennie");
    expect(text).not.toContain("explicit human approval for low-risk auto-merge");
  });

  it("keeps main for Dennie and allows no force or direct pushes", () => {
    expect(text).toContain("**Only Dennie merges to `main`.**");
    expect(text).toContain("No force pushes, and no direct pushes to protected branches");
  });

  it("states the daily quiet hours and drops the old working week", () => {
    expect(text).toContain("**Quiet hours:** every day 00:00–10:00 Europe/Budapest");
    expect(text).toContain("silent, model-free monitoring and safety checks");
    expect(text).not.toContain("Monday–Thursday");
    expect(text).not.toContain("weekends off");
  });

  it("is linked from CLAUDE.md", () => {
    const claudeMd = fs.readFileSync(path.join(REPO_ROOT, "CLAUDE.md"), "utf8");
    expect(claudeMd).toContain("(docs/design/working-agreement.md)");
  });

  it("carries the unresolved 'Open decision for Dennie' section verbatim", () => {
    expect(text).toContain("## Open decision for Dennie");
    expect(text).toContain(
      "Does the pilot auto-merge directly to the live `develop`"
    );
    expect(text).toContain("Claude's lean: isolate the pilot");
  });
});
