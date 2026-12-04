"""
tests/test_booking.py — Layer 2 booking business-rule tests (spec §7.2).

Tests:
  - Overlap rejection (409) and back-to-back success
  - 15-minute CV-occupied rule (immediate -> 409, future > 15 min -> 201)
  - Maintenance slot rejection (409)
  - 3-RESERVED-booking user limit (409 on 4th, allowed again after cancel)
  - Auto-expiry (direct expire_stale_bookings + lazy expiry on read)
  - Time validation (past start_time, min/max duration, naive datetime rejected)
  - Cancel rules (RESERVED only, ownership 403, missing 404)
  - Auth requirement (401 without JWT)
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.auth import create_access_token, hash_password
from backend.database import Base, SessionLocal, engine
from backend.models import Booking, BookingStatus, Slot, User, UserRole, VehicleType
from backend.services.booking import expire_stale_bookings


@pytest.fixture()
def db_ctx():
    """Fresh SQLite schema per test with 2 slots (A1 free, A2 cv_occupied, A3 maint) and 2 users."""
    from backend.main import app

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)

    db = SessionLocal()
    now = datetime.now(timezone.utc)
    try:
        alice = User(
            name="Alice",
            email="alice@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        bob = User(
            name="Bob",
            email="bob@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        db.add_all([alice, bob])
        db.flush()

        s_free = Slot(label="A1", zone="A", is_maintenance=False, cv_occupied=False)
        s_cv = Slot(label="A2", zone="A", is_maintenance=False, cv_occupied=True)
        s_maint = Slot(label="A3", zone="A", is_maintenance=True, cv_occupied=False)
        s_extra = Slot(label="A4", zone="A", is_maintenance=False, cv_occupied=False)
        db.add_all([s_free, s_cv, s_maint, s_extra])
        db.commit()

        for obj in (alice, bob, s_free, s_cv, s_maint, s_extra):
            db.refresh(obj)

        yield {
            "app": app,
            "db": db,
            "alice": alice,
            "bob": bob,
            "alice_headers": {"Authorization": f"Bearer {create_access_token(alice)}"},
            "bob_headers": {"Authorization": f"Bearer {create_access_token(bob)}"},
            "slot_free": s_free,
            "slot_cv": s_cv,
            "slot_maint": s_maint,
            "slot_extra": s_extra,
        }
    finally:
        db.close()


@pytest.fixture(scope="module", autouse=True)
def cleanup_test_db():
    yield
    engine.dispose()
    root = Path(__file__).parent.parent
    for suffix in ("", "-wal", "-shm"):
        p = root / f"test_parking.db{suffix}"
        if p.exists():
            p.unlink()


def _book_payload(slot_id: int, start: datetime, end: datetime, vehicle: str = "KA01AB1234") -> dict:
    return {
        "slot_id": slot_id,
        "vehicle_number": vehicle,
        "vehicle_type": "CAR",
        "start_time": start.isoformat(),
        "end_time": end.isoformat(),
    }


# ---------------------------------------------------------------------------
# Auth enforcement
# ---------------------------------------------------------------------------

def test_bookings_require_auth(db_ctx):
    client = TestClient(db_ctx["app"])
    now = datetime.now(timezone.utc)
    r1 = client.post("/bookings", json=_book_payload(db_ctx["slot_free"].id, now + timedelta(minutes=20), now + timedelta(hours=1)))
    r2 = client.get("/bookings")
    r3 = client.delete("/bookings/1")
    assert r1.status_code == 401
    assert r2.status_code == 401
    assert r3.status_code == 401


# ---------------------------------------------------------------------------
# Overlap & back-to-back rules
# ---------------------------------------------------------------------------

def test_overlapping_booking_returns_409_and_touching_succeeds(db_ctx):
    client = TestClient(db_ctx["app"])
    now = datetime.now(timezone.utc)
    slot_id = db_ctx["slot_free"].id

    s1 = now + timedelta(hours=2)
    e1 = s1 + timedelta(hours=2)
    r_ok = client.post("/bookings", json=_book_payload(slot_id, s1, e1), headers=db_ctx["alice_headers"])
    assert r_ok.status_code == 201

    # Partial overlap -> 409
    r_overlap = client.post(
        "/bookings",
        json=_book_payload(slot_id, s1 + timedelta(minutes=30), e1 + timedelta(minutes=30), "KA02CD5678"),
        headers=db_ctx["bob_headers"],
    )
    assert r_overlap.status_code == 409

    # Back-to-back starting right at e1 -> 201
    r_adjacent = client.post(
        "/bookings",
        json=_book_payload(slot_id, e1, e1 + timedelta(hours=1), "KA02CD5678"),
        headers=db_ctx["bob_headers"],
    )
    assert r_adjacent.status_code == 201


def test_overlap_with_active_booking_returns_409(db_ctx):
    client = TestClient(db_ctx["app"])
    db = db_ctx["db"]
    now = datetime.now(timezone.utc)
    slot_id = db_ctx["slot_free"].id

    active = Booking(
        user_id=db_ctx["bob"].id,
        slot_id=slot_id,
        vehicle_number="KA09XY9999",
        vehicle_type=VehicleType.CAR,
        start_time=now - timedelta(minutes=15),
        end_time=now + timedelta(hours=2),
        status=BookingStatus.ACTIVE,
        entry_time=now - timedelta(minutes=10),
        created_at=now - timedelta(minutes=30),
    )
    db.add(active)
    db.commit()

    r = client.post(
        "/bookings",
        json=_book_payload(slot_id, now + timedelta(minutes=30), now + timedelta(hours=1, minutes=30)),
        headers=db_ctx["alice_headers"],
    )
    assert r.status_code == 409


# ---------------------------------------------------------------------------
# 15-minute CV-occupied rule & maintenance
# ---------------------------------------------------------------------------

def test_immediate_booking_on_cv_occupied_slot_returns_409(db_ctx):
    client = TestClient(db_ctx["app"])
    now = datetime.now(timezone.utc)
    slot_cv_id = db_ctx["slot_cv"].id

    # Within 15 min (5 min ahead) -> 409
    r = client.post(
        "/bookings",
        json=_book_payload(slot_cv_id, now + timedelta(minutes=5), now + timedelta(hours=1)),
        headers=db_ctx["alice_headers"],
    )
    assert r.status_code == 409
    assert "occupied" in r.json()["detail"].lower()


def test_future_booking_on_cv_occupied_slot_succeeds(db_ctx):
    client = TestClient(db_ctx["app"])
    now = datetime.now(timezone.utc)
    slot_cv_id = db_ctx["slot_cv"].id

    # > 15 min ahead (30 min from now) ignores cv_occupied=True -> 201
    r = client.post(
        "/bookings",
        json=_book_payload(slot_cv_id, now + timedelta(minutes=30), now + timedelta(hours=1, minutes=30)),
        headers=db_ctx["alice_headers"],
    )
    assert r.status_code == 201
    assert r.json()["status"] == "RESERVED"


def test_maintenance_slot_rejected_409(db_ctx):
    client = TestClient(db_ctx["app"])
    now = datetime.now(timezone.utc)
    r = client.post(
        "/bookings",
        json=_book_payload(db_ctx["slot_maint"].id, now + timedelta(hours=2), now + timedelta(hours=3)),
        headers=db_ctx["alice_headers"],
    )
    assert r.status_code == 409
    assert "maintenance" in r.json()["detail"].lower()


# ---------------------------------------------------------------------------
# 3-booking limit
# ---------------------------------------------------------------------------

def test_max_3_reserved_bookings_per_user(db_ctx):
    client = TestClient(db_ctx["app"])
    now = datetime.now(timezone.utc)
    slot_id = db_ctx["slot_free"].id

    created_ids = []
    for i in range(3):
        s = now + timedelta(hours=1 + i * 2)
        r = client.post(
            "/bookings",
            json=_book_payload(slot_id, s, s + timedelta(hours=1), f"KA01AA000{i}"),
            headers=db_ctx["alice_headers"],
        )
        assert r.status_code == 201
        created_ids.append(r.json()["id"])

    # 4th RESERVED booking -> 409
    s4 = now + timedelta(hours=10)
    r4 = client.post(
        "/bookings",
        json=_book_payload(db_ctx["slot_extra"].id, s4, s4 + timedelta(hours=1), "KA01AA0004"),
        headers=db_ctx["alice_headers"],
    )
    assert r4.status_code == 409
    assert "3" in r4.json()["detail"]

    # Cancel one -> 4th succeeds now
    r_del = client.delete(f"/bookings/{created_ids[0]}", headers=db_ctx["alice_headers"])
    assert r_del.status_code == 200
    assert r_del.json()["status"] == "CANCELLED"

    r4_retry = client.post(
        "/bookings",
        json=_book_payload(db_ctx["slot_extra"].id, s4, s4 + timedelta(hours=1), "KA01AA0004"),
        headers=db_ctx["alice_headers"],
    )
    assert r4_retry.status_code == 201


# ---------------------------------------------------------------------------
# Auto-expiry (direct + lazy on read)
# ---------------------------------------------------------------------------

def test_auto_expiry_unit_and_lazy_on_read(db_ctx):
    client = TestClient(db_ctx["app"])
    db = db_ctx["db"]
    now = datetime.now(timezone.utc)

    # Booking started 20 min ago (> 15 min grace) -> should expire
    stale = Booking(
        user_id=db_ctx["alice"].id,
        slot_id=db_ctx["slot_free"].id,
        vehicle_number="KA01EX0001",
        vehicle_type=VehicleType.CAR,
        start_time=now - timedelta(minutes=20),
        end_time=now + timedelta(minutes=40),
        status=BookingStatus.RESERVED,
        created_at=now - timedelta(hours=1),
    )
    # Booking started 5 min ago (within 15 min grace) -> stays RESERVED
    fresh = Booking(
        user_id=db_ctx["alice"].id,
        slot_id=db_ctx["slot_extra"].id,
        vehicle_number="KA01FR0002",
        vehicle_type=VehicleType.BIKE,
        start_time=now - timedelta(minutes=5),
        end_time=now + timedelta(minutes=55),
        status=BookingStatus.RESERVED,
        created_at=now - timedelta(hours=1),
    )
    db.add_all([stale, fresh])
    db.commit()

    # Lazy expiry via GET /bookings transitions stale -> EXPIRED while keeping fresh RESERVED
    r = client.get("/bookings", headers=db_ctx["alice_headers"])
    assert r.status_code == 200
    by_vehicle = {b["vehicle_number"]: b["status"] for b in r.json()}
    assert by_vehicle["KA01EX0001"] == "EXPIRED"
    assert by_vehicle["KA01FR0002"] == "RESERVED"

    # Advancing synthetic clock past fresh's grace window expires it via expire_stale_bookings
    expired_count = expire_stale_bookings(db, now=now + timedelta(minutes=11))
    assert expired_count == 1
    db.refresh(fresh)
    assert fresh.status == BookingStatus.EXPIRED


# ---------------------------------------------------------------------------
# Time validation & cancel rules
# ---------------------------------------------------------------------------

def test_booking_time_validation_and_naive_rejection(db_ctx):
    client = TestClient(db_ctx["app"])
    now = datetime.now(timezone.utc)
    slot_id = db_ctx["slot_free"].id

    # Past start_time (> 1 min ago) -> 400
    r_past = client.post(
        "/bookings",
        json=_book_payload(slot_id, now - timedelta(minutes=5), now + timedelta(minutes=55)),
        headers=db_ctx["alice_headers"],
    )
    assert r_past.status_code == 400

    # Too short (< 30 min) -> 400
    r_short = client.post(
        "/bookings",
        json=_book_payload(slot_id, now + timedelta(minutes=20), now + timedelta(minutes=45)),
        headers=db_ctx["alice_headers"],
    )
    assert r_short.status_code == 400

    # Too long (> 24 h) -> 400
    r_long = client.post(
        "/bookings",
        json=_book_payload(slot_id, now + timedelta(minutes=20), now + timedelta(hours=25)),
        headers=db_ctx["alice_headers"],
    )
    assert r_long.status_code == 400

    # Naive datetime -> 422
    r_naive = client.post(
        "/bookings",
        json={
            "slot_id": slot_id,
            "vehicle_number": "KA01NAIVE",
            "vehicle_type": "CAR",
            "start_time": (now + timedelta(hours=1)).replace(tzinfo=None).isoformat(),
            "end_time": (now + timedelta(hours=2)).replace(tzinfo=None).isoformat(),
        },
        headers=db_ctx["alice_headers"],
    )
    assert r_naive.status_code == 422


def test_cancel_rules_ownership_and_status(db_ctx):
    client = TestClient(db_ctx["app"])
    db = db_ctx["db"]
    now = datetime.now(timezone.utc)

    r_create = client.post(
        "/bookings",
        json=_book_payload(db_ctx["slot_free"].id, now + timedelta(hours=1), now + timedelta(hours=2)),
        headers=db_ctx["alice_headers"],
    )
    assert r_create.status_code == 201
    bid = r_create.json()["id"]

    # Bob cannot cancel Alice's booking -> 403
    r_forbidden = client.delete(f"/bookings/{bid}", headers=db_ctx["bob_headers"])
    assert r_forbidden.status_code == 403

    # Alice cancels -> 200
    r_cancel = client.delete(f"/bookings/{bid}", headers=db_ctx["alice_headers"])
    assert r_cancel.status_code == 200
    assert r_cancel.json()["status"] == "CANCELLED"

    # Cancelling already-cancelled -> 409
    r_again = client.delete(f"/bookings/{bid}", headers=db_ctx["alice_headers"])
    assert r_again.status_code == 409

    # Cancelling nonexistent -> 404
    assert client.delete("/bookings/999999", headers=db_ctx["alice_headers"]).status_code == 404

    # Cancelling ACTIVE booking -> 409
    active = Booking(
        user_id=db_ctx["alice"].id,
        slot_id=db_ctx["slot_extra"].id,
        vehicle_number="KA01ACT01",
        vehicle_type=VehicleType.CAR,
        start_time=now,
        end_time=now + timedelta(hours=1),
        status=BookingStatus.ACTIVE,
        entry_time=now,
        created_at=now,
    )
    db.add(active)
    db.commit()
    db.refresh(active)
    assert client.delete(f"/bookings/{active.id}", headers=db_ctx["alice_headers"]).status_code == 409
