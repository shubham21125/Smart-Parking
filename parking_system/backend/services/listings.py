"""
Host listing lifecycle, availability management, quick-sell, blocks, and admin
moderation service (SPEC V3 §3, §6 + Amendment A §A1–A6).
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal
from math import ceil
from types import SimpleNamespace

from fastapi import HTTPException, status
from sqlalchemy.orm import Session, selectinload

import backend.database as database_mod
from backend.config import settings
from backend.models import (
    AvailabilityBlock,
    AvailabilityMode,
    AvailabilityRule,
    AvailabilityWindow,
    Booking,
    BookingStatus,
    Listing,
    ListingStatus,
    ListingType,
    Negotiation,
    NegotiationStatus,
    Payment,
    PaymentStatus,
    Slot,
    User,
    UserRole,
    VehicleType,
    VehicleTypesAllowed,
)
from backend.schemas import (
    AdminListingModerationIn,
    AdminListingRow,
    ListingAvailabilityConfigOut,
    ListingAvailabilityPreviewIn,
    ListingAvailabilityPreviewOut,
    ListingAvailabilityPutIn,
    ListingCreateIn,
    ListingDeleteResultOut,
    ListingOwnerOut,
    ListingPublicAvailabilityOut,
    ListingPublicOut,
    ListingQuoteIn,
    ListingQuoteOut,
    ListingSlotOut,
    ListingUpdateIn,
    OwnerDailyEarningOut,
    OwnerEarningsOut,
    OwnerListingBookingOut,
    OwnerListingEarningOut,
    QuickSellIn,
    TimeSpanOut,
)
from backend.services.availability import (
    _get_zone,
    _local_boundary_to_utc,
    availability_intervals,
    count_affected_future_bookings,
    format_availability_summary,
    load_listing_with_schedule,
    parse_hhmm,
    validate_dated_windows,
    validate_min_max_booking_minutes,
    validate_weekly_rules,
    window_fits_availability,
)
from backend.services.booking import (
    _vehicle_allowed,
    list_free_slots_for_listing,
    natural_slot_key,
    scaled_daily_cap_for_booking,
)
from backend.services.fee_engine import (
    build_marketplace_fee_rules,
    calculate_fee,
    effective_listing_hourly_rate,
    load_fee_rules,
)
from backend.services.slot_status import get_slot_status


def _now_utc(now: datetime | None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")
    return now.astimezone(timezone.utc)


def _validate_auto_accept(
    *,
    negotiable: bool,
    auto_accept: int | None,
    price_per_hour: int,
    bike_price_per_hour: int | None,
    vehicle_types: VehicleTypesAllowed,
) -> int | None:
    if not negotiable:
        if auto_accept is not None:
            raise HTTPException(
                status_code=422,
                detail="auto_accept_price_per_hour can only be set when negotiable is true.",
            )
        return None

    if auto_accept is None:
        return None

    if bike_price_per_hour is not None and bike_price_per_hour > price_per_hour:
        raise HTTPException(
            status_code=422,
            detail="bike_price_per_hour cannot exceed car price_per_hour.",
        )

    if vehicle_types == VehicleTypesAllowed.BIKE:
        ref_rate = effective_listing_hourly_rate(
            vehicle_type=VehicleType.BIKE,
            price_per_hour=price_per_hour,
            bike_price_per_hour=bike_price_per_hour,
        )
        max_rate = ref_rate
    elif vehicle_types == VehicleTypesAllowed.BOTH:
        bike_rate = effective_listing_hourly_rate(
            vehicle_type=VehicleType.BIKE,
            price_per_hour=price_per_hour,
            bike_price_per_hour=bike_price_per_hour,
        )
        ref_rate = min(price_per_hour, bike_rate)
        max_rate = price_per_hour
    else:
        ref_rate = price_per_hour
        max_rate = price_per_hour

    min_allowed = max(1, ceil(ref_rate * 0.5))
    if auto_accept < min_allowed or auto_accept > max_rate:
        raise HTTPException(
            status_code=422,
            detail=(
                f"auto_accept_price_per_hour ({auto_accept}) must be between "
                f"Rs {min_allowed} and Rs {max_rate}."
            ),
        )
    return int(auto_accept)


def get_listing_or_404(db: Session, listing_id: int) -> Listing:
    listing = load_listing_with_schedule(db, listing_id)
    if listing is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Listing {listing_id} not found.",
        )
    return listing


def get_owned_listing(db: Session, listing_id: int, user: User) -> Listing:
    listing = get_listing_or_404(db, listing_id)
    if listing.owner_id != user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not own this listing.",
        )
    return listing


def to_listing_owner_out(listing: Listing, now: datetime | None = None) -> ListingOwnerOut:
    ref = _now_utc(now)
    slots_sorted = sorted(listing.slots, key=natural_slot_key)
    slot_outs = [
        ListingSlotOut(
            id=s.id,
            label=s.label,
            zone=s.zone,
            is_maintenance=s.is_maintenance,
            status=get_slot_status(
                s,
                ref,
                [b for b in s.bookings if b.status in (BookingStatus.RESERVED, BookingStatus.ACTIVE)],
                listing=listing,
            ),
        )
        for s in slots_sorted
    ]
    # Past dated one-off windows are hidden from owner editor views (Amendment A §A2)
    active_windows = sorted(
        [w for w in listing.availability_windows if w.end_utc > ref],
        key=lambda w: w.start_utc,
    )
    active_blocks = sorted(
        [b for b in listing.availability_blocks if b.end_utc > ref],
        key=lambda b: b.start_utc,
    )
    rules_sorted = sorted(listing.availability_rules, key=lambda r: (r.weekday, r.start_time))
    summary = format_availability_summary(
        tz_name=listing.tz,
        availability_mode=listing.availability_mode,
        available_from_utc=listing.available_from_utc,
        available_until_utc=listing.available_until_utc,
        rules=rules_sorted,
        windows=active_windows,
        min_booking_minutes=listing.min_booking_minutes,
        max_booking_minutes=listing.max_booking_minutes,
    )
    return ListingOwnerOut(
        id=listing.id,
        owner_id=listing.owner_id,
        type=listing.type,
        title=listing.title,
        description=listing.description,
        locality=listing.locality,
        city=listing.city,
        lat=listing.lat,
        lng=listing.lng,
        vehicle_types=listing.vehicle_types,
        price_per_hour=listing.price_per_hour,
        bike_price_per_hour=listing.bike_price_per_hour,
        daily_cap=listing.daily_cap,
        negotiable=listing.negotiable,
        auto_accept_price_per_hour=listing.auto_accept_price_per_hour,
        capacity=listing.capacity,
        status=listing.status,
        rejection_reason=listing.rejection_reason,
        approved_at=listing.approved_at,
        tz=listing.tz,
        availability_mode=listing.availability_mode,
        available_from_utc=listing.available_from_utc,
        available_until_utc=listing.available_until_utc,
        min_booking_minutes=listing.min_booking_minutes,
        max_booking_minutes=listing.max_booking_minutes,
        availability_summary=summary,
        address_private=listing.address_private,
        created_at=listing.created_at,
        rules=rules_sorted,
        windows=active_windows,
        blocks=active_blocks,
        slots=slot_outs,
    )


def to_listing_public_out(
    db: Session,
    listing: Listing,
    current_user: User | None,
    now: datetime | None = None,
) -> ListingPublicOut:
    ref = _now_utc(now)
    active_windows = [w for w in listing.availability_windows if w.end_utc > ref]
    summary = format_availability_summary(
        tz_name=listing.tz,
        availability_mode=listing.availability_mode,
        available_from_utc=listing.available_from_utc,
        available_until_utc=listing.available_until_utc,
        rules=listing.availability_rules,
        windows=active_windows,
        min_booking_minutes=listing.min_booking_minutes,
        max_booking_minutes=listing.max_booking_minutes,
    )

    reveal_private = False
    if current_user is not None:
        if current_user.role == UserRole.ADMIN or listing.owner_id == current_user.id:
            reveal_private = True
        else:
            has_booking = (
                db.query(Booking.id)
                .filter(
                    Booking.listing_id == listing.id,
                    Booking.user_id == current_user.id,
                    Booking.status.in_([BookingStatus.RESERVED, BookingStatus.ACTIVE]),
                )
                .first()
            )
            if has_booking is not None:
                reveal_private = True

    return ListingPublicOut(
        id=listing.id,
        type=listing.type,
        title=listing.title,
        description=listing.description,
        locality=listing.locality,
        city=listing.city,
        lat=round(float(listing.lat), 3),
        lng=round(float(listing.lng), 3),
        vehicle_types=listing.vehicle_types,
        price_per_hour=listing.price_per_hour,
        bike_price_per_hour=listing.bike_price_per_hour,
        daily_cap=listing.daily_cap,
        negotiable=listing.negotiable,
        capacity=listing.capacity,
        status=listing.status,
        tz=listing.tz,
        availability_mode=listing.availability_mode,
        min_booking_minutes=listing.min_booking_minutes,
        max_booking_minutes=listing.max_booking_minutes,
        availability_summary=summary,
        address_private=listing.address_private if reveal_private else None,
        created_at=listing.created_at,
    )


def create_listing(
    db: Session,
    user: User,
    payload: ListingCreateIn,
    now: datetime | None = None,
) -> ListingOwnerOut:
    ref = _now_utc(now)
    tz_zone = _get_zone(payload.tz or settings.display_tz)
    avail_from = payload.available_from_utc or ref
    avail_until = payload.available_until_utc
    if avail_until is not None and avail_until <= avail_from:
        raise HTTPException(
            status_code=422,
            detail="available_until_utc must be after available_from_utc.",
        )

    min_m, max_m = validate_min_max_booking_minutes(
        payload.min_booking_minutes, payload.max_booking_minutes
    )
    auto_accept = _validate_auto_accept(
        negotiable=payload.negotiable,
        auto_accept=payload.auto_accept_price_per_hour,
        price_per_hour=payload.price_per_hour,
        bike_price_per_hour=payload.bike_price_per_hour,
        vehicle_types=payload.vehicle_types,
    )

    rules_norm = (
        validate_weekly_rules(payload.rules)
        if payload.availability_mode == AvailabilityMode.SCHEDULED
        else []
    )
    windows_norm = (
        validate_dated_windows(payload.windows, ref)
        if payload.availability_mode == AvailabilityMode.SCHEDULED
        else []
    )

    if payload.daily_cap is not None and payload.daily_cap < payload.price_per_hour:
        raise HTTPException(
            status_code=422,
            detail="daily_cap cannot be lower than hourly price_per_hour.",
        )

    owner_id = int(user.id)
    listing = Listing(
        owner_id=owner_id,
        type=ListingType.PRIVATE,
        title=payload.title,
        description=payload.description.strip(),
        locality=payload.locality,
        city=(payload.city or settings.demo_city or "Bengaluru").strip(),
        address_private=payload.address_private,
        lat=float(payload.lat),
        lng=float(payload.lng),
        vehicle_types=payload.vehicle_types,
        price_per_hour=payload.price_per_hour,
        bike_price_per_hour=payload.bike_price_per_hour,
        daily_cap=payload.daily_cap,
        negotiable=payload.negotiable,
        auto_accept_price_per_hour=auto_accept,
        capacity=payload.capacity,
        status=ListingStatus.PENDING,
        rejection_reason=None,
        approved_at=None,
        tz=tz_zone.key,
        availability_mode=payload.availability_mode,
        available_from_utc=avail_from,
        available_until_utc=avail_until,
        min_booking_minutes=min_m,
        max_booking_minutes=max_m,
        created_at=ref,
    )
    with database_mod.begin_immediate(db):
        db.add(listing)
        db.flush()

        for idx in range(1, payload.capacity + 1):
            db.add(
                Slot(
                    listing_id=listing.id,
                    label=f"P{idx}",
                    zone="PVT",
                    roi_json=None,
                    is_maintenance=False,
                    cv_occupied=False,
                )
            )

        for wd, st_s, en_s in rules_norm:
            db.add(
                AvailabilityRule(
                    listing_id=listing.id,
                    weekday=wd,
                    start_time=st_s,
                    end_time=en_s,
                )
            )

        for ws, we, note in windows_norm:
            db.add(
                AvailabilityWindow(
                    listing_id=listing.id,
                    start_utc=ws,
                    end_utc=we,
                    note=note,
                )
            )

    loaded = get_listing_or_404(db, listing.id)
    return to_listing_owner_out(loaded, ref)


def list_my_listings(db: Session, user: User, now: datetime | None = None) -> list[ListingOwnerOut]:
    ref = _now_utc(now)
    rows = (
        db.query(Listing)
        .options(
            selectinload(Listing.slots).selectinload(Slot.bookings),
            selectinload(Listing.availability_rules),
            selectinload(Listing.availability_windows),
            selectinload(Listing.availability_blocks),
        )
        .filter(Listing.owner_id == user.id)
        .order_by(Listing.created_at.desc(), Listing.id.desc())
        .all()
    )
    return [to_listing_owner_out(item, ref) for item in rows]


def _assert_owned_listing_in_tx(db: Session, listing_id: int, owner_id: int) -> Listing:
    """Re-read listing with schedule inside BEGIN IMMEDIATE and enforce ownership."""
    listing = get_listing_or_404(db, listing_id)
    if listing.owner_id != owner_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You do not own this listing.",
        )
    return listing


def update_listing(
    db: Session,
    user: User,
    listing_id: int,
    payload: ListingUpdateIn,
    now: datetime | None = None,
) -> ListingOwnerOut:
    ref = _now_utc(now)
    owner_id = int(user.id)
    tz_override = _get_zone(payload.tz).key if payload.tz is not None else None

    db.expire_all()
    with database_mod.begin_immediate(db):
        listing = _assert_owned_listing_in_tx(db, listing_id, owner_id)
        if listing.type == ListingType.MANAGED_LOT:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Managed lot configuration is controlled by system administration.",
            )

        if payload.title is not None:
            listing.title = payload.title.strip()
        if payload.description is not None:
            listing.description = payload.description.strip()
        if payload.locality is not None:
            listing.locality = payload.locality.strip()
        if payload.city is not None:
            listing.city = payload.city.strip()
        if payload.address_private is not None:
            listing.address_private = payload.address_private.strip()
        if payload.lat is not None:
            listing.lat = float(payload.lat)
        if payload.lng is not None:
            listing.lng = float(payload.lng)
        if tz_override is not None:
            listing.tz = tz_override

        new_vtypes = payload.vehicle_types if payload.vehicle_types is not None else listing.vehicle_types
        new_price = payload.price_per_hour if payload.price_per_hour is not None else listing.price_per_hour
        new_bike_price = (
            payload.bike_price_per_hour
            if "bike_price_per_hour" in payload.model_fields_set
            else listing.bike_price_per_hour
        )
        new_daily_cap = (
            payload.daily_cap if "daily_cap" in payload.model_fields_set else listing.daily_cap
        )
        if new_daily_cap is not None and new_daily_cap < new_price:
            raise HTTPException(
                status_code=422,
                detail="daily_cap cannot be lower than hourly price_per_hour.",
            )

        new_neg = payload.negotiable if payload.negotiable is not None else listing.negotiable
        raw_auto = (
            payload.auto_accept_price_per_hour
            if "auto_accept_price_per_hour" in payload.model_fields_set
            else (listing.auto_accept_price_per_hour if new_neg else None)
        )
        validated_auto = _validate_auto_accept(
            negotiable=new_neg,
            auto_accept=raw_auto,
            price_per_hour=new_price,
            bike_price_per_hour=new_bike_price,
            vehicle_types=new_vtypes,
        )

        listing.vehicle_types = new_vtypes
        listing.price_per_hour = new_price
        listing.bike_price_per_hour = new_bike_price
        listing.daily_cap = new_daily_cap
        listing.negotiable = new_neg
        listing.auto_accept_price_per_hour = validated_auto

        if payload.capacity is not None and payload.capacity != listing.capacity:
            existing_slots = sorted(listing.slots, key=natural_slot_key)
            if payload.capacity > listing.capacity:
                for idx in range(listing.capacity + 1, payload.capacity + 1):
                    db.add(
                        Slot(
                            listing_id=listing.id,
                            label=f"P{idx}",
                            zone="PVT",
                            roi_json=None,
                            is_maintenance=False,
                            cv_occupied=False,
                        )
                    )
            else:
                slots_to_remove = existing_slots[payload.capacity:]
                for s in slots_to_remove:
                    has_any_booking = (
                        db.query(Booking.id).filter(Booking.slot_id == s.id).first() is not None
                    )
                    if has_any_booking:
                        raise HTTPException(
                            status_code=status.HTTP_409_CONFLICT,
                            detail=(
                                f"Cannot reduce capacity: slot {s.label} has existing booking records."
                            ),
                        )
                    db.delete(s)
            listing.capacity = payload.capacity

        # If a rejected listing is edited by its owner, return it to PENDING review queue
        if listing.status == ListingStatus.REJECTED:
            listing.status = ListingStatus.PENDING
            listing.rejection_reason = None

    db.expire_all()
    return to_listing_owner_out(get_listing_or_404(db, listing_id), ref)


def set_listing_paused(
    db: Session,
    user: User,
    listing_id: int,
    paused: bool,
    now: datetime | None = None,
) -> ListingOwnerOut:
    ref = _now_utc(now)
    owner_id = int(user.id)

    db.expire_all()
    with database_mod.begin_immediate(db):
        listing = _assert_owned_listing_in_tx(db, listing_id, owner_id)
        if listing.type == ListingType.MANAGED_LOT:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Managed lot cannot be paused via host controls.",
            )

        # Guard against bypassing admin moderation: only approved listings may toggle PAUSED <-> APPROVED.
        if listing.status in (ListingStatus.PENDING, ListingStatus.REJECTED) or listing.approved_at is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    "Only admin-approved listings can be paused or resumed "
                    f"(current status: {listing.status.value})."
                ),
            )

        listing.status = ListingStatus.PAUSED if paused else ListingStatus.APPROVED

    db.expire_all()
    return to_listing_owner_out(get_listing_or_404(db, listing_id), ref)


def delete_or_archive_listing(db: Session, user: User, listing_id: int) -> ListingDeleteResultOut:
    owner_id = int(user.id)
    archived = False

    db.expire_all()
    with database_mod.begin_immediate(db):
        listing = _assert_owned_listing_in_tx(db, listing_id, owner_id)
        if listing.type == ListingType.MANAGED_LOT:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Managed lot cannot be deleted.",
            )

        active_booking = (
            db.query(Booking.id)
            .filter(
                Booking.listing_id == listing.id,
                Booking.status.in_([BookingStatus.RESERVED, BookingStatus.ACTIVE]),
            )
            .first()
        )
        if active_booking is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Cannot remove listing while active or reserved bookings exist.",
            )

        open_neg = (
            db.query(Negotiation.id)
            .filter(
                Negotiation.listing_id == listing.id,
                Negotiation.status == NegotiationStatus.OPEN,
            )
            .first()
        )
        if open_neg is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Cannot remove listing while open negotiations exist.",
            )

        has_history = (
            db.query(Booking.id).filter(Booking.listing_id == listing.id).first() is not None
            or db.query(Negotiation.id).filter(Negotiation.listing_id == listing.id).first() is not None
        )
        if has_history:
            if listing.approved_at is None:
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Listing has negotiation/booking history and cannot be deleted.",
                )
            listing.status = ListingStatus.PAUSED
            archived = True
        else:
            db.delete(listing)

    if archived:
        return ListingDeleteResultOut(
            listing_id=listing_id,
            deleted=False,
            paused=True,
            status=ListingStatus.PAUSED,
            detail="Listing has historical activity and was paused instead of permanently deleted.",
        )

    return ListingDeleteResultOut(
        listing_id=listing_id,
        deleted=True,
        paused=False,
        status=None,
        detail="Listing deleted.",
    )


def update_listing_availability(
    db: Session,
    user: User,
    listing_id: int,
    payload: ListingAvailabilityPutIn,
    now: datetime | None = None,
) -> ListingAvailabilityConfigOut:
    ref = _now_utc(now)
    owner_id = int(user.id)
    min_m, max_m = validate_min_max_booking_minutes(
        payload.min_booking_minutes, payload.max_booking_minutes
    )
    rules_norm = (
        validate_weekly_rules(payload.rules)
        if payload.availability_mode == AvailabilityMode.SCHEDULED
        else []
    )
    windows_norm = (
        validate_dated_windows(payload.windows, ref)
        if payload.availability_mode == AvailabilityMode.SCHEDULED
        else []
    )

    db.expire_all()
    with database_mod.begin_immediate(db):
        listing = _assert_owned_listing_in_tx(db, listing_id, owner_id)
        if listing.type == ListingType.MANAGED_LOT:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Managed lot always operates 24/7.",
            )

        avail_from = payload.available_from_utc or listing.available_from_utc
        avail_until = payload.available_until_utc
        if avail_until is not None and avail_until <= avail_from:
            raise HTTPException(
                status_code=422,
                detail="available_until_utc must be after available_from_utc.",
            )

        listing.availability_mode = payload.availability_mode
        listing.available_from_utc = avail_from
        listing.available_until_utc = avail_until
        listing.min_booking_minutes = min_m
        listing.max_booking_minutes = max_m

        db.query(AvailabilityRule).filter(AvailabilityRule.listing_id == listing.id).delete()
        db.query(AvailabilityWindow).filter(AvailabilityWindow.listing_id == listing.id).delete()

        for wd, st_s, en_s in rules_norm:
            db.add(
                AvailabilityRule(
                    listing_id=listing.id,
                    weekday=wd,
                    start_time=st_s,
                    end_time=en_s,
                )
            )
        for ws, we, note in windows_norm:
            db.add(
                AvailabilityWindow(
                    listing_id=listing.id,
                    start_utc=ws,
                    end_utc=we,
                    note=note,
                )
            )

    db.expire_all()
    refreshed = get_listing_or_404(db, listing_id)
    affected = count_affected_future_bookings(db, refreshed, ref)
    owner_out = to_listing_owner_out(refreshed, ref)

    return ListingAvailabilityConfigOut(
        listing_id=refreshed.id,
        tz=owner_out.tz,
        availability_mode=owner_out.availability_mode,
        available_from_utc=owner_out.available_from_utc,
        available_until_utc=owner_out.available_until_utc,
        min_booking_minutes=owner_out.min_booking_minutes,
        max_booking_minutes=owner_out.max_booking_minutes,
        rules=owner_out.rules,
        windows=owner_out.windows,
        blocks=owner_out.blocks,
        summary_text=owner_out.availability_summary,
        affected_future_bookings=affected,
    )


def preview_unsaved_availability(
    payload: ListingAvailabilityPreviewIn,
    now: datetime | None = None,
) -> ListingAvailabilityPreviewOut:
    """Stateless draft preview capped at 14 days (creates nothing in DB)."""
    ref = _now_utc(now)
    tz = _get_zone(payload.tz)
    avail_from = payload.available_from_utc or ref
    avail_until = payload.available_until_utc
    if avail_until is not None and avail_until <= avail_from:
        raise HTTPException(
            status_code=422,
            detail="available_until_utc must be after available_from_utc.",
        )

    range_start = payload.range_start_utc or ref.replace(second=0, microsecond=0)
    range_end = payload.range_end_utc or (range_start + timedelta(days=14))
    if range_end <= range_start:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="range_end_utc must be after range_start_utc.",
        )
    if (range_end - range_start) > timedelta(days=14):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Availability preview range cannot exceed 14 days.",
        )

    min_m, max_m = validate_min_max_booking_minutes(
        payload.min_booking_minutes, payload.max_booking_minutes
    )
    rules_norm = (
        validate_weekly_rules(payload.rules)
        if payload.availability_mode == AvailabilityMode.SCHEDULED
        else []
    )
    windows_norm = (
        validate_dated_windows(payload.windows, ref)
        if payload.availability_mode == AvailabilityMode.SCHEDULED
        else []
    )

    rule_objs = [
        SimpleNamespace(weekday=wd, start_time=st_s, end_time=en_s)
        for wd, st_s, en_s in rules_norm
    ]
    win_objs = [
        SimpleNamespace(start_utc=ws, end_utc=we, note=note)
        for ws, we, note in windows_norm
    ]
    transient_listing = SimpleNamespace(
        type=ListingType.PRIVATE,
        status=ListingStatus.APPROVED,
        tz=tz.key,
        availability_mode=payload.availability_mode,
        available_from_utc=avail_from,
        available_until_utc=avail_until,
        min_booking_minutes=min_m,
        max_booking_minutes=max_m,
    )

    intervals = availability_intervals(
        transient_listing,
        range_start,
        range_end,
        rules=rule_objs,
        windows=win_objs,
        blocks=[],
    )
    warnings: list[str] = []
    if not intervals:
        warnings.append("No available intervals within this 14-day window.")
    elif not any((e - s).total_seconds() / 60.0 >= min_m for s, e in intervals):
        warnings.append(f"All open windows are shorter than min_booking_minutes ({min_m} min).")

    summary = format_availability_summary(
        tz_name=tz.key,
        availability_mode=payload.availability_mode,
        available_from_utc=avail_from,
        available_until_utc=avail_until,
        rules=rule_objs,
        windows=win_objs,
        min_booking_minutes=min_m,
        max_booking_minutes=max_m,
    )
    return ListingAvailabilityPreviewOut(
        valid=True,
        tz=tz.key,
        summary_text=summary,
        intervals=[TimeSpanOut(start=s, end=e) for s, e in intervals],
        warnings=warnings,
    )


def _compute_busy_periods(
    db: Session,
    listing: Listing,
    range_start: datetime,
    range_end: datetime,
) -> list[TimeSpanOut]:
    """Return merged spans where ALL capacity slots on *listing* are booked (zero PII)."""
    slot_ids = [s.id for s in listing.slots]
    usable_slots = sum(1 for s in listing.slots if not s.is_maintenance)
    if not slot_ids or usable_slots <= 0:
        return [TimeSpanOut(start=range_start, end=range_end)]

    overlapping = (
        db.query(Booking.start_time, Booking.end_time)
        .filter(
            Booking.slot_id.in_(slot_ids),
            Booking.status.in_([BookingStatus.RESERVED, BookingStatus.ACTIVE]),
            Booking.start_time < range_end,
            Booking.end_time > range_start,
        )
        .all()
    )
    if not overlapping:
        return []

    events: list[tuple[datetime, int]] = []
    for st, en in overlapping:
        cs = max(st, range_start)
        ce = min(en, range_end)
        if cs < ce:
            events.append((cs, 1))
            events.append((ce, -1))
    if not events:
        return []

    # Sort chronologically, processing decrements (-1) before increments (+1) at touching points
    events.sort(key=lambda item: (item[0], item[1]))
    busy: list[tuple[datetime, datetime]] = []
    active_count = 0
    full_start: datetime | None = None

    idx = 0
    while idx < len(events):
        ts = events[idx][0]
        while idx < len(events) and events[idx][0] == ts:
            active_count += events[idx][1]
            idx += 1
        if active_count >= usable_slots and full_start is None:
            full_start = ts
        elif active_count < usable_slots and full_start is not None:
            if ts > full_start:
                busy.append((full_start, ts))
            full_start = None

    return [TimeSpanOut(start=s, end=e) for s, e in busy]


def get_public_availability(
    db: Session,
    listing_id: int,
    *,
    from_dt: datetime | None = None,
    to_dt: datetime | None = None,
    current_user: User | None = None,
    now: datetime | None = None,
) -> ListingPublicAvailabilityOut:
    ref = _now_utc(now)
    listing = get_listing_or_404(db, listing_id)

    start = from_dt or ref.replace(second=0, microsecond=0)
    end = to_dt or (start + timedelta(days=14))
    if end <= start:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Query param 'to' must be after 'from'.",
        )
    if (end - start) > timedelta(days=31):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Availability query range cannot exceed 31 days.",
        )

    is_privileged = (
        current_user is not None
        and (current_user.role == UserRole.ADMIN or listing.owner_id == current_user.id)
    )
    if listing.status == ListingStatus.APPROVED or is_privileged:
        intervals = availability_intervals(listing, start, end)
    else:
        intervals = []

    busy = _compute_busy_periods(db, listing, start, end)
    return ListingPublicAvailabilityOut(
        listing_id=listing.id,
        tz=listing.tz,
        availability_mode=listing.availability_mode,
        min_booking_minutes=listing.min_booking_minutes,
        max_booking_minutes=listing.max_booking_minutes,
        available_intervals=[TimeSpanOut(start=s, end=e) for s, e in intervals],
        busy_periods=busy,
    )


def add_listing_block(
    db: Session,
    user: User,
    listing_id: int,
    *,
    start_utc: datetime,
    end_utc: datetime,
    reason: str | None = None,
) -> AvailabilityBlock:
    owner_id = int(user.id)
    if end_utc <= start_utc:
        raise HTTPException(
            status_code=422,
            detail="Block end_utc must be after start_utc.",
        )
    cleaned_reason = reason.strip() if reason and reason.strip() else None

    db.expire_all()
    with database_mod.begin_immediate(db):
        listing = _assert_owned_listing_in_tx(db, listing_id, owner_id)
        if listing.type == ListingType.MANAGED_LOT:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Use admin slot maintenance for the managed lot.",
            )
        block = AvailabilityBlock(
            listing_id=listing.id,
            start_utc=start_utc,
            end_utc=end_utc,
            reason=cleaned_reason,
        )
        db.add(block)

    db.refresh(block)
    return block


def remove_listing_block(db: Session, user: User, listing_id: int, block_id: int) -> None:
    owner_id = int(user.id)
    db.expire_all()
    with database_mod.begin_immediate(db):
        listing = _assert_owned_listing_in_tx(db, listing_id, owner_id)
        block = (
            db.query(AvailabilityBlock)
            .filter(AvailabilityBlock.id == block_id, AvailabilityBlock.listing_id == listing.id)
            .first()
        )
        if block is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Block {block_id} not found on listing {listing_id}.",
            )
        db.delete(block)


def create_quick_sell_window(
    db: Session,
    user: User,
    listing_id: int,
    payload: QuickSellIn,
    now: datetime | None = None,
) -> AvailabilityWindow:
    ref = _now_utc(now)
    owner_id = int(user.id)
    start_utc = ref.replace(second=0, microsecond=0)

    db.expire_all()
    with database_mod.begin_immediate(db):
        listing = _assert_owned_listing_in_tx(db, listing_id, owner_id)
        if listing.type == ListingType.MANAGED_LOT:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Managed lot is already open 24/7.",
            )
        if listing.status != ListingStatus.APPROVED:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Quick sell is only available for APPROVED active listings (status: {listing.status.value}).",
            )

        if listing.available_until_utc is not None and listing.available_until_utc <= start_utc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Listing validity period (available_until_utc) has expired; extend it before quick selling.",
            )

        tz = _get_zone(listing.tz)
        if payload.hours is not None:
            end_utc = start_utc + timedelta(hours=int(payload.hours))
        else:
            assert payload.until_local_time is not None
            try:
                hh, mm = parse_hhmm(payload.until_local_time, allow_24=True)
            except ValueError as exc:
                raise HTTPException(
                    status_code=422,
                    detail=str(exc),
                ) from exc
            local_today = start_utc.astimezone(tz).date()
            end_utc = _local_boundary_to_utc(local_today, hh, mm, tz)
            if end_utc <= start_utc:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="until_local_time must be in the future relative to the listing's local clock.",
                )
            if (end_utc - start_utc) < timedelta(minutes=30):
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Quick sell window must be at least 30 minutes long.",
                )

        active_count = (
            db.query(AvailabilityWindow)
            .filter(
                AvailabilityWindow.listing_id == listing.id,
                AvailabilityWindow.end_utc > ref,
            )
            .count()
        )
        if active_count >= 20:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Maximum of 20 active dated windows reached.",
            )

        win = AvailabilityWindow(
            listing_id=listing.id,
            start_utc=start_utc,
            end_utc=end_utc,
            note="Quick sell",
        )
        db.add(win)

    db.refresh(win)
    return win


def list_admin_listings(
    db: Session,
    status_filter: str | None = None,
) -> list[AdminListingRow]:
    query = (
        db.query(Listing)
        .options(selectinload(Listing.owner))
        .order_by(Listing.created_at.desc(), Listing.id.desc())
    )
    rows = query.all()
    out: list[AdminListingRow] = []
    for item in rows:
        if status_filter and status_filter != "ALL" and item.status.value != status_filter.upper():
            continue
        out.append(
            AdminListingRow(
                id=item.id,
                owner_id=item.owner_id,
                owner_name=item.owner.name if item.owner else "-",
                owner_email=item.owner.email if item.owner else "-",
                type=item.type,
                title=item.title,
                locality=item.locality,
                city=item.city,
                vehicle_types=item.vehicle_types,
                price_per_hour=item.price_per_hour,
                bike_price_per_hour=item.bike_price_per_hour,
                negotiable=item.negotiable,
                capacity=item.capacity,
                availability_mode=item.availability_mode,
                status=item.status,
                rejection_reason=item.rejection_reason,
                approved_at=item.approved_at,
                created_at=item.created_at,
            )
        )
    return out


def moderate_listing(
    db: Session,
    listing_id: int,
    payload: AdminListingModerationIn,
    now: datetime | None = None,
) -> AdminListingRow:
    ref = _now_utc(now)
    db.expire_all()
    with database_mod.begin_immediate(db):
        listing = (
            db.query(Listing)
            .options(selectinload(Listing.owner))
            .filter(Listing.id == listing_id)
            .first()
        )
        if listing is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Listing {listing_id} not found.",
            )
        if listing.type == ListingType.MANAGED_LOT:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Managed lot cannot be rejected or unapproved.",
            )

        if payload.status == ListingStatus.PENDING:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Moderation target status must be APPROVED, REJECTED, or PAUSED.",
            )

        if payload.status == ListingStatus.REJECTED:
            reason = (payload.rejection_reason or "").strip()
            if not reason:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="rejection_reason is required when rejecting a listing.",
                )
            listing.status = ListingStatus.REJECTED
            listing.rejection_reason = reason
            listing.approved_at = None
        elif payload.status == ListingStatus.APPROVED:
            listing.status = ListingStatus.APPROVED
            listing.rejection_reason = None
            listing.approved_at = listing.approved_at or ref
        elif payload.status == ListingStatus.PAUSED:
            listing.status = ListingStatus.PAUSED

    db.refresh(listing)
    return AdminListingRow(
        id=listing.id,
        owner_id=listing.owner_id,
        owner_name=listing.owner.name if listing.owner else "-",
        owner_email=listing.owner.email if listing.owner else "-",
        type=listing.type,
        title=listing.title,
        locality=listing.locality,
        city=listing.city,
        vehicle_types=listing.vehicle_types,
        price_per_hour=listing.price_per_hour,
        bike_price_per_hour=listing.bike_price_per_hour,
        negotiable=listing.negotiable,
        capacity=listing.capacity,
        availability_mode=listing.availability_mode,
        status=listing.status,
        rejection_reason=listing.rejection_reason,
        approved_at=listing.approved_at,
        created_at=listing.created_at,
    )


def quote_listing(
    db: Session,
    listing_id: int,
    payload: ListingQuoteIn,
    now: datetime | None = None,
) -> ListingQuoteOut:
    """Compute a non-mutating price quote and fit check for *listing_id*."""
    ref = _now_utc(now)
    listing = get_listing_or_404(db, listing_id)
    cfg = load_fee_rules()

    if listing.type == ListingType.MANAGED_LOT:
        base_car_rate = int(cfg.first_hour_fee)
        eff_rate = effective_listing_hourly_rate(
            vehicle_type=payload.vehicle_type,
            price_per_hour=base_car_rate,
            bike_price_per_hour=None,
            bike_multiplier=cfg.bike_multiplier,
        )
        rules = cfg
        cap_rs = int(rules.daily_cap)
        if payload.vehicle_type == VehicleType.BIKE:
            cap_rs = int(Decimal(rules.daily_cap * cfg.bike_multiplier).to_integral_value())
        note = (
            f"Lot tariff (Rs {int(cfg.first_hour_fee)} first hr, "
            f"Rs {int(cfg.additional_hour_fee)} addl hr). Grace period {cfg.grace_minutes} min."
        )
    else:
        eff_rate = effective_listing_hourly_rate(
            vehicle_type=payload.vehicle_type,
            price_per_hour=listing.price_per_hour,
            bike_price_per_hour=listing.bike_price_per_hour,
        )
        scaled_cap = scaled_daily_cap_for_booking(listing, effective_rate=eff_rate)
        rules = build_marketplace_fee_rules(
            rate_snapshot=eff_rate,
            daily_cap_snapshot=scaled_cap,
            base_rules=cfg,
        )
        cap_rs = int(rules.daily_cap)
        note = (
            f"Rs {eff_rate}/hr (daily cap Rs {cap_rs}). "
            f"Grace period {cfg.grace_minutes} min; overstay surcharge 50% of hourly rate."
        )

    valid_duration = (
        payload.end > payload.start
        and timedelta(minutes=30) <= (payload.end - payload.start) <= timedelta(hours=24)
    )
    if payload.end > payload.start:
        breakdown = calculate_fee(
            entry=payload.start,
            exit=payload.end,
            booked_end=payload.end,
            vehicle_type=payload.vehicle_type,
            rules=rules,
        )
        est_total = breakdown.total
    else:
        est_total = 0

    fits = True
    friendly_reason: str | None = None
    if listing.status != ListingStatus.APPROVED:
        fits = False
        friendly_reason = "Listing is currently unavailable for booking."
    elif not _vehicle_allowed(listing, payload.vehicle_type):
        fits = False
        friendly_reason = f"Listing '{listing.title}' does not support {payload.vehicle_type.value}."
    elif not valid_duration:
        fits = False
        friendly_reason = "Booking duration must be between 30 minutes and 24 hours."
    else:
        fits_avail, _, avail_reason = window_fits_availability(listing, payload.start, payload.end)
        if not fits_avail:
            fits = False
            friendly_reason = avail_reason or "Requested time window is outside listing availability."
        else:
            stale_cutoff = ref - timedelta(minutes=15)
            bookings_by_slot: dict[int, list[Booking]] = {}
            for slot in listing.slots:
                bookings_by_slot[slot.id] = [
                    b
                    for b in slot.bookings
                    if b.status in (BookingStatus.RESERVED, BookingStatus.ACTIVE)
                    and not (b.status == BookingStatus.RESERVED and b.start_time <= stale_cutoff)
                ]
            free_slots, no_slot_reason = list_free_slots_for_listing(
                listing, bookings_by_slot, payload.start, payload.end, ref
            )
            if not free_slots:
                fits = False
                friendly_reason = (
                    no_slot_reason or "No free spots remain on this listing for the selected window."
                )

    return ListingQuoteOut(
        fits=fits,
        friendly_reason_if_not=friendly_reason,
        rate_per_hour=eff_rate,
        estimated_total=est_total,
        daily_cap=cap_rs,
        grace_minutes=cfg.grace_minutes,
        note=note,
    )


def mask_display_name(full_name: str | None) -> str:
    """Format user display name strictly as 'First L.' without email/phone."""
    parts = (full_name or "").strip().split()
    if len(parts) >= 2:
        return f"{parts[0]} {parts[-1][0].upper()}."
    if len(parts) == 1:
        return parts[0]
    return "Driver"


_mask_renter_name = mask_display_name


def get_owner_earnings(
    db: Session,
    user: User,
    now: datetime | None = None,
) -> OwnerEarningsOut:
    """Return marketplace earnings summary across caller's PRIVATE listings only."""
    ref = _now_utc(now)
    tz = _get_zone(settings.display_tz)

    private_listings = (
        db.query(Listing)
        .filter(
            Listing.owner_id == user.id,
            Listing.type == ListingType.PRIVATE,
        )
        .order_by(Listing.id.asc())
        .all()
    )
    by_listing_map: dict[int, dict[str, int | str]] = {
        lst.id: {
            "listing_id": lst.id,
            "title": lst.title,
            "gross": 0,
            "platform_fee": 0,
            "net": 0,
            "completed_count": 0,
        }
        for lst in private_listings
    }

    today_local = ref.astimezone(tz).date()
    day_keys = [(today_local - timedelta(days=offset)).isoformat() for offset in range(29, -1, -1)]
    by_day_map: dict[str, dict[str, int]] = {
        d: {"gross": 0, "platform_fee": 0, "net": 0} for d in day_keys
    }

    gross_total = 0
    fee_total = 0
    net_total = 0
    completed_count = 0

    if private_listings:
        listing_ids = list(by_listing_map.keys())
        rows = (
            db.query(Payment, Booking)
            .join(Booking, Payment.booking_id == Booking.id)
            .filter(
                Booking.listing_id.in_(listing_ids),
                Booking.status == BookingStatus.COMPLETED,
                Payment.status == PaymentStatus.COMPLETED,
            )
            .all()
        )
        for pay, bk in rows:
            p_gross = int(round(float(pay.amount)))
            p_fee = int(pay.platform_fee or 0)
            p_net = int(pay.owner_earning or 0)

            gross_total += p_gross
            fee_total += p_fee
            net_total += p_net
            completed_count += 1

            bucket = by_listing_map[bk.listing_id]
            bucket["gross"] = int(bucket["gross"]) + p_gross
            bucket["platform_fee"] = int(bucket["platform_fee"]) + p_fee
            bucket["net"] = int(bucket["net"]) + p_net
            bucket["completed_count"] = int(bucket["completed_count"]) + 1

            ts = pay.paid_at or bk.exit_time or bk.created_at
            d_iso = ts.astimezone(tz).date().isoformat()
            if d_iso in by_day_map:
                by_day_map[d_iso]["gross"] += p_gross
                by_day_map[d_iso]["platform_fee"] += p_fee
                by_day_map[d_iso]["net"] += p_net

    by_listing_out = [
        OwnerListingEarningOut(**vals)  # type: ignore[arg-type]
        for vals in sorted(
            by_listing_map.values(),
            key=lambda item: (-int(item["net"]), int(item["listing_id"])),
        )
    ]
    last_30_out = [
        OwnerDailyEarningOut(
            date=d,
            gross=by_day_map[d]["gross"],
            platform_fee=by_day_map[d]["platform_fee"],
            net=by_day_map[d]["net"],
        )
        for d in day_keys
    ]

    return OwnerEarningsOut(
        gross=gross_total,
        platform_fee=fee_total,
        net=net_total,
        completed_count=completed_count,
        by_listing=by_listing_out,
        last_30_days=last_30_out,
    )


