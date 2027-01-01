"""Tests for the INV-14 + chain-key population sweep — T-0133 + T-0156.

T-0133: Re-run INV-14 across P in {2, 20, 200, 2000, 20000} with >= 30 seeds.
T-0156: Fold chain-key consumption into this sweep; report chain crossings per
        player per run and rooms-per-run as functions of P with IQR bands.

The core question (docs/HANDOFF.md §13.1-13.4):
  - unique_count is a fixed absolute count (~5); it does NOT scale with P.
  - At P=50: ~10% of players can hold one; at P=10^5: ~0.005%.
  - Does per-player chain-crossing rate fall as P grows? (expected: no. The key is
    a rare item (DL-13), and the room for rares grows with P, so crossings do not
    fall; see results/RESULTS-chain-key-rare.md)
  - Is rooms-per-run (items received per universe) P-invariant? (expected: yes,
    because common+rare supply scales with k_c*P / k_r*P).
"""

from __future__ import annotations

from pathlib import Path

import pytest

from sim.run_inv14 import (
    POPULATION_RANGE,
    SEEDS_PER_POINT,
    _iqr_stats,
    _run_one_point,
    _run_one_point_ttc,
    _write_inv14_report,
    monotonicity_verdict,
    p_invariance_verdict,
    run_chain_key_population_sweep,
    run_inv14_ttc_sweep,
)

# ---------------------------------------------------------------------------
# _iqr_stats
# ---------------------------------------------------------------------------


class TestIqrStats:
    def test_known_values(self):
        # [1,2,3,4,5] -> median=3, q1=1.5 or 2, q3=4 or 4.5 depending on method
        stats = _iqr_stats([1.0, 2.0, 3.0, 4.0, 5.0])
        assert stats["median"] == pytest.approx(3.0)
        assert "q1" in stats
        assert "q3" in stats
        assert "iqr" in stats
        assert stats["iqr"] == pytest.approx(stats["q3"] - stats["q1"])

    def test_single_value(self):
        stats = _iqr_stats([7.0])
        assert stats["median"] == pytest.approx(7.0)
        assert stats["iqr"] == pytest.approx(0.0)

    def test_uniform_list(self):
        stats = _iqr_stats([5.0, 5.0, 5.0, 5.0])
        assert stats["median"] == pytest.approx(5.0)
        assert stats["iqr"] == pytest.approx(0.0)

    def test_empty_returns_zeros(self):
        stats = _iqr_stats([])
        assert stats["median"] == pytest.approx(0.0)
        assert stats["q1"] == pytest.approx(0.0)
        assert stats["q3"] == pytest.approx(0.0)
        assert stats["iqr"] == pytest.approx(0.0)

    def test_ordering_does_not_matter(self):
        s1 = _iqr_stats([5.0, 1.0, 3.0, 2.0, 4.0])
        s2 = _iqr_stats([1.0, 2.0, 3.0, 4.0, 5.0])
        assert s1["median"] == pytest.approx(s2["median"])
        assert s1["iqr"] == pytest.approx(s2["iqr"])


# ---------------------------------------------------------------------------
# _run_one_point
# ---------------------------------------------------------------------------


