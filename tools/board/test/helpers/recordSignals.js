import { onTestFinished, vi } from "vitest";
import { stopRunScope } from "../../src/runner/runScope.js";

/**
 * Records every signal the code under test would send, by either way production has: `process.kill`
 * and `systemctl --user kill`. Nothing is really signalled. Pass `stopRunScopeFn` to the reaper.
 */
export function recordSignals() {
  const sent = [];
  const realKill = process.kill.bind(process);
  const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal = "SIGTERM") => {
    if (signal === 0) return realKill(pid, 0); // only asks whether the process is there
    sent.push({ pid, signal });
    return true;
  });
  onTestFinished(() => spy.mockRestore());
  const execFileFn = async (command, args) => {
    sent.push({ command, args });
    return { stdout: "" };
  };
  return { sent, stopRunScopeFn: (record, options) => stopRunScope(record, { ...options, execFileFn }) };
}
