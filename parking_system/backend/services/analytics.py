"""
Admin analytics, slot maintenance, CSV export, and shared slot helpers (spec §7.1, §11 L5).
"""
from __future__ import annotations

import csv
import io
import json
import logging
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from sqlalchemy import or_
from sqlalchemy.orm import Session, selectinload

from backend.auth import ensure_admin_seeded
from backend.config import settings
from backend.models import (
    AvailabilityMode,
    Booking,
    BookingStatus,
    GateLog,
    Listing,
    ListingStatus,
    ListingType,
    Negotiation,
    NegotiationStatus,
    OccupancyHistory,
    Payment,
    PaymentStatus,
    Slot,
    VehicleTypesAllowed,
)
from backend.schemas import (
    AdminAnalyticsOut,
    AdminBookingRow,
    AdminMarketplaceSummaryOut,
    AdminPaymentRow,
    DailyRevenuePoint,
    HourlyPeakPoint,
    MarketplaceBookingTypePoint,
    MarketplaceCommissionDayPoint,
    MarketplaceLocalityPoint,
    MarketplaceNegotiationStatsOut,
    OccupancyTrendPoint,
    SlotBookingWindow,
    SlotDisplayStatus,
    SlotOut,
    VehicleMixPoint,
    WeekdayDemandPoint,
    ZoneUtilizationPoint,
)
from backend.services.booking import expire_stale_bookings
from backend.services.slot_status import get_slot_status

logger = logging.getLogger(__name__)

_WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


def _tz() -> ZoneInfo:
    return ZoneInfo(settings.display_tz)


# ---------------------------------------------------------------------------
# Shared slot seeding and SlotOut serialization (reused by main.py, admin.py, seed.py)
# ---------------------------------------------------------------------------

def ensure_managed_lot_listing(db: Session) -> Listing:
    """Ensure the canonical 12-slot MANAGED_LOT listing exists and is APPROVED/ALWAYS."""
    existing = db.query(Listing).filter(Listing.type == ListingType.MANAGED_LOT).first()
    if existing is not None:
        return existing

    admin = ensure_admin_seeded(db)
    now = datetime.now(timezone.utc)
    city = settings.demo_city or "Bengaluru"
    managed = Listing(
        owner_id=admin.id,
        type=ListingType.MANAGED_LOT,
        title="SmartPark Central Lot",
        description="Live camera-monitored 12-slot managed parking facility.",
        locality="MG Road",
        city=city,
        address_private=f"MG Road Central Parking Facility, {city}",
        lat=float(settings.demo_center_lat),
        lng=float(settings.demo_center_lng),
        vehicle_types=VehicleTypesAllowed.BOTH,
        price_per_hour=20,
        bike_price_per_hour=10,
        daily_cap=200,
        negotiable=False,
        auto_accept_price_per_hour=None,
        capacity=12,
        status=ListingStatus.APPROVED,
        rejection_reason=None,
        approved_at=now,
        tz=settings.display_tz,
        availability_mode=AvailabilityMode.ALWAYS,
        available_from_utc=now,
        available_until_utc=None,
        min_booking_minutes=30,
        max_booking_minutes=1440,
        created_at=now,
    )
    db.add(managed)
    db.commit()
    db.refresh(managed)
    return managed


def ensure_slots_seeded(db: Session) -> list[Slot]:
    """Ensure the MANAGED_LOT listing and its 12 parking slots exist (idempotent)."""
    managed = ensure_managed_lot_listing(db)
    existing = (
        db.query(Slot)
        .filter(or_(Slot.listing_id == managed.id, Slot.listing_id.is_(None)))
        .order_by(Slot.label)
        .all()
    )
    if existing:
        dirty = False
        for s in existing:
            if s.listing_id is None:
                s.listing_id = managed.id
                dirty = True
        if dirty:
            db.commit()
        return existing

    slots_path = Path(__file__).resolve().parent.parent.parent / "vision" / "slots.json"
    if settings.video_source == "synthetic":
        from vision.synthetic_lot import SyntheticLot

        slot_configs = SyntheticLot(seed=42).get_slots_config()
        slots_path.write_text(json.dumps({"slots": slot_configs}, indent=2), encoding="utf-8")
    else:
        if not slots_path.exists():
            raise FileNotFoundError(
                "vision/slots.json not found. Run vision/slot_mapper.py first to map slot ROIs."
            )
        data = json.loads(slots_path.read_text(encoding="utf-8"))
        slot_configs = data.get("slots", [])

    created: list[Slot] = []
    for cfg in slot_configs:
        s = Slot(
            listing_id=managed.id,
            label=cfg["label"],
            zone=cfg["zone"],
            roi_json=json.dumps(cfg["roi"]),
            is_maintenance=False,
            cv_occupied=False,
        )
        db.add(s)
        created.append(s)
    db.commit()
    for s in created:
        db.refresh(s)
    return created


