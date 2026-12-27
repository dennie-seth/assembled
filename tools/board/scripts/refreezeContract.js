#!/usr/bin/env node
// T-0449: operator escape hatch. Adopts a run's pending acceptance amendment(s) as a new frozen
// contract version -- the deliberate way a run picks up a corrected criterion.
//   node tools/board/scripts/refreezeContract.js <taskId> <runId> [--by <name>] [--tasks-dir <dir>]
//   node tools/board/scripts/refreezeContract.js <taskId> <runId> --show
import path from "node:path";
import { refreezeContract, readContractState, currentContract, pendingAmendments } from "../src/runner/acceptanceContract.js";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? undefined : args[i + 1];
};
const [taskId, runId] = args.filter((a) => !a.startsWith("--"));
const tasksDir = path.resolve(flag("--tasks-dir") ?? "tasks");
if (!taskId || !runId) {
  console.error("usage: refreezeContract.js <taskId> <runId> [--by <name>] [--tasks-dir <dir>] [--show]");
  process.exit(2);
}
if (args.includes("--show")) {
  const state = await readContractState(tasksDir, taskId, runId);
  console.log(JSON.stringify(state ? { current: currentContract(state), pending: pendingAmendments(state) } : null, null, 2));
  process.exit(state ? 0 : 1);
}
let res;
try {
  res = await refreezeContract({ tasksDir, taskId, runId, by: flag("--by") ?? process.env.USER ?? "operator" });
} catch (err) {
  console.error(`re-freeze failed: ${err.message}`);
  process.exit(3);
}
if (!res.ok) {
  console.error(`no contract for ${taskId} run ${runId}`);
  process.exit(1);
}
console.log(res.changed ? `re-frozen: version ${res.contract.version} (${res.contract.source})` : "nothing pending; contract unchanged");
