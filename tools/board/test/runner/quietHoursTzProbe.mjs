// Child-process probe for quietHours.test.js: prints the module's answers for fixed instants
// so the test can run the same cases under different host TZ values.
import { parseQuietHours, quietState } from "../../src/runner/quietHours.js";

const config = parseQuietHours("00:00-10:00", { logger: { warn() {} } });
const instants = [
  "2026-12-27T22:59:59.999Z", // 23:59:59.999 local (CET)
  "2026-12-27T23:00:00.000Z", // 00:00 local
  "2026-12-28T08:59:59.999Z", // 09:59:59.999 local
  "2026-12-28T09:00:00.000Z", // 10:00 local
  "2027-03-27T23:00:00.000Z", // 00:00 local, day of the spring change
  "2027-10-30T22:00:00.000Z" // 00:00 local, day of the autumn change
];
const out = instants.map((iso) => {
  const s = quietState(Date.parse(iso), config);
  return { iso, quiet: s.quiet, start: new Date(s.startMs).toISOString(), end: new Date(s.endMs).toISOString() };
});
process.stdout.write(JSON.stringify(out));
