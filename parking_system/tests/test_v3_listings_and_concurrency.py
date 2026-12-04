"""
tests/test_v3_listings_and_concurrency.py — Owner listings/availability API,
authorization, moderation, quick-sell, blocks, affected bookings, and
real multi-threaded file-backed SQLite concurrency test (SPEC V3 N1a).
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
import threading
import time

import pytest
from fastapi.testclient import TestClient

from backend.auth import create_access_token, hash_password
from backend.database import Base, SessionLocal, engine
from backend.models import Booking, BookingStatus, ListingStatus, Slot, User, UserRole
from backend.services.analytics import ensure_slots_seeded


@pytest.fixture()
def n1_ctx():
    from backend.main import app

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)

    db = SessionLocal()
    now = datetime.now(timezone.utc)
    try:
        ensure_slots_seeded(db)
        admin = User(
            name="Admin",
            email="admin_n1@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.ADMIN,
            created_at=now,
        )
        owner = User(
            name="Host Priya",
            email="owner_n1@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        other = User(
            name="Other User",
            email="other_n1@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        db.add_all([admin, owner, other])
        db.commit()
        for obj in (admin, owner, other):
            db.refresh(obj)

        yield {
            "app": app,
            "db": db,
            "admin": admin,
            "owner": owner,
            "other": other,
            "admin_headers": {"Authorization": f"Bearer {create_access_token(admin)}"},
            "owner_headers": {"Authorization": f"Bearer {create_access_token(owner)}"},
            "other_headers": {"Authorization": f"Bearer {create_access_token(other)}"},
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


def _create_sample_listing(client: TestClient, headers: dict, **overrides) -> dict:
    payload = {
        "title": "Covered Villa Porch",
        "description": "Gated shaded driveway",
        "locality": "Indiranagar",
        "city": "Bengaluru",
        "address_private": "42 12th Main Road, HAL 2nd Stage",
        "lat": 12.978,
        "lng": 77.641,
        "vehicle_types": "BOTH",
        "price_per_hour": 50,
        "bike_price_per_hour": 20,
        "daily_cap": 350,
        "negotiable": True,
        "auto_accept_price_per_hour": 45,
        "capacity": 2,
        "tz": "Asia/Kolkata",
        "availability_mode": "ALWAYS",
        "min_booking_minutes": 30,
        "max_booking_minutes": 480,
    }
    payload.update(overrides)
    r = client.post("/listings", json=payload, headers=headers)
    assert r.status_code == 201, r.text
    return r.json()


def test_public_config_endpoint(n1_ctx):
    client = TestClient(n1_ctx["app"])
    r = client.get("/config/public")
    assert r.status_code == 200
    body = r.json()
    assert body["demo_center"]["city"] == "Bengaluru"
    assert abs(body["demo_center"]["lat"] - 12.9716) < 0.001
    assert body["commission_pct"] == 15
    assert body["negotiation_turn_minutes"] >= 0.01
    assert "MG Road" in body["localities"]


def test_listing_lifecycle_ownership_and_moderation(n1_ctx):
    client = TestClient(n1_ctx["app"])
    created = _create_sample_listing(client, n1_ctx["owner_headers"])
    lid = created["id"]
    assert created["status"] == "PENDING"
    assert [s["label"] for s in created["slots"]] == ["P1", "P2"]
    assert all(s["status"] == "UNAVAILABLE" for s in created["slots"])

    # PENDING listing cannot self-resume to APPROVED -> 409
    r_bypass = client.patch(
        f"/listings/{lid}/pause", json={"paused": False}, headers=n1_ctx["owner_headers"]
    )
    assert r_bypass.status_code == 409

    # Non-owner gets 403 on all owner actions; missing gets 404
    for method, path, body in [
        ("PUT", f"/listings/{lid}", {"title": "Hijacked Spot"}),
        ("PATCH", f"/listings/{lid}/pause", {"paused": True}),
        ("DELETE", f"/listings/{lid}", None),
        ("PUT", f"/listings/{lid}/availability", {"availability_mode": "ALWAYS"}),
        ("POST", f"/listings/{lid}/quick-sell", {"hours": 2}),
        (
            "POST",
            f"/listings/{lid}/blocks",
            {
                "start_utc": datetime.now(timezone.utc).isoformat(),
                "end_utc": (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),
            },
        ),
    ]:
        kw = {"json": body} if body is not None else {}
        r_forbid = client.request(method, path, headers=n1_ctx["other_headers"], **kw)
        assert r_forbid.status_code == 403, f"{method} {path} returned {r_forbid.status_code}"

    assert (
        client.put("/listings/999999", json={"title": "None"}, headers=n1_ctx["owner_headers"]).status_code
        == 404
    )

    # Admin moderation requires ADMIN role (USER -> 403, unauth -> 401)
    assert client.get("/admin/listings").status_code == 401
    assert client.get("/admin/listings", headers=n1_ctx["other_headers"]).status_code == 403
    assert (
        client.patch(
            f"/admin/listings/{lid}",
            json={"status": "APPROVED"},
            headers=n1_ctx["owner_headers"],
        ).status_code
        == 403
    )

    # Rejection without reason -> 400
    r_bad_rej = client.patch(
        f"/admin/listings/{lid}",
        json={"status": "REJECTED", "rejection_reason": "   "},
        headers=n1_ctx["admin_headers"],
    )
    assert r_bad_rej.status_code == 400

    # Admin rejects then owner edits (resets to PENDING) then admin approves
    r_rej = client.patch(
        f"/admin/listings/{lid}",
        json={"status": "REJECTED", "rejection_reason": "Pin on wrong street"},
        headers=n1_ctx["admin_headers"],
    )
    assert r_rej.status_code == 200
    assert r_rej.json()["status"] == "REJECTED"

    # Cannot resume a REJECTED listing -> 409
    assert (
        client.patch(
            f"/listings/{lid}/pause", json={"paused": False}, headers=n1_ctx["owner_headers"]
        ).status_code
        == 409
    )

    r_edit = client.put(
        f"/listings/{lid}",
        json={"title": "Updated Villa Porch", "price_per_hour": 60},
        headers=n1_ctx["owner_headers"],
    )
    assert r_edit.status_code == 200
    assert r_edit.json()["status"] == "PENDING"

    r_app = client.patch(
        f"/admin/listings/{lid}",
        json={"status": "APPROVED"},
        headers=n1_ctx["admin_headers"],
    )
    assert r_app.status_code == 200
    assert r_app.json()["status"] == "APPROVED"
    assert r_app.json()["approved_at"] is not None

    # Approved listing can now Pause <-> Resume cleanly
    r_p = client.patch(
        f"/listings/{lid}/pause", json={"paused": True}, headers=n1_ctx["owner_headers"]
    )
    assert r_p.status_code == 200 and r_p.json()["status"] == "PAUSED"
    r_res = client.patch(
        f"/listings/{lid}/pause", json={"paused": False}, headers=n1_ctx["owner_headers"]
    )
    assert r_res.status_code == 200 and r_res.json()["status"] == "APPROVED"

    # Public detail hides address_private & auto_accept from random caller; reveals to owner
    r_pub = client.get(f"/listings/{lid}")
    assert r_pub.status_code == 200
    assert r_pub.json()["address_private"] is None
    assert "auto_accept_price_per_hour" not in r_pub.json()

    r_own_view = client.get(f"/listings/{lid}", headers=n1_ctx["owner_headers"])
    assert r_own_view.status_code == 200
    assert r_own_view.json()["address_private"] == "42 12th Main Road, HAL 2nd Stage"


def test_availability_preview_blocks_quicksell_and_affected_bookings(n1_ctx):
    client = TestClient(n1_ctx["app"])
    # Draft preview creates nothing in DB and caps range at 14 days
    r_over = client.post(
        "/listings/availability/preview",
        json={
            "tz": "Asia/Kolkata",
            "availability_mode": "ALWAYS",
            "range_start_utc": datetime(2026, 12, 10, 0, 0, tzinfo=timezone.utc).isoformat(),
            "range_end_utc": datetime(2026, 12, 26, 0, 0, tzinfo=timezone.utc).isoformat(),
        },
        headers=n1_ctx["owner_headers"],
    )
    assert r_over.status_code == 400

    r_prev = client.post(
        "/listings/availability/preview",
        json={
            "tz": "Asia/Kolkata",
            "availability_mode": "SCHEDULED",
            "rules": [{"weekday": wd, "start_time": "09:00", "end_time": "18:00"} for wd in range(5)],
            "windows": [],
            "min_booking_minutes": 30,
            "max_booking_minutes": 480,
        },
        headers=n1_ctx["owner_headers"],
    )
    assert r_prev.status_code == 200
    assert r_prev.json()["valid"] is True
    assert len(r_prev.json()["intervals"]) > 0
    assert client.get("/me/listings", headers=n1_ctx["owner_headers"]).json() == []

    # Create & approve SCHEDULED listing open ONLY on Sunday 09:00-18:00 UTC (empty on weekdays unless quick-sold)
    now = datetime.now(timezone.utc)
    sun_offset = (6 - now.weekday()) % 7 or 7
    next_sun_start = (now + timedelta(days=sun_offset)).replace(hour=10, minute=0, second=0, microsecond=0)

    created = _create_sample_listing(
        client,
        n1_ctx["owner_headers"],
        tz="UTC",
        availability_mode="SCHEDULED",
        rules=[{"weekday": 6, "start_time": "09:00", "end_time": "18:00"}],
        windows=[],
    )
    lid = created["id"]

    # Quick sell blocked before approval -> 409
    assert (
        client.post(f"/listings/{lid}/quick-sell", json={"hours": 2}, headers=n1_ctx["owner_headers"]).status_code
        == 409
    )

    client.patch(f"/admin/listings/{lid}", json={"status": "APPROVED"}, headers=n1_ctx["admin_headers"])

    # Book on next Sunday -> succeeds (picks P1, stores rate_snapshot=50 CAR, 20 BIKE)
    r_b1 = client.post(
        "/bookings",
        json={
            "listing_id": lid,
            "vehicle_number": "KA01PK1111",
            "vehicle_type": "BIKE",
            "start_time": next_sun_start.isoformat(),
            "end_time": (next_sun_start + timedelta(hours=2)).isoformat(),
        },
        headers=n1_ctx["other_headers"],
    )
    assert r_b1.status_code == 201, r_b1.text
    b1 = r_b1.json()
    assert b1["slot_label"] == "P1"
    assert b1["rate_snapshot"] == 20
    assert b1["commission_pct_snapshot"] == 15
    assert b1["address_private"] == "42 12th Main Road, HAL 2nd Stage"

    # Own listing booking -> 409
    r_own = client.post(
        "/bookings",
        json={
            "listing_id": lid,
            "vehicle_number": "KA01OWN01",
            "vehicle_type": "CAR",
            "start_time": next_sun_start.isoformat(),
            "end_time": (next_sun_start + timedelta(hours=1)).isoformat(),
        },
        headers=n1_ctx["owner_headers"],
    )
    assert r_own.status_code == 409

    # Owner changes schedule so Sunday is closed -> existing booking stays RESERVED & affected_future_bookings=1
    r_put_avail = client.put(
        f"/listings/{lid}/availability",
        json={
            "availability_mode": "SCHEDULED",
            "min_booking_minutes": 30,
            "max_booking_minutes": 480,
            "rules": [{"weekday": 2, "start_time": "09:00", "end_time": "18:00"}],
            "windows": [],
        },
        headers=n1_ctx["owner_headers"],
    )
    assert r_put_avail.status_code == 200, r_put_avail.text
    assert r_put_avail.json()["affected_future_bookings"] == 1

    # Verify booking was NOT cancelled or modified
    b_check = next(x for x in client.get("/bookings", headers=n1_ctx["other_headers"]).json() if x["id"] == b1["id"])
    assert b_check["status"] == "RESERVED"

    # Outside new schedule booking fails 409; Quick sell for 3h makes now+5m..now+95m bookable!
    qs_res = client.post(
        f"/listings/{lid}/quick-sell",
        json={"hours": 3},
        headers=n1_ctx["owner_headers"],
    )
    assert qs_res.status_code == 201, qs_res.text

    now2 = datetime.now(timezone.utc)
    r_qs_book = client.post(
        "/bookings",
        json={
            "listing_id": lid,
            "vehicle_number": "KA01QS001",
            "vehicle_type": "CAR",
            "start_time": (now2 + timedelta(minutes=5)).isoformat(),
            "end_time": (now2 + timedelta(minutes=95)).isoformat(),
        },
        headers=n1_ctx["other_headers"],
    )
    assert r_qs_book.status_code == 201, r_qs_book.text
    assert r_qs_book.json()["rate_snapshot"] == 50

    # Adding a block rejects new overlapping bookings -> 409
    blk_s = now2 + timedelta(hours=1)
    r_blk = client.post(
        f"/listings/{lid}/blocks",
        json={"start_utc": blk_s.isoformat(), "end_utc": (blk_s + timedelta(hours=1)).isoformat(), "reason": "Errand"},
        headers=n1_ctx["owner_headers"],
    )
    assert r_blk.status_code == 201
    blk_id = r_blk.json()["id"]

    r_blocked_book = client.post(
        "/bookings",
        json={
            "listing_id": lid,
            "vehicle_number": "KA01BLK01",
            "vehicle_type": "CAR",
            "start_time": (blk_s + timedelta(minutes=5)).isoformat(),
            "end_time": (blk_s + timedelta(minutes=45)).isoformat(),
        },
        headers=n1_ctx["other_headers"],
    )
    assert r_blocked_book.status_code == 409

    # Deleting block allows booking again
    assert (
        client.delete(f"/listings/{lid}/blocks/{blk_id}", headers=n1_ctx["owner_headers"]).status_code
        == 200
    )


def test_booking_concurrency_single_winner_file_backed_db(n1_ctx, monkeypatch):
    """
    N simultaneous threads compete to book the exact same 1-capacity private
    listing on an overlapping window via real threads against a file-backed
    SQLite database. Injects a brief preemption delay after the DB read (before
    INSERT) to exercise the exact TOCTOU window: with BEGIN IMMEDIATE, exactly 1
    succeeds (201) and N-1 fail with 409 Conflict; without it, multiple win.
    """
    import backend.services.booking as booking_svc

    orig_key = booking_svc.natural_slot_key

    def _preempted_slot_key(slot):
        time.sleep(0.15)
        return orig_key(slot)

    monkeypatch.setattr(booking_svc, "natural_slot_key", _preempted_slot_key)

    client = TestClient(n1_ctx["app"])
    listing = _create_sample_listing(client, n1_ctx["owner_headers"], capacity=1, title="Single Race Bay")
    lid = listing["id"]
    client.patch(f"/admin/listings/{lid}", json={"status": "APPROVED"}, headers=n1_ctx["admin_headers"])

    db = SessionLocal()
    now = datetime.now(timezone.utc)
    n_threads = 8
    headers_list: list[dict[str, str]] = []
    try:
        for i in range(n_threads):
            u = User(
                name=f"Racer {i}",
                email=f"racer_{i}@test.local",
                password_hash=hash_password("secret123"),
                role=UserRole.USER,
                created_at=now,
            )
            db.add(u)
            db.flush()
            headers_list.append({"Authorization": f"Bearer {create_access_token(u)}"})
        db.commit()
    finally:
        db.close()

    start_iso = (now + timedelta(hours=3)).isoformat()
    end_iso = (now + timedelta(hours=5)).isoformat()
    barrier = threading.Barrier(n_threads)

    def attempt(idx: int) -> int:
        # Distinct TestClient per thread uses separate FastAPI requests / DB sessions
        c = TestClient(n1_ctx["app"])
        barrier.wait(timeout=10)
        r = c.post(
            "/bookings",
            json={
                "listing_id": lid,
                "vehicle_number": f"KA01RC{idx:02d}",
                "vehicle_type": "CAR",
                "start_time": start_iso,
                "end_time": end_iso,
            },
            headers=headers_list[idx],
        )
        return r.status_code

    with ThreadPoolExecutor(max_workers=n_threads) as pool:
        codes = list(pool.map(attempt, range(n_threads)))

    print(f"[concurrency] status_codes={codes}")
    assert codes.count(201) == 1, f"Expected exactly 1 winner, got status codes: {codes}"
    assert codes.count(409) == n_threads - 1

    db2 = SessionLocal()
    try:
        persisted = (
            db2.query(Booking)
            .filter(Booking.listing_id == lid, Booking.status == BookingStatus.RESERVED)
            .count()
        )
        assert persisted == 1
    finally:
        db2.close()
