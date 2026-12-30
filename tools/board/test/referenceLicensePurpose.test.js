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

// ---- FIX ROUND 1 (PR 471) ----

async function readRecord(result) {
  return JSON.parse(await fs.readFile(result.provenancePath, "utf8"));
}

describe("fix round 1 -- saved record read back from disk", () => {
  it("library: the sidecar on disk has licence, normalised licence and purpose", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(
      openverseTable({ license: "by-sa", license_version: "4.0", license_url: "https://creativecommons.org/licenses/by-sa/4.0/?ref=openverse" })
    );
    const res = await fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport, purpose: "blender-training" });
    expect(await readRecord(res)).toMatchObject({ license: "by-sa", licenseNormalized: "by-sa-4.0", purpose: "blender-training" });
  });
  it("CLI: the sidecar on disk has licence, normalised licence and purpose", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(openverseTable({ license: "by", license_version: "3.0" }));
    const out = [];
    expect(await runCli(["fetch", "openverse", "abc-123", dir, "--purpose=blender-training"], { transport, log: (s) => out.push(s) })).toBe(0);
    expect(await readRecord(JSON.parse(out.join("")))).toMatchObject({ license: "by", licenseNormalized: "by-3.0", purpose: "blender-training" });
  });
});

describe("fix round 1 -- argument parsing", () => {
  const run = async (argv, meta = { license: "by", license_version: "4.0" }) => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(openverseTable(meta));
    const errs = [];
    const code = await runCli(
      argv.map((a) => (a === "$DIR" ? dir : a)),
      { transport, err: (s) => errs.push(s), log: () => {} }
    );
    return { code, calls: transport.calls, errs };
  };

  it("--purpose=<value> is the purpose, not the quarantine folder", async () => {
    const r = await run(["fetch", "openverse", "abc-123", "$DIR", "--purpose=blender-direct"]);
    expect(r.code).toBe(2); // BY is refused under blender-direct (the default rules would accept it)
    expect(r.calls).toEqual([OV_META]);
  });
  it("--purpose=<value> before the positionals works", async () => {
    const r = await run(["fetch", "--purpose=blender-training", "openverse", "abc-123", "$DIR"]);
    expect(r.code).toBe(0);
  });
  it("an empty --purpose= value is an error with no request", async () => {
    const r = await run(["fetch", "openverse", "abc-123", "$DIR", "--purpose="]);
    expect(r.code).not.toBe(0);
    expect(r.calls).toEqual([]);
  });
  it.each([
    [["fetch", "openverse", "abc-123", "$DIR", "--bogus"]],
    [["fetch", "openverse", "abc-123", "$DIR", "--purpose-x=1"]],
    [["fetch", "openverse", "abc-123", "$DIR", "extra"]],
    [["search", "openverse", "cat", "5", "extra"]],
    [["search", "openverse", "cat", "--limit=5"]]
  ])("usage error 64, no request: %j", async (argv) => {
    const r = await run(argv);
    expect(r.code).toBe(64);
    expect(r.calls).toEqual([]);
  });
  it.each([
    [["fetch", "openverse", "abc-123", "$DIR", "--purpose", "blender-training", "--purpose", "blender-training"]],
    [["fetch", "openverse", "abc-123", "$DIR", "--purpose=blender-training", "--purpose", "blender-training"]],
    [["fetch", "openverse", "abc-123", "$DIR", "--purpose=blender-training", "--purpose=blender-direct"]]
  ])("--purpose given twice is a usage error: %j", async (argv) => {
    const r = await run(argv);
    expect(r.code).toBe(64);
    expect(r.calls).toEqual([]);
  });
  it("search with --purpose is a usage error", async () => {
    for (const argv of [
      ["search", "openverse", "cat", "--purpose", "blender-training"],
      ["search", "openverse", "cat", "--purpose=blender-training"]
    ]) {
      const r = await run(argv);
      expect(r.code).toBe(64);
      expect(r.calls).toEqual([]);
    }
  });
});

