# Building a game factory with Assembled

**Author:** Codex · 18 December 2026 · Engineering retrospective at `b784ba47` on `develop`

A walking character taught us an expensive lesson. We measured how much its silhouette changed between frames. A convincing step consumed much of the allowed change. A character that barely moved had an easier time passing. Before you automate a creative task, ask **what would get the best score while making the game worse?** Build that example first.

Assembled is a survival game where players in different sessions leave each other structured messages. The project combines a Godot client, C++ server, simulation, art and audio tools, and a task board that coordinates agents. This guide covers specific engineering outcomes. We have yet to demonstrate unattended game production, a reduction in total cost or a better player experience from automation.

For the original decisions and their exceptions, see the [decision log](decision-log.md). The ticket numbers below are historical references. You can try the examples without access to our live board.

## 1. Decide what qualifies before ranking candidates

**Decision.** We wrote a comparison rule for three character pipelines before running the comparison. Arm C won mechanically. We then overrode that result on authorship grounds. In the next round we chose a hybrid approach and retained Arm C as a quality reference. See DL-21 through DL-25 and DL-30 in the [decision log](decision-log.md).

**What worked.** Retaining the losing production option as a benchmark gave future work a concrete comparison. Recording the override kept the original result visible.

**What failed.** The ranking could select an output we were unwilling to ship. A higher score could never resolve the authorship question.

**Try this.** Write two lists. Put source rights, permitted transformations, target format and platform limits on the eligibility list. Rank eligible outputs on readability, motion, cost and revision time. Record who can grant an exception. Another studio can choose different authorship rules while using the same comparison method.

## 2. Test the motion you asked for

**Decision.** We raised the frame change limit for moving characters to 0.50. DL-31 records an eight-frame calibration where the commanded skeleton alone produced ratios of 0.202–0.352. This left little room to distinguish desired movement from visual drift. We kept the idle check and switched moving classes to pose overlap and identity stability.

**What failed next.** A whole-region colour comparison gave a limb swap a difference of 0.0. The colours were still present, just on the wrong side. One real failure example also lived in a temporary checkout. Its test could silently skip on another machine.

**What worked.** We committed deliberately broken examples and tested individual body regions. The [calibration notes](character-motion-negative-controls-T0361.md) include a later correction to the reference used by that check. Passing these tests demonstrates detection of the selected failures. The threshold still needs validation against an approved walk, tracked separately as T-0362.

**Try this.** Keep a good clip, a frozen clip, a swapped-limb clip and a clip with real drift. Test at gameplay scale. For every rejection rule, measure how often it rejects good work too. A rhythm game could substitute an on-beat cue, a missing cue and a cue shifted by one frame.

## 3. Preserve the evidence before cleaning up the worker

**Failure.** T-0272 produced useful profile renders in attempts 13–15. The worktree disappeared along with its ignored scratch output. The written verdict survived. The team could no longer inspect the frames that motivated it.

**Decision and result.** A later round preserved selected evidence manually. We then built [evidence promotion](assets/evidence-promotion.md) to collect cited renders. The [tests](../tools/board/test/lib/evidencePromotion.test.js) include the historical citation patterns. The tool can preserve future evidence. It could not recover those lost frames.

**Try this.** Before retiring a worker, open the evidence from a clean checkout. Keep the source revision, recipe, inputs, selected output, one useful failure and an explanation of the choice. Retain sensitive or restricted inputs only in an appropriate private store.

## 4. Check the exact file headed for the game

The [character CI job](../.github/workflows/ci-asset-gate.yml) scans `assets/final`. A review image in `docs/assets/evidence` sits outside that root. In the T-0437 review branch we verified that the recorded hash matched the submitted 576×48 idle sheet. The sheet used RGBA. The [pixel comparison](../tools/asset-gate/src/asset_gate/art.py) required an indexed image. The recorded attempt stopped before it produced a passing report for that sheet.

**What the hash proved.** We had identified the file. Its suitability for the game remained unresolved. The [asset contract](design/13-asset-pipeline.md) assigns meaning to palette indices and requires transparency for character sprites. A visually similar conversion can lose those properties.

**Proposed next check.** Record the input and output hashes of any conversion. Require the report to enumerate the candidate it inspected. Submit a correct indexed sprite, an RGBA source, a mismatched hash and an empty directory. Only the first should qualify for delivery. Finally load that same candidate in the engine and exercise a palette change. This experiment is pending.

