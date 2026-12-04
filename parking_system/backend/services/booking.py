"""
Booking service and auto-expiry logic (spec §7.1, §7.2).

Enforces all Layer 2 business rules:
- start_time >= now - 1 min; duration 30 min .. 24 h; end_time > start_time
- Reject (409) overlapping RESERVED/ACTIVE bookings on the same slot
- Reject (409) MAINTENANCE slots
- CV-occupied check applies ONLY if start_time is within 15 min of now
- Auto-expire RESERVED bookings past start_time + 15 min (periodic + lazy on read)
- Max 3 RESERVED bookings per user
- Cancel allowed only for status RESERVED
"""
from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from decimal import Decimal, ROUND_CEILING

from fastapi import HTTPException, status
from sqlalchemy.orm import Session, selectinload

from backend.config import settings
from backend.database import begin_immediate
from backend.models import (
    Booking,
    BookingStatus,
    Listing,
    ListingType,
    Slot,
    User,
    UserRole,
    VehicleType,
    VehicleTypesAllowed,
)
from backend.schemas import BookingCreate, SlotDisplayStatus
from backend.services.availability import load_listing_with_schedule, window_fits_availability
from backend.services.fee_engine import effective_listing_hourly_rate
from backend.services.qr_service import create_qr_token, generate_qr_png
from backend.services.slot_status import get_slot_status

_GRACE = timedelta(minutes=15)
_PAST_TOLERANCE = timedelta(minutes=1)
_MIN_DURATION = timedelta(minutes=30)
_MAX_DURATION = timedelta(hours=24)
_MAX_USER_RESERVED = 3


def natural_slot_key(slot: Slot) -> tuple:
    """Sort slots naturally so P1, P2, ..., P10 and A1..A6, B1..B6 order cleanly."""
    parts = re.split(r"(\d+)", str(slot.label or ""))
    return tuple(int(p) if p.isdigit() else p for p in parts)


def _vehicle_allowed(listing: Listing, vehicle_type: VehicleType) -> bool:
    allowed = listing.vehicle_types.value if hasattr(listing.vehicle_types, "value") else str(listing.vehicle_types)
    req = vehicle_type.value if hasattr(vehicle_type, "value") else str(vehicle_type)
    return allowed == VehicleTypesAllowed.BOTH.value or allowed == req


def _scaled_daily_cap(
    listing: Listing,
    *,
    vehicle_type: VehicleType,
    agreed_rate: int,
) -> int | None:
    if listing.daily_cap is None:
        return None
    list_rate = effective_listing_hourly_rate(
        vehicle_type=vehicle_type,
        price_per_hour=listing.price_per_hour,
        bike_price_per_hour=listing.bike_price_per_hour,
    )
    if list_rate <= 0:
        return listing.daily_cap
    scaled = Decimal(int(listing.daily_cap)) * Decimal(int(agreed_rate)) / Decimal(int(list_rate))
    return int(scaled.to_integral_value(rounding=ROUND_CEILING))


