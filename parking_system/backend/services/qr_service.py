"""
QR token generation, PNG rendering, and gate entry validation (spec §7.3).

QR payload (JWT signed with QR_SECRET — distinct from login JWT_SECRET):
    {bid, vehicle, iat, exp = booking.end_time + 6 h}

PNG images are persisted to data/qr_codes/{booking.id}.png using qrcode[pil].
Every entry attempt (GRANTED or DENIED) is recorded in gate_logs with a
distinct human-readable reason.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from pathlib import Path

import jwt
import qrcode
from fastapi import HTTPException, status
from sqlalchemy.orm import Session, selectinload

import backend.database as database_mod
from backend.config import settings
from backend.models import (
    Booking,
    BookingStatus,
    GateDirection,
    GateLog,
    GateResult,
)

_ALGORITHM = "HS256"
_QR_EXPIRY_BUFFER = timedelta(hours=6)
_EARLY_WINDOW = timedelta(minutes=10)
_GRACE_WINDOW = timedelta(minutes=15)

QR_DIR = Path(__file__).resolve().parent.parent.parent / "data" / "qr_codes"


def get_qr_path(booking_id: int) -> Path:
    """Return the canonical filesystem path for a booking's QR PNG."""
    return QR_DIR / f"{booking_id}.png"


def create_qr_token(booking: Booking, now: datetime | None = None) -> str:
    """Create a QR JWT signed with QR_SECRET containing {bid, vehicle, iat, exp}."""
    issued_at = now or booking.created_at or datetime.now(timezone.utc)
    if issued_at.tzinfo is None or issued_at.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")

    exp_dt = booking.end_time + _QR_EXPIRY_BUFFER
    payload = {
        "bid": booking.id,
        "vehicle": booking.vehicle_number,
        "iat": int(issued_at.astimezone(timezone.utc).timestamp()),
        "exp": int(exp_dt.astimezone(timezone.utc).timestamp()),
    }
    return jwt.encode(payload, settings.qr_secret, algorithm=_ALGORITHM)


def generate_qr_png(booking: Booking, token: str | None = None) -> Path:
    """Render and save a high-contrast QR code PNG for *booking* under data/qr_codes/."""
    QR_DIR.mkdir(parents=True, exist_ok=True)
    qr_token = token or create_qr_token(booking)

    qr = qrcode.QRCode(
        version=None,
        error_correction=qrcode.constants.ERROR_CORRECT_M,
        box_size=8,
        border=4,
    )
    qr.add_data(qr_token)
    qr.make(fit=True)
    img = qr.make_image(fill_color="black", back_color="white")

    path = get_qr_path(booking.id)
    img.save(path)
    return path


def decode_qr_token(token: str) -> tuple[dict | None, int | None, str | None]:
    """
    Validate and decode a QR JWT using QR_SECRET.

    Returns ``(payload, None, None)`` on success, or
    ``(None, http_status_code, human_readable_reason)`` on failure.
    """
    cleaned = token.strip()
    if not cleaned:
        return None, status.HTTP_401_UNAUTHORIZED, "Empty QR token provided."

    try:
        payload = jwt.decode(cleaned, settings.qr_secret, algorithms=[_ALGORITHM])
    except jwt.ExpiredSignatureError:
        return None, status.HTTP_401_UNAUTHORIZED, "QR token has expired."
    except jwt.PyJWTError:
        return None, status.HTTP_401_UNAUTHORIZED, "Invalid or tampered QR token signature."

    if "bid" not in payload or "vehicle" not in payload:
        return None, status.HTTP_401_UNAUTHORIZED, "Malformed QR payload claims."

    try:
        int(payload["bid"])
    except (TypeError, ValueError):
        return None, status.HTTP_401_UNAUTHORIZED, "Malformed booking id in QR payload."

    return payload, None, None


def _log_attempt(
    db: Session,
    direction: GateDirection,
    booking_id: int | None,
    result: GateResult,
    reason: str,
    timestamp: datetime,
    *,
    commit: bool = True,
) -> GateLog:
    """Persist a GateLog row so even denied HTTP 4xx attempts are audited."""
    entry = GateLog(
        timestamp=timestamp,
        direction=direction,
        booking_id=booking_id,
        result=result,
        reason=reason,
    )
    if commit:
        with database_mod.begin_immediate(db):
            db.add(entry)
            db.flush()
        db.refresh(entry)
    else:
        db.add(entry)
        db.flush()
    return entry


