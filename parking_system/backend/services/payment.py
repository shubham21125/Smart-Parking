"""
Exit gate fee-check and mock payment service (spec §7.3, §7.5).

- process_exit_scan: validates QR, enforces status == ACTIVE, computes fee.
  Zero-fee exits (<= grace_minutes) complete immediately without payment.
- process_mock_payment: validates fake MOCK_CARD or MOCK_UPI credentials,
  stores Payment row, sets booking COMPLETED & exit_time, logs EXIT GRANTED.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone
from decimal import Decimal

from fastapi import HTTPException, status
from sqlalchemy.orm import Session, selectinload

from backend.models import (
    Booking,
    BookingStatus,
    GateDirection,
    GateLog,
    GateResult,
    Payment,
    PaymentMethod,
    PaymentStatus,
)
from backend.schemas import PaymentPayRequest
from backend.services.fee_engine import FeeBreakdown, calculate_fee
from backend.services.qr_service import decode_qr_token

_UPI_PATTERN = re.compile(r"^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9]{2,}$")
_EXPIRY_PATTERN = re.compile(r"^(0[1-9]|1[0-2])/\d{2}$")
_CVV_PATTERN = re.compile(r"^\d{3,4}$")


def _log_exit(
    db: Session,
    booking_id: int | None,
    result: GateResult,
    reason: str,
    ts: datetime,
) -> GateLog:
    row = GateLog(
        timestamp=ts,
        direction=GateDirection.EXIT,
        booking_id=booking_id,
        result=result,
        reason=reason,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return row


def _validate_mock_payment_fields(payload: PaymentPayRequest) -> None:
    """Validate fake card or UPI format per spec §7.5."""
    if payload.method == PaymentMethod.MOCK_CARD:
        raw_card = (payload.card_number or "").replace(" ", "").replace("-", "")
        if not re.fullmatch(r"\d{16}", raw_card):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid card number: provide 16 digits for MOCK_CARD.",
            )
        if not _EXPIRY_PATTERN.fullmatch((payload.card_expiry or "").strip()):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid card expiry: use MM/YY format.",
            )
        if not _CVV_PATTERN.fullmatch((payload.card_cvv or "").strip()):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid CVV: provide 3 or 4 digits.",
            )
    elif payload.method == PaymentMethod.MOCK_UPI:
        upi = (payload.upi_id or "").strip()
        if not _UPI_PATTERN.fullmatch(upi):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid UPI ID: expected format like name@upi.",
            )


def process_exit_scan(
    db: Session,
    qr_token: str,
    now: datetime | None = None,
) -> tuple[Booking, FeeBreakdown, datetime, bool]:
    """
    Process POST /gate/exit.

    Returns ``(booking, breakdown, exit_time, completed_without_payment)``.
    If ``breakdown.total == 0``, completes the booking immediately (no payment step).
    """
    ref = now or datetime.now(timezone.utc)
    if ref.tzinfo is None or ref.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")
    ref = ref.astimezone(timezone.utc)

    def _deny(http_code: int, reason: str, booking_id: int | None = None) -> None:
        _log_exit(db, booking_id, GateResult.DENIED, reason, ref)
        raise HTTPException(status_code=http_code, detail=reason)

    payload, err_code, err_reason = decode_qr_token(qr_token)
    if payload is None:
        _deny(err_code or status.HTTP_401_UNAUTHORIZED, err_reason or "Invalid QR token.")
        raise AssertionError("unreachable")  # pragma: no cover

    bid = int(payload["bid"])
    token_vehicle = str(payload["vehicle"]).strip().upper()

    booking = (
        db.query(Booking)
        .options(selectinload(Booking.slot))
        .filter(Booking.id == bid)
        .first()
    )
    if booking is None:
        _deny(status.HTTP_404_NOT_FOUND, f"Booking #{bid} not found.")
        raise AssertionError("unreachable")  # pragma: no cover

    if token_vehicle != booking.vehicle_number.upper():
        _deny(
            status.HTTP_403_FORBIDDEN,
            "QR vehicle number does not match booking.",
            booking_id=booking.id,
        )

    if booking.status != BookingStatus.ACTIVE:
        _deny(
            status.HTTP_409_CONFLICT,
            f"Exit requires booking status ACTIVE (current status: {booking.status.value}).",
            booking_id=booking.id,
        )

    entry_dt = booking.entry_time or booking.start_time
    breakdown = calculate_fee(
        entry=entry_dt,
        exit=ref,
        booked_end=booking.end_time,
        vehicle_type=booking.vehicle_type,
    )

    if breakdown.total == 0:
        booking.status = BookingStatus.COMPLETED
        booking.exit_time = ref
        db.add(
            GateLog(
                timestamp=ref,
                direction=GateDirection.EXIT,
                booking_id=booking.id,
                result=GateResult.GRANTED,
                reason="Zero-fee exit granted (within grace period); payment skipped.",
            )
        )
        db.commit()
        db.refresh(booking)
        return booking, breakdown, ref, True

    return booking, breakdown, ref, False


def process_mock_payment(
    db: Session,
    payload: PaymentPayRequest,
    now: datetime | None = None,
) -> tuple[Booking, Payment, FeeBreakdown]:
    """
    Validate mock card/UPI details, record payment, mark booking COMPLETED,
    set exit_time, and log EXIT GRANTED (spec §7.5).
    """
    ref = now or datetime.now(timezone.utc)
    if ref.tzinfo is None or ref.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")
    ref = ref.astimezone(timezone.utc)

    _validate_mock_payment_fields(payload)

    booking = (
        db.query(Booking)
        .options(selectinload(Booking.slot))
        .filter(Booking.id == payload.booking_id)
        .first()
    )
    if booking is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Booking #{payload.booking_id} not found.",
        )

    if payload.qr_token:
        qr_claims, err_code, err_reason = decode_qr_token(payload.qr_token)
        if qr_claims is None:
            raise HTTPException(
                status_code=err_code or status.HTTP_401_UNAUTHORIZED,
                detail=err_reason or "Invalid QR token.",
            )
        if int(qr_claims["bid"]) != booking.id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="QR token does not match the specified booking.",
            )

    if booking.status != BookingStatus.ACTIVE:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Payment only allowed for ACTIVE bookings (current status: {booking.status.value}).",
        )

    entry_dt = booking.entry_time or booking.start_time
    breakdown = calculate_fee(
        entry=entry_dt,
        exit=ref,
        booked_end=booking.end_time,
        vehicle_type=booking.vehicle_type,
    )

    if breakdown.total == 0:
        booking.status = BookingStatus.COMPLETED
        booking.exit_time = ref
        db.add(
            GateLog(
                timestamp=ref,
                direction=GateDirection.EXIT,
                booking_id=booking.id,
                result=GateResult.GRANTED,
                reason="Zero-fee exit granted (within grace period); payment skipped.",
            )
        )
        db.commit()
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Zero-fee exit requires no payment; booking completed.",
        )

    payment = Payment(
        booking_id=booking.id,
        amount=Decimal(breakdown.total),
        base_fee=Decimal(breakdown.base_fee),
        overstay_fee=Decimal(breakdown.overstay_fee),
        method=payload.method,
        status=PaymentStatus.COMPLETED,
        paid_at=ref,
    )
    booking.status = BookingStatus.COMPLETED
    booking.exit_time = ref
    db.add(payment)
    db.add(
        GateLog(
            timestamp=ref,
            direction=GateDirection.EXIT,
            booking_id=booking.id,
            result=GateResult.GRANTED,
            reason=f"Exit granted after {payload.method.value} payment of Rs {breakdown.total}.",
        )
    )
    db.commit()
    db.refresh(payment)
    db.refresh(booking)
    return booking, payment, breakdown
