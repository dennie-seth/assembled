"""Provenance validation checks (T-0151).

Validates provenance sidecar JSON against the requirements in PLAN.md §0
and `.claude/rules/conduct.md`: every generated asset must have model +
license + prompt + seed, and (T-0151) a non-null `model_hash` -- without
it, the exact weights that produced the asset cannot be proven.

Implements `13-asset-pipeline.md` §2 (validation gate, T-0102).
"""

from __future__ import annotations

import json
import os
from pathlib import Path

from asset_gate.blender_provenance import check_blender_provenance, is_blender_record
from asset_gate.result import CheckResult

_MISSING = object()
_BASELINE_FILENAME = "provenance_baseline.txt"


def check_provenance_model_hash(
    provenance: dict, rel_path: Path | str | None = None
) -> CheckResult:
    """Fail if ``model_hash`` is absent, null, or empty in a provenance record.

    PLAN.md §0: "a null hash means the exact weights that produced an asset
    cannot be proven."  The validation gate (T-0102) must reject any write
    that would leave this field unresolved.

    A Blender record (DL-33, T-0476: ``origin`` exactly ``"blender"``, any
    ``blender_*`` field, or an ``origin`` that is a misspelling/other case of
    it) has no model, so it is judged by
    `blender_provenance.check_blender_provenance` instead; every other record
    keeps this check unchanged.

    Args:
        provenance: a dict loaded from a ``.provenance.json`` sidecar.
        rel_path: the sidecar's path relative to the swept root, used only by
            the Blender check (character-class sheets need extra fields).

    Returns:
        ``CheckResult`` with ``passed=True`` iff ``model_hash`` is a
        non-empty string (or, for a Blender record, the record is complete).
    """
    if not isinstance(provenance, dict):
        return CheckResult(
            check="provenance_model_hash",
            passed=False,
            reason=f"provenance record must be a JSON object, got {type(provenance).__name__}",
            details={"present": False},
        )
    if is_blender_record(provenance):
        return check_blender_provenance(provenance, rel_path)

    model_hash = provenance.get("model_hash", _MISSING)

    if model_hash is _MISSING:
        return CheckResult(
            check="provenance_model_hash",
            passed=False,
            reason="model_hash key is missing from provenance record (PLAN.md §0)",
            details={"present": False},
        )

    if not model_hash:
        return CheckResult(
            check="provenance_model_hash",
            passed=False,
            reason=(
                "model_hash is null or empty -- exact weights cannot be proven "
                "(PLAN.md §0, T-0151)"
            ),
            details={"model_hash": model_hash},
        )

    return CheckResult(
        check="provenance_model_hash",
        passed=True,
        reason=f"model_hash is present ({str(model_hash)[:16]}...)",
        details={"model_hash": model_hash},
    )


def rel_under_assets_final(name: str) -> str | None:
    """The part of *name* after ``assets/final/`` (forward-slashed), or None."""
    parts = Path(os.path.abspath(name)).parts
    for i in range(len(parts) - 3, -1, -1):
        if parts[i] == "assets" and parts[i + 1] == "final":
            return "/".join(parts[i + 2 :])
    return None


def invalid_json_result(name: str, exc: Exception) -> CheckResult:
    """A failed check for a sidecar that cannot be read as JSON (never excused)."""
    return CheckResult(
        check="provenance_model_hash",
        passed=False,
        reason=f"{name}: not valid JSON ({type(exc).__name__}: {exc})",
        details={"path": name, "invalid_json": True},
    )


def _default_baseline_path() -> Path:
    return Path(__file__).parent / _BASELINE_FILENAME


def load_baseline(path: Path | str | None = None) -> frozenset[str]:
    """Load the set of documented, pre-existing null-hash paths (HANDOFF §21).

    These are already-audited gaps -- synth-fallback placeholders and the
    T-0209 concept sheet, catalogued in PR #221's audit table -- that need
    real regeneration, not a backfill, and are tracked in a follow-up card
    rather than fixed here. `sweep_provenance_model_hash` exempts exactly
    these paths so introducing the sweep (and every later PR touching it)
    doesn't re-fail on already-known debt; anything not listed here still
    fails the gate.
    """
    baseline_path = Path(path) if path is not None else _default_baseline_path()
    if not baseline_path.exists():
        return frozenset()
    return frozenset(
        line.strip()
        for line in baseline_path.read_text().splitlines()
        if line.strip() and not line.strip().startswith("#")
    )


def sweep_provenance_model_hash(
    root: Path | str, baseline: frozenset[str] = frozenset()
) -> list[CheckResult]:
    """Run `check_provenance_model_hash` against every ``*.provenance.json``
    under *root*, recursively.

    (HANDOFF §21) T-0151 enforced ``model_hash`` inside one writer
    (`comfy_client.pipeline.generate()`); several other asset-writing paths
    (concept-art LoRA generation, standalone synth-fallback scripts) never
    went through it and shipped null hashes undetected because nothing
    scanned the committed tree. This sweep is writer-agnostic -- it reads
    the sidecars that actually landed in the repo, so a gap in any future
    writer is still caught here regardless of which code path produced it.

    *baseline* is a set of paths (relative to *root*, forward-slashed)
    that are allowed to keep failing `check_provenance_model_hash` --
    documented pre-existing gaps (see `load_baseline`). Anything not in
    *baseline* must pass.
    """
    results = []
    for path in sorted(Path(root).rglob("*.provenance.json")):
        rel = path.relative_to(root) if path.is_relative_to(root) else path
        rel_str = str(rel).replace("\\", "/")
        try:
            provenance = json.loads(path.read_text())
        except ValueError as exc:  # JSONDecodeError and UnicodeDecodeError
            results.append(invalid_json_result(rel_str, exc))
            continue
        # Asset class: same assets/final/ lookup as the single command, for any
        # sweep root; falls back to the root-relative path when not under one.
        single = check_provenance_model_hash(
            provenance, rel_under_assets_final(str(path)) or rel_str
        )

        # A baseline entry excuses only a documented pre-existing missing/null
        # model_hash in a JSON object. It never excuses a record that goes to the
        # Blender check (T-0476: those are new), nor a non-object sidecar.
        if (
            not single.passed
            and rel_str in baseline
            and isinstance(provenance, dict)
            and not is_blender_record(provenance)
            and provenance.get("model_hash") is None
        ):
            results.append(
                CheckResult(
                    check="provenance_model_hash",
                    passed=True,
                    reason=(
                        f"{rel}: {single.reason} "
                        "[baseline-exempt: documented pre-existing gap, HANDOFF §21]"
                    ),
                    details={**single.details, "path": rel_str, "baseline_exempt": True},
                )
            )
            continue

        results.append(
            CheckResult(
                check="provenance_model_hash",
                passed=single.passed,
                reason=f"{rel}: {single.reason}",
                details={**single.details, "path": rel_str},
            )
        )
    return results
