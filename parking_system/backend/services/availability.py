"""
Single canonical owner-availability engine (SPEC V3 §2a + Amendment A §A1–A5).

Every component that checks whether a listing is bookable at a time window
— get_slot_status (UNAVAILABLE), POST /listings/search, POST /bookings,
availability endpoints, and negotiation start/acceptance — MUST call
`availability_intervals()` or `window_fits_availability()` from here.
"""
from __future__ import annotations

import re
from datetime import date, datetime, timedelta, timezone
from typing import Iterable, Sequence
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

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
)

_HHMM_RE = re.compile(r"^(?:([01]\d|2[0-3]):([0-5]\d)|24:00)$")
_MAX_WEEKLY_RULES = 14
_MAX_ACTIVE_WINDOWS = 20
_MIN_WINDOW_TD = timedelta(minutes=30)
_MAX_WINDOW_TD = timedelta(days=31)
_WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


def _ensure_utc(dt: datetime, field: str = "datetime") -> datetime:
    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ValueError(f"{field} must be timezone-aware.")
    return dt.astimezone(timezone.utc)


def _get_zone(tz_name: str | None) -> ZoneInfo:
    name = (tz_name or settings.display_tz or "Asia/Kolkata").strip()
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError as exc:
        raise HTTPException(
            status_code=422,
            detail=f"Unknown timezone '{name}'.",
        ) from exc


def parse_hhmm(value: str, *, allow_24: bool = False) -> tuple[int, int]:
    """Parse 'HH:MM' (and optional '24:00') into (hour, minute)."""
    text = str(value or "").strip()
    match = _HHMM_RE.fullmatch(text)
    if not match:
        raise ValueError(f"Invalid time '{value}'. Expected HH:MM (or 24:00 for end_time).")
    if text == "24:00":
        if not allow_24:
            raise ValueError("start_time cannot be '24:00'.")
        return 24, 0
    return int(match.group(1)), int(match.group(2))


def _local_boundary_to_utc(target_date: date, hour: int, minute: int, tz: ZoneInfo) -> datetime:
    """
    Convert a local wall clock boundary on *target_date* in *tz* to UTC.

    - Handles '24:00' as midnight (00:00) on ``target_date + 1 day``.
    - Handles Fall Back ambiguous hours deterministically (first occurrence, fold=0).
    - Handles Spring Forward gap hours (e.g. 02:30 in America/New_York on jump day)
      by snapping cleanly to the transition instant when local time >= requested wall time.
    """
    if hour == 24 and minute == 0:
        target_date = target_date + timedelta(days=1)
        hour = 0

    naive = datetime(target_date.year, target_date.month, target_date.day, hour, minute)
    dt_fold0 = naive.replace(tzinfo=tz, fold=0)
    utc0 = dt_fold0.astimezone(timezone.utc)
    rt0 = utc0.astimezone(tz).replace(tzinfo=None)

    if rt0 == naive:
        return utc0

    # Non-existent local wall time during a Spring Forward DST gap:
    # search between fold=1 pre-gap UTC and fold=0 post-gap UTC for the exact jump minute.
    utc1 = naive.replace(tzinfo=tz, fold=1).astimezone(timezone.utc)
    lo = min(utc0, utc1) - timedelta(hours=1)
    hi = max(utc0, utc1) + timedelta(hours=1)
    cur = lo
    while cur <= hi:
        local_wall = cur.astimezone(tz).replace(tzinfo=None)
        if local_wall >= naive:
            return cur
        cur += timedelta(minutes=1)
    return utc0


def merge_intervals(intervals: Iterable[tuple[datetime, datetime]]) -> list[tuple[datetime, datetime]]:
    """Sort and merge overlapping or directly touching (prev_end >= next_start) UTC intervals."""
    clean = sorted((s, e) for s, e in intervals if s < e)
    if not clean:
        return []
    merged: list[tuple[datetime, datetime]] = [clean[0]]
    for start, end in clean[1:]:
        prev_start, prev_end = merged[-1]
        if start <= prev_end:
            if end > prev_end:
                merged[-1] = (prev_start, end)
        else:
            merged.append((start, end))
    return merged


