"""
seed.py — populate the database with admin user, 12 slots, demo users,
and 30 days of realistic parking history (spec §3, §11 L5).

History features:
  - Weekday vs weekend demand variation (busier Mon–Fri)
  - Hour-of-day peaks in DISPLAY_TZ (09:00–11:00 and 17:00–20:00)
  - ~10 % no-show rate (EXPIRED), ~5 % CANCELLED, ~85 % COMPLETED
  - Mixed CAR (~72 %) / BIKE (~28 %) vehicles
  - Payments computed using the real fee_engine.calculate_fee()
  - Hourly occupancy_history snapshots over all 30 days

Usage (from parking_system/ directory):
    python seed.py          # idempotent (skips history if already present)
    python seed.py --reset  # wipe tables and re-seed fresh 30-day dataset
"""
from __future__ import annotations

import argparse
import random
import sys
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).parent))

from dotenv import load_dotenv
load_dotenv(Path(__file__).parent / ".env")

from sqlalchemy.orm import Session

from backend.auth import ensure_admin_seeded, hash_password
from backend.config import settings
from backend.database import Base, SessionLocal, engine, reset_database_schema
from backend.models import (
    AvailabilityBlock,
    AvailabilityMode,
    AvailabilityRule,
    AvailabilityWindow,
    Booking,
    BookingStatus,
    GateDirection,
    GateLog,
    GateResult,
    Listing,
    ListingStatus,
    ListingType,
    Negotiation,
    NegotiationActorRole,
    NegotiationEvent,
    NegotiationEventKind,
    NegotiationStatus,
    NegotiationTurn,
    OccupancyHistory,
    Payment,
    PaymentMethod,
    PaymentStatus,
    Slot,
    User,
    UserRole,
    VehicleType,
    VehicleTypesAllowed,
)
from backend.services.analytics import ensure_slots_seeded
from backend.services.availability import availability_intervals
from backend.services.booking import list_free_slots_for_listing, natural_slot_key, scaled_daily_cap_for_booking
from backend.services.fee_engine import (
    calculate_booking_fee,
    calculate_fee,
    compute_commission,
    effective_listing_hourly_rate,
)

_DEMO_CUSTOMERS = [
    ("Aarav Mehta", "aarav.demo@parking.local"),
    ("Priya Nair", "priya.demo@parking.local"),
    ("Rohan Verma", "rohan.demo@parking.local"),
    ("Sneha Rao", "sneha.demo@parking.local"),
    ("Kavya Iyer", "kavya.demo@parking.local"),
    ("Vikram Singh", "vikram.demo@parking.local"),
]

_DEMO_OWNERS = [
    ("Siddharth Kulkarni", "owner1.demo@parking.local"),
    ("Meera Deshpande", "owner2.demo@parking.local"),
    ("Arjun Hegde", "owner3.demo@parking.local"),
    ("Divya Menon", "owner4.demo@parking.local"),
    ("Karthik Subramanian", "owner5.demo@parking.local"),
    ("Neha Joshi", "owner6.demo@parking.local"),
    ("Pranav Bhat", "owner7.demo@parking.local"),
    ("Anjali Sharma", "owner8.demo@parking.local"),
]

