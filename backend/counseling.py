"""
counseling.py — FastAPI router & atomic booking service for Campus Counselor Appointments.

Guarantees:
  - All times stored in naive UTC; slots generated & validated against campus local timezone
    (default Asia/Kolkata).
  - Database-level no-clash enforcement via partial unique indexes (SQLite / PostgreSQL)
    plus atomic locking transactions (BEGIN IMMEDIATE on SQLite, SELECT ... FOR UPDATE on
    PostgreSQL/MySQL) and interval overlap checks.
  - Strict privacy: appointment notes are never logged; slot listings never expose who booked;
    students can only view/cancel/reschedule their own appointments.
"""

import logging
import os
import random
import time as _time
from datetime import date as date_cls, datetime, time as time_cls, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple
from zoneinfo import ZoneInfo

from fastapi import APIRouter, Depends, HTTPException, Query, status
from pydantic import BaseModel, Field
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError, OperationalError
from sqlalchemy.orm import Session

from auth import get_current_user
from database import get_db
from models import Appointment, Assessment, Counselor, CounselorAvailability, User
from stress_config import classify_stress_level

logger = logging.getLogger("mindcare_campus-counseling")

DEFAULT_TIMEZONE = os.getenv("CAMPUS_TIMEZONE", "Asia/Kolkata")
BOOKING_HORIZON_DAYS = 14

router = APIRouter(tags=["Counseling Appointments"])


# ---------------------------------------------------------------------------
# Pydantic Schemas
# ---------------------------------------------------------------------------

class BookAppointmentRequest(BaseModel):
    counselor_id: Optional[int] = Field(default=None, ge=1)
    any_available: bool = False
    start_time: datetime
    note: Optional[str] = Field(default=None, max_length=1000)
    stress_level_at_booking: Optional[str] = Field(default=None, max_length=20)
    tz: Optional[str] = Field(default=DEFAULT_TIMEZONE, max_length=64)


class RescheduleAppointmentRequest(BaseModel):
    counselor_id: Optional[int] = Field(default=None, ge=1)
    any_available: bool = False
    start_time: datetime
    note: Optional[str] = Field(default=None, max_length=1000)
    tz: Optional[str] = Field(default=DEFAULT_TIMEZONE, max_length=64)


# ---------------------------------------------------------------------------
# Timezone & Slot Helpers
# ---------------------------------------------------------------------------

def _get_tz(tz_name: Optional[str]) -> ZoneInfo:
    name = (tz_name or DEFAULT_TIMEZONE).strip() or DEFAULT_TIMEZONE
    try:
        return ZoneInfo(name)
    except Exception:
        try:
            return ZoneInfo(DEFAULT_TIMEZONE)
        except Exception:
            return ZoneInfo("UTC")


def _to_naive_utc(dt: datetime) -> datetime:
    """Convert aware or naive datetime to naive UTC (seconds precision)."""
    if dt.tzinfo is not None:
        utc_dt = dt.astimezone(timezone.utc).replace(tzinfo=None)
    else:
        utc_dt = dt
    return utc_dt.replace(microsecond=0)


def _utc_to_iso(dt: datetime) -> str:
    s = dt.replace(microsecond=0).isoformat()
    return s if s.endswith("Z") else f"{s}Z"


def _parse_hhmm(hhmm: str) -> Tuple[int, int]:
    parts = hhmm.strip().split(":")
    return int(parts[0]), int(parts[1])


