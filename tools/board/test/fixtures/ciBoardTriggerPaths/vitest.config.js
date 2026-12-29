// T-0517: runs only readsOutside.fixture.js, with the read recorder installed, for
// test/ciBoardTriggerPaths.test.js. Not part of the normal suite (`*.fixture.js`, not `*.test.js`).
import { defineConfig } from "vite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { recordModuleImports } from "../../support/recordModuleImports.js";

const boardDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export default defineConfig({
  root: boardDir,
  plugins: [recordModuleImports()],
  test: {
    environment: "node",
    include: ["test/fixtures/ciBoardTriggerPaths/*.fixture.js"],
    setupFiles: ["test/setup/envIsolation.js", "test/setup/fsReadRecorder.js"]
  }
});