def _utc_now(now: datetime | None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")
    return now.astimezone(timezone.utc)


def expire_stale_bookings(
    db: Session,
    now: datetime | None = None,
    *,
    commit: bool = True,
) -> int:
    """
    Mark RESERVED bookings whose 15-min grace window has passed as EXPIRED.

    Pass ``commit=False`` when running inside an outer BEGIN IMMEDIATE block so
    the SQLite write lock is not released prematurely.
    """
    ref = _utc_now(now)
    cutoff = ref - _GRACE

    stale = (
        db.query(Booking)
        .filter(
            Booking.status == BookingStatus.RESERVED,
            Booking.start_time <= cutoff,
        )
        .all()
    )
    if not stale:
        return 0

    for booking in stale:
        booking.status = BookingStatus.EXPIRED
    if commit:
        db.commit()
    else:
        db.flush()
    return len(stale)


def book_in_current_tx(
    db: Session,
    user_id: int,
    payload: BookingCreate,
    ref: datetime,
    *,
    agreed_rate: int | None = None,
    negotiation_id: int | None = None,
) -> tuple[Booking, Slot, Listing | None]:
    """
    Execute all booking checks and insert a RESERVED booking inside the caller's
    already-open BEGIN IMMEDIATE transaction.
    """
    expire_stale_bookings(db, ref, commit=False)

    chosen_slot: Slot | None = None
    parent_listing: Listing | None = None

    if payload.slot_id is not None:
        chosen_slot = (
            db.query(Slot)
            .options(selectinload(Slot.bookings))
            .filter(Slot.id == payload.slot_id)
            .first()
        )
        if chosen_slot is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Slot {payload.slot_id} not found.",
            )
        if payload.listing_id is not None and chosen_slot.listing_id != payload.listing_id:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Slot {payload.slot_id} does not belong to listing {payload.listing_id}.",
            )
        if chosen_slot.listing_id is not None:
            parent_listing = load_listing_with_schedule(db, chosen_slot.listing_id)

        if (
            parent_listing is not None
            and parent_listing.type == ListingType.PRIVATE
            and parent_listing.owner_id == user_id
        ):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Owners cannot book their own listing.",
            )

        if chosen_slot.is_maintenance:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Slot {chosen_slot.label} is currently under maintenance.",
            )

        if parent_listing is not None:
            if not _vehicle_allowed(parent_listing, payload.vehicle_type):
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Listing '{parent_listing.title}' does not support {payload.vehicle_type.value}.",
                )
            fits, _, reason = window_fits_availability(
                parent_listing, payload.start_time, payload.end_time
            )
            if not fits:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=reason or "Requested time window is outside listing availability.",
                )

        relevant = [
            b for b in chosen_slot.bookings
            if b.status in (BookingStatus.RESERVED, BookingStatus.ACTIVE)
        ]

        is_managed_or_legacy = parent_listing is None or parent_listing.type == ListingType.MANAGED_LOT
        if is_managed_or_legacy and payload.start_time <= ref + _GRACE:
            current_status = get_slot_status(
                chosen_slot, ref, relevant, listing=parent_listing
            )
            if current_status == SlotDisplayStatus.OCCUPIED:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=(
                        f"Slot {chosen_slot.label} is currently occupied; select another slot "
                        f"or book more than 15 minutes in advance."
                    ),
                )

        for existing in relevant:
            if existing.start_time < payload.end_time and existing.end_time > payload.start_time:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Slot {chosen_slot.label} already has an overlapping booking.",
                )
    else:
        assert payload.listing_id is not None
        parent_listing = load_listing_with_schedule(db, payload.listing_id)
        if parent_listing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Listing {payload.listing_id} not found.",
            )
        if parent_listing.type == ListingType.PRIVATE and parent_listing.owner_id == user_id:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Owners cannot book their own listing.",
            )
        if not _vehicle_allowed(parent_listing, payload.vehicle_type):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Listing '{parent_listing.title}' does not support {payload.vehicle_type.value}.",
            )
        fits, _, reason = window_fits_availability(
            parent_listing, payload.start_time, payload.end_time
        )
        if not fits:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=reason or "Requested time window is outside listing availability.",
            )

        candidate_slots = sorted(parent_listing.slots, key=natural_slot_key)
        is_managed = parent_listing.type == ListingType.MANAGED_LOT
        maintenance_count = 0
        cv_blocked = 0
        overlap_blocked = 0

        for cand in candidate_slots:
            if cand.is_maintenance:
                maintenance_count += 1
                continue
            relevant = [
                b for b in cand.bookings
                if b.status in (BookingStatus.RESERVED, BookingStatus.ACTIVE)
            ]
            if is_managed and payload.start_time <= ref + _GRACE:
                st_now = get_slot_status(cand, ref, relevant, listing=parent_listing)
                if st_now == SlotDisplayStatus.OCCUPIED:
                    cv_blocked += 1
                    continue
            has_overlap = any(
                existing.start_time < payload.end_time and existing.end_time > payload.start_time
                for existing in relevant
            )
            if has_overlap:
                overlap_blocked += 1
                continue
            chosen_slot = cand
            break

        if chosen_slot is None:
            if candidate_slots and maintenance_count == len(candidate_slots):
                detail = "All slots on this listing are currently under maintenance."
            elif cv_blocked > 0 and overlap_blocked == 0:
                detail = "All slots on this lot are currently occupied; choose a later time or another spot."
            else:
                detail = "No slots are available for the requested time window on this listing."
            raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=detail)

    # Per-user active reservation limit (max 3 RESERVED bookings)
    reserved_count = (
        db.query(Booking)
        .filter(
            Booking.user_id == user_id,
            Booking.status == BookingStatus.RESERVED,
        )
        .count()
    )
    if reserved_count >= _MAX_USER_RESERVED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Users may have at most {_MAX_USER_RESERVED} RESERVED bookings.",
        )

    is_private = parent_listing is not None and parent_listing.type == ListingType.PRIVATE
    if is_private and parent_listing is not None:
        eff_rate = (
            int(agreed_rate)
            if agreed_rate is not None
            else effective_listing_hourly_rate(
                vehicle_type=payload.vehicle_type,
                price_per_hour=parent_listing.price_per_hour,
                bike_price_per_hour=parent_listing.bike_price_per_hour,
            )
        )
        cap_snap = _scaled_daily_cap(
            parent_listing, vehicle_type=payload.vehicle_type, agreed_rate=eff_rate
        )
        comm_pct = int(settings.commission_pct)
    else:
        eff_rate = None
        cap_snap = None
        comm_pct = 0

    booking = Booking(
        user_id=user_id,
        slot_id=chosen_slot.id,
        listing_id=parent_listing.id if parent_listing else chosen_slot.listing_id,
        vehicle_number=payload.vehicle_number,
        vehicle_type=payload.vehicle_type,
        start_time=payload.start_time,
        end_time=payload.end_time,
        status=BookingStatus.RESERVED,
        rate_snapshot=eff_rate,
        daily_cap_snapshot=cap_snap,
        commission_pct_snapshot=comm_pct,
        negotiation_id=negotiation_id,
        created_at=ref,
    )
    db.add(booking)
    db.flush()
    return booking, chosen_slot, parent_listing