class TestRunOnePoint:
    def test_returns_required_fields(self):
        result = _run_one_point(population=5, ticks=50, seed=1)
        assert "chain_crossings" in result
        assert "rooms_per_run" in result
        assert isinstance(result["chain_crossings"], list)
        assert isinstance(result["rooms_per_run"], list)

    def test_agent_count_matches_population(self):
        result = _run_one_point(population=8, ticks=50, seed=1)
        # Non-quit agents should equal initial population (no joins/quits)
        assert len(result["chain_crossings"]) == 8
        assert len(result["rooms_per_run"]) == 8

    def test_rooms_per_run_non_negative(self):
        result = _run_one_point(population=10, ticks=80, seed=2)
        assert all(r >= 0 for r in result["rooms_per_run"])

    def test_chain_crossings_non_negative(self):
        result = _run_one_point(population=10, ticks=80, seed=2)
        assert all(c >= 0 for c in result["chain_crossings"])

    def test_chain_crossings_bounded_by_required(self):
        """chain_progress never exceeds chain_key_crossings_required per agent."""
        crossings_required = 2
        result = _run_one_point(
            population=10, ticks=200, seed=3, chain_key_crossings_required=crossings_required
        )
        assert all(c <= crossings_required for c in result["chain_crossings"])

    def test_deterministic_for_fixed_seed(self):
        kwargs = dict(population=10, ticks=80, seed=7)
        r1 = _run_one_point(**kwargs)
        r2 = _run_one_point(**kwargs)
        assert r1["chain_crossings"] == r2["chain_crossings"]
        assert r1["rooms_per_run"] == r2["rooms_per_run"]

    def test_no_crossings_when_chain_key_disabled(self):
        """When chain_key_enabled=False, chain_progress must stay 0."""
        result = _run_one_point(
            population=10, ticks=200, seed=1, chain_key_enabled=False
        )
        assert all(c == 0 for c in result["chain_crossings"])

    def test_default_chain_key_mode_is_transfer(self):
        """DL-13: the chain-tear key means `transfer`, not `destroy`."""
        import inspect

        from sim import run_inv14

        assert run_inv14.CHAIN_KEY_MODE == "transfer"
        for fn in (
            run_inv14._run_one_point,
            run_inv14._run_one_point_ttc,
            run_inv14.run_chain_key_population_sweep,
            run_inv14.run_inv14_ttc_sweep,
        ):
            assert inspect.signature(fn).parameters["chain_key_mode"].default == "transfer"

    def test_rare_consumed_frees_cap_slots_so_crossings_exceed_the_cap(self):
        """In destroy mode a spent rare frees its place under the rare cap, so more
        crossings happen than the cap alone could ever hold -- and the cap is never
        exceeded. Fixed P=20 -> at most int(0.2 * 20) = 4 rares at any tick."""
        from sim.config import SimConfig
        from sim.engine import SimEngine
        from sim.types import Rarity

        cfg = SimConfig(
            initial_population=20,
            join_rate=0.0,
            quit_rate=0.0,
            num_anchors=200,
            unique_count=2,
            chain_key_enabled=True,
            chain_key_mode="destroy",
            chain_key_crossings_required=2,
        )
        engine = SimEngine(cfg, seed=1)
        cap = int(cfg.k_r * 20)
        assert cap == 4
        for _ in range(300):
            engine.tick()
            rares = sum(1 for it in engine.state.items.values() if it.rarity == Rarity.RARE)
            assert rares <= cap
        total_crossings = sum(a.chain_progress for a in engine.state.agents.values())
        assert total_crossings > cap  # measured: 8 (the old unique rule gives 2)


# ---------------------------------------------------------------------------
# run_chain_key_population_sweep
# ---------------------------------------------------------------------------


