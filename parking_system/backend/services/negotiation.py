"""
Turn-based price negotiation service and atomic booking conversion (SPEC V3 §7).

Concurrency & transactional guarantees:
- All state transitions (start, counter, accept, reject, withdraw, expiry) execute
  inside ``database_mod.begin_immediate(db)`` and re-read negotiation + listing +
  slot/booking state inside the SQLite RESERVED write lock.
- Auto-accept evaluates ``listing.auto_accept_price_per_hour`` on every renter offer
  (initial and subsequent rounds) without ever leaking that threshold in responses,
  events, notes, errors, or logs.
- Accepting calls the shared ``book_in_current_tx`` booking engine inside the same
  transaction, converting any booking/availability re-validation failure into a committed
  ``UNAVAILABLE`` status + ``SYSTEM`` event before returning 409.
"""
from __future__ import annotations

import logging
import threading
import time
from datetime import datetime, timedelta, timezone

from fastapi import HTTPException, status
from sqlalchemy import or_
from sqlalchemy.orm import Session, selectinload

import backend.database as database_mod
from backend.config import settings
from backend.models import (
    Booking,
    BookingStatus,
    Listing,
    ListingStatus,
    ListingType,
    Negotiation,
    NegotiationActorRole,
    NegotiationEvent,
    NegotiationEventKind,
    NegotiationStatus,
    NegotiationTurn,
    Slot,
    User,
    UserRole,
    VehicleType,
)
from backend.schemas import (
    BookingCreate,
    BookingOut,
    NegotiationActionIn,
    NegotiationActionKind,
    NegotiationDetailOut,
    NegotiationEventOut,
    NegotiationFallbackDefaultsOut,
    NegotiationOut,
    NegotiationSeenOut,
    NegotiationStartIn,
    NegotiationSummaryOut,
)
from backend.services.availability import load_listing_with_schedule, window_fits_availability
from backend.services.booking import (
    _PAST_TOLERANCE,
    _vehicle_allowed,
    book_in_current_tx,
    expire_stale_bookings,
    list_free_slots_for_listing,
)
from backend.services.fee_engine import effective_listing_hourly_rate
from backend.services.listings import mask_display_name
from backend.services.qr_service import create_qr_token, generate_qr_png

logger = logging.getLogger(__name__)

_MIN_DURATION = timedelta(minutes=30)
_MAX_DURATION = timedelta(hours=24)
_MAX_OPEN_PER_RENTER = 3
_ACTION_COOLDOWN_SEC = 1.0

_TERMINAL_STATUSES = frozenset({
    NegotiationStatus.ACCEPTED,
    NegotiationStatus.REJECTED,
    NegotiationStatus.EXPIRED,
    NegotiationStatus.WITHDRAWN,
    NegotiationStatus.UNAVAILABLE,
})
_FAILED_STATUSES = frozenset({
    NegotiationStatus.REJECTED,
    NegotiationStatus.EXPIRED,
    NegotiationStatus.WITHDRAWN,
    NegotiationStatus.UNAVAILABLE,
})

_RATE_LOCK = threading.Lock()
_LAST_ACTION_MONO: dict[int, float] = {}


def reset_negotiation_rate_limits() -> None:
    """Clear in-memory per-negotiation action rate limits (test isolation helper)."""
    with _RATE_LOCK:
        _LAST_ACTION_MONO.clear()


def _check_action_rate_limit(negotiation_id: int) -> None:
    now_m = time.monotonic()
    with _RATE_LOCK:
        prev = _LAST_ACTION_MONO.get(negotiation_id)
        if prev is not None and (now_m - prev) < _ACTION_COOLDOWN_SEC:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Please wait at least 1 second between actions on the same negotiation.",
                headers={"Retry-After": "1"},
            )


def _record_action_timestamp(negotiation_id: int) -> None:
    now_m = time.monotonic()
    with _RATE_LOCK:
        _LAST_ACTION_MONO[negotiation_id] = now_m


def _utc_now(now: datetime | None) -> datetime:
    if now is None:
        return datetime.now(timezone.utc)
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("now must be timezone-aware.")
    return now.astimezone(timezone.utc)


def _truncate_note(text: str | None) -> str | None:
    if text is None:
        return None
    cleaned = " ".join(str(text).split())
    if not cleaned:
        return None
    return cleaned[:200]


