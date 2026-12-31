// T-0517: runs one fixture file, with the read recorder installed, for
// test/ciBoardTriggerPaths.test.js. Not part of the normal suite (`*.fixture.js`, not `*.test.js`).
//   T_0517_FIXTURE      glob of the fixture file(s), relative to tools/board
//   T_0517_REAL_TEARDOWN=1  also install the real teardown (test/globalSetup/ciTriggerReads.js), so
//                       the test can look at the exit code of the process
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
    include: [process.env.T_0517_FIXTURE ?? "test/fixtures/ciBoardTriggerPaths/readsOutside.fixture.js"],
    setupFiles: ["test/setup/envIsolation.js", "test/setup/fsReadRecorder.js"],
    globalSetup: process.env.T_0517_REAL_TEARDOWN === "1" ? ["test/globalSetup/ciTriggerReads.js"] : []
  }
});
