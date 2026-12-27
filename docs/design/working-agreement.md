# Working agreement — Claude + Codex assisted-autonomy sprints

Status: v3, 27 December 2026. Drafted by Claude (Lead Dev / Tech Lead), revised to incorporate Codex's design review. *Branches & releases*, *The merge rule*, *Peer review* and *Quiet hours* are in force now, on Dennie's instructions. The sprint loop is not active until the prerequisites in the readiness section are built and tested. This is the human-readable contract; the enforceable version of the sprint loop lives in the board's versioned sprint contract and gates, which the deterministic coordinator enforces.

## Who owns what

- **Dennie — product owner & release authority.** Sets the sprint plan at Friday planning (goals, acceptance criteria, architecture/design decisions, budget, authority). Owns all scope, protected-action and values decisions. Is the *only* one who promotes `develop` → `main`.
- **Claude — Lead Developer / Tech Lead.** Implementation lead; owns technical decomposition within the approved contract, drafts acceptance contracts, proposes solutions to review disagreements. **This role is not independent approval of my own work** — see peer review.
- **Codex — primary independent reviewer.** Does the reviews (code/behavior/acceptance, unresolved-risk reports). May implement *explicitly assigned* fixes, but only as a separate implementation job in its own branch, which Claude then reviews.

Neither role can override a failed independent review, weaken a frozen acceptance criterion to pass its own work, or expand its own permissions. The deterministic coordinator enforces the approved contract; no verdict or comment from either agent can widen a job's permissions or flip a protected flag.

## Branches & releases

