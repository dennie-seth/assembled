import { describe, it, expect, vi, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { approvalVerdict } from "../../src/lib/approvalGate.js";
import { RESCOPE_MARKERS, isRescopeMarker } from "../../src/lib/roundCap.js";
import {
  DEFAULT_ADMISSION_CONFIG,
  HOLD_REASON,
  evaluateWindowAdmission,
  loadAdmissionConfigFromEnv
} from "../../src/runner/admissionDecision.js";
import { evaluateWindowAwareUsageGate } from "../../src/runner/autoLaunchPoller.js";
import { LAUNCH_TRIGGERS, launchCardRun } from "../../src/runner/cardLaunch.js";
import { listActiveReservations, releaseReservation, reservationLeasePath } from "../../src/runner/launchReservation.js";
import { hasLiveClaudeProcess, hasRecentlyGrowingRunLog } from "../../src/runner/liveRunGuard.js";
import { READING_STATUS } from "../../src/runner/usageTelemetry.js";
import { readHeadLines } from "../../src/runner/usageWindow.js";
import { extractVerdictFromEvents } from "../../src/runner/verdict.js";
import { crossCheckVerdict } from "../../src/runner/verdictCrossCheck.js";
import { rmTemp } from "../helpers/rmTemp.js";

/**
 * Launch and verdict rules that could be inverted without any other test noticing (found by changing
 * one comparison at a time): exact limits, unreadable data, and cleanup after a refused launch.
 */

const tempDirs = [];

async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "launch-rule-edges-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempDirs.splice(0).map((dir) => rmTemp(dir)));
});

describe("launchCardRun when the capacity check itself breaks", () => {
  async function launch({ enforce, ...overrides }) {
    const task = { id: "T-0001", title: "A card", status: "ready", agent: "infra", depends_on: [], body: "" };
    const orchestrator = {
      store: { get: vi.fn(async () => task), list: vi.fn(async () => [task]), update: vi.fn(async () => task) },
      runsDir: await tempDir(),
      hub: { broadcast: vi.fn() },
      isRunning: () => false,
      activeCardIds: new Set(),
      runCard: vi.fn(async () => undefined)
    };
    const releaseReservationFn = vi.fn(async () => null);
    const reconcileLaunchOutcomeFn = vi.fn(async () => undefined);
    const result = launchCardRun({
      orchestrator,
      id: "T-0001",
      trigger: LAUNCH_TRIGGERS.AUTO,
      logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
      ensureExecutionIdFn: async () => "execution-1",
      randomUUIDFn: () => "invocation-1",
      buildLaunchDecideFn: () => {
        throw new Error("setup failed");
      },
      enforcementEnabledFn: () => enforce,
      gpuLeaseEnabledFn: () => false,
      releaseReservationFn,
      reconcileLaunchOutcomeFn,
      ...overrides
    });
    return { result, orchestrator, releaseReservationFn, reconcileLaunchOutcomeFn };
  }

  it("refuses under enforcement and gives the reservation back", async () => {
    const { result, orchestrator, releaseReservationFn } = await launch({ enforce: true });
    await expect(result).rejects.toThrow(/setup failed/);
    expect(orchestrator.runCard).not.toHaveBeenCalled();
    expect(releaseReservationFn).toHaveBeenCalledWith(
      expect.objectContaining({ cardId: "T-0001", executionId: "execution-1", invocationId: "invocation-1" })
    );
  });

  it("records the outcome of a launch it let through", async () => {
    const { result, reconcileLaunchOutcomeFn } = await launch({ enforce: false });
    await result;
    await vi.waitFor(() =>
      expect(reconcileLaunchOutcomeFn).toHaveBeenCalledWith(expect.objectContaining({ invocationId: "invocation-1", status: "completed" }))
    );
  });

  it("records no outcome when the launch never got an invocation id", async () => {
    const { result, orchestrator, reconcileLaunchOutcomeFn } = await launch({
      enforce: false,
      randomUUIDFn: () => {
        throw new Error("no ids");
      }
    });
    await result;
    expect(orchestrator.runCard).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reconcileLaunchOutcomeFn).not.toHaveBeenCalled();
  });
});

describe("evaluateWindowAdmission at its edges", () => {
  const decide = (overrides) =>
    evaluateWindowAdmission({
      windowKind: "five_hour",
      reading: { classification: READING_STATUS.MEASURED, utilization: 0.5 },
      estimate: { value: 1, unit: "usd" },
      unitConversion: { usdPerUtilizationUnit: 2 },
      config: { dial: 1, externalBurnAllowance: 0, uncertaintyReserve: 0 },
      ...overrides
    });

  it("admits a card that needs exactly the capacity left, and not a little more", () => {
    expect(decide().admitted).toBe(true);
    expect(decide({ estimate: { value: 1.01, unit: "usd" } }).admitted).toBe(false);
  });

  it("holds when the conversion rate is zero", () => {
    expect(decide({ unitConversion: { usdPerUtilizationUnit: 0 } }).holdReason).toBe(HOLD_REASON.UNITS_NOT_COMPARABLE);
  });

  it.each([NaN, Infinity, "3", null])("holds when the reserved cost is %s", (reservedUnspentCostUsd) => {
    expect(decide({ reservedUnspentCostUsd }).holdReason).toBe(HOLD_REASON.RESERVED_COST_UNKNOWN);
  });

  it.each(["", undefined])("keeps the default limits when the settings are %j", (value) => {
    for (const key of ["DIAL", "EXTERNAL_BURN_ALLOWANCE_FIVE_HOUR", "UNCERTAINTY_RESERVE_FIVE_HOUR"]) {
      vi.stubEnv(`WIP_GATE_${key}`, value);
    }
    const config = loadAdmissionConfigFromEnv({ logger: { log: vi.fn() } });
    expect(config).toMatchObject(DEFAULT_ADMISSION_CONFIG);
  });
});

