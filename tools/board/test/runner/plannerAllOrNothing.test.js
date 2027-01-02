import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import {
  materializePlannerFileView,
  diffPlannerFileView,
  applyPlannerFileViewDiff
} from "../../src/runner/plannerFileView.js";
import { DbTaskStore } from "../../src/lib/db/dbTaskStore.js";
import { FsTaskStore } from "../../src/lib/fsTaskStore.js";
import { StaleWriteError } from "../../src/lib/taskStore.js";
import { serializeTask } from "../../src/lib/taskParser.js";
import { ORDINARY_BRANCH_GIT } from "../helpers/ordinaryBranchGit.js";
import { makeTask } from "../taskStoreContract.js";
import { rmTemp } from "../helpers/rmTemp.js";

// T-0564: a planner run whose gate is refused, because the card has ended meanwhile, leaves nothing
// behind: no new card, no other change, nothing sent to the page. Real stores and real planner files;
// only git, GitHub and the agents' processes are replaced.

const PLANNED = ["T-0002", "T-0003", "T-0004"];

let tmpDir;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "board-planner-batch-"));
});

afterEach(() => rmTemp(tmpDir));

// The planner adds T-0004, gives T-0002 another title and puts a gate on T-0003.
async function plannerEdits(tasksDir) {
  const edit = async (id, from, to) => {
    const file = path.join(tasksDir, `${id}.md`);
    const raw = await fs.readFile(file, "utf8");
    expect(raw).toContain(from);
    await fs.writeFile(file, raw.replace(from, to), "utf8");
  };
  await edit("T-0002", 'title: "Second"', 'title: "Renamed"');
  await edit("T-0003", "requires_approval: false", "requires_approval: true");
  await fs.writeFile(path.join(tasksDir, "T-0004.md"), serializeTask(makeTask({ id: "T-0004", title: "New" })), "utf8");
}

describe.each([
  ["database store", () => new DbTaskStore(":memory:")],
  ["file store", () => new FsTaskStore(path.join(tmpDir, "cards"))]
])("applyPlannerFileViewDiff saves all or nothing (%s)", (_label, makeStore) => {
  async function planned() {
    const store = makeStore();
    await store.create(makeTask({ id: "T-0002", title: "Second" }));
    await store.create(makeTask({ id: "T-0003", title: "Third" }));
    const { tasksDir, before } = await materializePlannerFileView({ store, worktreeDir: path.join(tmpDir, "worktree") });
    await plannerEdits(tasksDir);
    const plan = await diffPlannerFileView({ tasksDir, before });
    expect(plan.ok).toBe(true);
    return { store, plan };
  }

  it("leaves every card as it was if the gate is refused", async () => {
    const { store, plan } = await planned();
    await store.update("T-0003", { status: "done" });
    const cards = await store.list();
    await expect(applyPlannerFileViewDiff({ store, plan })).rejects.toBeInstanceOf(StaleWriteError);
    expect(await store.list()).toEqual(cards);
  });

  it("saves every card otherwise", async () => {
    const { store, plan } = await planned();
    expect(await applyPlannerFileViewDiff({ store, plan })).toEqual({
      createdIds: ["T-0004"],
      updatedIds: ["T-0002", "T-0003"]
    });
    expect(await store.list()).toMatchObject([
      { id: "T-0002", title: "Renamed" },
      { id: "T-0003", requires_approval: true },
      { id: "T-0004", title: "New" }
    ]);
  });
});