def _min_offer_for_rate(list_eff_rate: int) -> int:
    return max(1, (int(list_eff_rate) + 1) // 2)


def _expire_single_negotiation_in_tx(db: Session, neg: Negotiation, ref: datetime) -> bool:
    if neg.status == NegotiationStatus.OPEN and neg.expires_at <= ref:
        neg.status = NegotiationStatus.EXPIRED
        neg.updated_at = ref
        db.add(
            NegotiationEvent(
                negotiation_id=neg.id,
                actor_id=None,
                actor_role=NegotiationActorRole.SYSTEM,
                kind=NegotiationEventKind.SYSTEM,
                price_per_hour=None,
                note="Expired: turn response window elapsed.",
                created_at=ref,
            )
        )
        return True
    return False


def expire_stale_negotiations(
    db: Session,
    now: datetime | None = None,
    *,
    commit: bool = True,
) -> int:
    """
    Transition OPEN negotiations whose turn deadline has elapsed to EXPIRED.

    Pass ``commit=False`` when already inside ``database_mod.begin_immediate(db)``.
    """
    ref = _utc_now(now)

    def _run() -> int:
        stale = (
            db.query(Negotiation)
            .filter(
                Negotiation.status == NegotiationStatus.OPEN,
                Negotiation.expires_at <= ref,
            )
            .all()
        )
        if not stale:
            return 0
        for neg in stale:
            _expire_single_negotiation_in_tx(db, neg, ref)
        db.flush()
        return len(stale)

    if commit:
        with database_mod.begin_immediate(db):
            return _run()
    return _run()


def _load_negotiation_full(db: Session, negotiation_id: int) -> Negotiation | None:
    return (
        db.query(Negotiation)
        .options(
            selectinload(Negotiation.events).selectinload(NegotiationEvent.negotiation),
            selectinload(Negotiation.listing),
            selectinload(Negotiation.renter),
            selectinload(Negotiation.owner),
            selectinload(Negotiation.booking).selectinload(Booking.slot),
            selectinload(Negotiation.booking).selectinload(Booking.listing),
        )
        .filter(Negotiation.id == negotiation_id)
        .first()
    )


def _viewer_role_label(neg: Negotiation, user: User) -> str:
    if user.id == neg.renter_id:
        return "RENTER"
    if user.id == neg.owner_id:
        return "OWNER"
    if user.role == UserRole.ADMIN:
        return "ADMIN"
    raise HTTPException(
        status_code=status.HTTP_404_NOT_FOUND,
        detail=f"Negotiation {neg.id} not found.",
    )


def _compute_renter_and_owner_prices(neg: Negotiation, events: list[NegotiationEvent]) -> tuple[int, int | None]:
    renter_last = int(neg.current_price)
    owner_last: int | None = None
    for ev in events:
        if ev.actor_role == NegotiationActorRole.RENTER and ev.kind in (
            NegotiationEventKind.OFFER,
            NegotiationEventKind.COUNTER,
        ) and ev.price_per_hour is not None:
            renter_last = int(ev.price_per_hour)
        elif ev.actor_role == NegotiationActorRole.OWNER and ev.kind == NegotiationEventKind.COUNTER:
            if ev.price_per_hour is not None:
                owner_last = int(ev.price_per_hour)
    return renter_last, owner_last


def _serialize_booking_for_viewer(
    booking: Booking | None,
    listing: Listing | None,
    viewer_role: str,
    neg_status: NegotiationStatus,
) -> BookingOut | None:
    if booking is None or neg_status != NegotiationStatus.ACCEPTED:
        return None
    can_see_qr = viewer_role in ("RENTER", "ADMIN")
    qr_token: str | None = None
    qr_url: str | None = None
    if can_see_qr and booking.status in (BookingStatus.RESERVED, BookingStatus.ACTIVE):
        qr_token = create_qr_token(booking)
        qr_url = f"/bookings/{booking.id}/qr.png"

    address_private: str | None = None
    if listing is not None and listing.type == ListingType.PRIVATE and (
        viewer_role in ("OWNER", "ADMIN")
        or booking.status in (BookingStatus.RESERVED, BookingStatus.ACTIVE, BookingStatus.COMPLETED)
    ):
        address_private = listing.address_private

    slot_label = booking.slot.label if booking.slot is not None else str(booking.slot_id)
    slot_zone = booking.slot.zone if booking.slot is not None else "PVT"

    return BookingOut(
        id=booking.id,
        user_id=booking.user_id,
        slot_id=booking.slot_id,
        listing_id=booking.listing_id,
        listing_title=listing.title if listing is not None else None,
        slot_label=slot_label,
        zone=slot_zone,
        vehicle_number=booking.vehicle_number,
        vehicle_type=booking.vehicle_type,
        start_time=booking.start_time,
        end_time=booking.end_time,
        status=booking.status,
        entry_time=booking.entry_time,
        exit_time=booking.exit_time,
        rate_snapshot=booking.rate_snapshot,
        commission_pct_snapshot=booking.commission_pct_snapshot,
        negotiation_id=booking.negotiation_id,
        address_private=address_private,
        created_at=booking.created_at,
        qr_token=qr_token,
        qr_url=qr_url,
    )


def _to_negotiation_out(
    neg: Negotiation,
    user: User,
    *,
    include_events: bool = False,
) -> NegotiationOut | NegotiationDetailOut:
    viewer_role = _viewer_role_label(neg, user)
    events_sorted = sorted(neg.events, key=lambda e: (e.created_at, e.id))
    renter_last, owner_last = _compute_renter_and_owner_prices(neg, events_sorted)

    renter_display = mask_display_name(neg.renter.name if neg.renter else None)
    owner_display = mask_display_name(neg.owner.name if neg.owner else None)
    if viewer_role == "RENTER":
        counterparty_display = owner_display
        seen_id = int(neg.renter_seen_event_id or 0)
    elif viewer_role == "OWNER":
        counterparty_display = renter_display
        seen_id = int(neg.owner_seen_event_id or 0)
    else:
        counterparty_display = f"{renter_display} / {owner_display}"
        seen_id = max((e.id for e in events_sorted), default=0)

    unseen_count = sum(1 for e in events_sorted if e.id > seen_id) if viewer_role in ("RENTER", "OWNER") else 0
    awaiting = neg.status == NegotiationStatus.OPEN and (
        (viewer_role == "RENTER" and neg.turn == NegotiationTurn.RENTER)
        or (viewer_role == "OWNER" and neg.turn == NegotiationTurn.OWNER)
    )

    listing = neg.listing
    revealed_addr: str | None = None
    if listing is not None and (
        viewer_role in ("OWNER", "ADMIN") or neg.status == NegotiationStatus.ACCEPTED
    ):
        revealed_addr = listing.address_private

    fallback_defaults: NegotiationFallbackDefaultsOut | None = None
    if neg.status in _FAILED_STATUSES:
        fallback_defaults = NegotiationFallbackDefaultsOut(
            start=neg.start_utc,
            end=neg.end_utc,
            vehicle_type=neg.vehicle_type,
            exclude_listing_ids=[neg.listing_id],
            max_price_per_hour=renter_last,
        )

    base_kwargs = {
        "id": neg.id,
        "listing_id": neg.listing_id,
        "listing_title": listing.title if listing else f"Listing #{neg.listing_id}",
        "listing_locality": listing.locality if listing else "",
        "listing_city": listing.city if listing else "",
        "listing_address_private": revealed_addr,
        "renter_display": renter_display,
        "owner_display": owner_display,
        "counterparty_display": counterparty_display,
        "viewer_role": viewer_role,
        "vehicle_type": neg.vehicle_type,
        "vehicle_number": neg.vehicle_number,
        "start_utc": neg.start_utc,
        "end_utc": neg.end_utc,
        "list_price_snapshot": int(neg.list_price_snapshot),
        "current_price": int(neg.current_price),
        "renter_last_offer": renter_last,
        "owner_last_counter": owner_last,
        "min_offer_price": _min_offer_for_rate(int(neg.list_price_snapshot)),
        "max_offer_price": int(neg.list_price_snapshot),
        "status": neg.status,
        "turn": neg.turn,
        "renter_offers_used": int(neg.renter_offers_used),
        "owner_counters_used": int(neg.owner_counters_used),
        "max_renter_offers": int(settings.negotiation_max_renter_offers),
        "max_owner_counters": int(settings.negotiation_max_owner_counters),
        "expires_at": neg.expires_at,
        "booking_id": neg.booking_id,
        "booking": _serialize_booking_for_viewer(neg.booking, listing, viewer_role, neg.status),
        "unseen_count": unseen_count,
        "is_unread": unseen_count > 0,
        "awaiting_my_action": awaiting,
        "fallback_defaults": fallback_defaults,
        "created_at": neg.created_at,
        "updated_at": neg.updated_at,
    }
    if not include_events:
        return NegotiationOut(**base_kwargs)

    event_outs: list[NegotiationEventOut] = []
    for ev in events_sorted:
        if ev.actor_role == NegotiationActorRole.SYSTEM:
            actor_disp = "System"
        elif ev.actor_role == NegotiationActorRole.RENTER:
            actor_disp = renter_display
        else:
            actor_disp = owner_display
        event_outs.append(
            NegotiationEventOut(
                id=ev.id,
                negotiation_id=ev.negotiation_id,
                actor_role=ev.actor_role,
                actor_display=actor_disp,
                kind=ev.kind,
                price_per_hour=ev.price_per_hour,
                note=ev.note,
                created_at=ev.created_at,
            )
        )
    return NegotiationDetailOut(**base_kwargs, events=event_outs)


def _accept_in_current_tx(
    db: Session,
    neg: Negotiation,
    listing: Listing | None,
    ref: datetime,
    *,
    actor_user: User | None,
    actor_role: NegotiationActorRole,
    note: str | None,
    auto_accept: bool,
) -> tuple[Booking | None, str | None]:
    """
    Validate listing/slot availability and reserve a slot atomically in the caller's tx.

    On any availability/booking failure, converts the negotiation to UNAVAILABLE with a
    SYSTEM event and returns ``(None, reason)`` so the caller commits UNAVAILABLE before
    raising 409.
    """
    fail_reason: str | None = None
    booking: Booking | None = None

    if listing is None or listing.type != ListingType.PRIVATE:
        fail_reason = "Listing is no longer available for marketplace booking."
    elif listing.status != ListingStatus.APPROVED:
        fail_reason = (
            f"Listing '{listing.title}' is no longer approved for booking "
            f"(status: {listing.status.value})."
        )
    elif neg.start_utc < ref - _PAST_TOLERANCE:
        fail_reason = "Requested parking window is now in the past; start a new search."
    else:
        payload = BookingCreate(
            listing_id=listing.id,
            vehicle_number=neg.vehicle_number,
            vehicle_type=neg.vehicle_type,
            start_time=neg.start_utc,
            end_time=neg.end_utc,
        )
        try:
            booking, _, _ = book_in_current_tx(
                db,
                neg.renter_id,
                payload,
                ref,
                agreed_rate=int(neg.current_price),
                negotiation_id=neg.id,
            )
        except HTTPException as exc:
            fail_reason = str(exc.detail)

    if fail_reason is not None or booking is None:
        neg.status = NegotiationStatus.UNAVAILABLE
        neg.updated_at = ref
        db.add(
            NegotiationEvent(
                negotiation_id=neg.id,
                actor_id=None,
                actor_role=NegotiationActorRole.SYSTEM,
                kind=NegotiationEventKind.SYSTEM,
                price_per_hour=None,
                note=_truncate_note(fail_reason),
                created_at=ref,
            )
        )
        db.flush()
        return None, fail_reason or "Listing slot is no longer available."

    neg.status = NegotiationStatus.ACCEPTED
    neg.booking_id = booking.id
    neg.updated_at = ref
    ev = NegotiationEvent(
        negotiation_id=neg.id,
        actor_id=None if auto_accept else (actor_user.id if actor_user else None),
        actor_role=NegotiationActorRole.SYSTEM if auto_accept else actor_role,
        kind=NegotiationEventKind.SYSTEM if auto_accept else NegotiationEventKind.ACCEPT,
        price_per_hour=int(neg.current_price),
        note="Auto-accepted at agreed rate." if auto_accept else note,
        created_at=ref,
    )
    db.add(ev)
    db.flush()

    if actor_role == NegotiationActorRole.OWNER:
        neg.owner_seen_event_id = ev.id
    elif actor_role == NegotiationActorRole.RENTER:
        neg.renter_seen_event_id = ev.id
    db.flush()
    return booking, None


def start_negotiation(
    db: Session,
    renter: User,
    payload: NegotiationStartIn,
    now: datetime | None = None,
) -> NegotiationDetailOut:
    """Validate listing & offer, start a negotiation (or auto-accept atomically)."""
    ref = _utc_now(now)

    if payload.start < ref - _PAST_TOLERANCE:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="start time cannot be more than 1 minute in the past.",
        )
    if payload.end <= payload.start:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="end time must be after start time.",
        )
    duration = payload.end - payload.start
    if duration < _MIN_DURATION or duration > _MAX_DURATION:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Negotiation window duration must be between 30 minutes and 24 hours.",
        )

    created_neg_id: int | None = None
    created_booking: Booking | None = None
    unavail_reason: str | None = None
    raise_exc: HTTPException | None = None

    with database_mod.begin_immediate(db):
        expire_stale_bookings(db, ref, commit=False)
        expire_stale_negotiations(db, ref, commit=False)

        listing = load_listing_with_schedule(db, payload.listing_id)
        if listing is None:
            raise_exc = HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Listing {payload.listing_id} not found.",
            )
        elif listing.type != ListingType.PRIVATE:
            raise_exc = HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Price negotiation is only supported on private marketplace listings.",
            )
        elif listing.owner_id == renter.id:
            raise_exc = HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Owners cannot negotiate on their own listing.",
            )
        elif listing.status != ListingStatus.APPROVED:
            raise_exc = HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Listing is not active for negotiation (status: {listing.status.value}).",
            )
        elif not listing.negotiable:
            raise_exc = HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="This listing is fixed-price and does not accept offers.",
            )
        elif not _vehicle_allowed(listing, payload.vehicle_type):
            raise_exc = HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Listing '{listing.title}' does not support {payload.vehicle_type.value}.",
            )

        if raise_exc is None and listing is not None:
            eff_rate = effective_listing_hourly_rate(
                vehicle_type=payload.vehicle_type,
                price_per_hour=listing.price_per_hour,
                bike_price_per_hour=listing.bike_price_per_hour,
            )
            min_offer = _min_offer_for_rate(eff_rate)
            offer = int(payload.offer_price_per_hour)
            if offer < min_offer or offer > eff_rate:
                raise_exc = HTTPException(
                    status_code=422,
                    detail=(
                        f"Offer price Rs {offer}/h is out of range; enter a whole rupee "
                        f"between Rs {min_offer}/h and Rs {eff_rate}/h."
                    ),
                )

        if raise_exc is None and listing is not None:
            open_count = (
                db.query(Negotiation)
                .filter(
                    Negotiation.renter_id == renter.id,
                    Negotiation.status == NegotiationStatus.OPEN,
                )
                .count()
            )
            if open_count >= _MAX_OPEN_PER_RENTER:
                raise_exc = HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Drivers may have at most {_MAX_OPEN_PER_RENTER} OPEN negotiations at once.",
                )

        if raise_exc is None and listing is not None:
            cooldown_cutoff = ref - timedelta(minutes=int(settings.negotiation_cooldown_minutes))
            recent_rejection = (
                db.query(Negotiation)
                .filter(
                    Negotiation.listing_id == listing.id,
                    Negotiation.renter_id == renter.id,
                    Negotiation.status == NegotiationStatus.REJECTED,
                    Negotiation.updated_at > cooldown_cutoff,
                    Negotiation.start_utc < payload.end,
                    Negotiation.end_utc > payload.start,
                )
                .first()
            )
            if recent_rejection is not None:
                raise_exc = HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=(
                        f"Rejection cooldown active for this listing and overlapping window; "
                        f"wait {settings.negotiation_cooldown_minutes} minutes or try another spot."
                    ),
                )

        if raise_exc is None and listing is not None:
            fits, _, reason = window_fits_availability(listing, payload.start, payload.end)
            if not fits:
                raise_exc = HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=reason or "Requested time window is outside listing availability.",
                )
            else:
                bookings_by_slot = {
                    s.id: [b for b in s.bookings if b.status in (BookingStatus.RESERVED, BookingStatus.ACTIVE)]
                    for s in listing.slots
                }
                free_slots, no_slot_reason = list_free_slots_for_listing(
                    listing, bookings_by_slot, payload.start, payload.end, ref
                )
                if not free_slots:
                    raise_exc = HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail=no_slot_reason or "No free slots remain on this listing for that window.",
                    )

        if raise_exc is None and listing is not None:
            turn_deadline = ref + timedelta(minutes=float(settings.negotiation_turn_minutes))
            neg = Negotiation(
                listing_id=listing.id,
                renter_id=renter.id,
                owner_id=listing.owner_id,
                vehicle_type=payload.vehicle_type,
                vehicle_number=payload.vehicle_number,
                start_utc=payload.start,
                end_utc=payload.end,
                list_price_snapshot=eff_rate,
                current_price=offer,
                status=NegotiationStatus.OPEN,
                turn=NegotiationTurn.OWNER,
                renter_offers_used=1,
                owner_counters_used=0,
                expires_at=turn_deadline,
                booking_id=None,
                renter_seen_event_id=0,
                owner_seen_event_id=0,
                created_at=ref,
                updated_at=ref,
            )
            db.add(neg)
            db.flush()

            offer_ev = NegotiationEvent(
                negotiation_id=neg.id,
                actor_id=renter.id,
                actor_role=NegotiationActorRole.RENTER,
                kind=NegotiationEventKind.OFFER,
                price_per_hour=offer,
                note=payload.note,
                created_at=ref,
            )
            db.add(offer_ev)
            db.flush()
            neg.renter_seen_event_id = offer_ev.id

            auto_threshold = listing.auto_accept_price_per_hour
            if auto_threshold is not None and offer >= int(auto_threshold):
                created_booking, unavail_reason = _accept_in_current_tx(
                    db,
                    neg,
                    listing,
                    ref,
                    actor_user=renter,
                    actor_role=NegotiationActorRole.RENTER,
                    note=None,
                    auto_accept=True,
                )
            created_neg_id = neg.id

    if raise_exc is not None:
        raise raise_exc

    assert created_neg_id is not None
    if unavail_reason is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=unavail_reason)

    if created_booking is not None:
        qr_token = create_qr_token(created_booking, now=ref)
        generate_qr_png(created_booking, token=qr_token)

    logger.info("Negotiation #%d started cleanly.", created_neg_id)
    loaded = _load_negotiation_full(db, created_neg_id)
    assert loaded is not None
    return _to_negotiation_out(loaded, renter, include_events=True)  # type: ignore[return-value]


