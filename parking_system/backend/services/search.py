"""
Nearest-spot search engine & in-memory rate limiter (SPEC V3 §5 + Amendment A §A5).

Zero PII logging or database writes occur on search: coordinates stay strictly in
request memory, active/reserved bookings are batched without historical scans, and
qualification reuses the exact same canonical availability, rate, and CV rules as
POST /bookings.
"""
from __future__ import annotations

import math
import os
import threading
import time
from collections import defaultdict, deque
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, status
from sqlalchemy.orm import Session, selectinload

from backend.config import settings
from backend.models import (
    AvailabilityMode,
    Booking,
    BookingStatus,
    Listing,
    ListingStatus,
    ListingType,
    Slot,
    VehicleType,
)
from backend.schemas import (
    ListingSearchIn,
    ListingSearchItemOut,
    ListingSearchOut,
    SearchMode,
    SearchSort,
    SlotDisplayStatus,
)
from backend.services.availability import window_fits_availability
from backend.services.booking import _vehicle_allowed
from backend.services.fee_engine import effective_listing_hourly_rate
from backend.services.geo import (
    bounding_box,
    haversine_distance_m,
    round_public_coord,
    walk_minutes_approx,
)
from backend.services.slot_status import get_slot_status

_GRACE = timedelta(minutes=15)
_PAST_TOLERANCE = timedelta(minutes=1)
_MIN_DURATION = timedelta(minutes=30)
_MAX_DURATION = timedelta(hours=24)

_RATE_LOCK = threading.Lock()
_RATE_BUCKETS: dict[str, deque[float]] = defaultdict(deque)
_RATE_WINDOW_SEC = 60.0


def reset_search_rate_limiter() -> None:
    """Clear in-memory rate-limit counters (used cleanly by test fixtures)."""
    with _RATE_LOCK:
        _RATE_BUCKETS.clear()


def _current_rate_limit() -> int:
    raw = os.getenv("SEARCH_RATE_LIMIT_PER_MIN")
    if raw is not None and raw.strip():
        try:
            return max(1, int(raw))
        except ValueError:
            pass
    return max(1, int(settings.search_rate_limit_per_min))


def enforce_search_rate_limit(client_key: str) -> None:
    """Allow at most *SEARCH_RATE_LIMIT_PER_MIN* searches per 60 s per client."""
    limit = _current_rate_limit()
    now_mono = time.monotonic()
    cutoff = now_mono - _RATE_WINDOW_SEC

    with _RATE_LOCK:
        bucket = _RATE_BUCKETS[client_key]
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= limit:
            retry_after = max(1, int(math.ceil(_RATE_WINDOW_SEC - (now_mono - bucket[0]))))
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=(
                    f"Too many parking searches from this client. "
                    f"Please wait {retry_after} seconds and try again."
                ),
                headers={"Retry-After": str(retry_after)},
            )
        bucket.append(now_mono)


def resolve_search_window(
    payload: ListingSearchIn,
    now: datetime | None = None,
) -> tuple[datetime, datetime, datetime]:
    """Validate and resolve `(search_start, search_end, ref_now)` in UTC."""
    ref = now.astimezone(timezone.utc) if now is not None else datetime.now(timezone.utc)

    if payload.mode == SearchMode.NOW:
        search_start = payload.start if payload.start is not None else ref
        search_end = (
            payload.end if payload.end is not None else (search_start + timedelta(hours=2))
        )
    else:
        if payload.start is None or payload.end is None:
            raise HTTPException(
                status_code=422,
                detail="'start' and 'end' are required when search mode is 'window'.",
            )
        search_start = payload.start
        search_end = payload.end

    if search_start < ref - _PAST_TOLERANCE:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Search start time cannot be more than 1 minute in the past.",
        )
    if search_end <= search_start:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Search end time must be after start time.",
        )

    dur = search_end - search_start
    if dur < _MIN_DURATION or dur > _MAX_DURATION:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Search duration must be between 30 minutes and 24 hours.",
        )

    return search_start, search_end, ref


