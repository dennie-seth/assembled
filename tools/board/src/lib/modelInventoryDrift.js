import { promises as fs } from "node:fs";
import path from "node:path";
import { modelNamesPreflightFinds } from "../runner/capabilityPreflight.js";
import { INSTALLED_MODELS } from "../runner/capabilityInventory.js";

/**
 * Compares capabilityInventory.js's INSTALLED_MODELS with the ComfyUI model folders (T-0413).
 *
 * The list stays hand-maintained, and the preflight stays offline. This only makes drift visible:
 * nothing here edits the list, and no card is ever refused because of it.
 */

/** The model folders each loader reads. A file anywhere else cannot be loaded by any of them. */
const LOADER_FOLDERS = Object.freeze({
  CheckpointLoaderSimple: ["checkpoints"],
  UNETLoader: ["diffusion_models", "unet"],
  LoraLoader: ["loras"],
  ControlNetLoader: ["controlnet"],
  IPAdapterModelLoader: ["ipadapter"],
  CLIPVisionLoader: ["clip_vision"],
  CLIPLoader: ["text_encoders", "clip"],
  VAELoader: ["vae"]
});
const READ_BY_A_LOADER = new Set(Object.values(LOADER_FOLDERS).flat());
const MODEL_FILE_RE = /\.(?:safetensors|sft|ckpt|pth?|bin|gguf|onnx)$/i;

// The preflight compares names exactly, so everything here does too. Case is only used to spot
// a name that differs from a listed one in case alone.
const base = (file) => path.posix.basename(file);
const lower = (file) => base(file).toLowerCase();

/**
 * Every model file under `modelsDir`: `files` as sorted `folder/name` paths, and `unreadable`, the
 * files whose `stat` failed for any reason other than ENOENT. Throws when the folder cannot be read
 * or holds no models: an unmounted drive must not look like every model was deleted.
 * `stat` can be injected for tests.
 */
export async function scanModels(modelsDir, { stat = fs.stat } = {}) {
  let entries;
  try {
    entries = await fs.readdir(modelsDir, { recursive: true });
  } catch (err) {
    throw new Error(`could not read the ComfyUI models folder ${modelsDir}: ${err.message}`);
  }
  const files = [];
  const unreadable = [];
  for (const entry of entries.filter((name) => MODEL_FILE_RE.test(name))) {
    const file = entry.split(path.sep).join("/");
    try {
      // stat follows links, so a dangling link (ENOENT) does not count as an installed model.
      if ((await stat(path.join(modelsDir, entry))).isFile()) files.push(file);
    } catch (err) {
      if (err?.code !== "ENOENT") unreadable.push({ file, code: err?.code ?? "UNKNOWN" });
    }
  }
  if (files.length === 0 && unreadable.length === 0) throw new Error(`found no model files under ${modelsDir}`);
  return { files: files.sort(), unreadable: unreadable.sort((a, b) => a.file.localeCompare(b.file)) };
}

/**
 * - `unlisted`   -- loadable but not in the list: a card naming it is refused for no good reason.
 * - `stale`      -- in the list but not on disk: a card naming it passes, then fails when it generates.
 * - `misplaced`  -- on disk only in a folder no loader reads, whether it is listed or not.
 * - `caseOnly`   -- installed under a spelling that differs from a listed name in case alone, with no
 *                   exact copy installed. Counted as neither unlisted nor stale.
 * - `unreadable` -- files that could not be inspected; their models are never called stale.
 */
export function compareInventory(listed, files, unreadable = []) {
  const listedExact = new Set(listed);
  const listedByLower = new Map(listed.map((name) => [name.toLowerCase(), name]));
  const loadable = files.filter((file) => READ_BY_A_LOADER.has(file.split("/")[0]));
  const loadableNames = new Set(loadable.map(base));
  const allNames = new Set(files.map(base));
  const unreadableLower = new Set(unreadable.map((u) => lower(u.file)));

  const caseOnly = [];
  const unlisted = [];
  for (const file of loadable) {
    if (listedExact.has(base(file))) continue;
    const near = listedByLower.get(lower(file));
    if (!near) unlisted.push(file);
    else if (!allNames.has(near)) caseOnly.push({ listed: near, installed: file });
  }
  const stale = listed.filter(
    (name) => !allNames.has(name) && !unreadableLower.has(name.toLowerCase()) && !files.some((f) => lower(f) === name.toLowerCase())
  );
  return {
    unlisted,
    stale,
    misplaced: files.filter((file) => !loadableNames.has(base(file))),
    caseOnly,
    unreadable
  };
}

/** Human-readable lines for a comparison; claims about the preflight only for types it checks. */
export function describeDrift({ unlisted, stale, misplaced, caseOnly, unreadable }, installedModels = INSTALLED_MODELS) {
  const isListed = (name) => installedModels.includes(name);
  // What the preflight's own search reads out of a file name, and what it does with each name.
  const refusal = (file) => {
    const found = modelNamesPreflightFinds(base(file));
    if (found.length === 0) return "the preflight does not check this file type";
    if (found.length === 1 && found[0] === base(file)) return "cards naming it are refused";
    return `the preflight reads ${found
      .map((name) => `${name} (${isListed(name) ? "listed" : "not listed, so cards naming it are refused"})`)
      .join(" and ")}`;
  };
  return [
    ...unlisted.map((file) => `on disk but not listed, ${refusal(file)}: ${file}`),
    ...caseOnly.map(({ listed, installed }) => {
      const found = modelNamesPreflightFinds(base(installed));
      const verdict =
        found.length === 0
          ? "the preflight does not check this file type"
          : found.length === 1 && found[0] === base(installed)
            ? `the preflight refuses ${base(installed)} (names are compared exactly)`
            : refusal(installed);
      return `listed as ${listed} but installed as ${installed}; ${verdict}`;
    }),
    ...stale.map((name) => `listed but not on disk, so cards naming it fail later: ${name}`),
    ...misplaced.map((file) => `on disk where no known loader looks: ${file}`),
    ...unreadable.map(({ file, code }) => `${file} could not be read (${code}), so it is not called stale`)
  ];
}
