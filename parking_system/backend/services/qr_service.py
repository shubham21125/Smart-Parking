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
) -> GateLog:
    """Persist a GateLog row immediately so even denied HTTP 4xx attempts are audited."""
    entry = GateLog(
        timestamp=timestamp,
        direction=direction,
        booking_id=booking_id,
        result=result,
        reason=reason,
    )
    db.add(entry)
    db.commit()
    db.refresh(entry)
    return entry


def process_gate_entry(
    db: Session,
    qr_token: str,
    now: datetime | None = None,
) -> tuple[Booking, GateLog]:
    """
    Validate an entry QR token per spec §7.3, update booking -> ACTIVE on success,
    and log every GRANTED or DENIED attempt to gate_logs.
    """
    ref = now or datetime.now(timezone.utc)
    if ref.tzinfo is None or ref.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")
    ref = ref.astimezone(timezone.utc)

    def _deny(http_code: int, reason: str, booking_id: int | None = None) -> None:
        _log_attempt(db, GateDirection.ENTRY, booking_id, GateResult.DENIED, reason, ref)
        raise HTTPException(status_code=http_code, detail=reason)

    # 1. Verify QR JWT signature, expiry, and claims
    payload, err_code, err_reason = decode_qr_token(qr_token)
    if payload is None:
        _deny(err_code or status.HTTP_401_UNAUTHORIZED, err_reason or "Invalid QR token.")
        raise AssertionError("unreachable")  # pragma: no cover

    bid = int(payload["bid"])
    token_vehicle = str(payload["vehicle"]).strip().upper()

    # 2. Load booking
    booking = (
        db.query(Booking)
        .options(selectinload(Booking.slot))
        .filter(Booking.id == bid)
        .first()
    )
    if booking is None:
        _deny(status.HTTP_404_NOT_FOUND, f"Booking #{bid} not found.")
        raise AssertionError("unreachable")  # pragma: no cover

    # 3. Verify vehicle matches booking
    if token_vehicle != booking.vehicle_number.upper():
        _deny(
            status.HTTP_403_FORBIDDEN,
            "QR vehicle number does not match booking.",
            booking_id=booking.id,
        )

    # 4. Check booking status (distinguish reuse vs cancelled/completed/expired)
    if booking.status == BookingStatus.ACTIVE:
        _deny(
            status.HTTP_409_CONFLICT,
            "Entry QR already used: vehicle is already inside (booking is ACTIVE).",
            booking_id=booking.id,
        )

    if booking.status == BookingStatus.CANCELLED:
        _deny(
            status.HTTP_409_CONFLICT,
            "Booking has been cancelled (status: CANCELLED).",
            booking_id=booking.id,
        )

    if booking.status == BookingStatus.COMPLETED:
        _deny(
            status.HTTP_409_CONFLICT,
            "Booking is already completed (status: COMPLETED).",
            booking_id=booking.id,
        )

    if booking.status == BookingStatus.EXPIRED:
        _deny(
            status.HTTP_409_CONFLICT,
            "Booking has expired (status: EXPIRED).",
            booking_id=booking.id,
        )

    if booking.status != BookingStatus.RESERVED:
        _deny(
            status.HTTP_409_CONFLICT,
            f"Entry denied for booking status {booking.status.value}.",
            booking_id=booking.id,
        )

    # 5. Enforce entry window [start_time - 10 min, start_time + 15 min]
    earliest = booking.start_time - _EARLY_WINDOW
    latest = booking.start_time + _GRACE_WINDOW

    if ref < earliest:
        _deny(
            status.HTTP_403_FORBIDDEN,
            (
                f"Too early for entry: gate opens at "
                f"{earliest.strftime('%Y-%m-%d %H:%M UTC')} (10 min before start_time)."
            ),
            booking_id=booking.id,
        )

    if ref > latest:
        booking.status = BookingStatus.EXPIRED
        db.commit()
        _deny(
            status.HTTP_403_FORBIDDEN,
            "Entry grace window (+15 min after start_time) has elapsed; booking marked EXPIRED.",
            booking_id=booking.id,
        )

    # 6. Grant entry: transition booking to ACTIVE and log GRANTED
    booking.status = BookingStatus.ACTIVE
    booking.entry_time = ref
    log_row = GateLog(
        timestamp=ref,
        direction=GateDirection.ENTRY,
        booking_id=booking.id,
        result=GateResult.GRANTED,
        reason=f"Entry granted for {booking.vehicle_number} at slot {booking.slot.label}.",
    )
    db.add(log_row)
    db.commit()
    db.refresh(booking)
    db.refresh(log_row)
    return booking, log_row