def subtract_intervals(
    base_intervals: Iterable[tuple[datetime, datetime]],
    blocks: Iterable[tuple[datetime, datetime]],
) -> list[tuple[datetime, datetime]]:
    """Subtract *blocks* from *base_intervals*, splitting intervals cleanly as needed."""
    current = merge_intervals(base_intervals)
    clean_blocks = merge_intervals(blocks)
    if not current or not clean_blocks:
        return current

    for b_start, b_end in clean_blocks:
        next_pass: list[tuple[datetime, datetime]] = []
        for s, e in current:
            if b_end <= s or b_start >= e:
                next_pass.append((s, e))
                continue
            if b_start > s:
                next_pass.append((s, b_start))
            if b_end < e:
                next_pass.append((b_end, e))
        current = next_pass
    return current


def validate_weekly_rules(rules: Sequence[object]) -> list[tuple[int, str, str]]:
    """
    Validate recurring weekly rules per Amendment A §A2:
    - Max 14 rules per listing
    - weekday in 0..6
    - start_time in '00:00'..'23:59'; end_time in '00:00'..'23:59' or '24:00'
    - start_time != end_time (use ALWAYS mode for 24/7)
    - Reject rules whose expanded segments overlap (including overnight spill across midnight/week wrap)
    """
    if len(rules) > _MAX_WEEKLY_RULES:
        raise HTTPException(
            status_code=422,
            detail=f"At most {_MAX_WEEKLY_RULES} weekly availability rules are allowed.",
        )

    normalized: list[tuple[int, str, str]] = []
    segments: list[tuple[int, int, str]] = []  # (start_min_from_mon0, end_min_from_mon0, label)

    def _get_field(item: object, key: str, default=None):
        return item.get(key, default) if isinstance(item, dict) else getattr(item, key, default)

    for idx, rule in enumerate(rules):
        weekday = int(_get_field(rule, "weekday"))
        if weekday < 0 or weekday > 6:
            raise HTTPException(
                status_code=422,
                detail=f"Rule #{idx + 1}: weekday must be 0 (Mon) through 6 (Sun).",
            )
        raw_st = str(_get_field(rule, "start_time")).strip()
        raw_en = str(_get_field(rule, "end_time")).strip()
        try:
            sh, sm = parse_hhmm(raw_st, allow_24=False)
            eh, em = parse_hhmm(raw_en, allow_24=True)
        except ValueError as exc:
            raise HTTPException(
                status_code=422,
                detail=f"Rule #{idx + 1}: {exc}",
            ) from exc

        st_str = f"{sh:02d}:{sm:02d}"
        en_str = "24:00" if (eh == 24 and em == 0) else f"{eh:02d}:{em:02d}"
        start_min = sh * 60 + sm
        end_min = eh * 60 + em

        if start_min == end_min:
            raise HTTPException(
                status_code=422,
                detail=(
                    f"Rule on {_WEEKDAY_LABELS[weekday]} ({st_str}-{en_str}) has equal start and end times. "
                    "Use 'ALWAYS' mode for 24/7 availability."
                ),
            )

        # Overnight wrap: end <= start means it finishes on the next day
        dur_min = (end_min - start_min) if end_min > start_min else (1440 - start_min + end_min)
        label = f"{_WEEKDAY_LABELS[weekday]} {st_str}-{en_str}"
        base_week0 = weekday * 1440 + start_min
        # Repeat across a 2-week cyclic span so Sun overnight -> Mon overlap is caught accurately
        for week_offset in (0, 7 * 1440):
            segments.append((week_offset + base_week0, week_offset + base_week0 + dur_min, label))

        normalized.append((weekday, st_str, en_str))

    segments.sort(key=lambda seg: (seg[0], seg[1]))
    for i in range(len(segments) - 1):
        s1, e1, l1 = segments[i]
        s2, e2, l2 = segments[i + 1]
        if s2 < e1:
            raise HTTPException(
                status_code=422,
                detail=f"Overlapping weekly availability rules detected: {l1} overlaps with {l2}.",
            )

    return normalized


