"""
tests/test_qr.py — Layer 3 acceptance tests (spec §7.3, §11 L3).

Tests:
  - QR JWT payload claims {bid, vehicle, iat, exp = end_time + 6 h} signed with QR_SECRET (not JWT_SECRET)
  - Saved QR PNG in data/qr_codes/ & GET /bookings/{id}/qr.png decoded via cv2.QRCodeDetector
  - Valid QR grants entry -> ACTIVE, entry_time set, GateLog GRANTED
  - Distinct denial reasons (all logged DENIED in gate_logs & returned in GET /gate/logs):
      * Reusing an already-used entry QR (ACTIVE)
      * Tampered token signature
      * Expired token
      * Too-early scan (< start_time - 10 min)
      * Wrong-status booking (CANCELLED, COMPLETED, EXPIRED)
      * Late scan (> start_time + 15 min grace)
      * Missing booking / vehicle mismatch
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import cv2
import jwt
import numpy as np
import pytest
from fastapi.testclient import TestClient

from backend.auth import create_access_token, hash_password
from backend.config import settings
from backend.database import Base, SessionLocal, engine
from backend.models import (
    Booking,
    BookingStatus,
    GateDirection,
    GateLog,
    GateResult,
    Slot,
    User,
    UserRole,
    VehicleType,
)
from backend.services.qr_service import create_qr_token, get_qr_path


@pytest.fixture()
def qr_ctx():
    """Fresh SQLite schema per test with users and vacant slots (no VisionWorker thread)."""
    from backend.main import app

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)

    db = SessionLocal()
    now = datetime.now(timezone.utc)
    created_qr_files: list[Path] = []
    try:
        alice = User(
            name="Alice",
            email="alice_qr@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        bob = User(
            name="Bob",
            email="bob_qr@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        db.add_all([alice, bob])
        db.flush()

        slots = [
            Slot(label=f"A{i}", zone="A", is_maintenance=False, cv_occupied=False)
            for i in range(1, 5)
        ]
        db.add_all(slots)
        db.commit()
        for obj in (alice, bob, *slots):
            db.refresh(obj)

        yield {
            "app": app,
            "db": db,
            "alice": alice,
            "bob": bob,
            "alice_headers": {"Authorization": f"Bearer {create_access_token(alice)}"},
            "bob_headers": {"Authorization": f"Bearer {create_access_token(bob)}"},
            "slots": slots,
            "created_qr_files": created_qr_files,
        }
    finally:
        db.close()
        for p in created_qr_files:
            if p.exists():
                p.unlink()


@pytest.fixture(scope="module", autouse=True)
def cleanup_test_db():
    yield
    engine.dispose()
    root = Path(__file__).parent.parent
    for suffix in ("", "-wal", "-shm"):
        p = root / f"test_parking.db{suffix}"
        if p.exists():
            p.unlink()


def _make_booking_via_api(
    client: TestClient,
    headers: dict,
    slot_id: int,
    start: datetime,
    end: datetime,
    vehicle: str = "KA01QR1001",
    track_files: list[Path] | None = None,
) -> dict:
    r = client.post(
        "/bookings",
        headers=headers,
        json={
            "slot_id": slot_id,
            "vehicle_number": vehicle,
            "vehicle_type": "CAR",
            "start_time": start.isoformat(),
            "end_time": end.isoformat(),
        },
    )
    assert r.status_code == 201, r.text
    data = r.json()
    if track_files is not None:
        track_files.append(get_qr_path(data["id"]))
    return data


# ---------------------------------------------------------------------------
# 1. Signed QR claims, separate secret, saved PNG, and OpenCV decoding
# ---------------------------------------------------------------------------

def test_qr_payload_claims_and_png_decodable_with_cv2(qr_ctx):
    client = TestClient(qr_ctx["app"])
    now = datetime.now(timezone.utc)
    start = now + timedelta(minutes=5)
    end = start + timedelta(hours=2)

    booking = _make_booking_via_api(
        client,
        qr_ctx["alice_headers"],
        qr_ctx["slots"][0].id,
        start,
        end,
        vehicle="MH12QR7777",
        track_files=qr_ctx["created_qr_files"],
    )

    token = booking["qr_token"]
    assert token

    # Verify claims with QR_SECRET
    claims = jwt.decode(token, settings.qr_secret, algorithms=["HS256"])
    assert claims["bid"] == booking["id"]
    assert claims["vehicle"] == "MH12QR7777"
    assert "iat" in claims
    assert claims["exp"] == int((end + timedelta(hours=6)).timestamp())

    # Must NOT verify with login JWT_SECRET
    with pytest.raises(jwt.PyJWTError):
        jwt.decode(token, settings.jwt_secret, algorithms=["HS256"])

    # PNG file persisted in data/qr_codes/{id}.png
    png_path = get_qr_path(booking["id"])
    assert png_path.exists()

    # Endpoint enforces auth + ownership and serves valid PNG
    assert client.get(f"/bookings/{booking['id']}/qr.png").status_code == 401
    assert client.get(f"/bookings/{booking['id']}/qr.png", headers=qr_ctx["bob_headers"]).status_code == 403

    r_png = client.get(f"/bookings/{booking['id']}/qr.png", headers=qr_ctx["alice_headers"])
    assert r_png.status_code == 200
    assert r_png.headers["content-type"] == "image/png"

    # Decode PNG using OpenCV QR detectors (QRCodeDetector + QRCodeDetectorAruco fallback)
    img_arr = np.frombuffer(r_png.content, dtype=np.uint8)
    bgr = cv2.imdecode(img_arr, cv2.IMREAD_COLOR)
    assert bgr is not None
    decoded_text = ""
    for det in (cv2.QRCodeDetector(), cv2.QRCodeDetectorAruco()):
        decoded_text, _, _ = det.detectAndDecode(bgr)
        if decoded_text:
            break
    assert decoded_text == token


# ---------------------------------------------------------------------------
# 2. Valid entry -> ACTIVE, entry_time set, GateLog GRANTED
# ---------------------------------------------------------------------------

def test_valid_qr_grants_entry_and_sets_active(qr_ctx):
    client = TestClient(qr_ctx["app"])
    db = qr_ctx["db"]
    now = datetime.now(timezone.utc)

    # Starts in 5 min (within [start_time - 10 min, start_time + 15 min])
    booking = _make_booking_via_api(
        client,
        qr_ctx["alice_headers"],
        qr_ctx["slots"][0].id,
        now + timedelta(minutes=5),
        now + timedelta(hours=1, minutes=5),
        track_files=qr_ctx["created_qr_files"],
    )

    r_entry = client.post("/gate/entry", json={"qr_token": booking["qr_token"]})
    assert r_entry.status_code == 200, r_entry.text
    body = r_entry.json()
    assert body["result"] == "GRANTED"
    assert body["status"] == "ACTIVE"
    assert body["booking_id"] == booking["id"]
    assert body["slot_label"] == "A1"
    assert body["entry_time"]

    # DB state updated
    db_booking = db.query(Booking).filter(Booking.id == booking["id"]).first()
    assert db_booking is not None
    assert db_booking.status == BookingStatus.ACTIVE
    assert db_booking.entry_time is not None
    assert db_booking.entry_time.tzinfo is not None

    # Logged in gate_logs and visible on GET /gate/logs
    logs = client.get("/gate/logs").json()
    assert len(logs) == 1
    assert logs[0]["direction"] == "ENTRY"
    assert logs[0]["result"] == "GRANTED"
    assert logs[0]["booking_id"] == booking["id"]


# ---------------------------------------------------------------------------
# 3. Every denial reason is distinct & recorded in gate_logs
# ---------------------------------------------------------------------------

def test_all_denial_reasons_are_distinct_and_logged(qr_ctx):
    client = TestClient(qr_ctx["app"])
    db = qr_ctx["db"]
    now = datetime.now(timezone.utc)

    # Booking 1: valid now -> will grant once, then reuse must be denied
    b1 = _make_booking_via_api(
        client,
        qr_ctx["alice_headers"],
        qr_ctx["slots"][0].id,
        now + timedelta(minutes=3),
        now + timedelta(hours=1, minutes=3),
        vehicle="KA01REUSE1",
        track_files=qr_ctx["created_qr_files"],
    )
    assert client.post("/gate/entry", json={"qr_token": b1["qr_token"]}).status_code == 200

    denial_reasons: dict[str, str] = {}

    # (a) Reusing an already-used entry QR (booking is now ACTIVE)
    r_reuse = client.post("/gate/entry", json={"qr_token": b1["qr_token"]})
    assert r_reuse.status_code == 409
    denial_reasons["reuse"] = r_reuse.json()["detail"]
    assert "already used" in denial_reasons["reuse"].lower()

    # (b) Tampered token signature
    parts = b1["qr_token"].split(".")
    bad_sig = ("A" if parts[2][0] != "A" else "B") + parts[2][1:]
    tampered_token = f"{parts[0]}.{parts[1]}.{bad_sig}"
    r_tampered = client.post("/gate/entry", json={"qr_token": tampered_token})
    assert r_tampered.status_code == 401
    denial_reasons["tampered"] = r_tampered.json()["detail"]

    # (c) Expired QR token
    expired_token = jwt.encode(
        {
            "bid": b1["id"],
            "vehicle": b1["vehicle_number"],
            "iat": int((now - timedelta(hours=10)).timestamp()),
            "exp": int((now - timedelta(minutes=5)).timestamp()),
        },
        settings.qr_secret,
        algorithm="HS256",
    )
    r_expired_tok = client.post("/gate/entry", json={"qr_token": expired_token})
    assert r_expired_tok.status_code == 401
    denial_reasons["expired_token"] = r_expired_tok.json()["detail"]
    assert "expired" in denial_reasons["expired_token"].lower()

    # (d) Too-early scan (booking starts in 30 min; > 10 min early)
    b_early = _make_booking_via_api(
        client,
        qr_ctx["alice_headers"],
        qr_ctx["slots"][1].id,
        now + timedelta(minutes=30),
        now + timedelta(hours=2),
        vehicle="KA01EARLY2",
        track_files=qr_ctx["created_qr_files"],
    )
    r_early = client.post("/gate/entry", json={"qr_token": b_early["qr_token"]})
    assert r_early.status_code == 403
    denial_reasons["too_early"] = r_early.json()["detail"]
    assert "early" in denial_reasons["too_early"].lower()

    # (e) Wrong-status booking: CANCELLED
    b_cancel = _make_booking_via_api(
        client,
        qr_ctx["alice_headers"],
        qr_ctx["slots"][2].id,
        now + timedelta(minutes=5),
        now + timedelta(hours=1),
        vehicle="KA01CANC3",
        track_files=qr_ctx["created_qr_files"],
    )
    cancel_token = b_cancel["qr_token"]
    assert client.delete(f"/bookings/{b_cancel['id']}", headers=qr_ctx["alice_headers"]).status_code == 200
    r_cancelled = client.post("/gate/entry", json={"qr_token": cancel_token})
    assert r_cancelled.status_code == 409
    denial_reasons["cancelled"] = r_cancelled.json()["detail"]
    assert "cancelled" in denial_reasons["cancelled"].lower()

    # (f) Wrong-status booking: COMPLETED
    completed = Booking(
        user_id=qr_ctx["bob"].id,
        slot_id=qr_ctx["slots"][3].id,
        vehicle_number="KA01COMP4",
        vehicle_type=VehicleType.CAR,
        start_time=now - timedelta(hours=2),
        end_time=now - timedelta(hours=1),
        status=BookingStatus.COMPLETED,
        entry_time=now - timedelta(hours=2),
        exit_time=now - timedelta(hours=1),
        created_at=now - timedelta(hours=3),
    )
    db.add(completed)
    db.commit()
    db.refresh(completed)
    r_completed = client.post("/gate/entry", json={"qr_token": create_qr_token(completed, now=now)})
    assert r_completed.status_code == 409
    denial_reasons["completed"] = r_completed.json()["detail"]
    assert "completed" in denial_reasons["completed"].lower()

    # (g) Wrong-status booking: EXPIRED
    expired_row = Booking(
        user_id=qr_ctx["bob"].id,
        slot_id=qr_ctx["slots"][3].id,
        vehicle_number="KA01EXP05",
        vehicle_type=VehicleType.BIKE,
        start_time=now - timedelta(minutes=30),
        end_time=now + timedelta(minutes=30),
        status=BookingStatus.EXPIRED,
        created_at=now - timedelta(hours=1),
    )
    db.add(expired_row)
    db.commit()
    db.refresh(expired_row)
    r_exp_status = client.post("/gate/entry", json={"qr_token": create_qr_token(expired_row, now=now)})
    assert r_exp_status.status_code == 409
    denial_reasons["expired_status"] = r_exp_status.json()["detail"]
    assert "expired" in denial_reasons["expired_status"].lower()

    # (h) Late arrival past +15 min grace window (still RESERVED in DB)
    late_row = Booking(
        user_id=qr_ctx["bob"].id,
        slot_id=qr_ctx["slots"][3].id,
        vehicle_number="KA01LATE6",
        vehicle_type=VehicleType.CAR,
        start_time=now - timedelta(minutes=20),
        end_time=now + timedelta(minutes=40),
        status=BookingStatus.RESERVED,
        created_at=now - timedelta(hours=1),
    )
    db.add(late_row)
    db.commit()
    db.refresh(late_row)
    r_late = client.post("/gate/entry", json={"qr_token": create_qr_token(late_row, now=now)})
    assert r_late.status_code == 403
    denial_reasons["late_grace"] = r_late.json()["detail"]
    assert "grace" in denial_reasons["late_grace"].lower()

    # Every denial reason must be distinct
    assert len(set(denial_reasons.values())) == len(denial_reasons), denial_reasons

    # Every single attempt (1 GRANTED + 8 DENIED = 9) must appear in gate_logs
    db_logs = db.query(GateLog).order_by(GateLog.id.asc()).all()
    assert len(db_logs) == 1 + len(denial_reasons)
    assert sum(1 for l in db_logs if l.result == GateResult.GRANTED) == 1
    assert sum(1 for l in db_logs if l.result == GateResult.DENIED) == len(denial_reasons)
    assert all(l.direction == GateDirection.ENTRY for l in db_logs)

    api_logs = client.get("/gate/logs").json()
    assert len(api_logs) == len(db_logs)


def test_missing_booking_vehicle_mismatch_and_login_jwt_denied(qr_ctx):
    client = TestClient(qr_ctx["app"])
    db = qr_ctx["db"]
    now = datetime.now(timezone.utc)

    b = _make_booking_via_api(
        client,
        qr_ctx["alice_headers"],
        qr_ctx["slots"][0].id,
        now + timedelta(minutes=5),
        now + timedelta(hours=1),
        vehicle="KA01TRUE1",
        track_files=qr_ctx["created_qr_files"],
    )

    # 1. Login JWT presented at gate must be rejected
    login_jwt = create_access_token(qr_ctx["alice"], now=now)
    r_login = client.post("/gate/entry", json={"qr_token": login_jwt})
    assert r_login.status_code == 401

    # 2. Missing booking id
    missing_tok = jwt.encode(
        {
            "bid": 999999,
            "vehicle": "KA01NONE",
            "iat": int(now.timestamp()),
            "exp": int((now + timedelta(hours=2)).timestamp()),
        },
        settings.qr_secret,
        algorithm="HS256",
    )
    r_missing = client.post("/gate/entry", json={"qr_token": missing_tok})
    assert r_missing.status_code == 404

    # 3. Vehicle mismatch
    wrong_veh_tok = jwt.encode(
        {
            "bid": b["id"],
            "vehicle": "KA01FAKE9",
            "iat": int(now.timestamp()),
            "exp": int((now + timedelta(hours=2)).timestamp()),
        },
        settings.qr_secret,
        algorithm="HS256",
    )
    r_mismatch = client.post("/gate/entry", json={"qr_token": wrong_veh_tok})
    assert r_mismatch.status_code == 403

    # Verify all 3 denials logged in gate_logs
    logs = db.query(GateLog).all()
    assert len(logs) == 3
    assert all(l.result == GateResult.DENIED for l in logs)