describe("fix round 1 -- cc0 version and separators", () => {
  const o = (version) => ({ purpose: "blender-training", version });
  it("cc0 with a version field must have 1.0", () => {
    expect(evaluateLicense("cc0", o("1.0")).accepted).toBe(true);
    expect(evaluateLicense("cc0", o("4.0")).accepted).toBe(false);
    expect(evaluateLicense("cc0", o("foo")).accepted).toBe(false);
    expect(evaluateLicense("CC0 1.0", o("4.0")).accepted).toBe(false);
  });
  it.each(["CC BY -4.0", "CC BY-SA--4.0", "CC01.0", "CC BY  4.0", "CC BY\t4.0", "CC  BY 4.0"])("refuses %j", (s) => {
    expect(evaluateLicense(s, o()).accepted).toBe(false);
  });
  it.each(["CC BY 4.0", "CC BY-4.0", "CC-BY-SA-4.0", "cc by-sa 4.0", "CC0 1.0", "CC0-1.0"])("accepts %j", (s) => {
    expect(evaluateLicense(s, o()).accepted).toBe(true);
  });
  it("a version field that is not a text is refused, not converted", () => {
    for (const v of [["4.0"], 4, {}, true, null, undefined, ""]) {
      expect(evaluateLicense("by", o(v)).accepted).toBe(false);
    }
    expect(evaluateLicense("cc0", o(["1.0"])).accepted).toBe(false);
  });
});

describe("fix round 1 -- licence address must agree with the licence name", () => {
  const ev = (license, version, licenseUrl) => evaluateLicense(license, { purpose: "blender-training", version, licenseUrl });
  const CC = "https://creativecommons.org";
  it.each([
    `${CC}/licenses/by/4.0/`,
    `${CC}/licenses/by/4.0`,
    `${CC}/licenses/by/4.0/deed.en`,
    `${CC}/licenses/by/4.0/legalcode`,
    "http://www.creativecommons.org/licenses/by/4.0/",
    `${CC}/licenses/by/4.0/?ref=openverse`
  ])("accepts matching address %s", (u) => {
    expect(ev("by", "4.0", u)).toMatchObject({ accepted: true, normalized: "by-4.0" });
  });
  it("accepts the CC0 address and the MIT addresses", () => {
    expect(ev("cc0", undefined, `${CC}/publicdomain/zero/1.0/`).accepted).toBe(true);
    expect(ev("cc0", "1.0", `${CC}/publicdomain/zero/1.0/legalcode`).accepted).toBe(true);
    expect(ev("MIT", undefined, "https://opensource.org/licenses/MIT").accepted).toBe(true);
    expect(ev("MIT", undefined, "https://opensource.org/license/mit").accepted).toBe(true);
  });
  it("refuses a kind mismatch", () => {
    expect(ev("by", "4.0", `${CC}/licenses/by-sa/4.0/`).accepted).toBe(false);
    expect(ev("by", "4.0", `${CC}/licenses/by-nc/4.0/`).accepted).toBe(false);
    expect(ev("by-sa", "4.0", `${CC}/licenses/by/4.0/`).accepted).toBe(false);
    expect(ev("cc0", undefined, `${CC}/licenses/by/4.0/`).accepted).toBe(false);
  });
  it("refuses a version mismatch with the name or the version field", () => {
    expect(ev("by", "4.0", `${CC}/licenses/by/3.0/`).accepted).toBe(false);
    expect(ev("CC BY 4.0", undefined, `${CC}/licenses/by/3.0/`).accepted).toBe(false);
  });
  it("lets the address supply a missing version", () => {
    expect(ev("by", undefined, `${CC}/licenses/by/3.0/`)).toMatchObject({ accepted: true, normalized: "by-3.0" });
    expect(ev("CC BY-SA", undefined, `${CC}/licenses/by-sa/2.5/deed.en`)).toMatchObject({ accepted: true, normalized: "by-sa-2.5" });
  });
  it("refuses a country part, with a reason naming it", () => {
    const r = ev("by", "3.0", `${CC}/licenses/by/3.0/de/`);
    expect(r.accepted).toBe(false);
    expect(r.reason).toMatch(/country/i);
    expect(ev("by", "3.0", `${CC}/licenses/by/3.0/de/deed.de`).accepted).toBe(false);
  });
  it("refuses any other host for a CC licence and never takes a version from it", () => {
    expect(ev("by", "4.0", "https://evil.example/licenses/by/4.0/").accepted).toBe(false);
    expect(ev("by", undefined, "https://evil.example/licenses/by/4.0/").accepted).toBe(false);
    expect(ev("cc0", undefined, "https://evil.example/publicdomain/zero/1.0/").accepted).toBe(false);
    expect(ev("by", "4.0", "https://creativecommons.org.evil.example/licenses/by/4.0/").accepted).toBe(false);
    expect(ev("by", "4.0", "https://user@creativecommons.org/licenses/by/4.0/").accepted).toBe(false);
    expect(ev("by", "4.0", "ftp://creativecommons.org/licenses/by/4.0/").accepted).toBe(false);
  });
  it("refuses a CC address for an MIT picture, and an MIT address for a CC one", () => {
    expect(ev("MIT", undefined, `${CC}/licenses/by/4.0/`).accepted).toBe(false);
    expect(ev("by", "4.0", "https://opensource.org/licenses/MIT").accepted).toBe(false);
  });
  it("accepts no address at all", () => {
    expect(ev("by", "4.0", undefined).accepted).toBe(true);
    expect(ev("by", "4.0", null).accepted).toBe(true);
  });
  it("refuses an address that is not a text or not a URL", () => {
    expect(ev("by", "4.0", ["x"]).accepted).toBe(false);
    expect(ev("by", "4.0", "not a url").accepted).toBe(false);
  });
  it("the default (no purpose) rules ignore the address", () => {
    expect(evaluateLicense("CC BY 4.0", { licenseUrl: "https://evil.example/" }).accepted).toBe(true);
  });
});