# 14 private spot specs spread ~0.45 km .. ~5.9 km around DEMO_CENTER (12.9716, 77.5946)
# Availability mix (Amendment A §A7):
#   - 3 ALWAYS (indices 0, 1, 2)
#   - 6 weekly office-hours (indices 3, 4, 5, 6, 7, 8)
#   - 2 overnight 20:00-08:00 (indices 9, 10)
#   - 2 weekend-only 00:00-24:00 Sat-Sun (indices 11, 12)
#   - 1 evening custom Mon-Sun 17:00-23:00 (index 13)
# Status mix: 11 APPROVED, 2 PENDING (#8, #13), 1 REJECTED (#10)
# Negotiable: 8 of 14 (~57%, several with private auto_accept_price_per_hour)
_PRIVATE_LISTING_SPECS = [
    {
        "owner_idx": 0,
        "title": "Church St Shaded Porch",
        "description": "Private paved bay 2 min from Church Street cafes. Easy turn-in access.",
        "locality": "MG Road",
        "address_private": "14 Church Street Cross, Lane 2, Shanthala Nagar",
        "lat": 12.9752,
        "lng": 77.5968,
        "vehicle_types": VehicleTypesAllowed.BOTH,
        "price_per_hour": 75,
        "bike_price_per_hour": 35,
        "daily_cap": 600,
        "negotiable": True,
        "auto_accept_price_per_hour": 65,
        "capacity": 2,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.ALWAYS,
        "block_today": True,
    },
    {
        "owner_idx": 1,
        "title": "Richmond Villa Gate Bay",
        "description": "Wide residential car bay behind sliding gate with night watchman.",
        "locality": "Richmond Town",
        "address_private": "27 Langford Gardens Gate B, Richmond Town",
        "lat": 12.9634,
        "lng": 77.5975,
        "vehicle_types": VehicleTypesAllowed.CAR,
        "price_per_hour": 55,
        "bike_price_per_hour": None,
        "daily_cap": 440,
        "negotiable": True,
        "auto_accept_price_per_hour": 48,
        "capacity": 2,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.ALWAYS,
        "future_until_days": 20,
    },
    {
        "owner_idx": 2,
        "title": "Shivajinagar Metro Annex",
        "description": "Two-wheeler & compact car yard near Shivajinagar bus terminus.",
        "locality": "Shivajinagar",
        "address_private": "8 Lady Curzon Road Annex, Shivajinagar",
        "lat": 12.9822,
        "lng": 77.5988,
        "vehicle_types": VehicleTypesAllowed.BOTH,
        "price_per_hour": 30,
        "bike_price_per_hour": 15,
        "daily_cap": None,
        "negotiable": False,
        "auto_accept_price_per_hour": None,
        "capacity": 3,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.ALWAYS,
    },
    {
        "owner_idx": 3,
        "title": "Ashok Nagar Office Bay",
        "description": "Workday driveway open Mon–Fri while family commutes.",
        "locality": "Richmond Town",
        "address_private": "41 Wood Street Courtyard, Ashok Nagar",
        "lat": 12.9602,
        "lng": 77.6032,
        "vehicle_types": VehicleTypesAllowed.CAR,
        "price_per_hour": 60,
        "bike_price_per_hour": None,
        "daily_cap": 480,
        "negotiable": True,
        "auto_accept_price_per_hour": 50,
        "capacity": 1,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "office",
    },
    {
        "owner_idx": 4,
        "title": "Ulsoor Lake View Driveway",
        "description": "Quiet tree-lined residential bay overlooking Ulsoor promenade.",
        "locality": "Ulsoor",
        "address_private": "19 Kensington Road Gate 3, Ulsoor",
        "lat": 12.9817,
        "lng": 77.6142,
        "vehicle_types": VehicleTypesAllowed.BOTH,
        "price_per_hour": 45,
        "bike_price_per_hour": 22,
        "daily_cap": None,
        "negotiable": True,
        "auto_accept_price_per_hour": None,
        "capacity": 2,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "office",
        "extra_window": True,
    },
    {
        "owner_idx": 5,
        "title": "Basavanagudi Heritage Carport",
        "description": "Covered cement-tile bay near Gandhi Bazaar main circle.",
        "locality": "Basavanagudi",
        "address_private": "63 DVG Road Inner Court, Basavanagudi",
        "lat": 12.9455,
        "lng": 77.5795,
        "vehicle_types": VehicleTypesAllowed.CAR,
        "price_per_hour": 35,
        "bike_price_per_hour": None,
        "daily_cap": 280,
        "negotiable": False,
        "auto_accept_price_per_hour": None,
        "capacity": 1,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "office",
    },
    {
        "owner_idx": 6,
        "title": "Domlur Flyover Two-Wheeler Shed",
        "description": "Dedicated sheltered bike bays steps from Domlur Ring Road.",
        "locality": "Domlur",
        "address_private": "112 2nd Cross Domlur Layout",
        "lat": 12.9610,
        "lng": 77.6285,
        "vehicle_types": VehicleTypesAllowed.BIKE,
        "price_per_hour": 20,
        "bike_price_per_hour": 20,
        "daily_cap": 150,
        "negotiable": False,
        "auto_accept_price_per_hour": None,
        "capacity": 3,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "office",
    },
    {
        "owner_idx": 7,
        "title": "Malleshwaram 8th Cross Stilt",
        "description": "Covered apartment stilt bay with security gate bell.",
        "locality": "Malleshwaram",
        "address_private": "16 8th Cross Sampige Road, Malleshwaram",
        "lat": 13.0012,
        "lng": 77.5712,
        "vehicle_types": VehicleTypesAllowed.BOTH,
        "price_per_hour": 40,
        "bike_price_per_hour": 20,
        "daily_cap": None,
        "negotiable": True,
        "auto_accept_price_per_hour": 35,
        "capacity": 2,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "office",
    },
    {
        "owner_idx": 0,
        "title": "Indiranagar 100ft Stilt Bay",
        "description": "Pending approval: spacious stilt slot off 100ft Road boutique row.",
        "locality": "Indiranagar",
        "address_private": "88 12th Main HAL 2nd Stage, Indiranagar",
        "lat": 12.9784,
        "lng": 77.6382,
        "vehicle_types": VehicleTypesAllowed.CAR,
        "price_per_hour": 80,
        "bike_price_per_hour": None,
        "daily_cap": 640,
        "negotiable": True,
        "auto_accept_price_per_hour": 70,
        "capacity": 1,
        "status": ListingStatus.PENDING,
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "office",
    },
    {
        "owner_idx": 1,
        "title": "Jayanagar 4th Block Night Lot",
        "description": "Lit overnight parking bay near Jayanagar shopping complex.",
        "locality": "Jayanagar",
        "address_private": "34 11th Main 4th Block, Jayanagar",
        "lat": 12.9295,
        "lng": 77.5815,
        "vehicle_types": VehicleTypesAllowed.BOTH,
        "price_per_hour": 25,
        "bike_price_per_hour": 12,
        "daily_cap": None,
        "negotiable": False,
        "auto_accept_price_per_hour": None,
        "capacity": 2,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "overnight",
    },
    {
        "owner_idx": 2,
        "title": "Koramangala Sony Signal Basement",
        "description": "Rejected spot placeholder for moderation demo.",
        "locality": "Koramangala",
        "address_private": "5 80ft Road 6th Block Basement",
        "lat": 12.9352,
        "lng": 77.6245,
        "vehicle_types": VehicleTypesAllowed.CAR,
        "price_per_hour": 65,
        "bike_price_per_hour": None,
        "daily_cap": 500,
        "negotiable": True,
        "auto_accept_price_per_hour": None,
        "capacity": 1,
        "status": ListingStatus.REJECTED,
        "rejection_reason": "Clearance height and gate signage photo needed before listing.",
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "overnight",
    },
    {
        "owner_idx": 3,
        "title": "Indiranagar Metro Weekend Bay",
        "description": "Weekend-only residential spot free all day Sat & Sun near CMH Road.",
        "locality": "Indiranagar",
        "address_private": "71 CMH Road 1st Stage, Indiranagar",
        "lat": 12.9675,
        "lng": 77.6462,
        "vehicle_types": VehicleTypesAllowed.BOTH,
        "price_per_hour": 50,
        "bike_price_per_hour": 25,
        "daily_cap": 380,
        "negotiable": True,
        "auto_accept_price_per_hour": 42,
        "capacity": 2,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "weekend",
        "extra_window": True,
    },
    {
        "owner_idx": 4,
        "title": "Koramangala 4th Block Weekend Pad",
        "description": "Spacious bungalow courtyard reserved for weekend visitors.",
        "locality": "Koramangala",
        "address_private": "22 17th Main 4th Block, Koramangala",
        "lat": 12.9332,
        "lng": 77.6318,
        "vehicle_types": VehicleTypesAllowed.CAR,
        "price_per_hour": 55,
        "bike_price_per_hour": None,
        "daily_cap": None,
        "negotiable": False,
        "auto_accept_price_per_hour": None,
        "capacity": 1,
        "status": ListingStatus.APPROVED,
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "weekend",
    },
    {
        "owner_idx": 5,
        "title": "Malleshwaram Evening Courtyard",
        "description": "Pending evening-hours courtyard slot near Orion Mall side road.",
        "locality": "Malleshwaram",
        "address_private": "9 15th Cross West Margosa Road",
        "lat": 13.0125,
        "lng": 77.5592,
        "vehicle_types": VehicleTypesAllowed.BIKE,
        "price_per_hour": 22,
        "bike_price_per_hour": 22,
        "daily_cap": None,
        "negotiable": False,
        "auto_accept_price_per_hour": None,
        "capacity": 2,
        "status": ListingStatus.PENDING,
        "mode": AvailabilityMode.SCHEDULED,
        "sched_kind": "evening",
    },
]

