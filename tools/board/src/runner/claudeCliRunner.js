import { spawn as nodeSpawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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

/** Whether any process of group `pgid` is still alive (EPERM still means it exists). */
function groupAlive(pgid) {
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
    this.activeChildren = new Set();
    // pgid -> promise, for groups whose leader exited while members lived on (own scope: nothing
    // else ends them). An entry exists only while that group is being ended and is dropped once gone.
    this.endingGroups = new Map();
    // Pending waits of _endGroup and SIGKILL timers of kill(): stopAll() cancels them at its limit.
    this.sleepers = new Set();
    this.escalationTimers = new Set();
    // Set when stopAll() hit its time limit: nothing checks or signals after that.
    this.halted = false;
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
      // so detached/process-group handling and the recorded pid are unchanged. No --unit: systemd
      // picks a unique scope name per run.
      return {
        command: this.systemdRunCommand,
        args: [
          "--user",
          "--scope",
          "--quiet",
          "--collect",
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
    if (child && typeof child.once === "function") {
      this.activeChildren.add(child);
      child.once("exit", () => {
        this.activeChildren.delete(child);
        // The leader just exited: while members of its group live, the number cannot have been
        // reused, so a live group here is ours. End it right away.
        if (!this.halted && typeof child.pid === "number" && groupAlive(child.pid)) this._endGroup(child.pid);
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
  _endGroup(pgid) {
    if (this.halted) return Promise.resolve();
    if (this.endingGroups.has(pgid)) return this.endingGroups.get(pgid);
    const sleep = (ms) =>
      new Promise((resolve) => {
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
    const send = (signal) => {
      try {
        process.kill(-pgid, signal);
      } catch {
        // gone already
      }
    };
    const done = (async () => {
      try {
        send("SIGTERM");
        // Look every 50 ms during the grace period: as soon as the group is gone, stop (no SIGKILL).
        const deadline = Date.now() + this.groupGraceMs;
        for (;;) {
          const left = deadline - Date.now();
          if (left <= 0) break;
          await sleep(Math.min(50, left));
          if (this.halted || !groupAlive(pgid)) return;
        }
        if (this.halted || !groupAlive(pgid)) return;
        send("SIGKILL");
        // SIGKILL cannot be ignored; wait briefly for the group to disappear, never indefinitely.
        for (let i = 0; i < 20 && !this.halted && groupAlive(pgid); i += 1) await sleep(50);
      } finally {
        this.endingGroups.delete(pgid);
      }
    })();
    this.endingGroups.set(pgid, done);
    return done;
  }

  /**
   * T-0486: a child in its own scope no longer dies with the board's unit, so board shutdown
   * stops every active child itself. Resolves once all have exited or after `timeoutMs`.
   */
  async stopAll({ timeoutMs = 10000, escalationMs = 3000 } = {}) {
    // From this moment no new child can start (see start()).
    this.closing = true;
    const children = [...this.activeChildren];
    if (children.length === 0 && this.endingGroups.size === 0) return;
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
    if (limitHit) this._haltAtLimit(children);
  }

  /**
   * The time limit of stopAll() won. One last check per remaining group, SIGKILL once if it still
   * exists and is still the run's own, then every pending wait and timer is cancelled: nothing
   * checks or signals after this.
   */
  _haltAtLimit(children) {
    // Own groups: a leader that has not exited yet, or an entry of endingGroups that was never dropped.
    const pgids = new Set(this.endingGroups.keys());
    for (const child of children) {
      const leaderEnded = child.exitCode != null || child.signalCode != null;
      if (!leaderEnded && typeof child.pid === "number") pgids.add(child.pid);
    }
    for (const pgid of pgids) {
      if (!groupAlive(pgid)) continue;
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // gone in between
      }
    }
    this.halted = true;
    for (const entry of this.sleepers) {
      clearTimeout(entry.timer);
      entry.resolve();
    }
    this.sleepers.clear();
    for (const t of this.escalationTimers) clearTimeout(t);
    this.escalationTimers.clear();
    this.endingGroups.clear();
  }

  observe(run) {
    return run.child;
  }

  /**
   * Sends SIGTERM to the child's whole process group (so a grandchild it spawned via its own
   * Bash tool -- e.g. a hung `godot --headless` test -- dies too, not just the `claude` process
   * itself), then escalates to SIGKILL after `escalationMs` if the child is still alive by then.
   * The escalation matters: a subprocess that traps/ignores SIGTERM (or is stuck in an
   * uninterruptible read) would otherwise wedge forever even after a "kill". Not cancelled
   * when `claude` exits first: a grandchild may outlive it, so the group still gets SIGKILL
   * after the grace period unless it is gone by then or its number is no longer ours.
   */
  kill(run, { escalationMs = DEFAULT_KILL_ESCALATION_MS, setTimeoutFn = setTimeout } = {}) {
    const child = run && run.child ? run.child : run;
    if (!child || typeof child.kill !== "function") {
      return;
    }

    const pid = typeof child.pid === "number" ? child.pid : null;
    // Once the group turned out to be gone or foreign, no later signal of this kill() goes to it.
    let dropped = false;
    const sendSignal = (signal) => {
      if (dropped) return;
      if (pid !== null) {
        const leaderEnded = child.exitCode != null || child.signalCode != null;
        if (leaderEnded) {
          // Only grandchildren can be left, and only a group we are ending is known to be ours.
          // Anything else (never had members, or already gone) is never signalled: its number may
          // belong to another program by now.
          if (!this.endingGroups.has(pid) || !groupAlive(pid)) {
            dropped = true;
            return;
          }
          try {
            process.kill(-pid, signal);
          } catch {
            dropped = true;
          }
          return;
        }
        try {
          process.kill(-pid, signal);
          return;
        } catch {
          // Not a process group leader (or already dead) -- fall back below.
        }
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
    if (this.halted) return;
    const escalationTimer = setTimeoutFn(() => {
      this.escalationTimers.delete(escalationTimer);
      if (!this.halted) sendSignal("SIGKILL");
    }, escalationMs);
    this.escalationTimers.add(escalationTimer);
    if (typeof escalationTimer.unref === "function") {
      escalationTimer.unref();
    }
  }
}
