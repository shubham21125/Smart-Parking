"""
tests/test_v3_marketplace_fees_and_earnings.py — Marketplace fee engine snapshots,
commission splits, PDF receipt checks, /listings/{id}/quote, /me/earnings,
and /me/listing-bookings privacy & IDOR tests (ParkShare N3a).
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
import random
import re
from types import SimpleNamespace
import zlib

from fastapi.testclient import TestClient
import pytest

from backend.auth import create_access_token, hash_password
from backend.database import Base, SessionLocal, engine
from backend.models import (
    AvailabilityMode,
    Booking,
    BookingStatus,
    GateLog,
    Listing,
    ListingStatus,
    ListingType,
    Payment,
    Slot,
    User,
    UserRole,
    VehicleType,
    VehicleTypesAllowed,
)
from backend.services.analytics import ensure_slots_seeded
from backend.services.booking import scaled_daily_cap_for_booking
from backend.services.fee_engine import (
    FeeRules,
    build_marketplace_fee_rules,
    calculate_booking_fee,
    calculate_fee,
    compute_commission,
    effective_listing_hourly_rate,
    load_fee_rules,
)
from backend.services.qr_service import create_qr_token


@pytest.fixture()
def mkt_ctx():
    from backend.main import app

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)

    db = SessionLocal()
    now = datetime.now(timezone.utc)
    try:
        ensure_slots_seeded(db)
        admin = User(
            name="Admin Mkt",
            email="admin_mkt@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.ADMIN,
            created_at=now,
        )
        owner = User(
            name="Owner Ananya",
            email="owner_mkt@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        renter = User(
            name="Asha Rao",
            email="asha.private@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        stranger = User(
            name="Stranger Kiran",
            email="stranger_mkt@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        db.add_all([admin, owner, renter, stranger])
        db.commit()
        for u in (admin, owner, renter, stranger):
            db.refresh(u)

        yield {
            "app": app,
            "db": db,
            "admin": admin,
            "owner": owner,
            "renter": renter,
            "stranger": stranger,
            "admin_headers": {"Authorization": f"Bearer {create_access_token(admin)}"},
            "owner_headers": {"Authorization": f"Bearer {create_access_token(owner)}"},
            "renter_headers": {"Authorization": f"Bearer {create_access_token(renter)}"},
            "stranger_headers": {"Authorization": f"Bearer {create_access_token(stranger)}"},
        }
    finally:
        db.close()


@pytest.fixture(scope="module", autouse=True)
def cleanup_test_db():
    yield
    engine.dispose()
    root = Path(__file__).parent.parent
    for suffix in ("", "-wal", "-shm"):
        p = root / f"test_parking.db{suffix}"
        if p.exists():
            p.unlink()


def _extract_pdf_text(pdf_bytes: bytes) -> str:
    assert pdf_bytes.startswith(b"%PDF")
    parts: list[str] = [pdf_bytes.decode("latin-1", errors="ignore")]
    extracted_count = 0
    for match in re.finditer(rb"/Length\s+(\d+)\b[^>]*>>\s*stream\r?\n", pdf_bytes, flags=re.DOTALL):
        start = match.end()
        end = start + int(match.group(1))
        if end <= len(pdf_bytes):
            extracted_count += 1
            raw = pdf_bytes[start:end]
            try:
                parts.append(zlib.decompress(raw).decode("latin-1", errors="ignore"))
            except zlib.error:
                parts.append(raw.decode("latin-1", errors="ignore"))
    if extracted_count == 0:
        for match in re.finditer(rb"stream\r?\n(.*?)\nendstream", pdf_bytes, flags=re.DOTALL):
            raw = match.group(1)
            try:
                parts.append(zlib.decompress(raw).decode("latin-1", errors="ignore"))
            except zlib.error:
                pass
    combined = "\n".join(parts)
    return combined.replace(r"\(", "(").replace(r"\)", ")")


@pytest.mark.parametrize("rate", [20, 40, 75])
@pytest.mark.parametrize("vtype", [VehicleType.CAR, VehicleType.BIKE])
@pytest.mark.parametrize("hours", [1, 2, 3, 5])
def test_marketplace_fee_whole_hours_exact_for_car_and_bike(rate: int, vtype: VehicleType, hours: int):
    """Exact whole-hour stays equal quoted rate * hours up to daily cap without double bike halving."""
    rules = build_marketplace_fee_rules(rate_snapshot=rate, daily_cap_snapshot=None)
    entry = datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc)
    booked_end = entry + timedelta(hours=hours)
    bd = calculate_fee(entry, booked_end, booked_end, vtype, rules=rules)
    assert bd.overstay_fee == 0
    assert bd.base_fee == rate * hours
    assert bd.total == rate * hours


def test_marketplace_fee_edge_cases_odd_rate_caps_grace_and_bike():
    """Verify odd rate 75 overstay (38/75), grace=0, explicit vs default cap, bike scaling, and v1 parity."""
    entry = datetime(2026, 12, 1, 10, 0, tzinfo=timezone.utc)

    # 1. Grace period <= 15 min -> Rs 0
    rules_75 = build_marketplace_fee_rules(rate_snapshot=75, daily_cap_snapshot=None)
    bd_grace = calculate_fee(entry, entry + timedelta(minutes=15), entry + timedelta(hours=1), VehicleType.CAR, rules=rules_75)
    assert bd_grace.total == 0

    # 2. Odd rate 75 overstay: 50% = 37.5 -> 38 for 1h overstay, 75 for 2h overstay
    booked_1h = entry + timedelta(hours=1)
    # Entered 15m late (50m stay -> 1h base = 75) + 5m overstay (1h overstay = 38)
    bd_over_1h_within_base = calculate_fee(
        entry + timedelta(minutes=15),
        booked_1h + timedelta(minutes=5),
        booked_1h,
        VehicleType.CAR,
        rules=rules_75,
    )
    assert bd_over_1h_within_base.base_fee == 75
    assert bd_over_1h_within_base.overstay_fee == 38
    assert bd_over_1h_within_base.total == 113

    # Full 61m stay (2 started hours base = 150) + 1m overstay (1h overstay = 38)
    bd_over_1h = calculate_fee(entry, booked_1h + timedelta(minutes=1), booked_1h, VehicleType.CAR, rules=rules_75)
    assert bd_over_1h.base_fee == 150
    assert bd_over_1h.overstay_fee == 38
    assert bd_over_1h.total == 188

    # 2h overstay (75m past booked_end -> 2 * 37.5 = 75 overstay); 2h stay + 15m -> 3h base
    bd_over_2h = calculate_fee(
        entry + timedelta(minutes=15),
        booked_1h + timedelta(minutes=75),
        booked_1h,
        VehicleType.CAR,
        rules=rules_75,
    )
    assert bd_over_2h.base_fee == 150
    assert bd_over_2h.overstay_fee == 75
    assert bd_over_2h.total == 225

    # 3. 24h+ with default cap (8 * rate) vs explicit cap
    bd_24h_default = calculate_fee(entry, entry + timedelta(hours=26), entry + timedelta(hours=30), VehicleType.CAR, rules=rules_75)
    # 1 x 24h @ 600 + 2h @ 75 = 750
    assert bd_24h_default.base_fee == 600 + 150

    rules_capped = build_marketplace_fee_rules(rate_snapshot=40, daily_cap_snapshot=250)
    bd_10h_capped = calculate_fee(entry, entry + timedelta(hours=10), entry + timedelta(hours=12), VehicleType.CAR, rules=rules_capped)
    assert bd_10h_capped.base_fee == 250  # 10*40=400 capped to 250

    # 4. BIKE explicit vs fallback pricing + daily_cap scaling
    lst_obj = SimpleNamespace(price_per_hour=50, bike_price_per_hour=25, daily_cap=300)
    bike_explicit_rate = effective_listing_hourly_rate(
        vehicle_type=VehicleType.BIKE,
        price_per_hour=lst_obj.price_per_hour,
        bike_price_per_hour=lst_obj.bike_price_per_hour,
    )
    assert bike_explicit_rate == 25
    assert scaled_daily_cap_for_booking(lst_obj, effective_rate=bike_explicit_rate) == 150

    bike_fallback_rate = effective_listing_hourly_rate(
        vehicle_type=VehicleType.BIKE,
        price_per_hour=75,
        bike_price_per_hour=None,
    )
    assert bike_fallback_rate == 38  # ceil(75 * 0.5)
    # Ensure calculate_booking_fee never multiplies bike rate_snapshot by 0.5 a second time
    mock_bk = SimpleNamespace(
        rate_snapshot=bike_fallback_rate,
        daily_cap_snapshot=None,
        entry_time=entry,
        end_time=entry + timedelta(hours=2),
        vehicle_type=VehicleType.BIKE,
    )
    bd_bike = calculate_booking_fee(mock_bk, exit_dt=entry + timedelta(hours=2))
    assert bd_bike.total == 76  # 2 * 38, NOT 38

    # 5. MANAGED_LOT (rate_snapshot=None) preserves v1 tariff unchanged
    v1_rules = load_fee_rules()
    lot_bk = SimpleNamespace(
        rate_snapshot=None,
        daily_cap_snapshot=None,
        entry_time=entry,
        end_time=entry + timedelta(hours=2),
        vehicle_type=VehicleType.CAR,
    )
    assert calculate_booking_fee(lot_bk, exit_dt=entry + timedelta(hours=2)).total == 35
    lot_bk_bike = SimpleNamespace(
        rate_snapshot=None,
        daily_cap_snapshot=None,
        entry_time=entry,
        end_time=entry + timedelta(hours=2),
        vehicle_type=VehicleType.BIKE,
    )
    assert calculate_booking_fee(lot_bk_bike, exit_dt=entry + timedelta(hours=2)).total == 18
    assert v1_rules.daily_cap == Decimal("200")


def test_commission_split_exact_sum_200_random_cases():
    """Verify ceil commission math across 200 random totals and percentages."""
    rng = random.Random(20261206)
    for _ in range(200):
        total = rng.randint(0, 10000)
        pct = rng.choice([0, 5, 10, 15, 20, 25])
        pf, oe = compute_commission(total, pct)
        assert pf >= 0 and oe >= 0
        assert pf + oe == total
        if total > 0 and pct > 0:
            assert pf * 100 >= total * pct
            assert (pf - 1) * 100 < total * pct


def test_end_to_end_marketplace_pay_receipt_earnings_and_owner_bookings(mkt_ctx):
    """Full lifecycle: list -> approve -> quote -> book -> enter -> exit -> pay -> receipt -> earnings & bookings."""
    app = mkt_ctx["app"]
    db = mkt_ctx["db"]
    client = TestClient(app)

    # 1. Owner creates a PRIVATE listing (Rs 40 CAR, Rs 25 BIKE, cap 280) & admin approves
    r_create = client.post(
        "/listings",
        json={
            "title": "Koramangala Covered Port",
            "description": "Private porch space",
            "locality": "Koramangala",
            "city": "Bengaluru",
            "address_private": "80ft Road Block 4, Koramangala",
            "lat": 12.935,
            "lng": 77.624,
            "vehicle_types": "BOTH",
            "price_per_hour": 40,
            "bike_price_per_hour": 25,
            "daily_cap": 280,
            "negotiable": True,
            "auto_accept_price_per_hour": 36,
            "capacity": 2,
            "tz": "Asia/Kolkata",
            "availability_mode": "ALWAYS",
            "min_booking_minutes": 30,
            "max_booking_minutes": 1440,
            "rules": [],
            "windows": [],
        },
        headers=mkt_ctx["owner_headers"],
    )
    assert r_create.status_code == 201, r_create.text
    lid = r_create.json()["id"]

    assert (
        client.patch(
            f"/admin/listings/{lid}",
            json={"status": "APPROVED"},
            headers=mkt_ctx["admin_headers"],
        ).status_code
        == 200
    )

    now = datetime.now(timezone.utc)
    book_start = now + timedelta(minutes=2)
    book_end = book_start + timedelta(hours=2)

    # 2. Quote before booking (creates 0 bookings)
    r_quote = client.post(
        f"/listings/{lid}/quote",
        json={"start": book_start.isoformat(), "end": book_end.isoformat(), "vehicle_type": "CAR"},
    )
    assert r_quote.status_code == 200, r_quote.text
    q = r_quote.json()
    assert q["fits"] is True
    assert q["friendly_reason_if_not"] is None
    assert q["rate_per_hour"] == 40
    assert q["estimated_total"] == 80
    assert q["daily_cap"] == 280
    assert q["grace_minutes"] == 15
    assert db.query(Booking).count() == 0

    # 3. Book slot
    r_bk = client.post(
        "/bookings",
        json={
            "listing_id": lid,
            "vehicle_number": "KA05MK1010",
            "vehicle_type": "CAR",
            "start_time": book_start.isoformat(),
            "end_time": book_end.isoformat(),
        },
        headers=mkt_ctx["renter_headers"],
    )
    assert r_bk.status_code == 201, r_bk.text
    bid = r_bk.json()["id"]
    qr_token = r_bk.json()["qr_token"]
    assert r_bk.json()["rate_snapshot"] == 40
    assert r_bk.json()["commission_pct_snapshot"] == 15

    # 4. Gate entry
    assert client.post("/gate/entry", json={"qr_token": qr_token}).status_code == 200

    # Backdate booking in test DB so exit at `now` triggers 2h base (115 min) + 1h overstay (30 min)
    # Base = 2 * 40 = 80; Overstay 30 min = 1 started hr @ 50% of 40 = 20; Total = 100
    bk_row = db.query(Booking).filter(Booking.id == bid).first()
    assert bk_row is not None
    bk_row.start_time = now - timedelta(hours=2, minutes=30)
    bk_row.end_time = now - timedelta(minutes=30)
    bk_row.entry_time = now - timedelta(hours=1, minutes=55)
    db.commit()
    qr_valid_exit = create_qr_token(bk_row, now=bk_row.created_at)

    # 5. Exit scan computes marketplace snapshot tariff
    r_exit = client.post("/gate/exit", json={"qr_token": qr_valid_exit})
    assert r_exit.status_code == 200, r_exit.text
    ex = r_exit.json()
    assert ex["payment_required"] is True
    assert ex["breakdown"]["base_fee"] == 80
    assert ex["breakdown"]["overstay_fee"] == 20
    assert ex["breakdown"]["total"] == 100

    # 6. Pay + commission split (ceil(100 * 15 / 100) = 15, owner_earning = 85)
    r_pay = client.post(
        "/payments/pay",
        json={
            "booking_id": bid,
            "method": "MOCK_UPI",
            "upi_id": "asha@upi",
            "qr_token": qr_valid_exit,
        },
    )
    assert r_pay.status_code == 200, r_pay.text
    pay_out = r_pay.json()
    assert pay_out["amount"] == 100
    assert pay_out["base_fee"] == 80
    assert pay_out["overstay_fee"] == 20
    assert pay_out["platform_fee"] == 15
    assert pay_out["owner_earning"] == 85
    assert pay_out["commission_pct_snapshot"] == 15

    # 7. Idempotent repeat pay WITH qr_token -> 200 same payment_id, 0 new rows; WITHOUT qr_token -> 409
    r_rep = client.post(
        "/payments/pay",
        json={
            "booking_id": bid,
            "method": "MOCK_UPI",
            "upi_id": "asha@upi",
            "qr_token": qr_valid_exit,
        },
    )
    assert r_rep.status_code == 200
    assert r_rep.json()["payment_id"] == pay_out["payment_id"]
    assert db.query(Payment).filter(Payment.booking_id == bid).count() == 1
    assert db.query(GateLog).filter(GateLog.booking_id == bid).count() == 2

    assert (
        client.post(
            "/payments/pay",
            json={"booking_id": bid, "method": "MOCK_UPI", "upi_id": "asha@upi"},
        ).status_code
        == 409
    )

    # 8. Check BOTH receipt PDFs for ASCII Rs, rate/hr, base, overstay, total, fee %, and owner earning
    for receipt_url in (pay_out["receipt_url"], f"/bookings/{bid}/receipt.pdf"):
        r_pdf = client.get(receipt_url)
        assert r_pdf.status_code == 200
        text = _extract_pdf_text(r_pdf.content)
        assert "₹" not in text
        assert "Rs 40/hr" in text
        assert "Base: Rs 80" in text
        assert "Overstay: Rs 20" in text
        assert "Total Paid: Rs 100" in text
        assert "Platform Fee (15%): Rs 15" in text
        assert "Owner Earning: Rs 85" in text

    # 9. Add a completed MANAGED_LOT booking payment & verify ADMIN /me/earnings excludes MANAGED_LOT
    managed_slot = (
        db.query(Slot)
        .join(Listing, Slot.listing_id == Listing.id)
        .filter(Listing.type == ListingType.MANAGED_LOT)
        .first()
    )
    assert managed_slot is not None
    r_lot_bk = client.post(
        "/bookings",
        json={
            "slot_id": managed_slot.id,
            "vehicle_number": "KA01ADM99",
            "vehicle_type": "CAR",
            "start_time": (now + timedelta(minutes=2)).isoformat(),
            "end_time": (now + timedelta(hours=2)).isoformat(),
        },
        headers=mkt_ctx["admin_headers"],
    )
    assert r_lot_bk.status_code == 201
    lot_bid = r_lot_bk.json()["id"]
    assert client.post("/gate/entry", json={"qr_token": r_lot_bk.json()["qr_token"]}).status_code == 200
    lot_row = db.query(Booking).filter(Booking.id == lot_bid).first()
    assert lot_row is not None
    lot_row.entry_time = now - timedelta(hours=1, minutes=10)
    db.commit()
    r_lot_pay = client.post(
        "/payments/pay",
        json={"booking_id": lot_bid, "method": "MOCK_UPI", "upi_id": "adm@upi"},
    )
    assert r_lot_pay.status_code == 200
    assert r_lot_pay.json()["platform_fee"] == 0
    assert r_lot_pay.json()["owner_earning"] == r_lot_pay.json()["amount"]
    assert r_lot_pay.json()["commission_pct_snapshot"] == 0

    # Admin owns MANAGED_LOT, NOT private listings -> /me/earnings must return 0!
    r_adm_earn = client.get("/me/earnings", headers=mkt_ctx["admin_headers"])
    assert r_adm_earn.status_code == 200
    assert r_adm_earn.json()["gross"] == 0
    assert r_adm_earn.json()["completed_count"] == 0

    # 10. Verify owner's GET /me/earnings reconciles cleanly
    r_earn = client.get("/me/earnings", headers=mkt_ctx["owner_headers"])
    assert r_earn.status_code == 200, r_earn.text
    earn = r_earn.json()
    assert earn["gross"] == 100
    assert earn["platform_fee"] == 15
    assert earn["net"] == 85
    assert earn["completed_count"] == 1
    assert len(earn["by_listing"]) == 1
    assert earn["by_listing"][0]["listing_id"] == lid
    assert earn["by_listing"][0]["net"] == 85
    assert len(earn["last_30_days"]) == 30
    assert sum(d["gross"] for d in earn["last_30_days"]) == 100
    assert sum(d["net"] for d in earn["last_30_days"]) == 85

    # 11. Verify GET /me/listing-bookings privacy & IDOR protection
    r_lb = client.get("/me/listing-bookings?status=&limit=20", headers=mkt_ctx["owner_headers"])
    assert r_lb.status_code == 200
    lb_rows = r_lb.json()
    assert len(lb_rows) == 1
    row = lb_rows[0]
    assert row["booking_id"] == bid
    assert row["listing_title"] == "Koramangala Covered Port"
    assert row["slot_label"] == "P1"
    assert row["plate"] == "KA05MK1010"
    assert row["rate_snapshot"] == 40
    assert row["negotiated"] is False
    assert row["renter_display"] == "Asha R."
    raw_lb = r_lb.text
    assert "asha.private@test.local" not in raw_lb
    assert "@test.local" not in raw_lb

    # IDOR checks
    assert (
        client.get(f"/me/listing-bookings?listing_id={lid}", headers=mkt_ctx["stranger_headers"]).status_code
        == 403
    )
    assert (
        client.get("/me/listing-bookings?listing_id=999999", headers=mkt_ctx["owner_headers"]).status_code
        == 404
    )
    assert client.get("/me/listing-bookings").status_code == 401
    assert client.get("/me/earnings").status_code == 401


def test_listing_quote_cases(mkt_ctx):
    """Verify POST /listings/{id}/quote for fits, wrong vehicle, outside availability, and full."""
    client = TestClient(mkt_ctx["app"])
    # Create CAR-only SCHEDULED listing open only 09:00-12:00 UTC on Mondays, capacity=1
    r_create = client.post(
        "/listings",
        json={
            "title": "Monday Car Porch",
            "description": "Strict schedule",
            "locality": "Jayanagar",
            "city": "Bengaluru",
            "address_private": "Block 3 Jayanagar",
            "lat": 12.929,
            "lng": 77.583,
            "vehicle_types": "CAR",
            "price_per_hour": 60,
            "daily_cap": 400,
            "negotiable": False,
            "capacity": 1,
            "tz": "UTC",
            "availability_mode": "SCHEDULED",
            "min_booking_minutes": 30,
            "max_booking_minutes": 480,
            "rules": [{"weekday": 0, "start_time": "09:00", "end_time": "12:00"}],
            "windows": [],
        },
        headers=mkt_ctx["owner_headers"],
    )
    assert r_create.status_code == 201
    lid = r_create.json()["id"]
    client.patch(f"/admin/listings/{lid}", json={"status": "APPROVED"}, headers=mkt_ctx["admin_headers"])

    now = datetime.now(timezone.utc)
    days_to_mon = (0 - now.weekday()) % 7 or 7
    mon_start = (now + timedelta(days=days_to_mon)).replace(hour=9, minute=30, second=0, microsecond=0)
    mon_end = mon_start + timedelta(hours=2)

    # 1. Fits
    r_ok = client.post(
        f"/listings/{lid}/quote",
        json={"start": mon_start.isoformat(), "end": mon_end.isoformat(), "vehicle_type": "CAR"},
    )
    assert r_ok.status_code == 200
    assert r_ok.json()["fits"] is True
    assert r_ok.json()["rate_per_hour"] == 60
    assert r_ok.json()["estimated_total"] == 120
    assert r_ok.json()["daily_cap"] == 400

    # 2. Wrong vehicle
    r_veh = client.post(
        f"/listings/{lid}/quote",
        json={"start": mon_start.isoformat(), "end": mon_end.isoformat(), "vehicle_type": "BIKE"},
    )
    assert r_veh.status_code == 200
    assert r_veh.json()["fits"] is False
    assert "BIKE" in (r_veh.json()["friendly_reason_if_not"] or "")

    # 3. Outside availability (Tuesday)
    tue_start = mon_start + timedelta(days=1)
    r_out = client.post(
        f"/listings/{lid}/quote",
        json={"start": tue_start.isoformat(), "end": (tue_start + timedelta(hours=1)).isoformat(), "vehicle_type": "CAR"},
    )
    assert r_out.status_code == 200
    assert r_out.json()["fits"] is False
    assert r_out.json()["friendly_reason_if_not"]

    # 4. Book Monday window -> quote same window now reports full (fits=False)
    r_bk = client.post(
        "/bookings",
        json={
            "listing_id": lid,
            "vehicle_number": "KA01QT9999",
            "vehicle_type": "CAR",
            "start_time": mon_start.isoformat(),
            "end_time": mon_end.isoformat(),
        },
        headers=mkt_ctx["renter_headers"],
    )
    assert r_bk.status_code == 201

    r_full = client.post(
        f"/listings/{lid}/quote",
        json={"start": mon_start.isoformat(), "end": mon_end.isoformat(), "vehicle_type": "CAR"},
    )
    assert r_full.status_code == 200
    assert r_full.json()["fits"] is False
    assert r_full.json()["friendly_reason_if_not"]

    # 5. Missing listing -> 404
    assert (
        client.post(
            "/listings/999999/quote",
            json={"start": mon_start.isoformat(), "end": mon_end.isoformat(), "vehicle_type": "CAR"},
        ).status_code
        == 404
    )
