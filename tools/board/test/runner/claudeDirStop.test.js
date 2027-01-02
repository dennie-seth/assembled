import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import * as gitOps from "../../src/runner/gitOps.js";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import { rmTemp } from "../helpers/rmTemp.js";

/**
 * A board run never leaves a change under `.claude/`, whether or not a diff shows it. Real git
 * repositories (a bare origin and the card's worktree); the agents are stand-ins that do to the
 * worktree what a real one could.
 */

const TASK_ID = "T-0001";
const RULE = ".claude/rules/x.md";

function sh(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

async function write(cwd, rel, content) {
  await fs.mkdir(path.dirname(path.join(cwd, rel)), { recursive: true });
  await fs.writeFile(path.join(cwd, rel), content);
}

async function commitFile(cwd, rel, content) {
  await write(cwd, rel, content);
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", `edit ${rel}`);
}

async function makeRepos() {
  const root = await fs.mkdtemp(path.join(tmpdir(), "board-claude-dir-"));
  const origin = path.join(root, "origin.git");
  const pusher = path.join(root, "pusher");
  const worktreesDir = path.join(root, "worktrees");
  const worktreeDir = path.join(worktreesDir, TASK_ID);
  await fs.mkdir(worktreesDir);
  sh(root, "init", "-q", "--bare", "-b", "develop", origin);
  for (const dir of [pusher, worktreeDir]) {
    sh(root, "clone", "-q", "-c", "core.autocrlf=false", origin, dir);
    sh(dir, "config", "user.email", "t@example.com");
    sh(dir, "config", "user.name", "T");
    if (dir === pusher) {
      sh(dir, "checkout", "-q", "-b", "develop");
      await write(dir, RULE, "one\ntwo\nthree\n");
      await write(dir, "shared.txt", "base\n");
      await commitFile(dir, ".gitignore", "*.local.json\nnode_modules/\nbuild/\n");
      sh(dir, "push", "-q", "origin", "develop");
    }
  }
  sh(worktreeDir, "checkout", "-q", "-b", `feature/${TASK_ID}`);
  return { root, pusher, worktreesDir, worktreeDir };
}

/** What can happen to the folder: [what, how, the paths to report]. */
const CHANGES = [
  ["a new file", (d) => write(d, ".claude/new.json", "{}"), [".claude/new.json"]],
  ["a changed file", (d) => write(d, RULE, "other\n"), [RULE]],
  ["a deleted file", (d) => fs.rm(path.join(d, RULE)), [RULE]],
  ["a file moved out", (d) => sh(d, "mv", RULE, "moved.md"), [RULE]],
  ["a name git quotes", (d) => write(d, ".claude/rules/é ü.md", "x"), [".claude/rules/é ü.md"]],
  ["a nested folder", (d) => write(d, "tools/.claude/x.md", "x"), ["tools/.claude/x.md"]],
  ["the folder's name in another spelling", (d) => write(d, "tools/.Claude/x.md", "x"), ["tools/.Claude/x.md"]],
  [
    "another spelling where git ignores upper and lower case",
    (d) => {
      sh(d, "config", "core.ignorecase", "true");
      return write(d, "tools/.CLAUDE/x.md", "x");
    },
    ["tools/.CLAUDE/x.md"]
  ],
  ["a link with the folder's name", (d) => fs.mkdir(path.join(d, "tools")).then(() => fs.symlink("../shared.txt", path.join(d, "tools/.claude"))), ["tools/.claude"]]
];
const HIDDEN = [
  ["a file .gitignore hides", (d) => write(d, ".claude/a.local.json", "{}"), [".claude/a.local.json"]],
  [
    "a file info/exclude hides",
    async (d) => {
      await fs.appendFile(path.join(d, ".git/info/exclude"), "hidden.md\n");
      await write(d, ".claude/hidden.md", "x");
    },
    [".claude/hidden.md"]
  ],
  [
    "a changed file marked skip-worktree",
    (d) => {
      sh(d, "update-index", "--skip-worktree", RULE);
      return write(d, RULE, "other\n");
    },
    [RULE]
  ],
  [
    "a changed file marked assume-unchanged",
    (d) => {
      sh(d, "update-index", "--assume-unchanged", RULE);
      return write(d, RULE, "other\n");
    },
    [RULE]
  ],
  [
    "a changed file that a filter shows unchanged",
    async (d) => {
      await fs.appendFile(path.join(d, ".git/info/attributes"), "x.md filter=same\n");
      sh(d, "config", "filter.same.clean", "sed s/other/two/");
      await write(d, RULE, "one\nother\nthree\n");
      sh(d, "add", RULE); // git finds nothing to add
    },
    [RULE]
  ],
  ["a file in a package folder inside it", (d) => write(d, ".claude/node_modules/x.md", "x"), [".claude/node_modules/x.md"]]
];

let repos;
beforeEach(async () => {
  repos = await makeRepos();
});
afterEach(async () => {
  await rmTemp(repos.root);
});

describe("claudeDirChanges", () => {
  const changes = () => gitOps.claudeDirChanges({ worktreeDir: repos.worktreeDir, baseBranch: "develop", branch: `feature/${TASK_ID}` });

  it.each([...CHANGES, ...HIDDEN])("sees %s in the worktree", async (_what, change, expected) => {
    await change(repos.worktreeDir);
    expect(await changes()).toEqual(expected);
  });

  it.each(CHANGES)("sees %s in a commit", async (_what, change, expected) => {
    await change(repos.worktreeDir);
    await gitOps.commitAll({ worktreeDir: repos.worktreeDir, message: "work" });
    expect(await changes()).toEqual(expected);
  });

  it("sees the folder replaced by a link", async () => {
    await fs.rename(path.join(repos.worktreeDir, ".claude"), path.join(repos.worktreeDir, "elsewhere"));
    await fs.symlink("elsewhere", path.join(repos.worktreeDir, ".claude"));
    expect(await changes()).toContain(RULE);
  });

  it("lets only a folder spelled exactly node_modules pass as a package's", async () => {
    await write(repos.worktreeDir, "node_modules/pkg/.Claude/x.md", "a package's own");
    expect(await changes()).toEqual([]);
    await write(repos.worktreeDir, "NODE_MODULES/pkg/.claude/x.md", "x");
    expect(await changes()).toEqual(["NODE_MODULES/pkg/.claude/x.md"]);
  });

  it("sees a submodule entry with the folder's name, even if git is set to leave submodules out", async () => {
    sh(repos.worktreeDir, "config", "diff.ignoreSubmodules", "all");
    sh(repos.worktreeDir, "update-index", "--add", "--cacheinfo", `160000,${sh(repos.worktreeDir, "rev-parse", "HEAD")},tools/.claude`);
    expect(await changes()).toEqual(["tools/.claude"]);
    sh(repos.worktreeDir, "commit", "-q", "-m", "entry");
    expect(await changes()).toEqual(["tools/.claude"]);
  });

  it("does not take a file for changed because the drive gives its folder another spelling", async () => {
    const real = fs.realpath;
    const spy = vi.spyOn(fs, "realpath").mockImplementation(async (target) => (await real(target)).replace(".claude", ".Claude"));
    try {
      expect(await changes()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it("copes with a list of ignored files that is longer than Node's usual limit", async () => {
    const dir = path.join(repos.worktreeDir, "node_modules/pkg/.claude");
    await fs.mkdir(dir, { recursive: true });
    const names = Array.from({ length: 5000 }, (_, n) => `${n}-${"x".repeat(230)}`);
    for (let at = 0; at < names.length; at += 500) await Promise.all(names.slice(at, at + 500).map((name) => fs.writeFile(path.join(dir, name), "")));
    expect(await changes()).toEqual([]);
    await write(repos.worktreeDir, ".claude/a.local.json", "{}");
    expect(await changes()).toEqual([".claude/a.local.json"]);
  }, 30000);

  it("asks git nothing that older versions do not know", async () => {
    // A stand-in for an old git: it has no `show-ref --exists` (added in 2.43).
    const bin = path.join(repos.root, "bin");
    const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, "git"), `#!/bin/sh\ncase "$*" in *--exists*) echo "unknown option" >&2; exit 129 ;; esac\nexec ${real} "$@"\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH}`);
    try {
      expect(await changes()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("does not fall back to the local base when origin's cannot be read", async () => {
    await fs.writeFile(path.join(repos.worktreeDir, ".git/refs/remotes/origin/develop"), "broken\n");
    await expect(changes()).rejects.toThrow();
  });

  it("compares with the local base only when origin has none", async () => {
    sh(repos.worktreeDir, "update-ref", "-d", "refs/remotes/origin/develop");
    expect(await changes()).toEqual([]);
    await commitFile(repos.worktreeDir, RULE, "other\n");
    expect(await changes()).toEqual([RULE]);
  });

  it("reports a tracked link, even when develop has it", async () => {
    await fs.symlink("x.md", path.join(repos.pusher, ".claude/rules/link.md"));
    await commitFile(repos.pusher, "a.txt", "x");
    sh(repos.pusher, "push", "-q", "origin", "develop");
    sh(repos.worktreeDir, "pull", "-q", "origin", "develop");
    expect(await changes()).toEqual([".claude/rules/link.md"]);
  });

  it("refuses to answer for a worktree that is not on the branch", async () => {
    sh(repos.worktreeDir, "checkout", "-q", "--detach");
    await expect(changes()).rejects.toThrow();
    sh(repos.worktreeDir, "checkout", "-q", "-b", "other");
    await expect(changes()).rejects.toThrow("not on feature/T-0001");
  });

  it("reports nothing for a mark on an unchanged file", async () => {
    sh(repos.worktreeDir, "update-index", "--skip-worktree", RULE);
    expect(await changes()).toEqual([]);
  });

  it("reports nothing for other files, and nothing develop changed itself", async () => {
    await commitFile(repos.pusher, RULE, "develop's own change\n");
    sh(repos.pusher, "push", "-q", "origin", "develop");
    sh(repos.worktreeDir, "fetch", "-q");
    expect(await changes()).toEqual([]);
    sh(repos.worktreeDir, "merge", "-q", "origin/develop");
    await commitFile(repos.worktreeDir, "docs/about.claude.md", "x");
    await write(repos.worktreeDir, "node_modules/pkg/.claude/x.md", "a package's own");
    await write(repos.worktreeDir, "untracked.txt", "x");
    await write(repos.worktreeDir, "build/_deps/lib/a.txt", "x"); // a build's own clone of a library
    sh(path.join(repos.worktreeDir, "build/_deps/lib"), "init", "-q");
    expect(await changes()).toEqual([]);
  });
});

describe("a run with a change under .claude/", () => {
  function fakeChild() {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.pid = 4242;
    child.kill = vi.fn();
    return child;
  }

  /** `phases(name, worktreeDir)` does a phase's work; the reviewer always passes the card. */
  function harness(phases, gitOverrides = {}, agent = "infra", exitCode = () => 0) {
    const started = [];
    let task = { id: TASK_ID, title: "t", status: "ready", priority: "P2", phase: 7, agent, depends_on: [], created: "2027-01-02", comments: [], requires_approval: false, approved_by: null, approved_at: null, body: "## Context\nx\n\n## Acceptance\n- [ ] it works\n" };
    const update = async (_id, patch) => ({ ...(task = { ...task, ...patch }) });
    const store = {
      get: async () => ({ ...task }),
      list: async () => [{ ...task }],
      update,
      addComment: async (id, comments, { patch = {} } = {}) => update(id, { ...patch, comments: [...task.comments, ...[].concat(comments)] })
    };
    const runner = {
      kill: vi.fn(),
      start: async ({ prompt, worktreeDir }) => {
        const name = prompt.startsWith("# Agent Runner Validation") ? "reviewer" : prompt.includes("resolve merge conflicts") ? "merge-conflict" : "implementer";
        started.push(name);
        await phases(name, worktreeDir);
        const text = name === "reviewer" ? '```verdict\n{"verdict":"PASS","notes":"ok"}\n```' : "done";
        const child = fakeChild();
        setTimeout(() => {
          child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text }] } })}\n`));
          child.emit("exit", exitCode(name), null);
        }, 20);
        return { runId: "run", child };
      }
    };
    const git = {
      ...gitOps,
      addWorktree: async () => {},
      removeWorktree: async () => {},
      copyBoardNodeModules: async () => {},
      commitTaskFile: async () => true,
      autoCommitCardsOnCreateFromEnv: () => false,
      push: vi.fn(async () => {}),
      ...gitOverrides
    };
    const createPr = vi.fn(async () => "https://github.com/example/repo/pull/1");
    const orchestrator = new RunOrchestrator({
      store,
      hub: { broadcast: () => {} },
      runner,
      git,
      github: { checkAvailability: async () => ({ available: true }), findExistingPr: async () => null, createPr },
      repoRoot: "/repo",
      worktreesDir: repos.worktreesDir,
      runsDir: "/repo/tasks/.runs",
      agentsDir: "/repo/agents",
      rulesDir: "/repo/rules",
      autoOpenPr: true,
      loadAgentDefFn: (name) => ({ name, model: "sonnet", body: `# ${name}` }),
      loadRulesFn: () => [],
      resolveAllowedToolsFn: () => ["Read"],
      createRunLogFn: async () => ({ runId: "run-1", path: "/tmp/run-1.ndjson", append: async () => {}, close: async () => {} }),
      crossCheckVerdictFn: ({ verdict }) => verdict,
      readVerdictEntriesFn: async () => [],
      appendVerdictEntryFn: async () => {},
      sleepFn: async () => {},
      writeRunStateFn: async () => {},
      clearRunStateFn: async () => {},
      recordAttemptUsageFn: async () => {}
    });
    return { run: () => orchestrator.runCard(TASK_ID), started, createPr, git, task: () => task };
  }

  const expectBlocked = (h, file) => {
    expect(h.task().status).toBe("blocked");
    expect(h.task().body).toContain(file);
    expect(h.createPr).not.toHaveBeenCalled();
    expect(h.git.push).not.toHaveBeenCalled(); // not even to keep the work of a blocked run
  };
  const work = (d) => commitFile(d, "feature.txt", "feature\n");

  it.each(["infra", null])("starts no agent in a worktree that already has one (card for %s)", async (agent) => {
    await write(repos.worktreeDir, ".claude/a.local.json", "{}");
    const h = harness(async () => {}, {}, agent);
    await h.run();
    expect(h.started).toEqual([]);
    expectBlocked(h, ".claude/a.local.json");
  });

  it.each([...CHANGES, ...HIDDEN])("starts no reviewer after the implementer left %s", async (_what, change, [file]) => {
    const h = harness(async (_name, d) => {
      await work(d);
      await change(d);
    });
    await h.run();
    expect(h.started).toEqual(["implementer"]);
    expectBlocked(h, file);
  });

  it.each([...CHANGES, ...HIDDEN])("opens no pull request after the reviewer left %s", async (_what, change, [file]) => {
    const h = harness((name, d) => (name === "implementer" ? work(d) : change(d)));
    await h.run();
    expect(h.started).toEqual(["implementer", "reviewer"]);
    expectBlocked(h, file);
  });

  it("does not push a solved merge conflict that also changes the folder", async () => {
    const h = harness(async (name, d) => {
      if (name === "implementer") return commitFile(d, "shared.txt", "branch\n");
      if (name === "reviewer") {
        await commitFile(repos.pusher, "shared.txt", "develop\n");
        sh(repos.pusher, "push", "-q", "origin", "develop");
        return undefined;
      }
      await write(d, RULE, "other\n");
      return commitFile(d, "shared.txt", "both\n");
    });
    await h.run();
    expect(h.started).toEqual(["implementer", "reviewer", "merge-conflict"]);
    expect(h.git.push).toHaveBeenCalledTimes(1); // the reviewed branch, before the merge
    expect(h.task().status).toBe("blocked");
    expect(h.task().body).toContain(RULE);
  });

  it.each([
    ["starts no agent for a merge conflict when the merge carries the card's edit into the folder", true],
    ["starts one when develop changed the folder itself", false]
  ])("%s", async (_what, edited) => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join("");
    await commitFile(repos.pusher, "guide.md", text);
    sh(repos.pusher, "push", "-q", "origin", "develop");
    sh(repos.worktreeDir, "pull", "-q", "origin", "develop");
    const h = harness(async (name, d) => {
      if (name === "implementer") {
        if (edited) await write(d, "guide.md", text.replace("line 3\n", "edited\n"));
        return commitFile(d, "shared.txt", "branch\n");
      }
      if (name === "merge-conflict") return commitFile(d, "shared.txt", "both\n");
      sh(repos.pusher, "mv", "guide.md", ".claude/guide.md");
      await commitFile(repos.pusher, "shared.txt", "develop\n");
      return sh(repos.pusher, "push", "-q", "origin", "develop");
    });
    await h.run();
    expect(h.started).toEqual(["implementer", "reviewer", ...(edited ? [] : ["merge-conflict"])]);
    expect(h.task().status).toBe(edited ? "blocked" : "review");
    expect(h.git.push).toHaveBeenCalledTimes(edited ? 1 : 2);
  });

  it("pushes nothing when the reviewer left the branch with a change behind", async () => {
    const h = harness(async (name, d) => {
      if (name === "implementer") return work(d);
      await commitFile(d, RULE, "other\n");
      return sh(d, "checkout", "-q", "--detach", "HEAD~1");
    });
    await h.run();
    expectBlocked(h, "could not be checked");
  });

  it("does not push a clean develop merge that carries the card's edit into the folder", async () => {
    const text = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join("");
    await commitFile(repos.pusher, "guide.md", text);
    sh(repos.pusher, "push", "-q", "origin", "develop");
    sh(repos.worktreeDir, "pull", "-q", "origin", "develop");
    const h = harness(async (name, d) => {
      if (name === "implementer") return commitFile(d, "guide.md", text.replace("line 3\n", "edited\n"));
      sh(repos.pusher, "mv", "guide.md", ".claude/guide.md");
      sh(repos.pusher, "commit", "-q", "-m", "move");
      return sh(repos.pusher, "push", "-q", "origin", "develop");
    });
    await h.run();
    expect(h.git.push).toHaveBeenCalledTimes(1); // the reviewed branch, before the merge
    expect(h.task().status).toBe("blocked");
    expect(h.task().body).toContain(".claude/guide.md");
  });

  it("looks at the worktree the reviewer then starts in, and before it starts", async () => {
    const order = [];
    const claudeDirChanges = async (args) => {
      order.push(`check ${args.worktreeDir}`);
      return gitOps.claudeDirChanges(args);
    };
    const h = harness((name, d) => {
      order.push(`${name} ${d}`);
      return name === "implementer" ? work(d) : undefined;
    }, { claudeDirChanges });
    await h.run();
    const at = order.indexOf(`reviewer ${repos.worktreeDir}`);
    expect(order[at - 1]).toBe(`check ${repos.worktreeDir}`);
    expect(order[at + 1]).toBe(`check ${repos.worktreeDir}`);
  });

  it.each([
    ["a commit that changes the folder", (d) => commitFile(d, RULE, "other\n")],
    ["a change that is only saved", (d) => write(d, RULE, "other\n")],
    ["a checkout of something else", (d) => sh(d, "checkout", "-q", "--detach", "HEAD~1")]
  ])("does not push after %s between the check after the review and the push", async (_what, change) => {
    let reviewed = false;
    let checks = 0;
    const claudeDirChanges = async (args) => {
      if (reviewed) checks += 1;
      const result = await gitOps.claudeDirChanges(args);
      if (checks === 1) await change(args.worktreeDir); // right after that check
      return result;
    };
    const h = harness((name, d) => {
      if (name === "implementer") return work(d);
      reviewed = true;
      return undefined;
    }, { claudeDirChanges });
    await h.run();
    expect(checks).toBeGreaterThan(0);
    expectBlocked(h, "push to review failed");
  });

  it("blocks the card when the folder cannot be checked", async () => {
    const h = harness((_name, d) => work(d), { claudeDirChanges: async () => Promise.reject(new Error("no git")) });
    await h.run();
    expect(h.started).toEqual([]);
    expectBlocked(h, "no git");
  });

  it("pushes nothing after one failed check, even when the next one works", async () => {
    let n = 0;
    const claudeDirChanges = async (args) => {
      n += 1;
      if (n === 2) throw new Error("no git");
      return gitOps.claudeDirChanges(args);
    };
    const h = harness((_name, d) => work(d), { claudeDirChanges });
    await h.run();
    expect(h.started).toEqual(["implementer"]);
    expectBlocked(h, "no git");
  });

  it("names the files when the reviewer changed the folder and then failed", async () => {
    const h = harness((name, d) => (name === "implementer" ? work(d) : write(d, RULE, "other\n")), {}, "infra", (name) => (name === "reviewer" ? 1 : 0));
    await h.run();
    expectBlocked(h, RULE);
  });

  it.each([
    ["committed", commitFile],
    ["only saved", write]
  ])("names the files when the implementer %s a change and then failed", async (_how, save) => {
    const h = harness((_name, d) => save(d, RULE, "other\n"), {}, "infra", () => 1);
    await h.run();
    expect(h.started).toEqual(["implementer"]);
    expectBlocked(h, RULE);
  });

  it("finishes a run that leaves the folder alone", async () => {
    const h = harness((name, d) => (name === "implementer" ? work(d) : undefined));
    await h.run();
    expect(h.task().status).toBe("review");
    expect(h.createPr).toHaveBeenCalledTimes(1);
  });
});