def _get_counselor_slots_for_date(
    counselor: Counselor,
    target_date: date_cls,
    campus_tz: ZoneInfo,
) -> List[Dict[str, Any]]:
    """
    Generate all aligned slots on target_date (in campus_tz) for a counselor's availability.
    Returns list of dicts with naive-UTC start_utc, end_utc, local_start, local_end, duration.
    """
    dow = target_date.weekday()  # 0=Mon .. 6=Sun
    windows = [w for w in (counselor.availabilities or []) if w.day_of_week == dow]
    if not windows:
        return []

    slots: List[Dict[str, Any]] = []
    seen_starts = set()

    for win in sorted(windows, key=lambda x: x.start_time):
        sh, sm = _parse_hhmm(win.start_time)
        eh, em = _parse_hhmm(win.end_time)
        dur = max(5, int(win.slot_duration_minutes or 30))

        cur_local = datetime.combine(target_date, time_cls(sh, sm), tzinfo=campus_tz)
        end_local = datetime.combine(target_date, time_cls(eh, em), tzinfo=campus_tz)

        while cur_local + timedelta(minutes=dur) <= end_local:
            slot_end_local = cur_local + timedelta(minutes=dur)
            start_utc = cur_local.astimezone(timezone.utc).replace(tzinfo=None, microsecond=0)
            end_utc = slot_end_local.astimezone(timezone.utc).replace(tzinfo=None, microsecond=0)

            if start_utc not in seen_starts:
                seen_starts.add(start_utc)
                slots.append({
                    "start_utc": start_utc,
                    "end_utc": end_utc,
                    "local_start": cur_local.strftime("%H:%M"),
                    "local_end": slot_end_local.strftime("%H:%M"),
                    "duration_minutes": dur,
                })
            cur_local = slot_end_local

    slots.sort(key=lambda s: s["start_utc"])
    return slots


def _validate_slot_against_availability(
    counselor: Counselor,
    start_utc: datetime,
    campus_tz: ZoneInfo,
) -> Tuple[datetime, datetime]:
    """
    Re-validate on the server that start_utc:
      1. Is strictly in the future.
      2. Falls on an active working day of the counselor (campus_tz).
      3. Aligns exactly with a configured availability window and slot duration.
    Returns (start_utc, end_utc) in naive UTC.
    """
    now_utc = datetime.utcnow().replace(microsecond=0)
    if start_utc <= now_utc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot book a slot in the past. Please choose a future time.",
        )

    local_start = start_utc.replace(tzinfo=timezone.utc).astimezone(campus_tz)
    target_date = local_start.date()

    valid_slots = _get_counselor_slots_for_date(counselor, target_date, campus_tz)
    for slot in valid_slots:
        if slot["start_utc"] == start_utc:
            return slot["start_utc"], slot["end_utc"]

    raise HTTPException(
        status_code=status.HTTP_400_BAD_REQUEST,
        detail="Selected time is outside the counselor's availability or not aligned to slot duration.",
    )


def _has_overlap(existing_appts: List[Appointment], start_utc: datetime, end_utc: datetime) -> bool:
    for appt in existing_appts:
        if appt.start_time < end_utc and appt.end_time > start_utc:
            return True
    return False


# ---------------------------------------------------------------------------
# Atomic Locking Helpers (SQLite + PostgreSQL + MySQL safe)
# ---------------------------------------------------------------------------

def _begin_atomic_booking_tx(db: Session, student_id: int, counselor_ids: List[int]) -> None:
    """
    Begin an atomic write-locked transaction across SQLite, PostgreSQL, and MySQL.
    """
    dialect = db.bind.dialect.name if db.bind else "sqlite"

    # End any implicit read transaction from auth dependency before acquiring write lock
    if db.in_transaction():
        db.commit()

    if dialect == "sqlite":
        max_attempts = 25
        for attempt in range(max_attempts):
            try:
                db.execute(text("BEGIN IMMEDIATE"))
                return
            except OperationalError as oe:
                msg = str(oe).lower()
                if "locked" in msg or "busy" in msg:
                    try:
                        db.rollback()
                    except Exception:
                        pass
                    if attempt == max_attempts - 1:
                        raise HTTPException(
                            status_code=status.HTTP_409_CONFLICT,
                            detail="This slot was just booked. Please choose another.",
                        )
                    _time.sleep(0.015 + random.uniform(0.0, 0.025))
                else:
                    raise
    else:
        # PostgreSQL / MySQL row-level locking in deterministic order to avoid deadlocks
        db.query(User.id).filter(User.id == student_id).with_for_update().first()
        if counselor_ids:
            (
                db.query(Counselor.id)
                .filter(Counselor.id.in_(sorted(set(counselor_ids))))
                .order_by(Counselor.id.asc())
                .with_for_update()
                .all()
            )


