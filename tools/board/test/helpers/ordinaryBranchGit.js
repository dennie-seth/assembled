import { vi } from "vitest";

/**
 * T-0504: git-ops mocks for the approval-ledger step of `_handlePass`. They describe an ordinary
 * branch (ASSET_PROVENANCE.md unchanged since the merge base), whose ledger step only restores a
 * file. Spread FIRST into a hand-written git mock so the test's own entries still win.
 */
export const ORDINARY_BRANCH_GIT = {
  fetch: vi.fn(async () => {}),
  mergeBaseWith: vi.fn(async () => "0000000000000000000000000000000000000000"),
  fileDiffersFromRef: vi.fn(async () => false),
  restoreFileToRef: vi.fn(async () => {}),
  pushRef: vi.fn(async () => {})
};