def validate_dated_windows(
    windows: Sequence[object],
    ref_now: datetime,
) -> list[tuple[datetime, datetime, str | None]]:
    """Validate Amendment A §A2 limits on one-off dated availability windows."""
    ref = _ensure_utc(ref_now, "ref_now")

    def _get_field(item: object, key: str, default=None):
        return item.get(key, default) if isinstance(item, dict) else getattr(item, key, default)

    parsed: list[tuple[datetime, datetime, str | None]] = []
    active_count = 0
    for idx, win in enumerate(windows):
        st = _ensure_utc(_get_field(win, "start_utc"), f"windows[{idx}].start_utc")
        en = _ensure_utc(_get_field(win, "end_utc"), f"windows[{idx}].end_utc")
        note = _get_field(win, "note")
        if note is not None:
            note = str(note).strip()
            if len(note) > 100:
                raise HTTPException(
                    status_code=422,
                    detail=f"Dated window #{idx + 1}: note must be at most 100 characters.",
                )
            if not note:
                note = None

        if en <= st:
            raise HTTPException(
                status_code=422,
                detail=f"Dated window #{idx + 1}: end_utc must be after start_utc.",
            )
        dur = en - st
        if dur < _MIN_WINDOW_TD:
            raise HTTPException(
                status_code=422,
                detail=f"Dated window #{idx + 1}: minimum duration is 30 minutes.",
            )
        if dur > _MAX_WINDOW_TD:
            raise HTTPException(
                status_code=422,
                detail=f"Dated window #{idx + 1}: maximum duration is 31 days.",
            )
        if en > ref:
            active_count += 1
        parsed.append((st, en, note))

    if active_count > _MAX_ACTIVE_WINDOWS:
        raise HTTPException(
            status_code=422,
            detail=f"At most {_MAX_ACTIVE_WINDOWS} active dated availability windows are allowed.",
        )
    return parsed


def validate_min_max_booking_minutes(min_min: int, max_min: int) -> tuple[int, int]:
    if min_min < 30 or min_min > 1440:
        raise HTTPException(
            status_code=422,
            detail="min_booking_minutes must be between 30 and 1440.",
        )
    if max_min < min_min or max_min > 1440:
        raise HTTPException(
            status_code=422,
            detail="max_booking_minutes must be between min_booking_minutes and 1440.",
        )
    return min_min, max_min


def availability_intervals(
    listing: Listing | object,
    range_start_utc: datetime,
    range_end_utc: datetime,
    *,
    rules: Sequence[object] | None = None,
    windows: Sequence[object] | None = None,
    blocks: Sequence[object] | None = None,
) -> list[tuple[datetime, datetime]]:
    """
    Canonical merged list of UTC (start, end) intervals when *listing* is scheduled
    to be available inside [*range_start_utc*, *range_end_utc*] (Amendment A §A3).
    """
    req_start = _ensure_utc(range_start_utc, "range_start_utc")
    req_end = _ensure_utc(range_end_utc, "range_end_utc")
    if req_end <= req_start:
        return []

    listing_type = getattr(listing, "type", ListingType.PRIVATE)
    type_val = listing_type.value if hasattr(listing_type, "value") else str(listing_type)

    # Managed lot is ALWAYS 24/7 unless a slot itself is MAINTENANCE.
    if type_val == ListingType.MANAGED_LOT.value:
        return [(req_start, req_end)]

    # Clamp to [available_from_utc, available_until_utc] validity bounds.
    avail_from = getattr(listing, "available_from_utc", None)
    avail_until = getattr(listing, "available_until_utc", None)
    eff_start = max(req_start, _ensure_utc(avail_from, "available_from_utc")) if avail_from else req_start
    eff_end = min(req_end, _ensure_utc(avail_until, "available_until_utc")) if avail_until else req_end
    if eff_end <= eff_start:
        return []

    mode = getattr(listing, "availability_mode", AvailabilityMode.ALWAYS)
    mode_val = mode.value if hasattr(mode, "value") else str(mode)

    raw_intervals: list[tuple[datetime, datetime]] = []
    if mode_val == AvailabilityMode.ALWAYS.value:
        raw_intervals.append((eff_start, eff_end))
    else:
        tz = ZoneInfo(getattr(listing, "tz", None) or settings.display_tz or "Asia/Kolkata")
        rule_list = rules if rules is not None else (getattr(listing, "availability_rules", None) or [])
        win_list = windows if windows is not None else (getattr(listing, "availability_windows", None) or [])

        # Expand recurring weekly rules over [local_start - 1d .. local_end + 1d]
        # to catch overnight spills from the previous day or DST shifts.
        local_first_day = eff_start.astimezone(tz).date() - timedelta(days=1)
        local_last_day = eff_end.astimezone(tz).date() + timedelta(days=1)

        rules_by_weekday: dict[int, list[tuple[tuple[int, int], tuple[int, int]]]] = {w: [] for w in range(7)}
        for r in rule_list:
            wd = int(r["weekday"] if isinstance(r, dict) else r.weekday)
            st_s = str(r["start_time"] if isinstance(r, dict) else r.start_time)
            en_s = str(r["end_time"] if isinstance(r, dict) else r.end_time)
            sh, sm = parse_hhmm(st_s, allow_24=False)
            eh, em = parse_hhmm(en_s, allow_24=True)
            rules_by_weekday[wd].append(((sh, sm), (eh, em)))

        cur_day = local_first_day
        while cur_day <= local_last_day:
            for (sh, sm), (eh, em) in rules_by_weekday[cur_day.weekday()]:
                iv_start = _local_boundary_to_utc(cur_day, sh, sm, tz)
                if eh == 24 and em == 0:
                    iv_end = _local_boundary_to_utc(cur_day, 24, 0, tz)
                elif (eh, em) < (sh, sm):
                    # Overnight spillover ending on the following calendar day
                    iv_end = _local_boundary_to_utc(cur_day + timedelta(days=1), eh, em, tz)
                else:
                    iv_end = _local_boundary_to_utc(cur_day, eh, em, tz)

                clipped_s = max(iv_start, eff_start)
                clipped_e = min(iv_end, eff_end)
                if clipped_s < clipped_e:
                    raw_intervals.append((clipped_s, clipped_e))
            cur_day += timedelta(days=1)

        # Union dated one-off windows clipped to [eff_start, eff_end]
        for w in win_list:
            ws = _ensure_utc(w["start_utc"] if isinstance(w, dict) else w.start_utc, "window.start_utc")
            we = _ensure_utc(w["end_utc"] if isinstance(w, dict) else w.end_utc, "window.end_utc")
            cs = max(ws, eff_start)
            ce = min(we, eff_end)
            if cs < ce:
                raw_intervals.append((cs, ce))

    block_list = blocks if blocks is not None else (getattr(listing, "availability_blocks", None) or [])
    block_spans = [
        (
            _ensure_utc(b["start_utc"] if isinstance(b, dict) else b.start_utc, "block.start_utc"),
            _ensure_utc(b["end_utc"] if isinstance(b, dict) else b.end_utc, "block.end_utc"),
        )
        for b in block_list
    ]
    return subtract_intervals(merge_intervals(raw_intervals), block_spans)


