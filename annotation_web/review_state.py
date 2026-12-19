"""Resolve the effective state without changing imported review records."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any


def resolve_review(
    review: Mapping[str, Any], *, has_shapes: bool, negative_revision: str = "",
    revision: str | None = None, decision_stat: list[int] | None = None, error: str = "",
) -> dict[str, Any]:
    """A content revision takes precedence over the list-only stat fingerprint."""
    status = review.get("status", "pending")
    intent = review.get("work_intent")
    comment = str(review.get("comment") or "")
    base = "labeled" if has_shapes else "unlabeled"

    def result(state: str, effective: str = "pending", *, negative: bool = False, reason: str = ""):
        return {
            "work_state": state, "work_reason": reason, "review_status": effective,
            "review_negative": negative, "review_comment": comment,
            "reviewer": str(review.get("reviewer") or ""), "reviewed_at": str(review.get("timestamp") or ""),
        }

    if intent == "exclude" and status == "rejected" and comment.strip():
        return result("excluded", "rejected", reason=comment)
    if error:
        return result("needs_review", reason=error)
    if status not in ("approved", "rejected", "pending") or intent not in (
        None, "confirm_negative", "verify", "flag", "exclude", "reset",
    ):
        return result("needs_review", reason="審核紀錄格式無效。")
    if intent == "exclude":
        return result("needs_review", reason="排除紀錄缺少原因或狀態不符。")
    if intent == "reset":
        return result(base)
    if "decision_revision" in review or intent is not None:
        current = (review.get("decision_revision") == revision if revision is not None else
                   decision_stat is not None and review.get("decision_stat") == decision_stat)
        if not current:
            return result(base)
    evidence = review.get("negative_sample_revision")
    if evidence and (has_shapes or evidence != negative_revision):
        return result(base)
    if status == "rejected" or intent == "flag":
        return result("needs_review", "rejected", reason=comment)
    if intent == "confirm_negative":
        return result("negative", negative=True) if evidence and status == "pending" else result(base)
    if status == "approved" and (intent is None or intent == "verify"):
        if has_shapes or evidence:
            return result("verified", "approved", negative=bool(evidence))
        # A legacy classification-only approval is not proof of a negative.
        if intent is None:
            return result(base, "approved")
    return result(base)
