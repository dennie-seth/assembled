"""T-0519: measures the chain key by hand, for the version of tools/sim that is on PYTHONPATH.

Usage, from tools/sim:
  PYTHONPATH=src python3 scripts/chain_key_measure.py keyoff OUT.json
  PYTHONPATH=src python3 scripts/chain_key_measure.py q4     OUT.json
  PYTHONPATH=src python3 scripts/chain_key_measure.py sweep  OUT.json [workers]

It only uses functions that exist before and after the change. q4 and sweep give the mode
explicitly, and keyoff switches the key off, so the default of chain_key_mode has no influence
on the numbers.
"""
import json
import sys
from concurrent.futures import ProcessPoolExecutor

from sim import run_inv14 as inv
from sim import run_round2 as r2
from sim.config import SimConfig
from sim.engine import SimEngine
from sim.types import Rarity

MODES = ["destroy", "transfer"]
Q4_SEEDS = [42, 43, 44, 45, 46]
# 30 seeds as in run_inv14.py up to P=200. P=2000 takes about 100 times as long per seed as P=200,
# P=20000 about 10000 times, so P=2000 has 5 seeds and P=20000 is left out.
SWEEP = {2: 30, 20: 30, 200: 30, 2000: 5}
TICKS = inv.TICKS_PER_RUN

KEYOFF = [
    ("fixed_population", 7, 500, dict(initial_population=10, join_rate=0.0, quit_rate=0.0)),
    ("joins_and_quits", 42, 1500, dict(initial_population=30, join_rate=0.05, quit_rate=0.001)),
    ("many_rares", 3, 400, dict(initial_population=20, k_r=1.0, spawn_rate_rare=0.01)),
]


def count(engine, rarity):
    return sum(1 for it in engine.state.items.values() if it.rarity == rarity)


def fingerprint(engine):
    agents = engine.state.agents.values()
    return {
        "population": engine.state.population,
        "common": count(engine, Rarity.COMMON),
        "rare": count(engine, Rarity.RARE),
        "unique": count(engine, Rarity.UNIQUE),
        "items_received": sum(a.items_received for a in agents),
        "chain_progress": sum(a.chain_progress for a in agents),
        "completed": sum(1 for a in agents if a.is_complete),
        "custody_depth": sum(it.custody_depth for it in engine.state.items.values()),
        "unlocks": len(engine.state.unlocks),
        # The next random number: differs as soon as one draw was added, removed or moved.
        "next_random": engine._rng.random(),
    }


def keyoff():
    out = {}
    for name, seed, ticks, kw in KEYOFF:
        engine = SimEngine(SimConfig(chain_key_enabled=False, **kw), seed=seed)
        engine.run(ticks)
        out[name] = {"seed": seed, "ticks": ticks, "config": kw, "result": fingerprint(engine)}
    return out


def q4_one(job):
    mode, seed = job
    engine = SimEngine(r2._chainkey_config(mode), seed=seed)
    left = {"unique": [], "rare": []}
    for t in range(1, r2.CHAINKEY_TICKS + 1):
        engine.tick()
        if t % 60 == 0 or t == r2.CHAINKEY_TICKS:
            left["unique"].append(count(engine, Rarity.UNIQUE))
            left["rare"].append(count(engine, Rarity.RARE))
    row = {"mode": mode, "seed": seed, "samples": len(left["rare"]),
           "crossings": sum(a.chain_progress for a in engine.state.agents.values()),
           "players_ever": len(engine.state.agents), "final_population": engine.state.population}
    for tier, xs in left.items():
        row[f"{tier}_at_end"] = xs[-1]
        row[f"{tier}_median"] = inv._iqr_stats([float(x) for x in xs])["median"]
        row[f"{tier}_share_at_zero"] = sum(x == 0 for x in xs) / len(xs)
    return row


def sweep_one(job):
    mode, pop, seed = job
    a = inv._run_one_point(pop, TICKS, seed, chain_key_mode=mode)
    b = inv._run_one_point_ttc(pop, TICKS, seed, chain_key_mode=mode)
    return {"mode": mode, "population": pop, "seed": seed,
            "crossings": a["chain_crossings"], "rooms": a["rooms_per_run"],
            "exit_share": a["completion_rate"], "completion_ticks": b["completion_ticks"]}


def stats(xs):
    xs = [float(x) for x in xs]
    return {**{k: round(v, 4) for k, v in inv._iqr_stats(xs).items()},
            "mean": round(sum(xs) / len(xs), 4)} if xs else "N/A, no completions"


def sweep(workers):
    jobs = [(m, p, 42 + i) for m in MODES for p, n in SWEEP.items() for i in range(n)]
    with ProcessPoolExecutor(workers) as ex:
        runs = list(ex.map(sweep_one, jobs))
    rows = []
    for m in MODES:
        for p, n in SWEEP.items():
            rs = [r for r in runs if r["mode"] == m and r["population"] == p]
            cross = [x for r in rs for x in r["crossings"]]
            ticks = [x for r in rs for x in r["completion_ticks"]]
            done = [x for x in ticks if x is not None]
            rows.append({"mode": m, "population": p, "seeds": f"42..{41 + n}", "ticks": TICKS,
                         "players": len(cross), "crossings_per_player": stats(cross),
                         "share_with_a_crossing": round(sum(x > 0 for x in cross) / len(cross), 4),
                         "rooms_per_run": stats([x for r in rs for x in r["rooms"]]),
                         "exit_condition_share_per_seed": stats([r["exit_share"] for r in rs]),
                         "all_crossings_players": len(done),
                         "all_crossings_share": round(len(done) / len(ticks), 4),
                         "time_to_all_crossings": stats(done)})
    return rows


if __name__ == "__main__":
    what, out = sys.argv[1], sys.argv[2]
    n = int(sys.argv[3]) if len(sys.argv) > 3 else 4
    if what == "keyoff":
        data = keyoff()
    elif what == "q4":
        with ProcessPoolExecutor(n) as ex:
            data = list(ex.map(q4_one, [(m, s) for m in MODES for s in Q4_SEEDS]))
    else:
        data = sweep(n)
    with open(out, "w") as f:
        json.dump(data, f, indent=1)
