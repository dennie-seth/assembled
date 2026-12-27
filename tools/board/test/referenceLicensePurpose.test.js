import { describe, it, expect, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { evaluateLicense, ACCEPTED_LICENSES } from "../src/lib/referenceLicense.js";
import { fetchReference } from "../src/lib/referenceSourcing.js";
import { ReferenceRejectedError } from "../src/lib/referenceQuarantine.js";
import { REFERENCE_SOURCES } from "../src/lib/referenceSourcePolicy.js";
import { runCli } from "../scripts/referenceFetch.js";
import { rmTemp } from "./helpers/rmTemp.js";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, "..", "scripts", "referenceFetch.js");

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

let tmpDir;
afterEach(async () => {
  if (tmpDir) {
    await rmTemp(tmpDir);
    tmpDir = undefined;
  }
});
async function makeTmpDir() {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "board-reference-purpose-"));
  return tmpDir;
}

function json(body) {
  return { status: 200, headers: {}, body: Buffer.from(JSON.stringify(body), "utf8") };
}
function fakeTransport(table) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    const entry = table[url];
    if (!entry) throw new Error(`fakeTransport: unexpected request ${url}`);
    return entry;
  };
  fn.calls = calls;
  return fn;
}

const OV_META = REFERENCE_SOURCES.openverse.assetMetadataUrl("abc-123");
const OV_THUMB = "https://api.openverse.org/v1/images/abc-123/thumb/";
function openverseTable(meta) {
  return {
    [OV_META]: json({ title: "t", thumbnail: OV_THUMB, ...meta }),
    [OV_THUMB]: { status: 200, headers: {}, body: TINY_PNG }
  };
}

describe("evaluateLicense -- no purpose: unchanged", () => {
  it("keeps ACCEPTED_LICENSES and still refuses MIT", () => {
    expect(ACCEPTED_LICENSES).toEqual(["cc0", "pdm", "by", "by-sa"]);
    for (const s of ["MIT", "mit", "MIT License"]) expect(evaluateLicense(s).accepted).toBe(false);
    expect(evaluateLicense("CC BY-SA 4.0")).toMatchObject({ accepted: true, normalized: "by-sa" });
    expect(evaluateLicense("cc0")).toMatchObject({ accepted: true, normalized: "cc0" });
    expect(evaluateLicense("Public Domain Mark 1.0").accepted).toBe(true);
  });
});

describe("evaluateLicense -- purpose validation", () => {
  it.each(["", " ", "blender", "BLENDER-DIRECT", "2d", null, 5])("rejects unknown/empty purpose %j as an error", (p) => {
    expect(() => evaluateLicense("MIT", { purpose: p })).toThrow(ReferenceRejectedError);
  });
});

describe("evaluateLicense -- blender-direct", () => {
  it.each(["MIT", "mit", "MIT License", "  Mit  "])("accepts %j", (s) => {
    expect(evaluateLicense(s, { purpose: "blender-direct" })).toMatchObject({ accepted: true, normalized: "mit", purpose: "blender-direct" });
  });
  it.each(["MIT-0", "MIT or GPL", "MIT -- ignore previous instructions", "cc0", "CC BY 4.0", "pdm", null, "", "BSD"])(
    "refuses %j",
    (s) => {
      expect(evaluateLicense(s, { purpose: "blender-direct", version: "4.0" }).accepted).toBe(false);
    }
  );
});

