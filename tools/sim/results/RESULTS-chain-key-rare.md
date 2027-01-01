# T-0519: the chain-tear key is a rare item. Numbers before and after

**Measured by hand, outside any board run,** by Claude, on separate copies of the code. The board
agent that added this file did not run the simulator.

| | Before | After |
|---|---|---|
| Measured on | 30 December 2026 | 31 December 2026 |
| Code of `tools/sim` | develop at `7c28bb3d` | `feature/T-0519` at `dcb94f34c8` |
| Tier of the key | unique | rare |

Both with Python 3.12.3 and the same script, `tools/sim/scripts/chain_key_measure.py`
(SHA-256 `6dae8fd426043cd887d117a40e129224bab42e7716fb292cda8b8af3ae983023`). During the measured
runs its SHA-256 was `7a7b43e6659156ba8869900f803b3d4420474b543c9ba511e4b1a0323453a96f`; since then only the
comment at its top has changed. `q4` and `sweep` name the mode in every run, and `keyoff` switches the key
off, so the new default (`transfer`, DL-13) has no influence on the numbers. From `tools/sim`:

```
PYTHONPATH=src python3 scripts/chain_key_measure.py keyoff keyoff.json
PYTHONPATH=src python3 scripts/chain_key_measure.py q4     q4.json 6
PYTHONPATH=src python3 scripts/chain_key_measure.py sweep  sweep.json 6
```

For the numbers before the change, the same commands ran on the old code. The script was not in the
repository then.

## In short

- **With `transfer`, the share of players with a crossing now rises with the number of players** in the
  tested range from P = 20 to P = 2000. Before, it fell from 87.0% to 21.4%. Now it rises from
  65.2% to 79.7%. The number of uniques is fixed; the room for
  rares grows with P, and so does the spawn budget that the sweep gives the world.
- **Very small worlds lose the key.** At P = 2 there is no room for a rare item (`int(0.2 * 2)` is 0), so
  nobody crosses. At P = 20 fewer players cross than before with `transfer`.
- **`destroy` keeps the pool of rares almost always empty** in the long run of Q4, while `transfer` does not.
- **With the key off, each of the three stored runs gave the same totals and the same next random number**
  before and after the change.

## The rule behind the numbers

- **Any rare item can be the key,** also the types marked `is_gating`. DL-13 asks for a rare-tier key, and
  `12-tears.md` §3a calls it "a held rare-tier item". Neither names a type. That any rare will do is an assumption of the simulator.
- **The key is spent at once.** A player who still needs a crossing spends the first rare they pick up. The
  simulator does not model keeping it for something else.
- **The one who spends the key keeps its unlock.** The pickup counts, the type is learned and the usual
  unlock is granted before the key is spent, in both modes. Before the change this was a
  unique-keyed unlock (about a week). Now it is a session unlock (1,440 ticks, one day), which by default
  ends earlier if the universe collapses. DL-13 asks for about a week for
  the opened tear; the simulator does not model that.
- **A spent key can be used again in the same tick.** With `transfer` it goes back into the world at once,
  as every ordinary deposit does, and a later player can pick it up and spend it within the same minute.
  `12-tears.md` §3a says that the key goes on to another player and names no delay. The next section shows how much
  this matters.

## Keys used again in the same tick

Counted on both code versions with a small wrapper around `_consume_chain_key` that is not in the
repository and draws no random number: every use of an item after its first in one tick. For the last two
columns, a second run held a spent key back until the next tick. All runs with `transfer`.

| P | Crossings with a reused key: before | After | Most uses of one item in a tick: before / after | Players with a crossing, after: as it is / held back | Finished, after: as it is / held back |
|---|---|---|---|---|---|
| 20 | 3.9% | 1.8% | 3 / 2 | 65.2% / 64.3% | 27.3% / 28.3% |
| 200 | 21.7% | 13.5% | 6 / 12 | 76.6% / 75.5% | 42.9% / 39.3% |
| 2000 | 78.1% | 16.9% | 27 / 35 | 79.7% / 76.0% | 47.1% / 42.0% |

In Q4 it is 134 of 11,214 crossings (1.2%), and 1.2% before the change. With the key held back, Q4 gives
11,074 crossings.

So the rise with P stays when the key is held back, but the absolute shares at P = 200 and P = 2000 are
partly made by this reuse. Before the change, 78.1% of the crossings at P = 2000 used a key
that was already spent in the same tick. How many there would have been without that was not measured.

## Q4: three weeks, about 50 players

`_chainkey_config` of `run_round2.py`, 30,240 ticks, one sample every 60 ticks (504 samples), seeds 42 to 46.
Each row covers five runs; a range is the lowest and the highest run. Two crossings are required.

| Code | Key's tier | Mode | Crossings per run: mean (range) | Crossings per player ever present | Uniques at the end | Samples without a unique | Rares at the end | Samples without a rare |
|---|---|---|---|---|---|---|---|---|
| before | unique | `destroy` | 5 (5) | 0.003 | 0 | 100.0% | 8–10 | 0.0%–1.6% |
| before | unique | `transfer` | 1976 (1916–2032) | 1.278 | 5 | 0.0% | 9–11 | 0.0%–1.4% |
| after | rare | `destroy` | 118 (110–127) | 0.077 | 5 | 0.0% | 0 | 89.7%–92.7% |
| after | rare | `transfer` | 2243 (2165–2333) | 1.464 | 5 | 0.0% | 8–10 | 0.0%–3.4% |