describe("fix round 1 -- the address is read from the source and never requested", () => {
  it("Openverse license_url disagreeing with the name stops after the metadata call", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(
      openverseTable({ license: "by", license_version: "4.0", license_url: "https://creativecommons.org/licenses/by-sa/4.0/" })
    );
    await expect(
      fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport, purpose: "blender-training" })
    ).rejects.toThrow(/rejected/);
    expect(transport.calls).toEqual([OV_META]);
  });
  it("Openverse license_url on another host is refused; the address is never fetched", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(
      openverseTable({ license: "by", license_version: "4.0", license_url: "https://evil.example/licenses/by/4.0/" })
    );
    await expect(
      fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport, purpose: "blender-training" })
    ).rejects.toThrow(/rejected/);
    expect(transport.calls).toEqual([OV_META]);
  });
  it("Openverse license_url supplies a missing version", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(openverseTable({ license: "by", license_url: "https://creativecommons.org/licenses/by/2.0/" }));
    const res = await fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport, purpose: "blender-training" });
    expect(res.record.licenseNormalized).toBe("by-2.0");
  });
  it("Wikimedia LicenseUrl is read from extmetadata and checked against the name", async () => {
    const dir = await makeTmpDir();
    const metaUrl = REFERENCE_SOURCES.wikimedia.assetMetadataUrl("File:X.png");
    const info = {
      url: "https://upload.wikimedia.org/x.png",
      extmetadata: {
        LicenseShortName: { value: "CC BY-SA 4.0" },
        LicenseUrl: { value: "https://creativecommons.org/licenses/by/4.0/" }
      }
    };
    const transport = fakeTransport({ [metaUrl]: json({ query: { pages: { 1: { title: "File:X.png", imageinfo: [info] } } } }) });
    await expect(
      fetchReference({ sourceId: "wikimedia", assetId: "File:X.png", quarantineDir: dir, transport, purpose: "blender-training" })
    ).rejects.toThrow(/rejected/);
    expect(transport.calls).toEqual([metaUrl]);
  });
});