def _load_active_bookings_by_slot(
    db: Session,
    listing_ids: list[int],
    ref: datetime,
) -> dict[int, list[Booking]]:
    if not listing_ids:
        return {}
    rows = (
        db.query(Booking)
        .filter(
            Booking.listing_id.in_(listing_ids),
            Booking.status.in_([BookingStatus.RESERVED, BookingStatus.ACTIVE]),
        )
        .all()
    )
    stale_cutoff = ref - _GRACE
    by_slot: dict[int, list[Booking]] = defaultdict(list)
    for b in rows:
        # Match expire_stale_bookings parity without mutating DB on read-only search
        if b.status == BookingStatus.RESERVED and b.start_time <= stale_cutoff:
            continue
        by_slot[b.slot_id].append(b)
    return by_slot


def _evaluate_listing_candidate(
    listing: Listing,
    bookings_by_slot: dict[int, list[Booking]],
    *,
    payload: ListingSearchIn,
    search_start: datetime,
    search_end: datetime,
    ref: datetime,
    exclude_ids: set[int],
) -> tuple[ListingSearchItemOut | None, float]:
    """
    Evaluate whether *listing* qualifies for the requested search criteria.
    Returns `(SearchItem | None, raw_distance_m)`.
    """
    if listing.id in exclude_ids:
        return None, 0.0

    # Strict vehicle type check matching booking service
    vtype_val = VehicleType(payload.vehicle_type.value)
    if not _vehicle_allowed(listing, vtype_val):
        return None, 0.0

    eff_price = effective_listing_hourly_rate(
        vehicle_type=vtype_val,
        price_per_hour=listing.price_per_hour,
        bike_price_per_hour=listing.bike_price_per_hour,
    )
    if payload.max_price_per_hour is not None and eff_price > payload.max_price_per_hour:
        return None, 0.0

    fits, iv_end, _ = window_fits_availability(listing, search_start, search_end)
    if not fits:
        return None, 0.0

    is_managed = listing.type == ListingType.MANAGED_LOT
    check_cv_now = is_managed and search_start <= ref + _GRACE

    free_slots = 0
    for slot in listing.slots:
        if slot.is_maintenance:
            continue
        relevant = bookings_by_slot.get(slot.id, [])
        if check_cv_now:
            st_now = get_slot_status(slot, ref, relevant, listing=listing)
            if st_now == SlotDisplayStatus.OCCUPIED:
                continue
        has_overlap = any(
            existing.start_time < search_end and existing.end_time > search_start
            for existing in relevant
        )
        if has_overlap:
            continue
        free_slots += 1

    if free_slots < 1:
        return None, 0.0

    raw_dist_m = haversine_distance_m(
        payload.lat,
        payload.lng,
        float(listing.lat),
        float(listing.lng),
    )
    rounded_dist_m = int(round(raw_dist_m))

    # Avoid emitting an artificial +31d cap for unbounded 24/7 spots
    available_until = iv_end
    if (
        available_until is not None
        and listing.available_until_utc is None
        and (listing.type == ListingType.MANAGED_LOT or listing.availability_mode == AvailabilityMode.ALWAYS)
        and available_until >= search_end + timedelta(days=30, hours=23)
    ):
        available_until = None

    item = ListingSearchItemOut(
        id=listing.id,
        type=listing.type,
        title=listing.title,
        locality=listing.locality,
        city=listing.city,
        lat=round_public_coord(listing.lat),
        lng=round_public_coord(listing.lng),
        distance_m=rounded_dist_m,
        walk_minutes_approx=walk_minutes_approx(raw_dist_m),
        price_per_hour=eff_price,
        daily_cap=listing.daily_cap,
        vehicle_types=listing.vehicle_types,
        negotiable=bool(listing.negotiable),
        free_slots_in_window=free_slots,
        capacity=listing.capacity,
        available_until=available_until,
    )
    return item, raw_dist_m


