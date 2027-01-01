// T-0536: the drift report names what the preflight really reads, and check_model_inventory() only ever warns.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rmTemp } from "../helpers/rmTemp.js";
import { compareInventory, describeDrift } from "../../src/lib/modelInventoryDrift.js";
import { modelNamesPreflightFinds, preflightChecksModelFile } from "../../src/runner/capabilityPreflight.js";

const BOARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const SCRIPT = path.join(BOARD, "ops/board-integrity-check.py");
const NONE = { unlisted: [], stale: [], misplaced: [], caseOnly: [], unreadable: [] };

describe("modelNamesPreflightFinds", () => {
  it("finds the shorter name inside a longer one", () => {
    expect(modelNamesPreflightFinds("My Player.safetensors")).toEqual(["Player.safetensors"]);
  });
  it("finds two names in one file name", () => {
    expect(modelNamesPreflightFinds("a.pt b.ckpt")).toEqual(["a.pt", "b.ckpt"]);
  });
  it("finds nothing in a type it does not check", () => {
    expect(modelNamesPreflightFinds("a.gguf")).toEqual([]);
  });
  it("keeps preflightChecksModelFile as it was", () => {
    expect(preflightChecksModelFile("a.safetensors")).toBe(true);
    expect(preflightChecksModelFile("My Player.safetensors")).toBe(false);
  });
});

describe("describeDrift wording against the preflight's own search", () => {
  const verdict = (name) =>
    `${name} (not listed, so cards that need it are refused, cards that make it are not)`;
  const noName = "the preflight finds no model name in this file name";

  const unlisted = (file, listed) =>
    describeDrift({ ...NONE, unlisted: [file] }, listed)[0];

  const caseLine = (file, listed) =>
    describeDrift(compareInventory(listed, [file]), listed)
      .find((line) => line.startsWith("listed as "));

  it("qualifies refusal for an exact unlisted name", () => {
    expect(unlisted("loras/a.safetensors", [])).toBe(
      `on disk but not listed, the preflight reads ${verdict("a.safetensors")}: loras/a.safetensors`
    );
  });

  it.each(["a.gguf", "??.safetensors", "模型.safetensors", "Player.SAFETENSORS"])(
    "reports no model name for %s",
    (name) => {
      expect(unlisted(`loras/${name}`, [])).toBe(
        `on disk but not listed, ${noName}: loras/${name}`
      );
    }
  );

  it("qualifies refusal for a shorter unlisted name", () => {
    expect(unlisted("loras/My Player.safetensors", [])).toBe(
      `on disk but not listed, the preflight reads ${verdict("Player.safetensors")}: loras/My Player.safetensors`
    );
  });

  it("marks the shorter exact-case match as listed", () => {
    expect(unlisted("loras/My Player.safetensors", ["Player.safetensors"])).toBe(
      "on disk but not listed, the preflight reads Player.safetensors (listed): loras/My Player.safetensors"
    );
  });

  it("does not fold the case of a shorter match", () => {
    expect(unlisted("loras/My Player.safetensors", ["player.safetensors"])).toBe(
      `on disk but not listed, the preflight reads ${verdict("Player.safetensors")}: loras/My Player.safetensors`
    );
  });

  it.each([
    [[], `${verdict("x.pt")} and ${verdict("y.ckpt")}`],
    [["x.pt"], `x.pt (listed) and ${verdict("y.ckpt")}`],
    [["y.ckpt"], `${verdict("x.pt")} and y.ckpt (listed)`],
    [["x.pt", "y.ckpt"], "x.pt (listed) and y.ckpt (listed)"]
  ])("reports both matches independently with inventory %j", (listed, expected) => {
    expect(unlisted("loras/x.pt y.ckpt", listed)).toBe(
      `on disk but not listed, the preflight reads ${expected}: loras/x.pt y.ckpt`
    );
  });

  it("qualifies refusal for a case-only difference", () => {
    expect(caseLine("loras/Player.safetensors", ["player.safetensors"])).toBe(
      `listed as player.safetensors but installed as loras/Player.safetensors; the preflight reads ${verdict("Player.safetensors")}`
    );
  });

  it("reports a shorter unlisted name in a real case-only difference", () => {
    expect(caseLine("loras/My Player.safetensors", ["my player.safetensors"])).toBe(
      `listed as my player.safetensors but installed as loras/My Player.safetensors; the preflight reads ${verdict("Player.safetensors")}`
    );
  });

  it("reports a shorter listed name in a real case-only difference", () => {
    expect(caseLine("loras/My Player.safetensors", [
      "my player.safetensors", "Player.safetensors"
    ])).toBe(
      "listed as my player.safetensors but installed as loras/My Player.safetensors; the preflight reads Player.safetensors (listed)"
    );
  });

  it("reports no match for an uppercase extension in case-only drift", () => {
    expect(caseLine("loras/Player.SAFETENSORS", ["Player.safetensors"])).toBe(
      `listed as Player.safetensors but installed as loras/Player.SAFETENSORS; ${noName}`
    );
  });

  it("finds an embedded name even with an unsupported final extension", () => {
    expect(unlisted("loras/a.pt backup.gguf", [])).toBe(
      `on disk but not listed, the preflight reads ${verdict("a.pt")}: loras/a.pt backup.gguf`
    );
  });

  it("does not predict when a card naming a stale model fails", () => {
    const listed = ["My Player.safetensors"];
    const drift = compareInventory(listed, ["loras/other.safetensors"]);
    expect(describeDrift(drift, listed)).toContain(
      "listed but not found on disk: My Player.safetensors"
    );
  });
});

