#!/usr/bin/env bash
# Scheduled wrapper for `npm run export:ledger:scheduled` (tools/board/ops/exportApprovalLedgerScheduled.js,
# T-0434, T-0520, T-0521). Every run publishes the board's approval snapshot to the data branch
# `board/approval-data` (tools/board/ops/publishApprovalSnapshot.js), also when no card changed, so
# its date stays fresh. CI and the board's own watch read that branch and nothing else. Since T-0521
# this job commits and pushes NOTHING to develop and runs no git command in the checkout.
#
# Deliberately does NOT redirect stdout/stderr into the log file below -- systemd (Type=oneshot)
# captures a unit's own stdout/stderr into the journal automatically, so leaving it alone is what
# makes `journalctl --user -u board-ledger-export.service` show the run. The script itself
# additionally writes `$BOARD_LEDGER_EXPORT_LOG_DIR/history.log` (default
# ~/.local/state/board-ledger-export), one line per run.
#
# Exit codes (named constants in ops/exportApprovalLedgerScheduled.js):
#   0 (EXIT_CODE_OK)             -- the snapshot was published, OR the branch does not exist yet and
#                                    the run only logged WAITING for the first publication by hand
#                                    (that is not a failure).
#   3 (EXIT_CODE_PUBLISH_FAILED) -- the publication to `board/approval-data` failed (refused,
#                                    unreachable, the export or the store check failed, the snapshot
#                                    on the branch is unreadable, or too many cards are gone).
set -uo pipefail

LOCKFILE="/tmp/board-ledger-export.lock"
exec 9>"$LOCKFILE"
flock -n 9 || { echo "$(date -Is) already running, skipping"; exit 0; }

BOARD_REPO_ROOT="${BOARD_REPO_ROOT:-$HOME/dev/assembled-board}"
BOARD_TOOL_DIR="$BOARD_REPO_ROOT/tools/board"

npm --prefix "$BOARD_TOOL_DIR" run export:ledger:scheduled
exit $?