def build_slot_out(slot: Slot, now: datetime) -> SlotOut:
    """Serialize one ORM Slot into SlotOut using canonical get_slot_status."""
    relevant = [
        b for b in slot.bookings
        if b.status in (BookingStatus.ACTIVE, BookingStatus.RESERVED)
    ]
    status_val = get_slot_status(slot, now, relevant)
    windows = sorted(
        [
            SlotBookingWindow(
                start_time=b.start_time,
                end_time=b.end_time,
                status=b.status,
            )
            for b in relevant
            if b.status == BookingStatus.ACTIVE or b.end_time > now
        ],
        key=lambda w: w.start_time,
    )
    return SlotOut(
        id=slot.id,
        label=slot.label,
        zone=slot.zone,
        is_maintenance=slot.is_maintenance,
        cv_occupied=slot.cv_occupied,
        cv_updated_at=slot.cv_updated_at,
        status=status_val,
        upcoming_bookings=windows,
    )


def list_slots_with_status(db: Session, now: datetime | None = None) -> list[SlotOut]:
    """Lazily expire stale bookings and return managed-lot slots ordered by label."""
    ref = now or datetime.now(timezone.utc)
    expire_stale_bookings(db, ref)
    slots = (
        db.query(Slot)
        .outerjoin(Listing, Slot.listing_id == Listing.id)
        .options(selectinload(Slot.bookings), selectinload(Slot.listing))
        .filter(or_(Slot.listing_id.is_(None), Listing.type == ListingType.MANAGED_LOT))
        .order_by(Slot.label)
        .all()
    )
    return [build_slot_out(s, ref) for s in slots]


# ---------------------------------------------------------------------------
# Admin Analytics Queries
# ---------------------------------------------------------------------------

