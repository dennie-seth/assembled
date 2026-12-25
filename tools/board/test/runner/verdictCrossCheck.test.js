import { describe, it, expect } from "vitest";
import { crossCheckVerdict } from "../../src/runner/verdictCrossCheck.js";

function toolUse(id, command) {
  return {
    type: "assistant",
    message: { content: [{ type: "tool_use", id, name: "Bash", input: { command } }] }
  };
}

function toolResult(id, { ok = true, text = "" } = {}) {
  return {
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, is_error: !ok, content: text }] }
  };
}

/** A full ran-and-exited-N Bash call, as a pair of events (tool_use then its tool_result). */
function bashCall(id, command, { ok = true, text = "" } = {}) {
  return [toolUse(id, command), toolResult(id, { ok, text })];
}

const PASS = { verdict: "PASS", notes: "all green" };
const FAIL = { verdict: "FAIL", notes: "found a real bug" };
const NEEDS_HUMAN_DECISION = { verdict: "NEEDS_HUMAN_DECISION", notes: "scope question the card can't answer" };

describe("crossCheckVerdict", () => {
  it("leaves a self-reported FAIL untouched, even with no Bash events at all -- never upgrades", () => {
    const result = crossCheckVerdict({
      verdict: FAIL,
      events: [],
      changedPaths: ["tools/board/src/thing.js"],
      task: { id: "T-0001" }
    });
    expect(result).toBe(FAIL);
  });

  it("leaves a self-reported NEEDS_HUMAN_DECISION untouched (T-0341) -- the cross-check only ever downgrades a self-reported PASS, so the new verdict can't use it to dodge required-verify enforcement the same way FAIL can't", () => {
    const result = crossCheckVerdict({
      verdict: NEEDS_HUMAN_DECISION,
      events: [],
      changedPaths: ["tools/board/src/thing.js"],
      task: { id: "T-0001" }
    });
    expect(result).toBe(NEEDS_HUMAN_DECISION);
  });

  it("passes a null verdict through unchanged (the caller already treats null as a runner failure)", () => {
    expect(crossCheckVerdict({ verdict: null, events: [], changedPaths: [], task: {} })).toBeNull();
  });

  it("leaves a self-reported PASS unchanged when the diff triggers no required verify routes", () => {
    const result = crossCheckVerdict({
      verdict: PASS,
      events: [],
      changedPaths: ["client/godot-cpp/pyproject.toml"],
      task: { id: "T-0001" }
    });
    expect(result).toBe(PASS);
  });

  it("keeps a self-reported PASS as PASS when the required command actually ran and exited zero", () => {
    const events = [...bashCall("1", "cd tools/board && npm test && npx eslint .")];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tools/board/src/thing.js"],
      task: { id: "T-0001" }
    });
    expect(result).toEqual(PASS);
  });

  it("downgrades a self-reported PASS to FAIL when the required command never ran at all", () => {
    const events = [
      { type: "assistant", message: { content: [{ type: "text", text: "Looks fine to me." }] } }
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tools/board/src/thing.js"],
      task: { id: "T-0001" }
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.downgraded).toBe(true);
    expect(result.notes).toMatch(/Board test\/lint suite/);
    expect(result.notes).toMatch(/was not run/);
    expect(result.notes).toContain("all green"); // original reviewer notes preserved for context
    expect(result.crossCheckFailures).toEqual([
      expect.objectContaining({ id: "board-suite", status: "not_run" })
    ]);
  });

  it("downgrades a self-reported PASS to FAIL when the required command ran but exited non-zero", () => {
    const events = [
      ...bashCall("1", "node tools/board/scripts/validateBacklog.js", { ok: false, text: "2 cards invalid" })
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tasks/T-0200.md"],
      task: { id: "T-0001" }
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.downgraded).toBe(true);
    expect(result.notes).toMatch(/backlog validator/i);
    expect(result.notes).toMatch(/exited non-zero/);
    // planner-diff-guard was required too but never ran -- both should be named.
    expect(result.crossCheckFailures.map((f) => f.id).sort()).toEqual(["backlog-validate", "planner-diff-guard"]);
  });

  it("downgrades a self-reported PASS to FAIL when a required command was killed by the timeout wrapper", () => {
    // `timeout N cmd` exits non-zero (124/137) when it kills the child -- surfaces as is_error: true,
    // same as any other nonzero Bash exit; no separate "killed" signal needed.
    const events = [
      ...bashCall("1", "cd client && timeout 600 godot --headless --script tests/test_signal_tower.gd", {
        ok: false,
        text: "Killed"
      })
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["client/tests/test_signal_tower.gd"],
      task: { id: "T-0001" }
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.crossCheckFailures).toEqual([
      expect.objectContaining({ id: "client-godot-verify:client/tests/test_signal_tower.gd", status: "failed" })
    ]);
  });

  it("recognizes equivalent forms of the required command -- different whitespace, cwd prefix, npm subcommand form", () => {
    const events = [...bashCall("1", "npm run test\nnpx eslint .   --max-warnings 0")];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tools/board/src/thing.js"],
      task: { id: "T-0001" }
    });
    expect(result).toEqual(PASS);
  });

  it("uses the last matching invocation when a flaky command was retried and later passed", () => {
    const events = [
      ...bashCall("1", "node tools/board/scripts/validateBacklog.js", { ok: false }),
      ...bashCall("2", "node tools/board/scripts/checkPlannerDiffGuard.js develop", { ok: true }),
      ...bashCall("3", "node tools/board/scripts/validateBacklog.js", { ok: true })
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tasks/T-0200.md"],
      task: { id: "T-0001" }
    });
    expect(result).toEqual(PASS);
  });

  it("board-suite: npx vitest run counts as equivalent to npm test when reviewer lacks npm grant", () => {
    const events = [
      ...bashCall("1", "npx vitest run --reporter=verbose"),
      ...bashCall("2", "npx eslint .")
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tools/board/src/thing.js"],
      task: { id: "T-0001" }
    });
    expect(result).toEqual(PASS);
  });

  it("board-suite: npx vitest passed then npm test permission-denied still counts as PASS (any-wins)", () => {
    const events = [
      ...bashCall("1", "npx vitest run --reporter=verbose"),
      ...bashCall("2", "cd tools/board && npm test", { ok: false }),
      ...bashCall("3", "npx eslint .")
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tools/board/src/thing.js"],
      task: { id: "T-0001" }
    });
    expect(result).toEqual(PASS);
  });

  it("requires board-suite's test AND lint commands independently -- one present, one missing still downgrades", () => {
    const events = [...bashCall("1", "cd tools/board && npm test")];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tools/board/src/thing.js"],
      task: { id: "T-0001" }
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.crossCheckFailures).toEqual([expect.objectContaining({ id: "board-suite", status: "not_run" })]);
  });

  it("cross-checks the deliverable-check route for artifact cards, keyed on the task's own id", () => {
    const events = [...bashCall("1", "node tools/board/scripts/checkDeliverable.js T-0136", { ok: true })];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tools/asset-gate/src/asset_gate/uploader.py"],
      task: { id: "T-0136", deliverable_type: "artifact" }
    });
    // python-verify for tools/asset-gate is also required by the diff and wasn't run.
    expect(result.verdict).toBe("FAIL");
    expect(result.crossCheckFailures.map((f) => f.id)).toEqual(["python-verify:tools/asset-gate"]);
  });

  it("passes a fully-satisfied multi-route diff (python-verify + deliverable-check)", () => {
    const events = [
      ...bashCall("1", "cd tools/asset-gate && .venv/bin/pytest && .venv/bin/ruff check ."),
      ...bashCall("2", "node tools/board/scripts/checkDeliverable.js T-0136", { ok: true })
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tools/asset-gate/src/asset_gate/uploader.py"],
      task: { id: "T-0136", deliverable_type: "artifact" }
    });
    expect(result).toEqual(PASS);
  });

  it("python-verify: pytest run bare in a later command, after an earlier cd into pkgDir, still counts as PASS", () => {
    // Reproduces the live T-0203 failure: the Bash tool's shell persists cwd across calls (like
    // any interactive shell), so a reviewer that `cd`s into pkgDir once, pokes around, then runs
    // a bare `pytest` (no pkgDir text in that line) has genuinely satisfied the route -- the old
    // single-group-with-both-regexes shape scored this "not_run".
    const events = [
      ...bashCall("1", "cd assets/src/ambience_synth && python3 --version"),
      ...bashCall("2", "python3 -m venv .venv && echo venv OK"),
      ...bashCall("3", ".venv/bin/pip install -e \".[dev]\""),
      ...bashCall("4", ".venv/bin/pytest"),
      ...bashCall("5", ".venv/bin/ruff check --fix . && .venv/bin/ruff check .")
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["assets/src/ambience_synth/src/ambience_synth/collapse_crossfade.py"],
      task: { id: "T-0203" }
    });
    expect(result).toEqual(PASS);
  });

  it("python-verify: re-issuing the router's literal cd command from inside pkgDir (nonexistent nested dir) doesn't erase an earlier real pass", () => {
    // The reviewer's own attempt to "run exactly" the registered command after already being
    // inside pkgDir fails with ENOENT (cd pkgDir/pkgDir) -- that failed invocation must not
    // retroactively downgrade the pytest run that already genuinely passed (any-wins, same
    // principle as the board-suite vitest/npm-test case above).
    const events = [
      ...bashCall("1", "cd assets/src/ambience_synth && python3 --version"),
      ...bashCall("2", ".venv/bin/pytest"),
      ...bashCall("3", "cd assets/src/ambience_synth && python3 -m venv .venv && .venv/bin/pytest", {
        ok: false,
        text: "No such file or directory"
      })
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["assets/src/ambience_synth/src/ambience_synth/collapse_crossfade.py"],
      task: { id: "T-0203" }
    });
    expect(result).toEqual(PASS);
  });

  it("python-verify: pytest never run anywhere still downgrades, even with pkgDir referenced", () => {
    const events = [...bashCall("1", "cd assets/src/ambience_synth && python3 --version")];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["assets/src/ambience_synth/src/ambience_synth/collapse_crossfade.py"],
      task: { id: "T-0203" }
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.crossCheckFailures).toEqual([
      expect.objectContaining({ id: "python-verify:assets/src/ambience_synth", status: "not_run" })
    ]);
  });

  it("cross-checks server-db-verify on the actual ctest invocation", () => {
    const events = [
      ...bashCall(
        "1",
        "cd server && docker compose up -d && cmake --build build --parallel && ctest --test-dir build --output-on-failure",
        { ok: true }
      )
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["server/src/main.cpp"],
      task: { id: "T-0001" }
    });
    expect(result).toEqual(PASS);
  });

  it("downgrades a self-reported PASS to FAIL when a code-deliverable card's diff adds an unattached art file (T-0198-style gap) and the reviewer never ran the deliverable check", () => {
    const events = [
      { type: "assistant", message: { content: [{ type: "text", text: "Tests pass, looks good." }] } }
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["assets/final/character/player_idle_sheet_v1.png"],
      task: { id: "T-0198", deliverable_type: "code" }
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.downgraded).toBe(true);
    // T-0357: a character sheet PNG also routes to character-gate-verify now, so
    // BOTH required commands are missing here, not just deliverable-check.
    expect(result.crossCheckFailures).toEqual([
      expect.objectContaining({ id: "character-gate-verify", status: "not_run" }),
      expect.objectContaining({ id: "deliverable-check", status: "not_run" })
    ]);
  });

  it("keeps a self-reported PASS as PASS when the diff-triggered deliverable check (--require-artifact) AND character-gate-verify actually ran and exited zero", () => {
    const events = [
      ...bashCall(
        "1",
        "cd tools/asset-gate && python3 -m venv .venv && .venv/bin/pip install -e \".[dev]\" && " +
          ".venv/bin/python -m asset_gate.cli character-gate ../../assets/final --repo-root ../../",
        { ok: true }
      ),
      ...bashCall("2", "node tools/board/scripts/checkDeliverable.js T-0198 --require-artifact", { ok: true })
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["assets/final/character/player_idle_sheet_v1.png"],
      task: { id: "T-0198", deliverable_type: "code" }
    });
    expect(result).toEqual(PASS);
  });

  it("keys the deliverable-check cross-check on the actual task id, not the trailing --require-artifact flag (a run for a DIFFERENT task id must not satisfy this one)", () => {
    const events = [
      ...bashCall(
        "1",
        "cd tools/asset-gate && python3 -m venv .venv && .venv/bin/pip install -e \".[dev]\" && " +
          ".venv/bin/python -m asset_gate.cli character-gate ../../assets/final --repo-root ../../",
        { ok: true }
      ),
      ...bashCall("2", "node tools/board/scripts/checkDeliverable.js T-9999 --require-artifact", { ok: true })
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["assets/final/character/player_idle_sheet_v1.png"],
      task: { id: "T-0198", deliverable_type: "code" }
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.crossCheckFailures).toEqual([
      expect.objectContaining({ id: "deliverable-check", status: "not_run" })
    ]);
  });

  it("ignores non-Bash tool_use/tool_result pairs -- a Read/Grep of the test file is not evidence it ran", () => {
    const events = [
      {
        type: "assistant",
        message: { content: [{ type: "tool_use", id: "1", name: "Read", input: { file_path: "tools/board/src/thing.js" } }] }
      },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "1", is_error: false, content: "..." }] } }
    ];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tools/board/src/thing.js"],
      task: { id: "T-0001" }
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.downgraded).toBe(true);
  });
});

