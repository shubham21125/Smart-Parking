"""
tests/test_exit_payment.py — Layer 4 exit gate, mock payment & PDF receipt tests (spec §7.5, §11 L4).

Covers:
  - Paid exit flow: POST /gate/exit -> fee breakdown -> POST /payments/pay (MOCK_UPI & MOCK_CARD)
    -> COMPLETED, exit_time set, Payment stored, GateLog EXIT GRANTED, PDF receipt valid
  - Zero-fee exit flow (<= 15 min): POST /gate/exit completes immediately, skips payment,
    logs EXIT GRANTED, no Payment row created, PDF receipt downloadable
  - Validation errors (bad card/UPI format -> 400; non-ACTIVE exit/pay -> 409; invalid QR -> 401)
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.auth import hash_password
from backend.database import Base, SessionLocal, engine
from backend.models import (
    Booking,
    BookingStatus,
    GateDirection,
    GateLog,
    GateResult,
    Payment,
    PaymentMethod,
    Slot,
    User,
    UserRole,
    VehicleType,
)
from backend.services.qr_service import create_qr_token


@pytest.fixture()
def exit_ctx():
    """Fresh SQLite schema per test with a user and slots (no VisionWorker thread)."""
    from backend.main import app

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)

    db = SessionLocal()
    now = datetime.now(timezone.utc)
    try:
        user = User(
            name="Driver",
            email="driver@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        slot = Slot(label="A1", zone="A", is_maintenance=False, cv_occupied=False)
        db.add_all([user, slot])
        db.commit()
        db.refresh(user)
        db.refresh(slot)

        yield {"app": app, "db": db, "user": user, "slot": slot}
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


def _create_active_booking(
    db,
    user_id: int,
    slot_id: int,
    entry_ago: timedelta,
    booked_duration: timedelta = timedelta(hours=2),
    vehicle_type: VehicleType = VehicleType.CAR,
    status: BookingStatus = BookingStatus.ACTIVE,
) -> tuple[Booking, str]:
    now = datetime.now(timezone.utc)
    entry_dt = now - entry_ago
    booking = Booking(
        user_id=user_id,
        slot_id=slot_id,
        vehicle_number="KA01EX9001",
        vehicle_type=vehicle_type,
        start_time=entry_dt,
        end_time=entry_dt + booked_duration,
        status=status,
        entry_time=entry_dt if status == BookingStatus.ACTIVE else None,
        created_at=entry_dt - timedelta(minutes=15),
    )
    db.add(booking)
    db.commit()
    db.refresh(booking)
    return booking, create_qr_token(booking, now=entry_dt)


def test_paid_exit_upi_flow_and_pdf_receipt(exit_ctx):
    client = TestClient(exit_ctx["app"])
    db = exit_ctx["db"]

    # Parked 61 min -> CAR base fee Rs 35, no overstay (booked 2 h)
    booking, qr_tok = _create_active_booking(
        db, exit_ctx["user"].id, exit_ctx["slot"].id, timedelta(minutes=61)
    )

    # 1. Exit scan returns breakdown & requires payment (booking stays ACTIVE)
    r_exit = client.post("/gate/exit", json={"qr_token": qr_tok})
    assert r_exit.status_code == 200, r_exit.text
    exit_data = r_exit.json()
    assert exit_data["payment_required"] is True
    assert exit_data["completed"] is False
    assert exit_data["breakdown"]["base_fee"] == 35
    assert exit_data["breakdown"]["overstay_fee"] == 0
    assert exit_data["breakdown"]["total"] == 35

    db.refresh(booking)
    assert booking.status == BookingStatus.ACTIVE

    # 2. Bad UPI ID rejected with 400
    r_bad = client.post(
        "/payments/pay",
        json={
            "booking_id": booking.id,
            "method": "MOCK_UPI",
            "upi_id": "not-a-upi",
            "qr_token": qr_tok,
        },
    )
    assert r_bad.status_code == 400

    # 3. Valid MOCK_UPI completes exit, stores payment, logs EXIT GRANTED
    r_pay = client.post(
        "/payments/pay",
        json={
            "booking_id": booking.id,
            "method": "MOCK_UPI",
            "upi_id": "driver@upi",
            "qr_token": qr_tok,
        },
    )
    assert r_pay.status_code == 200, r_pay.text
    pay_data = r_pay.json()
    assert pay_data["booking_status"] == "COMPLETED"
    assert pay_data["amount"] == 35
    assert pay_data["method"] == "MOCK_UPI"
    assert pay_data["status"] == "COMPLETED"

    db.refresh(booking)
    assert booking.status == BookingStatus.COMPLETED
    assert booking.exit_time is not None

    payments = db.query(Payment).filter(Payment.booking_id == booking.id).all()
    assert len(payments) == 1
    assert int(payments[0].amount) == 35

    exit_logs = (
        db.query(GateLog)
        .filter(GateLog.booking_id == booking.id, GateLog.direction == GateDirection.EXIT)
        .all()
    )
    assert len(exit_logs) == 1
    assert exit_logs[0].result == GateResult.GRANTED

    # 4. PDF receipt endpoint returns valid PDF bytes
    r_pdf = client.get(pay_data["receipt_url"])
    assert r_pdf.status_code == 200
    assert r_pdf.headers["content-type"] == "application/pdf"
    assert r_pdf.content.startswith(b"%PDF-")

    # 5. Re-scanning exit QR or re-paying after COMPLETED returns 409
    assert client.post("/gate/exit", json={"qr_token": qr_tok}).status_code == 409
    assert (
        client.post(
            "/payments/pay",
            json={"booking_id": booking.id, "method": "MOCK_UPI", "upi_id": "driver@upi"},
        ).status_code
        == 409
    )


def test_paid_exit_mock_card_validation_and_success(exit_ctx):
    client = TestClient(exit_ctx["app"])
    db = exit_ctx["db"]

    booking, qr_tok = _create_active_booking(
        db, exit_ctx["user"].id, exit_ctx["slot"].id, timedelta(minutes=25)
    )
    assert client.post("/gate/exit", json={"qr_token": qr_tok}).json()["breakdown"]["total"] == 20

    # Invalid card number -> 400
    assert (
        client.post(
            "/payments/pay",
            json={
                "booking_id": booking.id,
                "method": "MOCK_CARD",
                "card_number": "1234",
                "card_expiry": "12/28",
                "card_cvv": "123",
            },
        ).status_code
        == 400
    )

    # Valid mock card -> 200
    r_ok = client.post(
        "/payments/pay",
        json={
            "booking_id": booking.id,
            "method": "MOCK_CARD",
            "card_number": "4111 1111 1111 1111",
            "card_expiry": "12/28",
            "card_cvv": "123",
            "qr_token": qr_tok,
        },
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["method"] == PaymentMethod.MOCK_CARD.value
    assert r_ok.json()["booking_status"] == "COMPLETED"


def test_zero_fee_exit_skips_payment_and_provides_pdf(exit_ctx):
    client = TestClient(exit_ctx["app"])
    db = exit_ctx["db"]

    # Parked 10 min -> within 15 min grace -> Rs 0
    booking, qr_tok = _create_active_booking(
        db, exit_ctx["user"].id, exit_ctx["slot"].id, timedelta(minutes=10)
    )

    r_exit = client.post("/gate/exit", json={"qr_token": qr_tok})
    assert r_exit.status_code == 200, r_exit.text
    data = r_exit.json()
    assert data["breakdown"]["total"] == 0
    assert data["payment_required"] is False
    assert data["completed"] is True
    assert data["status"] == "COMPLETED"
    assert data["receipt_url"] == f"/bookings/{booking.id}/receipt.pdf"

    db.refresh(booking)
    assert booking.status == BookingStatus.COMPLETED
    assert booking.exit_time is not None

    # No Payment row created when payment is skipped
    assert db.query(Payment).filter(Payment.booking_id == booking.id).count() == 0

    # EXIT GRANTED logged
    logs = (
        db.query(GateLog)
        .filter(GateLog.booking_id == booking.id, GateLog.direction == GateDirection.EXIT)
        .all()
    )
    assert len(logs) == 1
    assert logs[0].result == GateResult.GRANTED

    # Zero-fee PDF receipt downloadable
    r_pdf = client.get(data["receipt_url"])
    assert r_pdf.status_code == 200
    assert r_pdf.headers["content-type"] == "application/pdf"
    assert r_pdf.content.startswith(b"%PDF-")


def test_exit_denied_when_not_active_or_invalid_qr(exit_ctx):
    client = TestClient(exit_ctx["app"])
    db = exit_ctx["db"]

    reserved, qr_tok = _create_active_booking(
        db,
        exit_ctx["user"].id,
        exit_ctx["slot"].id,
        timedelta(minutes=5),
        status=BookingStatus.RESERVED,
    )

    r_res = client.post("/gate/exit", json={"qr_token": qr_tok})
    assert r_res.status_code == 409

    r_bad = client.post("/gate/exit", json={"qr_token": "tampered.jwt.token"})
    assert r_bad.status_code == 401

    logs = db.query(GateLog).filter(GateLog.direction == GateDirection.EXIT).all()
    assert len(logs) == 2
    assert all(l.result == GateResult.DENIED for l in logs)
