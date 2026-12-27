import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAutoLaunchPoller } from "../../src/runner/autoLaunchPoller.js";
import { launchCardRun, LAUNCH_TRIGGERS } from "../../src/runner/cardLaunch.js";
import { buildLaunchDecide as realBuildLaunchDecide } from "../../src/runner/launchAdvisory.js";
import { evaluateAdmission as realEvaluateAdmission } from "../../src/runner/admissionDecision.js";
import { listActiveReservations } from "../../src/runner/launchReservation.js";
import { rmTemp } from "../helpers/rmTemp.js";

/**
 * T-0379 acceptance: "Tests, through the real poller tick and the real launchCardRun (not
 * hand-composed primitives)". Everything below wires the REAL `createAutoLaunchPoller` to the REAL
 * `launchCardRun` to the REAL `buildLaunchDecide`/`evaluateAdmission` -- the only things stubbed
 * are the telemetry reading (so a test can pick a utilization deterministically) and the unit
 * conversion (so "fits"/"doesn't fit" is provable without this card shipping a real derived rate --
 * see docs/wip-gate-admission.md's "Units" note: no conversion ships, so admission tests need one
 * injected to exercise the fit/no-fit branches at all).
 */

// T-0402: `evaluateAdmission`'s `unitConversion` is keyed per window -- a flat rate is no longer
// a valid shape, even for a test deliberately injecting a stand-in rate (see this file's own
// header comment on why a stand-in is injected at all).
const UNIT_CONVERSION_RATE = { usdPerUtilizationUnit: 10, sampleCount: 20, fitDate: "2026-09-01", version: "v1" };
const UNIT_CONVERSION = { five_hour: UNIT_CONVERSION_RATE, seven_day: UNIT_CONVERSION_RATE };

function makeTask(overrides = {}) {
  return {
    id: "T-0001",
    title: "A card",
    status: "ready",
    priority: "P1",
    phase: "P1",
    agent: "infra",
    depends_on: [],
    created: "2026-08-29",
    body: "",
    ...overrides
  };
}

function makeStore(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return {
    byId,
    get: vi.fn(async (id) => byId.get(id) ?? null),
    list: vi.fn(async () => [...byId.values()]),
    update: vi.fn(async (id, patch) => {
      const merged = { ...byId.get(id), ...patch };
      byId.set(id, merged);
      return merged;
    })
  };
}

function makeOrchestrator(tasks, { runsDir, runCard } = {}) {
  const store = makeStore(tasks);
  return {
    store,
    runsDir,
    hub: { broadcast: vi.fn() },
    isRunning: vi.fn(() => false),
    hasActiveRuns: vi.fn(() => false),
    activeCardIds: new Set(),
    runCard: runCard ?? vi.fn(async () => undefined)
  };
}

/** A `readUsageTelemetry`-shaped stub, controllable per test. */
function telemetry({
  fiveHourUtilization = 0.1,
  sevenDayUtilization = 0.1,
  fiveHourClassification = "measured",
  sevenDayClassification = "measured"
} = {}) {
  return async () => ({
    five_hour: {
      windowKind: "five_hour",
      classification: fiveHourClassification,
      utilization: fiveHourClassification === "measured" ? fiveHourUtilization : null,
      resetElapsed: false
    },
    seven_day: {
      windowKind: "seven_day",
      classification: sevenDayClassification,
      utilization: sevenDayClassification === "measured" ? sevenDayUtilization : null,
      resetElapsed: false
    }
  });
}

/** The real launchCardRun, through the real buildLaunchDecide, with enforcement on and a fixed unit conversion injected so fit/no-fit is provable without this card shipping a real derived rate. */
function makeLaunchFn({ readUsageTelemetryFn }) {
  return ({ orchestrator, id, trigger, logger }) =>
    launchCardRun({
      orchestrator,
      id,
      trigger,
      logger,
      enforcementEnabledFn: () => true,
      buildLaunchDecideFn: (args) =>
        realBuildLaunchDecide({
          ...args,
          readUsageTelemetryFn,
          evaluateAdmissionFn: (evalArgs) => realEvaluateAdmission({ ...evalArgs, unitConversion: UNIT_CONVERSION })
        })
    });
}

