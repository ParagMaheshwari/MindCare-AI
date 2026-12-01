"""
Comprehensive integration & concurrency test suite for Campus Counselor
Appointment Booking and No-Clash database enforcement.

Run with:
  python -m unittest discover -s backend/tests -v
"""

import json
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

# Configure isolated temporary SQLite database BEFORE importing backend modules
_TMP_DIR = tempfile.mkdtemp(prefix="mindcare_campus_appt_test_")
_TEST_DB_PATH = os.path.join(_TMP_DIR, "test_counseling.db").replace("\\", "/")
os.environ["SQLITE_DB_PATH"] = _TEST_DB_PATH
os.environ.pop("DATABASE_URL", None)
os.environ["RENDER"] = "1"  # Forces SQLite engine cleanly without probing local MySQL
os.environ["SECRET_KEY"] = "test_secret_key_mindcare_campus_appointments_only"

BACKEND_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

import uvicorn
from auth import create_access_token, hash_password
from database import SessionLocal, init_db
from migrate_counseling import seed_counselors
from models import Appointment, Counselor, User
import main as app_main

IST = ZoneInfo("Asia/Kolkata")


def _find_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _next_weekday_ist_slot(hour: int = 10, minute: int = 0, days_ahead: int = 1) -> str:
    """Return an ISO-8601 UTC string for an open weekday slot (Mon/Tue/Thu/Fri) in Asia/Kolkata."""
    now_ist = datetime.now(IST)
    target_date = now_ist.date() + timedelta(days=days_ahead)
    # Pick Mon(0), Tue(1), Thu(3), or Fri(4) so all seeded counselors including Ms. Priya Nair are open
    while target_date.weekday() not in (0, 1, 3, 4):
        target_date += timedelta(days=1)
    local_dt = datetime(target_date.year, target_date.month, target_date.day, hour, minute, tzinfo=IST)
    utc_dt = local_dt.astimezone(timezone.utc)
    return utc_dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _next_weekend_ist_slot(hour: int = 10, minute: int = 0) -> str:
    now_ist = datetime.now(IST)
    target_date = now_ist.date() + timedelta(days=1)
    while target_date.weekday() != 6:  # Sunday
        target_date += timedelta(days=1)
    local_dt = datetime(target_date.year, target_date.month, target_date.day, hour, minute, tzinfo=IST)
    utc_dt = local_dt.astimezone(timezone.utc)
    return utc_dt.strftime("%Y-%m-%dT%H:%M:%SZ")


