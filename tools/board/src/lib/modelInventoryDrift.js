import { promises as fs } from "node:fs";
import path from "node:path";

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

const key = (file) => path.posix.basename(file).toLowerCase();

/**
 * Every model file under `modelsDir`, as sorted `folder/name` paths. Throws when the folder cannot be
 * read or holds no models: an unmounted drive must not look like every model was deleted.
 */
export async function scanModels(modelsDir) {
  let entries;
  try {
    entries = await fs.readdir(modelsDir, { recursive: true });
  } catch (err) {
    throw new Error(`could not read the ComfyUI models folder ${modelsDir}: ${err.message}`);
  }
  const files = [];
  for (const entry of entries.filter((name) => MODEL_FILE_RE.test(name))) {
    // stat follows links, so a dangling link does not count as an installed model.
    const stat = await fs.stat(path.join(modelsDir, entry)).catch(() => null);
    if (stat?.isFile()) files.push(entry.split(path.sep).join("/"));
  }
  if (files.length === 0) throw new Error(`found no model files under ${modelsDir}`);
  return files.sort();
}

/**
 * - `unlisted`  -- loadable but not in the list: a card naming it is refused for no good reason.
 * - `stale`     -- in the list but not on disk: a card naming it passes, then fails when it generates.
 * - `misplaced` -- on disk only in a folder no loader reads, whether it is listed or not.
 */
export function compareInventory(listed, files) {
  const listedKeys = new Set(listed.map(key));
  const loadable = files.filter((file) => READ_BY_A_LOADER.has(file.split("/")[0]));
  const loadableKeys = new Set(loadable.map(key));
  const allKeys = new Set(files.map(key));
  return {
    unlisted: loadable.filter((file) => !listedKeys.has(key(file))),
    stale: listed.filter((name) => !allKeys.has(key(name))),
    misplaced: files.filter((file) => !loadableKeys.has(key(file)))
  };
}
