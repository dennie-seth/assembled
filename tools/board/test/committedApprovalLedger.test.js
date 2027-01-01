import { describe, it, expect } from "vitest";
import { approvalLedgerProblems, buildApprovalLedger } from "../src/lib/approvalLedger.js";

/**
 * The shape rules a snapshot must satisfy. See docs/design/approval-ledger-invariants.md. T-0521: there
 * is no committed ledger any more; the publisher and CI run these same rules on every snapshot.
 */

describe("approvalLedgerProblems", () => {
  const card = (overrides) => ({ id: "T-0001", requires_approval: true, approved_by: null, approved_at: null, ...overrides });
  const ledger = (cards, overrides) => ({ version: 1, generated_at: "2026-12-25T00:00:00.000Z", cards, ...overrides });

  it("accepts what the exporter writes", () => {
    const tasks = [
      { id: "T-0002", requires_approval: true, approved_by: "@DennieSeth", approved_at: "2026-12-01T00:00:00.000Z" },
      { id: "T-0001" }
    ];
    expect(approvalLedgerProblems(buildApprovalLedger(tasks))).toEqual([]);
  });

  it.each([
    ["no ledger", null, /not an object/],
    ["another version", ledger([card()], { version: 2 }), /version/],
    ["no date", ledger([card()], { generated_at: "soon" }), /generated_at/],
    ["no cards", ledger([]), /no cards/],
    ["an empty entry", ledger([null]), /entry 0/],
    ["a missing field", ledger([{ id: "T-0001", requires_approval: true, approved_by: null }]), /fields/],
    ["an extra field", ledger([card({ status: "done" })]), /fields/],
    ["a card id that is not text", ledger([card({ id: 1 })]), /id/],
    ["a flag that is not true or false", ledger([card({ requires_approval: "false" })]), /requires_approval/],
    ["an approver without a date", ledger([card({ approved_by: "@DennieSeth" })]), /approved_at/],
    ["a date without an approver", ledger([card({ approved_at: "2026-12-01T00:00:00.000Z" })]), /approved_by/],
    ["an empty approver", ledger([card({ approved_by: "", approved_at: "2026-12-01T00:00:00.000Z" })]), /approved_by/],
    ["an agent as approver", ledger([card({ approved_by: "reviewer", approved_at: "2026-12-01T00:00:00.000Z" })]), /agent/],
    ["a repeated id", ledger([card(), card()]), /order/],
    ["ids out of order", ledger([card({ id: "T-0002" }), card()]), /order/]
  ])("reports %s", (_name, value, expected) => {
    expect(approvalLedgerProblems(value).join("\n")).toMatch(expected);
  });
});
