"""
tests/test_p4_admin_and_security.py — P4 backend tests (CSV injection, marketplace-summary, seed history).

Never modifies any existing pre-P4 pytest files. Uses temporary/test DBs only.
"""
from __future__ import annotations

import csv
import io
import os
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.auth import create_access_token, hash_password
from backend.database import SessionLocal, engine
from backend.models import (
    Booking,
    BookingStatus,
    GateDirection,
    GateLog,
    GateResult,
    Listing,
    ListingStatus,
    ListingType,
    Negotiation,
    Payment,
    PaymentMethod,
    PaymentStatus,
    Slot,
    User,
    UserRole,
    VehicleType,
)
from backend.services.analytics import sanitize_csv_cell
from backend.services.fee_engine import calculate_booking_fee, compute_commission
from seed import seed_database
from tests.invariants import check_invariants


@pytest.fixture(scope="module")
def p4_ctx():
    from backend.main import app

    summary = seed_database(days=30, reset=True, seed_val=42)
    db = SessionLocal()
    try:
        regular = User(
            name="P4 Normal User",
            email="p4_normal@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=datetime.now(timezone.utc),
        )
        db.add(regular)
        db.commit()
        db.refresh(regular)
        user_headers = {"Authorization": f"Bearer {create_access_token(regular)}"}
        regular_id = regular.id
    finally:
        db.close()

    client = TestClient(app)
    r_adm = client.post(
        "/auth/login",
        json={
            "email": os.environ["ADMIN_USERNAME"],
            "password": os.environ["ADMIN_PASSWORD"],
        },
    )
    assert r_adm.status_code == 200
    admin_headers = {"Authorization": f"Bearer {r_adm.json()['access_token']}"}

    yield {
        "client": client,
        "summary": summary,
        "admin_headers": admin_headers,
        "user_headers": user_headers,
        "regular_id": regular_id,
    }

    engine.dispose()
    root = Path(__file__).parent.parent
    for suffix in ("", "-wal", "-shm"):
        p = root / f"test_parking.db{suffix}"
        if p.exists():
            p.unlink()


def test_sanitize_csv_cell_unit():
    assert sanitize_csv_cell("=CMD|' /C calc'!A0") == "'=CMD|' /C calc'!A0"
    assert sanitize_csv_cell("+1+2") == "'+1+2"
    assert sanitize_csv_cell("-2+3") == "'-2+3"
    assert sanitize_csv_cell("@SUM(A1:A2)") == "'@SUM(A1:A2)"
    # Numbers and safe strings remain untouched
    assert sanitize_csv_cell(-42) == -42
    assert sanitize_csv_cell(Decimal("125.00")) == Decimal("125.00")
    assert sanitize_csv_cell("2026-12-10 09:00:00 IST") == "2026-12-10 09:00:00 IST"
    assert sanitize_csv_cell("Aarav Mehta") == "Aarav Mehta"


