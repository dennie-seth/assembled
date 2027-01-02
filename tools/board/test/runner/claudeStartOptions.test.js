import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import * as gitOps from "../../src/runner/gitOps.js";
import { ClaudeCliRunner } from "../../src/runner/claudeCliRunner.js";
import { resolveAllowedTools } from "../../src/runner/toolAllowlist.js";
import { RunOrchestrator } from "../../src/runner/runOrchestrator.js";
import { rmTemp } from "../helpers/rmTemp.js";

/**
 * A run loads only what the project itself brings, in every phase: not the user's own settings and
 * plugins, and not the connectors of the user's account. Real runner and git; only the program it
 * starts is a stand-in.
 */

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
const AGENTS = path.resolve(SRC, "../../..", ".claude", "agents");
const TASK_ID = "T-0001";
const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commitFile = async (cwd, name, content) => {
  await fs.writeFile(path.join(cwd, name), content);
  sh(cwd, "add", "-A");
  sh(cwd, "commit", "-q", "-m", name);
};

let root, pusher, worktreesDir, worktreeDir;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "board-start-options-"));
  [pusher, worktreesDir] = [path.join(root, "pusher"), path.join(root, "worktrees")];
  worktreeDir = path.join(worktreesDir, TASK_ID);
  await fs.mkdir(worktreesDir);
  sh(root, "init", "-q", "--bare", "-b", "develop", "origin.git");
  for (const dir of [pusher, worktreeDir]) {
    sh(root, "clone", "-q", "origin.git", dir);
    sh(dir, "config", "user.email", "t@example.com");
    sh(dir, "config", "user.name", "T");
    if (dir === worktreeDir) continue;
    sh(dir, "checkout", "-q", "-b", "develop");
    await commitFile(dir, "shared.txt", "base\n");
    sh(dir, "push", "-q", "origin", "develop");
  }
  sh(worktreeDir, "checkout", "-q", "-b", `feature/${TASK_ID}`);
});
afterEach(() => rmTemp(root));

/** Runs an unassigned card through all four phases; returns [phase, command line] of each start. */
async function runAllPhases() {
  const starts = [];
  const spawnFn = (command, args) => {
    const child = new EventEmitter();
    Object.assign(child, { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: undefined, exitCode: null, kill: vi.fn() });
    let prompt = "";
    child.stdin = Object.assign(new EventEmitter(), {
      write: (text) => void (prompt += text),
      end: async (text = "") => {
        prompt += text;
        const phase = prompt.startsWith("# Agent Runner Validation") ? "reviewer" : prompt.includes("resolve merge conflicts") ? "merge-conflict" : starts.length === 0 ? "planner" : "implementer";
        starts.push([phase, [command, ...args]]);
        if (phase === "implementer") await commitFile(worktreeDir, "shared.txt", "branch\n");
        if (phase === "merge-conflict") await commitFile(worktreeDir, "shared.txt", "both\n");
        if (phase === "reviewer") {
          await commitFile(pusher, "shared.txt", "develop\n");
          sh(pusher, "push", "-q", "origin", "develop");
        }
        const answer = phase === "reviewer" ? '```verdict\n{"verdict":"PASS","notes":"ok"}\n```' : "done";
        child.stdout.emit("data", Buffer.from(`${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: answer }] } })}\n`));
        child.exitCode = 0;
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      }
    });
    return child;
  };
  let task = { id: TASK_ID, title: "t", status: "ready", priority: "P2", phase: 7, agent: null, depends_on: [], created: "2027-01-02", comments: [], requires_approval: false, approved_by: null, approved_at: null, body: "## Context\nx\n\n## Acceptance\n- [ ] it works\n" };
  const update = async (_id, patch) => ({ ...(task = { ...task, ...patch }) });
  const orchestrator = new RunOrchestrator({
    store: { get: async () => ({ ...task }), list: async () => [{ ...task }], update, addComment: async (id, comments, { patch = {} } = {}) => update(id, { ...patch, comments: [...task.comments, ...[].concat(comments)] }) },
    hub: { broadcast: () => {} },
    runner: new ClaudeCliRunner({ spawnFn, hostEnv: {}, scopeAvailable: () => true }),
    git: { ...gitOps, addWorktree: async () => {}, removeWorktree: async () => {}, copyBoardNodeModules: async () => {}, commitTaskFile: async () => true, autoCommitCardsOnCreateFromEnv: () => false },
    github: { checkAvailability: async () => ({ available: true }), findExistingPr: async () => null, createPr: async () => "https://github.com/example/repo/pull/1" },
    repoRoot: root,
    worktreesDir,
    runsDir: path.join(root, "runs"),
    agentsDir: AGENTS,
    rulesDir: path.join(root, "rules"),
    autoOpenPr: true,
    loadRulesFn: () => [],
    createRunLogFn: async () => ({ runId: "run-1", path: path.join(root, "run-1.ndjson"), append: async () => {}, close: async () => {} }),
    crossCheckVerdictFn: ({ verdict }) => verdict,
    readVerdictEntriesFn: async () => [],
    appendVerdictEntryFn: async () => {},
    sleepFn: async () => {},
    writeRunStateFn: async () => {},
    clearRunStateFn: async () => {},
    recordAttemptUsageFn: async () => {}
  });
  await orchestrator.runCard(TASK_ID);
  return { starts, task };
}

