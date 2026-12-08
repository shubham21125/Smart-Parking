"""
Parking fee calculation engine (spec §5, §7.4).

Reads editable tariff rules from config/fee_rules.json.
Uses Decimal internally for exact arithmetic and rounds UP to whole rupees ("Rs").
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal, ROUND_CEILING
from pathlib import Path

from backend.models import VehicleType

_RULES_PATH = Path(__file__).resolve().parent.parent.parent / "config" / "fee_rules.json"
_SECONDS_PER_MINUTE = Decimal(60)
_SECONDS_PER_HOUR = Decimal(3600)
_SECONDS_PER_DAY = Decimal(86400)


@dataclass(frozen=True)
class FeeRules:
    """Tariff configuration loaded from config/fee_rules.json."""

    grace_minutes: int
    first_hour_fee: Decimal
    additional_hour_fee: Decimal
    daily_cap: Decimal
    overstay_surcharge_per_hour: Decimal
    bike_multiplier: Decimal


@dataclass(frozen=True)
class FeeBreakdown:
    """Computed parking charges in whole rupees ("Rs")."""

    base_fee: int
    overstay_fee: int
    total: int
    duration_minutes: int
    lines: list[str]


def load_fee_rules(path: Path | None = None) -> FeeRules:
    """Load fee rules dynamically from JSON so edits apply immediately."""
    target = path or _RULES_PATH
    raw = json.loads(target.read_text(encoding="utf-8"))
    return FeeRules(
        grace_minutes=int(raw["grace_minutes"]),
        first_hour_fee=Decimal(str(raw["first_hour_fee"])),
        additional_hour_fee=Decimal(str(raw["additional_hour_fee"])),
        daily_cap=Decimal(str(raw["daily_cap"])),
        overstay_surcharge_per_hour=Decimal(str(raw["overstay_surcharge_per_hour"])),
        bike_multiplier=Decimal(str(raw["bike_multiplier"])),
    )


def _ensure_utc(dt: datetime, field: str) -> datetime:
    if dt.tzinfo is None or dt.utcoffset() is None:
        raise ValueError(f"{field} must be timezone-aware.")
    return dt.astimezone(timezone.utc)


def _ceil_int(val: Decimal) -> int:
    return int(val.to_integral_value(rounding=ROUND_CEILING))


def calculate_fee(
    entry: datetime,
    exit: datetime,
    booked_end: datetime,
    vehicle_type: VehicleType | str,
    rules: FeeRules | None = None,
) -> FeeBreakdown:
    """
    Calculate parking fee per spec §7.4.

    a) If duration <= grace_minutes: base = 0 (grace is NOT deducted once exceeded).
    b) Split into full 24 h blocks (each = daily_cap) + remainder:
       remainder = first_hour_fee (<= 60 min) + additional_hour_fee per started hour,
       capped at daily_cap.
    c) overstay_minutes = max(0, exit - booked_end); ceil(hours) * surcharge (uncapped).
    d) BIKE: multiply base_fee and overstay_fee by bike_multiplier, round UP to Rs.
    e) total = base_fee + overstay_fee.
    """
    entry_utc = _ensure_utc(entry, "entry")
    exit_utc = _ensure_utc(exit, "exit")
    booked_end_utc = _ensure_utc(booked_end, "booked_end")

    if exit_utc < entry_utc:
        raise ValueError("exit time cannot be earlier than entry time.")

    cfg = rules or load_fee_rules()
    vtype = (
        vehicle_type
        if isinstance(vehicle_type, VehicleType)
        else VehicleType(str(vehicle_type).upper())
    )

    dur_seconds = Decimal(str((exit_utc - entry_utc).total_seconds()))
    duration_minutes = _ceil_int(dur_seconds / _SECONDS_PER_MINUTE) if dur_seconds > 0 else 0
    grace_seconds = Decimal(cfg.grace_minutes) * _SECONDS_PER_MINUTE

    lines: list[str] = []

    # Step (a) & (b): Base fee
    if dur_seconds <= grace_seconds:
        base_dec = Decimal(0)
        lines.append(f"Grace period (<= {cfg.grace_minutes} min): Rs 0")
    else:
        full_days = int(dur_seconds // _SECONDS_PER_DAY)
        rem_seconds = dur_seconds - Decimal(full_days) * _SECONDS_PER_DAY

        if full_days > 0:
            blocks_fee = Decimal(full_days) * cfg.daily_cap
            lines.append(f"{full_days} x 24h block(s) @ Rs {cfg.daily_cap}: Rs {blocks_fee}")
        else:
            blocks_fee = Decimal(0)

        rem_fee = Decimal(0)
        if rem_seconds > 0:
            if rem_seconds <= _SECONDS_PER_HOUR:
                rem_fee = cfg.first_hour_fee
                lines.append(f"First hour (up to 60 min): Rs {cfg.first_hour_fee}")
            else:
                extra_hours = _ceil_int((rem_seconds - _SECONDS_PER_HOUR) / _SECONDS_PER_HOUR)
                raw_rem = cfg.first_hour_fee + Decimal(extra_hours) * cfg.additional_hour_fee
                rem_fee = min(raw_rem, cfg.daily_cap)
                lines.append(f"First hour: Rs {cfg.first_hour_fee}")
                lines.append(
                    f"Additional {extra_hours} started hour(s) @ Rs {cfg.additional_hour_fee}: "
                    f"Rs {Decimal(extra_hours) * cfg.additional_hour_fee}"
                )
                if raw_rem > cfg.daily_cap:
                    lines.append(f"Daily cap applied to remainder: Rs {cfg.daily_cap}")

        base_dec = blocks_fee + rem_fee

    # Step (c): Overstay surcharge (not capped)
    overstay_seconds = max(Decimal(0), Decimal(str((exit_utc - booked_end_utc).total_seconds())))
    if overstay_seconds > 0:
        overstay_hours = _ceil_int(overstay_seconds / _SECONDS_PER_HOUR)
        overstay_dec = Decimal(overstay_hours) * cfg.overstay_surcharge_per_hour
        lines.append(
            f"Overstay {overstay_hours} started hour(s) @ Rs {cfg.overstay_surcharge_per_hour}: "
            f"Rs {overstay_dec}"
        )
    else:
        overstay_dec = Decimal(0)

    # Step (d): Vehicle multiplier & round UP to whole rupees
    if vtype == VehicleType.BIKE:
        base_dec = base_dec * cfg.bike_multiplier
        overstay_dec = overstay_dec * cfg.bike_multiplier
        base_fee = _ceil_int(base_dec)
        overstay_fee = _ceil_int(overstay_dec)
        if cfg.bike_multiplier != Decimal("1") and (base_fee > 0 or overstay_fee > 0):
            lines.append(
                f"Bike discount ({cfg.bike_multiplier}x, rounded up): "
                f"Base Rs {base_fee}, Overstay Rs {overstay_fee}"
            )
    else:
        base_fee = _ceil_int(base_dec)
        overstay_fee = _ceil_int(overstay_dec)

    # Step (e): Total
    total = base_fee + overstay_fee
    lines.append(f"Total payable: Rs {total}")

    return FeeBreakdown(
        base_fee=base_fee,
        overstay_fee=overstay_fee,
        total=total,
        duration_minutes=duration_minutes,
        lines=lines,
    )


def effective_listing_hourly_rate(
    *,
    vehicle_type: VehicleType | str,
    price_per_hour: int,
    bike_price_per_hour: int | None = None,
    bike_multiplier: Decimal | None = None,
) -> int:
    """
    Compute the canonical single-value hourly rate quoted and snapshotted for a
    PRIVATE listing (Decision #1):
      - CAR: ``price_per_hour``
      - BIKE: ``bike_price_per_hour`` if set, else ``ceil(price_per_hour * bike_multiplier)``.
    """
    vtype = (
        vehicle_type
        if isinstance(vehicle_type, VehicleType)
        else VehicleType(str(vehicle_type).upper())
    )
    if vtype == VehicleType.CAR:
        return int(price_per_hour)
    if bike_price_per_hour is not None:
        return int(bike_price_per_hour)
    mult = bike_multiplier if bike_multiplier is not None else load_fee_rules().bike_multiplier
    return _ceil_int(Decimal(int(price_per_hour)) * mult)


def compute_commission(total_rs: int, commission_pct: int) -> tuple[int, int]:
    """
    Split *total_rs* into ``(platform_fee, owner_earning)`` per SPEC V3 §2d:
      - platform_fee = ceil(total * pct / 100) using Decimal ROUND_CEILING
      - owner_earning = total - platform_fee (exact sum guaranteed).
    """
    if total_rs < 0:
        raise ValueError("total_rs cannot be negative.")
    if commission_pct < 0 or commission_pct > 100:
        raise ValueError("commission_pct must be between 0 and 100.")
    if total_rs == 0 or commission_pct == 0:
        return 0, int(total_rs)
    fee = _ceil_int(Decimal(int(total_rs)) * Decimal(int(commission_pct)) / Decimal(100))
    fee = min(fee, int(total_rs))
    return fee, int(total_rs) - fee


def resolve_daily_cap(rate_snapshot: int, daily_cap_snapshot: int | None) -> Decimal:
    """Return effective daily cap for a PRIVATE booking (defaults to 8 x rate)."""
    if daily_cap_snapshot is not None:
        return Decimal(int(daily_cap_snapshot))
    return Decimal(int(rate_snapshot) * 8)


def build_marketplace_fee_rules(
    *,
    rate_snapshot: int,
    daily_cap_snapshot: int | None = None,
    base_rules: FeeRules | None = None,
) -> FeeRules:
    """
    Build FeeRules from a PRIVATE booking's locked rate and daily-cap snapshots.

    rate_snapshot already accounts for vehicle type (CAR price_per_hour or BIKE
    rate / negotiated rate), so bike_multiplier is 1 and overstay surcharge is
    50% of rate_snapshot per started hour (rounded UP at whole-rupee output).
    """
    cfg = base_rules or load_fee_rules()
    rate = Decimal(int(rate_snapshot))
    cap = resolve_daily_cap(int(rate_snapshot), daily_cap_snapshot)
    return FeeRules(
        grace_minutes=cfg.grace_minutes,
        first_hour_fee=rate,
        additional_hour_fee=rate,
        daily_cap=cap,
        overstay_surcharge_per_hour=rate * Decimal("0.5"),
        bike_multiplier=Decimal("1"),
    )


def fee_rules_for_booking(booking: object, base_rules: FeeRules | None = None) -> FeeRules:
    """Select marketplace snapshot rules for PRIVATE bookings or v1 lot rules for MANAGED_LOT."""
    rate_snapshot = getattr(booking, "rate_snapshot", None)
    if rate_snapshot is None:
        return base_rules or load_fee_rules()
    return build_marketplace_fee_rules(
        rate_snapshot=int(rate_snapshot),
        daily_cap_snapshot=getattr(booking, "daily_cap_snapshot", None),
        base_rules=base_rules,
    )


def calculate_booking_fee(
    booking: object,
    *,
    entry: datetime | None = None,
    exit_dt: datetime,
    rules: FeeRules | None = None,
) -> FeeBreakdown:
    """Calculate FeeBreakdown for any Booking using snapshot or managed-lot rules."""
    entry_dt = entry if entry is not None else getattr(booking, "entry_time")
    if entry_dt is None:
        raise ValueError("Cannot calculate fee without an entry time.")
    fee_rules = fee_rules_for_booking(booking, base_rules=rules)
    return calculate_fee(
        entry=entry_dt,
        exit=exit_dt,
        booked_end=getattr(booking, "end_time"),
        vehicle_type=getattr(booking, "vehicle_type"),
        rules=fee_rules,
    )