describe("crossCheckVerdict: .claude/ write backstop (T-0411)", () => {
  // crossCheckVerdict is only ever invoked from runOrchestrator.js's own review pipeline, on a run
  // the orchestrator itself launched -- so every call here is board-run provenance by construction.
  // See claudeDirWriteGuard.js's header for why that makes branchOrigin: "board-run" trustworthy
  // (it is never read from the branch itself) and why this must NOT fire for the sanctioned
  // out-of-band route (a human/driver applying a .claude/** edit directly, outside any run).
  it("downgrades a self-reported PASS to FAIL when the diff writes under .claude/ -- the T-0408 shape", () => {
    const events = [...bashCall("1", "cd tools/board && npm test && npx eslint .")];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: [".claude/agents/planner.md", ".claude/rules/planner.md"],
      task: { id: "T-0408" }
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.downgraded).toBe(true);
    expect(result.notes).toMatch(/\.claude\/agents\/planner\.md/);
    expect(result.notes).toMatch(/\.claude\/rules\/planner\.md/);
  });

  it("fires even when the diff triggers no other required verify routes at all", () => {
    const result = crossCheckVerdict({
      verdict: PASS,
      events: [],
      changedPaths: [".claude/settings.json"],
      task: { id: "T-0001" }
    });
    expect(result.verdict).toBe("FAIL");
    expect(result.downgraded).toBe(true);
  });

  it("never upgrades a self-reported FAIL, even when the diff also writes under .claude/", () => {
    const result = crossCheckVerdict({
      verdict: FAIL,
      events: [],
      changedPaths: [".claude/agents/planner.md"],
      task: { id: "T-0001" }
    });
    expect(result).toBe(FAIL);
  });

  it("leaves an ordinary PASS with no .claude/ changes untouched", () => {
    const events = [...bashCall("1", "cd tools/board && npm test && npx eslint .")];
    const result = crossCheckVerdict({
      verdict: PASS,
      events,
      changedPaths: ["tools/board/src/thing.js"],
      task: { id: "T-0001" }
    });
    expect(result).toEqual(PASS);
  });
});