class TestRunChainKeyPopulationSweep:
    def test_returns_one_row_per_population(self):
        rows = run_chain_key_population_sweep(
            population_range=[2, 20],
            ticks_per_run=50,
            seed=1,
            seeds_per_point=2,
        )
        assert len(rows) == 2

    def test_each_row_has_required_fields(self):
        rows = run_chain_key_population_sweep(
            population_range=[10],
            ticks_per_run=60,
            seed=1,
            seeds_per_point=2,
        )
        row = rows[0]
        required = [
            "population",
            "chain_crossings_median",
            "chain_crossings_q1",
            "chain_crossings_q3",
            "chain_crossings_iqr",
            "rooms_per_run_median",
            "rooms_per_run_q1",
            "rooms_per_run_q3",
            "rooms_per_run_iqr",
            "unique_count",
            "unique_density",
            "n_agents_total",
            "seeds",
        ]
        for field in required:
            assert field in row, f"missing field: {field}"

    def test_population_recorded_correctly(self):
        rows = run_chain_key_population_sweep(
            population_range=[5, 15],
            ticks_per_run=50,
            seed=1,
            seeds_per_point=2,
        )
        assert rows[0]["population"] == 5
        assert rows[1]["population"] == 15

    def test_unique_density_falls_with_population(self):
        """unique_density = unique_count / P — must strictly decrease as P grows."""
        rows = run_chain_key_population_sweep(
            population_range=[2, 20, 200],
            ticks_per_run=50,
            seed=1,
            seeds_per_point=1,
            unique_count=5,
        )
        densities = [r["unique_density"] for r in rows]
        for i in range(len(densities) - 1):
            assert densities[i] > densities[i + 1]

    def test_chain_crossings_follow_the_rare_supply_not_a_fixed_pool(self):
        """The key is a rare item and rares scale with P (cap int(k_r * P)), so the
        median crossings per player are 0 at P=2 (no room for a rare: int(0.2*2)=0),
        positive at P=20 and not lower at P=200. Expectation for exactly these
        parameters (measured: 0, 1, 2): P=2, 20, 200, 300 ticks, seed 1, 5 seeds,
        `transfer`.
        """
        rows = run_chain_key_population_sweep(
            population_range=[2, 20, 200],
            ticks_per_run=300,
            seed=1,
            seeds_per_point=5,
            chain_key_enabled=True,
            chain_key_mode="transfer",
        )
        medians = [r["chain_crossings_median"] for r in rows]
        assert medians[0] == 0
        assert medians[1] > 0
        assert medians[2] >= medians[1]

    def test_rooms_per_run_non_negative(self):
        rows = run_chain_key_population_sweep(
            population_range=[5, 20],
            ticks_per_run=60,
            seed=1,
            seeds_per_point=2,
        )
        for row in rows:
            assert row["rooms_per_run_median"] >= 0
            assert row["rooms_per_run_q1"] >= 0

    def test_n_agents_total_matches_seeds_times_population(self):
        """n_agents_total = seeds_per_point × population (no joins/quits)."""
        pop = 10
        seeds = 3
        rows = run_chain_key_population_sweep(
            population_range=[pop],
            ticks_per_run=50,
            seed=1,
            seeds_per_point=seeds,
        )
        assert rows[0]["n_agents_total"] == pop * seeds

    def test_deterministic_for_fixed_seed(self):
        kwargs = dict(
            population_range=[5, 20],
            ticks_per_run=60,
            seed=3,
            seeds_per_point=2,
        )
        rows1 = run_chain_key_population_sweep(**kwargs)
        rows2 = run_chain_key_population_sweep(**kwargs)
        for r1, r2 in zip(rows1, rows2):
            assert r1["chain_crossings_median"] == pytest.approx(r2["chain_crossings_median"])
            assert r1["rooms_per_run_median"] == pytest.approx(r2["rooms_per_run_median"])

    def test_iqr_bounds_are_consistent(self):
        """q1 <= median <= q3 and iqr == q3 - q1 for both metrics."""
        rows = run_chain_key_population_sweep(
            population_range=[20],
            ticks_per_run=100,
            seed=1,
            seeds_per_point=3,
        )
        row = rows[0]
        assert row["chain_crossings_q1"] <= row["chain_crossings_median"]
        assert row["chain_crossings_median"] <= row["chain_crossings_q3"]
        assert row["chain_crossings_iqr"] == pytest.approx(
            row["chain_crossings_q3"] - row["chain_crossings_q1"]
        )
        assert row["rooms_per_run_q1"] <= row["rooms_per_run_median"]
        assert row["rooms_per_run_median"] <= row["rooms_per_run_q3"]
        assert row["rooms_per_run_iqr"] == pytest.approx(
            row["rooms_per_run_q3"] - row["rooms_per_run_q1"]
        )


# ---------------------------------------------------------------------------
# p_invariance_verdict
# ---------------------------------------------------------------------------