def get_owner_listing_bookings(
    db: Session,
    user: User,
    *,
    status_filter: BookingStatus | None = None,
    limit: int = 50,
    listing_id: int | None = None,
) -> list[OwnerListingBookingOut]:
    """Return masked booking rows across caller's owned PRIVATE listings (with IDOR guard)."""
    query = (
        db.query(Booking)
        .join(Listing, Booking.listing_id == Listing.id)
        .options(
            selectinload(Booking.listing),
            selectinload(Booking.slot),
            selectinload(Booking.user),
        )
    )

    if listing_id is not None:
        target = db.query(Listing).filter(Listing.id == listing_id).first()
        if target is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Listing {listing_id} not found.",
            )
        if target.owner_id != user.id:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="You do not own this listing.",
            )
        if target.type != ListingType.PRIVATE:
            return []
        query = query.filter(Booking.listing_id == target.id)
    else:
        query = query.filter(
            Listing.owner_id == user.id,
            Listing.type == ListingType.PRIVATE,
        )

    if status_filter is not None:
        query = query.filter(Booking.status == status_filter)

    rows = (
        query.order_by(Booking.start_time.desc(), Booking.id.desc())
        .limit(max(1, min(int(limit), 200)))
        .all()
    )

    return [
        OwnerListingBookingOut(
            booking_id=b.id,
            listing_id=b.listing_id,  # type: ignore[arg-type]
            listing_title=b.listing.title if b.listing else "-",
            slot_label=b.slot.label if b.slot else str(b.slot_id),
            start_time=b.start_time,
            end_time=b.end_time,
            vehicle_type=b.vehicle_type,
            plate=b.vehicle_number,
            status=b.status,
            rate_snapshot=b.rate_snapshot,
            negotiated=b.negotiation_id is not None,
            renter_display=_mask_renter_name(b.user.name if b.user else None),
        )
        for b in rows
    ]
