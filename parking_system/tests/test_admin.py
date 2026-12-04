"""
tests/test_admin.py — Layer 5 acceptance tests (spec §11 L5).

Covers:
  - Admin login works; unauthenticated -> 401; non-admin USER -> 403 on all /admin/* routes
  - 30-day realistic seed data (weekday/hour peaks, ~10% no-show, CAR/BIKE, real fee engine, occupancy_history)
  - KPIs and chart arrays returned by GET /admin/analytics
  - Filterable tables & CSV export (bookings, payments, gate_logs, occupancy)
  - Maintenance toggle immediately updates GET /slots (Live Slots) and blocks bookings (409)
"""
from __future__ import annotations

import csv
import io
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.auth import create_access_token, hash_password
from backend.database import Base, SessionLocal, engine
from backend.models import BookingStatus, Payment, User, UserRole, VehicleType
from backend.services.fee_engine import calculate_fee
from seed import seed_database


@pytest.fixture(scope="module")
def admin_ctx():
    """Seed a fresh DB with 30 days of history once for this test module."""
    from backend.main import app

    summary = seed_database(days=30, reset=True, seed_val=42)
    assert summary["bookings"] > 400
    assert summary["occupancy_history"] >= 700

    db = SessionLocal()
    try:
        regular_user = User(
            name="Normal User",
            email="normal_l5@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=datetime.now(timezone.utc),
        )
        db.add(regular_user)
        db.commit()
        db.refresh(regular_user)
        user_headers = {"Authorization": f"Bearer {create_access_token(regular_user)}"}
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
    assert r_adm.json()["user"]["role"] == "ADMIN"
    admin_headers = {"Authorization": f"Bearer {r_adm.json()['access_token']}"}

    yield {
        "client": client,
        "admin_headers": admin_headers,
        "user_headers": user_headers,
    }

    engine.dispose()
    root = Path(__file__).parent.parent
    for suffix in ("", "-wal", "-shm"):
        p = root / f"test_parking.db{suffix}"
        if p.exists():
            p.unlink()


# ---------------------------------------------------------------------------
# 1. Admin auth enforcement (401 & 403)
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "method, path",
    [
        ("GET", "/admin/analytics"),
        ("GET", "/admin/slots"),
        ("PATCH", "/admin/slots/1"),
        ("GET", "/admin/bookings"),
        ("GET", "/admin/payments"),
        ("GET", "/admin/gate-logs"),
        ("GET", "/admin/csv-export?dataset=bookings"),
    ],
)
def test_admin_endpoints_reject_unauthenticated_and_non_admin(admin_ctx, method: str, path: str):
    client: TestClient = admin_ctx["client"]
    kwargs = {"json": {"is_maintenance": True}} if method == "PATCH" else {}

    r_unauth = client.request(method, path, **kwargs)
    assert r_unauth.status_code == 401

    r_user = client.request(method, path, headers=admin_ctx["user_headers"], **kwargs)
    assert r_user.status_code == 403


# ---------------------------------------------------------------------------
# 2. 30-day realistic seed & analytics KPIs + charts
# ---------------------------------------------------------------------------

def test_seeded_30_day_analytics_and_real_fee_engine(admin_ctx):
    client: TestClient = admin_ctx["client"]

    r = client.get("/admin/analytics?days=30", headers=admin_ctx["admin_headers"])
    assert r.status_code == 200, r.text
    data = r.json()

    # Realistic 30-day metrics
    assert data["total_revenue_rs"] > 0
    assert data["total_bookings"] > 400
    assert data["completed_bookings"] > 300
    assert data["avg_duration_minutes"] > 30
    assert 5.0 <= data["no_show_rate_pct"] <= 16.0  # ~10% no-show rate
    assert data["total_slots"] == 12

    # Chart arrays
    assert len(data["daily_revenue"]) == 30
    assert len(data["hourly_peaks"]) == 24
    assert len(data["weekday_demand"]) == 7
    assert {v["vehicle_type"] for v in data["vehicle_mix"]} == {"CAR", "BIKE"}
    assert all(v["count"] > 0 for v in data["vehicle_mix"])
    assert {z["zone"] for z in data["zone_utilization"]} == {"A", "B"}
    assert len(data["occupancy_trend"]) >= 700

    # Weekday demand higher per-day than weekend demand
    wk = {w["weekday"]: w["bookings"] for w in data["weekday_demand"]}
    weekday_avg = sum(wk[d] for d in ("Mon", "Tue", "Wed", "Thu", "Fri")) / 5.0
    weekend_avg = sum(wk[d] for d in ("Sat", "Sun")) / 2.0
    assert weekday_avg > weekend_avg

    # Verify seeded payments match real calculate_fee()
    db = SessionLocal()
    try:
        sample_payments = db.query(Payment).limit(20).all()
        assert len(sample_payments) == 20
        for p in sample_payments:
            b = p.booking
            bd = calculate_fee(b.entry_time, b.exit_time, b.end_time, b.vehicle_type)
            assert int(p.amount) == bd.total
            assert int(p.base_fee) == bd.base_fee
            assert int(p.overstay_fee) == bd.overstay_fee
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 3. Filterable tables & CSV export
# ---------------------------------------------------------------------------

