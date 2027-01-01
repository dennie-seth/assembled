"""Tests for the Round-2 sweep runner — population helps, DM-5, chain-key drain.

See docs/design/08-invariants.md §4, docs/design/15-server-ops.md §8,
docs/design/12-tears.md §3a.
"""

from __future__ import annotations

from sim.run_round2 import (
    _chainkey_config,
    gini,
    run_chain_key_sweep,
    run_dm5_sweep,
    run_population_sweep,
)


class TestGini:
    def test_perfect_equality_is_zero(self):
        assert gini([5, 5, 5, 5]) == 0.0

    def test_maximal_inequality_approaches_one(self):
        # One agent holds everything, the rest hold nothing.
        values = [0, 0, 0, 100]
        assert gini(values) > 0.7

    def test_empty_is_zero(self):
        assert gini([]) == 0.0

    def test_all_zero_is_zero(self):
        assert gini([0, 0, 0]) == 0.0

    def test_more_spread_is_more_unequal(self):
        equal = gini([10, 10, 10, 10])
        unequal = gini([1, 1, 1, 37])
        assert unequal > equal


class TestPopulationSweep:
    def test_returns_one_row_per_population_point(self):
        rows = run_population_sweep(
            population_range=[2, 10, 50], ticks=200, seed=1, seeds_per_point=1
        )
        assert [r["population"] for r in rows] == [2, 10, 50]

    def test_row_shape(self):
        rows = run_population_sweep(population_range=[10], ticks=200, seed=1, seeds_per_point=2)
        row = rows[0]
        for key in (
            "population",
            "ticks_run",
            "seeds",
            "avg_steady_state_items_per_hour",
            "inv7_tick_fraction",
            "inv7_tick_fraction_min",
            "inv7_tick_fraction_max",
            "inv8_tick_fraction",
            "inv9_tick_fraction",
        ):
            assert key in row
        assert 0.0 <= row["inv7_tick_fraction"] <= 1.0
        assert len(row["seeds"]) == 2

    def test_deterministic_for_fixed_seed(self):
        rows1 = run_population_sweep(
            population_range=[2, 20], ticks=300, seed=5, seeds_per_point=2
        )
        rows2 = run_population_sweep(
            population_range=[2, 20], ticks=300, seed=5, seeds_per_point=2
        )
        assert rows1 == rows2

    def test_very_low_population_starves_rare_gating_types(self):
        # k_r=0.2 default => rare_cap = int(0.2*P) = 0 for P < 5, so the two
        # rare gating types can structurally never spawn — INV-7 must fail
        # on effectively every tick, regardless of seed.
        rows = run_population_sweep(
            population_range=[2], ticks=500, seed=1, seeds_per_point=2
        )
        assert rows[0]["inv7_tick_fraction"] > 0.9


class TestDm5Sweep:
    def test_returns_one_row_per_policy(self):
        rows = run_dm5_sweep(policies=["fifo", "random", "need_weighted"], ticks=500, seed=1)
        assert [r["policy"] for r in rows] == ["fifo", "random", "need_weighted"]

    def test_row_shape(self):
        rows = run_dm5_sweep(policies=["fifo"], ticks=500, seed=1)
        row = rows[0]
        for key in (
            "policy",
            "gini_items_received",
            "min_items_received",
            "max_items_received",
            "mean_items_received",
            "violation_summary",
        ):
            assert key in row
        assert row["gini_items_received"] >= 0.0

    def test_recipient_policy_measurably_changes_the_distribution(self):
        # DM-5's actual ask: does the policy have a measurable effect on
        # distribution at all? (The engine-level TestRecipientPolicy suite
        # already proves the underlying per-tick tie-break mechanism is
        # order-dependent; here we confirm it shows up in aggregate.)
        rows = run_dm5_sweep(
            policies=["fifo", "random", "need_weighted"], ticks=4000, seed=1
        )
        ginis = {r["policy"]: r["gini_items_received"] for r in rows}
        assert len(set(ginis.values())) > 1

    def test_deterministic_for_fixed_seed(self):
        rows1 = run_dm5_sweep(policies=["random"], ticks=500, seed=3)
        rows2 = run_dm5_sweep(policies=["random"], ticks=500, seed=3)
        assert rows1 == rows2


class TestChainKeySweep:
    def test_returns_series_and_summary_for_each_mode(self):
        result = run_chain_key_sweep(
            modes=["destroy", "transfer"], ticks=600, sample_every=60, seed=1
        )
        assert {row["mode"] for row in result["summary"]} == {"destroy", "transfer"}
        assert all(row["mode"] in ("destroy", "transfer") for row in result["series"])

    def test_series_and_summary_count_the_keys_tier_not_uniques(self):
        result = run_chain_key_sweep(modes=["destroy"], ticks=600, sample_every=60, seed=1)
        for row in result["series"]:
            assert "rare_count" in row
        for row in result["summary"]:
            assert "rare_count_initial" in row
            assert "rare_count_final" in row
        keys = {k for r in result["series"] + result["summary"] for k in r}
        assert not any("unique" in k for k in keys)

    def test_destroy_mode_never_exceeds_the_rare_cap(self):
        # Rares are not a fixed pool: the ceiling is the cap, int(k_r * P), set by
        # the population. Bound by the largest population seen in the series.
        cfg = _chainkey_config("destroy")
        result = run_chain_key_sweep(modes=["destroy"], ticks=600, sample_every=60, seed=1)
        peak_population = max(row["population"] for row in result["series"])
        for row in result["series"]:
            assert row["rare_count"] <= int(cfg.k_r * peak_population)

    def test_transfer_mode_yields_more_crossings_than_destroy(self):
        # measured over 600 ticks, seed 1: 61 against 1
        result = run_chain_key_sweep(
            modes=["destroy", "transfer"], ticks=600, sample_every=60, seed=1
        )
        crossings = {
            r["mode"]: r["total_chain_crossings_completed"] for r in result["summary"]
        }
        assert crossings["transfer"] > crossings["destroy"]

    def test_destroy_mode_pool_counts_as_exhausted_only_after_a_rare_was_seen(self):
        # The run begins without rares, so an empty first sample is not "exhausted":
        # exhaustion is the first empty sample after a sample that had a rare
        # (measured: first rare at 1,440, empty at 1,470).
        result = run_chain_key_sweep(modes=["destroy"], ticks=3000, sample_every=30, seed=1)
        summary = result["summary"][0]
        expected = None
        seen = False
        for row in result["series"]:
            if row["rare_count"] > 0:
                seen = True
            elif seen:
                expected = row["tick"]
                break
        assert expected is not None
        assert summary["exhausted_at_tick"] == expected

    def test_exhausted_at_tick_is_none_when_no_rare_is_ever_sampled(self):
        result = run_chain_key_sweep(modes=["destroy"], ticks=600, sample_every=60, seed=1)
        assert all(row["rare_count"] == 0 for row in result["series"])
        summary = result["summary"][0]
        assert summary["exhausted_at_tick"] is None
        # the share of samples at zero still counts all samples
        assert summary["fraction_of_run_at_zero"] == 1.0

    def test_deterministic_for_fixed_seed(self):
        r1 = run_chain_key_sweep(modes=["destroy"], ticks=500, sample_every=60, seed=9)
        r2 = run_chain_key_sweep(modes=["destroy"], ticks=500, sample_every=60, seed=9)
        assert r1 == r2