function makeLogger() {
  return { log: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

/** A test's fire-and-forget reconciliation (runCardPromise.then(...) inside launchCardRun) can still be mid-write when the test itself returns -- retry across that real-fs race rather than letting a stray ENOTEMPTY fail an unrelated test. */
async function rmRetrying(dir) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await rmTemp(dir);
      return;
    } catch (err) {
      if (err.code !== "ENOTEMPTY" || attempt === 9) throw err;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

let runsDir;

beforeEach(async () => {
  runsDir = await fs.mkdtemp(path.join(os.tmpdir(), "wip-gate-integration-test-"));
});

afterEach(async () => {
  await rmRetrying(runsDir);
});

describe("T-0379 integration: the real poller tick, through the real launchCardRun", () => {
  it("auto-admits a card that fits the 5-hour window", async () => {
    const orchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "infra" })], { runsDir });
    const logger = makeLogger();
    const poller = createAutoLaunchPoller({
      store: orchestrator.store,
      orchestrator,
      runsDir,
      enabled: true,
      intervalMs: 1000,
      usageMax: 0.8,
      readUsage: async () => ({ utilization: 0, status: "allowed", reason: "status=allowed" }),
      readUsageTelemetryFn: telemetry({ fiveHourUtilization: 0.1, sevenDayUtilization: 0.1 }),
      launchFn: makeLaunchFn({ readUsageTelemetryFn: telemetry({ fiveHourUtilization: 0.1, sevenDayUtilization: 0.1 }) }),
      logger
    });

    const launched = await poller.tick();
    expect(launched).not.toBeNull();
    expect(orchestrator.runCard).toHaveBeenCalledWith("T-0001");
  });

  it("holds a card that does not fit the 5-hour window -- never launched", async () => {
    const orchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "assets" })], { runsDir });
    const logger = makeLogger();
    const poller = createAutoLaunchPoller({
      store: orchestrator.store,
      orchestrator,
      runsDir,
      enabled: true,
      intervalMs: 1000,
      usageMax: 0.8,
      readUsage: async () => ({ utilization: 0, status: "allowed", reason: "status=allowed" }),
      readUsageTelemetryFn: telemetry({ fiveHourUtilization: 0.1, sevenDayUtilization: 0.1 }),
      launchFn: makeLaunchFn({ readUsageTelemetryFn: telemetry({ fiveHourUtilization: 0.1, sevenDayUtilization: 0.1 }) }),
      logger
    });

    expect(await poller.tick()).toBeNull();
    expect(orchestrator.runCard).not.toHaveBeenCalled();
    expect(await listActiveReservations({ runsDir })).toHaveLength(0);
  });

  it("a smaller fitting card behind a non-fitting one is still admitted the same tick", async () => {
    const orchestrator = makeOrchestrator(
      [makeTask({ id: "T-0001", priority: "P0", agent: "assets" }), makeTask({ id: "T-0002", priority: "P1", agent: "infra" })],
      { runsDir }
    );
    const logger = makeLogger();
    const readUsageTelemetryFn = telemetry({ fiveHourUtilization: 0.1, sevenDayUtilization: 0.1 });
    const poller = createAutoLaunchPoller({
      store: orchestrator.store,
      orchestrator,
      runsDir,
      enabled: true,
      intervalMs: 1000,
      usageMax: 0.8,
      readUsage: async () => ({ utilization: 0, status: "allowed", reason: "status=allowed" }),
      readUsageTelemetryFn,
      launchFn: makeLaunchFn({ readUsageTelemetryFn }),
      logger
    });

    const launched = await poller.tick();
    expect(launched?.id).toBe("T-0002");
    expect(orchestrator.runCard).toHaveBeenCalledWith("T-0002");
    expect(orchestrator.runCard).not.toHaveBeenCalledWith("T-0001");
    expect(logger.log.mock.calls.map((c) => c[0]).join("\n")).toMatch(/T-0001 does not fit/);
  });

  it("an unknown (unregistered-type) estimate auto-holds -- never treated as free capacity", async () => {
    const orchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "server" })], { runsDir });
    const logger = makeLogger();
    const readUsageTelemetryFn = telemetry({ fiveHourUtilization: 0.1, sevenDayUtilization: 0.1 });
    const poller = createAutoLaunchPoller({
      store: orchestrator.store,
      orchestrator,
      runsDir,
      enabled: true,
      intervalMs: 1000,
      usageMax: 0.8,
      readUsage: async () => ({ utilization: 0, status: "allowed", reason: "status=allowed" }),
      readUsageTelemetryFn,
      launchFn: makeLaunchFn({ readUsageTelemetryFn }),
      logger
    });

    expect(await poller.tick()).toBeNull();
    expect(orchestrator.runCard).not.toHaveBeenCalled();
  });

  it("an unmeasured 5-hour window auto-holds even with a known estimate", async () => {
    const orchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "infra" })], { runsDir });
    const logger = makeLogger();
    const readUsageTelemetryFn = telemetry({ fiveHourClassification: "unavailable", sevenDayUtilization: 0.1 });
    const poller = createAutoLaunchPoller({
      store: orchestrator.store,
      orchestrator,
      runsDir,
      enabled: true,
      intervalMs: 1000,
      usageMax: 0.8,
      readUsage: async () => ({ utilization: 0, status: "allowed", reason: "status=allowed" }),
      readUsageTelemetryFn,
      launchFn: makeLaunchFn({ readUsageTelemetryFn }),
      logger
    });

    expect(await poller.tick()).toBeNull();
    expect(orchestrator.runCard).not.toHaveBeenCalled();
  });

  it("a weekly shortage holds even with a healthy 5-hour reading", async () => {
    const orchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "infra" })], { runsDir });
    const logger = makeLogger();
    const readUsageTelemetryFn = telemetry({ fiveHourUtilization: 0.05, sevenDayUtilization: 0.98 });
    const poller = createAutoLaunchPoller({
      store: orchestrator.store,
      orchestrator,
      runsDir,
      enabled: true,
      intervalMs: 1000,
      usageMax: 0.8,
      readUsage: async () => ({ utilization: 0, status: "allowed", reason: "status=allowed" }),
      readUsageTelemetryFn,
      launchFn: makeLaunchFn({ readUsageTelemetryFn }),
      logger
    });

    expect(await poller.tick()).toBeNull();
    expect(orchestrator.runCard).not.toHaveBeenCalled();
  });

  it("flag off: the poller launches a normally-non-fitting card unaffected -- enforcement never engages", async () => {
    const orchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "assets" })], { runsDir });
    const logger = makeLogger();
    const readUsageTelemetryFn = telemetry({ fiveHourUtilization: 0.1, sevenDayUtilization: 0.1 });
    // Same as the "holds" test above, except enforcementEnabledFn is left at its default (off).
    const launchFn = ({ orchestrator: o, id, trigger, logger: l }) =>
      launchCardRun({
        orchestrator: o,
        id,
        trigger,
        logger: l,
        buildLaunchDecideFn: (args) =>
          realBuildLaunchDecide({
            ...args,
            readUsageTelemetryFn,
            evaluateAdmissionFn: (evalArgs) => realEvaluateAdmission({ ...evalArgs, unitConversion: UNIT_CONVERSION })
          })
      });
    const poller = createAutoLaunchPoller({
      store: orchestrator.store,
      orchestrator,
      runsDir,
      enabled: true,
      intervalMs: 1000,
      usageMax: 0.8,
      readUsage: async () => ({ utilization: 0, status: "allowed", reason: "status=allowed" }),
      readUsageTelemetryFn,
      launchFn,
      logger
    });

    const launched = await poller.tick();
    expect(launched).not.toBeNull();
    expect(orchestrator.runCard).toHaveBeenCalledWith("T-0001");
  });
});

