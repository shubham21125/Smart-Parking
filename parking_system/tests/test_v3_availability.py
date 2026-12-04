"""
tests/test_v3_availability.py — Unit & API tests for Amendment A availability engine
and get_slot_status UNAVAILABLE precedence (SPEC V3 N1a + Amendment A §A8).
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from backend.models import AvailabilityMode, BookingStatus, ListingStatus, ListingType
from backend.schemas import SlotDisplayStatus
from backend.services.availability import (
    availability_intervals,
    validate_dated_windows,
    validate_weekly_rules,
    window_fits_availability,
)
from backend.services.slot_status import get_slot_status


def _listing(**overrides) -> SimpleNamespace:
    defaults = dict(
        id=10,
        type=ListingType.PRIVATE,
        status=ListingStatus.APPROVED,
        tz="Asia/Kolkata",
        availability_mode=AvailabilityMode.ALWAYS,
        available_from_utc=datetime(2026, 1, 1, 0, 0, tzinfo=timezone.utc),
        available_until_utc=None,
        min_booking_minutes=30,
        max_booking_minutes=1440,
        availability_rules=[],
        availability_windows=[],
        availability_blocks=[],
    )
    defaults.update(overrides)
    return SimpleNamespace(**defaults)


def _rule(weekday: int, start_time: str, end_time: str) -> SimpleNamespace:
    return SimpleNamespace(weekday=weekday, start_time=start_time, end_time=end_time)


def _span(start_utc: datetime, end_utc: datetime) -> SimpleNamespace:
    return SimpleNamespace(start_utc=start_utc, end_utc=end_utc)


def test_always_mode_and_validity_bounds():
    start_bound = datetime(2026, 12, 10, 6, 0, tzinfo=timezone.utc)
    end_bound = datetime(2026, 12, 12, 18, 0, tzinfo=timezone.utc)
    lst = _listing(
        availability_mode=AvailabilityMode.ALWAYS,
        available_from_utc=start_bound,
        available_until_utc=end_bound,
    )
    ivs = availability_intervals(
        lst,
        datetime(2026, 12, 9, 0, 0, tzinfo=timezone.utc),
        datetime(2026, 12, 15, 0, 0, tzinfo=timezone.utc),
    )
    assert ivs == [(start_bound, end_bound)]

    # Before available_from -> rejected
    fits_early, _, _ = window_fits_availability(
        lst,
        datetime(2026, 12, 10, 5, 30, tzinfo=timezone.utc),
        datetime(2026, 12, 10, 7, 0, tzinfo=timezone.utc),
    )
    assert fits_early is False

    # Inside bounds -> accepted
    fits_ok, avail_until, _ = window_fits_availability(
        lst,
        datetime(2026, 12, 11, 10, 0, tzinfo=timezone.utc),
        datetime(2026, 12, 11, 12, 0, tzinfo=timezone.utc),
    )
    assert fits_ok is True
    assert avail_until == end_bound


def test_weekly_office_hours_and_touching_window_merge():
    # Mon (0): 09:00-12:00 + 12:00-18:00 in Asia/Kolkata (+05:30)
    # 2026-12-07 is Monday
    rules = [_rule(0, "09:00", "12:00"), _rule(0, "12:00", "18:00")]
    validate_weekly_rules(rules)  # touching windows must NOT overlap-fail
    lst = _listing(
        availability_mode=AvailabilityMode.SCHEDULED,
        tz="Asia/Kolkata",
        availability_rules=rules,
    )
    # 11:00..13:00 IST == 05:30..07:30 UTC crosses the 12:00 seam seamlessly
    fits, avail_until, reason = window_fits_availability(
        lst,
        datetime(2026, 12, 7, 5, 30, tzinfo=timezone.utc),
        datetime(2026, 12, 7, 7, 30, tzinfo=timezone.utc),
    )
    assert fits is True, reason
    assert avail_until == datetime(2026, 12, 7, 12, 30, tzinfo=timezone.utc)  # 18:00 IST


def test_overnight_across_midnight_and_week_boundary_and_24_00():
    # Sunday (6) 20:00-08:00 spills into Monday morning; Sat (5) 00:00-24:00 is all Saturday.
    rules = [_rule(5, "00:00", "24:00"), _rule(6, "20:00", "08:00")]
    validate_weekly_rules(rules)
    lst = _listing(
        availability_mode=AvailabilityMode.SCHEDULED,
        tz="UTC",
        availability_rules=rules,
    )
    # Saturday 2026-12-05 22:00..23:30 UTC (fits 00:00-24:00)
    ok_sat, _, _ = window_fits_availability(
        lst,
        datetime(2026, 12, 5, 22, 0, tzinfo=timezone.utc),
        datetime(2026, 12, 6, 0, 0, tzinfo=timezone.utc),
    )
    assert ok_sat is True

    # Sunday 2026-12-06 23:00 -> Monday 2026-12-07 02:00 UTC (crosses week boundary Sun -> Mon)
    ok_wrap, _, _ = window_fits_availability(
        lst,
        datetime(2026, 12, 6, 23, 0, tzinfo=timezone.utc),
        datetime(2026, 12, 7, 2, 0, tzinfo=timezone.utc),
    )
    assert ok_wrap is True

    # Monday 2026-12-07 07:30 -> 08:30 exceeds 08:00 end -> rejected
    bad_wrap, _, _ = window_fits_availability(
        lst,
        datetime(2026, 12, 7, 7, 30, tzinfo=timezone.utc),
        datetime(2026, 12, 7, 8, 30, tzinfo=timezone.utc),
    )
    assert bad_wrap is False


def test_dated_window_outside_weekly_hours_and_block_splits_interval():
    # Mon 09:00-18:00 UTC, plus Sun 2026-12-13 dated window 10:00-14:00 UTC,
    # minus Mon block 12:00-13:00 UTC.
    lst = _listing(
        availability_mode=AvailabilityMode.SCHEDULED,
        tz="UTC",
        availability_rules=[_rule(0, "09:00", "18:00")],
        availability_windows=[
            _span(
                datetime(2026, 12, 13, 10, 0, tzinfo=timezone.utc),
                datetime(2026, 12, 13, 14, 0, tzinfo=timezone.utc),
            )
        ],
        availability_blocks=[
            _span(
                datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc),
                datetime(2026, 12, 7, 13, 0, tzinfo=timezone.utc),
            )
        ],
    )
    ivs = availability_intervals(
        lst,
        datetime(2026, 12, 7, 0, 0, tzinfo=timezone.utc),
        datetime(2026, 12, 14, 0, 0, tzinfo=timezone.utc),
    )
    assert (datetime(2026, 12, 7, 9, 0, tzinfo=timezone.utc), datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)) in ivs
    assert (datetime(2026, 12, 7, 13, 0, tzinfo=timezone.utc), datetime(2026, 12, 7, 18, 0, tzinfo=timezone.utc)) in ivs
    assert (datetime(2026, 12, 13, 10, 0, tzinfo=timezone.utc), datetime(2026, 12, 13, 14, 0, tzinfo=timezone.utc)) in ivs

    # Spanning across the block fails; fitting either split half succeeds
    span_block, _, _ = window_fits_availability(
        lst,
        datetime(2026, 12, 7, 11, 30, tzinfo=timezone.utc),
        datetime(2026, 12, 7, 13, 30, tzinfo=timezone.utc),
    )
    assert span_block is False

    dated_ok, _, _ = window_fits_availability(
        lst,
        datetime(2026, 12, 13, 11, 0, tzinfo=timezone.utc),
        datetime(2026, 12, 13, 13, 0, tzinfo=timezone.utc),
    )
    assert dated_ok is True


def test_min_and_max_booking_minutes_enforcement():
    lst = _listing(
        availability_mode=AvailabilityMode.ALWAYS,
        min_booking_minutes=60,
        max_booking_minutes=180,
    )
    s = datetime(2026, 12, 8, 10, 0, tzinfo=timezone.utc)
    too_short, _, reason_short = window_fits_availability(lst, s, s + timedelta(minutes=45))
    too_long, _, reason_long = window_fits_availability(lst, s, s + timedelta(hours=4))
    just_right, _, _ = window_fits_availability(lst, s, s + timedelta(hours=2))

    assert too_short is False and "60 minutes" in (reason_short or "")
    assert too_long is False and "180 minutes" in (reason_long or "")
    assert just_right is True


def test_weekly_rule_and_window_validation_rejections():
    # Equal start & end rejected (use ALWAYS for 24/7)
    with pytest.raises(HTTPException) as e_eq:
        validate_weekly_rules([_rule(1, "09:00", "09:00")])
    assert e_eq.value.status_code == 422

    # Same-day overlapping rules rejected
    with pytest.raises(HTTPException) as e_ov1:
        validate_weekly_rules([_rule(2, "09:00", "13:00"), _rule(2, "12:00", "15:00")])
    assert e_ov1.value.status_code == 422

    # Overnight spillover across week wrap (Sun 22:00-06:00 collides with Mon 05:00-09:00)
    with pytest.raises(HTTPException) as e_wrap:
        validate_weekly_rules([_rule(6, "22:00", "06:00"), _rule(0, "05:00", "09:00")])
    assert e_wrap.value.status_code == 422

    # > 14 rules rejected
    with pytest.raises(HTTPException) as e_cnt:
        validate_weekly_rules([_rule(i % 7, f"{(i // 7) * 2:02d}:00", f"{(i // 7) * 2 + 1:02d}:00") for i in range(15)])
    assert e_cnt.value.status_code == 422

    # Dated windows > 31 days rejected
    now = datetime(2026, 12, 1, 0, 0, tzinfo=timezone.utc)
    with pytest.raises(HTTPException) as e_win:
        validate_dated_windows([_span(now, now + timedelta(days=32))], now)
    assert e_win.value.status_code == 422


def test_dst_transitions_america_new_york_nov2026_and_mar2027():
    # Fall Back: Sunday 2026-11-01 (-04:00 EDT -> -05:00 EST at 02:00 local == 06:00Z).
    # Sun all-day rule 00:00..24:00 must span exactly 25 hours in UTC.
    lst_all_sun = _listing(
        availability_mode=AvailabilityMode.SCHEDULED,
        tz="America/New_York",
        availability_rules=[_rule(6, "00:00", "24:00")],
    )
    fall_ivs = availability_intervals(
        lst_all_sun,
        datetime(2026, 11, 1, 0, 0, tzinfo=timezone.utc),
        datetime(2026, 11, 2, 12, 0, tzinfo=timezone.utc),
    )
    assert len(fall_ivs) == 1
    assert fall_ivs[0][0] == datetime(2026, 11, 1, 4, 0, tzinfo=timezone.utc)
    assert fall_ivs[0][1] == datetime(2026, 11, 2, 5, 0, tzinfo=timezone.utc)
    assert (fall_ivs[0][1] - fall_ivs[0][0]) == timedelta(hours=25)

    # Spring Forward surrounding week (Mon 2027-03-08 is normal 24h EST;
    # actual Spring Forward in America/New_York is Sunday 2027-03-14: -05:00 -> -04:00 at 07:00Z).
    lst_mon_only = _listing(
        availability_mode=AvailabilityMode.SCHEDULED,
        tz="America/New_York",
        availability_rules=[_rule(0, "00:00", "24:00")],
    )
    mon_ivs = availability_intervals(
        lst_mon_only,
        datetime(2027, 3, 8, 0, 0, tzinfo=timezone.utc),
        datetime(2027, 3, 9, 12, 0, tzinfo=timezone.utc),
    )
    assert len(mon_ivs) == 1
    assert (mon_ivs[0][1] - mon_ivs[0][0]) == timedelta(hours=24)

    spring_ivs = availability_intervals(
        lst_all_sun,
        datetime(2027, 3, 14, 0, 0, tzinfo=timezone.utc),
        datetime(2027, 3, 15, 12, 0, tzinfo=timezone.utc),
    )
    assert len(spring_ivs) == 1
    assert spring_ivs[0][0] == datetime(2027, 3, 14, 5, 0, tzinfo=timezone.utc)
    assert spring_ivs[0][1] == datetime(2027, 3, 15, 4, 0, tzinfo=timezone.utc)
    assert (spring_ivs[0][1] - spring_ivs[0][0]) == timedelta(hours=23)

    # Gap wall times on Spring Forward Sunday (e.g. 02:30 -> 05:00 jumps to 03:00 EDT == 07:00Z..09:00Z = 2h)
    lst_gap = _listing(
        availability_mode=AvailabilityMode.SCHEDULED,
        tz="America/New_York",
        availability_rules=[_rule(6, "02:30", "05:00")],
    )
    gap_ivs = availability_intervals(
        lst_gap,
        datetime(2027, 3, 14, 4, 0, tzinfo=timezone.utc),
        datetime(2027, 3, 14, 12, 0, tzinfo=timezone.utc),
    )
    assert gap_ivs == [
        (datetime(2027, 3, 14, 7, 0, tzinfo=timezone.utc), datetime(2027, 3, 14, 9, 0, tzinfo=timezone.utc))
    ]


def test_get_slot_status_unavailable_precedence():
    now = datetime(2026, 12, 7, 10, 0, tzinfo=timezone.utc)  # Monday
    active_booking = SimpleNamespace(status=BookingStatus.ACTIVE, start_time=now - timedelta(minutes=10))

    # Paused listing -> UNAVAILABLE even if booking/CV would otherwise be OCCUPIED
    paused_listing = _listing(status=ListingStatus.PAUSED)
    slot_paused_occ = SimpleNamespace(
        is_maintenance=False, cv_occupied=True, bookings=[active_booking], listing=paused_listing
    )
    assert get_slot_status(slot_paused_occ, now) == SlotDisplayStatus.UNAVAILABLE

    # Pending listing -> UNAVAILABLE
    pending_slot = SimpleNamespace(
        is_maintenance=False, cv_occupied=False, bookings=[], listing=_listing(status=ListingStatus.PENDING)
    )
    assert get_slot_status(pending_slot, now) == SlotDisplayStatus.UNAVAILABLE

    # MAINTENANCE strictly outranks UNAVAILABLE
    maint_paused = SimpleNamespace(
        is_maintenance=True, cv_occupied=False, bookings=[], listing=paused_listing
    )
    assert get_slot_status(maint_paused, now) == SlotDisplayStatus.MAINTENANCE

    # Scheduled listing outside window -> UNAVAILABLE; inside window -> VACANT
    sched = _listing(
        availability_mode=AvailabilityMode.SCHEDULED,
        tz="UTC",
        availability_rules=[_rule(0, "14:00", "18:00")],
    )
    slot_sched = SimpleNamespace(is_maintenance=False, cv_occupied=False, bookings=[], listing=sched)
    assert get_slot_status(slot_sched, datetime(2026, 12, 7, 10, 0, tzinfo=timezone.utc)) == SlotDisplayStatus.UNAVAILABLE
    assert get_slot_status(slot_sched, datetime(2026, 12, 7, 15, 0, tzinfo=timezone.utc)) == SlotDisplayStatus.VACANT
