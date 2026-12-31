import { spawn as nodeSpawn } from "node:child_process";
import { AgentRunner } from "./agentRunner.js";
import { DEFAULT_KILL_ESCALATION_MS } from "./runState.js";
import { parseStrictJson } from "./codexStrictJson.js";

/**
 * T-0460: env vars the spawned `codex exec` child actually needs, and nothing else.
 * - PATH: codex spawns its own command-execution subprocesses (bash/powershell) for tool calls.
 * - HOME/TZ/LANG/LC_ALL/TERM: ordinary process locale/terminal plumbing, not Codex-specific.
 * - CODEX_HOME: points at the on-disk auth/config directory (`auth.json`, `config.toml`) this
 *   adapter authenticates against. Explicit rather than inherited so a reviewer run never falls
 *   back to some other identity's default `~/.codex` by accident.
 * Deliberately excludes anything else from the host environment -- see
 * docs/design/codex-reviewer-adapter-spike.md's least-privilege section for the enumerated
 * grant/reason list this allowlist is the code-level half of.
 */
export const DEFAULT_ENV_ALLOWLIST = ["PATH", "HOME", "LANG", "LC_ALL", "TERM", "TZ", "CODEX_HOME"];

/** Wall-clock ceiling for one review turn if the caller doesn't override it (10 minutes). */
export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Spend ceiling (cumulative input+output+reasoning tokens across every `turn.completed` event
 * in one run) if the caller doesn't override it. `codex exec --help` has no `--max-cost`/
 * `--max-tokens` flag in this version (see docs/design/codex-reviewer-adapter-spike.md's
 * "bounded runtime and budget" section) -- there is no pre-spend cap to configure, only a
 * reactive one this adapter can enforce itself by reading usage off the NDJSON stream it already
 * parses. 500k tokens is comfortably above the one real review's actual usage (~110k) while
 * still being a real ceiling, not a number so large it can never fire.
 */
export const DEFAULT_MAX_TOTAL_TOKENS = 500_000;

/** How long after `exit` the run waits for `close` (all pipes drained) before it gives up and ends the process group. */
export const DEFAULT_CLOSE_GRACE_MS = 5000;

/** After SIGKILL, how long to keep checking that the process group has really disappeared. */
export const DEFAULT_KILL_WAIT_MS = 5000;

/** How often the process group is probed (signal 0) while waiting for it to disappear. */
export const DEFAULT_GROUP_POLL_MS = 50;

/** A pid is only ever used as a process-group target when it is a plain integer above 1. */
function isValidPid(pid) {
  return Number.isInteger(pid) && pid > 1;
}

/** At most this much stdout is kept (and passed on); above it the run is ended as `outputTooLarge`. */
export const DEFAULT_MAX_STDOUT_BYTES = 32 * 1024 * 1024;

/** Of stderr only the last this-many characters are kept. */
export const DEFAULT_MAX_STDERR_CHARS = 64 * 1024;

/**
 * Sums the token fields of a `turn.completed` `usage` object, or returns null when the usage is
 * not usable: `input_tokens` and `output_tokens` must be safe whole numbers from 0, and so must
 * `reasoning_output_tokens` when it is there. A missing or bad usage is never read as "0 tokens".
 */
function usageTokens(usage) {
  if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return null;
  const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
  if (!isCount(usage.input_tokens) || !isCount(usage.output_tokens)) return null;
  if (usage.reasoning_output_tokens !== undefined && !isCount(usage.reasoning_output_tokens)) return null;
  return usage.input_tokens + usage.output_tokens + (usage.reasoning_output_tokens ?? 0);
}

/**
 * Spawns `codex exec` read-only and non-interactively per review. Mirrors ClaudeCliRunner's
 * shape (buildInvocation is pure; start()/kill() are the only methods touching spawnFn) so this
 * is a second AgentRunner sibling, not a parallel coordinator -- see agentRunner.js.
 *
 * The sandbox mode is NOT a constructor or call option on purpose (T-0460 acceptance: "it cannot
 * widen its own scope"). This class reviews read-only, full stop; a caller cannot hand it
 * `workspace-write` or `danger-full-access` through any input, including the prompt text, which
 * travels over stdin and is never parsed as argv.
 */