class TestPInvarianceVerdict:
    def _make_rows(self, pop_medians: dict[int, float]) -> list[dict]:
        return [
            {
                "population": p,
                "rooms_per_run_median": m,
                "rooms_per_run_q1": m * 0.8,
                "rooms_per_run_q3": m * 1.2,
                "rooms_per_run_iqr": m * 0.4,
                "chain_crossings_median": 0.0,
                "chain_crossings_q1": 0.0,
                "chain_crossings_q3": 0.0,
                "chain_crossings_iqr": 0.0,
                "unique_count": 5,
                "unique_density": 5 / p,
                "n_agents_total": p * 3,
                "seeds": [1, 2, 3],
            }
            for p, m in pop_medians.items()
        ]

    def test_returns_required_fields(self):
        rows = self._make_rows({2: 10.0, 20: 11.0, 200: 10.5})
        verdict = p_invariance_verdict(rows)
        assert "p_invariant" in verdict
        assert "cv" in verdict
        assert "cv_threshold" in verdict
        assert "verdict" in verdict
        assert "median_rooms_by_population" in verdict

    def test_constant_rooms_is_invariant(self):
        """If rooms-per-run is the same across all P values, it's P-invariant."""
        rows = self._make_rows({2: 10.0, 20: 10.0, 200: 10.0})
        verdict = p_invariance_verdict(rows, cv_threshold=0.20)
        assert verdict["p_invariant"] is True
        assert verdict["cv"] == pytest.approx(0.0)

    def test_highly_variable_rooms_is_not_invariant(self):
        """If rooms-per-run varies wildly, it's not P-invariant."""
        rows = self._make_rows({2: 1.0, 20: 10.0, 200: 100.0})
        verdict = p_invariance_verdict(rows, cv_threshold=0.20)
        assert verdict["p_invariant"] is False
        assert verdict["cv"] > 0.20

    def test_verdict_string_contains_p_invariant(self):
        rows = self._make_rows({2: 10.0, 20: 10.0, 200: 10.0})
        v = p_invariance_verdict(rows)
        assert "P-INVARIANT" in v["verdict"].upper() or "invariant" in v["verdict"].lower()

    def test_verdict_string_contains_not_invariant(self):
        rows = self._make_rows({2: 1.0, 20: 50.0, 200: 200.0})
        v = p_invariance_verdict(rows, cv_threshold=0.20)
        assert "NOT" in v["verdict"].upper() or "not" in v["verdict"].lower()

    def test_median_rooms_recorded_per_population(self):
        rows = self._make_rows({2: 8.0, 20: 9.5})
        verdict = p_invariance_verdict(rows)
        assert verdict["median_rooms_by_population"][2] == pytest.approx(8.0)
        assert verdict["median_rooms_by_population"][20] == pytest.approx(9.5)

    def test_cv_threshold_respected(self):
        """The same data is invariant at a loose threshold but not at a strict one."""
        rows = self._make_rows({2: 10.0, 20: 12.0, 200: 10.5})
        loose = p_invariance_verdict(rows, cv_threshold=0.50)
        strict = p_invariance_verdict(rows, cv_threshold=0.01)
        assert loose["p_invariant"] is True
        assert strict["p_invariant"] is False

    def test_single_population_point_is_invariant(self):
        """With one data point, CV is 0 — trivially invariant."""
        rows = self._make_rows({20: 10.0})
        verdict = p_invariance_verdict(rows)
        assert verdict["p_invariant"] is True


# ---------------------------------------------------------------------------
# Production constants
# ---------------------------------------------------------------------------


class TestProductionConstants:
    def test_population_range_has_five_points(self):
        """T-0133 requires P in {2, 20, 200, 2000, 20000}."""
        assert POPULATION_RANGE == [2, 20, 200, 2000, 20000]

    def test_seeds_per_point_at_least_30(self):
        """T-0133 requires >= 30 seeds per population point."""
        assert SEEDS_PER_POINT >= 30

    def test_rooms_per_run_is_p_invariant_in_sim(self):
        """Integration: rooms-per-run (items received per universe) should be roughly
        P-invariant because common+rare supply scales with k_c*P / k_r*P.

        Uses compressed time and small populations for CI speed. The CV threshold
        is set to 0.50 — generous enough to absorb compressed-time noise while
        still catching a systematic P-dependence.
        """
        rows = run_chain_key_population_sweep(
            population_range=[2, 20, 200],
            ticks_per_run=200,
            seed=42,
            seeds_per_point=5,
            chain_key_enabled=True,
        )
        verdict = p_invariance_verdict(rows, cv_threshold=0.50)
        assert verdict["p_invariant"], (
            f"rooms-per-run unexpectedly P-variant: {verdict['verdict']}, "
            f"CV={verdict['cv']:.3f}, medians={verdict['median_rooms_by_population']}"
        )