def _check_conflicts_in_tx(
    db: Session,
    counselor_id: int,
    student_id: int,
    start_utc: datetime,
    end_utc: datetime,
) -> Optional[str]:
    """Return error detail string if either counselor or student has an overlapping BOOKED slot."""
    counselor_clash = (
        db.query(Appointment.id)
        .filter(
            Appointment.counselor_id == counselor_id,
            Appointment.status == "BOOKED",
            Appointment.start_time < end_utc,
            Appointment.end_time > start_utc,
        )
        .first()
    )
    if counselor_clash:
        return "This slot was just booked. Please choose another."

    student_clash = (
        db.query(Appointment.id)
        .filter(
            Appointment.student_id == student_id,
            Appointment.status == "BOOKED",
            Appointment.start_time < end_utc,
            Appointment.end_time > start_utc,
        )
        .first()
    )
    if student_clash:
        return "You already have another appointment booked during this time."

    return None


def _resolve_stress_tier(db: Session, student_id: int, explicit_level: Optional[str]) -> str:
    if explicit_level:
        return classify_stress_level(stress_level=explicit_level)
    latest = (
        db.query(Assessment)
        .filter(Assessment.user_id == student_id)
        .order_by(Assessment.created_at.desc())
        .first()
    )
    if latest:
        return classify_stress_level(stress_level=latest.stress_level, wellness_score=latest.score)
    return "MODERATE"


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------

