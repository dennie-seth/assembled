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
import { compareInventory, describeDrift, scanModels } from "../src/lib/modelInventoryDrift.js";

const modelsDir = process.env.COMFYUI_MODELS_DIR || "/mnt/f/ComfyUI/models";

async function buildReport() {
  let files;
  try {
    files = await scanModels(modelsDir);
  } catch (err) {
    return { status: "SKIP", summary: `${err.message}. Nothing was compared.`, details: [] };
  }
  const drift = compareInventory(INSTALLED_MODELS, files.files, files.unreadable);
  const details = describeDrift(drift);
  return {
    status: details.length > 0 ? "WARN" : "PASS",
    summary:
      `${INSTALLED_MODELS.length} listed, ${files.files.length} on disk: ${drift.unlisted.length} not listed, ` +
      `${drift.stale.length} stale, ${drift.misplaced.length} misplaced, ${drift.caseOnly.length} differ in case, ` +
      `${drift.unreadable.length} unreadable`,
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
