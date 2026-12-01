#!/usr/bin/env python3
"""
Standalone, idempotent database migration & seed script for the Mindcare Campus
Counselor Appointment Booking feature.

Creates:
  - counselors
  - counselor_availabilities
  - appointments
  - uq_counselor_active_slot & uq_student_active_slot partial unique indexes (SQLite / PostgreSQL)

Seeds:
  - 4 campus counselors with weekday availability (10:00-16:00 IST, 30-min slots,
    lunch break 13:00-14:00). One counselor also has Wednesday off to demonstrate
    counselor-specific off-days.

Usage:
  python migrate_counseling.py
"""

import logging
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from database import SessionLocal, engine, init_db
from models import Counselor, CounselorAvailability, ensure_appointment_partial_indexes

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
)
logger = logging.getLogger("mindcare_campus-counseling-migration")

SAMPLE_COUNSELORS = [
    {
        "name": "Dr. Ananya Sharma",
        "specialization": "Academic Stress & Exam Anxiety",
        "bio": "Clinical psychologist specializing in performance pressure, study burnout, and cognitive-behavioral strategies for university students.",
        "days": [0, 1, 2, 3, 4],  # Mon - Fri
    },
    {
        "name": "Prof. Rohan Verma",
        "specialization": "Sleep Hygiene & Digital Balance",
        "bio": "Student wellness specialist focused on circadian recovery, screen fatigue, habit architecture, and sustainable daily routines.",
        "days": [0, 1, 2, 3, 4],  # Mon - Fri
    },
    {
        "name": "Ms. Priya Nair",
        "specialization": "Emotional Resilience & Campus Life",
        "bio": "Warm, student-centered counselor supporting adjustment challenges, homesickness, relationship stress, and self-compassion.",
        "days": [0, 1, 3, 4],  # Mon, Tue, Thu, Fri (Wed off-day)
    },
    {
        "name": "Dr. Kabir Mehta",
        "specialization": "Mindfulness & Anxiety Recovery",
        "bio": "Mindfulness-based stress reduction practitioner helping students manage overwhelm, panic symptoms, and focus blocks.",
        "days": [0, 1, 2, 3, 4],  # Mon - Fri
    },
]

# 10:00-13:00 and 14:00-16:00 (30-minute slots, 13:00-14:00 lunch break)
DEFAULT_WINDOWS = [
    ("10:00", "13:00", 30),
    ("14:00", "16:00", 30),
]


def seed_counselors(db=None) -> int:
    """Idempotently seed sample counselors and weekday availability. Returns count added."""
    own_session = db is None
    if own_session:
        db = SessionLocal()

    added = 0
    try:
        existing_names = {row[0].strip().lower() for row in db.query(Counselor.name).all()}
        for item in SAMPLE_COUNSELORS:
            if item["name"].strip().lower() in existing_names:
                continue

            counselor = Counselor(
                name=item["name"],
                specialization=item["specialization"],
                bio=item["bio"],
                is_active=True,
            )
            db.add(counselor)
            db.flush()

            for dow in item["days"]:
                for start_str, end_str, dur in DEFAULT_WINDOWS:
                    db.add(
                        CounselorAvailability(
                            counselor_id=counselor.id,
                            day_of_week=dow,
                            start_time=start_str,
                            end_time=end_str,
                            slot_duration_minutes=dur,
                        )
                    )
            added += 1

        if added > 0:
            db.commit()
            logger.info("Seeded %d campus counselors with weekday availability.", added)
        else:
            logger.info("Sample counselors already present; skipping seed.")
    except Exception:
        db.rollback()
        raise
    finally:
        if own_session:
            db.close()

    return added


def run_migration() -> None:
    logger.info("Running counseling schema migration...")
    init_db()
    with engine.begin() as conn:
        ensure_appointment_partial_indexes(conn, engine.dialect.name)
    added = seed_counselors()
    logger.info("Counseling migration complete (new counselors seeded: %d).", added)


if __name__ == "__main__":
    run_migration()