# ---------------------------------------------------------------------------
# _run_one_point_ttc  (T-0133: tick-by-tick completion tracking)
# ---------------------------------------------------------------------------


class TestRunOnePointTtc:
    def test_returns_required_fields(self):
        result = _run_one_point_ttc(population=5, ticks=50, seed=1)
        assert "completion_ticks" in result
        assert isinstance(result["completion_ticks"], list)

    def test_completion_ticks_length_matches_population(self):
        result = _run_one_point_ttc(population=8, ticks=50, seed=1)
        assert len(result["completion_ticks"]) == 8

    def test_completion_tick_is_positive_or_none(self):
        # P=10, 300 ticks, two crossings, seed 1 (measured: 1 player finishes)
        result = _run_one_point_ttc(population=10, ticks=300, seed=1)
        assert any(t is not None for t in result["completion_ticks"])
        for t in result["completion_ticks"]:
            assert t is None or t >= 1

    def test_no_completion_when_chain_key_disabled(self):
        """chain_key_enabled=False means chain_progress stays 0 — no completions.
        The same parameters (P=10, 300 ticks, seed 1) do complete with the key on,
        so the disabled run really shows the key's effect."""
        with_key = _run_one_point_ttc(population=10, ticks=300, seed=1, chain_key_enabled=True)
        assert any(t is not None for t in with_key["completion_ticks"])
        result = _run_one_point_ttc(population=10, ticks=300, seed=1, chain_key_enabled=False)
        assert all(t is None for t in result["completion_ticks"])

    def test_some_complete_small_pop_long_run(self):
        """P=10, crossings_required=1, 300 ticks, seed 1: expect completions
        (measured: 6 players finish). P=2 has no room for a rare, so it cannot be used."""
        result = _run_one_point_ttc(
            population=10,
            ticks=300,
            seed=1,
            chain_key_crossings_required=1,
        )
        completions = [t for t in result["completion_ticks"] if t is not None]
        assert len(completions) > 0, "expected ≥1 completion: P=10, 1 crossing, 300 ticks"

    def test_deterministic_for_fixed_seed(self):
        kwargs = dict(population=10, ticks=300, seed=7)  # measured: 2 finish
        r1 = _run_one_point_ttc(**kwargs)
        r2 = _run_one_point_ttc(**kwargs)
        assert any(t is not None for t in r1["completion_ticks"])
        assert r1["completion_ticks"] == r2["completion_ticks"]

    def test_completion_tick_bounded_by_ticks(self):
        """No completion tick should exceed the run length."""
        ticks = 300
        result = _run_one_point_ttc(population=10, ticks=ticks, seed=2)  # measured: 7 finish
        assert any(t is not None for t in result["completion_ticks"])
        for t in result["completion_ticks"]:
            assert t is None or t <= ticks


# ---------------------------------------------------------------------------
# run_inv14_ttc_sweep  (T-0133: population sweep of time-to-completion)
# ---------------------------------------------------------------------------