def perform_negotiation_action(
    db: Session,
    user: User,
    negotiation_id: int,
    payload: NegotiationActionIn,
    now: datetime | None = None,
) -> NegotiationDetailOut:
    """Execute COUNTER, ACCEPT, REJECT, or WITHDRAW atomically under BEGIN IMMEDIATE."""
    ref = _utc_now(now)

    # First perform lightweight existence/participant check so non-participants get 404
    # before touching the per-negotiation throttle map.
    probe = db.query(Negotiation).filter(Negotiation.id == negotiation_id).first()
    if probe is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Negotiation {negotiation_id} not found.",
        )
    if user.id not in (probe.renter_id, probe.owner_id):
        if user.role == UserRole.ADMIN:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Administrators have read-only access to negotiations.",
            )
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Negotiation {negotiation_id} not found.",
        )

    _check_action_rate_limit(negotiation_id)

    created_booking: Booking | None = None
    unavail_reason: str | None = None
    expired_on_read = False
    raise_exc: HTTPException | None = None

    with database_mod.begin_immediate(db):
        expire_stale_bookings(db, ref, commit=False)
        neg = _load_negotiation_full(db, negotiation_id)
        if neg is None or user.id not in (neg.renter_id, neg.owner_id):
            raise_exc = HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail=f"Negotiation {negotiation_id} not found.",
            )
        else:
            if _expire_single_negotiation_in_tx(db, neg, ref):
                expired_on_read = True
                db.flush()

            actor_role = (
                NegotiationActorRole.RENTER if user.id == neg.renter_id else NegotiationActorRole.OWNER
            )

            if expired_on_read or neg.status == NegotiationStatus.EXPIRED:
                raise_exc = HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Negotiation has expired because the turn window elapsed.",
                )
            elif neg.status != NegotiationStatus.OPEN:
                raise_exc = HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Negotiation is already {neg.status.value} and cannot be modified.",
                )
            elif payload.action == NegotiationActionKind.WITHDRAW:
                if actor_role != NegotiationActorRole.RENTER:
                    raise_exc = HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail="Only the driver (renter) can withdraw an open negotiation.",
                    )
                else:
                    neg.status = NegotiationStatus.WITHDRAWN
                    neg.updated_at = ref
                    ev = NegotiationEvent(
                        negotiation_id=neg.id,
                        actor_id=user.id,
                        actor_role=NegotiationActorRole.RENTER,
                        kind=NegotiationEventKind.WITHDRAW,
                        price_per_hour=None,
                        note=payload.note,
                        created_at=ref,
                    )
                    db.add(ev)
                    db.flush()
                    neg.renter_seen_event_id = ev.id
            elif (
                (actor_role == NegotiationActorRole.RENTER and neg.turn != NegotiationTurn.RENTER)
                or (actor_role == NegotiationActorRole.OWNER and neg.turn != NegotiationTurn.OWNER)
            ):
                raise_exc = HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail="Out-of-turn action: waiting on the other party to respond.",
                )
            elif payload.action == NegotiationActionKind.REJECT:
                neg.status = NegotiationStatus.REJECTED
                neg.updated_at = ref
                ev = NegotiationEvent(
                    negotiation_id=neg.id,
                    actor_id=user.id,
                    actor_role=actor_role,
                    kind=NegotiationEventKind.REJECT,
                    price_per_hour=None,
                    note=payload.note,
                    created_at=ref,
                )
                db.add(ev)
                db.flush()
                if actor_role == NegotiationActorRole.OWNER:
                    neg.owner_seen_event_id = ev.id
                else:
                    neg.renter_seen_event_id = ev.id
            elif payload.action == NegotiationActionKind.ACCEPT:
                listing = load_listing_with_schedule(db, neg.listing_id)
                created_booking, unavail_reason = _accept_in_current_tx(
                    db,
                    neg,
                    listing,
                    ref,
                    actor_user=user,
                    actor_role=actor_role,
                    note=payload.note,
                    auto_accept=False,
                )
            elif payload.action == NegotiationActionKind.COUNTER:
                if payload.price_per_hour is None:
                    raise_exc = HTTPException(
                        status_code=422,
                        detail="price_per_hour is required when submitting a counter offer.",
                    )
                else:
                    new_price = int(payload.price_per_hour)
                    events_sorted = sorted(neg.events, key=lambda e: (e.created_at, e.id))
                    renter_last, owner_last = _compute_renter_and_owner_prices(neg, events_sorted)
                    list_rate = int(neg.list_price_snapshot)
                    min_offer = _min_offer_for_rate(list_rate)

                    if actor_role == NegotiationActorRole.OWNER:
                        max_counters = int(settings.negotiation_max_owner_counters)
                        if max_counters == 0:
                            raise_exc = HTTPException(
                                status_code=status.HTTP_409_CONFLICT,
                                detail="Counter-offers are disabled in SIMPLE mode; only ACCEPT or REJECT is allowed.",
                            )
                        elif neg.owner_counters_used >= max_counters:
                            raise_exc = HTTPException(
                                status_code=status.HTTP_409_CONFLICT,
                                detail=(
                                    f"Owner counter limit ({max_counters}) reached; "
                                    "you can only accept or reject this offer."
                                ),
                            )
                        elif new_price < renter_last or new_price > list_rate:
                            raise_exc = HTTPException(
                                status_code=422,
                                detail=(
                                    f"Counter price Rs {new_price}/h must be between the driver's offer "
                                    f"(Rs {renter_last}/h) and the list rate (Rs {list_rate}/h)."
                                ),
                            )
                        elif owner_last is not None and new_price >= owner_last:
                            raise_exc = HTTPException(
                                status_code=422,
                                detail=(
                                    f"Owner counter must decrease strictly below your previous "
                                    f"counter of Rs {owner_last}/h."
                                ),
                            )
                        else:
                            neg.owner_counters_used = int(neg.owner_counters_used) + 1
                            neg.current_price = new_price
                            neg.turn = NegotiationTurn.RENTER
                            neg.expires_at = ref + timedelta(
                                minutes=float(settings.negotiation_turn_minutes)
                            )
                            neg.updated_at = ref
                            ev = NegotiationEvent(
                                negotiation_id=neg.id,
                                actor_id=user.id,
                                actor_role=NegotiationActorRole.OWNER,
                                kind=NegotiationEventKind.COUNTER,
                                price_per_hour=new_price,
                                note=payload.note,
                                created_at=ref,
                            )
                            db.add(ev)
                            db.flush()
                            neg.owner_seen_event_id = ev.id
                    else:
                        max_offers = int(settings.negotiation_max_renter_offers)
                        if neg.renter_offers_used >= max_offers:
                            raise_exc = HTTPException(
                                status_code=status.HTTP_409_CONFLICT,
                                detail=(
                                    f"Renter offer limit ({max_offers}) reached; "
                                    "you can only accept, reject, or withdraw."
                                ),
                            )
                        elif new_price < min_offer or new_price > list_rate:
                            raise_exc = HTTPException(
                                status_code=422,
                                detail=(
                                    f"Offer price Rs {new_price}/h must be between "
                                    f"Rs {min_offer}/h and Rs {list_rate}/h."
                                ),
                            )
                        elif new_price <= renter_last:
                            raise_exc = HTTPException(
                                status_code=422,
                                detail=(
                                    f"Driver offer must increase strictly above your previous "
                                    f"offer of Rs {renter_last}/h."
                                ),
                            )
                        else:
                            neg.renter_offers_used = int(neg.renter_offers_used) + 1
                            neg.current_price = new_price
                            neg.turn = NegotiationTurn.OWNER
                            neg.expires_at = ref + timedelta(
                                minutes=float(settings.negotiation_turn_minutes)
                            )
                            neg.updated_at = ref
                            ev = NegotiationEvent(
                                negotiation_id=neg.id,
                                actor_id=user.id,
                                actor_role=NegotiationActorRole.RENTER,
                                kind=NegotiationEventKind.COUNTER,
                                price_per_hour=new_price,
                                note=payload.note,
                                created_at=ref,
                            )
                            db.add(ev)
                            db.flush()
                            neg.renter_seen_event_id = ev.id

                            listing = load_listing_with_schedule(db, neg.listing_id)
                            auto_threshold = (
                                listing.auto_accept_price_per_hour if listing is not None else None
                            )
                            if auto_threshold is not None and new_price >= int(auto_threshold):
                                created_booking, unavail_reason = _accept_in_current_tx(
                                    db,
                                    neg,
                                    listing,
                                    ref,
                                    actor_user=user,
                                    actor_role=NegotiationActorRole.RENTER,
                                    note=None,
                                    auto_accept=True,
                                )

    if raise_exc is not None:
        raise raise_exc

    _record_action_timestamp(negotiation_id)

    if unavail_reason is not None:
        raise HTTPException(status_code=status.HTTP_409_CONFLICT, detail=unavail_reason)

    if created_booking is not None:
        qr_token = create_qr_token(created_booking, now=ref)
        generate_qr_png(created_booking, token=qr_token)

    logger.info("Negotiation #%d action %s completed.", negotiation_id, payload.action.value)
    db.expire_all()
    loaded = _load_negotiation_full(db, negotiation_id)
    assert loaded is not None
    return _to_negotiation_out(loaded, user, include_events=True)  # type: ignore[return-value]


