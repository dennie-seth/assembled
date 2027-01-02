import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

// T-0527: stopping a run through its own systemd scope. Only processes of that run are in the
// scope, so unlike a process group number it can never name somebody else's program. The record a
// run keeps about itself is `{ unit }`; everything here takes just that.

const execFileP = promisify(execFile);

/** Time limit of one systemd call. */
export const DEFAULT_TIMEOUT_MS = 3000;
const UNIT_RE = /^[A-Za-z0-9:_.-]+\.scope$/;

/** True only for a message that says of exactly this unit that it is not loaded or not found. */
function saysUnitGone(unit, text) {
  const u = unit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^A-Za-z0-9:_.-])${u}\\s+(?:is\\s+)?(?:not loaded|not found|could not be found)`, "i").test(text);
}

/** A unit name no other run shares, not even a second run of the same card. */
export function scopeUnitName(taskId = "run") {
  const safe = String(taskId).replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 40) || "run";
  return `assembled-run-${safe}-${randomUUID().slice(0, 12)}.scope`;
}

function validUnit(record) {
  return record && typeof record.unit === "string" && UNIT_RE.test(record.unit) && !record.unit.startsWith("-");
}

function systemctlEnv(env) {
  // LC_ALL=C: messages are matched as text, so they must not be translated.
  const out = { PATH: env?.PATH ?? process.env.PATH, LC_ALL: "C" };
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
    if (saysUnitGone(record.unit, text)) return { state: "gone" };
    return { state: "failed", error };
  }
}

/**
 * Whether the scope still has processes. false only when it is gone: not loaded, or inactive/failed
 * with an empty ControlGroup. true for every other readable state; null when it cannot be read.
 */
export async function isScopeActive(
  record,
  { systemctl = "systemctl", execFileFn = execFileP, timeoutMs = DEFAULT_TIMEOUT_MS, env = process.env } = {}
) {
  if (!validUnit(record)) return null;
  try {
    const res = await withLimit(
      execFileFn(
        systemctl,
        ["--user", "show", "--property=LoadState", "--property=ActiveState", "--property=ControlGroup", record.unit],
        { env: systemctlEnv(env), timeout: timeoutMs }
      ),
      timeoutMs
    );
    const props = {};
    for (const line of String(res?.stdout ?? "").split("\n")) {
      const at = line.indexOf("=");
      if (at > 0) props[line.slice(0, at)] = line.slice(at + 1).trim();
    }
    if (props.LoadState === undefined || props.ActiveState === undefined || props.ControlGroup === undefined) return null;
    if (props.LoadState === "not-found") return false;
    if ((props.ActiveState === "inactive" || props.ActiveState === "failed") && props.ControlGroup === "") return false;
    return true;
  } catch {
    return null;
  }
}

/**
 * T-0525: the process ids that are in the scope right now, for a reader that must not trust a bare
 * number. Resolves an array (empty for a scope without a cgroup: it is gone), or null when the
 * list cannot be read (no valid unit, systemctl failing or silent, the cgroup file unreadable).
 * Never throws; the whole call, systemctl and file read together, has its own time limit.
 */
export async function listScopeProcesses(
  record,
  {
    systemctl = "systemctl",
    execFileFn = execFileP,
    readFileFn = (file) => readFile(file, "utf8"),
    timeoutMs = DEFAULT_TIMEOUT_MS,
    env = process.env,
    cgroupRoot = "/sys/fs/cgroup"
  } = {}
) {
  if (!validUnit(record)) return null;
  try {
    return await withLimit(
      (async () => {
        const res = await execFileFn(systemctl, ["--user", "show", "--property=ControlGroup", record.unit], {
          env: systemctlEnv(env),
          timeout: timeoutMs
        });
        const line = String(res?.stdout ?? "")
          .split("\n")
          .find((l) => l.startsWith("ControlGroup="));
        if (line === undefined) return null;
        const group = line.slice("ControlGroup=".length).trim();
        if (group === "") return [];
        if (!group.startsWith("/") || group.split("/").includes("..")) return null;
        const text = String(await readFileFn(`${cgroupRoot}${group}/cgroup.procs`));
        const pids = text
          .split("\n")
          .filter((l) => l.trim() !== "")
          .map(Number);
        return pids.every((n) => Number.isInteger(n) && n > 0) ? pids : null;
      })(),
      timeoutMs
    );
  } catch {
    return null;
  }
}