class TestRunInv14TtcSweep:
    def test_returns_one_row_per_population(self):
        rows = run_inv14_ttc_sweep(
            population_range=[2, 20],
            ticks_per_run=50,
            seed=1,
            seeds_per_point=2,
        )
        assert len(rows) == 2

    def test_each_row_has_required_fields(self):
        rows = run_inv14_ttc_sweep(
            population_range=[10],
            ticks_per_run=60,
            seed=1,
            seeds_per_point=2,
        )
        row = rows[0]
        required = [
            "population",
            "median_ttc",
            "q1_ttc",
            "q3_ttc",
            "iqr_ttc",
            "fraction_completed",
            "n_agents_total",
            "n_completed",
            "seeds",
            "ticks_per_run",
        ]
        for field in required:
            assert field in row, f"missing field: {field}"

    def test_fraction_completed_in_range(self):
        # P=20, 200 ticks, seed 3, 2 seeds: the share lies strictly between 0 and 1
        # (measured: 25%).
        rows = run_inv14_ttc_sweep(
            population_range=[20],
            ticks_per_run=200,
            seed=3,
            seeds_per_point=2,
        )
        assert 0.0 < rows[0]["fraction_completed"] < 1.0

    def test_population_recorded_correctly(self):
        rows = run_inv14_ttc_sweep(
            population_range=[3, 15],
            ticks_per_run=50,
            seed=1,
            seeds_per_point=2,
        )
        assert rows[0]["population"] == 3
        assert rows[1]["population"] == 15

    def test_deterministic_for_fixed_seed(self):
        # P=20 and 40, 200 ticks, seed 3, 2 seeds (measured: 25% and 34% finish)
        kwargs = dict(
            population_range=[20, 40],
            ticks_per_run=200,
            seed=3,
            seeds_per_point=2,
        )
        rows1 = run_inv14_ttc_sweep(**kwargs)
        rows2 = run_inv14_ttc_sweep(**kwargs)
        for r1, r2 in zip(rows1, rows2):
            assert r1["fraction_completed"] > 0.0
            assert r1["fraction_completed"] == pytest.approx(r2["fraction_completed"])
            assert r1["median_ttc"] is not None
            assert r1["median_ttc"] == r2["median_ttc"]

    def test_iqr_bounds_consistent_when_completions_exist(self):
        """q1 ≤ median ≤ q3 and iqr = q3 - q1, for populations where completions occur."""
        rows = run_inv14_ttc_sweep(
            population_range=[20],
            ticks_per_run=300,
            seed=1,
            seeds_per_point=5,
            chain_key_crossings_required=1,
        )
        row = rows[0]
        assert row["fraction_completed"] > 0
        assert row["q1_ttc"] <= row["median_ttc"]
        assert row["median_ttc"] <= row["q3_ttc"]
        assert row["iqr_ttc"] == pytest.approx(row["q3_ttc"] - row["q1_ttc"])

    def test_n_agents_total_matches_seeds_times_population(self):
        """n_agents_total = seeds_per_point × population (no joins/quits)."""
        pop, seeds = 10, 3
        rows = run_inv14_ttc_sweep(
            population_range=[pop],
            ticks_per_run=50,
            seed=1,
            seeds_per_point=seeds,
        )
        assert rows[0]["n_agents_total"] == pop * seeds

    def test_zero_completions_gives_none_stats(self):
        """When nobody completes, median_ttc/q1/q3/iqr must all be None."""
        rows = run_inv14_ttc_sweep(
            population_range=[5],
            ticks_per_run=1,   # absurdly short: impossible to complete
            seed=1,
            seeds_per_point=2,
        )
        row = rows[0]
        assert row["fraction_completed"] == pytest.approx(0.0)
        assert row["median_ttc"] is None
        assert row["q1_ttc"] is None
        assert row["q3_ttc"] is None
        assert row["iqr_ttc"] is None


# ---------------------------------------------------------------------------
# monotonicity_verdict  (T-0133: explicit monotonicity answer)
# ---------------------------------------------------------------------------