// Only the database store has unassigned cards, so only there does a planner run.
describe("a planner run is saved together or not at all", () => {
  let store;
  let hub;
  let start;
  let children;
  let run;

  /** Ends the nth agent, but only once the run listens: it first writes its state file, and a fake child's exit is not kept. */
  async function endChild(n, code) {
    await vi.waitFor(() => expect(children[n]?.listenerCount("exit")).toBeGreaterThan(0), { timeout: 5000 });
    children[n].emit("exit", code, null);
  }

  async function planWhile(meanwhile) {
    store = new DbTaskStore(":memory:");
    await store.create(makeTask({ agent: null, status: "ready", body: "## Context\nx\n\n## Acceptance\n- [ ] works\n" }));
    await store.create(makeTask({ id: "T-0002", title: "Second" }));
    await store.create(makeTask({ id: "T-0003", title: "Third" }));
    hub = { broadcast: vi.fn() };
    children = [];
    start = vi.fn(async () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.pid = 4242;
      child.kill = vi.fn();
      children.push(child);
      return { runId: "run", child };
    });
    const orchestrator = new RunOrchestrator({
      store,
      hub,
      runner: { start, kill: vi.fn() },
      git: {
        addWorktree: vi.fn(async ({ worktreeDir }) => {
          await fs.mkdir(worktreeDir, { recursive: true });
          return { reused: false };
        }),
        removeWorktree: vi.fn(async () => {}),
        diffNames: vi.fn(async () => []),
        ...ORDINARY_BRANCH_GIT,
        commitAll: vi.fn(async () => false),
        push: vi.fn(async () => {}),
        getHeadCommit: vi.fn(async () => "abc1234def5678abc1234def5678abc1234def5"),
        copyBoardNodeModules: vi.fn(async () => {}),
        commitTaskFile: vi.fn(async () => true),
        autoCommitCardsOnCreateFromEnv: vi.fn(() => true)
      },
      github: { checkAvailability: vi.fn(async () => ({ available: false, reason: "not-installed" })) },
      repoRoot: tmpDir,
      worktreesDir: path.join(tmpDir, "worktrees"),
      runsDir: path.join(tmpDir, "runs"),
      agentsDir: tmpDir,
      rulesDir: tmpDir,
      taskStoreKind: "db",
      loadAgentDefFn: (name) => ({ name, model: "sonnet", body: `# ${name}` }),
      loadRulesFn: () => [],
      resolveAllowedToolsFn: () => ["Read"],
      createRunLogFn: async () => ({ append: async () => {}, close: async () => {} }),
      crossCheckVerdictFn: ({ verdict }) => verdict,
      readVerdictEntriesFn: async () => [],
      appendVerdictEntryFn: async () => {}
    });
    run = orchestrator.runCard("T-0001");
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1), { timeout: 5000 });

    await plannerEdits(path.join(tmpDir, "worktrees", "T-0001", "tasks"));
    await meanwhile();
    await endChild(0, 0);
  }

  const sent = () => hub.broadcast.mock.calls.map(([m]) => m).filter((m) => PLANNED.includes(m.id));

  it.each(["done", "retired"])("saves and sends nothing if the card to gate is %s by then, and says so", async (status) => {
    await planWhile(() => store.update("T-0003", { status }));
    await run;

    expect(await store.get("T-0004")).toBeNull();
    expect(await store.get("T-0002")).toMatchObject({ title: "Second" });
    expect(await store.get("T-0003")).toMatchObject({ status, requires_approval: false });
    expect(sent()).toEqual([]);
    expect(start).toHaveBeenCalledTimes(1);

    const own = await store.get("T-0001");
    expect(own.status).toBe("blocked");
    expect(own.body).toMatch(/planner changes refused: T-0003 was changed while the planner was working \(status\)/);
    expect(own.body).toMatch(/None of the planner's new cards or changes were saved/);
    expect(own.body).not.toMatch(/expected \{/);
  });

  it("saves all of it otherwise, and sends it only after everything is saved", async () => {
    let seen;
    await planWhile(async () => {
      hub.broadcast.mockImplementation((message) => {
        if (PLANNED.includes(message.id)) seen ??= store.list();
      });
    });
    await endChild(1, 1);
    await run;

    const saved = new Map((await seen).map((task) => [task.id, task]));
    expect(saved.get("T-0002")).toMatchObject({ title: "Renamed" });
    expect(saved.get("T-0003")).toMatchObject({ requires_approval: true });
    expect(saved.get("T-0004")).toMatchObject({ title: "New" });
    expect(sent().map(({ type, id }) => [type, id])).toEqual([
      ["added", "T-0004"],
      ["changed", "T-0002"],
      ["changed", "T-0003"]
    ]);
  });
});
