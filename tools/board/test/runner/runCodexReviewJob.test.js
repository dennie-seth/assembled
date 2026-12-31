import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { spawn as nodeSpawn } from "node:child_process";
import { readRunState, writeRunState, runStatePath } from "../../src/runner/runState.js";
import {
  runCodexReviewJob,
  reviewRunStateKey,
  claimReviewSlot,
  removeOwnReviewLease,
  buildReviewPrompt,
  isEntryPoint,
  exitCodeForResult,
  runFromEnv,
  REVIEW_SLOT_EXECUTION_ID,
  REVIEW_SLOT_INVOCATION_ID
} from "../../scripts/runCodexReview.js";
import { CodexCliRunner, DEFAULT_TIMEOUT_MS } from "../../src/runner/codexCliRunner.js";
import { reservationLeasePath } from "../../src/runner/launchReservation.js";
import { createRunLog } from "../../src/runner/runLog.js";
import { readVerdictEntries } from "../../src/lib/verdictArchive.js";
import { rmTemp } from "../helpers/rmTemp.js";

const SHA = "a".repeat(40);
const WORKTREE_DIR = "/repo/worktrees/T-0460";

/** A runner double with the new contract: start() returns a run whose `closed` promise settles at close; terminateGroup() reports whether the group is provably empty. */
function fakeRunner({ exitCode = 0, stdout = "", stderr = "", gone = true, order, run: runOverrides = {}, startImpl } = {}) {
  const run = {
    child: { pid: 4242 },
    stdout,
    stderr,
    spawnError: null,
    timedOut: false,
    budgetExceeded: false,
    closeTimedOut: false,
    closed: Promise.resolve({ exitCode, signal: null }),
    ...runOverrides
  };
  const runner = {
    start: vi.fn(async (opts) => {
      if (order) order.push("start");
      if (startImpl) return startImpl(opts, run);
      if (stdout && opts.onStdout) opts.onStdout(Buffer.from(stdout));
      return run;
    }),
    terminateGroup: vi.fn(async () => {
      if (order) order.push("terminate");
      return { gone };
    })
  };
  return { runner, run };
}

function baseDeps(overrides = {}) {
  const { runner } = fakeRunner();
  return {
    taskId: "T-0460",
    worktreeDir: WORKTREE_DIR,
    codexBin: "/opt/codex/bin/codex",
    codexHome: "/opt/codex-home",
    acceptanceCriteriaVersion: "2026-10-21",
    gitHeadFn: vi.fn(() => SHA),
    randomUUIDFn: vi.fn(() => "11111111-1111-4111-8111-111111111111"),
    createRunLogFn: vi.fn(async ({ taskId }) => ({
      runId: `${taskId}-2026-10-21T18-00-00-000Z`,
      path: "/tmp/fake-run.jsonl",
      append: vi.fn(async () => {}),
      close: vi.fn(async () => {})
    })),
    readRunStateFn: vi.fn(async () => null),
    isRunLiveFn: vi.fn(async () => false),
    writeRunStateFn: vi.fn(async () => {}),
    clearRunStateFn: vi.fn(async () => {}),
    claimReviewSlotFn: vi.fn(async () => ({ claimed: true, executionId: REVIEW_SLOT_EXECUTION_ID, invocationId: REVIEW_SLOT_INVOCATION_ID })),
    removeOwnLeaseFn: vi.fn(async () => {}),
    publishCodexVerdictFn: vi.fn(async () => ({ status: "published", outcome: "PASS" })),
    createRunner: vi.fn(() => runner),
    writeFileFn: vi.fn(async () => {}),
    mkdirFn: vi.fn(async () => {}),
    now: vi.fn(() => 0),
    ...overrides
  };
}

describe("runCodexReviewJob -- the subject card being mid-run (precondition)", () => {
  it("refuses to start and publishes BLOCKED, never constructing a runner, when the subject's OWN implementation run is live", async () => {
    const createRunner = vi.fn();
    const subjectState = { pid: 555, updatedAt: "2026-10-21T18:00:00.000Z" };
    const isRunLiveFn = vi.fn(async ({ state }) => state === subjectState);
    const readRunStateFn = vi.fn(async ({ taskId }) => (taskId === "T-0460" ? subjectState : null));
    const claimReviewSlotFn = vi.fn();

    const result = await runCodexReviewJob(baseDeps({ createRunner, isRunLiveFn, readRunStateFn, claimReviewSlotFn }));

    expect(result.refused).toBe("subject-mid-run");
    expect(createRunner).not.toHaveBeenCalled();
    expect(claimReviewSlotFn).not.toHaveBeenCalled();
    expect(result.publishResult.status).toBe("published");
  });
});