def _listing_search_query(db: Session):
    return db.query(Listing).options(
        selectinload(Listing.slots),
        selectinload(Listing.availability_rules),
        selectinload(Listing.availability_windows),
        selectinload(Listing.availability_blocks),
    )


def search_listings(
    db: Session,
    payload: ListingSearchIn,
    now: datetime | None = None,
) -> ListingSearchOut:
    """
    Search APPROVED parking listings near `(payload.lat, payload.lng)` within `radius_km`,
    returning sorted results plus up to 5 `nearest_outside_radius` suggestions when empty.
    """
    search_start, search_end, ref = resolve_search_window(payload, now=now)
    exclude_ids = set(payload.exclude_listing_ids or [])
    radius_m = float(payload.radius_km) * 1000.0

    min_lat, max_lat, min_lng, max_lng = bounding_box(
        payload.lat, payload.lng, payload.radius_km
    )

    q_bbox = _listing_search_query(db).filter(
        Listing.status == ListingStatus.APPROVED,
        Listing.lat >= min_lat,
        Listing.lat <= max_lat,
    )
    if min_lng >= -180.0 and max_lng <= 180.0:
        q_bbox = q_bbox.filter(Listing.lng >= min_lng, Listing.lng <= max_lng)

    bbox_candidates = q_bbox.all()
    if exclude_ids:
        bbox_candidates = [c for c in bbox_candidates if c.id not in exclude_ids]

    bookings_map = _load_active_bookings_by_slot(
        db, [c.id for c in bbox_candidates], ref
    )

    in_radius: list[tuple[float, ListingSearchItemOut]] = []
    outside_pairs: list[tuple[float, ListingSearchItemOut]] = []
    checked_ids: set[int] = set()
    for cand in bbox_candidates:
        checked_ids.add(cand.id)
        item, raw_dist_m = _evaluate_listing_candidate(
            cand,
            bookings_map,
            payload=payload,
            search_start=search_start,
            search_end=search_end,
            ref=ref,
            exclude_ids=exclude_ids,
        )
        if item is not None:
            if raw_dist_m <= radius_m:
                in_radius.append((raw_dist_m, item))
            else:
                outside_pairs.append((raw_dist_m, item))

    if payload.sort == SearchSort.PRICE:
        in_radius.sort(key=lambda pair: (pair[1].price_per_hour, pair[0], pair[1].id))
    else:
        in_radius.sort(key=lambda pair: (pair[0], pair[1].price_per_hour, pair[1].id))

    limited_items = [pair[1] for pair in in_radius[: payload.limit]]

    nearest_outside: list[ListingSearchItemOut] = []
    if not limited_items:
        outer_query = _listing_search_query(db).filter(
            Listing.status == ListingStatus.APPROVED
        )
        skip_ids = checked_ids | exclude_ids
        outer_candidates = [c for c in outer_query.all() if c.id not in skip_ids]
        outer_bookings = _load_active_bookings_by_slot(
            db, [c.id for c in outer_candidates], ref
        )
        for cand in outer_candidates:
            item, raw_dist_m = _evaluate_listing_candidate(
                cand,
                outer_bookings,
                payload=payload,
                search_start=search_start,
                search_end=search_end,
                ref=ref,
                exclude_ids=exclude_ids,
            )
            if item is not None:
                outside_pairs.append((raw_dist_m, item))
        outside_pairs.sort(key=lambda pair: (pair[0], pair[1].price_per_hour, pair[1].id))
        nearest_outside = [pair[1] for pair in outside_pairs[:5]]

    return ListingSearchOut(
        mode=payload.mode,
        search_start=search_start,
        search_end=search_end,
        radius_km=float(payload.radius_km),
        total=len(in_radius),
        results=limited_items,
        nearest_outside_radius=nearest_outside,
    )