def test_admin_filters_and_csv_export(admin_ctx):
    client: TestClient = admin_ctx["client"]

    # Filtered bookings JSON
    r_b = client.get(
        "/admin/bookings?days=30&vehicle_type=BIKE&status=COMPLETED",
        headers=admin_ctx["admin_headers"],
    )
    assert r_b.status_code == 200
    rows = r_b.json()
    assert len(rows) > 0
    assert all(row["vehicle_type"] == "BIKE" and row["status"] == "COMPLETED" for row in rows)

    # CSV exports for all 4 datasets
    for dataset, expected_first_col in (
        ("bookings", "booking_id"),
        ("payments", "payment_id"),
        ("gate_logs", "log_id"),
        ("occupancy", "id"),
    ):
        r_csv = client.get(
            f"/admin/csv-export?dataset={dataset}&days=30",
            headers=admin_ctx["admin_headers"],
        )
        assert r_csv.status_code == 200
        assert "text/csv" in r_csv.headers["content-type"]
        parsed = list(csv.reader(io.StringIO(r_csv.text)))
        assert len(parsed) >= 2
        assert parsed[0][0] == expected_first_col

    assert (
        client.get("/admin/csv-export?dataset=unknown", headers=admin_ctx["admin_headers"]).status_code
        == 400
    )


# ---------------------------------------------------------------------------
# 4. Maintenance toggle propagates immediately to /slots & blocks bookings
# ---------------------------------------------------------------------------

def test_maintenance_toggle_updates_live_slots_and_blocks_bookings(admin_ctx):
    client: TestClient = admin_ctx["client"]
    slots = client.get("/slots").json()
    target = slots[0]

    # Enable maintenance via admin PATCH
    r_on = client.patch(
        f"/admin/slots/{target['id']}",
        headers=admin_ctx["admin_headers"],
        json={"is_maintenance": True},
    )
    assert r_on.status_code == 200
    assert r_on.json()["status"] == "MAINTENANCE"
    assert r_on.json()["is_maintenance"] is True

    # Immediately reflected on GET /slots (used by 1_Live_Slots)
    live_slots = client.get("/slots").json()
    matched = next(s for s in live_slots if s["id"] == target["id"])
    assert matched["status"] == "MAINTENANCE"

    # Blocks new booking on that slot -> 409
    now = datetime.now(timezone.utc)
    r_block = client.post(
        "/bookings",
        headers=admin_ctx["user_headers"],
        json={
            "slot_id": target["id"],
            "vehicle_number": "KA01MNT01",
            "vehicle_type": "CAR",
            "start_time": (now + timedelta(hours=2)).isoformat(),
            "end_time": (now + timedelta(hours=3)).isoformat(),
        },
    )
    assert r_block.status_code == 409
    assert "maintenance" in r_block.json()["detail"].lower()

    # Clear maintenance -> slot recovers & booking succeeds
    r_off = client.patch(
        f"/admin/slots/{target['id']}",
        headers=admin_ctx["admin_headers"],
        json={"is_maintenance": False},
    )
    assert r_off.status_code == 200
    assert r_off.json()["is_maintenance"] is False

    live_after = client.get("/slots").json()
    matched_after = next(s for s in live_after if s["id"] == target["id"])
    assert matched_after["status"] != "MAINTENANCE"

    r_ok = client.post(
        "/bookings",
        headers=admin_ctx["user_headers"],
        json={
            "slot_id": target["id"],
            "vehicle_number": "KA01MNT01",
            "vehicle_type": "CAR",
            "start_time": (now + timedelta(hours=2)).isoformat(),
            "end_time": (now + timedelta(hours=3)).isoformat(),
        },
    )
    assert r_ok.status_code == 201

    from backend.services.qr_service import get_qr_path
    qr_file = get_qr_path(r_ok.json()["id"])
    if qr_file.exists():
        qr_file.unlink()
