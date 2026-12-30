import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

// T-0527: stopping a run through its own systemd scope. Only processes of that run are in the
// scope, so unlike a process group number it can never name somebody else's program. The record a
// run keeps about itself is `{ unit }`; everything here takes just that.

const execFileP = promisify(execFile);

const DEFAULT_TIMEOUT_MS = 3000;
const UNIT_RE = /^[A-Za-z0-9:_.-]+\.scope$/;
const GONE_RE = /not loaded|not found|no such unit|could not be found/i;

/** A unit name no other run shares, not even a second run of the same card. */
export function scopeUnitName(taskId = "run") {
  const safe = String(taskId).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40) || "run";
  return `assembled-run-${safe}-${randomUUID().slice(0, 12)}.scope`;
}

function validUnit(record) {
  return record && typeof record.unit === "string" && UNIT_RE.test(record.unit) && !record.unit.startsWith("-");
}

function systemctlEnv(env) {
  const out = { PATH: env?.PATH ?? process.env.PATH };
  for (const key of ["XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "HOME"]) {
    if (env?.[key] !== undefined) out[key] = env[key];
  }
  return out;
}

function withLimit(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`systemctl did not answer within ${ms} ms`)), ms);
    if (typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/**
 * Sends `signal` to every process of the scope. Never throws and never waits longer than
 * `timeoutMs`. Resolves `{state}`: "sent", "gone" (the scope no longer exists: nothing was done),
 * or "failed" (with `error`).
 */
export async function stopRunScope(
  record,
  { signal = "SIGTERM", systemctl = "systemctl", execFileFn = execFileP, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}
) {
  if (!validUnit(record)) return { state: "failed", error: new Error("no usable scope unit recorded") };
  try {
    await withLimit(
      execFileFn(systemctl, ["--user", "kill", `--signal=${signal}`, "--kill-whom=all", record.unit], {
        env: systemctlEnv(env),
        timeout: timeoutMs
      }),
      timeoutMs
    );
    return { state: "sent" };
  } catch (error) {
    const text = `${error?.stderr ?? ""} ${error?.message ?? ""}`;
    if (error?.code === 5 || GONE_RE.test(text)) return { state: "gone" };
    return { state: "failed", error };
  }
}

/** Whether the scope still exists and has processes: true, false, or null when that is unknown. */
export async function isScopeActive(
  record,
  { systemctl = "systemctl", execFileFn = execFileP, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}
) {
  if (!validUnit(record)) return null;
  try {
    await withLimit(
      execFileFn(systemctl, ["--user", "is-active", "--quiet", record.unit], {
        env: systemctlEnv(env),
        timeout: timeoutMs
      }),
      timeoutMs
    );
    return true;
  } catch (error) {
    // is-active exits 3 for inactive/unknown units; anything else says nothing about the scope.
    return error?.code === 3 || error?.code === 4 ? false : null;
  }
}