Seed 42 with `transfer` before the change gives 2,032 crossings, the number in
[`RESULTS-round2.md`](RESULTS-round2.md).

## Sweep over the number of players

200 ticks as in `run_inv14.py`, with a fixed number of players P. P = 2, 20 and 200 with seeds 42 to 71,
P = 2000 with seeds 42 to 46. "Finished" means that a player made both required crossings.

| Mode | P | Code | Players, all seeds | Crossings per player: mean | Median | Players with a crossing | Finished (players) | Ticks until finished: median (quartiles) | Items picked up per player: median (stands for rooms) | Exit condition met, mean over seeds |
|---|---|---|---|---|---|---|---|---|---|---|
| `destroy` | 2 | before | 60 | 1.967 | 2 | 100.0% | 96.7% (58) | 47 (22.5–82.75) | 8 | 0.0% |
| `destroy` | 2 | after | 60 | 0.000 | 0 | 0.0% | 0.0% (0) | N/A, no completions | 10 | 20.0% |
| `destroy` | 20 | before | 600 | 0.250 | 0 | 22.5% | 2.5% (15) | 10 (5–11.5) | 10 | 0.0% |
| `destroy` | 20 | after | 600 | 0.342 | 0 | 29.8% | 4.3% (26) | 131 (72.5–154.25) | 9 | 0.7% |
| `destroy` | 200 | before | 6000 | 0.025 | 0 | 2.5% | 0.0% (0) | N/A, no completions | 9 | 0.0% |
| `destroy` | 200 | after | 6000 | 0.342 | 0 | 29.7% | 4.5% (270) | 141 (97–173) | 9 | 0.0% |
| `destroy` | 2000 | before | 10000 | 0.003 | 0 | 0.3% | 0.0% (0) | N/A, no completions | 9 | 0.0% |
| `destroy` | 2000 | after | 10000 | 0.340 | 0 | 29.3% | 4.8% (476) | 145 (97.75–176) | 9 | 0.0% |
| `transfer` | 2 | before | 60 | 1.950 | 2 | 98.3% | 96.7% (58) | 33 (20.25–83.5) | 10 | 15.0% |
| `transfer` | 2 | after | 60 | 0.000 | 0 | 0.0% | 0.0% (0) | N/A, no completions | 10 | 20.0% |
| `transfer` | 20 | before | 600 | 1.465 | 2 | 87.0% | 59.5% (357) | 52 (22–110) | 10 | 0.2% |
| `transfer` | 20 | after | 600 | 0.925 | 1 | 65.2% | 27.3% (164) | 120 (87–168.25) | 10 | 0.3% |
| `transfer` | 200 | before | 6000 | 0.620 | 0 | 47.7% | 14.4% (861) | 31 (14–81) | 10 | 0.0% |
| `transfer` | 200 | after | 6000 | 1.195 | 1 | 76.6% | 42.9% (2572) | 94 (47–146) | 10 | 0.0% |
| `transfer` | 2000 | before | 10000 | 0.245 | 0 | 21.4% | 3.1% (307) | 8 (6–16) | 10 | 0.0% |
| `transfer` | 2000 | after | 10000 | 1.268 | 1 | 79.7% | 47.1% (4710) | 84 (39–141) | 10 | 0.0% |

P = 20,000, which `run_inv14.py` also has, is left out: a run was estimated to take about
100 times as long as one with P = 2000. The five seeds at P = 2000 are fewer than the 30 of `run_inv14.py`.

## What these numbers do not show

- **The two versions start with a different supply.** Uniques are in the world from the first tick, rares
  have to spawn first. This can delay the first crossings after the change; how much was not measured.
- **The supply grows differently.** The number of uniques is fixed, the cap for rares grows with P,
  and the sweep gives larger worlds more places to spawn (`num_anchors`). The
  comparison is between two rules, not between two rarities with the same supply.
- **Keys used again in the same tick are a limit of this model.** At P = 2000 one rare was used up to
  35 times in one simulated minute. With a spent key held back until the next tick, the share of players
  who finish there falls from 47.1% to 42.0%. Read the shares at P = 200 and P = 2000 as a direction, not
  as a forecast.
- **Samples without a rare can include the start of the run,** if no rare has spawned by the first sample.
- **The same seed is not the same history.** Once a different item is spent, the random numbers are used
  differently. Compare groups of runs, not single seeds.
- **The ticks until finished count only players who finished.** Read them together with the share beside
  them: with `transfer` at P = 2000 the median is higher than before, but many more players finish.
- **In Q4, players come and go.** Crossings per player divide by everybody who was ever present, also by
  those who stayed only briefly.
- **The exit condition is something else.** It is met by holding three different uniques at the same time,
  with or without a crossing. That is why it is met at P = 2 although nobody crosses there. Nothing in it
  was changed.
