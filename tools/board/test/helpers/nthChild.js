import { expect, vi } from "vitest";

/**
 * For orchestrator tests with a fake runner (`{ start, spawnedChildren }`, children made of
 * EventEmitters). `runner.start` has been called before the run listens to the child: the run
 * writes its state file in between. A real child's early exit is kept by the real runner
 * (`run.exitInfo`), but a fake child's events are lost if nobody listens yet, and the run would
 * then wait for them until the test's time is up (T-0564, T-0589). So a child counts as there
 * once the run listens for its exit, which it does after it listens to its output.
 */

/** How long one wait may take. vitest's default of 1000 ms is too short when all test files run at once (T-0426). */
export const WAIT_MS = 5000;

/** Time limit of one test, for `vi.setConfig` at the top of a file: longer than the waits of the longest test (12) together. */
export const TEST_LIMIT_MS = 90000;

/** The n-th child the run started, once the run listens to it. */
export async function nthChild(runner, n) {
  return vi.waitFor(
    () => {
      expect(runner.start).toHaveBeenCalledTimes(n);
      const child = runner.spawnedChildren[n - 1];
      expect(child.listenerCount("exit")).toBeGreaterThan(0);
      return child;
    },
    { timeout: WAIT_MS }
  );
}