@router.get("/counselors")
def list_counselors(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """List all active campus counselors and their weekly availability schedules."""
    counselors = (
        db.query(Counselor)
        .filter(Counselor.is_active == True)  # noqa: E712
        .order_by(Counselor.id.asc())
        .all()
    )
    return {
        "counselors": [c.to_dict(include_availability=True) for c in counselors],
        "timezone": DEFAULT_TIMEZONE,
    }


@router.get("/counselors/{counselor_id}/slots")
def get_counselor_slots(
    counselor_id: str,
    date: str = Query(..., pattern=r"^\d{4}-\d{2}-\d{2}$"),
    tz: Optional[str] = Query(default=DEFAULT_TIMEZONE),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """
    Return all slots for a counselor (or 'any' active counselor) on YYYY-MM-DD in campus/user timezone.
    Never exposes other students' identities or booking notes.
    """
    try:
        target_date = date_cls.fromisoformat(date)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid date format. Expected YYYY-MM-DD.")

    campus_tz = _get_tz(DEFAULT_TIMEZONE)
    display_tz = _get_tz(tz)

    is_any = str(counselor_id).strip().lower() == "any"
    if is_any:
        counselors = (
            db.query(Counselor)
            .filter(Counselor.is_active == True)  # noqa: E712
            .order_by(Counselor.id.asc())
            .all()
        )
        if not counselors:
            return {"counselor_id": "any", "date": date, "timezone": str(display_tz), "slots": []}
    else:
        try:
            cid = int(counselor_id)
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid counselor ID.")
        counselor = db.query(Counselor).filter(Counselor.id == cid, Counselor.is_active == True).first()  # noqa: E712
        if not counselor:
            raise HTTPException(status_code=404, detail="Counselor not found.")
        counselors = [counselor]

    day_start_local = datetime.combine(target_date, time_cls(0, 0), tzinfo=campus_tz)
    day_end_local = day_start_local + timedelta(days=1)
    day_start_utc = day_start_local.astimezone(timezone.utc).replace(tzinfo=None)
    day_end_utc = day_end_local.astimezone(timezone.utc).replace(tzinfo=None)

    counselor_ids = [c.id for c in counselors]
    booked_appts = (
        db.query(Appointment.counselor_id, Appointment.start_time, Appointment.end_time)
        .filter(
            Appointment.counselor_id.in_(counselor_ids),
            Appointment.status == "BOOKED",
            Appointment.start_time < day_end_utc,
            Appointment.end_time > day_start_utc,
        )
        .all()
    )
    booked_by_counselor: Dict[int, List[Tuple[datetime, datetime]]] = {cid: [] for cid in counselor_ids}
    for cid_row, st, et in booked_appts:
        booked_by_counselor.setdefault(cid_row, []).append((st, et))

    # Also fetch current student's own active appointments on that day (safe: own data only)
    student_appts = (
        db.query(Appointment.start_time, Appointment.end_time)
        .filter(
            Appointment.student_id == current_user.id,
            Appointment.status == "BOOKED",
            Appointment.start_time < day_end_utc,
            Appointment.end_time > day_start_utc,
        )
        .all()
    )

    now_utc = datetime.utcnow().replace(microsecond=0)

    def _intervals_overlap(intervals, s_utc, e_utc):
        return any(st < e_utc and et > s_utc for st, et in intervals)

    slot_map: Dict[datetime, Dict[str, Any]] = {}
    for c in counselors:
        c_slots = _get_counselor_slots_for_date(c, target_date, campus_tz)
        for s in c_slots:
            s_utc = s["start_utc"]
            e_utc = s["end_utc"]
            is_future = s_utc > now_utc
            counselor_free = is_future and not _intervals_overlap(booked_by_counselor.get(c.id, []), s_utc, e_utc)
            student_free = not _intervals_overlap(student_appts, s_utc, e_utc)
            slot_available = bool(counselor_free and student_free)

            local_disp_start = s_utc.replace(tzinfo=timezone.utc).astimezone(display_tz)
            local_disp_end = e_utc.replace(tzinfo=timezone.utc).astimezone(display_tz)

            if s_utc not in slot_map:
                slot_map[s_utc] = {
                    "start_time": _utc_to_iso(s_utc),
                    "end_time": _utc_to_iso(e_utc),
                    "local_start": local_disp_start.strftime("%H:%M"),
                    "local_end": local_disp_end.strftime("%H:%M"),
                    "duration_minutes": s["duration_minutes"],
                    "available": slot_available,
                }
            elif slot_available:
                # For "any", if at least one counselor is available, mark slot available
                slot_map[s_utc]["available"] = True

    sorted_slots = [slot_map[k] for k in sorted(slot_map.keys())]
    return {
        "counselor_id": "any" if is_any else counselors[0].id,
        "date": date,
        "timezone": str(display_tz),
        "slots": sorted_slots,
    }


@router.post("/appointments", status_code=status.HTTP_201_CREATED)
def create_appointment(
    payload: BookAppointmentRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """
    Atomically book a counselor appointment.
    Enforces no-clash guarantees for both counselor and student at the database level.
    """
    student_id = current_user.id
    campus_tz = _get_tz(DEFAULT_TIMEZONE)
    start_utc = _to_naive_utc(payload.start_time)

    # Reject past timestamps before touching locks
    now_utc = datetime.utcnow().replace(microsecond=0)
    if start_utc <= now_utc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot book an appointment in the past.",
        )

    use_any = payload.any_available or payload.counselor_id is None
    if use_any:
        candidates = (
            db.query(Counselor)
            .filter(Counselor.is_active == True)  # noqa: E712
            .order_by(Counselor.id.asc())
            .all()
        )
        valid_candidates: List[Tuple[int, datetime, datetime]] = []
        for c in candidates:
            try:
                s_u, e_u = _validate_slot_against_availability(c, start_utc, campus_tz)
                valid_candidates.append((c.id, s_u, e_u))
            except HTTPException:
                continue
        if not valid_candidates:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="No counselors have availability at the selected time.",
            )
    else:
        counselor = (
            db.query(Counselor)
            .filter(Counselor.id == payload.counselor_id, Counselor.is_active == True)  # noqa: E712
            .first()
        )
        if not counselor:
            raise HTTPException(status_code=404, detail="Counselor not found or inactive.")
        s_u, e_u = _validate_slot_against_availability(counselor, start_utc, campus_tz)
        valid_candidates = [(counselor.id, s_u, e_u)]

    stress_tier = _resolve_stress_tier(db, student_id, payload.stress_level_at_booking)
    clean_note = payload.note.strip() if payload.note else None
    candidate_ids = [cid for cid, _, _ in valid_candidates]

    # Enter atomic locking transaction
    try:
        _begin_atomic_booking_tx(db, student_id, candidate_ids)

        chosen: Optional[Tuple[int, datetime, datetime]] = None
        last_conflict_msg = "This slot was just booked. Please choose another."

        for cid, s_u, e_u in valid_candidates:
            conflict_msg = _check_conflicts_in_tx(db, cid, student_id, s_u, e_u)
            if conflict_msg is None:
                chosen = (cid, s_u, e_u)
                break
            last_conflict_msg = conflict_msg

        if chosen is None:
            db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=last_conflict_msg,
            )

        chosen_counselor_id, final_start, final_end = chosen
        now_ts = datetime.utcnow()
        appt = Appointment(
            student_id=student_id,
            counselor_id=chosen_counselor_id,
            start_time=final_start,
            end_time=final_end,
            status="BOOKED",
            note=clean_note,
            stress_level_at_booking=stress_tier,
            created_at=now_ts,
            updated_at=now_ts,
        )
        db.add(appt)
        db.commit()
        db.refresh(appt)
        logger.info("Appointment %d booked for student_id=%d counselor_id=%d", appt.id, student_id, chosen_counselor_id)
        return appt.to_dict()

    except HTTPException:
        raise
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This slot was just booked. Please choose another.",
        )
    except Exception as exc:
        db.rollback()
        logger.warning("Unexpected booking error for student_id=%d: %s", student_id, type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Could not complete your booking. Please try again.",
        )