def test_csv_export_neutralizes_formula_injection_and_preserves_headers_and_numbers(p4_ctx):
    client: TestClient = p4_ctx["client"]
    now = datetime.now(timezone.utc)

    db = SessionLocal()
    try:
        slot = db.query(Slot).first()
        assert slot is not None

        samples = [
            ("=HYPERLINK(\"http://evil\", \"Click\")", "=evil@test.local", "=PLATE1"),
            ("+CMD|' /C calc'!A0", "+bad@test.local", "+PLATE2"),
            ("-2+3+cmd|' /C calc'!A0", "-minus@test.local", "-PLATE3"),
            ("@SUM(1+1)*cmd|' /C calc'!A0", "@at@test.local", "@PLATE4"),
        ]
        created_bk_ids: list[int] = []
        for idx, (u_name, u_email, plate) in enumerate(samples):
            u = User(
                name=u_name,
                email=f"inj{idx}_{u_email}",
                password_hash=hash_password("secret123"),
                role=UserRole.USER,
                created_at=now,
            )
            db.add(u)
            db.flush()

            bk = Booking(
                user_id=u.id,
                slot_id=slot.id,
                listing_id=slot.listing_id,
                vehicle_number=plate,
                vehicle_type=VehicleType.CAR,
                start_time=now - timedelta(hours=4 + idx),
                end_time=now - timedelta(hours=3 + idx),
                entry_time=now - timedelta(hours=4 + idx),
                exit_time=now - timedelta(hours=3 + idx),
                status=BookingStatus.COMPLETED,
                created_at=now - timedelta(hours=5),
            )
            db.add(bk)
            db.flush()
            created_bk_ids.append(bk.id)

            db.add(
                Payment(
                    booking_id=bk.id,
                    amount=Decimal("60"),
                    base_fee=Decimal("60"),
                    overstay_fee=Decimal("0"),
                    platform_fee=0,
                    owner_earning=60,
                    method=PaymentMethod.MOCK_UPI,
                    status=PaymentStatus.COMPLETED,
                    paid_at=now - timedelta(hours=1),
                )
            )
            db.add(
                GateLog(
                    timestamp=now - timedelta(minutes=30),
                    direction=GateDirection.ENTRY,
                    booking_id=bk.id,
                    result=GateResult.DENIED,
                    reason=f"{u_name}",
                )
            )
        db.commit()
    finally:
        db.close()

    # 1. Bookings CSV export
    r_bk = client.get("/admin/csv-export?dataset=bookings&days=7", headers=p4_ctx["admin_headers"])
    assert r_bk.status_code == 200
    bk_rows = list(csv.reader(io.StringIO(r_bk.text)))
    assert bk_rows[0] == [
        "booking_id", "user_name", "user_email", "slot", "zone",
        "vehicle_number", "vehicle_type", "status",
        "start_time", "end_time", "entry_time", "exit_time", "amount_rs",
    ]
    injected_bk = [row for row in bk_rows[1:] if int(row[0]) in created_bk_ids]
    assert len(injected_bk) == 4
    for row in injected_bk:
        assert row[1].startswith("'") and row[1][1] in ("=", "+", "-", "@")
        assert row[5].startswith("'") and row[5][1] in ("=", "+", "-", "@")
        # Numeric booking_id and amount_rs remain untouched digits
        assert row[0].isdigit()
        assert row[12].isdigit()

    # 2. Payments CSV export
    r_pay = client.get("/admin/csv-export?dataset=payments&days=7", headers=p4_ctx["admin_headers"])
    assert r_pay.status_code == 200
    pay_rows = list(csv.reader(io.StringIO(r_pay.text)))
    assert pay_rows[0][0] == "payment_id"
    inj_pay = [row for row in pay_rows[1:] if int(row[1]) in created_bk_ids]
    assert len(inj_pay) == 4
    for row in inj_pay:
        assert row[3].startswith("'")
        assert row[5].replace(".", "", 1).isdigit()

    # 3. Gate logs CSV export
    r_gl = client.get("/admin/csv-export?dataset=gate_logs&days=7", headers=p4_ctx["admin_headers"])
    assert r_gl.status_code == 200
    gl_rows = list(csv.reader(io.StringIO(r_gl.text)))
    assert gl_rows[0] == ["log_id", "timestamp", "direction", "booking_id", "result", "reason"]
    inj_gl = [row for row in gl_rows[1:] if row[3] and int(row[3]) in created_bk_ids]
    assert len(inj_gl) == 4
    for row in inj_gl:
        assert row[5].startswith("'") and row[5][1] in ("=", "+", "-", "@")