def compute_admin_analytics(
    db: Session,
    days: int = 30,
    now: datetime | None = None,
) -> AdminAnalyticsOut:
    """Aggregate KPIs and Plotly chart series over the past *days* days."""
    ref = now or datetime.now(timezone.utc)
    expire_stale_bookings(db, ref)

    tz = _tz()
    cutoff = ref - timedelta(days=days)

    # Current lot status via canonical get_slot_status
    slot_outs = list_slots_with_status(db, ref)
    total_slots = len(slot_outs)
    free_slots = sum(1 for s in slot_outs if s.status == SlotDisplayStatus.VACANT)
    occupied_slots = sum(1 for s in slot_outs if s.status == SlotDisplayStatus.OCCUPIED)
    maintenance_slots = sum(1 for s in slot_outs if s.status == SlotDisplayStatus.MAINTENANCE)
    current_occ_pct = round((occupied_slots / total_slots * 100.0) if total_slots else 0.0, 1)

    # Fetch bookings & payments within window
    bookings = (
        db.query(Booking)
        .options(selectinload(Booking.slot), selectinload(Booking.payments))
        .filter(Booking.start_time >= cutoff)
        .order_by(Booking.start_time.asc())
        .all()
    )
    payments = (
        db.query(Payment)
        .options(selectinload(Payment.booking).selectinload(Booking.slot))
        .filter(Payment.status == PaymentStatus.COMPLETED, Payment.paid_at >= cutoff)
        .all()
    )
    occ_rows = (
        db.query(OccupancyHistory)
        .filter(OccupancyHistory.timestamp >= cutoff)
        .order_by(OccupancyHistory.timestamp.asc())
        .all()
    )

    # KPIs
    total_rev = sum(int(p.amount) for p in payments)
    base_rev = sum(int(p.base_fee) for p in payments)
    overstay_rev = sum(int(p.overstay_fee) for p in payments)

    counts = defaultdict(int)
    durations: list[float] = []
    for b in bookings:
        counts[b.status] += 1
        if b.status == BookingStatus.COMPLETED and b.entry_time and b.exit_time:
            durations.append((b.exit_time - b.entry_time).total_seconds() / 60.0)

    total_bookings = len(bookings)
    expired_cnt = counts[BookingStatus.EXPIRED]
    no_show_pct = round((expired_cnt / total_bookings * 100.0) if total_bookings else 0.0, 1)
    avg_dur = round(sum(durations) / len(durations), 1) if durations else 0.0

    # Payment lookup per booking
    pay_by_booking: dict[int, int] = defaultdict(int)
    for p in payments:
        pay_by_booking[p.booking_id] += int(p.amount)

    # 1. Daily revenue + bookings (pre-populate full date range in DISPLAY_TZ)
    today_local = ref.astimezone(tz).date()
    start_local = (ref - timedelta(days=days - 1)).astimezone(tz).date()
    daily_rev_map: dict[str, int] = {}
    daily_cnt_map: dict[str, int] = {}
    cursor_date = start_local
    while cursor_date <= today_local:
        key = cursor_date.isoformat()
        daily_rev_map[key] = 0
        daily_cnt_map[key] = 0
        cursor_date += timedelta(days=1)

    # Zone totals + live occupancy (Managed Lot physical zones only)
    zone_total_slots: dict[str, int] = defaultdict(int)
    zone_occ_now: dict[str, int] = defaultdict(int)
    for s in slot_outs:
        zone_total_slots[s.zone] += 1
        if s.status == SlotDisplayStatus.OCCUPIED:
            zone_occ_now[s.zone] += 1

    hourly_arrivals: dict[int, int] = {h: 0 for h in range(24)}
    weekday_cnt: dict[int, int] = {w: 0 for w in range(7)}
    weekday_rev: dict[int, int] = {w: 0 for w in range(7)}
    vehicle_cnt: dict[str, int] = {"CAR": 0, "BIKE": 0}
    vehicle_rev: dict[str, int] = {"CAR": 0, "BIKE": 0}
    zone_cnt: dict[str, int] = defaultdict(int)
    zone_rev: dict[str, int] = defaultdict(int)

    for b in bookings:
        local_st = b.start_time.astimezone(tz)
        d_key = local_st.date().isoformat()
        rev = pay_by_booking.get(b.id, 0)

        if d_key in daily_cnt_map:
            daily_cnt_map[d_key] += 1
        hourly_arrivals[local_st.hour] += 1
        weekday_cnt[local_st.weekday()] += 1
        weekday_rev[local_st.weekday()] += rev

        vt = b.vehicle_type.value
        vehicle_cnt[vt] += 1
        vehicle_rev[vt] += rev

        z = b.slot.zone if b.slot else "?"
        if z in zone_total_slots:
            zone_cnt[z] += 1
            zone_rev[z] += rev

    for p in payments:
        if p.paid_at:
            d_key = p.paid_at.astimezone(tz).date().isoformat()
            if d_key in daily_rev_map:
                daily_rev_map[d_key] += int(p.amount)

    daily_series = [
        DailyRevenuePoint(date=d, revenue_rs=daily_rev_map[d], bookings=daily_cnt_map[d])
        for d in sorted(daily_rev_map.keys())
    ]

    # 2. Hourly occupancy averages from occupancy_history
    occ_by_hour: dict[int, list[float]] = defaultdict(list)
    occ_trend: list[OccupancyTrendPoint] = []
    for row in occ_rows:
        pct = round((row.occupied_slots / row.total_slots * 100.0) if row.total_slots else 0.0, 1)
        occ_by_hour[row.timestamp.astimezone(tz).hour].append(pct)
        occ_trend.append(
            OccupancyTrendPoint(
                timestamp=row.timestamp,
                occupied_slots=row.occupied_slots,
                total_slots=row.total_slots,
                occupancy_pct=pct,
            )
        )

    hourly_series = [
        HourlyPeakPoint(
            hour=h,
            label=f"{h:02d}:00",
            arrivals=hourly_arrivals[h],
            avg_occupancy_pct=round(
                sum(occ_by_hour[h]) / len(occ_by_hour[h]), 1
            ) if occ_by_hour[h] else 0.0,
        )
        for h in range(24)
    ]

    weekday_series = [
        WeekdayDemandPoint(
            weekday=_WEEKDAY_NAMES[w],
            bookings=weekday_cnt[w],
            revenue_rs=weekday_rev[w],
        )
        for w in range(7)
    ]

    vehicle_series = [
        VehicleMixPoint(vehicle_type=vt, count=vehicle_cnt[vt], revenue_rs=vehicle_rev[vt])
        for vt in ("CAR", "BIKE")
    ]

    all_zones = sorted(set(zone_total_slots.keys()) | set(zone_cnt.keys()))
    zone_series = [
        ZoneUtilizationPoint(
            zone=z,
            bookings=zone_cnt[z],
            revenue_rs=zone_rev[z],
            total_slots=zone_total_slots[z],
            current_occupied=zone_occ_now[z],
        )
        for z in all_zones
    ]

    return AdminAnalyticsOut(
        days=days,
        display_tz=settings.display_tz,
        total_revenue_rs=total_rev,
        base_revenue_rs=base_rev,
        overstay_revenue_rs=overstay_rev,
        total_bookings=total_bookings,
        completed_bookings=counts[BookingStatus.COMPLETED],
        expired_bookings=expired_cnt,
        cancelled_bookings=counts[BookingStatus.CANCELLED],
        active_bookings=counts[BookingStatus.ACTIVE],
        reserved_bookings=counts[BookingStatus.RESERVED],
        no_show_rate_pct=no_show_pct,
        avg_duration_minutes=avg_dur,
        total_slots=total_slots,
        free_slots=free_slots,
        occupied_slots=occupied_slots,
        maintenance_slots=maintenance_slots,
        current_occupancy_pct=current_occ_pct,
        daily_revenue=daily_series,
        hourly_peaks=hourly_series,
        weekday_demand=weekday_series,
        vehicle_mix=vehicle_series,
        zone_utilization=zone_series,
        occupancy_trend=occ_trend,
    )