# Hourly arrival weights (0..23 in DISPLAY_TZ): morning 9-11 & evening 17-20 peaks
_HOUR_WEIGHTS = [
    1, 1, 1, 1, 1, 2,   # 00-05
    4, 8, 14, 22, 24, 18,  # 06-11 (morning peak)
    15, 14, 13, 14, 18, 25,  # 12-17
    26, 22, 14, 8, 4, 2,   # 18-23 (evening peak)
]


def _ensure_users_batch(
    db: Session, entries: list[tuple[str, str]], now: datetime
) -> list[User]:
    users: list[User] = []
    pw_hash = hash_password("DemoPass123")
    for name, email in entries:
        u = db.query(User).filter(User.email == email).first()
        if u is None:
            u = User(
                name=name,
                email=email,
                password_hash=pw_hash,
                role=UserRole.USER,
                created_at=now - timedelta(days=35),
            )
            db.add(u)
            db.flush()
        users.append(u)
    return users


def _ensure_demo_users(db: Session, now: datetime) -> list[User]:
    return _ensure_users_batch(db, _DEMO_CUSTOMERS, now)


def _seed_marketplace_listings(
    db: Session,
    owners: list[User],
    customers: list[User],
    ref: datetime,
    tz: ZoneInfo,
    *,
    days: int = 30,
    seed_val: int = 42,
) -> dict[str, int]:
    """Seed 14 deterministic PRIVATE listings + schedules + reservations + completed history."""
    if db.query(Listing).filter(Listing.type == ListingType.PRIVATE).count() > 0:
        return {"listings": 0, "reserved_bookings": 0, "completed_bookings": 0, "completed_payments": 0}

    city = settings.demo_city or "Bengaluru"
    base_from = ref.replace(second=0, microsecond=0) - timedelta(days=1)
    created_listings: list[Listing] = []
    listing_slots_map: dict[int, list[Slot]] = {}

    for spec in _PRIVATE_LISTING_SPECS:
        owner = owners[spec["owner_idx"]]
        until_dt = (
            ref.replace(minute=0, second=0, microsecond=0) + timedelta(days=spec["future_until_days"])
            if spec.get("future_until_days")
            else None
        )
        approved_at = base_from if spec["status"] == ListingStatus.APPROVED else None
        listing = Listing(
            owner_id=owner.id,
            type=ListingType.PRIVATE,
            title=spec["title"],
            description=spec["description"],
            locality=spec["locality"],
            city=city,
            address_private=spec["address_private"],
            lat=float(spec["lat"]),
            lng=float(spec["lng"]),
            vehicle_types=spec["vehicle_types"],
            price_per_hour=spec["price_per_hour"],
            bike_price_per_hour=spec["bike_price_per_hour"],
            daily_cap=spec["daily_cap"],
            negotiable=spec["negotiable"],
            auto_accept_price_per_hour=spec["auto_accept_price_per_hour"],
            capacity=spec["capacity"],
            status=spec["status"],
            rejection_reason=spec.get("rejection_reason"),
            approved_at=approved_at,
            tz=settings.display_tz,
            availability_mode=spec["mode"],
            available_from_utc=base_from,
            available_until_utc=until_dt,
            min_booking_minutes=30,
            max_booking_minutes=1440,
            created_at=base_from,
        )
        db.add(listing)
        db.flush()

        slots_for_listing: list[Slot] = []
        for idx in range(1, int(spec["capacity"]) + 1):
            slot = Slot(
                listing_id=listing.id,
                label=f"P{idx}",
                zone="PVT",
                roi_json=None,
                is_maintenance=False,
                cv_occupied=False,
            )
            db.add(slot)
            slots_for_listing.append(slot)
        db.flush()
        listing_slots_map[listing.id] = slots_for_listing

        sched_kind = spec.get("sched_kind")
        if spec["mode"] == AvailabilityMode.SCHEDULED:
            if sched_kind == "office":
                for wd in range(5):
                    db.add(
                        AvailabilityRule(
                            listing_id=listing.id,
                            weekday=wd,
                            start_time="09:00",
                            end_time="18:00",
                        )
                    )
            elif sched_kind == "overnight":
                for wd in range(7):
                    db.add(
                        AvailabilityRule(
                            listing_id=listing.id,
                            weekday=wd,
                            start_time="20:00",
                            end_time="08:00",
                        )
                    )
            elif sched_kind == "weekend":
                for wd in (5, 6):
                    db.add(
                        AvailabilityRule(
                            listing_id=listing.id,
                            weekday=wd,
                            start_time="00:00",
                            end_time="24:00",
                        )
                    )
            elif sched_kind == "evening":
                for wd in range(7):
                    db.add(
                        AvailabilityRule(
                            listing_id=listing.id,
                            weekday=wd,
                            start_time="17:00",
                            end_time="23:00",
                        )
                    )

        if spec.get("extra_window"):
            local_plus_2 = (ref.astimezone(tz) + timedelta(days=2)).date()
            w_st = datetime(local_plus_2.year, local_plus_2.month, local_plus_2.day, 10, 0, tzinfo=tz).astimezone(timezone.utc)
            w_en = w_st + timedelta(hours=6)
            db.add(
                AvailabilityWindow(
                    listing_id=listing.id,
                    start_utc=w_st,
                    end_utc=w_en,
                    note="Extra seeded daytime opening",
                )
            )

        if spec.get("block_today"):
            # Block today 14:00-15:00 local (or now+4h..+5h so today stays visibly split)
            b_st = ref.replace(minute=0, second=0, microsecond=0) + timedelta(hours=4)
            b_en = b_st + timedelta(hours=1)
            db.add(
                AvailabilityBlock(
                    listing_id=listing.id,
                    start_utc=b_st,
                    end_utc=b_en,
                    reason="Owner errand block",
                )
            )

        db.flush()
        created_listings.append(listing)

    # Refresh relationships so availability_intervals sees inserted rules/windows/blocks
    db.expire_all()
    reserved_count = 0
    # Seed 3 future RESERVED bookings on distinct APPROVED listings so some slots are partly busy
    # Pick indices: 0 (ALWAYS cap=2), 1 (ALWAYS cap=2), and first available scheduled (#3 or #4)
    target_indices = [0, 1, 2]
    for k, li_idx in enumerate(target_indices):
        listing_obj = db.query(Listing).filter(Listing.id == created_listings[li_idx].id).first()
        if listing_obj is None or listing_obj.status != ListingStatus.APPROVED:
            continue
        slots_here = sorted(listing_obj.slots, key=lambda s: s.label)
        if not slots_here:
            continue
        # Pick a guaranteed available future 2h span in the next 48 hours
        ivs = availability_intervals(listing_obj, ref + timedelta(hours=2 + k), ref + timedelta(days=2))
        if not ivs:
            continue
        iv_s, iv_e = ivs[0]
        if (iv_e - iv_s) < timedelta(hours=1):
            continue
        b_start = iv_s.replace(minute=0, second=0, microsecond=0)
        if b_start < iv_s:
            b_start += timedelta(minutes=30)
        b_end = min(iv_e, b_start + timedelta(hours=2))
        if (b_end - b_start) < timedelta(minutes=30):
            continue
        renter = customers[k % len(customers)]
        vtype = VehicleType.CAR if listing_obj.vehicle_types != VehicleTypesAllowed.BIKE else VehicleType.BIKE
        eff_rate = listing_obj.bike_price_per_hour if (vtype == VehicleType.BIKE and listing_obj.bike_price_per_hour) else listing_obj.price_per_hour
        db.add(
            Booking(
                user_id=renter.id,
                slot_id=slots_here[0].id,
                listing_id=listing_obj.id,
                vehicle_number=f"KA01PVT{101 + k}",
                vehicle_type=vtype,
                start_time=b_start,
                end_time=b_end,
                status=BookingStatus.RESERVED,
                rate_snapshot=eff_rate,
                daily_cap_snapshot=listing_obj.daily_cap,
                commission_pct_snapshot=int(settings.commission_pct),
                created_at=ref,
            )
        )
        reserved_count += 1

    demo_neg_bookings = _seed_demo_negotiations(db, created_listings, customers, ref)
    reserved_count += demo_neg_bookings

    completed_stats = _seed_completed_marketplace_bookings(
        db, created_listings, customers, ref, tz, days=days, seed_val=seed_val
    )

    return {
        "listings": len(created_listings),
        "reserved_bookings": reserved_count,
        "completed_bookings": completed_stats["bookings"],
        "completed_payments": completed_stats["payments"],
    }


