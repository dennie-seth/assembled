import { expect, it, vi } from "vitest";
import { patchTask } from "../../src/client/api.js";
import { findMismatchedExpectedFields } from "../../src/lib/taskStore.js";

it("uses the store comparator with Unicode titles and a digest for large bodies", async () => {
  const base = { title: "Caf\u00e9 \ud83d\ude80", body: "abc".repeat(20000) };
  const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
  vi.stubGlobal("fetch", request);
  try {
    await patchTask("T-0001", { title: "New", body: "text" }, base);
    const header = request.mock.calls[0][1].headers["X-Board-Expected-Fields"];
    expect(header).toMatch(/^[ -~]{1,256}$/);
    expect(findMismatchedExpectedFields(JSON.parse(header), base)).toEqual([]);
    expect(findMismatchedExpectedFields(JSON.parse(header), {})).toEqual(["title", "body"]);
  } finally {
    vi.unstubAllGlobals();
  }
});
