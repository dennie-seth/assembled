#!/usr/bin/env node
/**
 * Scoped web search/fetch wrapper for open-source visual references (T-0276) -- the capability
 * granted to designated agents (see `.claude/agents/assets.md`) in place of a raw network or
 * browsing grant. Mirrors `tools/board/scripts/agentCurl.js`'s shape: agents get a wrapper with a
 * fixed, narrow surface, not a raw capability, because the Claude Code `--allowedTools` grammar
 * (a command-prefix match) cannot express "any request, but only to these hosts".
 *
 * Only two things are possible -- nothing else is exposed by this CLI:
 *
 *   node tools/board/scripts/referenceFetch.js search <sourceId> <query> [limit]
 *   node tools/board/scripts/referenceFetch.js fetch  <sourceId> <assetId> [quarantineDir] [--purpose <p>]
 *
 * `--purpose` is `blender-direct` or `blender-training` (DL-33); omitted means the 2D rules.
 * Unknown or empty is an error (exit 2), never the default rules.
 *
 * `sourceId` must be one of the sources hard-coded in `src/lib/referenceSourcePolicy.js`.
 * `fetch` never takes a raw URL -- only a source-native asset id (a Wikimedia Commons file
 * title, an Openverse UUID) resolved from a prior `search` call's structured output. This is
 * deliberate: it is what makes "never follow outbound links" true at the CLI surface, not just
 * inside the library -- there is no argv shape that means "fetch this arbitrary URL a page told
 * you about". See `docs/reference-sourcing-security.md` for the full threat model, and
 * `src/lib/referenceSourcePolicy.js` / `src/lib/referenceLicense.js` for the enforcement this
 * wrapper delegates to.
 *
 * Both commands print a single JSON object to stdout -- structured data only, never prose for
 * the caller to "follow". Exit codes: 0 success, 2 rejected (policy/licence/quarantine), 64 bad
 * usage, 1 unexpected error. A rate limit never rejects the call -- it paces internal requests
 * (see referenceRateLimit.js) so a single `fetch` invocation's several network calls don't trip
 * over each other.
 */
import { searchReferences, fetchReference } from "../src/lib/referenceSourcing.js";
import { createRateLimiter, DEFAULT_MIN_INTERVAL_MS } from "../src/lib/referenceRateLimit.js";
import { listSourceIds } from "../src/lib/referenceSourcePolicy.js";
import { ReferenceRejectedError } from "../src/lib/referenceQuarantine.js";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_QUARANTINE_DIR = "assets/src/reference/quarantine";

const USAGE = [
  "usage: node tools/board/scripts/referenceFetch.js search <sourceId> <query> [limit]",
  "       node tools/board/scripts/referenceFetch.js fetch  <sourceId> <assetId> [quarantineDir] [--purpose blender-direct|blender-training]",
  `sources: ${listSourceIds().join(", ")}`
].join("\n");

/** Pulls `--purpose <value>` out of argv. Returns {args, purpose, usageError}. */
function extractPurpose(argv) {
  const args = [];
  let purpose;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--purpose") {
      if (i + 1 >= argv.length) return { args, usageError: "--purpose needs a value" };
      i += 1;
      purpose = argv[i];
    } else {
      args.push(argv[i]);
    }
  }
  return { args, purpose };
}

/** Runs the CLI and returns the exit code. Dependencies are injectable so tests can run offline. */
export async function runCli(argv, { transport, log = (s) => console.log(s), err = (s) => console.error(s) } = {}) {
  const fail = (code, message) => {
    err(message);
    return code;
  };
  const { args, purpose, usageError } = extractPurpose(argv);
  if (usageError) return fail(64, `referenceFetch: ${usageError}\n${USAGE}`);
  const [command, ...rest] = args;
  const rateLimiter = createRateLimiter({
    minIntervalMs: Number(process.env.REFERENCE_MIN_INTERVAL_MS) || DEFAULT_MIN_INTERVAL_MS
  });
  const extra = transport ? { transport } : {};

  try {
    if (command === "search") {
      const [sourceId, query, limit] = rest;
      if (!sourceId || !query) return fail(64, `referenceFetch: missing arguments\n${USAGE}`);
      const result = await searchReferences({ sourceId, query, limit: limit ? Number(limit) : undefined, rateLimiter, ...extra });
      log(JSON.stringify(result));
      return 0;
    }

    if (command === "fetch") {
      const [sourceId, assetId, quarantineDir] = rest;
      if (!sourceId || !assetId) return fail(64, `referenceFetch: missing arguments\n${USAGE}`);
      const result = await fetchReference({
        sourceId,
        assetId,
        quarantineDir: quarantineDir || DEFAULT_QUARANTINE_DIR,
        rateLimiter,
        purpose,
        ...extra
      });
      log(JSON.stringify(result));
      return 0;
    }

    return fail(64, `referenceFetch: unknown command "${command ?? ""}"\n${USAGE}`);
  } catch (e) {
    if (e instanceof ReferenceRejectedError) return fail(2, `referenceFetch: rejected -- ${e.message}`);
    return fail(1, `referenceFetch: unexpected error -- ${e.message}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  process.exitCode = await runCli(process.argv.slice(2));
}