def list_negotiations(
    db: Session,
    user: User,
    *,
    role_filter: str | None = None,
    status_filter: NegotiationStatus | None = None,
    now: datetime | None = None,
) -> list[NegotiationOut]:
    """Lazily expire stale negotiations and list threads visible to *user*."""
    ref = _utc_now(now)
    expire_stale_negotiations(db, ref)

    q = db.query(Negotiation).options(
        selectinload(Negotiation.events),
        selectinload(Negotiation.listing),
        selectinload(Negotiation.renter),
        selectinload(Negotiation.owner),
        selectinload(Negotiation.booking).selectinload(Booking.slot),
        selectinload(Negotiation.booking).selectinload(Booking.listing),
    )

    rf = (role_filter or "").strip().lower()
    if user.role == UserRole.ADMIN and rf == "all":
        pass
    elif rf == "renter":
        q = q.filter(Negotiation.renter_id == user.id)
    elif rf == "owner":
        q = q.filter(Negotiation.owner_id == user.id)
    elif user.role == UserRole.ADMIN and rf == "":
        q = q.filter(
            or_(Negotiation.renter_id == user.id, Negotiation.owner_id == user.id)
        )
    else:
        q = q.filter(
            or_(Negotiation.renter_id == user.id, Negotiation.owner_id == user.id)
        )

    if status_filter is not None:
        q = q.filter(Negotiation.status == status_filter)

    rows = q.order_by(Negotiation.updated_at.desc(), Negotiation.id.desc()).all()
    return [_to_negotiation_out(neg, user, include_events=False) for neg in rows]


