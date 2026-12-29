import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPrBody, replaceBoardPart } from "../../src/runner/prBuilder.js";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import * as githubOps from "../../src/runner/githubOps.js";
import { rmTemp } from "../helpers/rmTemp.js";

const URL = "https://github.com/example/repo/pull/476";

function task(accept, title = "Refresh") {
  return { id: "T-0501", title, body: `## Context\nctx\n\n## Acceptance\n${accept}\n` };
}
const verdict = (notes) => ({ verdict: "PASS", notes });

function harness({ existingBody, updateFails = false, findExisting = URL, createErr = null }) {
  const calls = { update: [], create: 0 };
  const logs = [];
  const github = {
    checkAvailability: async () => ({ available: true }),
    findExistingPr: async () => findExisting,
    getPrBody: async () => existingBody,
    updatePrBody: async (a) => {
      calls.update.push(a);
      if (updateFails) throw new Error("HTTP 500 boom");
    },
    createPr: async () => {
      calls.create++;
      if (createErr) throw createErr;
      return URL;
    }
  };
  const orch = Object.create(RunOrchestrator.prototype);
  Object.assign(orch, {
    github,
    autoOpenPr: true,
    baseBranch: "develop",
    hub: { broadcast() {} },
    sleepFn: async () => {}
  });
  return { orch, calls, logs, runLog: { append: async (e) => logs.push(e.message) } };
}

const run = (h, t, v) =>
  h.orch._openPullRequest({
    taskId: "T-0501",
    task: t,
    worktreeDir: "/w",
    branch: "feature/T-0501",
    verdict: v,
    runLog: h.runLog,
    commit: "abc"
  });

describe("replaceBoardPart", () => {
  const first = buildPrBody({ task: task("round one"), verdict: verdict("notes one") });
  it("replaces only the board part, keeping text before and after byte for byte", () => {
    const current = `Co-authored lines\r\n\n${first}\n\nhand-written note  \n`;
    const next = buildPrBody({ task: task("round two"), verdict: verdict("notes two") });
    const r = replaceBoardPart({ current, next, taskId: "T-0501" });
    expect(r.ok).toBe(true);
    expect(r.body).toBe(`Co-authored lines\r\n\n${next}\n\nhand-written note  \n`);
  });
  it("finds the part by card id when the title changed", () => {
    const next = buildPrBody({ task: task("x", "New title"), verdict: verdict("n") });
    const r = replaceBoardPart({ current: first, next, taskId: "T-0501" });
    expect(r.body).toContain("## T-0501: New title");
    expect(r.body).not.toContain("## T-0501: Refresh");
  });
  it("refuses without the heading", () => {
    const r = replaceBoardPart({ current: "nothing here", next: first, taskId: "T-0501" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/heading/);
  });
  it("refuses without the closing line", () => {
    const cut = first.replace(/_Card T-0501 carries[^\n]*/, "");
    const r = replaceBoardPart({ current: cut, next: first, taskId: "T-0501" });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/closing line/);
  });
});

describe("replaceBoardPart with a quoted closing line", () => {
  const CLOSE = "_Card T-0501 carries the full body, including its acceptance history._";
  const prefix = "attribution one\r\nattribution two\n\n";
  const suffix = "\n\nhand-written note\r\n";
  it("keeps the whole description exact across two refreshes", () => {
    const notes1 = `See ${CLOSE} in the text.\n${CLOSE}\nmore words`;
    const notes2 = `Quote again: ${CLOSE} here.\n\n${CLOSE}\nend`;
    const b1 = buildPrBody({ task: task("round one"), verdict: verdict(notes1) });
    const b2 = buildPrBody({ task: task("round two"), verdict: verdict(notes2) });
    const b3 = buildPrBody({ task: task("round three"), verdict: verdict("plain") });
    const r1 = replaceBoardPart({ current: `${prefix}${b1}${suffix}`, next: b2, taskId: "T-0501" });
    expect(r1.ok).toBe(true);
    expect(r1.body).toBe(`${prefix}${b2}${suffix}`);
    const r2 = replaceBoardPart({ current: r1.body, next: b3, taskId: "T-0501" });
    expect(r2.body).toBe(`${prefix}${b3}${suffix}`);
  });
  it("treats a CRLF after the closing line as kept text", () => {
    const b1 = buildPrBody({ task: task("a"), verdict: verdict("n") });
    const b2 = buildPrBody({ task: task("b"), verdict: verdict("m") });
    const r = replaceBoardPart({ current: `${b1}\r\ntail`, next: b2, taskId: "T-0501" });
    expect(r.body).toBe(`${b2}\r\ntail`);
  });
  it("does not end the part at a closing line quoted inside a sentence", () => {
    const b = buildPrBody({ task: task("a"), verdict: verdict(`quote ${CLOSE} inline`) });
    const next = buildPrBody({ task: task("b"), verdict: verdict("m") });
    const r = replaceBoardPart({ current: `pre\n${b}\nmine`, next, taskId: "T-0501" });
    expect(r.body).toBe(`pre\n${next}\nmine`);
  });
});