describe("crossCheckVerdict: runs whose exit code says nothing", () => {
  const LINT = bashCall("lint", "npx eslint .");
  const check = (events) =>
    crossCheckVerdict({ verdict: PASS, events, changedPaths: ["tools/board/src/x.js"], task: { id: "T-0001" } });
  const launch = (id, command, backgroundId) =>
    bashCall(id, command, { text: `Command running in background with ID: ${backgroundId}. Output is being written to: /tmp/${backgroundId}.output` });
  const readBack = (id, name, input, text) => [
    { type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } },
    toolResult(id, { text })
  ];

  it("downgrades when a piped suite printed failures even though the pipe exited 0", () => {
    const text = " Test Files  1 failed | 226 passed (227)\n      Tests  3 failed | 4548 passed (4551)\n";
    const result = check([...bashCall("a", "npx vitest run 2>&1 | tail -40", { text }), ...LINT]);
    expect(result.verdict).toBe("FAIL");
    expect(result.crossCheckFailures).toMatchObject([{ id: "board-suite", status: "failed" }]);
  });

  it("reads the totals through terminal colour codes", () => {
    const text = "\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[31m3 failed\u001b[39m | 10 passed (13)";
    expect(check([...bashCall("a", "npx vitest run | tail", { text }), ...LINT]).verdict).toBe("FAIL");
  });

  it("downgrades when piped eslint printed errors, but not for warnings alone", () => {
    const suite = bashCall("a", "npx vitest run");
    const lint = (text) => check([...suite, ...bashCall("b", "npx eslint . | tail", { text })]).verdict;
    expect(lint("\u2716 2 problems (1 error, 1 warning)")).toBe("FAIL");
    expect(lint("\u2716 2 problems (0 errors, 2 warnings)")).toBe("PASS");
  });

  it("grades a background suite by the output collected later, whichever tool read it", () => {
    const run = launch("a", "npx vitest run", "bg123");
    const failed = "      Tests  3 failed | 10 passed (13)";
    const passed = "      Tests  13 passed (13)";
    expect(check([...run, ...LINT, ...readBack("r", "Bash", { command: "cat /tmp/bg123.output" }, failed)]).verdict).toBe("FAIL");
    expect(check([...run, ...LINT, ...readBack("r", "Read", { file_path: "/tmp/bg123.output" }, failed)]).verdict).toBe("FAIL");
    expect(check([...run, ...LINT, ...readBack("r", "Read", { file_path: "/tmp/bg123.output" }, passed)]).verdict).toBe("PASS");
  });

  it("does not hold another run's output, or a quoted total, against the suite", () => {
    const run = launch("a", "npx vitest run", "bg123");
    const failed = "      Tests  3 failed | 10 passed (13)";
    expect(check([...run, ...LINT, ...readBack("r", "Read", { file_path: "docs/notes.md" }, failed)]).verdict).toBe("PASS");
  });

  it("reads totals picked out with grep -n", () => {
    const failed = bashCall("a", "npx vitest run | grep -n Tests", { text: "6:      Tests  1 failed | 12 passed (13)" });
    const rerun = launch("b", "npx vitest run", "bg9");
    const collected = readBack("r", "Bash", { command: "grep -n Tests /tmp/bg9.output" }, "6:      Tests  13 passed (13)");
    expect(check([...failed, ...LINT]).verdict).toBe("FAIL");
    expect(check([...failed, ...rerun, ...collected, ...LINT]).verdict).toBe("PASS");
  });

  it("still lets a clean rerun clear a failed one", () => {
    const first = bashCall("a", "npx vitest run | tail", { text: "      Tests  1 failed | 12 passed (13)" });
    const second = bashCall("b", "npx vitest run | tail", { text: "      Tests  13 passed (13)" });
    expect(check([...first, ...second, ...LINT]).verdict).toBe("PASS");
  });

  it("does not let a run with cut-off totals outvote one that printed failures, in either order", () => {
    const cutOff = bashCall("a", "npx vitest run 2>&1 | tail -5", { text: "[7/7]" });
    const failed = bashCall("b", "npx vitest run 2>&1 | grep Tests", { text: "      Tests  7 failed | 2436 passed (2443)" });
    expect(check([...cutOff, ...failed, ...LINT]).verdict).toBe("FAIL");
    expect(check([...failed, ...cutOff, ...LINT]).verdict).toBe("FAIL");
    expect(check([...cutOff, ...LINT]).verdict).toBe("PASS");
  });

  it("names the half of the board check that was skipped", () => {
    expect(check(bashCall("a", "npx vitest run")).notes).toContain("was not run (missing: `npx eslint .`)");
    expect(check(LINT).notes).toContain("was not run (missing: `npx vitest run`)");
    expect(check([]).notes).not.toContain("missing:");
  });
});
