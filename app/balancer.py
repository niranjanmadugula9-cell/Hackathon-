"""Blueprint balance & marks validator for PaperCraft Studio (IGNITE-2026 Limitation 02).

Enforces:
- Every unit must appear (minimum question count / marks > 0)
- Total marks across units must match the paper's target total marks exactly
- Difficulty distribution (Easy / Medium / Hard) sums to 100% and checks actual generated paper balance
"""

from __future__ import annotations

from typing import Any


def validate_blueprint(
    total_marks: int,
    units: list[dict[str, Any]],
    difficulty_mix: dict[str, int] | None = None,
    actual_questions: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Validate blueprint rules before generation or actual generated paper questions."""
    issues: list[dict[str, str]] = []
    warnings: list[dict[str, str]] = []

    if total_marks <= 0:
        issues.append({"code": "TOTAL_MARKS_INVALID", "message": "Total marks must be greater than zero."})

    if not units:
        issues.append({"code": "NO_UNITS", "message": "Add at least one syllabus unit to build a balanced paper."})
        return {
            "is_valid": False,
            "target_total_marks": total_marks,
            "allocated_marks": 0,
            "marks_delta": -total_marks,
            "unit_count": 0,
            "covered_units": 0,
            "unit_breakdown": [],
            "difficulty_target": difficulty_mix or {"Easy": 30, "Medium": 50, "Hard": 20},
            "difficulty_actual": {"Easy": 0, "Medium": 0, "Hard": 0},
            "issues": issues,
            "warnings": warnings,
        }

    allocated_marks = 0
    covered_units = 0
    unit_breakdown: list[dict[str, Any]] = []

    for u in units:
        name = str(u.get("name", "")).strip() or "Untitled Unit"
        target_q = int(u.get("question_count", 0) or 0)
        target_m = int(u.get("marks", 0) or 0)
        allocated_marks += target_m
        if target_q <= 0 or target_m <= 0:
            issues.append(
                {
                    "code": "UNIT_EMPTY",
                    "message": f'Unit "{name}" must have at least 1 question and positive marks.',
                }
            )
        else:
            covered_units += 1

        max_share = max(0.45, 1.0 / len(units) + 0.25) if len(units) > 1 else 1.0
        share = (target_m / total_marks) if total_marks > 0 else 0
        if len(units) >= 3 and share > max_share:
            warnings.append(
                {
                    "code": "UNIT_HEAVY",
                    "message": f'Unit "{name}" carries {round(share * 100)}% of total marks — consider balancing across units.',
                }
            )

        row: dict[str, Any] = {
            "name": name,
            "target_questions": target_q,
            "target_marks": target_m,
            "share_percent": round(share * 100, 1),
        }

        if actual_questions is not None:
            matched = [q for q in actual_questions if q.get("unit", "").strip().lower() == name.lower()]
            actual_q = len(matched)
            actual_m = sum(float(q.get("marks", 0) or 0) for q in matched)
            row["actual_questions"] = actual_q
            row["actual_marks"] = round(actual_m, 2)
            row["covered"] = actual_q > 0
            if actual_q == 0:
                issues.append(
                    {
                        "code": "ACTUAL_UNIT_MISSING",
                        "message": f'Generated paper is missing questions from unit "{name}".',
                    }
                )
            elif abs(actual_m - target_m) > 0.01:
                warnings.append(
                    {
                        "code": "ACTUAL_UNIT_MARKS_MISMATCH",
                        "message": f'Unit "{name}" has {actual_m:g} marks (target {target_m}).',
                    }
                )
        unit_breakdown.append(row)

    if allocated_marks != total_marks:
        diff = allocated_marks - total_marks
        verb = "exceeds" if diff > 0 else "is short of"
        issues.append(
            {
                "code": "MARKS_MISMATCH",
                "message": f"Allocated unit marks ({allocated_marks}) {verb} target total ({total_marks}) by {abs(diff)}.",
            }
        )

    diff_target = difficulty_mix or {"Easy": 30, "Medium": 50, "Hard": 20}
    diff_sum = sum(int(diff_target.get(k, 0) or 0) for k in ("Easy", "Medium", "Hard"))
    if diff_sum != 100:
        issues.append(
            {
                "code": "DIFFICULTY_SUM",
                "message": f"Difficulty percentages must sum to 100% (currently {diff_sum}%).",
            }
        )

    actual_diff_pct = {"Easy": 0.0, "Medium": 0.0, "Hard": 0.0}
    actual_total_marks = 0.0
    if actual_questions is not None:
        actual_total_marks = sum(float(q.get("marks", 0) or 0) for q in actual_questions)
        if abs(actual_total_marks - total_marks) > 0.01:
            issues.append(
                {
                    "code": "ACTUAL_TOTAL_MISMATCH",
                    "message": f"Paper total marks ({actual_total_marks:g}) do not match target ({total_marks}).",
                }
            )
        if actual_questions:
            counts = {"Easy": 0, "Medium": 0, "Hard": 0}
            for q in actual_questions:
                d = str(q.get("difficulty", "Medium")).capitalize()
                if d not in counts:
                    d = "Medium"
                counts[d] += 1
            total_q = len(actual_questions)
            actual_diff_pct = {k: round((v / total_q) * 100, 1) for k, v in counts.items()}

    return {
        "is_valid": len(issues) == 0,
        "target_total_marks": total_marks,
        "allocated_marks": allocated_marks,
        "actual_total_marks": round(actual_total_marks, 2) if actual_questions is not None else allocated_marks,
        "marks_delta": allocated_marks - total_marks,
        "unit_count": len(units),
        "covered_units": covered_units,
        "unit_breakdown": unit_breakdown,
        "difficulty_target": {k: int(diff_target.get(k, 0) or 0) for k in ("Easy", "Medium", "Hard")},
        "difficulty_actual": actual_diff_pct,
        "issues": issues,
        "warnings": warnings,
    }


def auto_balance_units(total_marks: int, units: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Evenly distribute total marks across all units, ensuring every unit appears."""
    if not units or total_marks <= 0:
        return units
    n = len(units)
    base_marks = max(1, total_marks // n)
    remainder = total_marks - (base_marks * n)
    balanced: list[dict[str, Any]] = []
    for idx, u in enumerate(units):
        m = base_marks + (1 if idx < remainder else 0)
        q_count = max(1, int(u.get("question_count", 0) or 0))
        if m < q_count:
            q_count = m
        elif q_count == 1 and m >= 4 and u.get("question_type", "MCQ") == "MCQ":
            q_count = max(2, round(m / 2))
        balanced.append(
            {
                **u,
                "marks": m,
                "question_count": q_count,
            }
        )
    return balanced