describe("T-0379 integration: a manual launch (not through the poller), through the real launchCardRun", () => {
  it("proceeds for a non-fitting card and is marked manual_override in the advisory log", async () => {
    const orchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "assets" })], { runsDir });
    const readUsageTelemetryFn = telemetry({ fiveHourUtilization: 0.1, sevenDayUtilization: 0.1 });
    const launchFn = makeLaunchFn({ readUsageTelemetryFn });

    await launchFn({ orchestrator, id: "T-0001", trigger: LAUNCH_TRIGGERS.MANUAL, logger: makeLogger() });

    expect(orchestrator.runCard).toHaveBeenCalledWith("T-0001", { trigger: "manual" });
    expect(await listActiveReservations({ runsDir })).toHaveLength(1);

    const advisoryFile = (await fs.readdir(runsDir)).find((f) => f.endsWith(".advisory.json"));
    const record = JSON.parse(await fs.readFile(path.join(runsDir, advisoryFile), "utf8"));
    expect(record.manualOverride).toBeDefined();
  });

  it("proceeds for an unknown estimate and for an unmeasured 5-hour window alike", async () => {
    const unknownEstimateOrchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "server" })], { runsDir });
    const readUsageTelemetryFn = telemetry({ fiveHourUtilization: 0.1, sevenDayUtilization: 0.1 });
    await makeLaunchFn({ readUsageTelemetryFn })({
      orchestrator: unknownEstimateOrchestrator,
      id: "T-0001",
      trigger: LAUNCH_TRIGGERS.MANUAL,
      logger: makeLogger()
    });
    expect(unknownEstimateOrchestrator.runCard).toHaveBeenCalledWith("T-0001", { trigger: "manual" });

    const unmeasuredRunsDir = await fs.mkdtemp(path.join(os.tmpdir(), "wip-gate-integration-test-2-"));
    try {
      const unmeasuredOrchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "infra" })], { runsDir: unmeasuredRunsDir });
      const unmeasuredTelemetryFn = telemetry({ fiveHourClassification: "unavailable", sevenDayUtilization: 0.1 });
      await launchCardRun({
        orchestrator: unmeasuredOrchestrator,
        id: "T-0001",
        trigger: LAUNCH_TRIGGERS.MANUAL,
        logger: makeLogger(),
        enforcementEnabledFn: () => true,
        buildLaunchDecideFn: (args) =>
          realBuildLaunchDecide({
            ...args,
            readUsageTelemetryFn: unmeasuredTelemetryFn,
            evaluateAdmissionFn: (evalArgs) => realEvaluateAdmission({ ...evalArgs, unitConversion: UNIT_CONVERSION })
          })
      });
      expect(unmeasuredOrchestrator.runCard).toHaveBeenCalledWith("T-0001", { trigger: "manual" });
    } finally {
      await rmRetrying(unmeasuredRunsDir);
    }
  });
});