def is_listing_active_for_booking(listing: Listing | object) -> tuple[bool, str | None]:
    """Verify listing moderation status allows bookings (MANAGED_LOT always allowed)."""
    listing_type = getattr(listing, "type", ListingType.PRIVATE)
    type_val = listing_type.value if hasattr(listing_type, "value") else str(listing_type)
    if type_val == ListingType.MANAGED_LOT.value:
        return True, None

    st = getattr(listing, "status", ListingStatus.APPROVED)
    st_val = st.value if hasattr(st, "value") else str(st)
    if st_val == ListingStatus.APPROVED.value:
        return True, None
    if st_val == ListingStatus.PAUSED.value:
        return False, "Listing is currently paused by the host."
    if st_val == ListingStatus.PENDING.value:
        return False, "Listing is pending admin approval and cannot accept bookings yet."
    return False, "Listing is unavailable."


def window_fits_availability(
    listing: Listing | object,
    req_start_utc: datetime,
    req_end_utc: datetime,
    *,
    rules: Sequence[object] | None = None,
    windows: Sequence[object] | None = None,
    blocks: Sequence[object] | None = None,
) -> tuple[bool, datetime | None, str | None]:
    """
    Check if [*req_start_utc*, *req_end_utc*] fits cleanly inside ONE merged
    availability interval of *listing*, within [min_booking_minutes, max_booking_minutes].

    Returns ``(fits, containing_interval_end_utc, rejection_reason)``.
    """
    s = _ensure_utc(req_start_utc, "req_start_utc")
    e = _ensure_utc(req_end_utc, "req_end_utc")
    if e <= s:
        return False, None, "Booking end time must be after start time."

    status_ok, status_reason = is_listing_active_for_booking(listing)
    if not status_ok:
        return False, None, status_reason

    listing_type = getattr(listing, "type", ListingType.PRIVATE)
    type_val = listing_type.value if hasattr(listing_type, "value") else str(listing_type)

    if type_val != ListingType.MANAGED_LOT.value:
        dur_min = (e - s).total_seconds() / 60.0
        min_m = int(getattr(listing, "min_booking_minutes", 30))
        max_m = int(getattr(listing, "max_booking_minutes", 1440))
        if dur_min < min_m:
            return False, None, f"Minimum booking duration for this spot is {min_m} minutes."
        if dur_min > max_m:
            return False, None, f"Maximum booking duration for this spot is {max_m} minutes."

    # Query slightly past req_end_utc (up to +31 days) so `available_until` reflects
    # when the contiguous open block actually ends for display cards ("Free until 18:00").
    horizon_end = e + timedelta(days=31)
    intervals = availability_intervals(
        listing,
        s,
        horizon_end,
        rules=rules,
        windows=windows,
        blocks=blocks,
    )
    for iv_start, iv_end in intervals:
        if iv_start <= s and e <= iv_end:
            return True, iv_end, None

    return False, None, "Requested parking window is outside the host's available hours."


