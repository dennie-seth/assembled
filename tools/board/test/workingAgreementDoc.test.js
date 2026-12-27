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

/** Copied from v2. Only Dennie answers this, so an edit here must be deliberate. */
const OPEN_DECISION =
  "## Open decision for Dennie\n\n" +
  "Does the pilot auto-merge directly to the live `develop` (accepting that each auto-merge restarts the running board, and folding that into the approved low-risk class), or run on an **isolated integration branch** first and promote in batches? Claude's lean: isolate the pilot, since the first auto-merges are exactly when we most want a buffer between \"agents merged it\" and \"the live board restarted on it.\"" +
  "\n";

describe("docs/design/working-agreement.md is the v3 working agreement", () => {
  let buf;
  let text;
  beforeAll(() => {
    buf = fs.existsSync(AGREEMENT_DOC) ? fs.readFileSync(AGREEMENT_DOC) : Buffer.alloc(0);
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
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
    expect(text).toContain("A change merges to `develop` only through a pull request");
    expect(text).toContain("the **required CI checks are green** on that SHA");
    expect(text).toContain("**all findings and review threads are resolved**");
    expect(text).toContain("it **passes review by both Claude and Codex on the exact head SHA**");
    expect(text).toContain("A new commit needs both reviews again");
    expect(text).toContain("Claude may then merge without asking Dennie");
    expect(text).not.toContain("explicit human approval for low-risk auto-merge");
  });

  it("keeps main for Dennie and allows no force or direct pushes", () => {
    expect(text).toContain("**Only Dennie merges to `main`.**");
    expect(text).toContain("No force pushes, and no direct pushes to protected branches");
  });

  it("points to the approval gate instead of restating it", () => {
    expect(text).toContain("Merging does not settle a card's approval gate");
    expect(text).toContain("`docs/board-invariants.md` §10");
  });

  it("keeps the extra conditions for work done by the sprint loop", () => {
    expect(text).toContain("must also belong to the **approved sprint scope**");
    expect(text).toContain("have **no outstanding human gate**");
    expect(text).toContain("where the merge deploys, pass integration validation");
  });

  it("says a session never reviews its own work", () => {
    expect(text).toContain("A review by a session that wrote any part of the change does not count");
  });

  it("states the daily quiet hours", () => {
    expect(text).toContain("**Quiet hours:** every day 00:00–10:00 Europe/Budapest");
    expect(text).toContain("They are planned downtime");
    expect(text).toContain("Plan ahead and checkpoint before midnight");
    expect(text).toContain(
      "Noisy builds, rendering, GPU work, tests, agent runs and retries wait until 10:00 or later"
    );
    expect(text).toContain("Only silent, model-free monitoring and safety checks keep running");
  });

  it("keeps the sprint loop's own hours out of the quiet hours", () => {
    expect(text).toContain("**Sprint loop hours (once it is active):** Monday–Thursday 10:00–18:00");
    expect(text).toContain("**weekends off.**");
    expect(text).not.toContain("09:00–18:00");
  });

  it("is linked from CLAUDE.md", () => {
    const claudeMd = fs.readFileSync(path.join(REPO_ROOT, "CLAUDE.md"), "utf8");
    expect(claudeMd).toContain("(docs/design/working-agreement.md)");
  });

  it("carries the unresolved 'Open decision for Dennie' section verbatim", () => {
    expect(text.slice(text.indexOf("## Open decision for Dennie"))).toBe(OPEN_DECISION);
  });
});