class TestMonotonicityVerdict:
    def _make_ttc_rows(self, pop_medians: dict) -> list[dict]:
        return [
            {
                "population": p,
                "median_ttc": m,
                "q1_ttc": m * 0.8 if m is not None else None,
                "q3_ttc": m * 1.2 if m is not None else None,
                "iqr_ttc": m * 0.4 if m is not None else None,
                "fraction_completed": 1.0 if m is not None else 0.0,
                "n_agents_total": p * 3,
                "n_completed": p * 3 if m is not None else 0,
                "seeds": [1, 2, 3],
                "ticks_per_run": 200,
            }
            for p, m in pop_medians.items()
        ]

    def test_returns_required_fields(self):
        rows = self._make_ttc_rows({2: 10.0, 20: 20.0, 200: 30.0})
        v = monotonicity_verdict(rows)
        assert "monotonic" in v
        assert "direction" in v
        assert "verdict" in v
        assert "median_ttc_by_population" in v

    def test_strictly_increasing_is_monotonic(self):
        rows = self._make_ttc_rows({2: 10.0, 20: 20.0, 200: 30.0})
        v = monotonicity_verdict(rows)
        assert v["monotonic"] is True
        assert v["direction"] == "increasing"

    def test_strictly_decreasing_is_monotonic(self):
        rows = self._make_ttc_rows({2: 30.0, 20: 20.0, 200: 10.0})
        v = monotonicity_verdict(rows)
        assert v["monotonic"] is True
        assert v["direction"] == "decreasing"

    def test_non_monotonic_detected(self):
        rows = self._make_ttc_rows({2: 10.0, 20: 30.0, 200: 15.0})
        v = monotonicity_verdict(rows)
        assert v["monotonic"] is False
        assert "non-monotonic" in v["direction"]

    def test_verdict_string_non_empty(self):
        rows = self._make_ttc_rows({2: 10.0, 20: 20.0, 200: 30.0})
        v = monotonicity_verdict(rows)
        assert isinstance(v["verdict"], str) and len(v["verdict"]) > 0

    def test_single_point_trivially_monotonic(self):
        rows = self._make_ttc_rows({20: 10.0})
        v = monotonicity_verdict(rows)
        assert v["monotonic"] is True

    def test_median_ttc_recorded_per_population(self):
        rows = self._make_ttc_rows({2: 5.0, 20: 10.0})
        v = monotonicity_verdict(rows)
        assert v["median_ttc_by_population"][2] == pytest.approx(5.0)
        assert v["median_ttc_by_population"][20] == pytest.approx(10.0)

    def test_none_ttc_rows_skipped_in_analysis(self):
        """Populations where nobody completed (median_ttc=None) are excluded from
        the monotonicity check but still appear in median_ttc_by_population."""
        rows = self._make_ttc_rows({2: None, 20: 10.0, 200: 20.0})
        v = monotonicity_verdict(rows)
        # Should not crash; the two non-None points are increasing.
        assert v["monotonic"] is True
        assert v["median_ttc_by_population"][2] is None

    def test_all_none_is_trivially_monotonic(self):
        """If no population completed, the direction is indeterminate but monotonic."""
        rows = self._make_ttc_rows({2: None, 20: None})
        v = monotonicity_verdict(rows)
        assert v["monotonic"] is True


# ---------------------------------------------------------------------------
# _write_inv14_report
# ---------------------------------------------------------------------------


class TestWriteInv14Report:
    def test_zero_completion_note_does_not_claim_ttc_diverges_with_p(self, tmp_path):
        """The 0% note only reports that no completion was seen in the window.

        The old sentence belonged to the fixed unique-count key; with the rare-tier
        key (DL-13) crossings do not fall as P grows.
        """
        ttc_rows = [
            {
                "population": 2,
                "fraction_completed": 0.0,
                "median_ttc": None,
                "q1_ttc": None,
                "q3_ttc": None,
                "iqr_ttc": None,
            },
            {
                "population": 20,
                "fraction_completed": 0.25,
                "median_ttc": 120.0,
                "q1_ttc": 80.0,
                "q3_ttc": 160.0,
                "iqr_ttc": 80.0,
            },
        ]
        ck_rows = [
            {
                "population": 2,
                "unique_density": 2.5,
                "chain_crossings_median": 0.0,
                "chain_crossings_q1": 0.0,
                "chain_crossings_q3": 0.0,
                "rooms_per_run_median": 10.0,
                "rooms_per_run_q1": 9.0,
                "rooms_per_run_q3": 11.0,
            }
        ]
        path = tmp_path / "inv14_report.md"
        _write_inv14_report(
            ttc_rows,
            {"verdict": "indeterminate"},
            ck_rows,
            {"verdict": "invariant"},
            path,
        )
        text = path.read_text(encoding="utf-8")
        assert "no completion was seen in the" in text
        assert "tick measurement window" in text
        assert "exceeds the" not in text
        assert "TTC → ∞" not in text

    def test_report_is_written_as_utf8(self, tmp_path, monkeypatch):
        """The report holds characters such as '∈', so it must not depend on the system encoding."""
        seen = []
        original = Path.write_text

        def record(self, data, encoding=None, *args, **kwargs):
            seen.append(encoding)
            return original(self, data, encoding, *args, **kwargs)

        monkeypatch.setattr(Path, "write_text", record)
        _write_inv14_report(
            [], {"verdict": "v"}, [], {"verdict": "v"}, tmp_path / "inv14_report.md"
        )
        assert seen == ["utf-8"]