# ---------------------------------------------------------------------------
# Filterable Admin Tables & CSV Export
# ---------------------------------------------------------------------------

def list_admin_bookings(
    db: Session,
    status_filter: str | None = None,
    zone_filter: str | None = None,
    vehicle_type_filter: str | None = None,
    search: str | None = None,
    days: int = 30,
    limit: int = 500,
) -> list[AdminBookingRow]:
    """Return enriched bookings filtered by status, zone, vehicle_type, and text search."""
    now = datetime.now(timezone.utc)
    expire_stale_bookings(db, now)
    cutoff = now - timedelta(days=days)

    query = (
        db.query(Booking)
        .options(selectinload(Booking.user), selectinload(Booking.slot), selectinload(Booking.payments))
        .filter(Booking.start_time >= cutoff)
        .order_by(Booking.start_time.desc(), Booking.id.desc())
    )
    rows = query.all()

    search_q = (search or "").strip().lower()
    result: list[AdminBookingRow] = []
    for b in rows:
        if status_filter and status_filter != "ALL" and b.status.value != status_filter:
            continue
        if zone_filter and zone_filter != "ALL" and (not b.slot or b.slot.zone != zone_filter):
            continue
        if vehicle_type_filter and vehicle_type_filter != "ALL" and b.vehicle_type.value != vehicle_type_filter:
            continue

        user_name = b.user.name if b.user else "-"
        user_email = b.user.email if b.user else "-"
        slot_label = b.slot.label if b.slot else "-"
        zone = b.slot.zone if b.slot else "-"

        if search_q:
            haystack = f"{b.id} {user_name} {user_email} {slot_label} {b.vehicle_number}".lower()
            if search_q not in haystack:
                continue

        paid_amt = sum(int(p.amount) for p in b.payments if p.status == PaymentStatus.COMPLETED)
        result.append(
            AdminBookingRow(
                id=b.id,
                user_name=user_name,
                user_email=user_email,
                slot_label=slot_label,
                zone=zone,
                vehicle_number=b.vehicle_number,
                vehicle_type=b.vehicle_type,
                start_time=b.start_time,
                end_time=b.end_time,
                status=b.status,
                entry_time=b.entry_time,
                exit_time=b.exit_time,
                amount_rs=paid_amt,
                created_at=b.created_at,
            )
        )
        if len(result) >= limit:
            break
    return result