def process_gate_entry(
    db: Session,
    qr_token: str,
    now: datetime | None = None,
) -> tuple[Booking, GateLog]:
    """
    Validate an entry QR token per spec §7.3 under BEGIN IMMEDIATE, update
    booking -> ACTIVE on success, and log every GRANTED or DENIED attempt to gate_logs.
    """
    ref = now or datetime.now(timezone.utc)
    if ref.tzinfo is None or ref.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")
    ref = ref.astimezone(timezone.utc)

    # 1. Verify QR JWT signature, expiry, and claims (CPU-only before acquiring lock)
    payload, err_code, err_reason = decode_qr_token(qr_token)
    if payload is None:
        reason = err_reason or "Invalid QR token."
        _log_attempt(db, GateDirection.ENTRY, None, GateResult.DENIED, reason, ref, commit=True)
        raise HTTPException(
            status_code=err_code or status.HTTP_401_UNAUTHORIZED,
            detail=reason,
        )

    bid = int(payload["bid"])
    token_vehicle = str(payload["vehicle"]).strip().upper()

    deny_code: int | None = None
    deny_reason: str | None = None
    booking: Booking | None = None
    log_row: GateLog | None = None

    with database_mod.begin_immediate(db):
        booking = (
            db.query(Booking)
            .options(selectinload(Booking.slot))
            .filter(Booking.id == bid)
            .first()
        )
        if booking is None:
            deny_code = status.HTTP_404_NOT_FOUND
            deny_reason = f"Booking #{bid} not found."
            _log_attempt(db, GateDirection.ENTRY, None, GateResult.DENIED, deny_reason, ref, commit=False)
        elif token_vehicle != booking.vehicle_number.upper():
            deny_code = status.HTTP_403_FORBIDDEN
            deny_reason = "QR vehicle number does not match booking."
            _log_attempt(db, GateDirection.ENTRY, booking.id, GateResult.DENIED, deny_reason, ref, commit=False)
        elif booking.status == BookingStatus.ACTIVE:
            deny_code = status.HTTP_409_CONFLICT
            deny_reason = "Entry QR already used: vehicle is already inside (booking is ACTIVE)."
            _log_attempt(db, GateDirection.ENTRY, booking.id, GateResult.DENIED, deny_reason, ref, commit=False)
        elif booking.status == BookingStatus.CANCELLED:
            deny_code = status.HTTP_409_CONFLICT
            deny_reason = "Booking has been cancelled (status: CANCELLED)."
            _log_attempt(db, GateDirection.ENTRY, booking.id, GateResult.DENIED, deny_reason, ref, commit=False)
        elif booking.status == BookingStatus.COMPLETED:
            deny_code = status.HTTP_409_CONFLICT
            deny_reason = "Booking is already completed (status: COMPLETED)."
            _log_attempt(db, GateDirection.ENTRY, booking.id, GateResult.DENIED, deny_reason, ref, commit=False)
        elif booking.status == BookingStatus.EXPIRED:
            deny_code = status.HTTP_409_CONFLICT
            deny_reason = "Booking has expired (status: EXPIRED)."
            _log_attempt(db, GateDirection.ENTRY, booking.id, GateResult.DENIED, deny_reason, ref, commit=False)
        elif booking.status != BookingStatus.RESERVED:
            deny_code = status.HTTP_409_CONFLICT
            deny_reason = f"Entry denied for booking status {booking.status.value}."
            _log_attempt(db, GateDirection.ENTRY, booking.id, GateResult.DENIED, deny_reason, ref, commit=False)
        else:
            earliest = booking.start_time - _EARLY_WINDOW
            latest = booking.start_time + _GRACE_WINDOW
            if ref < earliest:
                deny_code = status.HTTP_403_FORBIDDEN
                deny_reason = (
                    f"Too early for entry: gate opens at "
                    f"{earliest.strftime('%Y-%m-%d %H:%M UTC')} (10 min before start_time)."
                )
                _log_attempt(db, GateDirection.ENTRY, booking.id, GateResult.DENIED, deny_reason, ref, commit=False)
            elif ref > latest:
                booking.status = BookingStatus.EXPIRED
                deny_code = status.HTTP_403_FORBIDDEN
                deny_reason = (
                    "Entry grace window (+15 min after start_time) has elapsed; "
                    "booking marked EXPIRED."
                )
                _log_attempt(db, GateDirection.ENTRY, booking.id, GateResult.DENIED, deny_reason, ref, commit=False)
            else:
                booking.status = BookingStatus.ACTIVE
                booking.entry_time = ref
                log_row = _log_attempt(
                    db,
                    GateDirection.ENTRY,
                    booking.id,
                    GateResult.GRANTED,
                    f"Entry granted for {booking.vehicle_number} at slot {booking.slot.label}.",
                    ref,
                    commit=False,
                )

    if deny_code is not None:
        raise HTTPException(status_code=deny_code, detail=deny_reason)

    assert booking is not None and log_row is not None
    db.refresh(booking)
    db.refresh(log_row)
    return booking, log_row
