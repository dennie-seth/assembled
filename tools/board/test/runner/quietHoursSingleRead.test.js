import { describe, it, expect, vi, afterEach } from "vitest";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import { createAutoLaunchPoller } from "../../src/runner/autoLaunchPoller.js";
import { quietState } from "../../src/runner/quietHours.js";

// T-0485 round 2: boardServer.js builds the runner and the poller from one
// BOARD_QUIET_HOURS. A malformed value must warn exactly once and give both
// the same default 00:00-10:00 window.
const store = { list: async () => [], get: async () => null };

function buildLikeBoardServer() {
  const orchestrator = new RunOrchestrator({
    store,
    hub: { broadcast() {} },
    runner: {},
    repoRoot: "/repo",
    worktreesDir: "/repo/worktrees",
    runsDir: "/repo/tasks/.runs",
    tasksDir: "/repo/tasks",
    agentsDir: "/repo/agents",
    rulesDir: "/repo/rules"
  });
  const poller = createAutoLaunchPoller({ store, orchestrator, runsDir: "/repo/tasks/.runs" });
  return { orchestrator, poller };
}

describe("BOARD_QUIET_HOURS is read once for runner and poller", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("malformed value: exactly one warning, default window in both", () => {
    vi.stubEnv("BOARD_QUIET_HOURS", "banana");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { orchestrator, poller } = buildLikeBoardServer();
    expect(warn).toHaveBeenCalledTimes(1);
    const inWindow = Date.parse("2026-12-28T02:00:00Z");
    expect(quietState(inWindow, orchestrator.quietHours).quiet).toBe(true);
    expect(quietState(inWindow, poller.quietHours).quiet).toBe(true);
    expect(poller.quietHours).toBe(orchestrator.quietHours);
  });

  it("off and unset hold the same value in both", () => {
    vi.stubEnv("BOARD_QUIET_HOURS", "off");
    let b = buildLikeBoardServer();
    expect(b.poller.quietHours.enabled).toBe(false);
    expect(b.orchestrator.quietHours.enabled).toBe(false);
    vi.stubEnv("BOARD_QUIET_HOURS", "");
    b = buildLikeBoardServer();
    expect(b.poller.quietHours).toBe(b.orchestrator.quietHours);
  });
});
