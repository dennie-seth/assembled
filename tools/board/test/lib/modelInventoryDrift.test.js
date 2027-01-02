import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareInventory, describeDrift, scanModels } from "../../src/lib/modelInventoryDrift.js";
import { INSTALLED_MODELS } from "../../src/runner/capabilityInventory.js";
import { checkCapabilityPreflight } from "../../src/runner/capabilityPreflight.js";
import { rmTemp } from "../helpers/rmTemp.js";

const execFileAsync = promisify(execFile);
const BOARD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
let dir;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "board-models-"));
});
afterEach(() => rmTemp(dir));

async function put(...names) {
  for (const name of names) {
    await fs.mkdir(path.dirname(path.join(dir, name)), { recursive: true });
    await fs.writeFile(path.join(dir, name), "");
  }
}

const compare = async (listed) => {
  const { files, unreadable } = await scanModels(dir);
  return compareInventory(listed, files, unreadable);
};
const NONE = { unlisted: [], stale: [], misplaced: [], caseOnly: [], unreadable: [] };

describe("model inventory drift", () => {
  it("reports nothing when the list and the disk agree, ignoring placeholder files", async () => {
    await put("loras/a.safetensors", "loras/put_loras_here");
    expect(await compare(["a.safetensors"])).toEqual(NONE);
  });

  it("reports both gaps", async () => {
    await put("loras/new.safetensors", "checkpoints/sub/base.safetensors");
    expect(await compare(["base.safetensors", "deleted.safetensors"])).toEqual({
      ...NONE,
      unlisted: ["loras/new.safetensors"],
      stale: ["deleted.safetensors"]
    });
  });

  it("reports a difference in case on its own: neither unlisted nor stale", async () => {
    await put("loras/Player.safetensors");
    expect(await compare(["player.safetensors"])).toEqual({
      ...NONE,
      caseOnly: [{ listed: "player.safetensors", installed: "loras/Player.safetensors" }]
    });
  });

  it("reports nothing about case when a second file has the exact spelling", async () => {
    await put("loras/Player.safetensors", "loras/player.safetensors");
    expect(await compare(["player.safetensors"])).toEqual(NONE);
  });

  it("reports a file in a folder no loader reads as misplaced, listed or not", async () => {
    await put("detection/sam3.safetensors", "detection/other.safetensors", "loras/a.safetensors");
    expect(await compare(["a.safetensors", "sam3.safetensors"])).toEqual({
      ...NONE,
      misplaced: ["detection/other.safetensors", "detection/sam3.safetensors"]
    });
  });

  it("does not call a model misplaced when a second copy is where a loader looks", async () => {
    await put("detection/sam3.safetensors", "diffusion_models/sam3.safetensors");
    expect(await compare(["sam3.safetensors"])).toEqual(NONE);
  });

  it("treats a dangling link as not installed", async () => {
    await put("loras/a.safetensors");
    await fs.symlink(path.join(dir, "gone"), path.join(dir, "loras/b.safetensors"));
    expect((await compare(["a.safetensors", "b.safetensors"])).stale).toEqual(["b.safetensors"]);
  });

  it.each(["EACCES", "EIO"])("reports a %s on a file by itself and does not call the model stale", async (code) => {
    await put("loras/a.safetensors", "loras/b.safetensors");
    const stat = async (file) => {
      if (file.endsWith("b.safetensors")) throw Object.assign(new Error(code), { code });
      return fs.stat(file);
    };
    const { files, unreadable } = await scanModels(dir, { stat });
    expect(files).toEqual(["loras/a.safetensors"]);
    expect(unreadable).toEqual([{ file: "loras/b.safetensors", code }]);
    const drift = compareInventory(["a.safetensors", "b.safetensors"], files, unreadable);
    expect(drift.stale).toEqual([]);
    expect(drift.unreadable).toEqual(unreadable);
    expect(describeDrift(drift).join("\n")).toMatch(new RegExp(`loras/b.safetensors.*${code}`));
  });

  it("qualifies prerequisite refusal and reports files with no match", () => {
    const lines = describeDrift({
      ...NONE,
      unlisted: ["loras/a.safetensors", "loras/b.gguf", "loras/c.bin", "loras/d.pth"]
    }, []);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain(
      "a.safetensors (not listed, so cards that need it are refused, cards that make it are not)"
    );
    for (const line of lines.slice(1)) {
      expect(line).toContain("the preflight finds no model name in this file name");
      expect(line).not.toContain("refused");
    }
  });

  it("qualifies refusal of the installed spelling in a case-only difference", () => {
    const listed = ["player.safetensors"];
    const drift = compareInventory(listed, ["loras/Player.safetensors"]);
    expect(describeDrift(drift, listed)).toEqual([
      "listed as player.safetensors but installed as loras/Player.safetensors; " +
        "the preflight reads Player.safetensors (not listed, so cards that need it are refused, cards that make it are not)"
    ]);
  });

  it.each(["missing", "empty"])("says it cannot tell when the models folder is %s", async (state) => {
    await expect(scanModels(state === "missing" ? path.join(dir, "nope") : dir)).rejects.toThrow(/model/);
  });
});

describe("checkModelInventory.js", () => {
  const run = (models, ...args) =>
    execFileAsync("node", [path.join(BOARD, "scripts/checkModelInventory.js"), ...args], {
      env: { ...process.env, COMFYUI_MODELS_DIR: models }
    });

  it("warns about drift and still exits 0", async () => {
    await put("loras/brand_new.safetensors");
    const { stdout } = await run(dir);
    expect(stdout).toMatch(/^WARN/);
    expect(stdout).toContain("loras/brand_new.safetensors");
  });

  it("claims nothing is missing when the host cannot be read", async () => {
    const { stdout } = await run(path.join(dir, "nope"), "--json");
    const report = JSON.parse(stdout);
    expect(report.status).toBe("SKIP");
    for (const name of INSTALLED_MODELS) expect(stdout).not.toContain(name);
  });

  it("warns about a case-only difference", async () => {
    await put(...INSTALLED_MODELS.map((name, i) => `loras/${i === 0 ? name.toUpperCase() : name}`));
    expect((await run(dir)).stdout).toMatch(/^WARN/);
  });

  it("passes when every listed model is on disk", async () => {
    await put(...INSTALLED_MODELS.map((name) => `loras/${name}`));
    expect((await run(dir)).stdout).toMatch(/^PASS/);
  });
});

describe("the preflight guard", () => {
  const card = (name) => ({ id: "T-0001", body: `## Acceptance\n\n- [ ] Uses \`${name}\` for the render\n` });
  const check = (name) => checkCapabilityPreflight(card(name), "assets", { agentsDir: path.join(BOARD, "../../.claude/agents") });

  it("still refuses a model that is on disk but not listed, and names the command to run", async () => {
    const result = check("brand_new.safetensors");
    expect(result.ok).toBe(false);
    expect(result.message).toContain("npm run check:model-inventory");
  });

  it("still accepts a listed model", () => {
    expect(check(INSTALLED_MODELS[0]).ok).toBe(true);
  });
});
