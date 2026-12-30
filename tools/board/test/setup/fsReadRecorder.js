// T-0517: records which repository files the suite reads, so the teardown of
// test/globalSetup/ciTriggerReads.js can compare them with the `paths` of ci-board.yml. Runs in
// every vitest worker (vite.config.js `test.setupFiles`) but does nothing unless BOARD_FS_READ_LOG
// names a log file.
//
// Counted (only when the call succeeds): readFile, readFileSync, fs.promises.readFile,
// createReadStream (once the stream is open), and listing a folder (readdir, readdirSync,
// opendirSync, fs.promises.readdir).
// Module imports of files outside tools/board go through vite and are recorded by the plugin
// test/support/recordModuleImports.js into the same log. Existence and stat checks, and child
// processes, are not seen. See docs/ci-notes.md.
//
// Recording never changes what a call returns or throws. A record that cannot be written is
// remembered and fails the run in an `afterAll` below, so a log with holes cannot pass the check.
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { fileURLToPath } from "node:url";
import { afterAll, expect } from "vitest";

const logPath = process.env.BOARD_FS_READ_LOG;
const MARK = Symbol.for("assembled.fsReadRecorder");

/** Wraps the fs functions once per `fs` module instance; returns the state shared by all files. */
function install() {
  const state = { failure: null };
  const appendFileSync = fs.appendFileSync.bind(fs);
  const seen = new Set();

  const append = (entry) => {
    try {
      appendFileSync(logPath, JSON.stringify(entry) + "\n");
    } catch (e) {
      state.failure ??= e;
    }
  };

  const toPath = (p) => {
    if (typeof p === "string") return path.resolve(p);
    if (p instanceof URL) return p.protocol === "file:" ? fileURLToPath(p) : null;
    if (Buffer.isBuffer(p)) return path.resolve(p.toString());
    return null;
  };

  const record = (p, kind) => {
    let entry;
    try {
      const file = toPath(p);
      if (!file) return;
      const s = expect.getState();
      const testFile = s.testPath ? path.relative(process.cwd(), s.testPath) : "(unknown)";
      const test = s.currentTestName ?? "(outside a test)";
      const key = `${testFile}\0${test}\0${kind}\0${file}`;
      if (seen.has(key)) return;
      seen.add(key);
      entry = { test, testFile, file, kind };
    } catch {
      return; // Recording must never change what a test does.
    }
    append(entry);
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
    // The caller gets the derived promise, never the original with a handler of ours attached: a
    // rejection that nobody handles stays unhandled (and fails the run), one the caller handles is
    // handled. The price is one extra microtask step; the whole suite runs green with it.
    obj[name] = function (p, ...rest) {
      return orig.call(this, p, ...rest).then((value) => {
        record(p, kind);
        return value;
      });
    };
  };
  // A stream counts once the file is open: not when the object exists, and not for a missing file.
  const origStream = fs.createReadStream;
  fs.createReadStream = function (p, ...rest) {
    const stream = origStream.call(this, p, ...rest);
    stream.once("open", () => record(p, "file"));
    return stream;
  };

  wrapSync(fs, "readFileSync", "file");
  wrapSync(fs, "readdirSync", "dir");
  wrapSync(fs, "opendirSync", "dir");
  wrapCb(fs, "readFile", "file");
  wrapCb(fs, "readdir", "dir");
  wrapPromise(fs.promises, "readFile", "file");
  wrapPromise(fs.promises, "readdir", "dir");
  syncBuiltinESMExports();

  state.append = append;
  return state;
}

if (logPath) {
  const state = (fs[MARK] ??= install());

  // One marker per test file that ran -- for every file, even when files share one `fs` -- so the
  // whole-suite check can tell a full run from a filtered one.
  try {
    const testPath = expect.getState().testPath;
    if (testPath) {
      const testFile = path.relative(process.cwd(), testPath).split(path.sep).join("/");
      state.append({ kind: "run", testFile });
    }
  } catch {
    // Recording must never change what a test does.
  }

  afterAll(() => {
    if (state.failure) {
      throw new Error(
        `T-0517: the fs read recorder could not write to the read log ${logPath}: ` +
          `${state.failure.message}. The check would be incomplete.`
      );
    }
  });
}