describe("check_model_inventory()", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0536-"));
    fs.mkdirSync(path.join(dir, "bin"));
    fs.mkdirSync(path.join(dir, "py", "requests"), { recursive: true });
    fs.writeFileSync(path.join(dir, "py", "requests", "__init__.py"), "");
    // A stand-in node: prints the canned output (then fails, if asked to) and never runs the real script.
    fs.writeFileSync(
      path.join(dir, "bin", "node"),
      '#!/bin/sh\ncat "$FAKE_NODE_OUT"\nif [ -f "$FAKE_NODE_FAIL" ]; then echo boom >&2; exit 3; fi\n',
      { mode: 0o755 }
    );
  });
  afterEach(() => rmTemp(dir));

  const run = (stdout) => {
    const out = path.join(dir, "out.txt");
    fs.writeFileSync(out, stdout);
    const code = [
      "import importlib.util, json, sys",
      "spec = importlib.util.spec_from_file_location('integrity', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "r = m.check_model_inventory()",
      "print(json.dumps({'status': r.status, 'summary': r.summary, 'details': r.details}))"
    ].join("\n");
    const res = execFileSync("python3", ["-c", code, SCRIPT], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`,
        PYTHONPATH: path.join(dir, "py"),
        FAKE_NODE_OUT: out,
        HOME: dir
      }
    });
    return JSON.parse(res.trim().split("\n").pop());
  };

  it.each(["PASS", "WARN"])("passes a %s report through", (status) => {
    const r = run(JSON.stringify({ status, summary: "s", details: ["d"] }));
    expect(r).toEqual({ status, summary: "s", details: ["d"] });
  });
  it("reports SKIP as PASS and discards details", () => {
    const r = run(JSON.stringify({
      status: "SKIP", summary: "no drive", details: ["ignored"]
    }));
    expect(r).toEqual({
      status: "PASS",
      summary: "skipped: no drive",
      details: []
    });
  });
  it.each([
    ["an array", "[]", /object/],
    ["a number", "3", /object/],
    ["null", "null", /object/],
    ["no status", '{"summary":"s","details":[]}', /status/],
    ["no summary", '{"status":"PASS","details":[]}', /summary/],
    ["no details", '{"status":"PASS","summary":"s"}', /details/],
    ["details not a list", '{"status":"PASS","summary":"s","details":"x"}', /details/],
    ["an unknown status", '{"status":"FAIL","summary":"s","details":[]}', /status/],
    ["a non-string status", '{"status":["PASS"],"summary":"s","details":[]}', /status/],
    ["null details", '{"status":"PASS","summary":"s","details":null}', /details/],
    ["SKIP without summary", '{"status":"SKIP","details":[]}', /summary/],
    ["SKIP without details", '{"status":"SKIP","summary":"s"}', /details/]
  ])("warns, never raises or fails, on %s", (_label, stdout, re) => {
    const r = run(stdout);
    expect(r.status).toBe("WARN");
    expect(r.summary).toMatch(re);
  });
  it.each(["PASS", "WARN", "SKIP"])(
    "warns about a non-string summary even for %s",
    (status) => {
      for (const summary of [null, false, 42, [], {}]) {
        const r = run(JSON.stringify({ status, summary, details: [] }));
        expect(r.status).toBe("WARN");
        expect(r.summary).toMatch(/summary is not a string/);
        expect(r.details).toEqual([]);
      }
    }
  );

  it.each(["PASS", "WARN", "SKIP"])(
    "warns about a non-string detail even for %s",
    (status) => {
      for (const detail of [null, false, 42, [], {}]) {
        const r = run(JSON.stringify({
          status, summary: "s", details: ["good", detail]
        }));
        expect(r.status).toBe("WARN");
        expect(r.summary).toMatch(/details\[1\] is not a string/);
        expect(r.details).toEqual([]);
      }
    }
  );
  it.each(["PASS", "WARN", "SKIP"])(
    "warns about an unpaired surrogate in a %s summary",
    (status) => {
      const r = run(JSON.stringify({
        status, summary: "\ud800", details: []
      }));
      expect(r.status).toBe("WARN");
      expect(r.summary).toMatch(/summary contains invalid Unicode/);
      expect(r.details).toEqual([]);
    }
  );

  it("warns about an unpaired surrogate in a detail", () => {
    const r = run(JSON.stringify({
      status: "PASS", summary: "s", details: ["ok", "\udfff"]
    }));
    expect(r.status).toBe("WARN");
    expect(r.summary).toMatch(/details\[1\] contains invalid Unicode/);
    expect(r.details).toEqual([]);
  });
  it("preserves valid Unicode in a report", () => {
    const report = {
      status: "WARN",
      summary: "模型",
      details: ["loras/玩家.safetensors"]
    };
    expect(run(JSON.stringify(report))).toEqual(report);
  });
  it("still warns on invalid JSON", () => {
    expect(run("not json").status).toBe("WARN");
  });
  it("warns when node fails, even if it printed a valid PASS report", () => {
    const failFlag = path.join(dir, "fail");
    fs.writeFileSync(failFlag, "");
    const out = path.join(dir, "out.txt");
    fs.writeFileSync(out, JSON.stringify({ status: "PASS", summary: "s", details: [] }));
    const code =
      "import importlib.util, sys\nspec = importlib.util.spec_from_file_location('i', sys.argv[1])\n" +
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)\nprint(m.check_model_inventory().status)";
    const res = execFileSync("python3", ["-c", code, SCRIPT], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PATH: `${path.join(dir, "bin")}${path.delimiter}${process.env.PATH}`,
        PYTHONPATH: path.join(dir, "py"),
        FAKE_NODE_OUT: out,
        FAKE_NODE_FAIL: failFlag,
        HOME: dir
      }
    });
    expect(res.trim()).toBe("WARN");
  });
});