def list_admin_payments(
    db: Session,
    method_filter: str | None = None,
    days: int = 30,
    limit: int = 500,
) -> list[AdminPaymentRow]:
    """Return enriched payments filtered by method and date window."""
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    rows = (
        db.query(Payment)
        .options(selectinload(Payment.booking).selectinload(Booking.slot))
        .filter(Payment.paid_at >= cutoff)
        .order_by(Payment.paid_at.desc(), Payment.id.desc())
        .all()
    )
    result: list[AdminPaymentRow] = []
    for p in rows:
        if method_filter and method_filter != "ALL" and p.method.value != method_filter:
            continue
        b = p.booking
        result.append(
            AdminPaymentRow(
                id=p.id,
                booking_id=p.booking_id,
                slot_label=b.slot.label if b and b.slot else "-",
                vehicle_number=b.vehicle_number if b else "-",
                vehicle_type=b.vehicle_type if b else "CAR",
                amount_rs=int(p.amount),
                base_fee_rs=int(p.base_fee),
                overstay_fee_rs=int(p.overstay_fee),
                method=p.method,
                status=p.status,
                paid_at=p.paid_at,
            )
        )
        if len(result) >= limit:
            break
    return result


def _fmt_csv_dt(dt: datetime | None) -> str:
    if dt is None:
        return ""
    return dt.astimezone(_tz()).strftime("%Y-%m-%d %H:%M:%S %Z")


_CSV_FORMULA_PREFIXES = ("=", "+", "-", "@")


def sanitize_csv_cell(value: object) -> object:
    """Neutralize spreadsheet formula injection on string cells starting with =, +, -, or @."""
    if isinstance(value, str) and value.startswith(_CSV_FORMULA_PREFIXES):
        return f"'{value}"
    return value


def _sanitize_csv_row(row: list[object]) -> list[object]:
    return [sanitize_csv_cell(col) for col in row]


def build_csv_export(
    db: Session,
    dataset: str = "bookings",
    days: int = 30,
    status_filter: str | None = None,
    zone_filter: str | None = None,
    vehicle_type_filter: str | None = None,
    search: str | None = None,
) -> tuple[str, str]:
    """Serialize requested dataset to UTF-8 CSV formatted in DISPLAY_TZ."""
    buf = io.StringIO()
    writer = csv.writer(buf)

    if dataset == "bookings":
        rows = list_admin_bookings(
            db,
            status_filter=status_filter,
            zone_filter=zone_filter,
            vehicle_type_filter=vehicle_type_filter,
            search=search,
            days=days,
            limit=5000,
        )
        writer.writerow([
            "booking_id", "user_name", "user_email", "slot", "zone",
            "vehicle_number", "vehicle_type", "status",
            "start_time", "end_time", "entry_time", "exit_time", "amount_rs",
        ])
        for r in rows:
            writer.writerow(_sanitize_csv_row([
                r.id, r.user_name, r.user_email, r.slot_label, r.zone,
                r.vehicle_number, r.vehicle_type.value, r.status.value,
                _fmt_csv_dt(r.start_time), _fmt_csv_dt(r.end_time),
                _fmt_csv_dt(r.entry_time), _fmt_csv_dt(r.exit_time), r.amount_rs,
            ]))
        return f"bookings_{days}d.csv", buf.getvalue()

    if dataset == "payments":
        rows = list_admin_payments(db, days=days, limit=5000)
        writer.writerow([
            "payment_id", "booking_id", "slot", "vehicle_number", "vehicle_type",
            "amount_rs", "base_fee_rs", "overstay_fee_rs", "method", "status", "paid_at",
        ])
        for r in rows:
            writer.writerow(_sanitize_csv_row([
                r.id, r.booking_id, r.slot_label, r.vehicle_number, r.vehicle_type.value,
                r.amount_rs, r.base_fee_rs, r.overstay_fee_rs, r.method.value,
                r.status.value, _fmt_csv_dt(r.paid_at),
            ]))
        return f"payments_{days}d.csv", buf.getvalue()

    if dataset == "gate_logs":
        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        logs = (
            db.query(GateLog)
            .filter(GateLog.timestamp >= cutoff)
            .order_by(GateLog.timestamp.desc(), GateLog.id.desc())
            .limit(5000)
            .all()
        )
        writer.writerow(["log_id", "timestamp", "direction", "booking_id", "result", "reason"])
        for l in logs:
            writer.writerow(_sanitize_csv_row([
                l.id, _fmt_csv_dt(l.timestamp), l.direction.value,
                l.booking_id or "", l.result.value, l.reason or "",
            ]))
        return f"gate_logs_{days}d.csv", buf.getvalue()

    if dataset == "occupancy":
        cutoff = datetime.now(timezone.utc) - timedelta(days=days)
        occ = (
            db.query(OccupancyHistory)
            .filter(OccupancyHistory.timestamp >= cutoff)
            .order_by(OccupancyHistory.timestamp.asc())
            .limit(5000)
            .all()
        )
        writer.writerow(["id", "timestamp", "occupied_slots", "total_slots", "occupancy_pct"])
        for o in occ:
            pct = round((o.occupied_slots / o.total_slots * 100.0) if o.total_slots else 0.0, 1)
            writer.writerow(_sanitize_csv_row([o.id, _fmt_csv_dt(o.timestamp), o.occupied_slots, o.total_slots, pct]))
        return f"occupancy_{days}d.csv", buf.getvalue()

    raise ValueError(f"Unsupported CSV dataset: {dataset}")


