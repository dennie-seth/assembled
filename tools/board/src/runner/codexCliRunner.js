import { spawn as nodeSpawn } from "node:child_process";
import { AgentRunner } from "./agentRunner.js";
import { DEFAULT_KILL_ESCALATION_MS } from "./runState.js";
import { parseStrictJson, isPlainWholeNumberText } from "./codexStrictJson.js";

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
function usageTokens(usage, rawNumbers) {
  if (usage === null || typeof usage !== "object" || Array.isArray(usage)) return null;
  const written = rawNumbers.get(usage) || {};
  // A count is usable only when it was WRITTEN as a plain whole number (`500000.00000000001`
  // decodes to 500000 and `-1e-400` to -0) and is a safe whole number.
  const isCount = (name) => Number.isSafeInteger(usage[name]) && usage[name] >= 0 && isPlainWholeNumberText(written[name]);
  if (!isCount("input_tokens") || !isCount("output_tokens")) return null;
  if (usage.reasoning_output_tokens !== undefined && !isCount("reasoning_output_tokens")) return null;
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
  /** run -> callback that ties a started ending to the settling of `run.closed` (see start()). */
  #afterKill = new WeakMap();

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
    escalationMs = DEFAULT_KILL_ESCALATION_MS,
    maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
    maxStderrChars = DEFAULT_MAX_STDERR_CHARS
  } = {}) {
    super();
    this.escalationMs = escalationMs;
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
      killed: false,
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
    // When the run settles WITHOUT `close` (a kill, a close timeout, a pipe error, a failed spawn),
    // a leftover process may still hold a pipe. Destroy the child's pipes and unref the child, or
    // that process keeps Node alive although the exit code is already decided. The error
    // handlers stay in place, so a late error on a destroyed pipe throws nothing.
    const releaseHandles = () => {
      for (const pipe of [child.stdin, child.stdout, child.stderr]) {
        try {
          if (pipe && typeof pipe.destroy === "function") pipe.destroy();
        } catch {
          // nothing to do: the pipe is being given up on
        }
      }
      try {
        if (typeof child.unref === "function") child.unref();
      } catch {
        // same
      }
    };
    const settle = (value, { viaClose = false } = {}) => {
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
      if (!viaClose) releaseHandles();
    };

    // A kill (timeout, token limit, output limit, or `kill(run)`) must always end in a settled
    // `run.closed`, even when neither `exit` nor `close` ever follows. `gone: false` settles at
    // once; `gone: true` waits at most `closeGraceMs` for `close`, and a grace time that is
    // already running is never extended.
    this.#afterKill.set(run, (ending) => {
      ending.then(({ gone }) => {
        if (settled) return;
        if (gone !== true) {
          settle({ exitCode: null, signal: null });
          return;
        }
        if (!(typeof this.closeGraceMs === "number" && this.closeGraceMs > 0)) {
          settle({ exitCode: run.exitCode, signal: null });
          return;
        }
        if (graceTimer) return;
        graceTimer = this.setTimeoutFn(() => settle({ exitCode: run.exitCode, signal: null }), this.closeGraceMs);
      });
    });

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
        const rawNumbers = new WeakMap();
        try {
          event = parseStrictJson(line, { rawNumbers });
        } catch (err) {
          // A name twice is never stray text. Other unreadable text is tolerated until the first
          // readable event (same tolerance as codexResultExtractor.js), and a fault afterwards.
          if ((err && err.duplicateKey) || seenEvent) run.usageInvalid = true;
          return;
        }
        if (event === null || typeof event !== "object") return;
        seenEvent = true;
        if (event.type !== "turn.completed") return;
        const tokens = usageTokens(event.usage, rawNumbers);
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
      // An error on stdout or stderr before the run has settled: remember it, end the group the
      // same way as any other ending, settle. Only the first one counts; a later one (also after
      // the pipes were destroyed) neither throws nor starts a second ending.
      const onPipeError = (err) => {
        if (settled || run.setupError) return;
        run.setupError = err;
        const done = () => settle({ exitCode: null, signal: null, setupError: err });
        this.terminateGroup(run).then(done, done);
      };
      on(child.stdout, "error", onPipeError);
      on(child.stderr, "error", onPipeError);
      on(child, "error", (err) => {
        run.spawnError = err;
        settle({ exitCode: null, signal: null, spawnError: err });
      });
      on(child, "exit", (code, signal) => {
        run.exitCode = code;
        if (timeoutTimer) this.clearTimeoutFn(timeoutTimer);
        if (settled || graceTimer || !(typeof this.closeGraceMs === "number" && this.closeGraceMs > 0)) return;
        graceTimer = this.setTimeoutFn(() => {
          // A leftover child still holds a pipe open: stop waiting, end the group, report it.
          run.closeTimedOut = true;
          this.terminateGroup(run).catch(() => {});
          settle({ exitCode: code, signal: signal ?? null, closeTimedOut: true });
        }, this.closeGraceMs);
      });
      on(child, "close", (code, signal) => {
        settle({ exitCode: code ?? run.exitCode, signal: signal ?? null }, { viaClose: true });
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

  /**
   * Starts ending the run's process group without waiting for the outcome; see terminateGroup.
   * Marks the run as ended on purpose (`run.killed`) before the first signal, and ties the ending
   * to `run.closed`: it always settles, whether or not `exit`/`close` ever follow. The job's own
   * clean-up after a normal end calls terminateGroup directly and does not set the mark.
   */
  kill(run, { escalationMs = this.escalationMs } = {}) {
    if (!run) return;
    run.killed = true;
    const ending = this.terminateGroup(run, { escalationMs });
    const tie = this.#afterKill.get(run);
    if (tie) tie(ending);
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
  terminateGroup(run, { escalationMs = this.escalationMs } = {}) {
    if (!run || !run.child) return Promise.resolve({ gone: true });
    if (!run.terminationPromise) this.#beginEnding(run, escalationMs);
    return run.terminationPromise;
  }

  /**
   * Starts the one ending of a run and stores it on `run.terminationPromise` BEFORE the first
   * probe; the first probe and the first SIGTERM still go out at once, before this returns.
   *
   * The promise never rejects and always settles. It has its own time limit (escalation + wait
   * after SIGKILL + a small margin) on a timer that does not depend on the waits between probes
   * and is not unref'd; an unexpected error anywhere inside the ending, or that limit, gives
   * `{ gone: false }`. EPERM from a probe or a signal is no proof that the group is gone and does
   * not stop the escalation; ESRCH from a probe OR a signal is, and then nothing is probed or
   * signalled again. Once the ending has settled, its timers are cancelled and a late callback
   * (a wait that was held back) probes and signals nothing.
   */
  #beginEnding(run, escalationMs) {
    const child = run.child;
    const pid = child.pid;
    let finishEnding;
    run.terminationPromise = new Promise((resolve) => {
      finishEnding = resolve;
    });
    let done = false;
    const timers = new Set();
    const finish = (value) => {
      if (done) return;
      done = true;
      for (const timer of timers) {
        try {
          this.clearTimeoutFn(timer);
        } catch {
          // a timer that cannot be cleared must not keep the ending open
        }
      }
      timers.clear();
      finishEnding(value);
    };

    if (!isValidPid(pid)) {
      // Without a valid pid nothing can be proved about the group. The one exception is a spawn
      // that is confirmed to have failed: no pid and an error whose syscall is the spawn itself
      // (`run.spawnError` alone is no proof -- it is set on every `error` event).
      const err = run.spawnError;
      if ((pid === undefined || pid === null) && err && typeof err.syscall === "string" && err.syscall.startsWith("spawn")) {
        finish({ gone: true, signalledGroup: false });
        return;
      }
      if (typeof child.kill === "function") {
        try {
          child.kill("SIGTERM"); // the child handle, never a number: nothing is known about the group
        } catch {
          // already dead
        }
      }
      finish({ gone: false, signalledGroup: false });
      return;
    }

    /** True when ESRCH proves the group is empty. */
    const probe = () => {
      if (done) return false;
      try {
        this.killFn(-pid, 0);
      } catch (err) {
        return Boolean(err && err.code === "ESRCH");
      }
      return false; // something is still in the group (EPERM also means it exists)
    };
    /** Sends `sig`; true when the signal itself got ESRCH (the group is gone). */
    const signal = (sig) => {
      if (done) return false;
      try {
        this.killFn(-pid, sig);
      } catch (err) {
        return Boolean(err && err.code === "ESRCH");
      }
      return false;
    };
    const sleep = (ms) =>
      new Promise((resolve) => {
        timers.add(this.setTimeoutFn(resolve, ms));
      });
    // Measured with performance.now(): a clock that jumps cannot lengthen or shorten a wait.
    const waitGone = async (ms) => {
      const deadline = performance.now() + ms;
      for (;;) {
        if (done) return false;
        if (probe()) return true;
        const remaining = deadline - performance.now();
        if (remaining <= 0) return false;
        await sleep(Math.min(this.pollMs, remaining));
      }
    };

    const work = async () => {
      timers.add(this.setTimeoutFn(() => finish({ gone: false, signalledGroup: true }), escalationMs + this.killWaitMs + Math.max(100, this.pollMs * 4)));
      if (probe()) return finish({ gone: true, signalledGroup: false });
      if (signal("SIGTERM")) return finish({ gone: true, signalledGroup: true });
      if (await waitGone(escalationMs)) return finish({ gone: true, signalledGroup: true });
      if (done) return undefined;
      if (signal("SIGKILL")) return finish({ gone: true, signalledGroup: true });
      const gone = await waitGone(this.killWaitMs);
      return finish({ gone, signalledGroup: true });
    };
    work().catch(() => finish({ gone: false, signalledGroup: true }));
  }
}