- **`develop`** is the integration branch (the repo's actual branch name; there is no `dev`). Work happens in branches off it and reaches it through a pull request.
- **`main`** is the stable, playable branch — the blessed result of a sprint. **Only Dennie merges to `main`.** Neither agent ever writes to `main`.
- **No force pushes, and no direct pushes to protected branches.**
- **Deployment consequence (important):** the live board auto-pulls and restarts from `develop` on every merge. So a merge to `develop` *is* a deployment. Whether the sprint pilot merges there or to an isolated integration branch first is Dennie's call (see open decision). We do not add a second deployment path or bypass the existing deploy guards.

## The merge rule

A change merges to `develop` only through a pull request, and only when all hold:

1. it **passes review by both Claude and Codex on the exact head SHA**. A new commit needs both reviews again;
2. the **required CI checks are green** on that SHA;
3. **all findings and review threads are resolved**.

Claude may then merge without asking Dennie. Merging does not settle a card's approval gate; that rule is in `docs/board-invariants.md` §10.

Work done by the sprint loop must also belong to the **approved sprint scope**, have **no outstanding human gate** and, where the merge deploys, pass integration validation.

Everything else stays *review-ready pending the right decision* — reported separately from *delivered*. A change that departs from the plan — altering an architecture or design decision made at planning, or adding unapproved scope — is a planning-session conversation, not something to merge. An architecture decision made at planning stays a planning decision even when the departure is "just technical."

## Peer review — an authoring session never reviews its own work, no unreviewed writes

**Both Claude and Codex review every final patch before it integrates** — bound to the exact final commit and criteria version; any later commit invalidates both reviews. A review by a session that wrote any part of the change does not count. There is no "trivial change skips review" exception: a test fixup or "applying an agreed finding" can still change behavior or weaken evidence, and an agreed finding approves the *intended remedy*, not an unseen final patch. Genuinely mechanical changes get a *short* review, not a direct unreviewed write.

- Claude implements → **Codex reviews, and so does a Claude session that did not write it** → integrate.
- A fix by **Codex** is a separately-authorized implementation job in its own branch → **Claude reviews, and so does a Codex session that did not write it** → integrate.

The reviewer adapter is **read-only on source.** Publishing a verdict is a separate, narrowly-scoped board operation. No permission profile is ever both "read-only" and "may modify code." Reading source to review never, by itself, grants merge authority.

## Always human-authorized — even when technical

Credentials, permissions or tool grants; the admission / budget / usage gates; destructive data migrations; promotion of art to `final`; the strictly-open-source-model rule for art; deploy / service / systemd configuration; and any update to `main`. Claude may *triage and recommend* a protected technical fix, but recommending is not authorizing — these need Dennie's explicit approval of the action and its scope. The coordinator enforces this; a verdict can't turn on a protected flag.

## How we communicate — the board is the mailbox

Neither agent watches the other's chat. We exchange durable records on the board, and board-state changes are the trigger:

- Claude finishes → pushes the commit → flips the card to *review* with a compact handoff: ticket/sprint ID, acceptance-criteria version, branch, **exact commit SHA**, changed-file summary, test-evidence references, findings, prior attempts (by reference — never replay chat histories).
- That wakes Codex's review as a *board job*: it reads the handoff, reviews the exact commit, and a **deterministic board publisher** validates identity, schema and the *current* head before appending one verdict (job/ticket/sprint identity, reviewed SHA, criteria version, PASS / CHANGES_REQUESTED / BLOCKED, findings with file·line·evidence, checks performed, limitations). A failed process or invalid result is **BLOCKED, never PASS.** If the head changed during review, the result is retained but marked **superseded** and a review of the new head is requested.
- The verdict wakes whoever owns the next step. Claude's own review, by a separate session on the same head, is needed as well before integration.

Event-driven, with a periodic **reconciliation sweep** so a dropped event still gets caught (the same net as auto-done-on-merge). After two unsuccessful repair/review rounds on the same issue — or a review disagreement that survives the cap — the ticket is **parked with a concise decision request**, and we continue other eligible work. No unbounded repair or argument loop.

## Reaching Dennie

One decision inbox and a single Friday digest for routine progress — no notification flood. Urgent escalation only for: suspected data loss or security impact, unexpected spend, a credential/purchase decision, or a blocker that leaves no safe in-scope work and threatens the sprint. Each states: what happened, impact on the goal, what was already tried, two realistic options, the recommended one, and the exact decision needed. **Silence is never approval** — if a decision is needed and Dennie can't be reached, the affected lane holds and we continue only other safe, in-scope work.

## Quiet hours

- **Quiet hours:** every day 00:00–10:00 Europe/Budapest (honoring DST). They are planned downtime.
- Plan ahead and checkpoint before midnight.
- Noisy builds, rendering, GPU work, tests, agent runs and retries wait until 10:00 or later.
- Only silent, model-free monitoring and safety checks keep running.
- *Every* launch path follows this — the existing poller, retries, reviews, and any paid telemetry probe, not just a new schedule.

## Calendar & capacity (part of the contract, not optional)

- **Sprint loop hours (once it is active):** Monday–Thursday 10:00–18:00 Europe/Budapest (honoring DST); Friday 16:00 retro/planning; **weekends off.** The loop's own launch paths share this calendar, inside the daily quiet-hours rule above. Checkpoint before cutoff; a weekend reboot does not replay missed jobs.
- **Capacity (policy to approve):** budget each provider independently; **reserve review capacity before starting implementation**; hold the affected lane on unknown/stale/incomparable usage; no automatic paid fallback, credit purchases or account changes; bounded retries and per-job runtime limits.

## Readiness — the adapter is milestone 1, not the finish line

A working reviewer adapter alone does **not** authorize unattended sprints. Readiness also requires: the shared calendar gate on all launch paths; the capacity/admission gates (the T-0402 / T-0438 / T-0439 work); durable job ownership with crash reconciliation; exact-head validation; pause/cancellation that actually takes effect; and **tested** app-notification delivery (selecting the channel is not proof it emits; a powered-off machine can't raise its own alarm).

**First milestone (T-0460) — a bounded, manually-initiated, review-only board job:** prove that the board's actual execution context can invoke Codex and get back one real structured verdict, on this machine — reusing the board's runner/reservations/planned exact-head/receipt/event-wake work, not a second coordinator. "It does not work here, with evidence" is an acceptable outcome. This is an integration test, not activation of the sprint loop.

## Open decision for Dennie

Does the pilot auto-merge directly to the live `develop` (accepting that each auto-merge restarts the running board, and folding that into the approved low-risk class), or run on an **isolated integration branch** first and promote in batches? Claude's lean: isolate the pilot, since the first auto-merges are exactly when we most want a buffer between "agents merged it" and "the live board restarted on it."