@router.get("/appointments/me")
def get_my_appointments(
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Return all appointments belonging to the currently authenticated student."""
    rows = (
        db.query(Appointment)
        .filter(Appointment.student_id == current_user.id)
        .order_by(Appointment.start_time.asc())
        .all()
    )
    now_utc = datetime.utcnow()
    upcoming = []
    past = []
    serialized = []

    for r in rows:
        item = r.to_dict()
        serialized.append(item)
        if r.status == "BOOKED" and r.end_time > now_utc:
            upcoming.append(item)
        else:
            past.append(item)

    past.sort(key=lambda x: x["start_time"] or "", reverse=True)
    return {
        "appointments": serialized,
        "upcoming": upcoming,
        "past": past,
        "timezone": DEFAULT_TIMEZONE,
    }


@router.patch("/appointments/{appointment_id}/cancel")
def cancel_appointment(
    appointment_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Cancel a student's own BOOKED appointment and immediately free the slot."""
    appt = db.query(Appointment).filter(Appointment.id == appointment_id).first()
    if not appt:
        raise HTTPException(status_code=404, detail="Appointment not found.")
    if appt.student_id != current_user.id:
        raise HTTPException(status_code=403, detail="Access denied. You can only cancel your own appointments.")
    if appt.status != "BOOKED":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Appointment cannot be cancelled because its status is {appt.status}.",
        )

    appt.status = "CANCELLED"
    appt.updated_at = datetime.utcnow()
    db.commit()
    db.refresh(appt)
    logger.info("Appointment %d cancelled by student_id=%d", appt.id, current_user.id)
    return appt.to_dict()


