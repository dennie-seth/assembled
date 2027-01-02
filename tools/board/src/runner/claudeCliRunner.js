import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stopRunScope, isScopeActive, scopeUnitName } from "./runScope.js";
import { AgentRunner } from "./agentRunner.js";
import { DEFAULT_KILL_ESCALATION_MS } from "./runState.js";

/**
 * T-0411: absolute path to the PreToolUse hook that denies a Bash command writing under
 * `.claude/` (see claudeDirBashGuard.js's header for why Bash needs its own check -- the CLI's
 * built-in sensitive-file protection only covers Edit/Write). Resolved relative to this module's
 * own location, not `process.cwd()` or a card's worktree, so it's correct regardless of where the
 * board process or a spawned child happens to be running from.
 */
export const CLAUDE_DIR_BASH_HOOK_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../scripts/claudeDirBashHook.js"
);

/**
 * The `--settings` JSON every invocation carries, registering `CLAUDE_DIR_BASH_HOOK_PATH` as a
 * `PreToolUse` hook for `Bash`. Passed inline on the CLI invocation, never written to
 * `.claude/settings.json` -- that file (and everything else under `.claude/`) stays off limits to
 * every agent, this card included (T-0374/T-0411's own "do not" section). `--settings` accepting a
 * literal JSON string on argv is what makes that possible: the hook is registered without ever
 * touching a file under `.claude/` at all.
 */
function buildClaudeDirBashHookSettings() {
  return JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [{ type: "command", command: `node "${CLAUDE_DIR_BASH_HOOK_PATH}"` }]
        }
      ]
    }
  });
}

// BOARD_TASK_STORE/BOARD_DB_PATH MUST be included: without them, a child `claude` CLI process
// (and the reviewer/implementer scripts it runs via its own Bash tool -- checkDeliverable.js,
// checkPlannerDiffGuard.js, validateBacklog.js) always falls back to `fs` mode, resolving
// attachments/tasks from `tasks/*.md` instead of the live SQLite store the parent board process
// is actually running in `BOARD_TASK_STORE=db` mode. That gap made #225's DB-mode attachment
// gate false-FAIL every real db-mode artifact card (T-0213/T-0214) with "no attachments
// recorded" even though the files were attached in the DB -- see docs/design/cards-to-database.md.
export const DEFAULT_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TERM",
  "TZ",
  "BOARD_TASK_STORE",
  "BOARD_DB_PATH"
];

/**
 * T-0486: the only variables added to a child's env, and only when it is started through
 * `systemd-run --user`: that is how it finds the user's systemd instance. Nothing else is added.
 */
export const SYSTEMD_RUN_ENV_KEYS = ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];

export const DEFAULT_RUN_MEMORY_MAX = "20G";

/** T-0486: how much of a child's stderr is kept (the last bytes), to name a scope start failure. */
export const STDERR_TAIL_BYTES = 8192;

/** T-0486: what `systemd-run` writes when it cannot create the transient scope. */
export const SCOPE_START_FAILURE_MARKER = "Failed to start transient scope unit";

/**
 * systemd byte sizes (suffix K/M/G/T) or a percentage of physical memory. Zero in any unit and a
 * percentage above 100 are malformed: a zero limit kills every run at once, over 100% is no limit.
 */
function isValidMemoryMax(value) {
  const percent = /^(\d{1,3})%$/.exec(value);
  if (percent) return Number(percent[1]) > 0 && Number(percent[1]) <= 100;
  const size = /^(\d+)[KMGT]?$/i.exec(value);
  return Boolean(size) && Number(size[1]) > 0;
}

/**
 * Whether `pgid` may be used as a group number: a whole number above 1. kill(-0) is the board's
 * own group and kill(-1) is every process of the user, so neither is ever a run's group.
 */
function isGroupNumber(pgid) {
  return Number.isInteger(pgid) && pgid > 1;
}

/** Whether any process of group `pgid` is still alive (EPERM still means it exists). */
function groupAlive(pgid) {
  if (!isGroupNumber(pgid)) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean(err) && err.code === "EPERM";
  }
}

/**
 * Default probe: is `systemd-run` on PATH and is there a user session to talk to? Pure file
 * checks, no process is spawned.
 */
