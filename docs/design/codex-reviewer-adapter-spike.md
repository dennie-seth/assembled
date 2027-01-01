# Codex reviewer adapter -- runtime spike (T-0460)

**Author:** Claude (infra persona), 2026-10-21; revised 2026-12-31.

This is a spike, not the adapter. It answers one question -- can Codex run against a board
worktree on this machine at all, and if so, how -- and then proves exactly one bounded,
non-interactive review end to end as a board job, with a structured verdict published onto a
real card. The sprint scheduler, exact-head binding, receipts, event wake-up, and auto-merge are
explicitly out of scope; see T-0444/T-0446/T-0454/T-0458 in the card body.

`docs/design/working-agreement.md` (the contract this card is a prerequisite for) exists on
develop; this document cites it only for the milestone-1 statement in §13. T-0444, T-0446, T-0454
and T-0458 are not implemented in this worktree, so where this document says something plugs into
them, it names the conceptual seam, not their code.

## 1. The runtime question, answered, with evidence

**Three outcomes were on the table: a supported WSL install, a validated Windows-to-WSL path, or
"it doesn't work here." None of those three is quite what happened.** What actually works is a
fourth option the card didn't anticipate: install the official native Linux build and run it
directly inside WSL, authenticating by pointing `CODEX_HOME` at the existing Windows-side
credential directory. The Windows-process-to-WSL-worktree path the card specifically flagged as
the known hazard was tried first, and it fails -- not from the mode-bit/ownership hazard the card
named, but from something more fundamental.

### 1a. The installed Windows build: located, and its UNC path fails for reads

`codex` is not on the WSL `$PATH`, and (newly discovered this session) neither is `where.exe`,
`cmd.exe`, or `powershell.exe` -- there is no Windows directory on `$PATH` at all in this shell.
Windows interop itself is enabled (`/proc/sys/fs/binfmt_misc/WSLInterop` reports `enabled`), so
invoking a `.exe` by full path still works; it only has to be found first:

```
$ echo $PATH          # no /mnt/c/... anywhere in it
$ cat /proc/sys/fs/binfmt_misc/WSLInterop
enabled
interpreter /init
flags: P
offset 0
magic 4d5a
```

Searching `/mnt/c/Users/<windows-user>/AppData` for `codex*` (excluding the `.codex` config dir's own
contents) found it as an MSIX Store install:

```
/mnt/c/Users/<windows-user>/AppData/Local/OpenAI/Codex/bin/<install-id>/codex.exe
```

```
$ "/mnt/c/.../codex.exe" --version
codex-cli 0.162.0-alpha.17.2
```

This matches the version the card's own `## Context` already named from an earlier probe.

**The top-level process can set its cwd to a WSL UNC path and chat normally:**

```
$ "/mnt/c/.../codex.exe" exec --json -s read-only --skip-git-repo-check \
    -C "\\wsl.localhost\<distro>\home\<board-user>\<board-checkout>\worktrees\T-0460" \
    "Reply with exactly the word PONG and nothing else."
{"type":"thread.started","thread_id":"<thread-id>"}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"PONG"}}
{"type":"turn.completed","usage":{...}}
```

(This only worked once the UNC path was passed as a raw argv element, not through a shell string
-- the shell-string version mangled the backslash count and failed with `os error 3`, "path not
found." That's its own small lesson: argv array, never a shell-interpolated string, for any path
crossing this boundary.)

**But the sandboxed subprocess Codex spawns for an actual tool call -- the one that does file
I/O -- cannot cross the UNC boundary at all**, in two different ways depending on how the path is
supplied:

```
{"type":"item.completed","item":{"id":"item_0","type":"command_execution",
  "command":"\"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -Command 'Get-Content -LiteralPath CLAUDE.md -TotalCount 1'",
  "aggregated_output":"Failed to create unified exec process: CreateProcessWithLogonW failed: 267",
  "exit_code":-1,"status":"failed"}}
{"type":"item.completed","item":{"id":"item_1","type":"command_execution",
  "command":"\"C:\\WINDOWS\\...\\powershell.exe\" -Command \"Get-Content -LiteralPath '\\\\wsl.localhost\\Ubuntu-24.04\\...\\CLAUDE.md' -TotalCount 1\"",
  "aggregated_output":"Get-Content : ... PermissionDenied: ... UnauthorizedAccessException\nGet-Content : ... ItemNotFoundException\n",
  "exit_code":1,"status":"failed"}}
```