def compute_admin_marketplace_summary(
    db: Session,
    days: int = 30,
    now: datetime | None = None,
) -> AdminMarketplaceSummaryOut:
    """Aggregate read-only Admin marketplace gross/commission, listings, localities, and negotiation KPIs."""
    ref = now or datetime.now(timezone.utc)
    tz = _tz()
    cutoff = ref - timedelta(days=days)

    payments = (
        db.query(Payment)
        .options(selectinload(Payment.booking).selectinload(Booking.listing))
        .filter(Payment.status == PaymentStatus.COMPLETED, Payment.paid_at >= cutoff)
        .order_by(Payment.paid_at.asc(), Payment.id.asc())
        .all()
    )

    completed_bookings_all = (
        db.query(Booking)
        .options(selectinload(Booking.listing), selectinload(Booking.payments))
        .filter(
            Booking.status == BookingStatus.COMPLETED,
            Booking.exit_time.isnot(None),
            Booking.exit_time >= cutoff,
        )
        .all()
    )

    today_local = ref.astimezone(tz).date()
    start_local = (ref - timedelta(days=days - 1)).astimezone(tz).date()
    comm_day_map: dict[str, dict[str, int]] = {}
    cur_d = start_local
    while cur_d <= today_local:
        comm_day_map[cur_d.isoformat()] = {
            "gross_rs": 0,
            "platform_fee_rs": 0,
            "owner_net_rs": 0,
            "completed_bookings": 0,
        }
        cur_d += timedelta(days=1)

    gross_rs = 0
    platform_fee_rs = 0
    owner_net_rs = 0
    type_counts: dict[str, int] = {ListingType.MANAGED_LOT.value: 0, ListingType.PRIVATE.value: 0}
    type_rev: dict[str, int] = {ListingType.MANAGED_LOT.value: 0, ListingType.PRIVATE.value: 0}
    loc_stats: dict[tuple[str, str], dict[str, int]] = defaultdict(
        lambda: {"completed_bookings": 0, "gross_rs": 0}
    )

    private_paid_booking_ids: set[int] = set()
    for p in payments:
        bk = p.booking
        lst = bk.listing if bk else None
        ltype = lst.type if lst is not None else ListingType.MANAGED_LOT
        amt = int(round(float(p.amount)))
        pf = int(p.platform_fee)
        oe = int(p.owner_earning)
        type_rev[ltype.value] += amt

        if ltype == ListingType.PRIVATE:
            private_paid_booking_ids.add(p.booking_id)
            gross_rs += amt
            platform_fee_rs += pf
            owner_net_rs += oe
            if p.paid_at:
                d_key = p.paid_at.astimezone(tz).date().isoformat()
                if d_key in comm_day_map:
                    comm_day_map[d_key]["gross_rs"] += amt
                    comm_day_map[d_key]["platform_fee_rs"] += pf
                    comm_day_map[d_key]["owner_net_rs"] += oe
                    comm_day_map[d_key]["completed_bookings"] += 1

    private_completed_bookings = 0
    for bk in completed_bookings_all:
        lst = bk.listing
        ltype = lst.type if lst is not None else ListingType.MANAGED_LOT
        type_counts[ltype.value] += 1
        if ltype == ListingType.PRIVATE and lst is not None:
            private_completed_bookings += 1
            pay_sum = sum(
                int(round(float(p.amount)))
                for p in (bk.payments or [])
                if p.status == PaymentStatus.COMPLETED
            )
            bucket = loc_stats[(lst.locality, lst.city)]
            bucket["completed_bookings"] += 1
            bucket["gross_rs"] += pay_sum

    private_listings = db.query(Listing).filter(Listing.type == ListingType.PRIVATE).all()
    active_listings = sum(1 for lst in private_listings if lst.status == ListingStatus.APPROVED)
    pending_listings = sum(1 for lst in private_listings if lst.status == ListingStatus.PENDING)

    bookings_by_listing_type = [
        MarketplaceBookingTypePoint(
            listing_type=lt,
            count=type_counts[lt],
            revenue_rs=type_rev[lt],
        )
        for lt in (ListingType.MANAGED_LOT.value, ListingType.PRIVATE.value)
    ]

    top_5_localities = [
        MarketplaceLocalityPoint(
            locality=loc,
            city=city,
            completed_bookings=vals["completed_bookings"],
            gross_rs=vals["gross_rs"],
        )
        for (loc, city), vals in sorted(
            loc_stats.items(),
            key=lambda kv: (-kv[1]["completed_bookings"], -kv[1]["gross_rs"], kv[0][0]),
        )[:5]
    ]

    neg_rows = (
        db.query(Negotiation)
        .filter(Negotiation.created_at >= cutoff)
        .all()
    )
    neg_counts = defaultdict(int)
    for n in neg_rows:
        neg_counts[n.status] += 1
    opened_total = len(neg_rows)
    accepted_cnt = neg_counts[NegotiationStatus.ACCEPTED]
    rejected_cnt = neg_counts[NegotiationStatus.REJECTED]
    expired_cnt = neg_counts[NegotiationStatus.EXPIRED]
    withdrawn_cnt = neg_counts[NegotiationStatus.WITHDRAWN]
    unavailable_cnt = neg_counts[NegotiationStatus.UNAVAILABLE]
    acc_rate = round((accepted_cnt / opened_total * 100.0) if opened_total else 0.0, 1)

    commission_by_day = [
        MarketplaceCommissionDayPoint(
            date=d,
            gross_rs=comm_day_map[d]["gross_rs"],
            platform_fee_rs=comm_day_map[d]["platform_fee_rs"],
            owner_net_rs=comm_day_map[d]["owner_net_rs"],
            completed_bookings=comm_day_map[d]["completed_bookings"],
        )
        for d in sorted(comm_day_map.keys())
    ]

    return AdminMarketplaceSummaryOut(
        days=days,
        display_tz=settings.display_tz,
        gross_rs=gross_rs,
        platform_fee_rs=platform_fee_rs,
        owner_net_rs=owner_net_rs,
        completed_bookings=private_completed_bookings,
        active_listings=active_listings,
        pending_listings=pending_listings,
        bookings_by_listing_type=bookings_by_listing_type,
        top_5_localities=top_5_localities,
        negotiations=MarketplaceNegotiationStatsOut(
            opened=opened_total,
            accepted=accepted_cnt,
            rejected=rejected_cnt,
            expired=expired_cnt,
            withdrawn=withdrawn_cnt,
            unavailable=unavailable_cnt,
            acceptance_rate_pct=acc_rate,
        ),
        commission_by_day=commission_by_day,
    )
