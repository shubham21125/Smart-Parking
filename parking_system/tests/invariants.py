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
    Negotiation,
    NegotiationActorRole,
    NegotiationEvent,
    NegotiationEventKind,
    NegotiationStatus,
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

    # 6. Negotiation invariants (P2): ACCEPTED <-> booking linkage, uniqueness,
    #    renter OPEN <= 3, terminal permanence, monotonic events, valid actors.
    negotiations = (
        db.query(Negotiation)
        .options(selectinload(Negotiation.events))
        .order_by(Negotiation.id.asc())
        .all()
    )
    neg_by_id: dict[int, Negotiation] = {n.id: n for n in negotiations}
    open_per_renter: dict[int, int] = defaultdict(int)
    accepted_per_booking: dict[int, int] = {}

    for b in bookings:
        if b.negotiation_id is not None:
            linked = neg_by_id.get(b.negotiation_id)
            assert linked is not None, f"Booking #{b.id} references missing negotiation #{b.negotiation_id}"
            assert linked.status == NegotiationStatus.ACCEPTED, (
                f"Booking #{b.id} linked to non-ACCEPTED negotiation #{linked.id} ({linked.status})"
            )
            assert linked.booking_id == b.id, (
                f"Booking #{b.id} links negotiation #{linked.id}, but negotiation.booking_id={linked.booking_id}"
            )

    terminal_event_kinds = {
        NegotiationEventKind.ACCEPT,
        NegotiationEventKind.REJECT,
        NegotiationEventKind.WITHDRAW,
        NegotiationEventKind.EXPIRE,
        NegotiationEventKind.SYSTEM,
    }

    for n in negotiations:
        assert n.end_utc > n.start_utc, f"Negotiation #{n.id} has end_utc <= start_utc"
        if n.status == NegotiationStatus.OPEN:
            open_per_renter[n.renter_id] += 1
            assert n.booking_id is None, f"OPEN negotiation #{n.id} cannot have booking_id={n.booking_id}"
        elif n.status == NegotiationStatus.ACCEPTED:
            assert n.booking_id is not None, f"ACCEPTED negotiation #{n.id} is missing booking_id"
            assert n.booking_id not in accepted_per_booking, (
                f"Booking #{n.booking_id} linked to multiple ACCEPTED negotiations: "
                f"#{accepted_per_booking[n.booking_id]} and #{n.id}"
            )
            accepted_per_booking[n.booking_id] = n.id
            bk = by_id.get(n.booking_id)
            assert bk is not None, f"ACCEPTED negotiation #{n.id} references missing booking #{n.booking_id}"
            assert bk.negotiation_id == n.id, (
                f"Negotiation #{n.id} booking_id={bk.id} mismatch with booking.negotiation_id={bk.negotiation_id}"
            )
            assert bk.user_id == n.renter_id, f"Negotiation #{n.id} renter mismatch on booking #{bk.id}"
            assert bk.listing_id == n.listing_id, f"Negotiation #{n.id} listing mismatch on booking #{bk.id}"
        else:
            assert n.booking_id is None, (
                f"Non-ACCEPTED negotiation #{n.id} ({n.status}) cannot have booking_id={n.booking_id}"
            )

        events = sorted(n.events, key=lambda e: e.id)
        assert len(events) >= 1, f"Negotiation #{n.id} must have at least an initial OFFER event"
        assert events[0].kind == NegotiationEventKind.OFFER, (
            f"Negotiation #{n.id} first event must be OFFER, got {events[0].kind}"
        )
        assert events[0].actor_role == NegotiationActorRole.RENTER

        seen_terminal_idx: int | None = None
        for idx, ev in enumerate(events):
            if idx > 0:
                assert ev.created_at >= events[idx - 1].created_at, (
                    f"Negotiation #{n.id} events non-monotonic: "
                    f"ev#{events[idx-1].id}={events[idx-1].created_at} > ev#{ev.id}={ev.created_at}"
                )
            if ev.kind == NegotiationEventKind.OFFER:
                assert ev.actor_role == NegotiationActorRole.RENTER and ev.actor_id == n.renter_id
            elif ev.kind == NegotiationEventKind.COUNTER:
                if ev.actor_role == NegotiationActorRole.RENTER:
                    assert ev.actor_id == n.renter_id
                elif ev.actor_role == NegotiationActorRole.OWNER:
                    assert ev.actor_id == n.owner_id
                else:
                    raise AssertionError(f"Invalid actor_role {ev.actor_role} for COUNTER on negotiation #{n.id}")
            elif ev.kind == NegotiationEventKind.ACCEPT:
                if ev.actor_role == NegotiationActorRole.RENTER:
                    assert ev.actor_id == n.renter_id
                elif ev.actor_role == NegotiationActorRole.OWNER:
                    assert ev.actor_id == n.owner_id
                elif ev.actor_role == NegotiationActorRole.SYSTEM:
                    assert ev.actor_id is None
                else:
                    raise AssertionError(f"Invalid actor_role {ev.actor_role} for ACCEPT on negotiation #{n.id}")
            elif ev.kind == NegotiationEventKind.REJECT:
                assert ev.actor_role in (NegotiationActorRole.RENTER, NegotiationActorRole.OWNER)
                expected_id = n.renter_id if ev.actor_role == NegotiationActorRole.RENTER else n.owner_id
                assert ev.actor_id == expected_id
            elif ev.kind == NegotiationEventKind.WITHDRAW:
                assert ev.actor_role == NegotiationActorRole.RENTER and ev.actor_id == n.renter_id
            elif ev.kind in (NegotiationEventKind.EXPIRE, NegotiationEventKind.SYSTEM):
                assert ev.actor_role == NegotiationActorRole.SYSTEM and ev.actor_id is None

            if seen_terminal_idx is not None:
                raise AssertionError(
                    f"Negotiation #{n.id} reopened/appended event #{ev.id} ({ev.kind}) "
                    f"after terminal event at index {seen_terminal_idx}"
                )
            if ev.kind in terminal_event_kinds:
                seen_terminal_idx = idx

        if n.status == NegotiationStatus.OPEN:
            assert seen_terminal_idx is None, f"OPEN negotiation #{n.id} has terminal event!"

    for renter_id, cnt in open_per_renter.items():
        assert cnt <= 3, f"Renter #{renter_id} exceeds max 3 OPEN negotiations (found {cnt})"