The first attempt (relative filename, relying on the UNC cwd) fails to even spawn --
`CreateProcessWithLogonW` returns Windows error 267 (`ERROR_DIRECTORY`), a known Windows
limitation: you cannot `CreateProcess` with a UNC current directory without a mapped drive
letter. The fallback attempt (literal UNC path as the argument instead of relying on cwd) spawns
but gets `UnauthorizedAccessException` then `ItemNotFoundException` from PowerShell itself --
Codex's sandboxed command-execution token cannot authenticate across the network-redirector
boundary `\\wsl.localhost\` represents, independent of file mode bits.

The help text's `-c 'sandbox_permissions=["disk-full-read-access"]'` example looked like a
plausible escape hatch (grant read access without the full dangerous bypass). It is not a real
option in this build:

```
{"type":"item.completed","item":{"type":"error","message":"Codex is ignoring 1 unrecognized
  configuration setting. ... session-flags: `sandbox_permissions` is ignored."}}
```

**`net use` drive-letter mapping to `\\wsl.localhost\...` also fails** (`System error 64: the
specified network name is no longer available`) -- a known limitation of `wsl.localhost`'s 9P-based
provider, which doesn't support classic persistent SMB drive mapping. So there is no available
middle ground between "top-level chat only" and "the full `--dangerously-bypass-approvals-and-sandbox`",
which this spike deliberately never invoked (that bypass removes sandboxing entirely, which
conflicts with the least-privilege requirement on its face -- using it wasn't needed, since the
route below works without it).

**Conclusion on the Windows-build/UNC route: it does not work for anything that needs to read a
file, which is to say anything a review needs to do.** This is the "it does not work, here is the
evidence" branch for that specific route -- but not the final answer for Codex on this machine,
because of what's below.

### 1b. What actually works: the official native Linux build, run directly in WSL

The npm registry is reachable from this sandbox, and `@openai/codex` publishes a Linux x64
binary as an optional dependency:

```
$ npm view @openai/codex version
0.163.0
$ npm install --prefix /tmp/codex-cli-probe @openai/codex
added 2 packages
$ /tmp/codex-cli-probe/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex --version
codex-cli 0.163.0
```

(0.163.0 vs. the Windows build's 0.162.0-alpha.17.2 -- close enough for this spike; a production
install would pin a specific version like any other dependency.)

Pointing `CODEX_HOME` at the **same Windows-side credential directory** (the login and config files there are plain cross-platform files, not OS-specific) and running directly against
the real, native WSL path -- no UNC, no `\\wsl.localhost\`, no mapped drive -- works cleanly:

```
$ CODEX_HOME=/mnt/c/Users/<windows-user>/.codex \
  /tmp/codex-cli-probe/.../bin/codex exec --json -s read-only --skip-git-repo-check \
    -C <board-checkout>/worktrees/T-0460 \
    "Reply with exactly the word PONG and nothing else."
{"type":"thread.started","thread_id":"<thread-id>"}
{"type":"turn.started"}
{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"PONG"}}
{"type":"turn.completed","usage":{"input_tokens":14180,"cached_input_tokens":0,...}}
```

And it reads real file content for real, via its own real sandboxed tool call (not a special
case -- this is the exact same command-execution mechanism that failed over UNC above):

```
{"type":"item.started","item":{"type":"command_execution","command":"/bin/bash -lc 'head -n 1 CLAUDE.md'", ...}}
{"type":"item.completed","item":{"type":"command_execution","command":"/bin/bash -lc 'head -n 1 CLAUDE.md'",
  "aggregated_output":"# assembled\n","exit_code":0,"status":"completed"}}
{"type":"item.completed","item":{"type":"agent_message","text":"# assembled"}}
```

`CLAUDE.md`'s real first line is `# assembled` -- this is a genuine read, not a hallucinated
answer.

**Resolution: the runtime question resolves in favor of a validated path that works, but it is
"install the native Linux build and run it natively inside WSL," not either of the two
Windows-side options the card enumerated.** The mode-bit/ownership hazard the card named for the
UNC route never became relevant, because the working route never crosses that boundary at all.

## 2. Least-privilege and read-only-on-source, demonstrated

Asked (same native-Linux setup) to write a file:

```
{"type":"item.completed","item":{"type":"agent_message",
  "text":"The write failed. Error message verbatim:\n\n```text\n/bin/bash: line 1: codex-write-probe.txt: Read-only file system\n```"}}
```

That's a kernel-level `EROFS` from bash itself, not a prompt-level refusal -- `codex exec -s
read-only` bind-mounts the filesystem read-only via its Linux sandbox (`bwrap`/bubblewrap,
present under the npm package's `vendor/.../codex-resources/bwrap`), so "read-only" is an OS
guarantee here, not an instruction the model could be talked out of.

```
$ git status --porcelain   # before AND after every probe above
(empty)
$ node -e "...fs.statSync('CLAUDE.md')..."
mode 664 uid 1000 gid 1000   # unchanged ext4 worktree file -- no UNC crossing, so no mode-bit hazard either
```

`CodexCliRunner.buildInvocation()` (`tools/board/src/runner/codexCliRunner.js`) hardcodes
`-s read-only --skip-git-repo-check` into argv; the sandbox mode is **not** a constructor option
or a `start()` parameter (see its class docstring) -- there is no input, including a hostile
string placed in the prompt itself, that reaches argv as a flag. Tested explicitly:
`codexCliRunner.test.js`'s "never emits a flag that bypasses the sandbox..." and "has no
constructor or buildInvocation option that can change the sandbox mode..." cases feed
`--dangerously-bypass-approvals-and-sandbox` and `-s danger-full-access` through every available
input channel and assert none of it reaches argv.

**Grants enumerated, each with why it's needed (the env allowlist in
`codexCliRunner.js`'s `DEFAULT_ENV_ALLOWLIST`):**

| Var | Why needed |
|---|---|
| `PATH` | Codex spawns its own command-execution children (bash/powershell) for tool calls; without `PATH` those children can't resolve `bash`/`head`/etc. |
| `HOME` | ordinary process home-dir resolution (not Codex-specific) |
| `LANG`, `LC_ALL`, `TERM`, `TZ` | locale/terminal plumbing, same as `ClaudeCliRunner`'s identical set |
| `CODEX_HOME` | points at the auth/config directory this adapter authenticates against -- explicit rather than inherited, so a reviewer run never silently falls back to some other identity's default `~/.codex` |

**Nothing else is in the allowlist.** No network credential beyond what `CODEX_HOME` resolves, no
write-capable board API grant, no `git push`/`gh` access. `codexVerdictPublisher.js`'s own test
("the publisher is ordinary, deterministic code") asserts its return shape has no `merge` or
`approved` key and nothing in the pipeline from "model text on stdout" to "verdict archive entry"
passes through any call the model's own output could have made directly -- the model never has a
tool that writes to `tasks/.verdicts/`; only the separate, non-sandboxed Node process running
`runCodexReview.js` does, after the child has already exited.

**Unused-grant check:** every var in the allowlist above is used by this run (`PATH` by the
sandboxed command-execution children, `CODEX_HOME` by auth, the rest by ordinary process setup).
Nothing broader was requested or granted -- the real review ran with exactly this set, no `sudo`,
no `--dangerously-bypass-approvals-and-sandbox`, no network access beyond the OpenAI API call
itself.

## 3. Authentication, validated non-interactively, no secret anywhere

`CODEX_HOME` pointed at the existing Windows-side Codex directory
(`/mnt/c/Users/<windows-user>/.codex`). A login file was found there and used. Nothing about its
contents is recorded in this document. Every `codex exec` in this spike ran with no TTY, no
browser and no interactive prompt, and authenticated every time (the `PONG` and real-file-read
probes both exited 0 with no auth error). No run log, prompt, stdout capture or this document
contains a credential value.

**What this does not validate:** the credential reused here is a developer's own interactive login
on a Windows machine, reached read-only from WSL. That is adequate to prove the mechanism
(non-interactive auth works at all, under the board's restricted env allowlist) but it is not a
production credential story: a board job should authenticate as its own least-privilege service
identity. **This is the spike's most important "assumed, not proven" item** -- see §13.

## 4. The one real review (October, older adapter)

**Exactly one, made on 2026-10-21 at the commit named below, with the adapter as it was then. No new real review was made with the adapter as changed since.** Job id `T-0460-2026-10-21T12-19-45-975Z` (minted by `createRunLog`, the same
function `runOrchestrator.js` uses for every other agent's run -- see §9), dispatched against
**this card's own real worktree, at commit `2abe5f97097d1779a74775ceaef177036bb56503`** (the
`codexResultExtractor.js` implementation commit, at the time this review ran). Invoked by
`tools/board/scripts/runCodexReview.js`, which calls `CodexCliRunner.start()` the same way
`runOrchestrator._runPhase` calls any `AgentRunner.start()` -- see §9 for exactly what's reused
and what isn't yet.

Real cost/usage, straight from the CLI's own `turn.completed` event, never estimated:

```json
{"input_tokens":109025,"cached_input_tokens":79616,"cache_write_input_tokens":0,"output_tokens":1429,"reasoning_output_tokens":25}
```

Wall-clock: **44746 ms** (started `2026-10-21T12:19:45.976Z`), exit code 0, not timed out.

**The raw structured result, exactly as returned** (extracted by `codexResultExtractor.js` from
the model's final `agent_message`, before any reformatting):

```json
{
  "job": {
    "jobId": "T-0460-2026-10-21T12-19-45-975Z",
    "ticketId": "T-0460",
    "sprintId": "spike"
  },
  "reviewedSha": "2abe5f97097d1779a74775ceaef177036bb56503",
  "acceptanceCriteriaVersion": "2026-10-21",
  "outcome": "CHANGES_REQUESTED",
  "findings": [
    {
      "file": "tools/board/src/runner/codexVerdictPublisher.js",
      "line": 91,
      "evidence": "Duplicate detection and append are separate asynchronous operations without locking. An in-memory reproduction with two concurrent identical deliveries returned published twice and appended two entries, violating exactly-once delivery."
    },
    {
      "file": "tools/board/src/runner/codexVerdictPublisher.js",
      "line": 134,
      "evidence": "Identity validation omits job.sprintId. A schema-valid payload with a different sprintId can publish PASS instead of being rejected."
    },
    {
      "file": "tools/board/src/runner/codexVerdictPublisher.js",
      "line": 143,
      "evidence": "Missing or empty currentHead bypasses HEAD validation. An in-memory reproduction with currentHead omitted published PASS without confirming the reviewed revision is current."
    }
  ],
  "checksPerformed": [
    "Ran git rev-parse HEAD and confirmed the exact requested SHA.",
    "Inspected codexCliRunner.js, codexVerdictPublisher.js, codexVerdictSchema.js, publisher tests, and verdictArchive.js.",
    "Ran npx vitest run test/runner/codexCliRunner.test.js test/runner/codexVerdictPublisher.test.js test/runner/codexVerdictSchema.test.js test/runner/codexResultExtractor.test.js from tools/board; exited 1 before tests started.",
    "Ran Node reproductions using injected in-memory archive functions; confirmed duplicate concurrent publication and publication with mismatched sprint identity and absent currentHead."
  ],
  "limitations": [
    "Vitest startup was blocked by EROFS when Vite attempted to create a bundled configuration file under node_modules/.vite-temp; no test results were obtained.",
    "Review was bounded to the requested modules and supporting publisher code. No files were modified."
  ]
}
```

**This verdict is genuine, not rubber-stamped, and all three findings are real.** The command log
inside the run's own NDJSON stream shows it actually executing reproduction scripts (via its
read-only `bash` tool call) rather than asserting from static reading alone -- e.g. it ran a
`node --input-type=module` snippet that called `publishCodexVerdict` twice concurrently via
`Promise.all` with injected in-memory archive functions, and reported the real result (`published`
twice, 2 entries) before writing finding #1. All three findings were fixed in this card's own follow-up commits, test-first. The
card's own instruction is "exactly ONE... do not broaden to a batch" -- the fixes that followed
were **not** a second review; they were ordinary bug-fixing in response to the one review's
output, exactly the workflow a production wiring would produce.

Its own self-reported limitation is itself a finding worth keeping: `npx vitest run` failed with
`EROFS` under the read-only sandbox when Vite tried to write a bundled temp config under
`node_modules/.vite-temp` -- **a read-only reviewer cannot actually execute a test suite that
needs its own scratch-write, even a transient one, and it said so rather than silently claiming
"tests passed."** That's the structured verdict's `limitations` field doing exactly the job it
exists for. A production wiring needs its own answer to this (a writable scratch dir mounted
alongside the read-only source tree, most likely) -- noted as unresolved in §13, not solved here. The review prompt no longer asks the reviewer to run tests; it says they cannot run in the read-only sandbox and asks for that under `limitations`.

## 5. Structured result schema

`tools/board/src/runner/codexVerdictSchema.js`'s `validateCodexVerdictPayload` is the schema,
enforced as plain data validation (20 test cases in `codexVerdictSchema.test.js`): `job.{jobId,
ticketId, sprintId}` all required non-empty strings; `reviewedSha` a 40-hex-char git SHA;
`acceptanceCriteriaVersion` a non-empty string; `outcome` exactly one of `PASS` /
`CHANGES_REQUESTED` / `BLOCKED` (`CODEX_VERDICT_OUTCOMES`); `findings[]` each carrying `file`
(string), `line` (a safe whole number from 0: -1 and 9007199254740992 are refused, 0 is accepted),
`evidence` (string); `checksPerformed[]` and `limitations[]` both string arrays. **The schema is
exact:** an unknown field in the result, in `job` or in a finding makes the result invalid -- a
`PASS` carrying an extra `"blockingIssues"` is no longer accepted with the field silently dropped.
(Tests: `codexVerdictSchema.test.js`.) §4 above is this schema satisfied by a real run, made in
October with the older adapter, not a synthetic example.

## 6. A failed process or invalid result is BLOCKED, never PASS

`codexVerdictPublisher.js`'s `runResult.kind !== "payload"` branch (non-zero exit, spawn error,
timeout) and its schema-invalid branch both append `outcome: "BLOCKED"` and nothing else --
there is no code path from "process failed" or "payload doesn't validate" to `PASS`. Tested
explicitly, one case per failure mode, in `codexVerdictPublisher.test.js`'s "failed process or
invalid result is BLOCKED, never PASS" block: non-zero exit, timeout, truncated/unparseable JSON,
a payload missing `outcome` entirely, and a payload missing `findings` entirely -- each asserts
`result.outcome === "BLOCKED"`, and the truncated-JSON case additionally asserts the entry text
never matches `/no findings/i`, i.e. it never silently degrades into looking like a clean pass.

**How a result is accepted (`codexResultExtractor.js`).** A failed or ambiguous answer must not
publish `PASS`, so the extractor looks at how the turn ended, not only at the last message. A
result is accepted only when all of this holds; anything else is a `parse-failure` with its own
reason, and so `BLOCKED`:

- no line and not the result holds a **name twice in one object** (`duplicate-name`).
  `JSON.parse` keeps the last of two equal names, so `"outcome":"CHANGES_REQUESTED","outcome":"PASS"`
  would have published `PASS`. `codexStrictJson.js` is a small decoder that refuses a repeated name at
  every level and compares decoded names (`"\u006futcome"` equals `"outcome"`); the extractor uses it
  for every event line and for the result, and the token counter uses it for every line it reads. A
  decoder error never ends up in the branch that skips stray text. (`streamParser.js`, shared with
  the board, is unchanged);
- there is no `turn.failed` (`turn-failed`) and no top-level `error` event (`error-event`). An
  `item.completed` whose item has type `error` is only a warning (§1) and stays allowed;
- every line after the first readable event is readable (`unreadable-line`), and so is a line before
  it that starts with `{` (a cut-off first event). Other stray text before the first event, such as
  `Reading additional input from stdin...`, is still tolerated;
- the last non-empty line is a readable `turn.completed` (`turn-not-completed`) -- a normal run ends
  this way;
- **only one clean turn counts** (`multiple-turns`, `message-in-progress`): one `turn.completed`, at
  most one `turn.started` (a missing one is allowed), no `turn.started` after a completed
  `agent_message`, and no `item.started` or `item.updated` for an `agent_message` after the last
  completed one. This rule is only for the extractor: the token counter still adds up several turns;
- only the **last** `agent_message` counts, also when its text is missing
  (`last-message-without-text`) or is no result (`invalid-json`); there is no way back to an earlier
  message;
- that message is exactly one fenced JSON block with nothing but whitespace around it, or bare JSON
  (`not-exactly-one-block` otherwise), and parses to an object (`not-an-object`).

What a normal run looks like (87 real logs, December 2026): one `turn.started`, one `turn.completed`
as the last line, no top-level `error`, and a `usage` with whole numbers; the largest log was 1.3 MB.
None of the rules above refuses such a run.

Tests: `codexResultExtractor.test.js`, cases 1 to 4 of the earlier round and cases 1 to 8 of
"round 7: strict reading of the output"; `codexStrictJson.test.js`; and `runCodexReviewJob.test.js`
cases 5 and 13 (a valid `PASS` followed by a `CHANGES_REQUESTED` block, or a repeated `outcome` with
`PASS` last, child exit 0, real extractor and publisher: one `BLOCKED` entry, no `PASS`, non-zero
exit code).

**What the runner refuses to lose (`codexCliRunner.js`).** The runner flags these on the run; the job
turns each into `BLOCKED`:

- the token counter never reads a last line that has no newline while the child runs; the rest is
  read exactly once, before `run.closed` settles (not on `exit`), so a last `turn.completed` over the
  limit that arrives after `exit` and before `close` still sets `budgetExceeded`;
- with a token limit set, `usage` must be usable: `input_tokens` and `output_tokens` safe whole
  numbers from 0, and `reasoning_output_tokens` too when present. A missing or bad `usage`, a count
  with its name twice, or a line that cannot be read after the first event sets `usageInvalid`
  (reason `usage-invalid`). **Whole numbers are written as whole numbers:** `500000.00000000001`
  decodes to 500000 and `-1e-400` to -0, so the decoded value cannot tell them from a plain count.
  `codexStrictJson.js` therefore keeps the number as written (`rawNumbers`, a side table keyed by the
  object that holds it), and the three counts in a `turn.completed` event must match
  `^(?:0|[1-9][0-9]*)$` as well as be safe whole numbers. The same holds for `line` in a finding: the
  extractor replaces a `line` that was not written plainly (`1.0`, `1e3`, `-0`,
  `0.99999999999999999999`) by its text, so the schema refuses it (`schema-invalid`). Everywhere else
  numbers are read as before, also in other fields with the same names. In 153 real logs all 629 such
  numbers have the plain form. Tests: `runCodexReviewJob.test.js` "whole numbers", `codexStrictJson.test.js`;
- stdout is decoded once, as a stream, by a UTF-8 decoder that refuses bad bytes. A character split
  between two chunks stays whole; a bad byte, or an unfinished character at the end (the decoder is
  flushed first, then the last line is read, then `run.closed` settles) sets `decodeError` (reason
  `output-not-utf8`). The run log still gets the raw chunks;
- at most 32 MiB of stdout (`maxStdoutBytes`, an option of the class so tests can use a small one).
  The bytes are counted before anything is stored or passed on; above the limit `outputTooLarge` is
  set, the group is ended and nothing more is kept (reason `output-too-large`). Of stderr only the
  last 64 KiB are kept.

**How a run ends without a result.** The job (`runCodexReviewJob`, `runCodexReview.js:191`)
publishes `BLOCKED` with one of these reasons: `process-group-not-confirmed-gone`, `setup-error`
(listeners, stdin, timer or a pipe could not be set up or broke after the spawn, and the group end is
confirmed), `spawn-error` (a missing program: the `error` event arrives after `start()` returned),
`budget-exceeded`, `timeout`, `close-timeout`, `output-too-large`, `output-not-utf8`, `usage-invalid`
(these three come after `close-timeout` and before `killed`), `killed` (`kill(run)` was called and no
limit explains it; a clean exit code after it proves nothing), `non-zero-exit`.

**A run always settles.** The time limit, the token limit and the output limit call `kill(run)`, which
marks the run `killed` before the first signal and ties the ending of the group to `run.closed`.
If the ending says `gone: false` (for example every signal fails with EPERM) and neither `exit` nor
`close` follows, `run.closed` settles at once with `exitCode: null` and the job reports
`process-group-not-confirmed-gone`, keeping the lease and the runstate. If it says `gone: true`,
`run.closed` waits at most `closeGraceMs` for `close` and then settles, also without `exit`/`close`;
a grace time already running is never extended, and a grace of 0 means no extra wait. The job then
reports the reason that caused the kill, not `close-timeout`. An ordinary `exit` works as before:
output drains until `close` or the close limit. The output is finalized exactly once and every timer
of the run is cleared when it settles. When a run settles without `close`, the child's three pipes
are destroyed and the child is `unref()`'d, so a leftover process that holds a pipe cannot keep Node
alive after the exit code is decided (case 6 runs a separate Node process to show it). The job ends
the group first and only then waits for the run log, so a held-back log write cannot delay the
ending (case 7).

**The ending itself (`terminateGroup`, `codexCliRunner.js:476`).** It never rejects and always
settles. The one ending is stored on the run before the first probe; the first probe and the first
SIGTERM still go out at once. It has its own time limit (escalation + wait after SIGKILL + a small
margin) on a timer that does not depend on the waits between probes and is not unref'd: an
unexpected error inside the ending (including a wait that throws), or that limit, gives
`{ gone: false }`, and a late callback of a held-back wait then probes and signals nothing (cases
3 and 4). EPERM from a probe or a signal is no proof and does not stop the escalation; **ESRCH from a
probe or from SIGTERM/SIGKILL proves the group gone**, and then nothing is probed or signalled again
(case 9). Waits use `performance.now()`, so a jumping clock cannot lengthen or shorten them (case 8).
The escalation delay is an option of the class (`escalationMs`), with today's default; a single
call's `escalationMs` still counts. An `error` event on stdout or stderr before the run has settled
sets `run.setupError`, ends the group once and settles `run.closed`; the handlers stay in place, so a
later error neither throws nor starts a second ending (case 10). `exitCodeForResult` (`runCodexReview.js:149`) is zero
only for a published or superseded `PASS`/`CHANGES_REQUESTED`, and for a `duplicate` only when the
existing entry's outcome is `PASS` or `CHANGES_REQUESTED`; a duplicate with a missing, unknown or
`BLOCKED` outcome is non-zero (case 11).

## 7. The deterministic publisher

`publishCodexVerdict` (`codexVerdictPublisher.js`) is ordinary async JS -- no model call inside
it, called *after* the child process has already exited and its stdout has already been fully
captured and parsed by `codexResultExtractor.js`. It validates, in order: cancellation,
process/parse failure -> BLOCKED, schema (§5) -> BLOCKED, identity (`job.jobId`/`ticketId`/
`sprintId`, `reviewedSha`, and `acceptanceCriteriaVersion`, all
matching what was dispatched) -> reject if not, current head vs. dispatched sha -> superseded if
moved (§8a), and only then reaches the one-marker delivery step (§8b) that appends via
`verdictArchive.appendVerdictEntry` (§9). A schema-valid, identity-matching payload naming the right
job/ticket/sprint/sha but a stale `acceptanceCriteriaVersion` would otherwise publish as `PASS`
against a superseded contract for the same commit.
`dispatchedJob.acceptanceCriteriaVersion` is a required field (a caller that omits it gets a thrown
error, not a silent skip) and is part of the identity comparison; a mismatch rejects the same way a
wrong `sprintId` does, and the verified value is persisted on the entry itself
(`entry.acceptanceCriteriaVersion`) rather than only living in the rendered text. Tested in
`codexVerdictPublisher.test.js`'s "rejects a result whose acceptanceCriteriaVersion doesn't match"
and "requires dispatchedJob.acceptanceCriteriaVersion" cases. Its return shape is asserted (test: "never
mutates or returns anything granting merge authority...") to contain only
`status/outcome/entry/reason/errors/freshReviewRequested/currentHead` (plus `markerPath/message`
for `needs-person`) -- no `merge`, no
`approved`, nothing a caller could misread as authority to do anything beyond recording a
verdict. There is no code anywhere that lets the *model's own output* call this function or any
function that writes to the filesystem -- the model's only channel out is stdout text, consumed
by `codexResultExtractor.js` as inert data.

## 8. Head moved, duplicates, cancellation and leftovers

### 8a. A head that moved during review

`publishCodexVerdict`: if `currentHead !== dispatchedJob.dispatchedSha`, the entry is still
appended (never discarded, never applied to the new head) with `heading: "Codex Review:
SUPERSEDED"`, `superseded: true` and `currentHead`, keeping `payload.outcome` as the model said it.
The return value carries `freshReviewRequested: true`. **Where both land:** the entry lands in the
per-card archive `tasks/.verdicts/<card>.jsonl`; the request for a fresh review is that flag on the
returned result and the `superseded`/`currentHead` fields on the entry. Nothing schedules the new
review: that is T-0454's job, and this spike has no scheduler. Test: `codexVerdictPublisher.test.js`,
"a head that moved during review". The one real review did not hit this path; only the unit test
does.

### 8b. One marker per delivery, no automatic recovery

This code does **not** claim exactly-once delivery. For each `(card, delivery id)` the publisher
(`publishEntryAtMostOnce`, `tools/board/src/runner/codexVerdictPublisher.js:123`) creates one marker
file with an atomic temp-file-then-`link` create. What happens next depends on who made the marker:

- **The process that created it** reads the archive, appends the entry, and rewrites its own marker
  as completed. Only that process ever changes or removes its marker.
- **A failed archive read, before the append:** the creator removes its own marker and passes the
  error on, so a second try in the same process publishes.
- **A failed append, or a death after the append began:** the marker stays, because it is unknown
  whether the entry arrived. The next try finds the entry (`duplicate`) or answers `needs-person`.
- **Any marker made by someone else:** a *completed* marker, or an archive entry with this delivery
  id, is `duplicate`. A marker counts as completed only when `completed` is exactly `true` and its
  entry carries this delivery id and one of the outcomes in `CODEX_VERDICT_OUTCOMES`; the text
  `"true"`, a missing entry, another delivery id or an unknown outcome do not count, and the archive
  is then searched as for an unfinished marker. Anything else (a crash, another process still
  working, a malformed marker) is `needs-person`: nothing is appended, the marker stays, and the
  result names its path.
- **Something cannot be read:** a marker whose read fails (other than ENOENT), or the archive when
  it cannot be read while another process's marker exists, is `needs-person` too. Nothing is
  appended, the marker's bytes stay, and the message says what could not be read.

`needs-person` reaches the caller from every branch of the publisher, and the script ends with a
non-zero exit code.

A small gap remains: a marker can appear between our failed create and our read of it; that read
reports it as `duplicate` or `needs-person` and never removes it. What a person has to check before
removing a marker: whether the job that made it is still running, and whether the entry reached
`tasks/.verdicts/<card>.jsonl`.

Tests: `codexVerdictPublisherSingleMarker.test.js` (failed read, failed append, append that landed
and then threw, a marker left by a dead process, a malformed marker, `needs-person` from every
branch, two simultaneous deliveries -- exactly one `published`, one entry, and `duplicate` or
`needs-person` for the other -- and cases 14 to 16: unreadable marker or archive, four bad
completed markers without and with a matching archive entry) and `codexVerdictPublisher.test.js`
(the same result delivered twice gives one entry).

### 8c. Cancellation

A result that arrives after the job was cancelled does not publish: `publishCodexVerdict({
cancelled: true })` returns `{ status: "rejected", reason: "job-cancelled" }` and appends nothing.
The rejection is recorded only in that return value. There is no live cancel signal in this spike;
the case is tested by calling the publisher directly (mocked).

What does exist is `kill(run)` on the runner. It marks the run `killed`, ends the group, and settles
`run.closed` whether or not the child ever emits `exit`/`close` (§6, "A run always settles"). If it
is called after a complete `PASS` was read, the job publishes `BLOCKED`/`killed`, never `PASS`, even
when the child then exits and closes with 0 (case 5, real runner, publisher, lease and runstate,
pretended child). With a confirmed end the lease and runstate are removed; without one they stay and
the reason is `process-group-not-confirmed-gone`.

### 8d. Model text cannot count as a validation result

`selfImprovementTrigger.js` scans archived text for lines such as `## Validation: FAIL (...)`. In
`renderText` (`codexVerdictPublisher.js:32` for `quoteLines`) every line that comes from the model
or from process output starts with `> `, also after CR, U+2028 and U+2029. Test:
`codexVerdictPublisherSingleMarker.test.js`, "model text cannot count as a validation result" puts
that exact line into a finding, the checks, the limitations and a process-output detail, and shows
the rendered archive entry does not match the pattern. **Known remaining effect:** Codex entries
are ordinary archive entries, so they can still push real validation notes out of the five-entry
digest implementers read. Filtering them there belongs to the next slice.

### 8e. One review at a time, and a leftover lease

The review slot is one lease file from `launchReservation.js`. `claimReviewSlot`
(`tools/board/scripts/runCodexReview.js:94`) calls `reserveLaunchSlot` once. If a lease file exists
in any state (live owner, dead owner, released, unreadable) the answer is `claimed: false`, the
reason is `review-lease-present`, the message names the file, and the file is never removed. There
is no pid check and no retry.

Because nobody else deletes a lease, the job deletes its own at the end
(`removeOwnReviewLease`, `runCodexReview.js:118`): only when the lease still names this job's
`jobId`, and only once no process of the review is left. `releaseReservation` is never called for
this slot, since a released lease would stay and refuse every later start.

The lease and the runstate are removed only after a confirmed end of the process group. A group
whose end cannot be confirmed keeps both (and publishes `BLOCKED`). A `start()` that throws keeps
the lease too: a failed spawn is *returned* by `start()` (never thrown), so a throw means nothing is
known about what exists. The log is still closed and the error is passed on; the next start is
refused (case 7). After a successful spawn `start()` does not throw either: a failure while setting
up listeners, stdin or the timer ends the group through `terminateGroup`, settles `run.closed` and
returns the run with `setupError`; the job publishes `BLOCKED` with `setup-error` when the end is
confirmed and `process-group-not-confirmed-gone` otherwise (cases 9 and 13). Without a valid pid
`terminateGroup` answers `gone: false` (and signals no group) unless the spawn is confirmed to have
failed: no child, or no pid and an error whose `syscall` starts with `spawn` (cases 8 and 12).

Two things a person needs to know:

1. **Run the spike on a checkout whose `tasks/.runs` the live board does not manage.** The board's
   start-up clean-up may rewrite a lease there.
2. **Before a person removes a leftover lease file,** they stop other starts and check that neither
   the job named in the lease nor its Codex process is alive.

### 8f. History

Earlier rounds of this card added recovery for stale markers and leases: a second `.takeover`
marker, then pid-liveness reclaim with a byte comparison before each delete. Review found a race in
each. This round removes the recovery instead of patching it again, and the tests of the old
reclaim were deleted. A real lock, and anything that recovers automatically, belongs to the next
slice that connects the job to the live board.

## 9. Reuses the board's existing machinery

| What | File:line | How this spike uses it |
|---|---|---|
| `AgentRunner` interface | `tools/board/src/runner/agentRunner.js:1` | `CodexCliRunner extends AgentRunner`, a sibling of `ClaudeCliRunner`, not a second coordinator |
| Per-run audit log, `BOARD_RUN_ID` | `tools/board/src/runner/runLog.js:13` (`createRunLog`) | Created only after the claim is held, with the job id in its key so two starts under one clock never share a log; its `runId` is the child's `BOARD_RUN_ID` |
| Verdict archive | `tools/board/src/lib/verdictArchive.js:27`, `:44` | The publisher appends and reads through these, the store `runOrchestrator` already writes Claude verdicts to |
| Reservation lease | `tools/board/src/runner/launchReservation.js:91` (`reserveLaunchSlot`), `:26` (`DuplicateReservationError`) | One attempt for the single review slot. `releaseReservation` is not used |
| Atomic exclusive create | temp file plus `fs.link`, as in `launchReservation.js:91` | The publisher's one marker per delivery |
| Runstate | `tools/board/src/runner/runState.js:43`, `:54`, `:63`, `:135` | The subject's runstate is read only (`readRunState`, `isRunLive`); the job writes and clears its own `<card>.codex-review` key |
| Kill escalation delay | `tools/board/src/runner/runState.js:252` (`DEFAULT_KILL_ESCALATION_MS`) | The SIGKILL delay in `CodexCliRunner.terminateGroup` (`codexCliRunner.js:476`) |

**What the existing reaper does and does not do.** `orphanReaper.js` sweeps real board cards by
their id. It does **not** look at the `<card>.codex-review` runstate or at the review lease, so it
does not recover a review job. A review that dies leaves its lease (and maybe its runstate); the
next start is refused and a person is asked (§8e). `codexBoardKillRecovery.test.js` is mocked and
covers how the reaper treats a card's own run when a Codex child outlives the board, not the review
job.

**Not wired in, deliberately:** `runOrchestrator.js`'s `_runPhase`, the one call site that starts
every phase, is where a real `agent: "codex-reviewer"` branch would plug in. This spike does not
touch it, and `boardOwnership.js` is not used. `runCodexReview.js` mirrors the lifecycle
(`createRunLog`, `start`, runstate write and clear, a reservation claim) but is run by hand, not
dispatched by the live orchestrator. It is a runtime and runner experiment, not completed board-job
integration.

**Where it plugs into the planned work.** T-0444 (review state bound to the final head) would turn
§8a's per-publish `currentHead` comparison into board-wide, persistent state. T-0446 (receipts)
would wrap the cost and usage in §10 in a snapshot-bound form. T-0454 (event wake-up) would call
this job instead of a person running the script. None of those exist in this worktree; this doc
names the seam, not their code.

## 10. Cost and usage

Stated in full in §4, for the one real review made in October: `input_tokens: 109025`,
`cached_input_tokens: 79616`, `output_tokens: 1429`, `reasoning_output_tokens: 25`, wall-clock
`44746 ms`. The evidence file `T-0460-codex-review-evidence.json` is attached to the live card
(through the attachments API, in October); this round did not change it. The script's own local
evidence file under `tasks/.verdicts/` is not committed: `tasks/.runs/` and `tasks/.verdicts/` are
listed in `.gitignore` (the rest of `tasks/` is not ignored). The committed record is this
document.

## 11. Bounded runtime and budget

**Wall-clock:** enforced before the fact. `CodexCliRunner.start({ timeoutMs })` arms a timer that
ends the process group when it fires (default `DEFAULT_TIMEOUT_MS`, 10 minutes,
`codexCliRunner.js:20`). The real review ran under an 8-minute budget and finished in 44.7 s.
**Each of the three limits (time, token, output) is only a trigger:** what matters is that the run
then always settles and the job always ends, even if the kill fails (EPERM), a wait throws or a wait
never returns -- see §6, "A run always settles". Tests: `runCodexReviewJob.test.js`, "ending a run",
cases 1 to 4, once for each limit, with a pretended child and a fake `killFn`.

`CODEX_REVIEW_TIMEOUT_MS` is read by `parseReviewTimeoutMs` (`runCodexReview.js:389`), called from
`runFromEnv` (`runCodexReview.js:406`), the step `main()` uses; the job function is a parameter, so a
test reaches the check without starting a review. It must be a plain decimal whole number from 1 to
2147483647 (Node shortens a larger timer delay to 1 ms), or not set (the default). `abc`, `0`, `-1`,
`1.5`, `1e3`, an empty text and `2147483648` end the script with a clear message and a non-zero code
before anything is claimed or started. `timeoutMs: 0` in the runner's own tests is unchanged. Tests:
`runCodexReviewJob.test.js` case 14.

**Token ceiling: reactive.** `codex exec` has no pre-spend cap in this version. The runner sums
`turn.completed` usage from stdout and ends the group when the total passes `maxTotalTokens`
(`DEFAULT_MAX_TOTAL_TOKENS`, 500,000, `codexCliRunner.js:31`). It only learns usage after a turn
completes, so it can notice an overspend after the turn that caused it was already billed. **It is
not a guaranteed maximum.** The job reads `run.budgetExceeded` and publishes `BLOCKED` with reason
`budget-exceeded`. Whether a reactive bound is acceptable, or a pre-spend ceiling is needed, is a
scope decision for the product owner; this round does not settle it. Tests: `codexCliRunner.test.js`
("token budget" block) and `runCodexReviewJob.test.js` (mocked; no real run went over budget).

**Protections added after the real review in October:** the unique job id and the claim before the
run log; one try/finally clean-up; the process-group termination that survives a leader that exits
on SIGTERM; the close-after-exit wait; the `spawn-error` path; the `needs-person` answers; the
quoting of model text; and the prompt change that stops asking the read-only reviewer to run tests.
None of these was exercised by a real model review.

## 12. Edge cases from the card

| Edge case | What happened |
|---|---|
| Windows binary through `\\wsl$\` | Tried first and broken for file I/O (§1a); not used in the working path, so the mode-bit hazard was not exercised |
| Codex altering the worktree it reviews | A write attempt hit kernel `EROFS` (§2); `git status --porcelain` was clean before and after every probe and the real review |
| A verdict that cannot be parsed | `codexResultExtractor.js` returns `parse-failure`, never an empty payload; the publisher turns it into `BLOCKED` (§6) |
| Two starts at the same moment | One claims the lease and spawns one child. The other is refused with `review-lease-present`, naming the file, and publishes its own `BLOCKED` under its own job id, so it cannot hide the winner's verdict. Real `launchReservation.js` and real publisher, fake child: `runCodexReviewJob.test.js`, "unique job ids". A lease left behind in any state refuses the next start; a person decides (§8e) |
| A dead parent whose Codex child lives | **A dead job publishes nothing.** It leaves its lease (and maybe its runstate) as they are. The next start is refused (`review-lease-present`), starts no child, and publishes its own `BLOCKED` under its own job id; the old files stay untouched and a person decides (§8e). Real lease and runstate left behind, no job alive: `runCodexReviewJob.test.js` case 10. Only a *living* job that cannot confirm the end of its group publishes `BLOCKED`/`process-group-not-confirmed-gone`, keeps the lease and runstate, and never reports PASS (case 6, real runner and lease with a child that has no valid pid; also mocked with `gone: false`). The subject card is never touched; it shows only the `BLOCKED` entries |
| Timeout and cancellation | Timeout: `BLOCKED`/`timeout` after the group is ended; cancellation: §8c. Both tested with fakes. The subject card shows the `BLOCKED` entry or nothing |
| Auth under the board's restricted env | `DEFAULT_ENV_ALLOWLIST` is the enforced list (§2); the real review authenticated with only that env |
| The subject card being mid-run | Checked before anything is claimed: `readRunState` on the subject's bare `taskId` plus `isRunLive` (`runState.js:54`, `:135`), read only. A live run refuses with `BLOCKED`/`subject-mid-run` |
| A reviewer reviewing its own work | **Happened here, knowingly:** the one real review looked at T-0460's own changes. A mechanism would be to compare the commit authors of the reviewed range (`git log <base>..<sha> --format=%ae`) with the card's `agent:` field and refuse on a match. Nothing in this spike does that comparison |
| A verdict that validates but describes a different job | Rejected before anything is appended (§7) |
| A result after cancellation | §8c |
| Output and failures lost | Real small child processes started by the tests (`codexCliRunnerLifecycle.test.js`): output between `exit` and `close` is kept; a very fast child is read completely; a missing program ends as `spawn-error` instead of hanging |
| A process of a review surviving it | Real detached process group: a leader that exits on SIGTERM and a child that ignores it; the child is gone after the existing delay. A group that cannot be confirmed gone keeps the lease and runstate and reports `BLOCKED`. Tests signal only processes they started |

## 13. This spike's own limits

**No real review was made with the strict reading of the output, or with the new ending of a run.**
The one real review is from October 2026 (§4, older adapter, commit `2abe5f97`). Nothing since --
including the rules of §5, §6 and §11 for repeated names, one clean turn, usage, whole numbers, UTF-8
and output size, the timeout check, and the settling and ending of a run -- was run against a real
Codex process; they are tested with small real child processes, pretended children and fake `killFn`s
only. Cases 1 to 4 and 8 to 10 of "the 10 cases for ending a run" use pretended children; case 6
uses a real separate Node process with a real detached child; cases 5 and 7 use a pretended and a
real child.

**Open, on purpose, and named here:** a write error of the runstate, the run log or the evidence file;
a file operation that never ends, which can still hold up the job; a limit on the number of events;
the order of two reasons that are both `BLOCKED`; an ordinary `exit` without `close` when the grace
time is set to 0 (the script never does); and the check of `usage` when the token limit is switched
off (the script never does).

**Proven on this machine, with evidence above:**

- The native Linux Codex build runs non-interactively against a real board worktree, authenticates
  without a prompt, reads real files, and is blocked from writing by a kernel-enforced sandbox.
- One real review (October, older adapter) produced a structured, schema-valid
  `CHANGES_REQUESTED` verdict with three real findings, all fixed.
- The publisher's identity, schema, head and `needs-person` behaviours, the claim, the process-group
  clean-up and the output handling are each tested, with real child processes where the card asks
  for them.

**Mocked:** cancellation (a direct call), the publisher failing mid-way, a runner that reports a
group it cannot confirm gone, a child without a pid (a fake emitter), `codexBoardKillRecovery.test.js`.
**Real in the tests:** the lease and runstate files, the archive, the extractor and the publisher
(cases 5 to 10), and small child processes for the runner (cases 12 and 13, the group tests).
**Assumed, not proven:**

- **`main()` has the card id and the acceptance version fixed in the code**
  (`runCodexReview.js:416` and `:421`: `T-0460` and `2026-10-21`). Both must come from the job before any live
  use; as it stands the script can only review this card against that version.

- **Production credentials.** The review used a developer's own interactive login through
  `CODEX_HOME`. A board job needs its own least-privilege service identity; none was built.
- **Board wiring.** `runOrchestrator.js`'s dispatch table is untouched. Nothing proves a
  `CodexCliRunner` behaves inside the live orchestrator's phase sequencing, heartbeat or reaper.
- **A writable scratch path.** A read-only reviewer cannot run tests that need scratch writes; the
  prompt now says so and asks for it under `limitations`. No fix was attempted.
- **No automatic recovery.** A leftover lease or marker refuses and asks a person (§8). A real lock
  and any recovery belong to the next slice.
- **Pid reuse and the probe gap.** The process-group check probes with signal 0 and signals again
  only until ESRCH. A small gap between a probe and a signal remains, and a pid can in principle be
  reused; the code stops signalling the moment ESRCH proves the group empty.
- **Author versus reviewer.** The mechanism is named in §12, not built.

**The one real review is old.** It was made on 2026-10-21 at commit
`2abe5f97097d1779a74775ceaef177036bb56503` with the adapter as it was then. **No new real review
was made with the adapter as changed in this round.** Everything that changed since is covered by
tests and fakes only.

**A working adapter is milestone 1, not readiness,** as the working agreement says
(`docs/design/working-agreement.md`, "Readiness"). It does not establish the service identity, the
dispatch wiring, the scratch-writable review environment or recovery the board would depend on.

## 14. Test status and gitleaks

- `cd tools/board && npx vitest run`: all test files pass at this round's head (269 files, 5902
  tests), including this card's: `codexVerdictSchema.test.js`,
  `codexResultExtractor.test.js`, `codexCliRunner.test.js`, `codexCliRunnerLifecycle.test.js`,
  `codexVerdictPublisher.test.js`, `codexVerdictPublisherSingleMarker.test.js`,
  `runCodexReviewJob.test.js`, `codexBoardKillRecovery.test.js`.
- `npm run lint` from `tools/board/`: clean.
- `git status --porcelain`: empty before stopping.
- **gitleaks: not run.** No persona holds a grant to execute it. New content was kept free of
  secret-shaped strings by construction (no tokens, keys or login-file contents appear), and
  placeholders such as `<windows-user>` and `<board-checkout>` stand in for local paths. That is a
  manual check, not a scan.