function defaultScopeAvailable(hostEnv, command = "systemd-run") {
  const runtimeDir = hostEnv.XDG_RUNTIME_DIR;
  if (!runtimeDir) return false;
  if (!fs.existsSync(path.join(runtimeDir, "systemd", "private")) && !fs.existsSync(path.join(runtimeDir, "bus"))) {
    return false;
  }
  if (command.includes("/")) return fs.existsSync(command);
  return String(hostEnv.PATH || "")
    .split(":")
    .filter(Boolean)
    .some((dir) => {
      try {
        fs.accessSync(path.join(dir, command), fs.constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });
}

/**
 * Validates a `--model` value before it reaches argv. Accepts Claude Code's
 * short aliases (sonnet/opus/haiku/fable) and full model strings (e.g.
 * "claude-sonnet-5", "claude-opus-4-1-20250805", or a Bedrock-style
 * "us.anthropic.claude-3-5-sonnet-...:0" id) -- deliberately not an
 * exhaustive allowlist, since new model names ship independently of this
 * repo. Rejects non-strings (malformed frontmatter, e.g. a YAML mapping),
 * blank/whitespace-only values, embedded whitespace, and anything starting
 * with "-" (which argv would otherwise parse as a CLI flag). Returns
 * `undefined` unchanged so "no model configured" stays silent.
 */
function validateModel(model) {
  if (model === undefined || model === null) {
    return undefined;
  }
  if (typeof model !== "string") {
    throw new Error(`ClaudeCliRunner: model must be a string, got ${JSON.stringify(model)}`);
  }
  const trimmed = model.trim();
  if (trimmed.length === 0) {
    throw new Error("ClaudeCliRunner: model must not be blank");
  }
  if (/\s/.test(trimmed)) {
    throw new Error(`ClaudeCliRunner: model "${trimmed}" must not contain whitespace`);
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`ClaudeCliRunner: model "${trimmed}" looks like a CLI flag, not a model name`);
  }
  return trimmed;
}

/** For every agent: loading a skill of the project, and ending a command it started in the background. */
const TOOLS_FOR_ALL = ["Skill", "TaskStop"];

/**
 * The built-in tools that exist for a run at all: those its agent's file names, and the two above.
 * `--allowedTools` only decides what runs without asking, and claude does not ask for every tool.
 * So this is a list of what stays: a tool that a later version of claude brings is not there.
 */
function availableTools(allowedTools) {
  return [...new Set([...allowedTools.map((tool) => tool.split("(")[0].trim()), ...TOOLS_FOR_ALL])].filter(Boolean);
}

/**
 * Spawns the headless Claude CLI (`claude -p --output-format stream-json`)
 * per card run. Argv construction and env isolation are pure (buildInvocation);
 * start()/kill() are the only methods that touch the injected spawnFn.
 */
export class ClaudeCliRunner extends AgentRunner {
  constructor({
    spawnFn = nodeSpawn,
    command = "claude",
    envAllowlist = DEFAULT_ENV_ALLOWLIST,
    extraEnv = {},
    model,
    hostEnv = process.env,
    systemdRunCommand = "systemd-run",
    scopeAvailable,
    groupGraceMs = DEFAULT_KILL_ESCALATION_MS,
    stopScope = stopRunScope,
    scopeActive = isScopeActive,
    logger = console
  } = {}) {
    super();
    this.spawnFn = spawnFn;
    this.command = command;
    this.envAllowlist = envAllowlist;
    this.extraEnv = extraEnv;
    this.model = model;
    this.hostEnv = hostEnv;
    this.systemdRunCommand = systemdRunCommand;
    this.scopeAvailable = scopeAvailable ?? (() => defaultScopeAvailable(this.hostEnv, this.systemdRunCommand));
    this.logger = logger;
    this.groupGraceMs = groupGraceMs;
    // A call that throws counts as a failed one, so no cleanup and no stop is cut short by it.
    this.stopScope = async (...args) => {
      try {
        return await stopScope(...args);
      } catch (error) {
        return { state: "failed", error };
      }
    };
    this.scopeActive = async (...args) => {
      try {
        return await scopeActive(...args);
      } catch {
        return null;
      }
    };
    this.activeChildren = new Set();
    // child -> its target { runId, pgid, unit, gone }: the one place that remembers "this run's
    // processes are gone". kill(), _endGroup() and _haltAtLimit() all read and set `gone`.
    this.targets = new WeakMap();
    // key (scope unit, else pgid) -> promise, for runs whose leader exited while members lived on.
    // An entry exists only while that run is being ended and is dropped once gone.
    this.endingGroups = new Map();
    this.endingTargets = new Map();
    // Pending waits of _endGroup and SIGKILL timers of kill(): stopAll() cancels them at its limit.
    this.sleepers = new Set();
    this.escalationTimers = new Map(); // timer -> the target it is for
    // How stopAll() ended: `halted` at its time limit, `finished` with nothing left or all ended in
    // time. Everything that waits or signals asks `stopped`, which is either of the two.
    this.halted = false;
    this.finished = false;
    // The stopAll() under way, if any: a second call joins it.
    this.stopping = null;
    this.closing = false;
    this._memoryPlan = null;
  }

  /**
   * T-0486: decided once per runner (and warned about once): the memory limit to apply, or null
   * for "start the child exactly as before".
   */
  memoryPlan() {
    if (this._memoryPlan) return this._memoryPlan;
    const raw = this.hostEnv.BOARD_RUN_MEMORY_MAX;
    let limit = DEFAULT_RUN_MEMORY_MAX;
    let plan;
    if (typeof raw === "string" && raw.trim().toLowerCase() === "off") {
      plan = { limit: null };
    } else {
      if (raw !== undefined && raw !== "") {
        const value = String(raw).trim();
        if (isValidMemoryMax(value)) {
          limit = value;
        } else {
          this.logger.warn(
            `ClaudeCliRunner: BOARD_RUN_MEMORY_MAX="${raw}" is not a size like 20G, 512M or 50%; using ${DEFAULT_RUN_MEMORY_MAX}`
          );
        }
      }
      if (this.scopeAvailable()) {
        plan = { limit };
      } else {
        this.logger.warn(
          "ClaudeCliRunner: systemd-run or a systemd user session is unavailable; agent runs have no memory limit"
        );
        plan = { limit: null };
      }
    }
    this._memoryPlan = plan;
    return plan;
  }

  buildEnv() {
    const env = {};
    for (const key of this.envAllowlist) {
      if (this.hostEnv[key] !== undefined) {
        env[key] = this.hostEnv[key];
      }
    }
    return { ...env, ...this.extraEnv };
  }

  buildScopedEnv(env) {
    for (const key of SYSTEMD_RUN_ENV_KEYS) {
      if (this.hostEnv[key] !== undefined && env[key] === undefined) {
        env[key] = this.hostEnv[key];
      }
    }
    return env;
  }

  buildInvocation({ task, prompt, allowedTools, worktreeDir, model, boardRunId }) {
    if (!task || typeof task.id !== "string" || task.id.length === 0) {
      throw new Error("ClaudeCliRunner requires a task with an id");
    }
    if (typeof prompt !== "string" || prompt.length === 0) {
      throw new Error("ClaudeCliRunner requires a non-empty prompt");
    }
    if (!Array.isArray(allowedTools)) {
      throw new Error("ClaudeCliRunner requires allowedTools to be an array");
    }
    if (typeof worktreeDir !== "string" || worktreeDir.length === 0) {
      throw new Error("ClaudeCliRunner requires a worktreeDir to isolate the run");
    }

    // --allowedTools also grows with an agent's grants and stays in argv (T-0291 asked that
    // this be accounted for, not necessarily moved): unlike the body, its size is bounded by
    // the grant list a human writes into an agent's `.claude/agents/*.md`, which in practice
    // stays well under a kilobyte -- nothing observed anywhere near MAX_ARG_STRLEN. The body
    // is what's unbounded (it's a whole card, including run history and amendments), which is
    // why it's the one moved off argv entirely below.
    const args = [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--allowedTools",
      allowedTools.join(" "),
      "--tools",
      availableTools(allowedTools).join(","),
      // Only what the project itself brings: without these two, claude also loads the user's own
      // instructions, settings and plugins, CLAUDE.local.md, and the connectors of the user's account.
      "--setting-sources",
      "project",
      "--strict-mcp-config",
      "--settings",
      buildClaudeDirBashHookSettings()
    ];
    const resolvedModel = validateModel(model ?? this.model);
    if (resolvedModel) {
      args.push("--model", resolvedModel);
    }
    // The prompt is deliberately never an argv element (T-0291): a card body embeds the
    // whole task, and Linux caps a single argv string at MAX_ARG_STRLEN (~128 KiB) --
    // T-0243's ~54 KB body, once wrapped in the agent/rules preamble, crossed it and
    // crashed the run with `spawn E2BIG` *after* the reviewer had already PASSed. `claude -p`
    // with no positional prompt reads it from stdin instead (its own streamed-input path,
    // `--input-format text` by default) -- see start(), which writes it there. That removes
    // the ceiling entirely rather than raising it, unlike routing it through an env var
    // (env has its own, larger but still finite limit).
    const env = this.buildEnv();
    // T-0396: the board's own run id (createRunLog's `runId`, the same id `tasks/.runs/<id>.jsonl`
    // is named after) -- set only when the caller actually has one, never as an empty-string
    // placeholder, so a generation helper invoked outside a board run (by hand, or from a test)
    // sees BOARD_RUN_ID simply absent from its environment and degrades to its own no-run-id path.
    if (typeof boardRunId === "string" && boardRunId.length > 0) {
      env.BOARD_RUN_ID = boardRunId;
    }

    const { limit } = this.memoryPlan();
    if (limit) {
      // T-0486: own memory-limited scope per child, so one run's OOM kill cannot take the board's
      // unit down (OOMPolicy=stop). `systemd-run --scope` execs the command in place: same pid,
      // so detached/process-group handling and the recorded pid are unchanged. T-0527: a unique
      // --unit per run, known before `claude` starts, so the run can be stopped through its scope.
      const scopeUnit = scopeUnitName(task.id);
      return {
        command: this.systemdRunCommand,
        scopeUnit,
        args: [
          "--user",
          "--scope",
          "--quiet",
          "--collect",
          `--unit=${scopeUnit}`,
          `--property=MemoryMax=${limit}`,
          "--property=OOMPolicy=continue",
          // Only systemd-run needs the user session; `env` replaces itself (same pid) and the
          // agent and its tools never see these two variables.
          "env",
          ...SYSTEMD_RUN_ENV_KEYS.flatMap((key) => ["-u", key]),
          this.command,
          ...args
        ],
        cwd: worktreeDir,
        env: this.buildScopedEnv(env),
        prompt
      };
    }

    return {
      command: this.command,
      args,
      cwd: worktreeDir,
      env,
      prompt
    };
  }

  async start({ task, prompt, allowedTools, worktreeDir, model, boardRunId }) {
    const invocation = this.buildInvocation({ task, prompt, allowedTools, worktreeDir, model, boardRunId });
    if (this.closing) {
      // Shutting down: no new agent child, not even a reviewer after an implementer that just ended.
      return {
        runId: task.id,
        child: null,
        invocation,
        spawnError: new Error("the board is shutting down; no new agent run can start")
      };
    }
    let child;
    try {
      child = this.spawnFn(invocation.command, invocation.args, {
        cwd: invocation.cwd,
        env: invocation.env,
        // Detached so kill() can target the whole process group (-pid), not just this
        // one process -- a headless `claude -p` run may spawn its own Bash-tool
        // children, and a plain child.kill() would leave those orphaned on cancel.
        detached: true,
        // stdin now carries the prompt itself (see buildInvocation's docstring) -- 'pipe'
        // so start() has somewhere to write it, always followed by an explicit end() below
        // so the CLI's own stdin read never blocks waiting for more than was sent.
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (err) {
      // A handful of spawn failures -- E2BIG chief among them (confirmed: on this platform
      // Node's child_process.spawn throws it synchronously, not as an async 'error' event) --
      // surface directly out of the spawnFn() call instead of via the child's 'error' event
      // the try below already handles. Left uncaught, this unwinds straight out of
      // runOrchestrator's _runPhase -> _syncBranchWithDevelop -> _handlePass, discarding an
      // already-successful PASS and PR that had nothing to do with this failure (T-0243).
      // Returning the same {runId, child: null, invocation, spawnError} shape the async path
      // produces means every caller already knows how to handle this without a new code path.
      return { runId: task.id, child: null, invocation, spawnError: err };
    }
    const run = { runId: task.id, child, invocation, spawnError: null };
    const target = {
      runId: task.id,
      pgid: child && isGroupNumber(child.pid) ? child.pid : null,
      unit: invocation.scopeUnit ?? null,
      child: child && typeof child === "object" ? child : null,
      gone: false,
      killed: false, // a SIGKILL has reached its scope
      logged: false
    };
    if (target.pgid !== null) {
      // The new child got this number, so an older run's group that had it is gone: its cleanup
      // must not signal the new run's group.
      const older = this.endingTargets.get(target.pgid);
      if (older) {
        older.gone = true;
        this.endingGroups.delete(target.pgid);
        this.endingTargets.delete(target.pgid);
      }
    }
    if (child && typeof child === "object") this.targets.set(child, target);
    // All a run records about itself for stopRunScope(): its scope unit.
    if (target.unit) run.scope = { unit: target.unit };
    if (child && typeof child.once === "function") {
      this.activeChildren.add(child);
      child.once("exit", () => {
        this.activeChildren.delete(child);
        if (this.stopped || target.gone) return;
        // The leader just exited. In a scope, whatever is left in it is ours: end it. Without a
        // scope, while members of its group live the number cannot have been reused, so a live
        // group here is ours.
        if (target.unit || (target.pgid !== null && groupAlive(target.pgid))) this._endGroup(target);
        else target.gone = true; // no leftovers: no later timer of this run may signal this number
      });
      // A child that failed to start emits 'error' and 'close' but never 'exit'.
      child.once("close", () => this.activeChildren.delete(child));
    }
    // Attached synchronously, in the same tick as spawnFn() above -- Node delivers a spawn
    // failure (e.g. ENOENT when `command` isn't resolvable on the child's PATH) as an async
    // 'error' event, and an EventEmitter with zero listeners for 'error' at that moment throws
    // it as an uncaught exception, crashing the whole board process over one card's run. Callers
    // (runOrchestrator._runPhase) do async I/O -- writeRunStateFn -- between start() returning
    // and attaching their own 'error' listener, which is a real window for a fast ENOENT to beat
    // them to it. Capturing on `run` here means a caller can still observe the failure via
    // `run.spawnError` even if its own listener attaches too late to catch the event itself.
    child.on("error", (err) => {
      run.spawnError = err;
    });
    // T-0486 round 2: stderr, the exit and the close are also recorded in this same tick, for the
    // same reason: the caller attaches its own listeners only after an await, and a fast exit
    // (e.g. `systemd-run` failing to create the scope) would otherwise be missed. Only the last
    // STDERR_TAIL_BYTES of stderr are kept, and none of it is added to the run's events.
    run.scoped = invocation.command === this.systemdRunCommand && invocation.command !== this.command;
    run.exitInfo = null;
    // Counted in bytes, not characters; a cut in the middle of a character is trimmed off the front.
    let stderrTail = Buffer.alloc(0);
    run.stderrTail = () => stderrTail.toString("utf8");
    if (child.stderr && typeof child.stderr.on === "function") {
      child.stderr.on("data", (chunk) => {
        let buf = Buffer.concat([stderrTail, Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))]);
        if (buf.length > STDERR_TAIL_BYTES) {
          buf = buf.subarray(buf.length - STDERR_TAIL_BYTES);
          let skip = 0;
          while (skip < 3 && skip < buf.length && (buf[skip] & 0xc0) === 0x80) skip += 1;
          buf = buf.subarray(skip);
        }
        stderrTail = buf;
      });
      child.stderr.on("error", () => {});
    }
    // Node resumes and discards an unread stdout when the child exits, so a fast exit would lose
    // its events. Chunks are held here until the caller subscribes with run.onStdout(fn), which
    // replays them first and returns an unsubscribe function.
    const earlyStdout = [];
    let stdoutSink = null;
    if (child.stdout && typeof child.stdout.on === "function") {
      child.stdout.on("data", (chunk) => {
        if (stdoutSink) stdoutSink(chunk);
        else earlyStdout.push(chunk);
      });
    }
    run.onStdout = (fn) => {
      for (const chunk of earlyStdout.splice(0)) fn(chunk);
      stdoutSink = fn;
      return () => {
        if (stdoutSink === fn) stdoutSink = () => {};
      };
    };
    run.closed = new Promise((resolve) => {
      child.on("close", () => resolve());
      child.on("error", () => resolve());
    });
    child.on("exit", (code, signal) => {
      run.exitInfo = { code, signal };
    });
    if (child.stdin) {
      // Same reasoning as the child's own 'error' listener above: an unlistened 'error' on
      // this stream (e.g. EPIPE if the child dies before it finishes reading) would otherwise
      // throw uncaught. Nothing further to do with it -- the child's own exit/error handling
      // already covers what happened to the process as a whole.
      child.stdin.on("error", () => {});
      child.stdin.write(invocation.prompt);
      child.stdin.end();
    }
    return run;
  }

  activeCount() {
    return this.activeChildren.size;
  }

  /**
   * Ends a group that outlived its leader: SIGTERM, the grace period, a fresh check that the group
   * still exists, then SIGKILL; the entry is dropped once the group is gone. Started once per group.
   */
  _endGroup(target) {
    if (this.stopped || target.gone) return Promise.resolve();
    const key = target.unit ?? target.pgid;
    if (this.endingGroups.has(key)) return this.endingGroups.get(key);
    // Every step first asks the shared mark: once anything saw the run gone, nothing signals it.
    const over = () => this.stopped || target.gone;
    // No new wait once it is over: an answer that comes after the halt must not start a timer.
    const sleep = (ms) =>
      over() ? Promise.resolve() : new Promise((resolve) => {
        const entry = {
          timer: setTimeout(() => {
            this.sleepers.delete(entry);
            resolve();
          }, ms),
          resolve
        };
        if (typeof entry.timer.unref === "function") entry.timer.unref();
        this.sleepers.add(entry);
      });
    // A scope is looked at every 250 ms (each look is a systemctl call), a group every 50 ms.
    const step = target.unit ? 250 : 50;
    const stillThere = async () => {
      if (over()) return false;
      if (target.unit) {
        const active = await this.scopeActive({ unit: target.unit }, { env: this.hostEnv });
        if (active === false) target.gone = true;
        else if (active === null) this._logSignalFailure(target, "is-active", new Error("state unreadable"));
        return !over();
      }
      if (!groupAlive(target.pgid)) {
        target.gone = true;
        return false;
      }
      return true;
    };
    const done = (async () => {
      try {
        // The group path signals synchronously, before the first await.
        if ((await this._signalTarget(target, "SIGTERM")) === "gone") return;
        // Look during the grace period: as soon as the run is gone, stop (no SIGKILL).
        const deadline = Date.now() + this.groupGraceMs;
        for (;;) {
          const left = deadline - Date.now();
          if (left <= 0) break;
          await sleep(Math.min(step, left));
          // A look is cut off at the grace deadline: a hung systemd call never delays SIGKILL.
          const left2 = deadline - Date.now();
          if (left2 <= 0) break;
          const look = await Promise.race([stillThere(), sleep(left2).then(() => "timeout")]);
          if (look === "timeout") break;
          if (look === false) return;
        }
        // A scope was looked at within the last step; a group is checked afresh (synchronously).
        if (target.unit ? over() : !(await stillThere())) return;
        await this._signalTarget(target, "SIGKILL");
        // SIGKILL cannot be ignored; wait briefly for it to disappear, never indefinitely.
        // One second by the clock from the moment the SIGKILL call returned; a look still under
        // way (a scope look can take seconds) is cut off at that point, not waited for.
        const until = Date.now() + 1000;
        while (!over()) {
          const left = until - Date.now();
          if (left <= 0) break;
          await sleep(Math.min(step, left));
          const left2 = until - Date.now();
          if (left2 <= 0) break;
          const look = await Promise.race([stillThere(), sleep(left2).then(() => "timeout")]);
          if (look === "timeout" || look === false) return;
        }
      } finally {
        // The entry may belong to a newer run with the same number by now.
        if (this.endingTargets.get(key) === target) {
          this.endingGroups.delete(key);
          this.endingTargets.delete(key);
        }
      }
    })();
    this.endingGroups.set(key, done);
    this.endingTargets.set(key, target);
    return done;
  }

  /** One line per run naming it, for the first signal that failed for a reason other than "gone". */
  _logSignalFailure(target, signal, error, { force = false } = {}) {
    if (target.logged && !force) return;
    target.logged = true;
    const what = target.unit ? `scope ${target.unit}` : `process group ${target.pgid}`;
    // Only a failed SIGTERM is followed by a SIGKILL after the grace period.
    const tail = signal === "SIGTERM" ? "; will still try SIGKILL after the grace period" : "";
    this.logger.warn(
      `ClaudeCliRunner: ${signal} to the ${what} of run ${target.runId} failed (${error?.code ?? error?.message ?? error})${tail}`
    );
  }

  /**
   * Signals a process group. For a run without a scope "gone" (ESRCH) sets the shared mark; for a
   * run with a scope it never does (the scope decides). Any other error is logged once.
   */
  _signalGroup(target, signal) {
    if (target.gone) return "gone";
    // After the limit nothing signals. A child that never started has no group.
    if (this.stopped || !isGroupNumber(target.pgid)) return "failed";
    try {
      process.kill(-target.pgid, signal);
      return "sent";
    } catch (err) {
      if (err && err.code === "ESRCH") {
        if (target.unit) return "absent";
        target.gone = true;
        return "gone";
      }
      this._logSignalFailure(target, signal, err);
      return "failed";
    }
  }

  /**
   * Signals a run: through its scope when it has one (any member, also one in a group of its own),
   * else through its process group. Returns "sent", "gone" or "failed". Only when the scope call
   * failed and `child` (the leader) is still alive AFTER the call does it fall back to the group
   * number; callers with no live leader pass no child, so they never use the number.
   */
  async _signalTarget(target, signal, { child = null } = {}) {
    if (target.gone) return "gone";
    if (!target.unit) return this._signalGroup(target, signal);
    const leaderAlive = () => Boolean(child) && child.exitCode == null && child.signalCode == null;
    // A "not loaded" answer means "gone" only if the question was asked after the leader ended
    // (the leader is a member of its own scope). Asked earlier, the scope may just not exist yet.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (this.stopped) return "failed"; // after the end of stopAll() nothing starts a new call
      const askedWhileAlive = leaderAlive();
      const res = await this.stopScope({ unit: target.unit }, { signal, env: this.hostEnv });
      if (res.state === "sent" && signal === "SIGKILL") target.killed = true;
      if (target.gone) return "gone";
      if (this.stopped) return res.state === "sent" ? "sent" : "failed";
      if (res.state === "sent") return "sent";
      if (res.state === "gone") {
        if (!askedWhileAlive) {
          target.gone = true;
          return "gone";
        }
        if (!leaderAlive()) continue; // the leader ended meanwhile: the answer says nothing, ask again
        // The live leader's own group is surely ours; the escalation goes on.
        if (!this.stopped && target.pgid !== null) this._signalGroup(target, signal);
        return "sent";
      }
      this._logSignalFailure(target, signal, res.error);
      // The call can have lasted seconds: look again now. Only a leader that is still alive after
      // the call proves the number is ours; a reaped one (or a halted runner) never gets it.
      if (leaderAlive() && !this.stopped && target.pgid !== null && !target.gone) this._signalGroup(target, signal);
      return "failed";
    }
    return "failed";
  }

  /**
   * T-0486: a child in its own scope no longer dies with the board's unit, so board shutdown
   * stops every active child itself. Resolves once all have exited or after `timeoutMs`.
   */
  stopAll(options = {}) {
    // From this moment no new child can start (see start()).
    this.closing = true;
    // A call while another one is under way joins it: one set of signals, one deadline (the first
    // call's, also when the second asks for a shorter one), and both return together. No child
    // can have been added in between.
    if (!this.stopping) {
      this.stopping = this._stopAllOnce(options).finally(() => {
        this.stopping = null;
      });
    }
    return this.stopping;
  }

  async _stopAllOnce({ timeoutMs = 10000, escalationMs = 3000 } = {}) {
    if (this.stopped) return; // an earlier stop has ended: nothing signals any more
    const children = [...this.activeChildren];
    if (children.length === 0 && this.endingGroups.size === 0) {
      this._finish(); // a kill() from before the stop may still have its escalation ahead
      return;
    }
    // A child that failed to start emits 'error' and 'close' but never 'exit': either ends the wait.
    const exits = children.map(
      (child) =>
        new Promise((resolve) => {
          if (child.exitCode != null || child.signalCode != null) return resolve();
          child.once("exit", () => resolve());
          child.once("close", () => resolve());
        })
    );
    for (const child of children) this.kill(child, { escalationMs });
    // Groups already being ended (leader gone earlier) keep their own timer: waited for, never restarted.
    // A group whose leader exits now is ended by the exit handler; its promise is awaited after the exits.
    const gone = async () => {
      await Promise.all(exits);
      await Promise.all([...this.endingGroups.values()]);
    };
    let timer;
    let limitHit = false;
    await Promise.race([
      gone(),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          limitHit = true;
          resolve();
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      })
    ]);
    clearTimeout(timer);
    // In the same step as the limit: nothing may run between the last signal and the halt.
    if (limitHit) this._haltAtLimit(children);
    else this._finish(); // all ended in time: no escalation of kill() may follow
  }

  /** True once a stop has ended, in whatever way: nothing starts a wait or a signal any more. */
  get stopped() {
    return this.halted || this.finished;
  }

  /** The end of a stop before its limit. An older scope call may still answer; nothing follows it. */
  _finish() {
    for (const target of this._owedScopeKill()) this._lastScopeKill(target);
    this.finished = true;
    this._cancelTimers();
  }

  /**
   * The time limit of stopAll() won. One last check per remaining group, SIGKILL once if it still
   * exists and is still the run's own, then every pending wait and timer is cancelled: nothing
   * checks or signals after this.
   */
  _haltAtLimit(children) {
    if (this.halted) return;
    // Own groups: a leader that has not exited yet, or an entry of endingGroups that was never dropped.
    const targets = new Set([...this.endingTargets.values(), ...this._owedScopeKill()]);
    for (const child of children) {
      const target = this.targets.get(child);
      if (!target) continue;
      const leaderEnded = child.exitCode != null || child.signalCode != null;
      if (!leaderEnded || target.unit) targets.add(target);
    }
    for (const target of targets) {
      if (target.gone) continue;
      if (target.unit) {
        this._lastScopeKill(target);
        // A live leader's own group is surely ours, also while its scope does not exist yet.
        const leader = target.child;
        if (leader && leader.exitCode == null && leader.signalCode == null && target.pgid !== null) {
          this._signalGroup(target, "SIGKILL");
        }
        continue;
      }
      if (!groupAlive(target.pgid)) continue; // also false for a child that never started
      this._signalGroup(target, "SIGKILL");
    }
    this.halted = true;
    this._cancelTimers();
    this.endingGroups.clear();
    this.endingTargets.clear();
  }

  /**
   * Runs with an escalation still ahead whose scope no SIGKILL has reached yet, for example because
   * the call of the cleanup failed. The end of a stop cancels the timer, so it sends the signal.
   */
  _owedScopeKill() {
    return new Set([...this.escalationTimers.values()].filter((t) => t.unit && !t.gone && !t.killed));
  }

  /** The last SIGKILL to a scope when a stop ends. Not awaited: the call has its own time limit. */
  _lastScopeKill(target) {
    void Promise.resolve(this.stopScope({ unit: target.unit }, { signal: "SIGKILL", env: this.hostEnv }))
      .then((res) => {
        if (res && res.state === "failed") this._logSignalFailure(target, "SIGKILL", res.error, { force: true });
      })
      .catch(() => {});
  }

  /** Cancels every pending wait of _endGroup() and every SIGKILL timer of kill(). */
  _cancelTimers() {
    for (const entry of this.sleepers) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    this.sleepers.clear();
    for (const t of this.escalationTimers.keys()) clearTimeout(t);
    this.escalationTimers.clear();
  }

  observe(run) {
    return run.child;
  }

  /**
   * Sends SIGTERM to the run's whole scope when it has one (a member in a process group of its
   * own is reached too), else to the child's whole process group (so a grandchild it spawned via
   * its own Bash tool -- e.g. a hung `godot --headless` test -- dies too), then escalates to
   * SIGKILL after `escalationMs`. The escalation matters: a subprocess that traps/ignores SIGTERM
   * (or is stuck in an uninterruptible read) would otherwise wedge forever even after a "kill".
   * Not cancelled when `claude` exits first: a grandchild may outlive it, so it still gets SIGKILL
   * after the grace period unless the run is marked gone by then (shared with _endGroup() and
   * _haltAtLimit()).
   */
  kill(run, { escalationMs = DEFAULT_KILL_ESCALATION_MS, setTimeoutFn = setTimeout } = {}) {
    const child = run && run.child ? run.child : run;
    if (!child || typeof child.kill !== "function") {
      return;
    }
    if (this.stopped) return; // after the end of stopAll() nothing starts a new signal

    const pid = isGroupNumber(child.pid) ? child.pid : null;
    // The run's shared mark: once any part of the runner saw it gone, no signal goes to it.
    let target = this.targets.get(child);
    if (!target) {
      target = { runId: "unknown", pgid: pid, unit: null, gone: false, logged: false };
      this.targets.set(child, target);
    }
    const sendSignal = (signal) => {
      if (target.gone) return;
      const leaderEnded = child.exitCode != null || child.signalCode != null;
      if (target.unit) {
        // Through the scope, not a number. Not awaited: the call has its own time limit.
        void this._signalTarget(target, signal, { child }).catch(() => {});
        return;
      }
      if (pid !== null) {
        if (leaderEnded) {
          // Only grandchildren can be left, and only a group we are ending is known to be ours.
          // Anything else (never had members, already gone, or an entry that is another run's under
          // the same number) is never signalled: its number may belong to another program by now.
          // A group that _endGroup() already tried SIGKILL on and gave up on loses nothing here:
          // that attempt was the last one, and nothing proves any more that the number is ours.
          if (this.endingTargets.get(pid) !== target || !groupAlive(pid)) {
            target.gone = true;
            return;
          }
          this._signalGroup(target, signal);
          return;
        }
        // The leader is alive, so its number is ours. ESRCH marks the run gone; another error
        // falls back to signalling the child itself below.
        if (this._signalGroup(target, signal) !== "failed") return;
      }
      try {
        child.kill(signal);
      } catch {
        // Already dead -- nothing left to signal.
      }
    };

    sendSignal("SIGTERM");

    // Not cancelled when the leader exits: `claude` may exit on SIGTERM while a grandchild that
    // ignores it lives on, and in its own scope nothing else would end it. A group that no longer
    // exists is no error (sendSignal swallows ESRCH).
    if (this.stopped || target.gone) return;
    const escalationTimer = setTimeoutFn(() => {
      this.escalationTimers.delete(escalationTimer);
      if (!this.stopped) sendSignal("SIGKILL");
    }, escalationMs);
    this.escalationTimers.set(escalationTimer, target);
    if (typeof escalationTimer.unref === "function") {
      escalationTimer.unref();
    }
  }
}