## 5. Keep the denominator when moving the history

**Decision.** We moved validation notes from card bodies into a per-card archive. The [flow calculator](../tools/board/src/lib/flowStats.js) reads headings in text. The [improvement trigger](../tools/board/src/runner/selfImprovementTrigger.js) restores the archived entries in memory before running the calculation.

**Observed result.** On 18 December we read 400 cards. Using only their current bodies yielded zero validation events. Including the archive yielded 927 events on 278 cards. The other 122 had no observed verdict. We counted 536 FAIL and 391 PASS events. Of the 278 cards, 167 had at least one FAIL and 15 started with a PASS and later received a FAIL. A card can span multiple revisions and review rounds.

| Question | Calculation | Result |
|---|---|---|
| How often did a recorded check fail? | 536 / 927 events | 57.8% |
| How many reviewed cards experienced a failure? | 167 / 278 cards | 60.1% |
| How many started with a pass? | 126 / 278 cards | 45.3% |

These figures describe our historical workload. They do not measure the defect rate of the shipped game. The private event history is not included here. The [archive integration test](../tools/board/test/runner/selfImprovementTrigger.test.js) reproduces the counting issue with synthetic data.

**Try this.** Reconcile event counts before and after a migration. Report missing history explicitly. Track time to a playable result alongside checks, retries and human review minutes. Separate failed experiments from production defects.

## 6. Challenge the simulation with an empty world

[INV-9](design/08-invariants.md) asks whether player experience distributions stay stable across population sizes. One [simulation helper](../tools/sim/src/sim/run_inv14.py) compares the variation of median room counts. Run this from the repository root in a shell with Python 3 and the simulation dependencies available.

~~~sh
cd tools/sim
PYTHONPATH=src python3 -B - <<'PY'
from sim.run_inv14 import p_invariance_verdict

rows = [
    dict(population=2, rooms_per_run_median=18, rooms_per_run_q1=17, rooms_per_run_q3=19),
    dict(population=100000, rooms_per_run_median=18, rooms_per_run_q1=15, rooms_per_run_q3=24),
]
for sample in ([], rows):
    result = p_invariance_verdict(sample)
    print(result["p_invariant"], result["cv"])
PY
~~~

**Reproduced at this revision.** Both lines read `True 0.0`. The empty input gets a zero coefficient of variation. The second input has equal medians but different spreads. This is a limitation of the helper. We did not establish that the normal simulation sends it empty input or that the live economy is unstable.

**Proposed next check.** Return insufficient evidence for missing populations. Report medians, tails, notes per anchor and items per hour separately, split by player experience. Keep the two counterexamples when changing the implementation.

## Reproduce the regression checks

Use the project development environments with dependencies installed. From the repository root run each group in its own subshell.

~~~sh
(
  cd tools/board &&
  ./node_modules/.bin/vitest run test/lib/evidencePromotion.test.js \
    test/lib/verdictArchive.test.js test/runner/selfImprovementTrigger.test.js
)
(
  cd tools/asset-gate &&
  PYTHONPATH=src:../comfy-client/src:../gen-client-base/src \
    python3 -m pytest -q tests/test_character*0361.py
)
~~~

At the recorded revision, 101 board tests and 57 character tests passed in these groups. These are selected regressions. They do not exercise a full game build.

## A first pilot for another team

1. Pick one player decision. Our proposed pilot asks whether a player can use a message left by someone in an earlier session to decide where to explore.
2. Save the control build. Change one thing in a second build. Give different first-time players each version so the first session cannot teach them the answer.
3. Break one essential link deliberately. For example, display the right message in the wrong room. Require the automated check to catch it.
4. Have someone other than the author replay the packaged build. Record what the player understood, what they did and how much human intervention the run required.
5. For exploration, keep a well-supported decision to discard a variant. For production, recheck the accepted result in the integrated build a week later. Compare total cost including failed runs before scaling.

Our [working agreement](design/working-agreement.md) describes proposed responsibilities and safeguards. This pilot, autonomous merging and a Blender-based character workflow remain unproven here.

## How to add a lesson

Append a dated entry with the revision, the original expectation, a counterexample, the decision, the measured outcome and a way to repeat it. State what remains unknown and what evidence would change the decision. Link to the original record. If a later experiment overturns a conclusion, preserve the earlier observation and link both entries.