describe("_openPullRequest on a repeat round", () => {
  it("refreshes the description with only the second round's text", async () => {
    const h = harness({
      existingBody: `attrib\n\n${buildPrBody({ task: task("22:40 ok"), verdict: verdict("old notes") })}\n\nmine`
    });
    const url = await run(h, task("23:00 ok"), verdict("new notes"));
    expect(url).toBe(URL);
    expect(h.calls.update).toHaveLength(1);
    const body = h.calls.update[0].body;
    expect(body).toContain("23:00 ok");
    expect(body).toContain("new notes");
    expect(body).not.toContain("22:40");
    expect(body).not.toContain("old notes");
    expect(body.startsWith("attrib\n\n")).toBe(true);
    expect(body.endsWith("\n\nmine")).toBe(true);
    expect(h.calls.create).toBe(0);
    expect(h.calls.update[0]).toEqual({
      worktreeDir: "/w",
      prUrl: URL,
      body: `attrib\n\n${buildPrBody({ task: task("23:00 ok"), verdict: verdict("new notes") })}\n\nmine`
    });
  });

  it("sends nothing when the description is unchanged", async () => {
    const t = task("same");
    const h = harness({ existingBody: buildPrBody({ task: t, verdict: verdict("n") }) });
    await run(h, t, verdict("n"));
    expect(h.calls.update).toHaveLength(0);
  });

  it("leaves a description without the board part alone and logs why", async () => {
    const h = harness({ existingBody: "hand written only" });
    const url = await run(h, task("a"), verdict("n"));
    expect(url).toBe(URL);
    expect(h.calls.update).toHaveLength(0);
    expect(h.logs.join("\n")).toMatch(/not refreshed[\s\S]*heading/);
  });

  it("logs the refusal and sends nothing when the closing line is missing", async () => {
    const full = buildPrBody({ task: task("a"), verdict: verdict("n") });
    const h = harness({ existingBody: full.replace(/_Card T-0501 carries[^\n]*/, "") });
    const url = await run(h, task("b"), verdict("n"));
    expect(url).toBe(URL);
    expect(h.calls.update).toHaveLength(0);
    expect(h.logs.join("\n")).toMatch(/not refreshed[\s\S]*closing line/);
  });

  it("changes only the description: branch head identical, no commit or push", async () => {
    const dir = mkdtempSync(join(tmpdir(), "t0501-"));
    const git = (...a) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
    try {
      git("init", "-q");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x");
      const before = git("rev-parse", "HEAD");
      const h = harness({
        existingBody: buildPrBody({ task: task("old"), verdict: verdict("o") })
      });
      let pushes = 0;
      h.orch.git = { push: async () => pushes++, commit: async () => pushes++ };
      await h.orch._openPullRequest({
        taskId: "T-0501",
        task: task("new"),
        worktreeDir: dir,
        branch: "feature/T-0501",
        verdict: verdict("n"),
        runLog: h.runLog,
        commit: before
      });
      expect(h.calls.update).toHaveLength(1);
      expect(git("rev-parse", "HEAD")).toBe(before);
      expect(git("rev-list", "--count", "HEAD")).toBe("1");
      expect(pushes).toBe(0);
    } finally {
      await rmTemp(dir);
    }
  });

  it("never fails the run when the update fails, and logs the PR and reason", async () => {
    const h = harness({
      updateFails: true,
      existingBody: buildPrBody({ task: task("a"), verdict: verdict("n") })
    });
    const url = await run(h, task("b"), verdict("n"));
    expect(url).toBe(URL);
    const log = h.logs.join("\n");
    expect(log).toContain(URL);
    expect(log).toContain("boom");
  });

  it("refreshes too when gh pr create says the PR already exists", async () => {
    const err = Object.assign(new Error("a pull request already exists"), { ghClassification: "already-exists" });
    const h = harness({
      findExisting: null,
      createErr: err,
      existingBody: buildPrBody({ task: task("a"), verdict: verdict("n") })
    });
    let n = 0;
    h.orch.github.findExistingPr = async () => (n++ === 0 ? null : URL);
    const url = await run(h, task("b"), verdict("n2"));
    expect(url).toBe(URL);
    expect(h.calls.update).toHaveLength(1);
  });

  it("opens a first-round PR with one create call and no refresh", async () => {
    const h = harness({ findExisting: null, existingBody: "" });
    await run(h, task("a"), verdict("n"));
    expect(h.calls.create).toBe(1);
    expect(h.calls.update).toHaveLength(0);
  });
});

describe("githubOps description calls", () => {
  it("exports getPrBody and updatePrBody", () => {
    expect(typeof githubOps.getPrBody).toBe("function");
    expect(typeof githubOps.updatePrBody).toBe("function");
  });
});
