// T-0536: the drift report names what the preflight really reads, and check_model_inventory() only ever warns.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rmTemp } from "../helpers/rmTemp.js";
import { describeDrift } from "../../src/lib/modelInventoryDrift.js";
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
  const unlisted = (file, listed) => describeDrift({ ...NONE, unlisted: [file] }, listed).join("\n");

  it("a normal name is refused", () => {
    expect(unlisted("loras/a.safetensors", [])).toMatch(/cards naming it are refused/);
  });
  it("a type the preflight does not check is not claimed refused", () => {
    const text = unlisted("loras/a.gguf", []);
    expect(text).toMatch(/preflight does not check/);
    expect(text).not.toMatch(/refused/);
  });
  it("names the shorter name and says refused when it is not listed", () => {
    const text = unlisted("loras/My Player.safetensors", []);
    expect(text).toContain("Player.safetensors");
    expect(text).toMatch(/refused/);
  });
  it("names the shorter name and does not say refused when it is listed", () => {
    const text = unlisted("loras/My Player.safetensors", ["Player.safetensors"]);
    expect(text).toContain("Player.safetensors");
    expect(text).not.toMatch(/refused/);
  });
  it("names both when the preflight finds two", () => {
    const text = unlisted("loras/x.pt y.ckpt", ["x.pt"]);
    expect(text).toContain("x.pt");
    expect(text).toContain("y.ckpt");
    expect(text).toMatch(/y\.ckpt.*refused/);
  });
  it("the case-only line names what the preflight finds too", () => {
    const [line] = describeDrift(
      { ...NONE, caseOnly: [{ listed: "player.safetensors", installed: "loras/My Player.safetensors" }] },
      []
    );
    expect(line).toContain("Player.safetensors");
  });
});

describe("check_model_inventory()", () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "t0536-"));
    fs.mkdirSync(path.join(dir, "bin"));
    fs.mkdirSync(path.join(dir, "py", "requests"), { recursive: true });
    fs.writeFileSync(path.join(dir, "py", "requests", "__init__.py"), "");
    // A stand-in node: prints the canned output (or fails) and never runs the real script.
    fs.writeFileSync(
      path.join(dir, "bin", "node"),
      '#!/bin/sh\nif [ -f "$FAKE_NODE_FAIL" ]; then echo boom >&2; exit 3; fi\ncat "$FAKE_NODE_OUT"\n',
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
  it("reports SKIP as PASS", () => {
    const r = run(JSON.stringify({ status: "SKIP", summary: "no drive", details: [] }));
    expect(r.status).toBe("PASS");
    expect(r.summary).toContain("no drive");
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
    ["a non-string status", '{"status":["PASS"],"summary":"s","details":[]}', /status/]
  ])("warns, never raises or fails, on %s", (_label, stdout, re) => {
    const r = run(stdout);
    expect(r.status).toBe("WARN");
    expect(r.summary).toMatch(re);
  });
  it("still warns on invalid JSON", () => {
    expect(run("not json").status).toBe("WARN");
  });
  it("still warns when node fails", () => {
    const failFlag = path.join(dir, "fail");
    fs.writeFileSync(failFlag, "");
    const out = path.join(dir, "out.txt");
    fs.writeFileSync(out, "");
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