def create_booking(
    db: Session,
    user: User,
    payload: BookingCreate,
    now: datetime | None = None,
) -> Booking:
    """Validate all booking rules and persist a new RESERVED booking race-safely."""
    ref = _utc_now(now)

    # 1. Time window rules (checked before lock acquisition)
    if payload.start_time < ref - _PAST_TOLERANCE:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="start_time cannot be more than 1 minute in the past.",
        )

    if payload.end_time <= payload.start_time:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="end_time must be after start_time.",
        )

    duration = payload.end_time - payload.start_time
    if duration < _MIN_DURATION or duration > _MAX_DURATION:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Booking duration must be between 30 minutes and 24 hours.",
        )

    user_id = int(user.id)
    with begin_immediate(db):
        booking, chosen_slot, parent_listing = book_in_current_tx(
            db, user_id, payload, ref
        )

    db.refresh(booking)
    booking.slot = chosen_slot
    if parent_listing is not None:
        booking.listing = parent_listing

    # Generate and persist signed entry/exit QR PNG outside SQLite write lock
    qr_token = create_qr_token(booking, now=ref)
    generate_qr_png(booking, token=qr_token)
    return booking


def list_user_bookings(
    db: Session,
    user: User,
    now: datetime | None = None,
) -> list[Booking]:
    """Lazily expire stale bookings and return all bookings belonging to *user*."""
    ref = _utc_now(now)
    expire_stale_bookings(db, ref)

    return (
        db.query(Booking)
        .options(selectinload(Booking.slot), selectinload(Booking.listing))
        .filter(Booking.user_id == user.id)
        .order_by(Booking.created_at.desc(), Booking.id.desc())
        .all()
    )


def cancel_booking(
    db: Session,
    user: User,
    booking_id: int,
    now: datetime | None = None,
) -> Booking:
    """Cancel a RESERVED booking belonging to *user* (or any user if ADMIN)."""
    ref = _utc_now(now)
    expire_stale_bookings(db, ref)

    booking = (
        db.query(Booking)
        .options(selectinload(Booking.slot), selectinload(Booking.listing))
        .filter(Booking.id == booking_id)
        .first()
    )
    if booking is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Booking {booking_id} not found.",
        )

    if booking.user_id != user.id and user.role != UserRole.ADMIN:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You can only cancel your own bookings.",
        )

    if booking.status != BookingStatus.RESERVED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Cannot cancel booking with status {booking.status.value}; only RESERVED bookings can be cancelled.",
        )

    booking.status = BookingStatus.CANCELLED
    db.commit()
    db.refresh(booking)
    return booking
