"""
tests/test_fee_engine.py — Layer 4 fee engine unit tests (spec §7.4).

Encodes every worked example from §7.4 as a parametrized pytest case, plus
custom fee_rules.json loading, bike overstay rounding, and validation checks.
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from decimal import Decimal

import pytest

from backend.models import VehicleType
from backend.services.fee_engine import FeeRules, calculate_fee, load_fee_rules

_T0 = datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc)


@pytest.mark.parametrize(
    "case_id, duration_td, booked_end_offset_td, vehicle_type, exp_base, exp_overstay, exp_total",
    [
        ("car_10m_grace", timedelta(minutes=10), timedelta(hours=1), VehicleType.CAR, 0, 0, 0),
        ("car_15m_exact_grace", timedelta(minutes=15), timedelta(hours=1), VehicleType.CAR, 0, 0, 0),
        ("car_16m_first_hour", timedelta(minutes=16), timedelta(hours=1), VehicleType.CAR, 20, 0, 20),
        ("car_60m_first_hour", timedelta(minutes=60), timedelta(hours=1), VehicleType.CAR, 20, 0, 20),
        ("car_61m_second_hour", timedelta(minutes=61), timedelta(hours=2), VehicleType.CAR, 35, 0, 35),
        ("car_2h01m", timedelta(hours=2, minutes=1), timedelta(hours=3), VehicleType.CAR, 50, 0, 50),
        ("car_12h", timedelta(hours=12), timedelta(hours=12), VehicleType.CAR, 185, 0, 185),
        ("car_13h_cap_reached", timedelta(hours=13), timedelta(hours=13), VehicleType.CAR, 200, 0, 200),
        ("car_14h_capped", timedelta(hours=14), timedelta(hours=14), VehicleType.CAR, 200, 0, 200),
        ("car_25h_day_plus_1h", timedelta(hours=25), timedelta(hours=25), VehicleType.CAR, 220, 0, 220),
        (
            "car_10_to_1330_booked_1200_overstay",
            timedelta(hours=3, minutes=30),
            timedelta(hours=2),
            VehicleType.CAR,
            65,
            20,
            85,
        ),
        ("bike_61m_round_up", timedelta(minutes=61), timedelta(hours=2), VehicleType.BIKE, 18, 0, 18),
        ("bike_16m_half_first_hr", timedelta(minutes=16), timedelta(hours=1), VehicleType.BIKE, 10, 0, 10),
    ],
)
def test_spec_worked_examples(
    case_id: str,
    duration_td: timedelta,
    booked_end_offset_td: timedelta,
    vehicle_type: VehicleType,
    exp_base: int,
    exp_overstay: int,
    exp_total: int,
):
    """Every worked example in SPEC §7.4 must match exact whole-rupee outputs."""
    entry = _T0
    exit_dt = _T0 + duration_td
    booked_end = _T0 + booked_end_offset_td

    bd = calculate_fee(entry=entry, exit=exit_dt, booked_end=booked_end, vehicle_type=vehicle_type)

    assert bd.base_fee == exp_base, f"{case_id}: base {bd.base_fee} != {exp_base}"
    assert bd.overstay_fee == exp_overstay, f"{case_id}: overstay {bd.overstay_fee} != {exp_overstay}"
    assert bd.total == exp_total, f"{case_id}: total {bd.total} != {exp_total}"
    assert isinstance(bd.lines, list) and len(bd.lines) >= 1


def test_bike_overstay_rounds_up_and_uncapped_overstay():
    """BIKE multiplies both base and overstay by bike_multiplier and rounds UP."""
    entry = _T0
    booked_end = _T0 + timedelta(hours=1)
    exit_dt = _T0 + timedelta(hours=2, minutes=1)  # 61 min overstay -> 2 started hrs -> car Rs 20

    # Car: base = 50 (2h01m -> 20+15+15), overstay = 20 -> 70
    car_bd = calculate_fee(entry, exit_dt, booked_end, VehicleType.CAR)
    assert (car_bd.base_fee, car_bd.overstay_fee, car_bd.total) == (50, 20, 70)

    # Bike: base = 25, overstay = 10 -> 35
    bike_bd = calculate_fee(entry, exit_dt, booked_end, VehicleType.BIKE)
    assert (bike_bd.base_fee, bike_bd.overstay_fee, bike_bd.total) == (25, 10, 35)


def test_custom_fee_rules_json_is_editable(tmp_path):
    """Editing fee_rules.json changes calculate_fee output cleanly."""
    custom_path = tmp_path / "fee_rules.json"
    custom_path.write_text(
        json.dumps(
            {
                "grace_minutes": 5,
                "first_hour_fee": 50,
                "additional_hour_fee": 25,
                "daily_cap": 300,
                "overstay_surcharge_per_hour": 30,
                "bike_multiplier": 0.5,
            }
        ),
        encoding="utf-8",
    )
    rules = load_fee_rules(custom_path)
    assert isinstance(rules, FeeRules)
    assert rules.first_hour_fee == Decimal("50")

    bd = calculate_fee(_T0, _T0 + timedelta(minutes=10), _T0 + timedelta(hours=1), "CAR", rules=rules)
    assert bd.total == 50


def test_fee_engine_rejects_naive_and_negative_duration():
    naive = datetime(2026, 11, 29, 10, 0)
    with pytest.raises(ValueError, match="timezone-aware"):
        calculate_fee(naive, _T0 + timedelta(hours=1), _T0 + timedelta(hours=1), VehicleType.CAR)

    with pytest.raises(ValueError, match="earlier"):
        calculate_fee(_T0 + timedelta(hours=1), _T0, _T0 + timedelta(hours=2), VehicleType.CAR)