describe("runCodexReviewJob -- one review at a time, no reclaim", () => {
  it("a refused claim never constructs a runner, writes no runstate, creates no run log, and publishes a BLOCKED naming the lease", async () => {
    const createRunner = vi.fn();
    const claimReviewSlotFn = vi.fn(async () => ({
      claimed: false,
      reason: "review-lease-present",
      leasePath: "<board-checkout>/tasks/.runs/.launch-reservations/x.json",
      message: "a person must check"
    }));
    const writeRunStateFn = vi.fn();
    const createRunLogFn = vi.fn();
    const publishCodexVerdictFn = vi.fn(async () => ({ status: "published", outcome: "BLOCKED" }));

    const result = await runCodexReviewJob(baseDeps({ createRunner, claimReviewSlotFn, writeRunStateFn, createRunLogFn, publishCodexVerdictFn }));

    expect(result.refused).toBe("review-lease-present");
    expect(createRunner).not.toHaveBeenCalled();
    expect(writeRunStateFn).not.toHaveBeenCalled();
    expect(createRunLogFn).not.toHaveBeenCalled();
    const call = publishCodexVerdictFn.mock.calls[0][0];
    expect(call.runResult.reason).toBe("review-lease-present");
    expect(JSON.stringify(call.runResult.detail)).toContain("x.json");
  });

  it("claims the review job's OWN key (never the subject's bare taskId), and the owner carries this job's id", async () => {
    const claimReviewSlotFn = vi.fn(async () => ({ claimed: true, executionId: REVIEW_SLOT_EXECUTION_ID, invocationId: REVIEW_SLOT_INVOCATION_ID }));
    await runCodexReviewJob(baseDeps({ claimReviewSlotFn }));
    const args = claimReviewSlotFn.mock.calls[0][0];
    expect(args.cardId).toBe(reviewRunStateKey("T-0460"));
    expect(args.owner.jobId).toBe("11111111-1111-4111-8111-111111111111");
  });

  it("order: claim, then run log, then start -- the log is created only once the claim is held", async () => {
    const order = [];
    const { runner } = fakeRunner({ order });
    const result = await runCodexReviewJob(
      baseDeps({
        createRunner: () => runner,
        claimReviewSlotFn: vi.fn(async () => {
          order.push("claim");
          return { claimed: true, executionId: REVIEW_SLOT_EXECUTION_ID, invocationId: REVIEW_SLOT_INVOCATION_ID };
        }),
        createRunLogFn: vi.fn(async ({ taskId }) => {
          order.push("runlog");
          return { runId: `${taskId}-x`, path: "/tmp/x", append: vi.fn(async () => {}), close: vi.fn(async () => {}) };
        })
      })
    );
    expect(result.jobId).toBe("11111111-1111-4111-8111-111111111111");
    expect(order.slice(0, 3)).toEqual(["claim", "runlog", "start"]);
  });
});

