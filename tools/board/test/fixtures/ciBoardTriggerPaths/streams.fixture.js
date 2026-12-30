// T-0517: createReadStream counts only once the file is open. Only run through ./vitest.config.js.
import { it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { once } from "node:events";

const repoRoot = path.resolve(process.cwd(), "..", "..");

it("streams an existing file and a missing one", async () => {
  const ok = fs.createReadStream(path.join(repoRoot, "CREDITS.md"));
  await once(ok, "open");
  ok.destroy();
  const missing = fs.createReadStream(path.join(repoRoot, "NO_SUCH_STREAM_FILE.md"));
  await once(missing, "error");
});
