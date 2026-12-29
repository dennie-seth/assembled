// T-0517: records which repository files the suite reads, so test/ciBoardTriggerPaths.test.js
// can compare them with the `paths` of ci-board.yml. Runs in every vitest worker (vite.config.js
// `test.setupFiles`) but does nothing unless BOARD_FS_READ_LOG names a log file.
//
// Counted (only when the call succeeds): readFile, readFileSync, fs.promises.readFile,
// createReadStream, and listing a folder (readdir, readdirSync, opendirSync, fs.promises.readdir).
// Module imports of files outside tools/board go through vite and are recorded by the plugin
// test/support/recordModuleImports.js into the same log. Existence and stat checks, and child
// processes, are not seen. See docs/ci-notes.md.
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";

const logPath = process.env.BOARD_FS_READ_LOG;
const MARK = Symbol.for("assembled.fsReadRecorder");

if (logPath && !fs[MARK]) {
  fs[MARK] = true;
  const appendFileSync = fs.appendFileSync.bind(fs);
  const seen = new Set();

  const toPath = (p) => {
    if (typeof p === "string") return path.resolve(p);
    if (p instanceof URL) return p.protocol === "file:" ? fileURLToPath(p) : null;
    if (Buffer.isBuffer(p)) return path.resolve(p.toString());
    return null;
  };

  const record = (p, kind) => {
    try {
      const file = toPath(p);
      if (!file) return;
      const state = expect.getState();
      const testFile = state.testPath ? path.relative(process.cwd(), state.testPath) : "(unknown)";
      const test = state.currentTestName ?? "(outside a test)";
      const key = `${testFile}\0${test}\0${kind}\0${file}`;
      if (seen.has(key)) return;
      seen.add(key);
      appendFileSync(logPath, JSON.stringify({ test, testFile, file, kind }) + "\n");
    } catch {
      // Recording must never change what a test does.
    }
  };

  const wrapSync = (obj, name, kind) => {
    const orig = obj[name];
    obj[name] = function (p, ...rest) {
      const out = orig.call(this, p, ...rest);
      record(p, kind);
      return out;
    };
  };
  const wrapCb = (obj, name, kind) => {
    const orig = obj[name];
    obj[name] = function (p, ...rest) {
      const cb = rest[rest.length - 1];
      if (typeof cb === "function") {
        rest[rest.length - 1] = (err, ...r) => {
          if (!err) record(p, kind);
          return cb(err, ...r);
        };
      }
      return orig.call(this, p, ...rest);
    };
  };
  const wrapPromise = (obj, name, kind) => {
    const orig = obj[name];
    // Returns the original promise untouched: wrapping it in an async function would add
    // microtask ticks that timing-sensitive tests can see.
    obj[name] = function (p, ...rest) {
      const promise = orig.call(this, p, ...rest);
      promise.then(
        () => record(p, kind),
        () => {}
      );
      return promise;
    };
  };

  // One marker per test file that ran, so the whole-suite check can tell a full run from a
  // filtered one (test/globalSetup/ciTriggerReads.js).
  try {
    const testPath = expect.getState().testPath;
    if (testPath) {
      const testFile = path.relative(process.cwd(), testPath).split(path.sep).join("/");
      appendFileSync(logPath, JSON.stringify({ kind: "run", testFile }) + "\n");
    }
  } catch {
    // Recording must never change what a test does.
  }

  wrapSync(fs, "readFileSync", "file");
  wrapSync(fs, "readdirSync", "dir");
  wrapSync(fs, "opendirSync", "dir");
  wrapSync(fs, "createReadStream", "file");
  wrapCb(fs, "readFile", "file");
  wrapCb(fs, "readdir", "dir");
  wrapPromise(fs.promises, "readFile", "file");
  wrapPromise(fs.promises, "readdir", "dir");
  syncBuiltinESMExports();
}
