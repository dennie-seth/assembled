import { vi } from "vitest";

/**
 * T-0504: git-ops mocks for the approval-ledger step of `_handlePass`. T-0521 removed that step, so
 * nothing calls most of these any more; they stay only so existing hand-written git mocks keep working. Spread FIRST into a hand-written git mock so the test's own entries still win.
 */
export const ORDINARY_BRANCH_GIT = {
  fetch: vi.fn(async () => {}),
  mergeBaseWith: vi.fn(async () => "0000000000000000000000000000000000000000"),
  fileDiffersFromRef: vi.fn(async () => false),
  restoreFileToRef: vi.fn(async () => {}),
  pushRef: vi.fn(async () => {})
};