def get_negotiation_detail(
    db: Session,
    user: User,
    negotiation_id: int,
    now: datetime | None = None,
) -> NegotiationDetailOut:
    """Lazily expire stale negotiations and return full thread if authorized."""
    ref = _utc_now(now)
    expire_stale_negotiations(db, ref)

    neg = _load_negotiation_full(db, negotiation_id)
    if neg is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Negotiation {negotiation_id} not found.",
        )
    _viewer_role_label(neg, user)
    return _to_negotiation_out(neg, user, include_events=True)  # type: ignore[return-value]


def mark_negotiation_seen(
    db: Session,
    user: User,
    negotiation_id: int,
    now: datetime | None = None,
) -> NegotiationSeenOut:
    """Advance participant's seen marker to the latest event id."""
    ref = _utc_now(now)
    probe = _load_negotiation_full(db, negotiation_id)
    if probe is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Negotiation {negotiation_id} not found.",
        )
    role = _viewer_role_label(probe, user)
    if role == "ADMIN":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Administrators have read-only access to negotiations.",
        )

    seen_id = 0
    with database_mod.begin_immediate(db):
        expire_stale_negotiations(db, ref, commit=False)
        neg = _load_negotiation_full(db, negotiation_id)
        assert neg is not None
        max_ev_id = max((e.id for e in neg.events), default=0)
        if role == "RENTER":
            neg.renter_seen_event_id = max(int(neg.renter_seen_event_id or 0), max_ev_id)
            seen_id = int(neg.renter_seen_event_id)
        else:
            neg.owner_seen_event_id = max(int(neg.owner_seen_event_id or 0), max_ev_id)
            seen_id = int(neg.owner_seen_event_id)
        db.flush()

    summary = get_negotiation_summary(db, user, now=ref)
    return NegotiationSeenOut(
        negotiation_id=negotiation_id,
        seen_event_id=seen_id,
        unseen_events=summary.unseen_events,
    )