export class CodexCliRunner extends AgentRunner {
  constructor({
    spawnFn = nodeSpawn,
    command = "codex",
    envAllowlist = DEFAULT_ENV_ALLOWLIST,
    extraEnv = {},
    hostEnv = process.env,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
    killFn = (pid, signal) => process.kill(pid, signal),
    closeGraceMs = DEFAULT_CLOSE_GRACE_MS,
    killWaitMs = DEFAULT_KILL_WAIT_MS,
    pollMs = DEFAULT_GROUP_POLL_MS,
    maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
    maxStderrChars = DEFAULT_MAX_STDERR_CHARS
  } = {}) {
    super();
    this.maxStdoutBytes = maxStdoutBytes;
    this.maxStderrChars = maxStderrChars;
    this.killFn = killFn;
    this.closeGraceMs = closeGraceMs;
    this.killWaitMs = killWaitMs;
    this.pollMs = pollMs;
    this.spawnFn = spawnFn;
    this.command = command;
    this.envAllowlist = envAllowlist;
    this.extraEnv = extraEnv;
    this.hostEnv = hostEnv;
    this.setTimeoutFn = setTimeoutFn;
    this.clearTimeoutFn = clearTimeoutFn;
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

  buildInvocation({ task, prompt, worktreeDir, boardRunId, outputSchemaPath }) {
    if (!task || typeof task.id !== "string" || task.id.length === 0) {
      throw new Error("CodexCliRunner requires a task with an id");
    }
    if (typeof prompt !== "string" || prompt.length === 0) {
      throw new Error("CodexCliRunner requires a non-empty prompt");
    }
    if (typeof worktreeDir !== "string" || worktreeDir.length === 0) {
      throw new Error("CodexCliRunner requires a worktreeDir to isolate the run");
    }

    // Fixed argv, built entirely from code -- never from the prompt, task body, or any model
    // output (there is no model output yet at this point; this is what configures the process
    // that will produce it). `-s read-only` and `--skip-git-repo-check` are hardcoded, not
    // threaded from any caller-supplied option, which is what makes "never widens its own scope"
    // true of this method rather than just asserted of it.
    const args = ["exec", "--json", "-s", "read-only", "--skip-git-repo-check", "-C", worktreeDir];
    if (typeof outputSchemaPath === "string" && outputSchemaPath.length > 0) {
      args.push("--output-schema", outputSchemaPath);
    }

    // Same E2BIG concern ClaudeCliRunner's docstring documents (T-0291/T-0243): the prompt
    // travels over stdin (see start()), never as an argv element, so its size never interacts
    // with the OS's per-argument length ceiling.
    const env = this.buildEnv();
    if (typeof boardRunId === "string" && boardRunId.length > 0) {
      env.BOARD_RUN_ID = boardRunId;
    }

    return { command: this.command, args, cwd: worktreeDir, env, prompt };
  }

  /**
   * Spawns the child and attaches every listener (stdout, stderr, error, exit, close) in the same
   * tick as the spawn -- before any `await`, before the returned promise settles -- so no output,
   * early exit or spawn failure can happen unobserved. `run.closed` settles once, on `close`
   * (all pipes drained), on a spawn `error`, or -- if `close` does not follow `exit` within
   * `closeGraceMs` because a leftover child holds the pipe -- with `closeTimedOut` after the
   * process group has been told to end. `run.stdout` / `run.stderr` hold everything read so far.
   */
  async start({
    task,
    prompt,
    worktreeDir,
    boardRunId,
    outputSchemaPath,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxTotalTokens = DEFAULT_MAX_TOTAL_TOKENS,
    onStdout = null
  }) {
    const invocation = this.buildInvocation({ task, prompt, worktreeDir, boardRunId, outputSchemaPath });
    let child;
    try {
      child = this.spawnFn(invocation.command, invocation.args, {
        cwd: invocation.cwd,
        env: invocation.env,
        // Detached so the whole process group can be targeted -- codex itself spawns
        // command-execution children for tool calls, and a plain child.kill() would orphan them.
        detached: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (err) {
      return {
        runId: task.id,
        child: null,
        invocation,
        spawnError: err,
        timedOut: false,
        budgetExceeded: false,
        closeTimedOut: false,
        stdout: "",
        stderr: "",
        closed: Promise.resolve({ exitCode: null, signal: null, spawnError: err })
      };
    }

    const run = {
      runId: task.id,
      child,
      invocation,
      spawnError: null,
      setupError: null,
      timedOut: false,
      budgetExceeded: false,
      closeTimedOut: false,
      usageInvalid: false,
      decodeError: false,
      outputTooLarge: false,
      exitCode: null,
      stdout: "",
      stderr: ""
    };

    let settleClosed;
    run.closed = new Promise((resolve) => {
      settleClosed = resolve;
    });
    let settled = false;
    let finalizeHook = null;
    const settle = (value) => {
      if (settled) return;
      settled = true;
      if (finalizeHook) {
        try {
          finalizeHook();
        } catch (err) {
          run.setupError = run.setupError || err;
        }
      }
      if (timeoutTimer) this.clearTimeoutFn(timeoutTimer);
      if (graceTimer) this.clearTimeoutFn(graceTimer);
      settleClosed(value);
    };

    let timeoutTimer = null;
    let graceTimer = null;
    const on = (emitter, event, handler) => {
      if (emitter && typeof emitter.on === "function") emitter.on(event, handler);
    };

    // After a successful spawn nothing below may throw out of start(): a failure to set up the
    // listeners, stdin or the timer ends the process group, settles `run.closed` and is reported
    // as `run.setupError`. The caller decides what that means (BLOCKED, never PASS).
    try {
      // Spend ceiling (reactive, see DEFAULT_MAX_TOTAL_TOKENS): cumulative usage is tallied off the
      // same NDJSON stream the caller reads. With a limit set, `usage` has to be usable
      // (`usageTokens`); a bad or missing one, or a line that cannot be read after the first
      // event, sets `run.usageInvalid` -- it is never read as "0 tokens".
      const tracking = typeof maxTotalTokens === "number" && maxTotalTokens > 0;
      let budgetBuffer = "";
      let cumulativeTokens = 0;
      let seenEvent = false;
      const handleLine = (line) => {
        if (line.trim().length === 0) return;
        let event;
        try {
          event = parseStrictJson(line);
        } catch (err) {
          // A name twice is never stray text. Other unreadable text is tolerated until the first
          // readable event (same tolerance as codexResultExtractor.js), and a fault afterwards.
          if ((err && err.duplicateKey) || seenEvent) run.usageInvalid = true;
          return;
        }
        if (event === null || typeof event !== "object") return;
        seenEvent = true;
        if (event.type !== "turn.completed") return;
        const tokens = usageTokens(event.usage);
        if (tokens === null) {
          run.usageInvalid = true;
          return;
        }
        cumulativeTokens += tokens;
        if (cumulativeTokens > maxTotalTokens && !run.budgetExceeded) {
          run.budgetExceeded = true;
          this.kill(run);
        }
      };
      const trackBudget = (text) => {
        if (!tracking) return;
        budgetBuffer += text;
        let newlineIndex;
        while ((newlineIndex = budgetBuffer.indexOf("\n")) !== -1) {
          const line = budgetBuffer.slice(0, newlineIndex);
          budgetBuffer = budgetBuffer.slice(newlineIndex + 1);
          handleLine(line);
        }
      };

      // Stdout is decoded once, as a stream, with a UTF-8 decoder that refuses bad bytes. After
      // the first refusal the rest is decoded leniently (the run is BLOCKED anyway) so nothing
      // throws out of an event handler. The run log still gets the raw chunks.
      let decoder = new TextDecoder("utf-8", { fatal: true });
      const decode = (bytes, stream) => {
        try {
          return decoder.decode(bytes, { stream });
        } catch {
          run.decodeError = true;
          decoder = new TextDecoder("utf-8", { fatal: false });
          return decoder.decode(bytes, { stream });
        }
      };
      let stdoutBytes = 0;
      let finalized = false;
      // Runs once, before `run.closed` settles, whatever ended the run: flushes the decoder (an
      // unfinished character at the end is a decode error), then reads the last line exactly
      // once -- the rest of the output may arrive after `exit` and before `close`.
      const finalizeOutput = () => {
        if (finalized) return;
        finalized = true;
        const rest = decode(undefined, false);
        if (!run.outputTooLarge) run.stdout += rest;
        trackBudget(rest);
        if (tracking && budgetBuffer.length > 0) {
          const last = budgetBuffer;
          budgetBuffer = "";
          handleLine(last);
        }
      };
      finalizeHook = finalizeOutput;

      on(child.stdout, "data", (chunk) => {
        if (finalized || run.outputTooLarge) return;
        const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
        // Count before storing or passing on: above the limit nothing more is kept.
        if (stdoutBytes + bytes.length > this.maxStdoutBytes) {
          run.outputTooLarge = true;
          this.kill(run);
          return;
        }
        stdoutBytes += bytes.length;
        const text = decode(bytes, true);
        run.stdout += text;
        if (typeof onStdout === "function") onStdout(bytes);
        trackBudget(text);
      });
      on(child.stderr, "data", (chunk) => {
        if (finalized) return;
        run.stderr = (run.stderr + chunk.toString()).slice(-this.maxStderrChars);
      });
      on(child, "error", (err) => {
        run.spawnError = err;
        settle({ exitCode: null, signal: null, spawnError: err });
      });
      on(child, "exit", (code, signal) => {
        run.exitCode = code;
        if (timeoutTimer) this.clearTimeoutFn(timeoutTimer);
        if (settled || !(typeof this.closeGraceMs === "number" && this.closeGraceMs > 0)) return;
        graceTimer = this.setTimeoutFn(() => {
          // A leftover child still holds a pipe open: stop waiting, end the group, report it.
          run.closeTimedOut = true;
          this.terminateGroup(run).catch(() => {});
          settle({ exitCode: code, signal: signal ?? null, closeTimedOut: true });
        }, this.closeGraceMs);
      });
      on(child, "close", (code, signal) => {
        settle({ exitCode: code ?? run.exitCode, signal: signal ?? null });
      });

      if (child.stdin) {
        if (typeof child.stdin.on === "function") child.stdin.on("error", () => {});
        child.stdin.write(invocation.prompt);
        child.stdin.end();
      }

      // Bounded runtime: a review that never exits gets ended rather than left running.
      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        timeoutTimer = this.setTimeoutFn(() => {
          run.timedOut = true;
          this.kill(run);
        }, timeoutMs);
      }
    } catch (err) {
      run.setupError = err;
      try {
        await this.terminateGroup(run);
      } catch {
        // the outcome is memoized on the run; the caller reads it again through terminateGroup
      }
      settle({ exitCode: null, signal: null, setupError: err });
    }

    return run;
  }

  observe(run) {
    return run.child;
  }

  /** Starts ending the run's process group without waiting for the outcome; see terminateGroup. */
  kill(run, { escalationMs = DEFAULT_KILL_ESCALATION_MS } = {}) {
    if (!run) return;
    this.terminateGroup(run, { escalationMs }).catch(() => {});
  }

  /**
   * Ends the run's whole process group and reports whether it is provably empty: `{ gone }`.
   * One function for every way a run can end (timeout, budget, close timeout, normal exit); the
   * outcome is memoized on the run, so calling it twice is safe and signals nothing extra.
   *
   *  - The group is probed with signal 0 first and after every wait. Only ESRCH proves it empty;
   *    from then on nothing is signalled again, because the number can be reused by an unrelated
   *    process. (A small gap between a probe and a signal remains and cannot be closed from here.)
   *  - SIGTERM goes out once. The leader exiting does NOT cancel the SIGKILL: after
   *    `escalationMs`, anyone still in the group gets SIGKILL. The timers are never unref'd, so
   *    the process stays alive until the SIGKILL has had its chance.
   *  - After SIGKILL the group is probed for up to `killWaitMs`; if ESRCH never arrives the
   *    result is `gone: false` -- the caller must keep its lease and runstate.
   *  - A missing or invalid pid is never signalled as a group; the child handle is signalled
   *    instead (nothing else is known about such a run).
   */
  terminateGroup(run, { escalationMs = DEFAULT_KILL_ESCALATION_MS } = {}) {
    if (!run || !run.child) return Promise.resolve({ gone: true });
    if (!run.terminationPromise) {
      run.terminationPromise = this.#terminate(run, escalationMs);
    }
    return run.terminationPromise;
  }

  async #terminate(run, escalationMs) {
    const child = run.child;
    const pid = child.pid;
    if (!isValidPid(pid)) {
      // Without a valid pid nothing can be proved about the group. The one exception is a spawn
      // that is confirmed to have failed: no pid and an error whose syscall is the spawn itself
      // (`run.spawnError` alone is no proof -- it is set on every `error` event).
      const err = run.spawnError;
      if ((pid === undefined || pid === null) && err && typeof err.syscall === "string" && err.syscall.startsWith("spawn")) {
        return { gone: true, signalledGroup: false };
      }
      if (typeof child.kill === "function") {
        try {
          child.kill("SIGTERM"); // the child handle, never a number: nothing is known about the group
        } catch {
          // already dead
        }
      }
      return { gone: false, signalledGroup: false };
    }

    const probe = () => {
      try {
        this.killFn(-pid, 0);
        return false; // something is still in the group (EPERM also means it exists)
      } catch (err) {
        return Boolean(err && err.code === "ESRCH");
      }
    };
    const signal = (sig) => {
      try {
        this.killFn(-pid, sig);
      } catch {
        // gone, or not ours to signal -- the next probe tells which
      }
    };
    const sleep = (ms) => new Promise((resolve) => this.setTimeoutFn(resolve, ms));
    const waitGone = async (ms) => {
      const deadline = Date.now() + ms;
      for (;;) {
        if (probe()) return true;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        await sleep(Math.min(this.pollMs, remaining));
      }
    };

    if (probe()) return { gone: true, signalledGroup: false };
    signal("SIGTERM");
    if (await waitGone(escalationMs)) return { gone: true, signalledGroup: true };
    signal("SIGKILL");
    const gone = await waitGone(this.killWaitMs);
    return { gone, signalledGroup: true };
  }
}