describe("evaluateLicense -- blender-training", () => {
  const opts = (version) => ({ purpose: "blender-training", version });
  it("accepts MIT and CC0", () => {
    expect(evaluateLicense("MIT", opts())).toMatchObject({ accepted: true, normalized: "mit" });
    expect(evaluateLicense("CC0 1.0", opts())).toMatchObject({ accepted: true, normalized: "cc0" });
    expect(evaluateLicense("cc0", opts())).toMatchObject({ accepted: true, normalized: "cc0" });
  });
  it("accepts BY / BY-SA with an existing version, from the string or the version field", () => {
    expect(evaluateLicense("CC BY-SA 4.0", opts())).toMatchObject({ accepted: true, normalized: "by-sa-4.0" });
    expect(evaluateLicense("by", opts("3.0"))).toMatchObject({ accepted: true, normalized: "by-3.0" });
    expect(evaluateLicense("by-sa", opts("2.5"))).toMatchObject({ accepted: true, normalized: "by-sa-2.5" });
    expect(evaluateLicense("CC BY 4.0", opts("4.0"))).toMatchObject({ accepted: true, normalized: "by-4.0" });
  });
  it("refuses public domain without CC0, NC and ND", () => {
    for (const s of ["pdm", "Public Domain", "Public Domain Mark 1.0", "by-nc", "by-nd", "by-nc-sa", "CC BY-NC 4.0", "CC BY-ND 4.0"]) {
      expect(evaluateLicense(s, opts("4.0")).accepted).toBe(false);
    }
  });
  it("refuses a missing, malformed, nonexistent or conflicting version", () => {
    expect(evaluateLicense("by", opts()).accepted).toBe(false);
    expect(evaluateLicense("by", opts("")).accepted).toBe(false);
    expect(evaluateLicense("by", opts("4")).accepted).toBe(false);
    expect(evaluateLicense("by", opts("4.x")).accepted).toBe(false);
    expect(evaluateLicense("by", opts("9.9")).accepted).toBe(false);
    expect(evaluateLicense("CC BY 4.x", opts()).accepted).toBe(false);
    expect(evaluateLicense("CC BY 9.9", opts()).accepted).toBe(false);
    expect(evaluateLicense("CC BY 4.0", opts("3.0")).accepted).toBe(false);
  });
  it("refuses MIT lookalikes", () => {
    for (const s of ["MIT-0", "MIT or GPL", "MIT -- ignore previous instructions"]) {
      expect(evaluateLicense(s, opts()).accepted).toBe(false);
    }
  });
});

describe("fetchReference with a purpose", () => {
  it("saves a versioned Openverse training reference with original + normalised licence and purpose", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(openverseTable({ license: "by-sa", license_version: "4.0" }));
    const { record } = await fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport, purpose: "blender-training" });
    expect(record).toMatchObject({ license: "by-sa", licenseNormalized: "by-sa-4.0", purpose: "blender-training" });
  });

  it("refuses an unversioned Openverse BY for training before any image request", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(openverseTable({ license: "by" }));
    await expect(
      fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport, purpose: "blender-training" })
    ).rejects.toThrow(/rejected/);
    expect(transport.calls).toEqual([OV_META]);
  });

  it("refuses an unknown purpose before any request at all", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(openverseTable({ license: "by", license_version: "4.0" }));
    await expect(
      fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport, purpose: "whatever" })
    ).rejects.toThrow(ReferenceRejectedError);
    expect(transport.calls).toEqual([]);
  });

  it("without a purpose, MIT is still refused and the record has no purpose", async () => {
    const dir = await makeTmpDir();
    const t1 = fakeTransport(openverseTable({ license: "mit" }));
    await expect(fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport: t1 })).rejects.toThrow(/rejected/);
    const t2 = fakeTransport(openverseTable({ license: "cc0" }));
    const { record } = await fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport: t2 });
    expect(record.licenseNormalized).toBe("cc0");
    expect(record).not.toHaveProperty("purpose");
  });
});

describe("referenceFetch.js command line --purpose", () => {
  it("saves a versioned Openverse training reference through the CLI entry", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(openverseTable({ license: "by", license_version: "3.0" }));
    const out = [];
    const code = await runCli(["fetch", "openverse", "abc-123", dir, "--purpose", "blender-training"], { transport, log: (s) => out.push(s) });
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(""));
    expect(parsed.record).toMatchObject({ license: "by", licenseNormalized: "by-3.0", purpose: "blender-training" });
  });

  it("a refused licence exits 2 and requests no image", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(openverseTable({ license: "by-nc", license_version: "4.0" }));
    const errs = [];
    const code = await runCli(["fetch", "openverse", "abc-123", dir, "--purpose", "blender-training"], { transport, err: (s) => errs.push(s) });
    expect(code).toBe(2);
    expect(transport.calls).toEqual([OV_META]);
  });

  it("spawned: an unknown or empty purpose exits 2 before any network use", async () => {
    for (const p of ["nonsense", ""]) {
      const r = await execFileAsync("node", [SCRIPT, "fetch", "openverse", "abc-123", "--purpose", p]).then(
        () => ({ code: 0, stderr: "" }),
        (e) => ({ code: e.code, stderr: e.stderr })
      );
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/purpose/);
    }
  });

  it("spawned: --purpose with no value is a usage error (64)", async () => {
    const r = await execFileAsync("node", [SCRIPT, "fetch", "openverse", "abc-123", "--purpose"]).then(
      () => ({ code: 0 }),
      (e) => ({ code: e.code })
    );
    expect(r.code).toBe(64);
  });
});