def get_negotiation_summary(
    db: Session,
    user: User,
    now: datetime | None = None,
) -> NegotiationSummaryOut:
    """Return sidebar badge counts and latest unseen non-sensitive preview for *user*."""
    ref = _utc_now(now)
    expire_stale_negotiations(db, ref)

    rows = (
        db.query(Negotiation)
        .options(selectinload(Negotiation.events), selectinload(Negotiation.listing))
        .filter(or_(Negotiation.renter_id == user.id, Negotiation.owner_id == user.id))
        .all()
    )

    open_count = 0
    awaiting = 0
    unseen_total = 0
    latest_event_id = 0
    latest_unseen_id = 0
    latest_preview: str | None = None

    for neg in rows:
        is_renter = neg.renter_id == user.id
        if neg.status == NegotiationStatus.OPEN:
            open_count += 1
            if (is_renter and neg.turn == NegotiationTurn.RENTER) or (
                (not is_renter) and neg.turn == NegotiationTurn.OWNER
            ):
                awaiting += 1

        seen_id = int(neg.renter_seen_event_id if is_renter else neg.owner_seen_event_id)
        title = neg.listing.title if neg.listing else f"Listing #{neg.listing_id}"
        for ev in neg.events:
            if ev.id > latest_event_id:
                latest_event_id = ev.id
            if ev.id > seen_id:
                unseen_total += 1
                if ev.id > latest_unseen_id:
                    latest_unseen_id = ev.id
                    price_txt = f" at Rs {ev.price_per_hour}/h" if ev.price_per_hour else ""
                    latest_preview = f"{ev.kind.value.title()}{price_txt} on {title}"

    return NegotiationSummaryOut(
        open_count=open_count,
        awaiting_my_action=awaiting,
        unseen_events=unseen_total,
        latest_event_id=latest_event_id,
        latest_event_preview=latest_preview,
    )