describe("claimReviewSlot -- one attempt, any existing lease refuses and is never removed", () => {
  let runsDir;
  const cardId = reviewRunStateKey("T-0460");

  beforeEach(async () => {
    runsDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-review-slot-test-"));
  });
  afterEach(async () => {
    await rmTemp(runsDir);
  });

  function leaseFile() {
    return reservationLeasePath(runsDir, { cardId, executionId: REVIEW_SLOT_EXECUTION_ID, invocationId: REVIEW_SLOT_INVOCATION_ID });
  }

  it("claims a free slot, writing a lease that names this job", async () => {
    const claim = await claimReviewSlot({ runsDir, cardId, owner: { pid: process.pid, jobId: "job-a" } });
    expect(claim.claimed).toBe(true);
    expect(JSON.parse(await fs.readFile(leaseFile(), "utf8")).owner.jobId).toBe("job-a");
  });

  it.each([
    ["a live owner", JSON.stringify({ owner: { pid: process.pid, jobId: "other" }, released: false })],
    ["a dead owner", JSON.stringify({ owner: { pid: 999999, jobId: "other" }, released: false })],
    ["a released lease", JSON.stringify({ owner: { pid: 999999, jobId: "other" }, released: true })],
    ["an unreadable lease", "{not json"],
    ["a lease with no owner", JSON.stringify({ released: false })]
  ])("%s: answers claimed:false, names the file, and leaves it byte-for-byte in place", async (_label, content) => {
    await fs.mkdir(path.dirname(leaseFile()), { recursive: true });
    await fs.writeFile(leaseFile(), content, "utf8");
    const unlinkFn = vi.fn();

    const claim = await claimReviewSlot({ runsDir, cardId, owner: { pid: process.pid, jobId: "job-b" }, unlinkFn });

    expect(claim.claimed).toBe(false);
    expect(claim.reason).toBe("review-lease-present");
    expect(claim.leasePath).toBe(leaseFile());
    expect(claim.message).toContain(leaseFile());
    expect(unlinkFn).not.toHaveBeenCalled();
    expect(await fs.readFile(leaseFile(), "utf8")).toBe(content);
  });

  it("two simultaneous claims: exactly one wins", async () => {
    const [a, b] = await Promise.all([
      claimReviewSlot({ runsDir, cardId, owner: { pid: process.pid, jobId: "job-a" } }),
      claimReviewSlot({ runsDir, cardId, owner: { pid: process.pid, jobId: "job-b" } })
    ]);
    expect([a, b].filter((r) => r.claimed)).toHaveLength(1);
  });

  it("a non-duplicate error from the reservation is thrown, not turned into a refusal", async () => {
    const reserveLaunchSlotFn = vi.fn(async () => {
      throw new Error("disk exploded");
    });
    await expect(claimReviewSlot({ runsDir, cardId, owner: { pid: 1, jobId: "j" }, reserveLaunchSlotFn })).rejects.toThrow("disk exploded");
    expect(reserveLaunchSlotFn).toHaveBeenCalledTimes(1);
  });

  it("removeOwnReviewLease deletes the lease only when it still names this job's jobId", async () => {
    await claimReviewSlot({ runsDir, cardId, owner: { pid: process.pid, jobId: "job-a" } });
    expect(await removeOwnReviewLease({ runsDir, cardId, jobId: "somebody-else" })).toBe(false);
    expect(await fs.readFile(leaseFile(), "utf8")).toContain("job-a");
    expect(await removeOwnReviewLease({ runsDir, cardId, jobId: "job-a" })).toBe(true);
    await expect(fs.readFile(leaseFile(), "utf8")).rejects.toThrow();
  });

  it("removeOwnReviewLease never calls releaseReservation for this slot and tolerates a missing lease", async () => {
    expect(await removeOwnReviewLease({ runsDir, cardId, jobId: "job-a" })).toBe(false);
    const source = await fs.readFile(new URL("../../scripts/runCodexReview.js", import.meta.url), "utf8");
    expect(source).not.toMatch(/releaseReservation\s*[(,]/);
  });
});

describe("runCodexReviewJob -- always cleans up, but only once the process group is provably empty", () => {
  it("happy path: the group is ended BEFORE the verdict is published, then runstate is cleared, own lease removed and the log closed", async () => {
    const order = [];
    const { runner } = fakeRunner({ order, stdout: "" });
    const closeSpy = vi.fn(async () => {
      order.push("log-close");
    });
    const result = await runCodexReviewJob(
      baseDeps({
        createRunner: () => runner,
        createRunLogFn: vi.fn(async ({ taskId }) => ({ runId: `${taskId}-x`, path: "/tmp/x", append: vi.fn(async () => {}), close: closeSpy })),
        publishCodexVerdictFn: vi.fn(async () => {
          order.push("publish");
          return { status: "published", outcome: "PASS" };
        }),
        clearRunStateFn: vi.fn(async () => {
          order.push("clear-runstate");
        }),
        removeOwnLeaseFn: vi.fn(async () => {
          order.push("remove-lease");
        })
      })
    );
    expect(result.publishResult.status).toBe("published");
    expect(order.indexOf("terminate")).toBeLessThan(order.indexOf("publish"));
    expect(order.indexOf("publish")).toBeLessThan(order.indexOf("clear-runstate"));
    expect(order).toContain("remove-lease");
    expect(order).toContain("log-close");
  });

  it("writes its OWN runstate key and clears only that key", async () => {
    const writeRunStateFn = vi.fn(async () => {});
    const clearRunStateFn = vi.fn(async () => {});
    await runCodexReviewJob(baseDeps({ writeRunStateFn, clearRunStateFn }));
    expect(writeRunStateFn.mock.calls[0][0].taskId).toBe(reviewRunStateKey("T-0460"));
    expect(clearRunStateFn.mock.calls[0][0].taskId).toBe(reviewRunStateKey("T-0460"));
  });

  it("the lease is removed with this job's own id", async () => {
    const removeOwnLeaseFn = vi.fn(async () => {});
    await runCodexReviewJob(baseDeps({ removeOwnLeaseFn }));
    expect(removeOwnLeaseFn).toHaveBeenCalledTimes(1);
    expect(removeOwnLeaseFn.mock.calls[0][0].jobId).toBe("11111111-1111-4111-8111-111111111111");
    expect(removeOwnLeaseFn.mock.calls[0][0].cardId).toBe(reviewRunStateKey("T-0460"));
  });

  it("when the group cannot be confirmed gone: lease and runstate stay, BLOCKED is published with that reason, never PASS -- even for a valid PASS payload", async () => {
    const payload = {
      job: { jobId: "11111111-1111-4111-8111-111111111111", ticketId: "T-0460", sprintId: "spike" },
      reviewedSha: SHA,
      acceptanceCriteriaVersion: "2026-10-21",
      outcome: "PASS",
      findings: [],
      checksPerformed: [],
      limitations: []
    };
    const stdout = `${JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text: JSON.stringify(payload) } })}\n`;
    const { runner } = fakeRunner({ stdout, gone: false });
    const clearRunStateFn = vi.fn();
    const removeOwnLeaseFn = vi.fn();
    const closeSpy = vi.fn(async () => {});
    const publishCodexVerdictFn = vi.fn(async () => ({ status: "published", outcome: "BLOCKED" }));

    const result = await runCodexReviewJob(
      baseDeps({
        createRunner: () => runner,
        clearRunStateFn,
        removeOwnLeaseFn,
        publishCodexVerdictFn,
        createRunLogFn: vi.fn(async ({ taskId }) => ({ runId: `${taskId}-x`, path: "/tmp/x", append: vi.fn(async () => {}), close: closeSpy }))
      })
    );

    expect(clearRunStateFn).not.toHaveBeenCalled();
    expect(removeOwnLeaseFn).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalled();
    const call = publishCodexVerdictFn.mock.calls[0][0];
    expect(call.runResult.kind).toBe("process-failure");
    expect(call.runResult.reason).toBe("process-group-not-confirmed-gone");
    expect(result.processGroupGone).toBe(false);
    expect(exitCodeForResult(result)).not.toBe(0);
  });

  it("with the REAL lease: a group that could not be confirmed gone leaves the lease, and the next start is refused", async () => {
    const worktreeDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-review-stuck-test-"));
    try {
      const { runner } = fakeRunner({ gone: false });
      const deps = baseDeps({
        worktreeDir,
        createRunner: () => runner,
        claimReviewSlotFn: claimReviewSlot,
        removeOwnLeaseFn: removeOwnReviewLease,
        createRunLogFn: createRunLog,
        clearRunStateFn: undefined,
        writeRunStateFn: undefined,
        publishCodexVerdictFn: vi.fn(async () => ({ status: "published", outcome: "BLOCKED" }))
      });
      delete deps.clearRunStateFn;
      delete deps.writeRunStateFn;
      delete deps.randomUUIDFn;
      const first = await runCodexReviewJob(deps);
      expect(first.processGroupGone).toBe(false);
      const second = await runCodexReviewJob({ ...deps, createRunner: vi.fn() });
      expect(second.refused).toBe("review-lease-present");
      expect(second.jobId).not.toBe(first.jobId);
    } finally {
      await rmTemp(worktreeDir);
    }
  });

  describe("with the REAL lease, runstate, runner, extractor and publisher in a temp checkout", () => {
    let worktreeDir;
    beforeEach(async () => {
      worktreeDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-review-real-test-"));
    });
    afterEach(async () => {
      await rmTemp(worktreeDir);
    });

    const runsDirOf = () => path.join(worktreeDir, "tasks", ".runs");
    const leaseOf = () => reservationLeasePath(runsDirOf(), { cardId: reviewRunStateKey("T-0460"), executionId: REVIEW_SLOT_EXECUTION_ID, invocationId: REVIEW_SLOT_INVOCATION_ID });
    const entries = () => readVerdictEntries(path.join(worktreeDir, "tasks"), "T-0460");

    /** Real everything except the child process: only the stubs baseDeps adds are removed. */
    function realDeps(overrides = {}) {
      const deps = baseDeps({ worktreeDir, ...overrides });
      for (const key of ["createRunLogFn", "readRunStateFn", "isRunLiveFn", "writeRunStateFn", "clearRunStateFn", "claimReviewSlotFn", "removeOwnLeaseFn", "publishCodexVerdictFn", "writeFileFn", "mkdirFn", "randomUUIDFn"]) {
        if (!(key in overrides)) delete deps[key];
      }
      return deps;
    }

    /** A child with no pid and no spawn error that exits cleanly. */
    function pidlessChild() {
      const child = new EventEmitter();
      child.pid = undefined;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { on() {}, write() {}, end() {} };
      child.kill = vi.fn();
      setImmediate(() => {
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      });
      return child;
    }

    function ndjsonOf(...events) {
      return events.map((e) => JSON.stringify(e)).join("\n") + "\n";
    }

    it("case 5: a valid PASS followed by a CHANGES_REQUESTED block, child exit 0: the archive holds one BLOCKED entry and no PASS, and the exit code is not 0", async () => {
      const payload = {
        job: { jobId: "11111111-1111-4111-8111-111111111111", ticketId: "T-0460", sprintId: "spike" },
        reviewedSha: SHA,
        acceptanceCriteriaVersion: "2026-10-21",
        outcome: "PASS",
        findings: [],
        checksPerformed: ["read the code"],
        limitations: []
      };
      const text = "```json\n" + JSON.stringify(payload) + "\n```\n\n```json\n" + JSON.stringify({ ...payload, outcome: "CHANGES_REQUESTED" }) + "\n```";
      const stdout = ndjsonOf({ type: "item.completed", item: { id: "i", type: "agent_message", text } }, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
      const { runner } = fakeRunner({ stdout, exitCode: 0 });
      const result = await runCodexReviewJob(realDeps({ createRunner: () => runner, randomUUIDFn: () => "11111111-1111-4111-8111-111111111111" }));
      const archived = await entries();
      expect(archived).toHaveLength(1);
      expect(archived[0].outcome).toBe("BLOCKED");
      expect(archived.some((e) => e.outcome === "PASS")).toBe(false);
      expect(exitCodeForResult(result)).not.toBe(0);
    });

    it("case 6: a child without a valid pid and without a spawn error: BLOCKED, lease and runstate stay, the next start is refused", async () => {
      const createRunner = (opts) => new CodexCliRunner({ ...opts, spawnFn: () => pidlessChild(), killFn: vi.fn() });
      const first = await runCodexReviewJob(realDeps({ createRunner }));
      expect(first.processGroupGone).toBe(false);
      expect((await entries())[0].outcome).toBe("BLOCKED");
      expect((await entries())[0].reason).toBe("process-group-not-confirmed-gone");
      await expect(fs.access(leaseOf())).resolves.toBeUndefined();
      expect(await readRunState({ runsDir: runsDirOf(), taskId: reviewRunStateKey("T-0460") })).not.toBeNull();

      const spawnAgain = vi.fn();
      const second = await runCodexReviewJob(realDeps({ createRunner: spawnAgain }));
      expect(second.refused).toBe("review-lease-present");
      expect(spawnAgain).not.toHaveBeenCalled();
    });

    it("case 7: start() throwing: the lease stays, the log is closed, the error is passed on, the next start is refused", async () => {
      const startError = new Error("spawn EMFILE");
      const closeSpies = [];
      const createRunLogFn = async (opts) => {
        const log = await createRunLog(opts);
        const original = log.close.bind(log);
        log.close = vi.fn(() => original());
        closeSpies.push(log.close);
        return log;
      };
      const createRunner = () => ({ start: vi.fn(async () => { throw startError; }), terminateGroup: vi.fn(async () => ({ gone: true })) });
      await expect(runCodexReviewJob(realDeps({ createRunner, createRunLogFn }))).rejects.toThrow(startError);
      expect(closeSpies).toHaveLength(1);
      expect(closeSpies[0]).toHaveBeenCalledTimes(1);
      await expect(fs.access(leaseOf())).resolves.toBeUndefined();

      const spawnAgain = vi.fn();
      const second = await runCodexReviewJob(realDeps({ createRunner: spawnAgain }));
      expect(second.refused).toBe("review-lease-present");
      expect(spawnAgain).not.toHaveBeenCalled();
    });

    it("case 8: a missing program, with the real runner and lease: BLOCKED with spawn-error, lease and runstate are removed", async () => {
      const createRunner = (opts) => new CodexCliRunner({ ...opts, command: "/nonexistent-dir/definitely-not-codex" });
      const result = await runCodexReviewJob(realDeps({ createRunner }));
      const archived = await entries();
      expect(archived).toHaveLength(1);
      expect(archived[0].outcome).toBe("BLOCKED");
      expect(archived[0].reason).toBe("spawn-error");
      expect(result.processGroupGone).toBe(true);
      await expect(fs.access(leaseOf())).rejects.toThrow();
      expect(await readRunState({ runsDir: runsDirOf(), taskId: reviewRunStateKey("T-0460") })).toBeNull();
    });

    it("case 9: a set-up failure after the spawn: setup-error with a confirmed end (lease and runstate removed), process-group-not-confirmed-gone without one (both stay)", async () => {
      for (const [gone, reason] of [[true, "setup-error"], [false, "process-group-not-confirmed-gone"]]) {
        const { runner } = fakeRunner({ gone, run: { setupError: new Error("listener set-up failed") } });
        const publishCodexVerdictFn = vi.fn(async () => ({ status: "published", outcome: "BLOCKED" }));
        const clearRunStateFn = vi.fn(async () => {});
        const removeOwnLeaseFn = vi.fn(async () => {});
        await runCodexReviewJob(baseDeps({ createRunner: () => runner, publishCodexVerdictFn, clearRunStateFn, removeOwnLeaseFn }));
        expect(publishCodexVerdictFn.mock.calls[0][0].runResult.reason).toBe(reason);
        expect(clearRunStateFn).toHaveBeenCalledTimes(gone ? 1 : 0);
        expect(removeOwnLeaseFn).toHaveBeenCalledTimes(gone ? 1 : 0);
      }
    });

    it("case 10: a dead job (real lease and runstate left behind, nobody alive): the next start is refused, starts no child, publishes its own BLOCKED under its own job id, and leaves the old files as they are", async () => {
      const runsDir = runsDirOf();
      const cardId = reviewRunStateKey("T-0460");
      await claimReviewSlot({ runsDir, cardId, owner: { pid: 999999, jobId: "dead-job" } });
      await writeRunState({ runsDir, taskId: cardId, pid: 999999, runLogPath: "/tmp/dead.jsonl", now: () => new Date("2026-01-01T00:00:00.000Z") });
      const leaseBefore = await fs.readFile(leaseOf(), "utf8");
      const stateBefore = await fs.readFile(runStatePath(runsDir, cardId), "utf8");

      const createRunner = vi.fn();
      const result = await runCodexReviewJob(realDeps({ createRunner }));

      expect(result.refused).toBe("review-lease-present");
      expect(createRunner).not.toHaveBeenCalled();
      expect(result.jobId).not.toBe("dead-job");
      const archived = await entries();
      expect(archived).toHaveLength(1);
      expect(archived[0].deliveryId).toBe(result.jobId);
      expect(archived[0].outcome).toBe("BLOCKED");
      expect(await fs.readFile(leaseOf(), "utf8")).toBe(leaseBefore);
      expect(await fs.readFile(runStatePath(runsDir, cardId), "utf8")).toBe(stateBefore);
    });

    // T-0460 round 7, case 13: small REAL child processes (never a real codex), the real runner,
    // extractor and publisher. Each output holds a valid PASS for the right job and otherwise ends
    // cleanly, unless it is the fault under test.
    describe("case 13: one BLOCKED entry with exactly the expected reason, never PASS", () => {
      const JOB_ID = "11111111-1111-4111-8111-111111111111";
      const passPayload = {
        job: { jobId: JOB_ID, ticketId: "T-0460", sprintId: "spike" },
        reviewedSha: SHA,
        acceptanceCriteriaVersion: "2026-10-21",
        outcome: "PASS",
        findings: [],
        checksPerformed: ["read the code"],
        limitations: []
      };
      const passText = "```json\n" + JSON.stringify(passPayload) + "\n```";
      const agentMessage = (text) => JSON.stringify({ type: "item.completed", item: { id: "i", type: "agent_message", text } });
      const goodUsage = { input_tokens: 10, output_tokens: 2 };
      const started = [];

      afterEach(() => {
        for (const child of started.splice(0)) {
          if (typeof child.pid === "number" && child.pid > 1) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              // already gone
            }
          }
        }
      });

      /** The child writes `chunks` (strings or Buffers as base64) exactly, then exits 0 (or idles if `idle`). */
      function runnerFactory(chunks, { idle = false, runnerOptions = {} } = {}) {
        const encoded = chunks.map((c) => (Buffer.isBuffer(c) ? c : Buffer.from(c, "utf8")).toString("base64"));
        const script = `
          for (const c of ${JSON.stringify(encoded)}) process.stdout.write(Buffer.from(c, "base64"));
          ${idle ? "setInterval(() => {}, 1000);" : ""}
        `;
        return (opts) =>
          new CodexCliRunner({
            ...opts,
            ...runnerOptions,
            spawnFn: (_cmd, _args, options) => {
              const child = nodeSpawn(process.execPath, ["-e", script], options);
              started.push(child);
              return child;
            }
          });
      }

      async function runWith(createRunner, extra = {}) {
        const result = await runCodexReviewJob(realDeps({ createRunner, randomUUIDFn: () => JOB_ID, timeoutMs: 30000, ...extra }));
        const archived = await entries();
        expect(archived).toHaveLength(1);
        expect(archived[0].outcome).toBe("BLOCKED");
        expect(archived.some((e) => e.outcome === "PASS")).toBe(false);
        expect(exitCodeForResult(result)).not.toBe(0);
        return { result, entry: archived[0] };
      }

      it("sanity: the same child with a clean PASS publishes PASS", async () => {
        const lines = [agentMessage(passText), JSON.stringify({ type: "turn.completed", usage: goodUsage })].join("\n") + "\n";
        const result = await runCodexReviewJob(realDeps({ createRunner: runnerFactory([lines]), randomUUIDFn: () => JOB_ID, timeoutMs: 30000 }));
        expect((await entries())[0].outcome).toBe("PASS");
        expect(exitCodeForResult(result)).toBe(0);
      });

      it("case 1 (outcome twice, PASS last): the extractor's own reason, child exit 0", async () => {
        const dup = JSON.stringify(passPayload).replace('"outcome":"PASS"', '"outcome":"CHANGES_REQUESTED","outcome":"PASS"');
        const lines = [agentMessage("```json\n" + dup + "\n```"), JSON.stringify({ type: "turn.completed", usage: goodUsage })].join("\n") + "\n";
        const { entry } = await runWith(runnerFactory([lines]));
        expect(entry.reason).toBe("duplicate-name");
      });

      it("case 9: a last turn.completed over the limit, without a newline: budget-exceeded, child exit 0", async () => {
        const lines = agentMessage(passText) + "\n" + JSON.stringify({ type: "turn.completed", usage: { input_tokens: 5000, output_tokens: 1 } });
        const { entry } = await runWith(runnerFactory([lines]), { maxTotalTokens: 100 });
        expect(entry.reason).toBe("budget-exceeded");
      });

      it("case 10: usage missing from turn.completed: usage-invalid, child exit 0", async () => {
        const lines = [agentMessage(passText), JSON.stringify({ type: "turn.completed" })].join("\n") + "\n";
        const { entry } = await runWith(runnerFactory([lines]));
        expect(entry.reason).toBe("usage-invalid");
      });

      it("case 11: a bad byte in the output: output-not-utf8, child exit 0", async () => {
        const good = [agentMessage(passText), JSON.stringify({ type: "turn.completed", usage: goodUsage })].join("\n") + "\n";
        const { entry } = await runWith(runnerFactory([Buffer.from([0xff, 0x0a]), good]));
        expect(entry.reason).toBe("output-not-utf8");
      });

      it("case 12: more stdout than the limit, without a newline: output-too-large, the group is ended", async () => {
        const { entry } = await runWith(runnerFactory(["x".repeat(5000)], { idle: true, runnerOptions: { maxStdoutBytes: 1000 } }));
        expect(entry.reason).toBe("output-too-large");
      });
    });
  });

  it("the publisher throwing still ends the group, cleans up and closes the log", async () => {
    const { runner } = fakeRunner();
    const removeOwnLeaseFn = vi.fn(async () => {});
    const closeSpy = vi.fn(async () => {});
    await expect(
      runCodexReviewJob(
        baseDeps({
          createRunner: () => runner,
          removeOwnLeaseFn,
          publishCodexVerdictFn: vi.fn(async () => {
            throw new Error("publish exploded");
          }),
          createRunLogFn: vi.fn(async ({ taskId }) => ({ runId: `${taskId}-x`, path: "/tmp/x", append: vi.fn(async () => {}), close: closeSpy }))
        })
      )
    ).rejects.toThrow("publish exploded");
    expect(removeOwnLeaseFn).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("a thrown run (waiting on close rejects) still runs the one clean-up function", async () => {
    const { runner } = fakeRunner({ run: { closed: Promise.reject(new Error("closed rejected")) } });
    runner.terminateGroup.mockClear();
    await expect(runCodexReviewJob(baseDeps({ createRunner: () => runner }))).rejects.toThrow("closed rejected");
    expect(runner.terminateGroup).toHaveBeenCalled();
  });
});

describe("runCodexReviewJob -- how a run ends", () => {
  it("a start that reports spawn-error later settles BLOCKED/spawn-error and the job result is a non-zero exit", async () => {
    const publishCodexVerdictFn = vi.fn(async () => ({ status: "published", outcome: "BLOCKED" }));
    const result = await runCodexReviewJob(
      baseDeps({
        createRunner: (opts) => new CodexCliRunner({ ...opts, command: "/nonexistent-dir/definitely-not-codex" }),
        publishCodexVerdictFn,
        worktreeDir: process.cwd()
      })
    );
    const call = publishCodexVerdictFn.mock.calls[0][0];
    expect(call.runResult.reason).toBe("spawn-error");
    expect(exitCodeForResult(result)).not.toBe(0);
  });

  it("close never following exit surfaces as BLOCKED/close-timeout", async () => {
    const { runner } = fakeRunner({ run: { closeTimedOut: true, closed: Promise.resolve({ exitCode: 0, signal: null, closeTimedOut: true }) } });
    const publishCodexVerdictFn = vi.fn(async () => ({ status: "published", outcome: "BLOCKED" }));
    await runCodexReviewJob(baseDeps({ createRunner: () => runner, publishCodexVerdictFn }));
    expect(publishCodexVerdictFn.mock.calls[0][0].runResult.reason).toBe("close-timeout");
  });

  it("a budget kill surfaces as BLOCKED/budget-exceeded", async () => {
    const { runner } = fakeRunner({ exitCode: null, run: { budgetExceeded: true } });
    const publishCodexVerdictFn = vi.fn(async () => ({ status: "published", outcome: "BLOCKED" }));
    const result = await runCodexReviewJob(baseDeps({ createRunner: () => runner, publishCodexVerdictFn }));
    expect(result.budgetExceeded).toBe(true);
    expect(publishCodexVerdictFn.mock.calls[0][0].runResult.reason).toBe("budget-exceeded");
  });

  it("a timeout surfaces as BLOCKED/timeout", async () => {
    const { runner } = fakeRunner({ exitCode: null, run: { timedOut: true } });
    const publishCodexVerdictFn = vi.fn(async () => ({ status: "published", outcome: "BLOCKED" }));
    await runCodexReviewJob(baseDeps({ createRunner: () => runner, publishCodexVerdictFn }));
    expect(publishCodexVerdictFn.mock.calls[0][0].runResult.reason).toBe("timeout");
  });

  it("a non-zero exit surfaces as BLOCKED/non-zero-exit", async () => {
    const { runner } = fakeRunner({ exitCode: 3, stderr: "bad" });
    const publishCodexVerdictFn = vi.fn(async () => ({ status: "published", outcome: "BLOCKED" }));
    await runCodexReviewJob(baseDeps({ createRunner: () => runner, publishCodexVerdictFn }));
    expect(publishCodexVerdictFn.mock.calls[0][0].runResult.reason).toBe("non-zero-exit");
  });

  it("streams NDJSON events into the run log as they arrive", async () => {
    const appended = [];
    const stdout = `${JSON.stringify({ type: "thread.started", thread_id: "t1" })}\n`;
    const { runner } = fakeRunner({ stdout });
    await runCodexReviewJob(
      baseDeps({
        createRunner: () => runner,
        createRunLogFn: vi.fn(async ({ taskId }) => ({
          runId: `${taskId}-x`,
          path: "/tmp/x",
          append: vi.fn(async (e) => {
            appended.push(e);
          }),
          close: vi.fn(async () => {})
        }))
      })
    );
    expect(appended).toEqual([{ type: "thread.started", thread_id: "t1" }]);
  });

  it("start() is handed an onStdout callback (listeners are attached by the runner itself, not after an await)", async () => {
    const { runner } = fakeRunner();
    await runCodexReviewJob(baseDeps({ createRunner: () => runner }));
    expect(typeof runner.start.mock.calls[0][0].onStdout).toBe("function");
  });
});

describe("runCodexReviewJob -- unique job ids", () => {
  let worktreeDir;
  beforeEach(async () => {
    worktreeDir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-review-ids-test-"));
  });
  afterEach(async () => {
    await rmTemp(worktreeDir);
  });

  it("with a frozen clock, two simultaneous starts get different job ids, exactly one child is spawned, and the refused one does not hide the other's verdict", async () => {
    const frozen = new Date("2026-12-31T10:00:00.000Z");
    const createRunner = vi.fn(() => fakeRunner().runner);
    const deps = {
      taskId: "T-0460",
      worktreeDir,
      codexBin: "/opt/codex/bin/codex",
      codexHome: "/opt/codex-home",
      acceptanceCriteriaVersion: "2026-10-21",
      gitHeadFn: () => SHA,
      createRunLogFn: ({ runsDir, taskId }) => createRunLog({ runsDir, taskId, now: () => frozen }),
      createRunner,
      now: () => frozen.getTime()
    };
    const [a, b] = await Promise.all([runCodexReviewJob(deps), runCodexReviewJob(deps)]);

    expect(a.jobId).not.toBe(b.jobId);
    expect(createRunner).toHaveBeenCalledTimes(1);
    const refused = [a, b].find((r) => r.refused);
    expect(refused.refused).toBe("review-lease-present");
    const entries = await readVerdictEntries(path.join(worktreeDir, "tasks"), "T-0460");
    expect(entries).toHaveLength(2);
    expect(new Set(entries.map((e) => e.deliveryId))).toEqual(new Set([a.jobId, b.jobId]));
  });

  it("two sequential starts under the same frozen clock never share a run log", async () => {
    const frozen = new Date("2026-12-31T10:00:00.000Z");
    const paths = [];
    const deps = {
      taskId: "T-0460",
      worktreeDir,
      codexBin: "/opt/codex/bin/codex",
      codexHome: "/opt/codex-home",
      acceptanceCriteriaVersion: "2026-10-21",
      gitHeadFn: () => SHA,
      createRunLogFn: async ({ runsDir, taskId }) => {
        const log = await createRunLog({ runsDir, taskId, now: () => frozen });
        paths.push(log.path);
        return log;
      },
      createRunner: () => fakeRunner().runner,
      now: () => frozen.getTime()
    };
    await runCodexReviewJob(deps);
    await runCodexReviewJob(deps);
    expect(paths).toHaveLength(2);
    expect(paths[0]).not.toBe(paths[1]);
  });
});

describe("review prompt", () => {
  const prompt = buildReviewPrompt({ taskId: "T-0460", reviewedSha: SHA, acceptanceCriteriaVersion: "v", sprintId: "spike", jobId: "j" });

  it("does not ask the read-only reviewer to run the tests", () => {
    expect(prompt).not.toMatch(/npx vitest/);
    expect(prompt).not.toMatch(/run `?npx/);
  });

  it("says tests cannot run in the read-only sandbox, are checked elsewhere, and must be listed under limitations", () => {
    expect(prompt).toMatch(/cannot run/i);
    expect(prompt).toMatch(/checked elsewhere/i);
    expect(prompt).toMatch(/limitations/);
  });
});

describe("entry point detection", () => {
  it("matches via pathToFileURL, including a path with a space", () => {
    const file = "/tmp/some dir/runCodexReview.js";
    expect(isEntryPoint(pathToFileURL(file).href, file)).toBe(true);
  });

  it("is false for a different file and for a missing argv[1]", () => {
    expect(isEntryPoint(pathToFileURL("/a/b.js").href, "/a/c.js")).toBe(false);
    expect(isEntryPoint(pathToFileURL("/a/b.js").href, undefined)).toBe(false);
    expect(isEntryPoint(pathToFileURL("/a/b.js").href, "")).toBe(false);
  });
});

describe("CODEX_REVIEW_TIMEOUT_MS -- read by the same code main() uses", () => {
  const baseEnv = { CODEX_BIN: "/opt/codex/bin/codex", CODEX_HOME: "/opt/codex-home" };

  it.each(["abc", "0", "-1", "1.5", "1e3", "", "2147483648"])("case 14: %j is refused, and the job function is never called", async (value) => {
    const runJobFn = vi.fn();
    const outcome = await runFromEnv({ env: { ...baseEnv, CODEX_REVIEW_TIMEOUT_MS: value }, runJobFn });
    expect(outcome.refused).toBe("invalid-timeout");
    expect(typeof outcome.message).toBe("string");
    expect(outcome.message).toContain("CODEX_REVIEW_TIMEOUT_MS");
    expect(runJobFn).not.toHaveBeenCalled();
  });

  it("case 14: 480000 reaches the job function as 480000, and not set reaches it as the default", async () => {
    const runJobFn = vi.fn(async () => ({ jobId: "j" }));
    await runFromEnv({ env: { ...baseEnv, CODEX_REVIEW_TIMEOUT_MS: "480000" }, runJobFn });
    expect(runJobFn).toHaveBeenCalledTimes(1);
    expect(runJobFn.mock.calls[0][0].timeoutMs).toBe(480000);
    await runFromEnv({ env: { ...baseEnv }, runJobFn });
    expect(runJobFn).toHaveBeenCalledTimes(2);
    expect(runJobFn.mock.calls[1][0].timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
  });

  it("2147483647 is the largest accepted value", async () => {
    const runJobFn = vi.fn(async () => ({}));
    await runFromEnv({ env: { ...baseEnv, CODEX_REVIEW_TIMEOUT_MS: "2147483647" }, runJobFn });
    expect(runJobFn.mock.calls[0][0].timeoutMs).toBe(2147483647);
  });
});

describe("exitCodeForResult", () => {
  it("is zero only for a published non-BLOCKED verdict", () => {
    expect(exitCodeForResult({ publishResult: { status: "published", outcome: "PASS" } })).toBe(0);
    expect(exitCodeForResult({ publishResult: { status: "superseded", outcome: "PASS" } })).toBe(0);
    expect(exitCodeForResult({ publishResult: { status: "published", outcome: "BLOCKED" } })).not.toBe(0);
    expect(exitCodeForResult({ publishResult: { status: "needs-person" } })).not.toBe(0);
    expect(exitCodeForResult({ refused: "review-lease-present", publishResult: { status: "published", outcome: "BLOCKED" } })).not.toBe(0);
    expect(exitCodeForResult({ publishResult: { status: "rejected" } })).not.toBe(0);
  });

  it("case 11: a duplicate is not 0 with a missing, an unknown or a BLOCKED outcome, and 0 with PASS and CHANGES_REQUESTED", () => {
    const dup = (outcome) => ({ publishResult: { status: "duplicate", outcome } });
    expect(exitCodeForResult(dup(undefined))).not.toBe(0);
    expect(exitCodeForResult(dup("MAYBE"))).not.toBe(0);
    expect(exitCodeForResult(dup("BLOCKED"))).not.toBe(0);
    expect(exitCodeForResult(dup("PASS"))).toBe(0);
    expect(exitCodeForResult(dup("CHANGES_REQUESTED"))).toBe(0);
  });
});
