"""
tests/test_v3_search_and_geo.py — Layer N2 backend geo, search, rate-limit,
privacy, and 200-random-window search-vs-booking consistency tests.
"""
from __future__ import annotations

import logging
import math
import random
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.auth import create_access_token, hash_password
from backend.database import SessionLocal, engine
from backend.models import Booking, Listing, ListingStatus, ListingType, Slot, User, UserRole
from backend.schemas import SlotDisplayStatus
from backend.services.geo import bounding_box, haversine_distance_m, walk_minutes_approx
from backend.services.qr_service import get_qr_path
from backend.services.search import reset_search_rate_limiter
from backend.services.slot_status import get_slot_status
from seed import seed_database


def _independent_haversine_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    r = 6_371_000.0
    p1 = lat1 * math.pi / 180.0
    p2 = lat2 * math.pi / 180.0
    dp = (lat2 - lat1) * math.pi / 180.0
    dl = (lng2 - lng1) * math.pi / 180.0
    a = math.sin(dp / 2.0) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2.0) ** 2
    return 2.0 * r * math.asin(min(1.0, math.sqrt(a)))


@pytest.fixture()
def n2_ctx():
    from backend.main import app

    reset_search_rate_limiter()
    summary = seed_database(days=30, reset=True, seed_val=42)
    assert summary["listings"] == 15  # 1 MANAGED_LOT + 14 PRIVATE

    db = SessionLocal()
    now = datetime.now(timezone.utc)
    try:
        driver = User(
            name="Search Probe Driver",
            email="probe.driver@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        db.add(driver)
        db.commit()
        db.refresh(driver)
        headers = {"Authorization": f"Bearer {create_access_token(driver)}"}
    finally:
        db.close()

    client = TestClient(app)
    yield {
        "client": client,
        "driver_id": driver.id,
        "headers": headers,
    }
    reset_search_rate_limiter()
    engine.dispose()
    root = Path(__file__).parent.parent
    for suffix in ("", "-wal", "-shm"):
        p = root / f"test_parking.db{suffix}"
        if p.exists():
            p.unlink()


def test_geo_haversine_known_cities_walking_and_bbox():
    # Bengaluru (12.9716, 77.5946) -> Mysuru (12.2958, 76.6394) ~ 128 km
    d_blr_mys = haversine_distance_m(12.9716, 77.5946, 12.2958, 76.6394)
    assert abs(d_blr_mys - 128_000.0) / 128_000.0 < 0.02

    # Mumbai (19.0760, 72.8777) -> Pune (18.5204, 73.8567) ~ 120 km
    d_bom_pnq = haversine_distance_m(19.0760, 72.8777, 18.5204, 73.8567)
    assert abs(d_bom_pnq - 120_000.0) / 120_000.0 < 0.02

    assert walk_minutes_approx(0.0) == 0
    assert walk_minutes_approx(1.0) == 1
    assert walk_minutes_approx(80.0) == 1
    assert walk_minutes_approx(81.0) == 2
    assert walk_minutes_approx(320.0) == 4

    min_lat, max_lat, min_lng, max_lng = bounding_box(12.9716, 77.5946, 5.0)
    assert min_lat < 12.9716 < max_lat
    assert min_lng < 77.5946 < max_lng


def test_search_correctness_filters_sorting_and_rules(n2_ctx):
    client: TestClient = n2_ctx["client"]
    now = datetime.now(timezone.utc)
    # Pick weekday 10:00-12:00 IST (guaranteed inside Mon-Fri office hours)
    days_ahead = (7 - now.weekday()) % 7 or 1
    while (now + timedelta(days=days_ahead)).weekday() >= 5:
        days_ahead += 1
    base_day = (now + timedelta(days=days_ahead)).astimezone(timezone(timedelta(hours=5, minutes=30))).date()
    win_start = datetime(base_day.year, base_day.month, base_day.day, 10, 0, tzinfo=timezone(timedelta(hours=5, minutes=30))).astimezone(timezone.utc)
    win_end = win_start + timedelta(hours=2)

    # 1. Verify distance & seeded distances against independent haversine (<1 m tolerance)
    r_all = client.post(
        "/listings/search",
        json={
            "lat": 12.9716,
            "lng": 77.5946,
            "radius_km": 10.0,
            "mode": "window",
            "start": win_start.isoformat(),
            "end": win_end.isoformat(),
            "vehicle_type": "CAR",
            "sort": "distance",
            "limit": 50,
        },
    )
    assert r_all.status_code == 200, r_all.text
    body = r_all.json()
    items = body["results"]
    assert len(items) >= 5
    assert body["nearest_outside_radius"] == []

    dists = [it["distance_m"] for it in items]
    assert dists == sorted(dists)

    db = SessionLocal()
    try:
        by_id = {l.id: l for l in db.query(Listing).all()}
        pending_rejected_ids = {
            lid for lid, l in by_id.items() if l.status in (ListingStatus.PENDING, ListingStatus.REJECTED, ListingStatus.PAUSED)
        }
        for it in items:
            assert it["id"] not in pending_rejected_ids
            src = by_id[it["id"]]
            expected_d = _independent_haversine_m(12.9716, 77.5946, src.lat, src.lng)
            assert abs(it["distance_m"] - expected_d) <= 1.0
            assert "address_private" not in it
            assert "auto_accept_price_per_hour" not in it
            assert "reason_not_listed" not in it
            assert abs(round(src.lat, 3) - it["lat"]) < 1e-6
    finally:
        db.close()

    # 2. Price sorting + Bike effective hourly rate
    r_bike = client.post(
        "/listings/search",
        json={
            "lat": 12.9716,
            "lng": 77.5946,
            "radius_km": 10.0,
            "mode": "window",
            "start": win_start.isoformat(),
            "end": win_end.isoformat(),
            "vehicle_type": "BIKE",
            "max_price_per_hour": 25,
            "sort": "price",
        },
    )
    assert r_bike.status_code == 200
    bike_items = r_bike.json()["results"]
    assert len(bike_items) >= 2
    assert all(it["price_per_hour"] <= 25 for it in bike_items)
    assert [it["price_per_hour"] for it in bike_items] == sorted(it["price_per_hour"] for it in bike_items)

    # 3. exclude_listing_ids
    ex_id = items[0]["id"]
    r_ex = client.post(
        "/listings/search",
        json={
            "lat": 12.9716,
            "lng": 77.5946,
            "radius_km": 10.0,
            "mode": "window",
            "start": win_start.isoformat(),
            "end": win_end.isoformat(),
            "vehicle_type": "CAR",
            "exclude_listing_ids": [ex_id],
        },
    )
    assert all(it["id"] != ex_id for it in r_ex.json()["results"])

    # 4. Tiny radius -> nearest_outside_radius populated (up to 5 sorted by distance)
    r_empty = client.post(
        "/listings/search",
        json={
            "lat": 12.9000,
            "lng": 77.5000,
            "radius_km": 0.1,
            "mode": "window",
            "start": win_start.isoformat(),
            "end": win_end.isoformat(),
            "vehicle_type": "CAR",
        },
    )
    assert r_empty.status_code == 200
    e_body = r_empty.json()
    assert e_body["results"] == []
    assert 1 <= len(e_body["nearest_outside_radius"]) <= 5
    out_dists = [x["distance_m"] for x in e_body["nearest_outside_radius"]]
    assert out_dists == sorted(out_dists)

    # 5. Managed lot CV-occupied rule in NOW mode vs future window + Maintenance slot exclusion
    db = SessionLocal()
    try:
        managed = db.query(Listing).filter(Listing.type == ListingType.MANAGED_LOT).first()
        m_slots = db.query(Slot).filter(Slot.listing_id == managed.id).all()
        for s in m_slots:
            s.cv_occupied = True
            s.is_maintenance = False
        # Also put a capacity-1 APPROVED private listing into maintenance
        priv1 = db.query(Listing).filter(
            Listing.type == ListingType.PRIVATE,
            Listing.status == ListingStatus.APPROVED,
            Listing.capacity == 1,
        ).first()
        priv1_slot = db.query(Slot).filter(Slot.listing_id == priv1.id).first()
        priv1_slot.is_maintenance = True
        db.commit()
        managed_id = managed.id
        priv1_id = priv1.id
    finally:
        db.close()

    r_now = client.post(
        "/listings/search",
        json={"lat": 12.9716, "lng": 77.5946, "radius_km": 25.0, "mode": "now", "vehicle_type": "CAR"},
    )
    assert r_now.status_code == 200
    now_ids = {it["id"] for it in r_now.json()["results"]}
    assert managed_id not in now_ids  # All 12 managed slots CV-occupied in NOW mode
    assert priv1_id not in now_ids    # Capacity-1 listing under maintenance excluded

    # Future window > 15 min ahead still includes Managed Lot even if cv_occupied=True!
    r_fut = client.post(
        "/listings/search",
        json={
            "lat": 12.9716,
            "lng": 77.5946,
            "radius_km": 25.0,
            "mode": "window",
            "start": (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat(),
            "end": (datetime.now(timezone.utc) + timedelta(hours=4)).isoformat(),
            "vehicle_type": "CAR",
        },
    )
    assert r_fut.status_code == 200
    assert managed_id in {it["id"] for it in r_fut.json()["results"]}


def test_200_random_windows_search_booking_consistency(n2_ctx, monkeypatch):
    """
    CONSISTENCY proof (Amendment A §A8 + N2 Proof 3):
    Over 200 random windows across the next 14 days, a listing qualifies in
    POST /listings/search IFF POST /bookings succeeds with a slot on that listing,
    and get_slot_status(slot, start, window_end=end) reports UNAVAILABLE exactly
    when the listing is outside availability.
    """
    monkeypatch.setenv("SEARCH_RATE_LIMIT_PER_MIN", "1000")
    reset_search_rate_limiter()
    client: TestClient = n2_ctx["client"]
    headers = n2_ctx["headers"]
    rng = random.Random(20261204)

    db = SessionLocal()
    try:
        all_listings = db.query(Listing).order_by(Listing.id.asc()).all()
        listing_ids = [l.id for l in all_listings]
    finally:
        db.close()

    ref_now = datetime.now(timezone.utc).replace(second=0, microsecond=0)
    mismatches: list[dict] = []
    probes = 200

    for i in range(probes):
        offset_mins = rng.randint(25, 14 * 24 * 60 - 120)
        dur_mins = rng.choice([30, 45, 60, 90, 120, 180, 240, 480])
        vtype = rng.choice(["CAR", "BIKE"])
        st = ref_now + timedelta(minutes=offset_mins)
        en = st + timedelta(minutes=dur_mins)

        r_search = client.post(
            "/listings/search",
            json={
                "lat": 12.9716,
                "lng": 77.5946,
                "radius_km": 25.0,
                "mode": "window",
                "start": st.isoformat(),
                "end": en.isoformat(),
                "vehicle_type": vtype,
                "limit": 100,
            },
        )
        assert r_search.status_code == 200, r_search.text
        search_ids = {it["id"] for it in r_search.json()["results"]}

        # Test every listing directly via POST /bookings (cancelling any created booking immediately)
        booked_ids: set[int] = set()
        for lid in listing_ids:
            r_bk = client.post(
                "/bookings",
                headers=headers,
                json={
                    "listing_id": lid,
                    "vehicle_number": f"KA01CN{i:03d}",
                    "vehicle_type": vtype,
                    "start_time": st.isoformat(),
                    "end_time": en.isoformat(),
                },
            )
            if r_bk.status_code == 201:
                booked_ids.add(lid)
                bk_id = r_bk.json()["id"]
                r_can = client.delete(f"/bookings/{bk_id}", headers=headers)
                assert r_can.status_code == 200
                qr_p = get_qr_path(bk_id)
                if qr_p.exists():
                    qr_p.unlink()

        if search_ids != booked_ids:
            mismatches.append(
                {
                    "probe": i,
                    "vtype": vtype,
                    "start": st.isoformat(),
                    "end": en.isoformat(),
                    "only_in_search": sorted(search_ids - booked_ids),
                    "only_in_booking": sorted(booked_ids - search_ids),
                }
            )

    print(f"N2_CONSISTENCY_PROOF probes={probes} matches={probes - len(mismatches)} mismatches={len(mismatches)}")
    assert not mismatches, f"Found search-vs-booking mismatches: {mismatches[:3]}"

    # Spot-check get_slot_status UNAVAILABLE agreement across all listings for sample windows
    db = SessionLocal()
    try:
        from backend.services.availability import load_listing_with_schedule, window_fits_availability

        for l_id in listing_ids:
            listing = load_listing_with_schedule(db, l_id)
            if not listing or not listing.slots:
                continue
            slot = listing.slots[0]
            for j in range(10):
                st = ref_now + timedelta(hours=1 + j * 13)
                en = st + timedelta(hours=2)
                fits, _, _ = window_fits_availability(listing, st, en)
                if not slot.is_maintenance:
                    st_disp = get_slot_status(slot, st, slot.bookings, listing=listing, window_end=en)
                    assert (st_disp == SlotDisplayStatus.UNAVAILABLE) == (not fits)
    finally:
        db.close()


def test_search_rate_limit_and_privacy(n2_ctx, monkeypatch, caplog):
    client: TestClient = n2_ctx["client"]
    monkeypatch.setenv("SEARCH_RATE_LIMIT_PER_MIN", "3")
    reset_search_rate_limiter()

    secret_lat = 12.34567
    secret_lng = 77.65432
    with caplog.at_level(logging.DEBUG):
        for _ in range(3):
            r = client.post(
                "/listings/search",
                json={"lat": secret_lat, "lng": secret_lng, "radius_km": 10.0, "mode": "now"},
            )
            assert r.status_code == 200
        r_429 = client.post(
            "/listings/search",
            json={"lat": secret_lat, "lng": secret_lng, "radius_km": 10.0, "mode": "now"},
        )
        assert r_429.status_code == 429
        assert "wait" in r_429.json()["detail"].lower()

    # Zero user coordinate leaks into application logs or database tables
    log_text = "\n".join(rec.getMessage() for rec in caplog.records)
    assert "12.34567" not in log_text
    assert "77.65432" not in log_text

    # Public detail never exposes address_private or auto_accept_price_per_hour
    db = SessionLocal()
    try:
        approved_neg = db.query(Listing).filter(
            Listing.type == ListingType.PRIVATE,
            Listing.status == ListingStatus.APPROVED,
            Listing.auto_accept_price_per_hour.isnot(None),
        ).first()
        r_pub = client.get(f"/listings/{approved_neg.id}")
        assert r_pub.status_code == 200
        pub_json = r_pub.json()
        assert pub_json["address_private"] is None
        assert "auto_accept_price_per_hour" not in pub_json
    finally:
        db.close()
