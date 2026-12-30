// T-0517: Vite plugin that records module imports (import / import() / require through vite) of
// repository files outside tools/board into BOARD_FS_READ_LOG, in the same format as
// test/setup/fsReadRecorder.js. Imports are loaded by vite in the main process, not through the
// workers' fs, so the fs recorder cannot see them. The importer (a test or a helper) is the
// attribution. Does nothing unless BOARD_FS_READ_LOG names a log file.
import fs from "node:fs";
import path from "node:path";

export function recordModuleImports() {
  const root = process.cwd();
  const seen = new Set();
  return {
    name: "board-record-module-imports",
    enforce: "pre",
    async resolveId(source, importer, options) {
      const logPath = process.env.BOARD_FS_READ_LOG;
      if (!logPath || !importer || options?.skipRecord) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (!resolved || resolved.external) return resolved ?? null;
      const file = resolved.id.split("?")[0];
      if (!path.isAbsolute(file) || !fs.existsSync(file)) return resolved;
      const importerFile = importer.split("?")[0];
      if (!path.isAbsolute(importerFile)) return resolved;
      const testFile = path.relative(root, importerFile).split(path.sep).join("/");
      const key = `${testFile}\0${file}`;
      if (!seen.has(key)) {
        seen.add(key);
        try {
          fs.appendFileSync(
            logPath,
            JSON.stringify({ test: "(module import)", testFile, file, kind: "file" }) + "\n"
          );
        } catch (e) {
          // Must not change what the import returns, but a log that misses records could make the
          // check pass for the wrong reason: fail the run (this plugin runs in the main process).
          process.exitCode = 1;
          console.error(`T-0517: could not write to the read log ${logPath}: ${e.message}`);
        }
      }
      return resolved;
    }
  };
}