def test_admin_marketplace_summary_auth_and_reconciliation(p4_ctx):
    client: TestClient = p4_ctx["client"]

    # Auth enforcement: 401 logged out, 403 non-admin
    assert client.get("/admin/marketplace-summary?days=30").status_code == 401
    assert client.get("/admin/marketplace-summary?days=30", headers=p4_ctx["user_headers"]).status_code == 403

    r = client.get("/admin/marketplace-summary?days=30", headers=p4_ctx["admin_headers"])
    assert r.status_code == 200, r.text
    data = r.json()

    assert data["days"] == 30
    assert data["completed_bookings"] >= 25
    assert data["active_listings"] == 11
    assert data["pending_listings"] == 2
    assert data["gross_rs"] > 0
    assert data["platform_fee_rs"] > 0
    assert data["owner_net_rs"] > 0
    assert data["gross_rs"] == data["platform_fee_rs"] + data["owner_net_rs"]

    # Direct reconciliation against payments, bookings, listings, negotiations tables
    db = SessionLocal()
    try:
        cutoff = datetime.now(timezone.utc) - timedelta(days=30)
        all_completed_pays = (
            db.query(Payment)
            .filter(Payment.status == PaymentStatus.COMPLETED, Payment.paid_at >= cutoff)
            .all()
        )
        pvt_pays = [
            p for p in all_completed_pays
            if p.booking and p.booking.listing and p.booking.listing.type == ListingType.PRIVATE
        ]
        mng_pays = [
            p for p in all_completed_pays
            if p.booking and p.booking.listing and p.booking.listing.type == ListingType.MANAGED_LOT
        ]

        expected_gross = sum(int(round(float(p.amount))) for p in pvt_pays)
        expected_fee = sum(int(p.platform_fee) for p in all_completed_pays)
        expected_net = sum(int(p.owner_earning) for p in pvt_pays)

        assert data["gross_rs"] == expected_gross
        assert data["platform_fee_rs"] == expected_fee
        assert data["owner_net_rs"] == expected_net

        # commission_by_day sums reconcile cleanly
        assert len(data["commission_by_day"]) == 30
        assert sum(d["gross_rs"] for d in data["commission_by_day"]) == expected_gross
        assert sum(d["platform_fee_rs"] for d in data["commission_by_day"]) == expected_fee
        assert sum(d["owner_net_rs"] for d in data["commission_by_day"]) == expected_net

        # bookings_by_listing_type matches COMPLETED revenue for both types
        by_type = {row["listing_type"]: row for row in data["bookings_by_listing_type"]}
        assert set(by_type.keys()) == {"MANAGED_LOT", "PRIVATE"}
        assert by_type["PRIVATE"]["revenue_rs"] == expected_gross
        assert by_type["MANAGED_LOT"]["revenue_rs"] == sum(int(round(float(p.amount))) for p in mng_pays)

        # top_5_localities non-empty, sorted desc by completed_bookings
        locs = data["top_5_localities"]
        assert 1 <= len(locs) <= 5
        assert [x["completed_bookings"] for x in locs] == sorted(
            [x["completed_bookings"] for x in locs], reverse=True
        )

        # negotiation counts reconcile
        negs = db.query(Negotiation).filter(Negotiation.created_at >= cutoff).all()
        assert data["negotiations"]["opened"] == len(negs)
        assert data["negotiations"]["accepted"] == 1
        assert data["negotiations"]["rejected"] == 1
    finally:
        db.close()


def test_seeded_25_completed_marketplace_bookings_and_owner_earnings(p4_ctx):
    """Verify fresh deterministic seed has 25 COMPLETED marketplace bookings with valid fees & owner earnings."""
    from backend.main import app

    seed_database(days=30, reset=True, seed_val=42)
    db = SessionLocal()
    try:
        check_invariants(db)
        pvt_completed = (
            db.query(Booking)
            .join(Listing, Booking.listing_id == Listing.id)
            .filter(Listing.type == ListingType.PRIVATE, Booking.status == BookingStatus.COMPLETED)
            .all()
        )
        assert len(pvt_completed) == 25
        for bk in pvt_completed:
            assert len(bk.payments) == 1
            pay = bk.payments[0]
            assert pay.status == PaymentStatus.COMPLETED
            bd = calculate_booking_fee(bk, entry=bk.entry_time, exit_dt=bk.exit_time)
            pf, oe = compute_commission(bd.total, int(bk.commission_pct_snapshot))
            assert int(pay.amount) == bd.total
            assert int(pay.base_fee) == bd.base_fee
            assert int(pay.overstay_fee) == bd.overstay_fee
            assert int(pay.platform_fee) == pf
            assert int(pay.owner_earning) == oe
    finally:
        db.close()

    client = TestClient(app)
    r_own = client.post("/auth/login", json={"email": "owner1.demo@parking.local", "password": os.environ.get("SEED_DEMO_PASSWORD", "DemoPass123")})
    assert r_own.status_code == 200
    r_earn = client.get("/me/earnings", headers={"Authorization": f"Bearer {r_own.json()['access_token']}"})
    assert r_earn.status_code == 200
    earn = r_earn.json()
    assert earn["gross"] > 0
    assert earn["net"] > 0
    assert earn["platform_fee"] > 0
    assert earn["completed_count"] > 0
