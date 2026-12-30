#!/usr/bin/env node
/**
 * T-0413: reports where INSTALLED_MODELS (src/runner/capabilityInventory.js) and the ComfyUI model
 * folders disagree. Read-only, needs neither a GPU nor a running ComfyUI, and always exits 0 after a
 * report: a person decides what goes in the list.
 *
 * Usage: npm run check:model-inventory [-- --json]
 * Env:   COMFYUI_MODELS_DIR -- the models folder (default /mnt/f/ComfyUI/models)
 */
import { INSTALLED_MODELS } from "../src/runner/capabilityInventory.js";
import { compareInventory, scanModels } from "../src/lib/modelInventoryDrift.js";

const modelsDir = process.env.COMFYUI_MODELS_DIR || "/mnt/f/ComfyUI/models";

async function buildReport() {
  let files;
  try {
    files = await scanModels(modelsDir);
  } catch (err) {
    return { status: "SKIP", summary: `${err.message}. Nothing was compared.`, details: [] };
  }
  const { unlisted, stale, misplaced } = compareInventory(INSTALLED_MODELS, files);
  const details = [
    ...unlisted.map((file) => `on disk but not listed, so cards naming it are refused: ${file}`),
    ...stale.map((name) => `listed but not on disk, so cards naming it fail later: ${name}`),
    ...misplaced.map((file) => `on disk where no known loader looks: ${file}`)
  ];
  return {
    status: details.length > 0 ? "WARN" : "PASS",
    summary:
      `${INSTALLED_MODELS.length} listed, ${files.length} on disk: ${unlisted.length} not listed, ` +
      `${stale.length} stale, ${misplaced.length} misplaced`,
    details
  };
}

const report = await buildReport();
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report));
} else {
  console.log(`${report.status}: ${report.summary}`);
  for (const detail of report.details) console.log(`  ${detail}`);
}