describe("T-0402 integration: the REAL default committed conversion, through the REAL launchCardRun -- no evaluateAdmissionFn/unitConversion override at all", () => {
  it("a representative auto launch's five_hour window gets a genuine admit/hold against the derived budget, never units_not_comparable -- seven_day legitimately still holds the launch overall (no usable evidence yet)", async () => {
    const orchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "infra" })], { runsDir });
    const readUsageTelemetryFn = telemetry({ fiveHourUtilization: 0.1, sevenDayUtilization: 0.1 });
    let captured = null;
    const launchPromise = launchCardRun({
      orchestrator,
      id: "T-0001",
      trigger: LAUNCH_TRIGGERS.AUTO,
      logger: makeLogger(),
      enforcementEnabledFn: () => true,
      // Deliberately the REAL buildLaunchDecide, stubbing ONLY the telemetry read (so the window
      // readings are deterministic) -- admission, the unit conversion, and everything else go
      // through cardLaunch.js's own real default wiring (loadUnitConversionFn ->
      // resolveUnitConversionForAdmission -> DEFAULT_USD_UTILIZATION_CONVERSION).
      buildLaunchDecideFn: (args) => {
        const decide = realBuildLaunchDecide({ ...args, readUsageTelemetryFn });
        return async () => {
          captured = await decide();
          return captured;
        };
      }
    });

    // T-0402 fix round (@DennieSeth, PR #449 review, 2026-10-16T17:12): a round-2 attempt treated
    // seven_day's own, separately honest UNITS_NOT_COMPARABLE hold as a non-veto so this launch
    // resolved. That let a window whose capacity cannot be compared with the estimate -- which
    // includes a FULLY CONSUMED window, not just an idle one -- get waved through whenever
    // five_hour happened to fit. `evaluateAdmission` admits only when EVERY window admits, so
    // seven_day's hold correctly refuses this AUTO launch overall; what this test actually proves
    // is captured below: five_hour's OWN window decision is a genuine admit, never
    // units_not_comparable, so the derived conversion really is wired through end to end.
    await expect(launchPromise).rejects.toThrow(/WIP gate hold/);

    expect(captured.admission.windows.five_hour.holdReason).not.toBe("units_not_comparable");
    expect(captured.admission.windows.five_hour.admitted).toBe(true);
    // Honest, documented gap (docs/usd-utilization-conversion.md): seven_day's real recorded
    // evidence doesn't clear the minimum-sample bar yet, so it still holds -- never a fabricated
    // rate forced through to make this look more finished than the evidence supports.
    expect(captured.admission.windows.seven_day.holdReason).toBe("units_not_comparable");
    expect(captured.admission.admitted).toBeNull();
  });

  it("the other direction: a near-exhausted 5-hour window genuinely HOLDS against the real derived budget, naming five_hour", async () => {
    const orchestrator = makeOrchestrator([makeTask({ id: "T-0001", agent: "infra" })], { runsDir });
    const readUsageTelemetryFn = telemetry({ fiveHourUtilization: 0.95, sevenDayUtilization: 0.1 });
    let captured = null;
    const launchPromise = launchCardRun({
      orchestrator,
      id: "T-0001",
      trigger: LAUNCH_TRIGGERS.AUTO,
      logger: makeLogger(),
      enforcementEnabledFn: () => true,
      buildLaunchDecideFn: (args) => {
        const decide = realBuildLaunchDecide({ ...args, readUsageTelemetryFn });
        return async () => {
          captured = await decide();
          return captured;
        };
      }
    });

    await expect(launchPromise).rejects.toThrow(/WIP gate hold/);

    expect(captured.admission.windows.five_hour.holdReason).not.toBe("units_not_comparable");
    expect(captured.admission.windows.five_hour.admitted).toBe(false);
    expect(captured.admission.windows.five_hour.budget).toBe(0);
    // A genuine measured shortage in five_hour vetoes the aggregate outright, same as before.
    expect(captured.admission.admitted).toBe(false);
  });
});
