"""
Single canonical get_slot_status function (SPEC §7.1 + SPEC V3 §2a + Amendment A §A3).

Precedence (first match wins):
  1. MAINTENANCE   – slot.is_maintenance is True
  2. UNAVAILABLE   – parent listing is not APPROVED / is PAUSED / outside availability intervals
  3. OCCUPIED      – slot.cv_occupied OR any booking has status ACTIVE
  4. RESERVED      – a RESERVED booking's grace window [start, start+15min)
                     contains now, OR start_time is within the next 15 min
  5. VACANT        – none of the above

All endpoints and UI pages must call this function. Never duplicate the logic.
"""
from __future__ import annotations

from datetime import datetime, timedelta
from typing import TYPE_CHECKING

from backend.models import ListingStatus
from backend.schemas import SlotDisplayStatus
from backend.services.availability import (
    availability_intervals,
    is_listing_active_for_booking,
    window_fits_availability,
)

if TYPE_CHECKING:
    from backend.models import Booking, Listing, Slot

_GRACE = timedelta(minutes=15)


def get_slot_status(
    slot: "Slot",
    now: datetime,
    bookings: list["Booking"] | None = None,
    *,
    listing: "Listing | None" = None,
    window_end: datetime | None = None,
) -> SlotDisplayStatus:
    """
    Compute the display status for *slot* at *now* (or across [*now*, *window_end*]).

    Args:
        slot:       ORM Slot (or test SimpleNamespace) instance.
        now:        Current UTC-aware datetime (or requested window start).
        bookings:   Pre-fetched ACTIVE/RESERVED bookings for this slot.
        listing:    Optional parent Listing override (defaults to ``slot.listing``).
        window_end: Optional end of a requested booking/search window. When provided,
                    checks full-window coverage and min/max duration bounds.
    """
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")

    if window_end is not None and (window_end.tzinfo is None or window_end.utcoffset() is None):
        raise ValueError("window_end must be timezone-aware.")

    if bookings is None:
        raw = getattr(slot, "bookings", None)
        bookings = list(raw) if isinstance(raw, (list, tuple)) else []

    def _status_str(booking: "Booking") -> str:
        st_val = booking.status
        return st_val.value if hasattr(st_val, "value") else str(st_val)

    # Rule 1: MAINTENANCE takes top precedence
    if slot.is_maintenance:
        return SlotDisplayStatus.MAINTENANCE

    # Rule 2: UNAVAILABLE (listing status or outside owner availability)
    parent_listing = listing if listing is not None else getattr(slot, "listing", None)
    if parent_listing is not None and isinstance(
        getattr(parent_listing, "status", None), (ListingStatus, str)
    ):
        if window_end is not None:
            fits, _, _ = window_fits_availability(parent_listing, now, window_end)
            if not fits:
                return SlotDisplayStatus.UNAVAILABLE
        else:
            active_ok, _ = is_listing_active_for_booking(parent_listing)
            if not active_ok:
                return SlotDisplayStatus.UNAVAILABLE
            probe_end = now + timedelta(seconds=1)
            intervals = availability_intervals(parent_listing, now, probe_end)
            if not any(iv_start <= now and probe_end <= iv_end for iv_start, iv_end in intervals):
                return SlotDisplayStatus.UNAVAILABLE

    # Rule 3: OCCUPIED (by CV or any ACTIVE booking)
    has_active = any(_status_str(b) == "ACTIVE" for b in bookings)
    if slot.cv_occupied or has_active:
        return SlotDisplayStatus.OCCUPIED

    # Rule 4: RESERVED
    for booking in bookings:
        if _status_str(booking) != "RESERVED":
            continue
        st = booking.start_time
        if st.tzinfo is None or st.utcoffset() is None:
            raise ValueError("booking.start_time must be timezone-aware.")
        # Condition A: now is inside the grace window [start_time, start_time+15min)
        in_grace = st <= now < st + _GRACE
        # Condition B: booking starts within the next 15 minutes
        starts_soon = now <= st <= now + _GRACE
        if in_grace or starts_soon:
            return SlotDisplayStatus.RESERVED

    # Rule 5: VACANT
    return SlotDisplayStatus.VACANT