def count_affected_future_bookings(db: Session, listing: Listing, now: datetime) -> int:
    """
    Count future RESERVED bookings on *listing* that now fall outside the saved
    availability schedule (existing bookings remain honored, never cancelled).
    """
    ref = _ensure_utc(now, "now")
    future_reserved = (
        db.query(Booking)
        .filter(
            Booking.listing_id == listing.id,
            Booking.status == BookingStatus.RESERVED,
            Booking.end_time > ref,
        )
        .all()
    )
    affected = 0
    for b in future_reserved:
        ok, _, _ = window_fits_availability(listing, b.start_time, b.end_time)
        if not ok:
            affected += 1
    return affected


def format_availability_summary(
    *,
    tz_name: str,
    availability_mode: AvailabilityMode | str,
    available_from_utc: datetime,
    available_until_utc: datetime | None,
    rules: Sequence[object],
    windows: Sequence[object],
    min_booking_minutes: int,
    max_booking_minutes: int,
) -> str:
    """Produce a plain-language availability sentence in the listing's timezone."""
    tz = _get_zone(tz_name)
    from_local = _ensure_utc(available_from_utc).astimezone(tz).strftime("%d %b %Y")
    until_part = (
        f"until {_ensure_utc(available_until_utc).astimezone(tz).strftime('%d %b %Y')}"
        if available_until_utc is not None
        else "until you pause it"
    )

    mode_val = (
        availability_mode.value
        if hasattr(availability_mode, "value")
        else str(availability_mode)
    )
    if mode_val == AvailabilityMode.ALWAYS.value:
        core = "Available all the time (24/7)"
    elif rules:
        grouped: dict[tuple[str, str], list[int]] = {}
        for r in rules:
            st = str(r["start_time"] if isinstance(r, dict) else r.start_time)
            en = str(r["end_time"] if isinstance(r, dict) else r.end_time)
            wd = int(r["weekday"] if isinstance(r, dict) else r.weekday)
            grouped.setdefault((st, en), []).append(wd)
        parts: list[str] = []
        for (st, en), wds in grouped.items():
            uniq = sorted(set(wds))
            if uniq == [0, 1, 2, 3, 4]:
                day_str = "Mon–Fri"
            elif uniq == [5, 6]:
                day_str = "Sat–Sun"
            elif uniq == list(range(7)):
                day_str = "Daily"
            else:
                day_str = ", ".join(_WEEKDAY_LABELS[w] for w in uniq)
            parts.append(f"{day_str} {st}–{en}")
        core = "Available " + "; ".join(parts)
        if windows:
            core += f" + {len(windows)} dated window(s)"
    elif windows:
        core = f"Available for {len(windows)} dated window(s)"
    else:
        core = "No weekly or dated availability windows configured"

    return (
        f"{core}, from {from_local} {until_part} ({tz.key}; "
        f"stays {min_booking_minutes}–{max_booking_minutes} min)."
    )


def load_listing_with_schedule(db: Session, listing_id: int) -> Listing | None:
    """Eager-load a Listing with its rules, dated windows, blocks, and slots."""
    return (
        db.query(Listing)
        .options(
            selectinload(Listing.slots).selectinload(Listing.__dict__["slots"].property.mapper.class_.bookings),
            selectinload(Listing.availability_rules),
            selectinload(Listing.availability_windows),
            selectinload(Listing.availability_blocks),
        )
        .filter(Listing.id == listing_id)
        .first()
    )