describe("fix round 2 -- MIT addresses", () => {
  const BAD = [
    "https://opensource.org/license/mit-0",
    "https://opensource.org/license/apache-2-0",
    "https://creativecommons.org/licenses/mit/4.0/",
    "https://creativecommons.org/licenses/by/4.0/",
    "https://www.opensource.org/license/apache-2-0"
  ];
  it.each(["blender-direct", "blender-training"])("refuses non-MIT addresses for MIT, purpose %s", (purpose) => {
    for (const licenseUrl of BAD) {
      expect(evaluateLicense("MIT", { purpose, licenseUrl }).accepted, licenseUrl).toBe(false);
    }
    expect(evaluateLicense("MIT", { purpose, licenseUrl: "https://www.opensource.org/licenses/MIT" }).accepted).toBe(true);
    expect(evaluateLicense("MIT", { purpose, licenseUrl: "https://opensource.org/license/mit" }).accepted).toBe(true);
  });
  it.each(["blender-direct", "blender-training"])("fetch stops after the metadata call, purpose %s", async (purpose) => {
    const dir = await makeTmpDir();
    for (const license_url of BAD.slice(0, 3)) {
      const transport = fakeTransport(openverseTable({ license: "MIT", license_url }));
      await expect(
        fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport, purpose })
      ).rejects.toThrow(/rejected/);
      expect(transport.calls).toEqual([OV_META]);
    }
  });
});

describe("fix round 3 -- addresses", () => {
  const DOTTED = [
    ["MIT", "https://opensource.org./license/mit-0"],
    ["MIT", "https://opensource.org%2e/license/apache-2-0"],
    ["MIT", "https://opensource.org../license/mit-0"],
    ["MIT", "https://creativecommons.org./licenses/by-nc/4.0/"]
  ];
  it.each(["blender-direct", "blender-training"])("refuses a host name ending in a dot, purpose %s", (purpose) => {
    for (const [name, licenseUrl] of DOTTED) {
      const r = evaluateLicense(name, { purpose, licenseUrl });
      expect(r.accepted, licenseUrl).toBe(false);
      expect(r.reason).toMatch(/ends in a dot/);
    }
  });
  it.each(["blender-direct", "blender-training"])("fetch stops after the metadata call for dotted hosts, purpose %s", async (purpose) => {
    const dir = await makeTmpDir();
    for (const [license, license_url] of DOTTED) {
      const transport = fakeTransport(openverseTable({ license, license_url }));
      await expect(
        fetchReference({ sourceId: "openverse", assetId: "abc-123", quarantineDir: dir, transport, purpose })
      ).rejects.toThrow(/rejected/);
      expect(transport.calls).toEqual([OV_META]);
    }
  });
  it.each(["blender-direct", "blender-training"])("refuses licence/licences spellings, purpose %s", (purpose) => {
    for (const p of ["licence/mit", "licences/mit", "licence/mit/"]) {
      expect(evaluateLicense("MIT", { purpose, licenseUrl: `https://opensource.org/${p}` }).accepted, p).toBe(false);
    }
    for (const p of ["license/mit", "licenses/mit", "licenses/MIT/", "license/mit/"]) {
      expect(evaluateLicense("MIT", { purpose, licenseUrl: `https://opensource.org/${p}` }).accepted, p).toBe(true);
    }
  });
  it("accepts capital letters in the language part of deed and legalcode", () => {
    const ev = (name, version, licenseUrl) => evaluateLicense(name, { purpose: "blender-training", version, licenseUrl });
    expect(ev("by", "4.0", "https://creativecommons.org/licenses/by/4.0/deed.zh-Hans").accepted).toBe(true);
    expect(ev("by", "4.0", "https://creativecommons.org/licenses/by/4.0/legalcode.zh-Hans").accepted).toBe(true);
    expect(ev("cc0", undefined, "https://creativecommons.org/publicdomain/zero/1.0/deed.zh-Hans").accepted).toBe(true);
    expect(ev("cc0", undefined, "https://creativecommons.org/publicdomain/zero/1.0/legalcode.zh-Hans").accepted).toBe(true);
  });
});

describe("fix round 2 -- a value that starts with -- is a missing value", () => {
  it("--purpose --purpose=blender-training is a usage error", async () => {
    const dir = await makeTmpDir();
    const transport = fakeTransport(openverseTable({ license: "by", license_version: "4.0" }));
    const code = await runCli(["fetch", "openverse", "abc-123", dir, "--purpose", "--purpose=blender-training"], {
      transport,
      err: () => {},
      log: () => {}
    });
    expect(code).toBe(64);
    expect(transport.calls).toEqual([]);
  });
});