describe("how the board starts claude", () => {
  it("leaves out the user's own settings, plugins and connectors in every phase, and keeps what a run needs", async () => {
    const { starts, task } = await runAllPhases();
    expect(starts.map(([phase]) => phase), task.body).toEqual(["planner", "implementer", "reviewer", "merge-conflict"]);
    for (const [phase, line] of starts) {
      const after = (flag) => line[line.indexOf(flag) + 1];
      expect(after("--setting-sources"), phase).toBe("project");
      expect(line, phase).toContain("--strict-mcp-config");
      expect(line, phase).not.toContain("--mcp-config");
      // unchanged: the guard for shell commands, the list of tools, no other mode, the memory limit
      expect(JSON.parse(after("--settings")).hooks.PreToolUse[0].hooks[0].command, phase).toContain("claudeDirBashHook.js");
      expect(after("--allowedTools"), phase).toContain("Read");
      // only what the phase's agent has in its own file, and the two tools for all
      const own = after("--allowedTools").match(/\b(Read|Write|Edit|Grep|Glob|Bash)\b(?=\(| |$)/g);
      expect(after("--tools").split(",").sort(), phase).toEqual([...new Set([...own, "Skill", "TaskStop"])].sort());
      expect(line.filter((arg) => /permission/i.test(arg)), phase).toEqual([]);
      expect(line[0], phase).toBe("systemd-run");
      expect(line.some((arg) => arg.startsWith("--property=MemoryMax=")), phase).toBe(true);
    }
  });

  it("gives no agent a tool other than the six for files and commands", async () => {
    for (const name of await fs.readdir(AGENTS)) {
      const tools = resolveAllowedTools(name.replace(/\.md$/, ""), { agentsDir: AGENTS }).map((tool) => tool.split("(")[0].trim());
      // A new name here needs a look first: does claude run it without asking, and what does it reach?
      expect(tools.filter((tool) => !["Read", "Write", "Edit", "Grep", "Glob", "Bash"].includes(tool)), name).toEqual([]);
    }
  });

  it("starts claude in one place only", async () => {
    const files = (await fs.readdir(SRC, { recursive: true })).filter((name) => name.endsWith(".js"));
    const naming = [];
    for (const name of files) {
      const code = (await fs.readFile(path.join(SRC, name), "utf8")).replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "");
      if (/(["'`])claude(\s[^"'`]*)?\1/.test(code)) naming.push(name);
    }
    expect(naming).toEqual(["runner/claudeCliRunner.js", "runner/liveRunGuard.js"]); // the second only looks for running ones
  });

  it("gives no agent a connector", async () => {
    const agents = (await fs.readdir(AGENTS)).map((name) => name.replace(/\.md$/, ""));
    expect(agents.length).toBeGreaterThan(5);
    for (const agent of agents) {
      expect(resolveAllowedTools(agent, { agentsDir: AGENTS }).filter((tool) => /mcp__|^\*$/i.test(tool)), agent).toEqual([]);
    }
  });
});
