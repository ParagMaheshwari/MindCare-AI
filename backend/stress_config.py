"""
Centralized stress level thresholds and classification for Mindcare Campus.

Maps self-reported stress levels and ML wellness scores into normalized tiers:
  - LOW
  - MODERATE
  - HIGH
  - CRITICAL
"""

from typing import Optional

STRESS_TIERS = ("LOW", "MODERATE", "HIGH", "CRITICAL")

# Thresholds on the 0-10 ML wellness score scale (lower score = higher distress)
STRESS_SCORE_THRESHOLDS = {
    "CRITICAL_SCORE_MAX": 2.5,   # score < 2.5 -> CRITICAL
    "HIGH_SCORE_MAX": 4.0,       # score < 4.0 -> HIGH
    "MODERATE_SCORE_MAX": 7.0,   # score < 7.0 -> MODERATE
}

STRESS_LABEL_TO_TIER = {
    "low": "LOW",
    "minimal": "LOW",
    "medium": "MODERATE",
    "moderate": "MODERATE",
    "high": "HIGH",
    "elevated": "HIGH",
    "very high": "CRITICAL",
    "very_high": "CRITICAL",
    "severe": "CRITICAL",
    "critical": "CRITICAL",
}

EMERGENCY_SUPPORT = {
    "tele_manas_primary": "14416",
    "tele_manas_toll_free": "1800-891-4416",
    "campus_emergency_placeholder": "+91-XXXX-XXXXXX (Campus 24/7 Wellness Helpline)",
}


def classify_stress_level(
    stress_level: Optional[str] = None,
    wellness_score: Optional[float] = None,
) -> str:
    """
    Return normalized stress tier ('LOW', 'MODERATE', 'HIGH', 'CRITICAL')
    from self-reported stress level and/or ML wellness score (0-10).
    Uses the higher-severity signal if both are provided.
    """
    tier_rank = {"LOW": 0, "MODERATE": 1, "HIGH": 2, "CRITICAL": 3}
    detected = "MODERATE" if stress_level is None and wellness_score is None else "LOW"

    if stress_level:
        cleaned = str(stress_level).strip().lower()
        if cleaned in STRESS_LABEL_TO_TIER:
            detected = STRESS_LABEL_TO_TIER[cleaned]

    if wellness_score is not None:
        try:
            score = float(wellness_score)
            if score < STRESS_SCORE_THRESHOLDS["CRITICAL_SCORE_MAX"]:
                score_tier = "CRITICAL"
            elif score < STRESS_SCORE_THRESHOLDS["HIGH_SCORE_MAX"]:
                score_tier = "HIGH"
            elif score < STRESS_SCORE_THRESHOLDS["MODERATE_SCORE_MAX"]:
                score_tier = "MODERATE"
            else:
                score_tier = "LOW"

            if tier_rank[score_tier] > tier_rank[detected]:
                detected = score_tier
        except (TypeError, ValueError):
            pass

    return detected
