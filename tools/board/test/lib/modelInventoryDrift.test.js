import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compareInventory, scanModels } from "../../src/lib/modelInventoryDrift.js";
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

const compare = async (listed) => compareInventory(listed, await scanModels(dir));

describe("model inventory drift", () => {
  it("reports nothing when the list and the disk agree, ignoring placeholder files", async () => {
    await put("loras/a.safetensors", "loras/put_loras_here");
    expect(await compare(["a.safetensors"])).toEqual({ unlisted: [], stale: [], misplaced: [] });
  });

  it("reports both gaps", async () => {
    await put("loras/new.safetensors", "checkpoints/sub/base.safetensors");
    expect(await compare(["base.safetensors", "deleted.safetensors"])).toEqual({
      unlisted: ["loras/new.safetensors"],
      stale: ["deleted.safetensors"],
      misplaced: []
    });
  });

  it("does not count a difference in case as a gap", async () => {
    await put("loras/Player.SAFETENSORS");
    expect(await compare(["player.safetensors"])).toEqual({ unlisted: [], stale: [], misplaced: [] });
  });

  it("reports a file in a folder no loader reads as misplaced, listed or not", async () => {
    await put("detection/sam3.safetensors", "detection/other.safetensors", "loras/a.safetensors");
    expect(await compare(["a.safetensors", "sam3.safetensors"])).toEqual({
      unlisted: [],
      stale: [],
      misplaced: ["detection/other.safetensors", "detection/sam3.safetensors"]
    });
  });

  it("does not call a model misplaced when a second copy is where a loader looks", async () => {
    await put("detection/sam3.safetensors", "diffusion_models/sam3.safetensors");
    expect(await compare(["sam3.safetensors"])).toEqual({ unlisted: [], stale: [], misplaced: [] });
  });

  it("treats a dangling link as not installed", async () => {
    await put("loras/a.safetensors");
    await fs.symlink(path.join(dir, "gone"), path.join(dir, "loras/b.safetensors"));
    expect((await compare(["a.safetensors", "b.safetensors"])).stale).toEqual(["b.safetensors"]);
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
