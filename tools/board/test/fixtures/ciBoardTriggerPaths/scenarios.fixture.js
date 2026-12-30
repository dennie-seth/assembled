// T-0517: one behaviour per T_0517_SCENARIO, run in a real vitest process with the real teardown by
// test/ciBoardTriggerPaths.test.js, which looks at the exit code. Only run through ./vitest.config.js.
import { describe, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const sc = process.env.T_0517_SCENARIO;
const repoRoot = path.resolve(process.cwd(), "..", "..");
const log = () => process.env.BOARD_FS_READ_LOG;

describe("scenarios", () => {
  it.runIf(sc === "clean")("clean: reads only a covered file", () => {
    fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8");
  });

  it.runIf(sc === "uncovered")("uncovered: reads LICENSE", () => {
    fs.readFileSync(path.join(repoRoot, "LICENSE"), "utf8");
  });

  it.runIf(sc === "log-deleted")("log-deleted: the log is gone", () => {
    fs.rmSync(log());
  });

  it.runIf(sc === "log-garbage")("log-garbage: a line that is not JSON", () => {
    fs.appendFileSync(log(), "this is not json\n");
  });

  it.runIf(sc === "log-unwritable")("log-unwritable: the log cannot be written", () => {
    fs.rmSync(log());
    fs.mkdirSync(log());
    // The recorder cannot write this record; the call itself must still work.
    const text = fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8");
    if (!text) throw new Error("the read result changed");
  });

  it.runIf(sc === "unhandled")("unhandled: a failed promise read nobody handles", async () => {
    fs.promises.readFile(path.join(repoRoot, "docs", "no-such-file.md"));
    await new Promise((r) => setTimeout(r, 100));
  });

  it.runIf(sc === "handled")("handled: a failed promise read the caller handles", async () => {
    await fs.promises.readFile(path.join(repoRoot, "docs", "no-such-file.md")).catch(() => {});
    await fs.promises.readdir(path.join(repoRoot, "docs", "no-such-dir")).catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
  });
});
