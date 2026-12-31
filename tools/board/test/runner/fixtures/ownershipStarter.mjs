// Child process for boardOwnershipRace.test.js: waits for a shared start time, asks for the
// board, prints one JSON line, then stays alive (so the winner's pid is live for the others)
// until the parent closes its stdin.
import { acquireBoardOwnership } from "../../../src/runner/boardOwnership.js";

const [lockPath, startAt] = process.argv.slice(2);
while (Date.now() < Number(startAt)) await new Promise((r) => setTimeout(r, 1));
const quiet = { log() {}, warn() {}, error() {} };
const res = await acquireBoardOwnership({ lockPath, logger: quiet });
process.stdout.write(`${JSON.stringify({ pid: process.pid, ...res })}\n`);
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