def _seed_completed_marketplace_bookings(
    db: Session,
    created_listings: list[Listing],
    customers: list[User],
    ref: datetime,
    tz: ZoneInfo,
    *,
    days: int = 30,
    seed_val: int = 42,
) -> dict[str, int]:
    """
    Seed 25 deterministic COMPLETED marketplace bookings across approved PRIVATE listings
    so owner earnings, platform commission, and admin marketplace analytics are rich out of the box.
    Computed through calculate_booking_fee() + compute_commission() with matching GateLogs.
    """
    approved_private = [
        db.query(Listing).filter(Listing.id == lst.id).first()
        for lst in created_listings
        if lst.status == ListingStatus.APPROVED and lst.type == ListingType.PRIVATE
    ]
    approved_private = [lst for lst in approved_private if lst is not None and lst.slots]
    if not approved_private or not customers:
        return {"bookings": 0, "payments": 0}

    rng = random.Random(int(seed_val) + 909)
    max_lookback = max(2, days - 1)
    ref_local = ref.astimezone(tz)
    weekday_offsets: list[int] = []
    weekend_offsets: list[int] = []
    for d_off in range(1, max_lookback + 1):
        wd = (ref_local - timedelta(days=d_off)).weekday()
        if wd < 5:
            weekday_offsets.append(d_off)
        else:
            weekend_offsets.append(d_off)
    if not weekday_offsets:
        weekday_offsets = list(range(1, max_lookback + 1))
    if not weekend_offsets:
        weekend_offsets = weekday_offsets

    # Spread 25 completed bookings across distinct listings/slots with ~80% weekday weighting
    target_total = 25
    slot_day_seq: dict[tuple[int, int], int] = {}
    bookings_batch: list[Booking] = []
    durations_pool = [60, 90, 120, 180, 240]

    for i in range(target_total):
        lst = approved_private[i % len(approved_private)]
        slots_here = sorted(lst.slots, key=natural_slot_key)
        chosen_slot = slots_here[i % len(slots_here)]

        if i % 5 == 0 and weekend_offsets:
            d_off = weekend_offsets[(i // 5) % len(weekend_offsets)]
        else:
            d_off = weekday_offsets[i % len(weekday_offsets)]

        seq = slot_day_seq.get((chosen_slot.id, d_off), 0)
        slot_day_seq[(chosen_slot.id, d_off)] = seq + 1

        local_day = (ref_local - timedelta(days=d_off)).date()
        start_hour = 9 + (seq * 3) % 10
        start_local = datetime(local_day.year, local_day.month, local_day.day, start_hour, 0, tzinfo=tz)
        start_utc = start_local.astimezone(timezone.utc)
        dur_mins = durations_pool[i % len(durations_pool)]
        end_utc = start_utc + timedelta(minutes=dur_mins)

        # Clamp strictly into the completed past (never overlapping future demo bookings)
        latest_exit = ref - timedelta(hours=3)
        if end_utc >= latest_exit:
            start_utc = latest_exit - timedelta(minutes=dur_mins + 45)
            end_utc = start_utc + timedelta(minutes=dur_mins)

        entry_utc = start_utc + timedelta(minutes=rng.randint(0, 6))
        overstay = 25 if (i % 6 == 0) else 0
        exit_utc = end_utc + timedelta(minutes=overstay)
        if exit_utc >= ref - timedelta(minutes=10):
            exit_utc = ref - timedelta(minutes=10)
            if exit_utc <= entry_utc + timedelta(minutes=30):
                start_utc = exit_utc - timedelta(minutes=dur_mins)
                end_utc = exit_utc
                entry_utc = start_utc + timedelta(minutes=2)

        if lst.vehicle_types == VehicleTypesAllowed.BIKE:
            vtype = VehicleType.BIKE
        elif lst.vehicle_types == VehicleTypesAllowed.CAR:
            vtype = VehicleType.CAR
        else:
            vtype = VehicleType.BIKE if (i % 4 == 3) else VehicleType.CAR

        eff_rate = effective_listing_hourly_rate(
            vehicle_type=vtype,
            price_per_hour=lst.price_per_hour,
            bike_price_per_hour=lst.bike_price_per_hour,
        )
        cap_snap = scaled_daily_cap_for_booking(lst, effective_rate=eff_rate)
        renter = customers[i % len(customers)]

        bk = Booking(
            user_id=renter.id,
            slot_id=chosen_slot.id,
            listing_id=lst.id,
            vehicle_number=f"KA01MK{200 + i}",
            vehicle_type=vtype,
            start_time=start_utc,
            end_time=end_utc,
            status=BookingStatus.COMPLETED,
            entry_time=entry_utc,
            exit_time=exit_utc,
            rate_snapshot=eff_rate,
            daily_cap_snapshot=cap_snap,
            commission_pct_snapshot=int(settings.commission_pct),
            created_at=start_utc - timedelta(hours=4),
        )
        db.add(bk)
        bookings_batch.append(bk)

    db.flush()

    payments_added = 0
    for idx, bk in enumerate(bookings_batch):
        bd = calculate_booking_fee(bk, entry=bk.entry_time, exit_dt=bk.exit_time)
        pf, oe = compute_commission(bd.total, int(bk.commission_pct_snapshot))
        db.add(
            GateLog(
                timestamp=bk.entry_time,
                direction=GateDirection.ENTRY,
                booking_id=bk.id,
                result=GateResult.GRANTED,
                reason=f"Seeded marketplace entry for {bk.vehicle_number}.",
            )
        )
        db.add(
            GateLog(
                timestamp=bk.exit_time,
                direction=GateDirection.EXIT,
                booking_id=bk.id,
                result=GateResult.GRANTED,
                reason=f"Seeded marketplace exit (Rs {bd.total}).",
            )
        )
        if bd.total > 0:
            method = PaymentMethod.MOCK_UPI if (idx % 3 != 0) else PaymentMethod.MOCK_CARD
            db.add(
                Payment(
                    booking_id=bk.id,
                    amount=Decimal(bd.total),
                    base_fee=Decimal(bd.base_fee),
                    overstay_fee=Decimal(bd.overstay_fee),
                    platform_fee=pf,
                    owner_earning=oe,
                    method=method,
                    status=PaymentStatus.COMPLETED,
                    paid_at=bk.exit_time,
                )
            )
            payments_added += 1

    db.flush()
    return {"bookings": len(bookings_batch), "payments": payments_added}


def _find_free_demo_window(
    db: Session,
    listing: Listing,
    ref: datetime,
    *,
    offset_hours: int = 8,
    duration_hours: int = 2,
) -> tuple[datetime, datetime, Slot] | None:
    """Find a deterministic available 2h window with at least one unbooked slot."""
    reloaded = (
        db.query(Listing)
        .filter(Listing.id == listing.id)
        .first()
    )
    if reloaded is None or reloaded.status != ListingStatus.APPROVED or not reloaded.slots:
        return None
    search_start = (ref + timedelta(hours=offset_hours)).replace(minute=0, second=0, microsecond=0)
    search_end = search_start + timedelta(days=7)
    ivs = availability_intervals(reloaded, search_start, search_end)
    for iv_s, iv_e in ivs:
        cand_s = iv_s.replace(minute=0, second=0, microsecond=0)
        if cand_s < iv_s:
            cand_s += timedelta(minutes=30)
        cand_e = cand_s + timedelta(hours=duration_hours)
        if cand_e > iv_e:
            continue
        bookings_by_slot: dict[int, list[Booking]] = {}
        for slot in sorted(reloaded.slots, key=natural_slot_key):
            bookings_by_slot[slot.id] = [
                b for b in slot.bookings if b.status in (BookingStatus.RESERVED, BookingStatus.ACTIVE)
            ]
        free_slots, _ = list_free_slots_for_listing(reloaded, bookings_by_slot, cand_s, cand_e, ref)
        if free_slots:
            return cand_s, cand_e, free_slots[0]
    return None


def _seed_demo_negotiations(
    db: Session,
    created_listings: list[Listing],
    customers: list[User],
    ref: datetime,
) -> int:
    """
    Seed 3 deterministic demo negotiations:
      1. OPEN awaiting owner response
      2. ACCEPTED paired with a RESERVED negotiated booking
      3. REJECTED with cooldown metadata / fallback defaults
    Returns the number of RESERVED bookings created (1 when ACCEPTED succeeds).
    """
    if db.query(Negotiation).count() > 0 or not customers:
        return 0

    neg_approved = [
        lst for lst in created_listings
        if lst.status == ListingStatus.APPROVED and lst.negotiable
    ]
    if len(neg_approved) < 3:
        return 0

    driver = customers[0]  # aarav.demo@parking.local sees all 3 states cleanly
    turn_mins = float(settings.negotiation_turn_minutes)
    created_bookings = 0

    # 1) OPEN awaiting owner (Listing #0: Church St Shaded Porch, rate=75, auto_accept=65)
    l_open = neg_approved[0]
    win_open = _find_free_demo_window(db, l_open, ref, offset_hours=8, duration_hours=2)
    if win_open is not None:
        s_dt, e_dt, _ = win_open
        vtype = VehicleType.CAR if l_open.vehicle_types != VehicleTypesAllowed.BIKE else VehicleType.BIKE
        eff = effective_listing_hourly_rate(
            vehicle_type=vtype,
            price_per_hour=l_open.price_per_hour,
            bike_price_per_hour=l_open.bike_price_per_hour,
        )
        offer_open = max((eff + 1) // 2, eff - 20)
        if l_open.auto_accept_price_per_hour is not None and offer_open >= l_open.auto_accept_price_per_hour:
            offer_open = max((eff + 1) // 2, l_open.auto_accept_price_per_hour - 5)
        n_open = Negotiation(
            listing_id=l_open.id,
            renter_id=driver.id,
            owner_id=l_open.owner_id,
            vehicle_type=vtype,
            vehicle_number="KA01AB2048",
            start_utc=s_dt,
            end_utc=e_dt,
            list_price_snapshot=eff,
            current_price=offer_open,
            status=NegotiationStatus.OPEN,
            turn=NegotiationTurn.OWNER,
            renter_offers_used=1,
            owner_counters_used=0,
            expires_at=ref + timedelta(minutes=turn_mins),
            booking_id=None,
            renter_seen_event_id=0,
            owner_seen_event_id=0,
            created_at=ref - timedelta(minutes=4),
            updated_at=ref - timedelta(minutes=4),
        )
        db.add(n_open)
        db.flush()
        ev_open = NegotiationEvent(
            negotiation_id=n_open.id,
            actor_id=driver.id,
            actor_role=NegotiationActorRole.RENTER,
            kind=NegotiationEventKind.OFFER,
            price_per_hour=offer_open,
            note="Arriving for a 2h studio meeting nearby; can we agree on this rate?",
            created_at=ref - timedelta(minutes=4),
        )
        db.add(ev_open)
        db.flush()
        n_open.renter_seen_event_id = ev_open.id

    # 2) ACCEPTED with its paired RESERVED booking (Listing #1: Richmond Villa Gate Bay)
    l_acc = neg_approved[1]
    win_acc = _find_free_demo_window(db, l_acc, ref, offset_hours=12, duration_hours=2)
    if win_acc is not None:
        s_dt, e_dt, chosen_slot = win_acc
        vtype = VehicleType.CAR if l_acc.vehicle_types != VehicleTypesAllowed.BIKE else VehicleType.BIKE
        eff = effective_listing_hourly_rate(
            vehicle_type=vtype,
            price_per_hour=l_acc.price_per_hour,
            bike_price_per_hour=l_acc.bike_price_per_hour,
        )
        init_offer = max((eff + 1) // 2, eff - 15)
        agreed = max(init_offer, eff - 7)
        list_cap_snap = scaled_daily_cap_for_booking(l_acc, effective_rate=eff)
        neg_cap_snap = (
            max(1, (list_cap_snap * agreed + eff - 1) // eff)
            if list_cap_snap is not None
            else None
        )
        n_acc = Negotiation(
            listing_id=l_acc.id,
            renter_id=driver.id,
            owner_id=l_acc.owner_id,
            vehicle_type=vtype,
            vehicle_number="KA01AB2048",
            start_utc=s_dt,
            end_utc=e_dt,
            list_price_snapshot=eff,
            current_price=agreed,
            status=NegotiationStatus.ACCEPTED,
            turn=NegotiationTurn.RENTER,
            renter_offers_used=1,
            owner_counters_used=1,
            expires_at=ref + timedelta(minutes=turn_mins),
            booking_id=None,
            renter_seen_event_id=0,
            owner_seen_event_id=0,
            created_at=ref - timedelta(hours=2),
            updated_at=ref - timedelta(hours=1, minutes=30),
        )
        db.add(n_acc)
        db.flush()

        booked = Booking(
            user_id=driver.id,
            slot_id=chosen_slot.id,
            listing_id=l_acc.id,
            vehicle_number="KA01AB2048",
            vehicle_type=vtype,
            start_time=s_dt,
            end_time=e_dt,
            status=BookingStatus.RESERVED,
            rate_snapshot=agreed,
            daily_cap_snapshot=neg_cap_snap,
            commission_pct_snapshot=int(settings.commission_pct),
            negotiation_id=n_acc.id,
            created_at=ref - timedelta(hours=1, minutes=30),
        )
        db.add(booked)
        db.flush()
        n_acc.booking_id = booked.id

        ev1 = NegotiationEvent(
            negotiation_id=n_acc.id,
            actor_id=driver.id,
            actor_role=NegotiationActorRole.RENTER,
            kind=NegotiationEventKind.OFFER,
            price_per_hour=init_offer,
            note="Evening dinner stop nearby.",
            created_at=ref - timedelta(hours=2),
        )
        ev2 = NegotiationEvent(
            negotiation_id=n_acc.id,
            actor_id=l_acc.owner_id,
            actor_role=NegotiationActorRole.OWNER,
            kind=NegotiationEventKind.COUNTER,
            price_per_hour=agreed,
            note="Happy to meet in the middle at the gated bay.",
            created_at=ref - timedelta(hours=1, minutes=45),
        )
        ev3 = NegotiationEvent(
            negotiation_id=n_acc.id,
            actor_id=driver.id,
            actor_role=NegotiationActorRole.RENTER,
            kind=NegotiationEventKind.ACCEPT,
            price_per_hour=agreed,
            note="Confirmed, see you then!",
            created_at=ref - timedelta(hours=1, minutes=30),
        )
        db.add_all([ev1, ev2, ev3])
        db.flush()
        n_acc.renter_seen_event_id = ev3.id
        n_acc.owner_seen_event_id = ev3.id
        created_bookings += 1

    # 3) REJECTED demo negotiation (on 3rd negotiable listing)
    l_rej = neg_approved[2]
    win_rej = _find_free_demo_window(db, l_rej, ref, offset_hours=24, duration_hours=2)
    if win_rej is None:
        s_dt = (ref + timedelta(days=2)).replace(minute=0, second=0, microsecond=0)
        e_dt = s_dt + timedelta(hours=2)
    else:
        s_dt, e_dt, _ = win_rej
    vtype_rej = VehicleType.CAR if l_rej.vehicle_types != VehicleTypesAllowed.BIKE else VehicleType.BIKE
    eff_rej = effective_listing_hourly_rate(
        vehicle_type=vtype_rej,
        price_per_hour=l_rej.price_per_hour,
        bike_price_per_hour=l_rej.bike_price_per_hour,
    )
    low_offer = (eff_rej + 1) // 2
    n_rej = Negotiation(
        listing_id=l_rej.id,
        renter_id=driver.id,
        owner_id=l_rej.owner_id,
        vehicle_type=vtype_rej,
        vehicle_number="KA01AB2048",
        start_utc=s_dt,
        end_utc=e_dt,
        list_price_snapshot=eff_rej,
        current_price=low_offer,
        status=NegotiationStatus.REJECTED,
        turn=NegotiationTurn.OWNER,
        renter_offers_used=1,
        owner_counters_used=0,
        expires_at=ref + timedelta(minutes=turn_mins),
        booking_id=None,
        renter_seen_event_id=0,
        owner_seen_event_id=0,
        created_at=ref - timedelta(hours=3),
        updated_at=ref - timedelta(minutes=15),
    )
    db.add(n_rej)
    db.flush()
    rej_e1 = NegotiationEvent(
        negotiation_id=n_rej.id,
        actor_id=driver.id,
        actor_role=NegotiationActorRole.RENTER,
        kind=NegotiationEventKind.OFFER,
        price_per_hour=low_offer,
        note="Half-rate morning offer.",
        created_at=ref - timedelta(hours=3),
    )
    rej_e2 = NegotiationEvent(
        negotiation_id=n_rej.id,
        actor_id=l_rej.owner_id,
        actor_role=NegotiationActorRole.OWNER,
        kind=NegotiationEventKind.REJECT,
        price_per_hour=None,
        note="Driveway reserved for family visitors that afternoon.",
        created_at=ref - timedelta(minutes=15),
    )
    db.add_all([rej_e1, rej_e2])
    db.flush()
    n_rej.owner_seen_event_id = rej_e2.id

    db.flush()
    return created_bookings


def seed_database(
    db: Session | None = None,
    days: int = 30,
    reset: bool = False,
    seed_val: int = 42,
    now: datetime | None = None,
) -> dict[str, int]:
    """
    Seed admin, demo users, 12 slots, and *days* days of realistic history.
    Returns summary counts of inserted records.
    """
    if reset:
        reset_database_schema(engine)
    else:
        Base.metadata.create_all(bind=engine)

    owns_session = db is None
    session = db if db is not None else SessionLocal()

    try:
        ref = now or datetime.now(timezone.utc)
        tz = ZoneInfo(settings.display_tz)

        ensure_admin_seeded(session)
        slots = ensure_slots_seeded(session)
        users = _ensure_demo_users(session, ref)
        owners = _ensure_users_batch(session, _DEMO_OWNERS, ref)
        session.commit()

        existing_history = session.query(OccupancyHistory).count()
        if existing_history > 0 and not reset:
            return {
                "bookings": session.query(Booking).count(),
                "payments": session.query(Payment).count(),
                "occupancy_history": existing_history,
                "listings": session.query(Listing).count(),
            }

        rng = random.Random(seed_val)
        slot_busy_until: dict[int, datetime] = {
            s.id: ref - timedelta(days=days + 1) for s in slots
        }

        bookings_created: list[Booking] = []
        completed_intervals: list[tuple[datetime, datetime]] = []
        plate_seq = 1000

        start_local_day = (ref - timedelta(days=days)).astimezone(tz).date()
        end_local_day = ref.astimezone(tz).date()

        cur_day = start_local_day
        while cur_day <= end_local_day:
            is_weekday = cur_day.weekday() < 5
            daily_target = rng.randint(19, 25) if is_weekday else rng.randint(10, 14)

            chosen_hours = sorted(rng.choices(range(24), weights=_HOUR_WEIGHTS, k=daily_target))
            for hour in chosen_hours:
                minute = rng.randint(0, 50)
                local_start = datetime(
                    cur_day.year, cur_day.month, cur_day.day, hour, minute, tzinfo=tz
                )
                start_utc = local_start.astimezone(timezone.utc)

                # Stop before current time so historical bookings remain in the past
                if start_utc >= ref - timedelta(hours=2):
                    continue

                # Pick a free slot that does not overlap at start_utc
                candidate_slots = list(slots)
                rng.shuffle(candidate_slots)
                chosen_slot = next(
                    (s for s in candidate_slots if slot_busy_until[s.id] <= start_utc),
                    None,
                )
                if chosen_slot is None:
                    continue

                duration_mins = rng.choice([45, 60, 90, 120, 180, 240, 360, 480])
                end_utc = start_utc + timedelta(minutes=duration_mins)
                if end_utc >= ref - timedelta(minutes=20):
                    end_utc = ref - timedelta(minutes=20)
                if end_utc - start_utc < timedelta(minutes=30):
                    continue

                roll = rng.random()
                if roll < 0.10:
                    status_val = BookingStatus.EXPIRED
                elif roll < 0.15:
                    status_val = BookingStatus.CANCELLED
                else:
                    status_val = BookingStatus.COMPLETED

                vtype = VehicleType.BIKE if rng.random() < 0.28 else VehicleType.CAR
                user = rng.choice(users)
                plate_seq += 1
                state_code = rng.choice(["KA01", "MH12", "DL04", "TN09"])
                plate = f"{state_code}EV{plate_seq}"

                entry_utc = None
                exit_utc = None
                if status_val == BookingStatus.COMPLETED:
                    arrival_jitter = rng.randint(-5, 10)
                    entry_utc = start_utc + timedelta(minutes=arrival_jitter)
                    if rng.random() < 0.22:
                        # ~22% have realistic overstay 15-85 min
                        overstay = rng.randint(15, 85)
                        exit_utc = end_utc + timedelta(minutes=overstay)
                    else:
                        early_exit = rng.randint(0, max(0, duration_mins - 20))
                        exit_utc = max(entry_utc + timedelta(minutes=20), end_utc - timedelta(minutes=early_exit))
                    if exit_utc >= ref - timedelta(minutes=5):
                        exit_utc = ref - timedelta(minutes=5)
                    if exit_utc <= entry_utc:
                        exit_utc = entry_utc + timedelta(minutes=25)
                    slot_busy_until[chosen_slot.id] = exit_utc + timedelta(minutes=5)
                    completed_intervals.append((entry_utc, exit_utc))
                else:
                    slot_busy_until[chosen_slot.id] = start_utc + timedelta(minutes=15)

                b = Booking(
                    user_id=user.id,
                    slot_id=chosen_slot.id,
                    listing_id=chosen_slot.listing_id,
                    vehicle_number=plate,
                    vehicle_type=vtype,
                    start_time=start_utc,
                    end_time=end_utc,
                    status=status_val,
                    entry_time=entry_utc,
                    exit_time=exit_utc,
                    rate_snapshot=None,
                    daily_cap_snapshot=None,
                    commission_pct_snapshot=0,
                    created_at=start_utc - timedelta(hours=rng.randint(1, 12)),
                )
                session.add(b)
                bookings_created.append(b)

            cur_day += timedelta(days=1)

        session.flush()

        # Compute real payments & gate logs for COMPLETED / EXPIRED bookings
        payments_to_add: list[Payment] = []
        logs_to_add: list[GateLog] = []
        for b in bookings_created:
            if b.status == BookingStatus.COMPLETED and b.entry_time and b.exit_time:
                bd = calculate_fee(b.entry_time, b.exit_time, b.end_time, b.vehicle_type)
                logs_to_add.append(
                    GateLog(
                        timestamp=b.entry_time,
                        direction=GateDirection.ENTRY,
                        booking_id=b.id,
                        result=GateResult.GRANTED,
                        reason=f"Seeded entry for {b.vehicle_number}.",
                    )
                )
                logs_to_add.append(
                    GateLog(
                        timestamp=b.exit_time,
                        direction=GateDirection.EXIT,
                        booking_id=b.id,
                        result=GateResult.GRANTED,
                        reason=f"Seeded exit (Rs {bd.total}).",
                    )
                )
                if bd.total > 0:
                    method = PaymentMethod.MOCK_UPI if rng.random() < 0.65 else PaymentMethod.MOCK_CARD
                    payments_to_add.append(
                        Payment(
                            booking_id=b.id,
                            amount=Decimal(bd.total),
                            base_fee=Decimal(bd.base_fee),
                            overstay_fee=Decimal(bd.overstay_fee),
                            platform_fee=0,
                            owner_earning=int(bd.total),
                            method=method,
                            status=PaymentStatus.COMPLETED,
                            paid_at=b.exit_time,
                        )
                    )
            elif b.status == BookingStatus.EXPIRED:
                logs_to_add.append(
                    GateLog(
                        timestamp=b.start_time + timedelta(minutes=20),
                        direction=GateDirection.ENTRY,
                        booking_id=b.id,
                        result=GateResult.DENIED,
                        reason="Booking grace window expired (no-show).",
                    )
                )

        # Hourly occupancy_history across the full 30 days
        occ_rows: list[OccupancyHistory] = []
        total_slots = len(slots)
        hist_start = (ref - timedelta(days=days)).replace(minute=0, second=0, microsecond=0)
        ts = hist_start
        while ts <= ref:
            active_at_ts = sum(1 for s_t, e_t in completed_intervals if s_t <= ts <= e_t)
            # Add modest walk-in / unbooked CV traffic shaped by local hour
            local_h = ts.astimezone(tz).hour
            walk_in_cap = 3 if 9 <= local_h <= 20 else 1
            occ_count = min(total_slots, active_at_ts + rng.randint(0, walk_in_cap))
            occ_rows.append(
                OccupancyHistory(
                    timestamp=ts,
                    total_slots=total_slots,
                    occupied_slots=occ_count,
                )
            )
            ts += timedelta(hours=1)

        session.add_all(payments_to_add)
        session.add_all(logs_to_add)
        session.add_all(occ_rows)
        mkt = _seed_marketplace_listings(session, owners, users, ref, tz, days=days, seed_val=seed_val)
        session.commit()

        return {
            "bookings": len(bookings_created) + mkt["reserved_bookings"] + mkt["completed_bookings"],
            "payments": len(payments_to_add) + mkt["completed_payments"],
            "occupancy_history": len(occ_rows),
            "listings": session.query(Listing).count(),
        }
    finally:
        if owns_session:
            session.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Seed Smart Parking database with 30-day history.")
    parser.add_argument("--reset", action="store_true", help="Drop and recreate tables before seeding.")
    args = parser.parse_args()

    summary = seed_database(reset=args.reset)
    print(
        f"Seed complete: {summary['bookings']} bookings, "
        f"{summary['payments']} payments, "
        f"{summary['occupancy_history']} occupancy_history rows."
    )


if __name__ == "__main__":
    main()
