# Acceptance freeze

**Author:** Claude (Opus 5)

A run is judged against the `## Acceptance` section the card had when the run started. The runner
re-reads the card before every attempt, so without this an edit made during a run would change
the target silently (T-0436, 9 October 2026).

## What is frozen

After any planning, and before the first implementer starts, the run copies the whole Acceptance
section word for word: wrapped lines, bold labels such as `**Edge cases:**`, and the edge-case
items. The copy comes from the same reading of the card that the start checks passed. A blocked
card that skips those checks is frozen from a reading taken after planning.

The section runs from its heading to the next heading, ignoring heading-looking lines inside code
blocks. A code block before the section that contains `## Acceptance` is not mistaken for it. A
line opens a backtick code block only if no other backtick follows on it, so a line with a
complete inline span of three backticks opens nothing. A line indented by four or more spaces or a
tab is never a heading, whether as the start of the section, its end or inside the numbered list.
If the card has acceptance items but no section can be frozen (for example its only Acceptance
heading is inside a code block), the card is blocked with that reason and no implementer starts.

The frozen text lives in memory for the length of the run. Nothing is written to the card, to
`tasks/`, or to the database. A card with no Acceptance section is handled as before.

## What the agents see

Both prompts contain the card as it is now, with the frozen section in place of the live one. If
the section was edited, a notice follows the frozen section. It says the edit is not in force,
names the editor (`unknown` if the card store has no record), and quotes the new text with `> `
on every line so no parser reads it as a heading or an item.

The numbered list for the reviewer, the check for impossible items and a newly created PR
description use the frozen section only, with no notice. An existing PR description is not
rebuilt.

## Where it is recorded

The run's log (`tasks/.runs/<run id>.jsonl`) gets:

- `acceptance-frozen`, before the first implementer: the frozen text, its sha-256 and the time.
  If this entry cannot be written the card is blocked with the reason and no implementer starts.
- `acceptance-edit`, for every change of the live section the run sees (including a change back
  to an earlier wording): the time seen, the editor, the time of the edit from `card_events`,
  and the new text. If the edit is not found there, the editor is `unknown` and the edit time is
  empty. If this entry cannot be written, the run stops before that attempt's implementer starts
  and the card is blocked with the reason.

Every stored verdict text (FAIL, including an inactivity FAIL, PASS and NEEDS_HUMAN_DECISION)
ends with a line, recorded by the runner and not stated by the reviewer, giving the run id and
the hash, and saying so when the live section differed.

## Correcting a criterion

An edit made during a run does not take effect. To change a criterion, cancel the run and start
the card again: the new run freezes the corrected section.
