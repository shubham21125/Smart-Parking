"""
tests/invariants.py — Reusable database & business-state invariant checker.

Run ``check_invariants(db)`` after every concurrency test (N3a).
"""
from __future__ import annotations

from collections import defaultdict

from sqlalchemy import text
from sqlalchemy.orm import Session, selectinload

from backend.models import (
    Booking,
    BookingStatus,
    GateDirection,
    GateLog,
    GateResult,
    Listing,
    ListingType,
    Payment,
)


def check_invariants(db: Session) -> None:
    """Assert structural, transactional, lifecycle, and accounting invariants."""
    db.expire_all()

    # 1. SQLite referential & structural integrity
    fk_rows = db.execute(text("PRAGMA foreign_key_check")).fetchall()
    assert not fk_rows, f"PRAGMA foreign_key_check violations: {fk_rows}"

    integ_rows = db.execute(text("PRAGMA integrity_check")).fetchall()
    assert integ_rows == [("ok",)], f"PRAGMA integrity_check failed: {integ_rows}"

    # 2. Load bookings & check lifecycle timestamps and non-overlapping active intervals
    bookings = (
        db.query(Booking)
        .options(selectinload(Booking.listing))
        .order_by(Booking.id.asc())
        .all()
    )
    by_id: dict[int, Booking] = {b.id: b for b in bookings}
    active_by_slot: dict[int, list[Booking]] = defaultdict(list)

    for b in bookings:
        assert b.end_time > b.start_time, f"Booking #{b.id} has end_time <= start_time"
        if b.status == BookingStatus.RESERVED:
            assert b.entry_time is None, f"RESERVED booking #{b.id} unexpectedly has entry_time"
            assert b.exit_time is None, f"RESERVED booking #{b.id} unexpectedly has exit_time"
            active_by_slot[b.slot_id].append(b)
        elif b.status == BookingStatus.CANCELLED:
            assert b.entry_time is None, f"CANCELLED booking #{b.id} has entry_time"
            assert b.exit_time is None, f"CANCELLED booking #{b.id} has exit_time"
        elif b.status == BookingStatus.EXPIRED:
            assert b.entry_time is None, f"EXPIRED booking #{b.id} has entry_time"
            assert b.exit_time is None, f"EXPIRED booking #{b.id} has exit_time"
        elif b.status == BookingStatus.ACTIVE:
            assert b.entry_time is not None, f"ACTIVE booking #{b.id} missing entry_time"
            assert b.exit_time is None, f"ACTIVE booking #{b.id} unexpectedly has exit_time"
            active_by_slot[b.slot_id].append(b)
        elif b.status == BookingStatus.COMPLETED:
            assert b.entry_time is not None, f"COMPLETED booking #{b.id} missing entry_time"
            assert b.exit_time is not None, f"COMPLETED booking #{b.id} missing exit_time"
            assert b.exit_time >= b.entry_time, f"COMPLETED booking #{b.id} exit_time < entry_time"

    for slot_id, slot_bookings in active_by_slot.items():
        slot_bookings.sort(key=lambda item: (item.start_time, item.end_time, item.id))
        for idx in range(len(slot_bookings) - 1):
            a = slot_bookings[idx]
            c = slot_bookings[idx + 1]
            assert a.end_time <= c.start_time, (
                f"Slot {slot_id} has overlapping RESERVED/ACTIVE bookings: "
                f"#{a.id} ({a.start_time}..{a.end_time}) vs #{c.id} ({c.start_time}..{c.end_time})"
            )

    # 3. Payment uniqueness and commission arithmetic invariants
    payments = db.query(Payment).all()
    seen_booking_ids: set[int] = set()
    for p in payments:
        assert p.booking_id not in seen_booking_ids, (
            f"Duplicate Payment rows exist for booking_id={p.booking_id}"
        )
        seen_booking_ids.add(p.booking_id)

        bk = by_id.get(p.booking_id)
        assert bk is not None, f"Payment #{p.id} references missing booking #{p.booking_id}"
        assert bk.status == BookingStatus.COMPLETED, (
            f"Payment #{p.id} attached to non-COMPLETED booking #{bk.id} ({bk.status})"
        )

        amt = int(round(float(p.amount)))
        pf = int(p.platform_fee)
        oe = int(p.owner_earning)
        assert amt > 0, f"Payment #{p.id} must have positive amount, got {amt}"
        assert pf >= 0 and oe >= 0, f"Payment #{p.id} has negative split: {pf}, {oe}"
        assert pf + oe == amt, (
            f"Payment #{p.id} split mismatch: platform_fee({pf}) + owner_earning({oe}) != amount({amt})"
        )
        if bk.listing is not None and bk.listing.type == ListingType.MANAGED_LOT:
            assert pf == 0, f"MANAGED_LOT payment #{p.id} had non-zero platform_fee={pf}"

    # 4. GateLog invariants (at most 1 GRANTED entry & 1 GRANTED exit per booking)
    granted_entry_counts: dict[int, int] = defaultdict(int)
    granted_exit_counts: dict[int, int] = defaultdict(int)
    logs = db.query(GateLog).all()
    for log in logs:
        if log.result != GateResult.GRANTED or log.booking_id is None:
            continue
        bk = by_id.get(log.booking_id)
        if log.direction == GateDirection.ENTRY:
            granted_entry_counts[log.booking_id] += 1
            assert bk is not None and bk.status in (BookingStatus.ACTIVE, BookingStatus.COMPLETED), (
                f"Booking #{log.booking_id} has GRANTED ENTRY log despite status {bk.status if bk else None}"
            )
        elif log.direction == GateDirection.EXIT:
            granted_exit_counts[log.booking_id] += 1
            assert bk is not None and bk.status == BookingStatus.COMPLETED, (
                f"Booking #{log.booking_id} has GRANTED EXIT log despite status {bk.status if bk else None}"
            )

    for bid, cnt in granted_entry_counts.items():
        assert cnt == 1, f"Booking #{bid} has {cnt} GRANTED ENTRY logs (expected 1)"
    for bid, cnt in granted_exit_counts.items():
        assert cnt == 1, f"Booking #{bid} has {cnt} GRANTED EXIT logs (expected 1)"

    # 5. Listing slot-count parity with Listing.capacity
    listings = db.query(Listing).options(selectinload(Listing.slots)).all()
    for lst in listings:
        assert len(lst.slots) == lst.capacity, (
            f"Listing #{lst.id} capacity={lst.capacity} != len(slots)={len(lst.slots)}"
        )