it("a usage reading without a number is unknown, whatever it is labelled", () => {
  const gate = evaluateWindowAwareUsageGate({
    telemetryReadings: {
      five_hour: { classification: READING_STATUS.MEASURED, utilization: "0.99" },
      seven_day: { classification: READING_STATUS.STALE, utilization: 0.99 }
    },
    usageMax: 0.8
  });
  expect(gate.blocked).toBe(false);
  expect(gate.windows.five_hour).toMatchObject({ utilization: null, blocked: null });
  expect(gate.windows.seven_day).toMatchObject({ utilization: null, blocked: null });
});

describe("live-run guard", () => {
  it.each(["/board-a/worktrees/T-0001", "/board-b"])("finds a run in %s when several board folders are given", async (cwd) => {
    const live = await hasLiveClaudeProcess({
      execFn: async () => ({ stdout: "1 claude -p prompt\n" }),
      readlinkFn: async () => cwd,
      boardDirs: ["/board-a", "/board-b"]
    });
    expect(live).toBe(true);
  });

  it.each([
    [Object.assign(new Error("exit 127"), { code: 127, stderr: "pgrep: command not found" }), /pgrep: command not found/],
    [Object.assign(new Error("spawn EACCES"), { code: "EACCES" }), /spawn EACCES/]
  ])("says why pgrep failed", async (err, message) => {
    await expect(hasLiveClaudeProcess({ execFn: () => Promise.reject(err) })).rejects.toThrow(message);
  });

  it("counts a log written exactly the recency window ago as live", async () => {
    const at = (mtimeMs) =>
      hasRecentlyGrowingRunLog({
        runsDir: "/runs",
        recentMs: 100,
        now: () => 1000,
        readdirFn: async () => ["T-0001.jsonl"],
        statFn: async () => ({ mtimeMs })
      });
    expect(await at(900)).toBe(true);
    expect(await at(899)).toBe(false);
  });
});

describe("launch reservations on disk", () => {
  const ids = { cardId: "T-0001", executionId: "e", invocationId: "i" };

  it("reports a reservation it cannot read instead of calling it absent", async () => {
    const readFileFn = async () => {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    };
    await expect(releaseReservation({ runsDir: "/runs", ...ids, readFileFn })).rejects.toThrow("permission denied");
  });

  it.each(["null", "3", '"text"', "[]"])("rejects a reservation file holding %s", async (content) => {
    const runsDir = await tempDir();
    const file = reservationLeasePath(runsDir, ids);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    await expect(listActiveReservations({ runsDir })).rejects.toThrow(/invalid|unrecognised|shape|corrupt/i);
  });
});

describe("reading run logs", () => {
  const verdictText = '```verdict\n{"verdict":"PASS","notes":"ok"}\n```';

  it("takes a verdict only from what the reviewer said, not from tool input", () => {
    const events = [
      { type: "assistant", message: { content: [{ type: "tool_use", text: verdictText }, { type: "text" }] } },
      { type: "system", result: verdictText },
      { type: "result", subtype: "error" }
    ];
    expect(extractVerdictFromEvents(events)).toBeNull();
  });

  it("ignores log events without a content list when checking what the reviewer ran", () => {
    const events = [
      { type: "assistant", message: { content: "text" } },
      { type: "assistant" },
      { type: "system", message: { content: [{ type: "tool_use", name: "Bash", id: "a", input: { command: "npm test" } }] } },
      { type: "user", message: { content: "text" } },
      { type: "user" },
      { type: "user", message: { content: [{ type: "text" }, { type: "tool_result" }] } }
    ];
    const run = () =>
      crossCheckVerdict({ verdict: { verdict: "PASS", notes: "" }, events, changedPaths: ["tools/board/src/index.js"], task: { id: "T-0001" } });
    expect(run).not.toThrow();
  });

  it("drops the last line of a log head only when it was cut short", async () => {
    const file = path.join(await tempDir(), "run.jsonl");
    await fs.writeFile(file, "one\ntwo");
    expect(await readHeadLines(file, 7, fs.open)).toEqual(["one", "two"]);
    expect(await readHeadLines(file, 6, fs.open)).toEqual(["one"]);
  });
});

it("an unapproved card reports no approval time, even if one is stored", () => {
  const verdict = approvalVerdict({ id: "T-0001", requires_approval: true, approved_by: null, approved_at: "2026-12-01" });
  expect(verdict).toMatchObject({ approved: false, approvedBy: null, approvedAt: null });
});

it("finds a rescope marker below blank lines, but not below other text", () => {
  expect(isRescopeMarker(`\n  \n${RESCOPE_MARKERS[0]}\nwhy`)).toBe(true);
  expect(isRescopeMarker(`why\n${RESCOPE_MARKERS[0]}`)).toBe(false);
});
