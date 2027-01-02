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

  // The whole report, not only its first line: a second line could contradict the first.
  const only = (lines) => {
    expect(lines).toEqual([expect.any(String)]);
    return lines[0];
  };

  const unlisted = (file, listed) =>
    only(describeDrift({ ...NONE, unlisted: [file] }, listed));

  const caseLine = (file, listed) =>
    only(describeDrift(compareInventory(listed, [file]), listed));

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
    const listed = ["my player.safetensors", "Player.safetensors"];
    const drift = compareInventory(listed, ["loras/My Player.safetensors"]);
    expect(describeDrift(drift, listed)).toEqual([
      "listed as my player.safetensors but installed as loras/My Player.safetensors; the preflight reads Player.safetensors (listed)",
      "listed but not found on disk: Player.safetensors"
    ]);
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
    expect(describeDrift(drift, listed)).toEqual([
      `on disk but not listed, the preflight reads ${verdict("other.safetensors")}: loras/other.safetensors`,
      "listed but not found on disk: My Player.safetensors"
    ]);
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

  const run = (stdout, setup = "") => {
    const out = path.join(dir, "out.txt");
    fs.writeFileSync(out, stdout);
    const code = [
      "import importlib.util, json, sys",
      "spec = importlib.util.spec_from_file_location('integrity', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      setup,
      "r = m.check_model_inventory()",
      "print(json.dumps({'status': r.status, 'summary': r.summary, 'details': r.details}))"
    ].join("\n");
    const res = execFileSync("python3", ["-c", code, SCRIPT], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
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
  describe("limits", () => {
    const MIB = 1024 * 1024;
    const report = (status, details, summary = "s") => JSON.stringify({ status, summary, details });
    // A valid report of exactly this many bytes.
    const sized = (status, bytes) => report(status, ["x".repeat(bytes - report(status, [""]).length)]);

    it("accepts a report of exactly 1 MiB", () => {
      const r = run(sized("PASS", MIB));
      expect([r.status, r.details.length]).toEqual(["PASS", 1]);
    });
    it.each(["PASS", "WARN", "SKIP"])("warns about a %s report one byte larger", (status) => {
      const r = run(sized(status, MIB + 1));
      expect(r.status).toBe("WARN");
      expect(r.summary).toMatch(/printed more than 1048576 bytes/);
      expect(r.details).toEqual([]);
    });
    it("accepts 1000 details", () => {
      const r = run(report("WARN", Array(1000).fill("d")));
      expect([r.status, r.summary, r.details.length]).toEqual(["WARN", "s", 1000]);
    });
    it.each(["PASS", "WARN", "SKIP"])("warns about 1001 details, also for %s", (status) => {
      const r = run(report(status, Array(1001).fill("d")));
      expect(r.status).toBe("WARN");
      expect(r.summary).toMatch(/too many details \(1001, at most 1000\)/);
      expect(r.details).toEqual([]);
    });
    it("names a wrong summary before it looks at any detail", () => {
      expect(run(report("PASS", Array(1001).fill(3), 5)).summary).toMatch(/summary is not a string/);
    });
    it("shortens an unknown status", () => {
      const r = run(report("y".repeat(5000), []));
      expect(r.summary).toMatch(/unknown status: 'yyy/);
      expect(r.summary.length).toBeLessThan(600);
    });

    // Each stand-in would go on for 8 seconds. It writes its process id down, so the test can see
    // that it is not left. 5 MB are far above the limit and harmless if nothing stops them.
    it.each([
      ["prints too much", `head -c 5000000 /dev/zero | tr '\\0' x; exit 0`, /printed more than/],
      ["goes on after it printed too much", `head -c 5000000 /dev/zero | tr '\\0' x; exec sleep 8`, /timed out after/],
      ["prints nothing and does not end", "exec sleep 8", /timed out after/],
      ["closes its output and does not end", "exec sleep 8 >/dev/null", /timed out after/],
      [
        "prints a little all the time",
        "i=0; while [ $i -lt 800 ]; do echo x; sleep 0.01; i=$((i+1)); done",
        /timed out after/
      ]
    ])("ends a script that %s", (_label, body, re) => {
      const pid = path.join(dir, "pid");
      fs.writeFileSync(path.join(dir, "bin", "node"), `#!/bin/sh\necho $$ > '${pid}'\n${body}\n`, { mode: 0o755 });
      const started = Date.now();
      const r = run("", "m.MODEL_REPORT_TIMEOUT = 1");
      expect(r.status).toBe("WARN");
      expect(r.summary).toMatch(re);
      expect(Date.now() - started).toBeLessThan(6000);
      expect(fs.existsSync(`/proc/${fs.readFileSync(pid, "utf8").trim()}`)).toBe(false);
    }, 20000);
    it("gives up on a script that does not end even after it was killed", () => {
      // No real process: every wait of this one runs out.
      const calls = path.join(dir, "calls");
      const setup = [
        "import subprocess",
        "calls = []",
        "class Stuck:",
        "    def __init__(self, args, **kw): self.args = args",
        "    def wait(self, timeout=None):",
        "        calls.append(['wait', timeout])",
        `        with open(${JSON.stringify(calls)}, 'w') as f: json.dump(calls, f)`,
        "        if timeout is None: raise SystemExit('waited without a limit')",
        "        raise subprocess.TimeoutExpired(self.args, timeout)",
        "    def kill(self): calls.append(['kill'])",
        "subprocess.Popen = Stuck"
      ].join("\n");
      const r = run("", setup);
      expect(r.status).toBe("WARN");
      expect(r.summary).toMatch(/ran longer than 60 seconds and could not be ended/);
      expect(r.details).toEqual([]);
      expect(JSON.parse(fs.readFileSync(calls, "utf8"))).toEqual([["wait", 60], ["kill"], ["wait", 5]]);
    });
    it("never keeps more than the limit on disk, whatever the script does about the refusal", () => {
      const size = path.join(dir, "size");
      fs.writeFileSync(
        path.join(dir, "bin", "node"),
        `#!/bin/sh\ntrap '' XFSZ\nfor i in 1 2 3; do head -c 2000000 /dev/zero; done\nexit 0\n`,
        { mode: 0o755 }
      );
      // The size that the checker itself sees, written down on the way.
      const setup = [
        "import os",
        "fstat = os.fstat",
        "def note(fd):",
        "    s = fstat(fd)",
        `    with open(${JSON.stringify(size)}, 'w') as f: f.write(str(s.st_size))`,
        "    return s",
        "os.fstat = note"
      ].join("\n");
      expect(run("", setup).summary).toMatch(/printed more than/);
      expect(Number(fs.readFileSync(size, "utf8"))).toBe(MIB + 1);
    });
    it("does not wait for a silent child that the script left", () => {
      fs.writeFileSync(
        path.join(dir, "bin", "node"),
        '#!/bin/sh\nsleep 3 &\ncat "$FAKE_NODE_OUT"\n',
        { mode: 0o755 }
      );
      const started = Date.now();
      expect(run(report("PASS", ["d"]))).toEqual({ status: "PASS", summary: "s", details: ["d"] });
      expect(Date.now() - started).toBeLessThan(2500);
    });
    it("warns about a script that fails after a good report, also when SIGCHLD is ignored", () => {
      fs.writeFileSync(path.join(dir, "bin", "node"), '#!/bin/sh\ncat "$FAKE_NODE_OUT"\nexit 3\n', { mode: 0o755 });
      const r = run(report("PASS", ["d"]), "import signal\nsignal.signal(signal.SIGCHLD, signal.SIG_IGN)");
      expect(r.status).toBe("WARN");
      expect(r.summary).toMatch(/exit status 3/);
    });
    it("signals no process group, also when SIGCHLD is ignored", () => {
      const setup = [
        "import os, signal",
        "signal.signal(signal.SIGCHLD, signal.SIG_IGN)",
        "def never(*a): raise SystemExit('killpg was called')",
        "os.killpg = never"
      ].join("\n");
      expect(run(report("PASS", ["d"]), setup)).toEqual({ status: "PASS", summary: "s", details: ["d"] });
    });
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