class CounselingAppointmentTests(unittest.TestCase):
    server = None
    server_thread = None
    base_url = None
    users = []
    tokens = []
    counselor_ids = []

    @classmethod
    def setUpClass(cls):
        init_db()
        seed_counselors()

        # Create 10 test student accounts
        with SessionLocal() as db:
            cls.counselor_ids = [
                c.id for c in db.query(Counselor).filter(Counselor.is_active == True).order_by(Counselor.id.asc()).all()
            ]
            pw_hash = hash_password("TestPass123!")
            for i in range(10):
                email = f"student{i}@test.mindcare.local"
                user = db.query(User).filter(User.email == email).first()
                if not user:
                    user = User(
                        name=f"Test Student {i}",
                        email=email,
                        password_hash=pw_hash,
                        role="user",
                        status="active",
                    )
                    db.add(user)
                    db.flush()
                cls.users.append(user.id)
                cls.tokens.append(create_access_token({"sub": str(user.id), "email": email, "role": "user"}))
            db.commit()

        # Start real Uvicorn HTTP server on ephemeral port for true multi-threaded HTTP concurrency tests
        port = _find_free_port()
        cls.base_url = f"http://127.0.0.1:{port}"
        config = uvicorn.Config(app_main.app, host="127.0.0.1", port=port, log_level="warning")
        cls.server = uvicorn.Server(config)
        cls.server_thread = threading.Thread(target=cls.server.run, daemon=True)
        cls.server_thread.start()

        # Wait until /health responds
        deadline = time.time() + 10
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(f"{cls.base_url}/health", timeout=1) as resp:
                    if resp.status == 200:
                        break
            except Exception:
                time.sleep(0.1)

    @classmethod
    def tearDownClass(cls):
        if cls.server:
            cls.server.should_exit = True
        if cls.server_thread:
            cls.server_thread.join(timeout=3)
        try:
            from database import engine
            engine.dispose()
        except Exception:
            pass
        shutil.rmtree(_TMP_DIR, ignore_errors=True)

    def setUp(self):
        # Clean appointments table before each test for determinism
        with SessionLocal() as db:
            db.query(Appointment).delete()
            db.commit()

    def _request(self, method: str, path: str, token: str = None, body: dict = None):
        headers = {"Accept": "application/json"}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        if token:
            headers["Authorization"] = f"Bearer {token}"

        req = urllib.request.Request(f"{self.base_url}{path}", data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:
                raw = resp.read().decode("utf-8")
                return resp.status, json.loads(raw) if raw else {}
        except urllib.error.HTTPError as he:
            raw = he.read().decode("utf-8")
            try:
                parsed = json.loads(raw) if raw else {}
            except Exception:
                parsed = {"detail": raw}
            return he.code, parsed

    def test_01_auth_and_counselors_and_slots_privacy(self):
        # Unauthenticated request rejected
        status_code, _ = self._request("GET", "/counselors")
        self.assertEqual(status_code, 401)

        # Authenticated request lists seeded counselors
        status_code, data = self._request("GET", "/counselors", token=self.tokens[0])
        self.assertEqual(status_code, 200)
        self.assertGreaterEqual(len(data["counselors"]), 4)

        # Slot listing returns available true/false and exposes no student details
        slot_utc = _next_weekday_ist_slot(10, 0, days_ahead=1)
        slot_date_ist = datetime.fromisoformat(slot_utc.replace("Z", "+00:00")).astimezone(IST).strftime("%Y-%m-%d")
        cid = self.counselor_ids[0]

        sc_book, _ = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={"counselor_id": cid, "start_time": slot_utc, "note": "Private confidential note"},
        )
        self.assertEqual(sc_book, 201)

        # Student 2 queries slots: must see available=False and zero student info
        sc_slots, slots_data = self._request(
            "GET",
            f"/counselors/{cid}/slots?date={slot_date_ist}&tz=Asia/Kolkata",
            token=self.tokens[1],
        )
        self.assertEqual(sc_slots, 200)
        matching = [s for s in slots_data["slots"] if s["start_time"] == slot_utc]
        self.assertEqual(len(matching), 1)
        self.assertFalse(matching[0]["available"])
        self.assertNotIn("student_id", matching[0])
        self.assertNotIn("note", matching[0])

    def test_02_successful_booking(self):
        slot_utc = _next_weekday_ist_slot(10, 30, days_ahead=2)
        cid = self.counselor_ids[0]

        status_code, appt = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={
                "counselor_id": cid,
                "start_time": slot_utc,
                "note": "Feeling stressed about midterms",
                "stress_level_at_booking": "HIGH",
            },
        )
        self.assertEqual(status_code, 201)
        self.assertEqual(appt["status"], "BOOKED")
        self.assertEqual(appt["counselor_id"], cid)
        self.assertEqual(appt["start_time"], slot_utc)
        self.assertEqual(appt["stress_level_at_booking"], "HIGH")

        # Verify GET /appointments/me returns it under upcoming
        sc_me, me_data = self._request("GET", "/appointments/me", token=self.tokens[0])
        self.assertEqual(sc_me, 200)
        self.assertEqual(len(me_data["upcoming"]), 1)
        self.assertEqual(me_data["upcoming"][0]["id"], appt["id"])

        # Another student cannot view or cancel this appointment
        sc_other, _ = self._request("PATCH", f"/appointments/{appt['id']}/cancel", token=self.tokens[1])
        self.assertEqual(sc_other, 403)

    def test_03_overlapping_booking_same_counselor_rejected(self):
        slot_utc = _next_weekday_ist_slot(11, 0, days_ahead=2)
        cid = self.counselor_ids[0]

        sc1, _ = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={"counselor_id": cid, "start_time": slot_utc},
        )
        self.assertEqual(sc1, 201)

        # Second student tries to book the exact same counselor & slot -> 409 Conflict
        sc2, err_data = self._request(
            "POST",
            "/appointments",
            token=self.tokens[1],
            body={"counselor_id": cid, "start_time": slot_utc},
        )
        self.assertEqual(sc2, 409)
        self.assertIn("just booked", err_data.get("detail", "").lower())

    def test_04_student_double_booking_different_counselor_rejected(self):
        slot_utc = _next_weekday_ist_slot(11, 30, days_ahead=2)
        cid_a = self.counselor_ids[0]
        cid_b = self.counselor_ids[1]

        sc1, _ = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={"counselor_id": cid_a, "start_time": slot_utc},
        )
        self.assertEqual(sc1, 201)

        # Same student tries to book a DIFFERENT counselor at the same overlapping time -> 409 Conflict
        sc2, err_data = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={"counselor_id": cid_b, "start_time": slot_utc},
        )
        self.assertEqual(sc2, 409)
        self.assertIn("another appointment", err_data.get("detail", "").lower())

    def test_05_concurrency_10_simultaneous_requests_exactly_one_succeeds(self):
        slot_utc = _next_weekday_ist_slot(14, 30, days_ahead=3)
        cid = self.counselor_ids[0]
        barrier = threading.Barrier(10)

        def worker(idx: int):
            barrier.wait(timeout=5)
            return self._request(
                "POST",
                "/appointments",
                token=self.tokens[idx],
                body={"counselor_id": cid, "start_time": slot_utc, "note": f"Concurrent student {idx}"},
            )

        with ThreadPoolExecutor(max_workers=10) as pool:
            results = list(pool.map(worker, range(10)))

        successes = [r for r in results if r[0] == 201]
        conflicts = [r for r in results if r[0] == 409]
        others = [r for r in results if r[0] not in (201, 409)]

        self.assertEqual(len(others), 0, f"Unexpected non-201/409 responses: {others}")
        self.assertEqual(len(successes), 1, f"Expected exactly 1 success, got {len(successes)}: {results}")
        self.assertEqual(len(conflicts), 9, f"Expected 9 conflicts, got {len(conflicts)}")

        # Confirm only 1 BOOKED row exists in database
        with SessionLocal() as db:
            count = (
                db.query(Appointment)
                .filter(Appointment.counselor_id == cid, Appointment.status == "BOOKED")
                .count()
            )
            self.assertEqual(count, 1)

    def test_06_cancel_then_rebook_same_slot_succeeds(self):
        slot_utc = _next_weekday_ist_slot(15, 0, days_ahead=3)
        cid = self.counselor_ids[0]

        sc1, appt1 = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={"counselor_id": cid, "start_time": slot_utc},
        )
        self.assertEqual(sc1, 201)

        # Cancel it
        sc_cancel, cancelled = self._request(
            "PATCH",
            f"/appointments/{appt1['id']}/cancel",
            token=self.tokens[0],
        )
        self.assertEqual(sc_cancel, 200)
        self.assertEqual(cancelled["status"], "CANCELLED")

        # Rebook exact same slot (by another student and/or same student) -> succeeds!
        sc2, appt2 = self._request(
            "POST",
            "/appointments",
            token=self.tokens[1],
            body={"counselor_id": cid, "start_time": slot_utc},
        )
        self.assertEqual(sc2, 201)
        self.assertEqual(appt2["status"], "BOOKED")
        self.assertNotEqual(appt1["id"], appt2["id"])

    def test_07_past_date_and_out_of_hours_and_unaligned_rejected(self):
        cid = self.counselor_ids[0]

        # 1. Past timestamp
        past_utc = (datetime.now(timezone.utc) - timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
        sc_past, _ = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={"counselor_id": cid, "start_time": past_utc},
        )
        self.assertEqual(sc_past, 400)

        # 2. Lunch break (13:00 IST is outside 10:00-13:00 & 14:00-16:00 windows)
        lunch_utc = _next_weekday_ist_slot(13, 0, days_ahead=2)
        sc_lunch, _ = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={"counselor_id": cid, "start_time": lunch_utc},
        )
        self.assertEqual(sc_lunch, 400)

        # 3. Late evening out-of-hours (20:00 IST)
        evening_utc = _next_weekday_ist_slot(20, 0, days_ahead=2)
        sc_evening, _ = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={"counselor_id": cid, "start_time": evening_utc},
        )
        self.assertEqual(sc_evening, 400)

        # 4. Weekend (Sunday off-day)
        sunday_utc = _next_weekend_ist_slot(10, 0)
        sc_sunday, _ = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={"counselor_id": cid, "start_time": sunday_utc},
        )
        self.assertEqual(sc_sunday, 400)

        # 5. Unaligned time (10:15 IST when slot duration is 30 min)
        unaligned_utc = _next_weekday_ist_slot(10, 15, days_ahead=2)
        sc_unaligned, _ = self._request(
            "POST",
            "/appointments",
            token=self.tokens[0],
            body={"counselor_id": cid, "start_time": unaligned_utc},
        )
        self.assertEqual(sc_unaligned, 400)

    def test_08_atomic_reschedule_and_rollback_on_conflict(self):
        slot1 = _next_weekday_ist_slot(10, 0, days_ahead=4)
        slot2 = _next_weekday_ist_slot(14, 0, days_ahead=4)
        slot_taken = _next_weekday_ist_slot(15, 30, days_ahead=4)
        cid = self.counselor_ids[0]

        # Student 0 books slot1; Student 1 books slot_taken
        sc_a, appt_a = self._request("POST", "/appointments", token=self.tokens[0], body={"counselor_id": cid, "start_time": slot1})
        sc_b, _ = self._request("POST", "/appointments", token=self.tokens[1], body={"counselor_id": cid, "start_time": slot_taken})
        self.assertEqual(sc_a, 201)
        self.assertEqual(sc_b, 201)

        # Attempt reschedule into Student 1's taken slot -> 409 AND original appt_a MUST remain BOOKED!
        sc_fail, _ = self._request(
            "PATCH",
            f"/appointments/{appt_a['id']}/reschedule",
            token=self.tokens[0],
            body={"counselor_id": cid, "start_time": slot_taken},
        )
        self.assertEqual(sc_fail, 409)
        _, me_after_fail = self._request("GET", "/appointments/me", token=self.tokens[0])
        self.assertEqual(len(me_after_fail["upcoming"]), 1)
        self.assertEqual(me_after_fail["upcoming"][0]["id"], appt_a["id"])
        self.assertEqual(me_after_fail["upcoming"][0]["status"], "BOOKED")

        # Valid reschedule into slot2 -> 200, old cancelled, new booked
        sc_ok, res_ok = self._request(
            "PATCH",
            f"/appointments/{appt_a['id']}/reschedule",
            token=self.tokens[0],
            body={"counselor_id": cid, "start_time": slot2},
        )
        self.assertEqual(sc_ok, 200)
        self.assertEqual(res_ok["cancelled_appointment_id"], appt_a["id"])
        self.assertEqual(res_ok["appointment"]["status"], "BOOKED")
        self.assertEqual(res_ok["appointment"]["start_time"], slot2)


if __name__ == "__main__":
    unittest.main(verbosity=2)
