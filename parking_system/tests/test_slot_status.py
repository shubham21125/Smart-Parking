"""
tests/test_slot_status.py — Unit tests for canonical get_slot_status (spec §7.1).

Covers all 4 precedence rules, boundary timestamps, 2-arg ORM invocation,
and timezone-awareness enforcement.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from backend.models import BookingStatus
from backend.schemas import SlotDisplayStatus
from backend.services.slot_status import get_slot_status


def _booking(status: BookingStatus, start_time: datetime) -> SimpleNamespace:
    return SimpleNamespace(status=status, start_time=start_time)


def _slot(
    is_maintenance: bool = False,
    cv_occupied: bool = False,
    bookings: list | None = None,
) -> SimpleNamespace:
    return SimpleNamespace(
        is_maintenance=is_maintenance,
        cv_occupied=cv_occupied,
        bookings=bookings if bookings is not None else [],
    )


# ---------------------------------------------------------------------------
# Rule 1: MAINTENANCE
# ---------------------------------------------------------------------------

def test_precedence_1_maintenance_overrides_occupied_and_reserved():
    now = datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc)
    bookings = [
        _booking(BookingStatus.ACTIVE, now - timedelta(minutes=10)),
        _booking(BookingStatus.RESERVED, now + timedelta(minutes=5)),
    ]
    slot = _slot(is_maintenance=True, cv_occupied=True, bookings=bookings)

    assert get_slot_status(slot, now) == SlotDisplayStatus.MAINTENANCE


# ---------------------------------------------------------------------------
# Rule 2: OCCUPIED (cv_occupied OR ACTIVE booking)
# ---------------------------------------------------------------------------

def test_precedence_2_cv_occupied_overrides_reserved():
    now = datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc)
    bookings = [_booking(BookingStatus.RESERVED, now + timedelta(minutes=5))]
    slot = _slot(is_maintenance=False, cv_occupied=True, bookings=bookings)

    assert get_slot_status(slot, now) == SlotDisplayStatus.OCCUPIED


def test_precedence_2_active_booking_overrides_vacant_cv_and_reserved():
    now = datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc)
    bookings = [
        _booking(BookingStatus.ACTIVE, now - timedelta(minutes=30)),
        _booking(BookingStatus.RESERVED, now + timedelta(minutes=5)),
    ]
    slot = _slot(is_maintenance=False, cv_occupied=False, bookings=bookings)

    assert get_slot_status(slot, now) == SlotDisplayStatus.OCCUPIED


# ---------------------------------------------------------------------------
# Rule 3: RESERVED (grace window or starts within next 15 min)
# ---------------------------------------------------------------------------

def test_precedence_3_reserved_inside_grace_window():
    now = datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc)
    # Started 14 min 59 s ago -> still inside [start, start + 15 min)
    bookings = [_booking(BookingStatus.RESERVED, now - timedelta(minutes=14, seconds=59))]
    slot = _slot(bookings=bookings)

    assert get_slot_status(slot, now) == SlotDisplayStatus.RESERVED


def test_precedence_3_reserved_at_exact_grace_end_is_vacant():
    now = datetime(2026, 11, 29, 10, 15, tzinfo=timezone.utc)
    # Started exactly 15 min ago -> half-open [start, start+15) excludes right endpoint
    bookings = [_booking(BookingStatus.RESERVED, datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc))]
    slot = _slot(bookings=bookings)

    assert get_slot_status(slot, now) == SlotDisplayStatus.VACANT


def test_precedence_3_reserved_starts_within_next_15_min():
    now = datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc)
    # Exactly 15 min ahead -> still RESERVED
    bookings = [_booking(BookingStatus.RESERVED, now + timedelta(minutes=15))]
    slot = _slot(bookings=bookings)

    assert get_slot_status(slot, now) == SlotDisplayStatus.RESERVED


def test_precedence_3_future_reserved_beyond_15_min_is_vacant():
    now = datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc)
    bookings = [_booking(BookingStatus.RESERVED, now + timedelta(minutes=15, seconds=1))]
    slot = _slot(bookings=bookings)

    assert get_slot_status(slot, now) == SlotDisplayStatus.VACANT


def test_non_active_non_reserved_bookings_do_not_occupy_or_reserve():
    now = datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc)
    bookings = [
        _booking(BookingStatus.CANCELLED, now + timedelta(minutes=2)),
        _booking(BookingStatus.EXPIRED, now - timedelta(minutes=5)),
        _booking(BookingStatus.COMPLETED, now - timedelta(minutes=10)),
    ]
    slot = _slot(bookings=bookings)

    assert get_slot_status(slot, now) == SlotDisplayStatus.VACANT


# ---------------------------------------------------------------------------
# Rule 4: VACANT & Timezone safety
# ---------------------------------------------------------------------------

def test_precedence_4_vacant():
    now = datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc)
    slot = _slot()
    assert get_slot_status(slot, now) == SlotDisplayStatus.VACANT


def test_naive_datetime_rejected():
    naive_now = datetime(2026, 11, 29, 10, 0)
    slot = _slot()
    with pytest.raises(ValueError, match="timezone-aware"):
        get_slot_status(slot, naive_now)