@router.patch("/appointments/{appointment_id}/reschedule")
def reschedule_appointment(
    appointment_id: int,
    payload: RescheduleAppointmentRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """
    Atomically reschedule an existing BOOKED appointment:
    cancels the old appointment and books the new slot inside a single transaction.
    If the new slot clashes or fails validation, the old booking stays intact.
    """
    student_id = current_user.id
    campus_tz = _get_tz(DEFAULT_TIMEZONE)
    new_start_utc = _to_naive_utc(payload.start_time)

    now_utc = datetime.utcnow().replace(microsecond=0)
    if new_start_utc <= now_utc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Cannot reschedule an appointment to a past time.",
        )

    # Pre-check appointment existence & ownership
    existing_appt = db.query(Appointment).filter(Appointment.id == appointment_id).first()
    if not existing_appt:
        raise HTTPException(status_code=404, detail="Appointment not found.")
    if existing_appt.student_id != student_id:
        raise HTTPException(status_code=403, detail="Access denied. You can only reschedule your own appointments.")
    if existing_appt.status != "BOOKED":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Cannot reschedule appointment with status {existing_appt.status}.",
        )

    use_any = payload.any_available
    old_counselor_id = existing_appt.counselor_id
    target_counselor_id = payload.counselor_id if payload.counselor_id is not None else (None if use_any else old_counselor_id)

    if use_any or target_counselor_id is None:
        candidates = (
            db.query(Counselor)
            .filter(Counselor.is_active == True)  # noqa: E712
            .order_by(Counselor.id.asc())
            .all()
        )
        valid_candidates: List[Tuple[int, datetime, datetime]] = []
        for c in candidates:
            try:
                s_u, e_u = _validate_slot_against_availability(c, new_start_utc, campus_tz)
                valid_candidates.append((c.id, s_u, e_u))
            except HTTPException:
                continue
        if not valid_candidates:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="No counselors have availability at the selected time.",
            )
    else:
        counselor = (
            db.query(Counselor)
            .filter(Counselor.id == target_counselor_id, Counselor.is_active == True)  # noqa: E712
            .first()
        )
        if not counselor:
            raise HTTPException(status_code=404, detail="Counselor not found or inactive.")
        s_u, e_u = _validate_slot_against_availability(counselor, new_start_utc, campus_tz)
        valid_candidates = [(counselor.id, s_u, e_u)]

    candidate_ids = list({cid for cid, _, _ in valid_candidates} | {old_counselor_id})

    try:
        _begin_atomic_booking_tx(db, student_id, candidate_ids)

        # Re-fetch old appointment under transaction lock
        old_appt = db.query(Appointment).filter(Appointment.id == appointment_id).first()
        if not old_appt or old_appt.student_id != student_id:
            db.rollback()
            raise HTTPException(status_code=404, detail="Appointment not found.")
        if old_appt.status != "BOOKED":
            db.rollback()
            raise HTTPException(status_code=409, detail="Appointment is no longer active.")

        # Cancel old booking inside this transaction before checking/inserting new one
        now_ts = datetime.utcnow()
        old_appt.status = "CANCELLED"
        old_appt.updated_at = now_ts
        db.flush()

        chosen: Optional[Tuple[int, datetime, datetime]] = None
        last_conflict_msg = "This slot was just booked. Please choose another."

        for cid, s_u, e_u in valid_candidates:
            conflict_msg = _check_conflicts_in_tx(db, cid, student_id, s_u, e_u)
            if conflict_msg is None:
                chosen = (cid, s_u, e_u)
                break
            last_conflict_msg = conflict_msg

        if chosen is None:
            db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=last_conflict_msg,
            )

        chosen_counselor_id, final_start, final_end = chosen
        final_note = payload.note.strip() if payload.note is not None else old_appt.note

        new_appt = Appointment(
            student_id=student_id,
            counselor_id=chosen_counselor_id,
            start_time=final_start,
            end_time=final_end,
            status="BOOKED",
            note=final_note,
            stress_level_at_booking=old_appt.stress_level_at_booking,
            created_at=now_ts,
            updated_at=now_ts,
        )
        db.add(new_appt)
        db.commit()
        db.refresh(new_appt)
        logger.info(
            "Appointment %d rescheduled to %d for student_id=%d counselor_id=%d",
            old_appt.id, new_appt.id, student_id, chosen_counselor_id,
        )
        return {
            "cancelled_appointment_id": old_appt.id,
            "appointment": new_appt.to_dict(),
        }

    except HTTPException:
        raise
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This slot was just booked. Please choose another.",
        )
    except Exception as exc:
        db.rollback()
        logger.warning("Unexpected reschedule error for appointment_id=%d: %s", appointment_id, type(exc).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Could not reschedule your appointment. Please try again.",
        )
