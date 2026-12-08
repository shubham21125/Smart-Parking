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

import backend.database as database_mod
from backend.models import (
    Booking,
    BookingStatus,
    GateDirection,
    GateLog,
    GateResult,
    ListingType,
    Payment,
    PaymentMethod,
    PaymentStatus,
)
from backend.schemas import PaymentPayRequest
from backend.services.fee_engine import (
    FeeBreakdown,
    calculate_booking_fee,
    compute_commission,
)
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
    *,
    commit: bool = True,
) -> GateLog:
    row = GateLog(
        timestamp=ts,
        direction=GateDirection.EXIT,
        booking_id=booking_id,
        result=result,
        reason=reason,
    )
    if commit:
        with database_mod.begin_immediate(db):
            db.add(row)
            db.flush()
        db.refresh(row)
    else:
        db.add(row)
        db.flush()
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
    Process POST /gate/exit race-safely under BEGIN IMMEDIATE.

    Returns ``(booking, breakdown, exit_time, completed_without_payment)``.
    If ``breakdown.total == 0``, completes the booking immediately (no payment step).
    """
    ref = now or datetime.now(timezone.utc)
    if ref.tzinfo is None or ref.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")
    ref = ref.astimezone(timezone.utc)

    payload, err_code, err_reason = decode_qr_token(qr_token)
    if payload is None:
        reason = err_reason or "Invalid QR token."
        _log_exit(db, None, GateResult.DENIED, reason, ref, commit=True)
        raise HTTPException(
            status_code=err_code or status.HTTP_401_UNAUTHORIZED,
            detail=reason,
        )

    bid = int(payload["bid"])
    token_vehicle = str(payload["vehicle"]).strip().upper()

    deny_code: int | None = None
    deny_reason: str | None = None
    booking: Booking | None = None
    breakdown: FeeBreakdown | None = None
    completed_without_payment = False

    with database_mod.begin_immediate(db):
        booking = (
            db.query(Booking)
            .options(selectinload(Booking.slot), selectinload(Booking.listing))
            .filter(Booking.id == bid)
            .first()
        )
        if booking is None:
            deny_code = status.HTTP_404_NOT_FOUND
            deny_reason = f"Booking #{bid} not found."
            _log_exit(db, None, GateResult.DENIED, deny_reason, ref, commit=False)
        elif token_vehicle != booking.vehicle_number.upper():
            deny_code = status.HTTP_403_FORBIDDEN
            deny_reason = "QR vehicle number does not match booking."
            _log_exit(db, booking.id, GateResult.DENIED, deny_reason, ref, commit=False)
        elif booking.status != BookingStatus.ACTIVE:
            deny_code = status.HTTP_409_CONFLICT
            deny_reason = f"Exit requires booking status ACTIVE (current status: {booking.status.value})."
            _log_exit(db, booking.id, GateResult.DENIED, deny_reason, ref, commit=False)
        else:
            entry_dt = booking.entry_time or booking.start_time
            breakdown = calculate_booking_fee(booking, entry=entry_dt, exit_dt=ref)
            if breakdown.total == 0:
                booking.status = BookingStatus.COMPLETED
                booking.exit_time = ref
                _log_exit(
                    db,
                    booking.id,
                    GateResult.GRANTED,
                    "Zero-fee exit granted (within grace period); payment skipped.",
                    ref,
                    commit=False,
                )
                completed_without_payment = True

    if deny_code is not None:
        raise HTTPException(status_code=deny_code, detail=deny_reason)

    assert booking is not None and breakdown is not None
    if completed_without_payment:
        db.refresh(booking)
    return booking, breakdown, ref, completed_without_payment


def _breakdown_from_stored_payment(booking: Booking, payment: Payment) -> FeeBreakdown:
    entry_dt = booking.entry_time or booking.start_time
    exit_dt = booking.exit_time or payment.paid_at or entry_dt
    computed = calculate_booking_fee(booking, entry=entry_dt, exit_dt=exit_dt)
    return FeeBreakdown(
        base_fee=int(round(float(payment.base_fee))),
        overstay_fee=int(round(float(payment.overstay_fee))),
        total=int(round(float(payment.amount))),
        duration_minutes=computed.duration_minutes,
        lines=computed.lines,
    )


def process_mock_payment(
    db: Session,
    payload: PaymentPayRequest,
    now: datetime | None = None,
) -> tuple[Booking, Payment, FeeBreakdown]:
    """
    Validate mock card/UPI details under BEGIN IMMEDIATE, record payment with
    commission split, mark booking COMPLETED, set exit_time, and log EXIT GRANTED.
    Repeats for an already COMPLETED booking return the stored payment (HTTP 200)
    if a matching qr_token proves ownership, otherwise raise HTTP 409.
    """
    ref = now or datetime.now(timezone.utc)
    if ref.tzinfo is None or ref.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")
    ref = ref.astimezone(timezone.utc)

    _validate_mock_payment_fields(payload)

    qr_claims: dict | None = None
    if payload.qr_token:
        qr_claims, err_code, err_reason = decode_qr_token(payload.qr_token)
        if qr_claims is None:
            raise HTTPException(
                status_code=err_code or status.HTTP_401_UNAUTHORIZED,
                detail=err_reason or "Invalid QR token.",
            )

    err_code: int | None = None
    err_detail: str | None = None
    booking: Booking | None = None
    payment: Payment | None = None
    breakdown: FeeBreakdown | None = None
    idempotent_hit = False

    with database_mod.begin_immediate(db):
        booking = (
            db.query(Booking)
            .options(
                selectinload(Booking.slot),
                selectinload(Booking.listing),
                selectinload(Booking.payments),
            )
            .filter(Booking.id == payload.booking_id)
            .first()
        )
        if booking is None:
            err_code = status.HTTP_404_NOT_FOUND
            err_detail = f"Booking #{payload.booking_id} not found."
        elif qr_claims is not None and (
            int(qr_claims["bid"]) != booking.id
            or str(qr_claims["vehicle"]).strip().upper() != booking.vehicle_number.upper()
        ):
            err_code = status.HTTP_403_FORBIDDEN
            err_detail = "QR token does not match the specified booking."
        elif booking.status == BookingStatus.COMPLETED:
            existing = (
                db.query(Payment)
                .filter(Payment.booking_id == booking.id)
                .order_by(Payment.id.desc())
                .first()
            )
            if qr_claims is not None and existing is not None:
                payment = existing
                breakdown = _breakdown_from_stored_payment(booking, existing)
                idempotent_hit = True
            else:
                err_code = status.HTTP_409_CONFLICT
                err_detail = (
                    f"Payment only allowed for ACTIVE bookings (current status: {booking.status.value})."
                )
        elif booking.status != BookingStatus.ACTIVE:
            err_code = status.HTTP_409_CONFLICT
            err_detail = (
                f"Payment only allowed for ACTIVE bookings (current status: {booking.status.value})."
            )
        else:
            entry_dt = booking.entry_time or booking.start_time
            breakdown = calculate_booking_fee(booking, entry=entry_dt, exit_dt=ref)
            if breakdown.total == 0:
                booking.status = BookingStatus.COMPLETED
                booking.exit_time = ref
                _log_exit(
                    db,
                    booking.id,
                    GateResult.GRANTED,
                    "Zero-fee exit granted (within grace period); payment skipped.",
                    ref,
                    commit=False,
                )
                err_code = status.HTTP_400_BAD_REQUEST
                err_detail = "Zero-fee exit requires no payment; booking completed."
            else:
                is_private = (
                    (booking.listing is not None and booking.listing.type == ListingType.PRIVATE)
                    or booking.rate_snapshot is not None
                )
                comm_pct = int(booking.commission_pct_snapshot or 0) if is_private else 0
                if is_private:
                    platform_fee, owner_earning = compute_commission(breakdown.total, comm_pct)
                else:
                    platform_fee, owner_earning = 0, breakdown.total

                payment = Payment(
                    booking_id=booking.id,
                    amount=Decimal(breakdown.total),
                    base_fee=Decimal(breakdown.base_fee),
                    overstay_fee=Decimal(breakdown.overstay_fee),
                    platform_fee=platform_fee,
                    owner_earning=owner_earning,
                    method=payload.method,
                    status=PaymentStatus.COMPLETED,
                    paid_at=ref,
                )
                booking.status = BookingStatus.COMPLETED
                booking.exit_time = ref
                db.add(payment)
                db.flush()
                _log_exit(
                    db,
                    booking.id,
                    GateResult.GRANTED,
                    f"Exit granted after {payload.method.value} payment of Rs {breakdown.total}.",
                    ref,
                    commit=False,
                )

    if err_code is not None:
        raise HTTPException(status_code=err_code, detail=err_detail)

    assert booking is not None and payment is not None and breakdown is not None
    if not idempotent_hit:
        db.refresh(payment)
        db.refresh(booking)
    return booking, payment, breakdown
