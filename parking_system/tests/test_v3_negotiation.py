"""
tests/test_v3_negotiation.py — Comprehensive P2 negotiation backend test suite.

Covers:
1. Parametrized state-machine matrix (status x turn x actor x action)
2. Every validation error & distinct user-facing message
3. Lazy & periodic expiry, auto-accept zero-leak scan, UNAVAILABLE transitions
4. Multi-threaded file-backed SQLite concurrency tests + without-lock mutation checks
5. IDOR, privacy masking ("First L."), and ADMIN read-only access
6. Full money lifecycle (negotiated rate, scaled BIKE/CAR daily cap, QR gate, payment, earnings)
7. Summary/seen counters, 1 req/s per-negotiation 429 throttle, SIMPLE scope (1/0), and seed check
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import logging
from pathlib import Path
import threading
import time

import pytest
from fastapi.testclient import TestClient

from backend.auth import create_access_token, hash_password
from backend.config import settings
import backend.database as database_mod
from backend.database import Base, SessionLocal, engine, reset_database_schema
from backend.models import (
    AvailabilityBlock,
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
    Payment,
    Slot,
    User,
    UserRole,
    VehicleType,
    VehicleTypesAllowed,
)
from backend.services.analytics import ensure_slots_seeded
import backend.services.negotiation as neg_svc
from backend.services.negotiation import expire_stale_negotiations, reset_negotiation_rate_limits
import backend.services.qr_service as qr_service
from seed import seed_database
from tests.invariants import check_invariants


@pytest.fixture()
def neg_ctx(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from backend.main import app

    qr_tmp = tmp_path / "qr_codes"
    qr_tmp.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(qr_service, "QR_DIR", qr_tmp)
    monkeypatch.setattr(settings, "negotiation_turn_minutes", 30.0)
    monkeypatch.setattr(settings, "negotiation_cooldown_minutes", 60)
    monkeypatch.setattr(settings, "negotiation_max_renter_offers", 3)
    monkeypatch.setattr(settings, "negotiation_max_owner_counters", 3)
    monkeypatch.setattr(settings, "commission_pct", 15)
    reset_negotiation_rate_limits()

    reset_database_schema(engine)

    db = SessionLocal()
    now = datetime.now(timezone.utc)
    try:
        ensure_slots_seeded(db)
        admin = User(
            name="Admin Chief",
            email="admin_neg@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.ADMIN,
            created_at=now,
        )
        owner = User(
            name="Priya Kulkarni",
            email="owner_neg@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        driver = User(
            name="Rohan Deshmukh",
            email="driver_neg@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        driver2 = User(
            name="Kavya Iyer",
            email="driver2_neg@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        outsider = User(
            name="Vikram Spy",
            email="outsider_neg@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        db.add_all([admin, owner, driver, driver2, outsider])
        db.commit()
        for obj in (admin, owner, driver, driver2, outsider):
            db.refresh(obj)

        yield {
            "app": app,
            "db": db,
            "now": now,
            "admin": admin,
            "owner": owner,
            "driver": driver,
            "driver2": driver2,
            "outsider": outsider,
            "admin_h": {"Authorization": f"Bearer {create_access_token(admin)}"},
            "owner_h": {"Authorization": f"Bearer {create_access_token(owner)}"},
            "driver_h": {"Authorization": f"Bearer {create_access_token(driver)}"},
            "driver2_h": {"Authorization": f"Bearer {create_access_token(driver2)}"},
            "outsider_h": {"Authorization": f"Bearer {create_access_token(outsider)}"},
            "qr_tmp": qr_tmp,
        }
    finally:
        reset_negotiation_rate_limits()
        db.close()
        reset_database_schema(engine)


@pytest.fixture(scope="module", autouse=True)
def cleanup_test_db():
    yield
    engine.dispose()
    root = Path(__file__).parent.parent
    for suffix in ("", "-wal", "-shm"):
        p = root / f"test_parking.db{suffix}"
        if p.exists():
            p.unlink()


def _make_approved_listing(
    ctx: dict,
    *,
    title: str = "Indiranagar Covered Porch",
    price_per_hour: int = 80,
    bike_price_per_hour: int | None = 35,
    daily_cap: int | None = 300,
    negotiable: bool = True,
    auto_accept: int | None = None,
    capacity: int = 2,
    vehicle_types: str = "BOTH",
    status_val: ListingStatus = ListingStatus.APPROVED,
    availability_mode: str = "ALWAYS",
    rules: list[dict] | None = None,
) -> int:
    client = TestClient(ctx["app"])
    resp = client.post(
        "/listings",
        json={
            "title": title,
            "description": "Gated bay near 100ft Rd",
            "locality": "Indiranagar",
            "city": "Bengaluru",
            "address_private": "77 Hidden Villa Lane, Stage 2",
            "lat": 12.978,
            "lng": 77.641,
            "vehicle_types": vehicle_types,
            "price_per_hour": price_per_hour,
            "bike_price_per_hour": bike_price_per_hour,
            "daily_cap": daily_cap,
            "negotiable": negotiable,
            "auto_accept_price_per_hour": auto_accept,
            "capacity": capacity,
            "availability_mode": availability_mode,
            "rules": rules or [],
        },
        headers=ctx["owner_h"],
    )
    assert resp.status_code == 201, resp.text
    lid = resp.json()["id"]
    if status_val == ListingStatus.APPROVED:
        mod = client.patch(
            f"/admin/listings/{lid}",
            json={"status": "APPROVED"},
            headers=ctx["admin_h"],
        )
        assert mod.status_code == 200, mod.text
    return lid


def _win(now: datetime, hours_ahead: int = 4, duration_h: int = 2) -> tuple[str, str]:
    s = (now + timedelta(hours=hours_ahead)).replace(minute=0, second=0, microsecond=0)
    e = s + timedelta(hours=duration_h)
    return s.isoformat(), e.isoformat()


# ---------------------------------------------------------------------------
# 1. Parametrized state-machine matrix (status x turn x actor x action)
# ---------------------------------------------------------------------------

@pytest.mark.parametrize(
    "setup_state,actor_key,action,price,expected_status,expected_neg_status",
    [
        # OPEN, turn = OWNER
        ("OPEN_OWNER", "owner_h", "COUNTER", 65, 200, "OPEN"),
        ("OPEN_OWNER", "owner_h", "ACCEPT", None, 200, "ACCEPTED"),
        ("OPEN_OWNER", "owner_h", "REJECT", None, 200, "REJECTED"),
        ("OPEN_OWNER", "owner_h", "WITHDRAW", None, 403, "OPEN"),
        ("OPEN_OWNER", "driver_h", "COUNTER", 60, 409, "OPEN"),
        ("OPEN_OWNER", "driver_h", "ACCEPT", None, 409, "OPEN"),
        ("OPEN_OWNER", "driver_h", "REJECT", None, 409, "OPEN"),
        ("OPEN_OWNER", "driver_h", "WITHDRAW", None, 200, "WITHDRAWN"),
        ("OPEN_OWNER", "admin_h", "ACCEPT", None, 403, "OPEN"),
        ("OPEN_OWNER", "outsider_h", "ACCEPT", None, 404, "OPEN"),
        # OPEN, turn = RENTER (after owner counter @ 70)
        ("OPEN_RENTER", "driver_h", "COUNTER", 60, 200, "OPEN"),
        ("OPEN_RENTER", "driver_h", "ACCEPT", None, 200, "ACCEPTED"),
        ("OPEN_RENTER", "driver_h", "REJECT", None, 200, "REJECTED"),
        ("OPEN_RENTER", "driver_h", "WITHDRAW", None, 200, "WITHDRAWN"),
        ("OPEN_RENTER", "owner_h", "COUNTER", 65, 409, "OPEN"),
        ("OPEN_RENTER", "owner_h", "ACCEPT", None, 409, "OPEN"),
        ("OPEN_RENTER", "owner_h", "REJECT", None, 409, "OPEN"),
        ("OPEN_RENTER", "owner_h", "WITHDRAW", None, 403, "OPEN"),
        # Terminal states reject all further transitions cleanly
        ("ACCEPTED", "owner_h", "REJECT", None, 409, "ACCEPTED"),
        ("ACCEPTED", "driver_h", "WITHDRAW", None, 409, "ACCEPTED"),
        ("REJECTED", "driver_h", "ACCEPT", None, 409, "REJECTED"),
        ("WITHDRAWN", "owner_h", "ACCEPT", None, 409, "WITHDRAWN"),
        ("EXPIRED", "owner_h", "ACCEPT", None, 409, "EXPIRED"),
    ],
)
def test_negotiation_state_machine_matrix(
    neg_ctx: dict,
    setup_state: str,
    actor_key: str,
    action: str,
    price: int | None,
    expected_status: int,
    expected_neg_status: str,
):
    client = TestClient(neg_ctx["app"])
    lid = _make_approved_listing(neg_ctx, price_per_hour=80, auto_accept=None)
    s_iso, e_iso = _win(neg_ctx["now"], hours_ahead=5)

    start_resp = client.post(
        "/negotiations",
        json={
            "listing_id": lid,
            "start": s_iso,
            "end": e_iso,
            "vehicle_type": "CAR",
            "vehicle_number": "KA01MX1234",
            "offer_price_per_hour": 50,
            "note": "Initial test offer",
        },
        headers=neg_ctx["driver_h"],
    )
    assert start_resp.status_code == 201, start_resp.text
    neg_id = start_resp.json()["id"]

    if setup_state == "OPEN_RENTER":
        r2 = client.post(
            f"/negotiations/{neg_id}/action",
            json={"action": "COUNTER", "price_per_hour": 70},
            headers=neg_ctx["owner_h"],
        )
        assert r2.status_code == 200
    elif setup_state == "ACCEPTED":
        r2 = client.post(
            f"/negotiations/{neg_id}/action",
            json={"action": "ACCEPT"},
            headers=neg_ctx["owner_h"],
        )
        assert r2.status_code == 200
    elif setup_state == "REJECTED":
        r2 = client.post(
            f"/negotiations/{neg_id}/action",
            json={"action": "REJECT"},
            headers=neg_ctx["owner_h"],
        )
        assert r2.status_code == 200
    elif setup_state == "WITHDRAWN":
        r2 = client.post(
            f"/negotiations/{neg_id}/action",
            json={"action": "WITHDRAW"},
            headers=neg_ctx["driver_h"],
        )
        assert r2.status_code == 200
    elif setup_state == "EXPIRED":
        db_row = neg_ctx["db"].query(Negotiation).filter(Negotiation.id == neg_id).first()
        db_row.expires_at = datetime.now(timezone.utc) - timedelta(seconds=5)
        neg_ctx["db"].commit()

    # Clear throttle map only so state transitions (not the 1s rate limit) are tested here
    reset_negotiation_rate_limits()
    body = {"action": action}
    if price is not None:
        body["price_per_hour"] = price
    act_resp = client.post(
        f"/negotiations/{neg_id}/action",
        json=body,
        headers=neg_ctx[actor_key],
    )
    assert act_resp.status_code == expected_status, (setup_state, actor_key, action, act_resp.text)

    # Confirm persisted status as admin/participant
    get_resp = client.get(f"/negotiations/{neg_id}", headers=neg_ctx["driver_h"])
    assert get_resp.status_code == 200
    assert get_resp.json()["status"] == expected_neg_status

    db_chk = SessionLocal()
    try:
        check_invariants(db_chk)
    finally:
        db_chk.close()


# ---------------------------------------------------------------------------
# 2. All validations & distinct messages
# ---------------------------------------------------------------------------

def test_all_validation_rules_have_distinct_messages(neg_ctx: dict):
    client = TestClient(neg_ctx["app"])
    lid = _make_approved_listing(neg_ctx, title="Valid Spot", price_per_hour=80, vehicle_types="CAR")
    non_neg_lid = _make_approved_listing(
        neg_ctx, title="Fixed Price Spot", price_per_hour=60, negotiable=False
    )
    pending_lid = _make_approved_listing(
        neg_ctx, title="Unapproved Spot", price_per_hour=60, status_val=ListingStatus.PENDING
    )
    now = neg_ctx["now"]
    s_iso, e_iso = _win(now, hours_ahead=6)
    records: list[tuple[str, int, str]] = []

    def _rec(case: str, resp) -> None:
        detail = resp.json().get("detail")
        if isinstance(detail, list):
            msg = "; ".join(d.get("msg", "") for d in detail)
        else:
            msg = str(detail)
        records.append((case, resp.status_code, msg))

    # Bad window: past start, end <= start, < 30m, > 24h
    r = client.post("/negotiations", json={
        "listing_id": lid, "start": (now - timedelta(hours=2)).isoformat(), "end": e_iso,
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 60,
    }, headers=neg_ctx["driver_h"])
    assert r.status_code == 400
    _rec("bad_window_past", r)

    r = client.post("/negotiations", json={
        "listing_id": lid, "start": s_iso, "end": s_iso,
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 60,
    }, headers=neg_ctx["driver_h"])
    assert r.status_code == 400
    _rec("bad_window_end_le_start", r)

    s0 = datetime.fromisoformat(s_iso)
    r = client.post("/negotiations", json={
        "listing_id": lid, "start": s_iso, "end": (s0 + timedelta(minutes=15)).isoformat(),
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 60,
    }, headers=neg_ctx["driver_h"])
    assert r.status_code == 400
    _rec("bad_window_duration", r)

    # Own listing
    r = client.post("/negotiations", json={
        "listing_id": lid, "start": s_iso, "end": e_iso,
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 60,
    }, headers=neg_ctx["owner_h"])
    assert r.status_code == 409
    _rec("own_listing", r)

    # Non-negotiable
    r = client.post("/negotiations", json={
        "listing_id": non_neg_lid, "start": s_iso, "end": e_iso,
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 45,
    }, headers=neg_ctx["driver_h"])
    assert r.status_code == 409
    _rec("non_negotiable", r)

    # Pending / not approved
    r = client.post("/negotiations", json={
        "listing_id": pending_lid, "start": s_iso, "end": e_iso,
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 45,
    }, headers=neg_ctx["driver_h"])
    assert r.status_code == 409
    _rec("not_approved", r)

    # Wrong vehicle type
    r = client.post("/negotiations", json={
        "listing_id": lid, "start": s_iso, "end": e_iso,
        "vehicle_type": "BIKE", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 60,
    }, headers=neg_ctx["driver_h"])
    assert r.status_code == 409
    _rec("wrong_vehicle_type", r)

    # Range errors (< 50%, > 100%, non-integer rupee)
    r = client.post("/negotiations", json={
        "listing_id": lid, "start": s_iso, "end": e_iso,
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 30,
    }, headers=neg_ctx["driver_h"])
    assert r.status_code == 422
    _rec("range_below_50pct", r)

    r = client.post("/negotiations", json={
        "listing_id": lid, "start": s_iso, "end": e_iso,
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 90,
    }, headers=neg_ctx["driver_h"])
    assert r.status_code == 422
    _rec("range_above_100pct", r)

    r = client.post("/negotiations", json={
        "listing_id": lid, "start": s_iso, "end": e_iso,
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 55.5,
    }, headers=neg_ctx["driver_h"])
    assert r.status_code == 422
    _rec("non_whole_rupee", r)

    # Multi-round monotonicity & round limit + note XSS/control chars
    r_ok = client.post("/negotiations", json={
        "listing_id": lid, "start": s_iso, "end": e_iso,
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 45,
        "note": "Hello\x00World\x07 <script>alert(1)</script>",
    }, headers=neg_ctx["driver_h"])
    assert r_ok.status_code == 201
    neg_id = r_ok.json()["id"]
    assert r_ok.json()["events"][0]["note"] == "HelloWorld <script>alert(1)</script>"

    # Note > 200 chars
    r_long = client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "COUNTER", "price_per_hour": 75, "note": "x" * 201},
        headers=neg_ctx["owner_h"],
    )
    assert r_long.status_code == 422
    _rec("note_over_200", r_long)

    # Owner counter out of range (< renter offer)
    r = client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "COUNTER", "price_per_hour": 40},
        headers=neg_ctx["owner_h"],
    )
    assert r.status_code == 422
    _rec("owner_counter_below_renter_offer", r)

    # Valid round 1 owner counter: 75
    assert client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "COUNTER", "price_per_hour": 75},
        headers=neg_ctx["owner_h"],
    ).status_code == 200
    reset_negotiation_rate_limits()

    # Renter monotonicity fail: <= 45
    r = client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "COUNTER", "price_per_hour": 45},
        headers=neg_ctx["driver_h"],
    )
    assert r.status_code == 422
    _rec("renter_monotonicity", r)

    # Round 2 renter: 55; Round 2 owner: must decrease (< 75) -> test 75 fail first
    assert client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "COUNTER", "price_per_hour": 55},
        headers=neg_ctx["driver_h"],
    ).status_code == 200
    reset_negotiation_rate_limits()

    r = client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "COUNTER", "price_per_hour": 75},
        headers=neg_ctx["owner_h"],
    )
    assert r.status_code == 422
    _rec("owner_monotonicity", r)

    assert client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "COUNTER", "price_per_hour": 70},
        headers=neg_ctx["owner_h"],
    ).status_code == 200
    reset_negotiation_rate_limits()

    # Round 3 renter: 60 (used=3); Round 3 owner: 65 (used=3)
    assert client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "COUNTER", "price_per_hour": 60},
        headers=neg_ctx["driver_h"],
    ).status_code == 200
    reset_negotiation_rate_limits()
    assert client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "COUNTER", "price_per_hour": 65},
        headers=neg_ctx["owner_h"],
    ).status_code == 200
    reset_negotiation_rate_limits()

    # Renter round limit (used 3/3)
    r = client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "COUNTER", "price_per_hour": 62},
        headers=neg_ctx["driver_h"],
    )
    assert r.status_code == 409
    _rec("renter_round_limit", r)

    # Start 2 more open negotiations for same driver -> total 3 OPEN; 4th rejected
    for hrs in (9, 12):
        s_i, e_i = _win(now, hours_ahead=hrs)
        ok_extra = client.post("/negotiations", json={
            "listing_id": lid, "start": s_i, "end": e_i,
            "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 50,
        }, headers=neg_ctx["driver_h"])
        assert ok_extra.status_code == 201
    s_4, e_4 = _win(now, hours_ahead=15)
    r = client.post("/negotiations", json={
        "listing_id": lid, "start": s_4, "end": e_4,
        "vehicle_type": "CAR", "vehicle_number": "KA01AB1111", "offer_price_per_hour": 50,
    }, headers=neg_ctx["driver_h"])
    assert r.status_code == 409
    _rec("max_3_open_per_renter", r)

    # Withdraw one so driver drops to 2 OPEN, reject another, test cooldown on overlapping window
    assert client.post(
        f"/negotiations/{neg_id}/action",
        json={"action": "WITHDRAW"},
        headers=neg_ctx["driver_h"],
    ).status_code == 200

    # Create a separate OPEN on driver2 & reject by owner -> cooldown triggers for driver2 overlapping
    s_c, e_c = _win(now, hours_ahead=18)
    r_c = client.post("/negotiations", json={
        "listing_id": lid, "start": s_c, "end": e_c,
        "vehicle_type": "CAR", "vehicle_number": "KA01CD2222", "offer_price_per_hour": 50,
    }, headers=neg_ctx["driver2_h"])
    assert r_c.status_code == 201
    c_id = r_c.json()["id"]
    assert client.post(
        f"/negotiations/{c_id}/action",
        json={"action": "REJECT"},
        headers=neg_ctx["owner_h"],
    ).status_code == 200

    r = client.post("/negotiations", json={
        "listing_id": lid,
        "start": (datetime.fromisoformat(s_c) + timedelta(minutes=30)).isoformat(),
        "end": (datetime.fromisoformat(e_c) + timedelta(minutes=30)).isoformat(),
        "vehicle_type": "CAR", "vehicle_number": "KA01CD2222", "offer_price_per_hour": 55,
    }, headers=neg_ctx["driver2_h"])
    assert r.status_code == 409
    _rec("rejection_cooldown", r)

    print("\n--- P2 VALIDATION MESSAGES ---")
    messages_seen: list[str] = []
    for name, code, msg in records:
        print(f"  [{code}] {name}: {msg}")
        messages_seen.append(msg)
    assert len(set(messages_seen)) == len(messages_seen), "All validation messages must be distinct"


# ---------------------------------------------------------------------------
# 3. Expiry (lazy + periodic), Auto-accept leak scan, UNAVAILABLE scenarios
# ---------------------------------------------------------------------------

def test_expiry_lazy_and_periodic(neg_ctx: dict, monkeypatch: pytest.MonkeyPatch):
    client = TestClient(neg_ctx["app"])
    lid = _make_approved_listing(neg_ctx, price_per_hour=60)
    s_iso, e_iso = _win(neg_ctx["now"], hours_ahead=4)

    # Test tiny float NEGOTIATION_TURN_MINUTES (< 1s wait) triggers lazy expiry
    monkeypatch.setattr(settings, "negotiation_turn_minutes", 0.004)  # 0.24s
    r1 = client.post("/negotiations", json={
        "listing_id": lid, "start": s_iso, "end": e_iso,
        "vehicle_type": "CAR", "vehicle_number": "KA01EX1111", "offer_price_per_hour": 38,
    }, headers=neg_ctx["driver_h"])
    assert r1.status_code == 201
    n1_id = r1.json()["id"]
    time.sleep(0.35)

    g1 = client.get(f"/negotiations/{n1_id}", headers=neg_ctx["driver_h"])
    assert g1.status_code == 200
    body1 = g1.json()
    assert body1["status"] == "EXPIRED"
    assert any(ev["kind"] == "SYSTEM" and ev["actor_role"] == "SYSTEM" for ev in body1["events"])
    assert body1["fallback_defaults"]["exclude_listing_ids"] == [lid]
    assert body1["fallback_defaults"]["max_price_per_hour"] == 38

    # Test periodic expiry task helper on a second expired negotiation (by shifting expires_at)
    monkeypatch.setattr(settings, "negotiation_turn_minutes", 30.0)
    s2, e2 = _win(neg_ctx["now"], hours_ahead=8)
    r2 = client.post("/negotiations", json={
        "listing_id": lid, "start": s2, "end": e2,
        "vehicle_type": "CAR", "vehicle_number": "KA01EX2222", "offer_price_per_hour": 42,
    }, headers=neg_ctx["driver_h"])
    assert r2.status_code == 201
    n2_id = r2.json()["id"]

    row = neg_ctx["db"].query(Negotiation).filter(Negotiation.id == n2_id).first()
    row.expires_at = datetime.now(timezone.utc) - timedelta(seconds=10)
    neg_ctx["db"].commit()

    count = expire_stale_negotiations(neg_ctx["db"])
    assert count == 1
    g2 = client.get(f"/negotiations/{n2_id}", headers=neg_ctx["owner_h"])
    assert g2.json()["status"] == "EXPIRED"


def test_auto_accept_both_rounds_and_threshold_zero_leak(neg_ctx: dict, caplog: pytest.LogCaptureFixture):
    import re
    client = TestClient(neg_ctx["app"])
    secret_threshold = 6731  # 4-digit sentinel never passed in any offer (we send 6800)
    lid = _make_approved_listing(
        neg_ctx,
        price_per_hour=8000,
        bike_price_per_hour=4000,
        daily_cap=40000,
        auto_accept=secret_threshold,
    )
    s1, e1 = _win(neg_ctx["now"], hours_ahead=4)
    s2, e2 = _win(neg_ctx["now"], hours_ahead=9)

    caplog.set_level(logging.DEBUG)

    # Round 1 immediate auto-accept (offer 6800 >= secret 6731)
    r1 = client.post("/negotiations", json={
        "listing_id": lid, "start": s1, "end": e1,
        "vehicle_type": "CAR", "vehicle_number": "KA01AA0001", "offer_price_per_hour": 6800,
    }, headers=neg_ctx["driver_h"])
    assert r1.status_code == 201
    b1 = r1.json()
    assert b1["status"] == "ACCEPTED"
    assert b1["booking"]["rate_snapshot"] == 6800
    assert b1["listing_address_private"] is not None
    assert any(ev["kind"] == "SYSTEM" and "auto-accepted" in (ev["note"] or "").lower() for ev in b1["events"])

    # Round 2 auto-accept (initial 5000 < 6731 -> owner counter 7500 -> renter counter 6800 >= 6731)
    r2 = client.post("/negotiations", json={
        "listing_id": lid, "start": s2, "end": e2,
        "vehicle_type": "CAR", "vehicle_number": "KA01AA0002", "offer_price_per_hour": 5000,
    }, headers=neg_ctx["driver_h"])
    assert r2.status_code == 201
    n2_id = r2.json()["id"]
    assert r2.json()["status"] == "OPEN"

    assert client.post(
        f"/negotiations/{n2_id}/action",
        json={"action": "COUNTER", "price_per_hour": 7500},
        headers=neg_ctx["owner_h"],
    ).status_code == 200
    reset_negotiation_rate_limits()

    r2_aa = client.post(
        f"/negotiations/{n2_id}/action",
        json={"action": "COUNTER", "price_per_hour": 6800},
        headers=neg_ctx["driver_h"],
    )
    assert r2_aa.status_code == 200
    b2 = r2_aa.json()
    assert b2["status"] == "ACCEPTED"
    assert b2["booking"]["rate_snapshot"] == 6800

    # Zero-leak scan across public responses, event notes, error messages, and logs
    public_listing = client.get(f"/listings/{lid}", headers=neg_ctx["driver_h"]).text
    neg_list = client.get("/negotiations", headers=neg_ctx["driver_h"]).text
    summary_txt = client.get("/negotiations/summary", headers=neg_ctx["driver_h"]).text
    events_txt = str([ev for ev in b1["events"] + b2["events"]])
    app_logs_txt = "\n".join(
        r.getMessage() for r in caplog.records
        if r.name.startswith("backend") or r.name.startswith("seed")
    )

    def _strip_dynamic_tokens(raw: str) -> str:
        # Remove fractional timestamps & opaque JWT strings before scanning numeric threshold
        raw = re.sub(r"\.\d+Z", "Z", raw)
        return re.sub(r"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "<JWT>", raw)

    for haystack_name, haystack in (
        ("r1_json", _strip_dynamic_tokens(r1.text)),
        ("r2_aa_json", _strip_dynamic_tokens(r2_aa.text)),
        ("public_listing", _strip_dynamic_tokens(public_listing)),
        ("neg_list", _strip_dynamic_tokens(neg_list)),
        ("summary", _strip_dynamic_tokens(summary_txt)),
        ("events", _strip_dynamic_tokens(events_txt)),
        ("logs", app_logs_txt),
    ):
        assert str(secret_threshold) not in haystack, f"Auto-accept secret leaked in {haystack_name}"
        assert "auto_accept" not in haystack, f"Field name leaked in {haystack_name}"


def test_unavailable_conversions_on_accept(neg_ctx: dict):
    client = TestClient(neg_ctx["app"])

    def _start_open(lid: int, h_ahead: int, h_headers: dict) -> int:
        s_i, e_i = _win(neg_ctx["now"], hours_ahead=h_ahead)
        r = client.post("/negotiations", json={
            "listing_id": lid, "start": s_i, "end": e_i,
            "vehicle_type": "CAR", "vehicle_number": "KA01UN9999", "offer_price_per_hour": 50,
        }, headers=h_headers)
        assert r.status_code == 201, r.text
        return r.json()["id"]

    # Case A: Owner adds AvailabilityBlock covering the negotiated span
    lid_a = _make_approved_listing(neg_ctx, title="Block Spot", capacity=1)
    nid_a = _start_open(lid_a, 4, neg_ctx["driver_h"])
    detail_a = client.get(f"/negotiations/{nid_a}", headers=neg_ctx["driver_h"]).json()
    blk = client.post(
        f"/listings/{lid_a}/blocks",
        json={"start_utc": detail_a["start_utc"], "end_utc": detail_a["end_utc"], "reason": "Repainting"},
        headers=neg_ctx["owner_h"],
    )
    assert blk.status_code == 201
    acc_a = client.post(f"/negotiations/{nid_a}/action", json={"action": "ACCEPT"}, headers=neg_ctx["owner_h"])
    assert acc_a.status_code == 409
    chk_a = client.get(f"/negotiations/{nid_a}", headers=neg_ctx["driver_h"]).json()
    assert chk_a["status"] == "UNAVAILABLE"
    assert chk_a["fallback_defaults"]["max_price_per_hour"] == 50

    # Case B: Last slot booked by someone else before ACCEPT
    lid_b = _make_approved_listing(neg_ctx, title="Taken Spot", capacity=1)
    nid_b = _start_open(lid_b, 8, neg_ctx["driver_h"])
    detail_b = client.get(f"/negotiations/{nid_b}", headers=neg_ctx["driver_h"]).json()
    bk_take = client.post(
        "/bookings",
        json={
            "listing_id": lid_b,
            "vehicle_number": "KA02TK0001",
            "vehicle_type": "CAR",
            "start_time": detail_b["start_utc"],
            "end_time": detail_b["end_utc"],
        },
        headers=neg_ctx["driver2_h"],
    )
    assert bk_take.status_code == 201
    acc_b = client.post(f"/negotiations/{nid_b}/action", json={"action": "ACCEPT"}, headers=neg_ctx["owner_h"])
    assert acc_b.status_code == 409
    assert client.get(f"/negotiations/{nid_b}", headers=neg_ctx["driver_h"]).json()["status"] == "UNAVAILABLE"

    # Case C: Availability schedule removed
    lid_c = _make_approved_listing(neg_ctx, title="Schedule Spot", capacity=1)
    nid_c = _start_open(lid_c, 12, neg_ctx["driver_h"])
    avail_put = client.put(
        f"/listings/{lid_c}/availability",
        json={
            "availability_mode": "SCHEDULED",
            "min_booking_minutes": 30,
            "max_booking_minutes": 1440,
            "rules": [],
            "windows": [],
        },
        headers=neg_ctx["owner_h"],
    )
    assert avail_put.status_code == 200
    acc_c = client.post(f"/negotiations/{nid_c}/action", json={"action": "ACCEPT"}, headers=neg_ctx["owner_h"])
    assert acc_c.status_code == 409
    assert client.get(f"/negotiations/{nid_c}", headers=neg_ctx["driver_h"]).json()["status"] == "UNAVAILABLE"

    # Case D: Listing paused / no longer APPROVED
    lid_d = _make_approved_listing(neg_ctx, title="Paused Spot", capacity=1)
    nid_d = _start_open(lid_d, 16, neg_ctx["driver_h"])
    assert client.patch(
        f"/listings/{lid_d}/pause", json={"paused": True}, headers=neg_ctx["owner_h"]
    ).status_code == 200
    acc_d = client.post(f"/negotiations/{nid_d}/action", json={"action": "ACCEPT"}, headers=neg_ctx["owner_h"])
    assert acc_d.status_code == 409
    assert client.get(f"/negotiations/{nid_d}", headers=neg_ctx["driver_h"]).json()["status"] == "UNAVAILABLE"

    # Case E: Renter already has 3 RESERVED bookings at time of ACCEPT
    lid_e = _make_approved_listing(neg_ctx, title="Renter Limit Spot", capacity=1)
    lid_other = _make_approved_listing(neg_ctx, title="Other Parking", capacity=4)
    nid_e = _start_open(lid_e, 20, neg_ctx["driver_h"])
    for idx in range(3):
        sb, eb = _win(neg_ctx["now"], hours_ahead=3 + idx * 3, duration_h=1)
        rb = client.post("/bookings", json={
            "listing_id": lid_other, "vehicle_number": f"KA01LM000{idx}",
            "vehicle_type": "CAR", "start_time": sb, "end_time": eb,
        }, headers=neg_ctx["driver_h"])
        assert rb.status_code == 201
    acc_e = client.post(f"/negotiations/{nid_e}/action", json={"action": "ACCEPT"}, headers=neg_ctx["owner_h"])
    assert acc_e.status_code == 409
    assert "3 RESERVED" in acc_e.json()["detail"]
    assert client.get(f"/negotiations/{nid_e}", headers=neg_ctx["driver_h"]).json()["status"] == "UNAVAILABLE"

    db_chk = SessionLocal()
    try:
        check_invariants(db_chk)
    finally:
        db_chk.close()


# ---------------------------------------------------------------------------
# 4. Real-thread concurrency + without-lock mutation check table
# ---------------------------------------------------------------------------

def test_concurrency_and_mutation_checks(neg_ctx: dict, monkeypatch: pytest.MonkeyPatch):
    """
    Execute 5 real-threaded race scenarios against file-backed SQLite WITH begin_immediate
    and compare against a WITHOUT-lock mutation (plain DEFERRED commit without BEGIN IMMEDIATE).
    """
    monkeypatch.setattr(neg_svc, "_ACTION_COOLDOWN_SEC", 0.0)
    app = neg_ctx["app"]
    now = neg_ctx["now"]

    def _fresh_subctx() -> dict:
        reset_negotiation_rate_limits()
        neg_ctx["db"].close()
        reset_database_schema(engine)
        db = SessionLocal()
        try:
            ensure_slots_seeded(db)
            adm = User(
                name="Admin Chief", email="admin_cc@test.local",
                password_hash=hash_password("secret123"), role=UserRole.ADMIN, created_at=now,
            )
            own = User(
                name="Priya Kulkarni", email="owner_cc@test.local",
                password_hash=hash_password("secret123"), role=UserRole.USER, created_at=now,
            )
            d1 = User(
                name="Rohan Deshmukh", email="d1_cc@test.local",
                password_hash=hash_password("secret123"), role=UserRole.USER, created_at=now,
            )
            d2 = User(
                name="Kavya Iyer", email="d2_cc@test.local",
                password_hash=hash_password("secret123"), role=UserRole.USER, created_at=now,
            )
            db.add_all([adm, own, d1, d2])
            db.commit()
            for u in (adm, own, d1, d2):
                db.refresh(u)
            return {
                "app": app,
                "db": db,
                "now": now,
                "admin": adm,
                "owner": own,
                "driver": d1,
                "driver2": d2,
                "admin_h": {"Authorization": f"Bearer {create_access_token(adm)}"},
                "owner_h": {"Authorization": f"Bearer {create_access_token(own)}"},
                "driver_h": {"Authorization": f"Bearer {create_access_token(d1)}"},
                "driver2_h": {"Authorization": f"Bearer {create_access_token(d2)}"},
            }
        except Exception:
            db.close()
            raise

    @contextmanager
    def _unlocked_deferred_tx(db):
        # Intentionally flush/commit WITHOUT SQLite BEGIN IMMEDIATE write lock so
        # concurrent readers take DEFERRED snapshots and race on upgrade/counters.
        if db.in_transaction():
            db.commit()
        time.sleep(0.05)
        try:
            yield db
            db.commit()
        except Exception:
            if db.in_transaction():
                db.rollback()
            raise

    def _run_concurrent(callables):
        barrier = threading.Barrier(len(callables))

        def _wrap(fn):
            barrier.wait(timeout=10)
            try:
                return fn()
            except Exception as exc:
                return ("EXC", type(exc).__name__, str(exc))

        with ThreadPoolExecutor(max_workers=len(callables)) as pool:
            return list(pool.map(_wrap, callables))

    results_table: list[tuple[str, str, str]] = []

    # --- Scenario 1: Duplicate accepts on the same negotiation ---
    def _scenario_dup_accept(sub: dict) -> tuple[bool, str]:
        lid = _make_approved_listing(sub, title="DupAccept", capacity=2)
        s_i, e_i = _win(now, hours_ahead=4)
        c = TestClient(app)
        nid = c.post("/negotiations", json={
            "listing_id": lid, "start": s_i, "end": e_i,
            "vehicle_type": "CAR", "vehicle_number": "KA01DP1001", "offer_price_per_hour": 50,
        }, headers=sub["driver_h"]).json()["id"]

        def _call():
            tc = TestClient(app, raise_server_exceptions=False)
            return tc.post(f"/negotiations/{nid}/action", json={"action": "ACCEPT"}, headers=sub["owner_h"]).status_code

        out = _run_concurrent([_call, _call])
        db_v = SessionLocal()
        try:
            bcount = db_v.query(Booking).filter(Booking.negotiation_id == nid).count()
            check_invariants(db_v)
        finally:
            db_v.close()
        ok = sorted(out) == [200, 409] and bcount == 1
        return ok, f"codes={out}, bookings={bcount}"

    # --- Scenario 2: Two negotiations competing for the last slot accepted at once ---
    def _scenario_last_slot(sub: dict) -> tuple[bool, str]:
        lid = _make_approved_listing(sub, title="LastSlot", capacity=1)
        s_i, e_i = _win(now, hours_ahead=8)
        c = TestClient(app)
        nid1 = c.post("/negotiations", json={
            "listing_id": lid, "start": s_i, "end": e_i,
            "vehicle_type": "CAR", "vehicle_number": "KA01LS1001", "offer_price_per_hour": 50,
        }, headers=sub["driver_h"]).json()["id"]
        nid2 = c.post("/negotiations", json={
            "listing_id": lid, "start": s_i, "end": e_i,
            "vehicle_type": "CAR", "vehicle_number": "KA01LS1002", "offer_price_per_hour": 55,
        }, headers=sub["driver2_h"]).json()["id"]

        def _make_call(nid):
            def _fn():
                tc = TestClient(app, raise_server_exceptions=False)
                return tc.post(
                    f"/negotiations/{nid}/action",
                    json={"action": "ACCEPT"},
                    headers=sub["owner_h"],
                ).status_code
            return _fn

        out = _run_concurrent([_make_call(nid1), _make_call(nid2)])
        db_v = SessionLocal()
        try:
            bcount = db_v.query(Booking).filter(Booking.listing_id == lid).count()
            check_invariants(db_v)
        finally:
            db_v.close()
        ok = sorted(out) == [200, 409] and bcount == 1
        return ok, f"codes={out}, bookings={bcount}"

    # --- Scenario 3: Counter vs Accept simultaneously ---
    def _scenario_counter_vs_accept(sub: dict) -> tuple[bool, str]:
        lid = _make_approved_listing(sub, title="CtrVsAcc", capacity=2)
        s_i, e_i = _win(now, hours_ahead=12)
        c = TestClient(app)
        nid = c.post("/negotiations", json={
            "listing_id": lid, "start": s_i, "end": e_i,
            "vehicle_type": "CAR", "vehicle_number": "KA01CA1001", "offer_price_per_hour": 50,
        }, headers=sub["driver_h"]).json()["id"]

        def _counter():
            tc = TestClient(app, raise_server_exceptions=False)
            return tc.post(
                f"/negotiations/{nid}/action",
                json={"action": "COUNTER", "price_per_hour": 70},
                headers=sub["owner_h"],
            ).status_code

        def _accept():
            tc = TestClient(app, raise_server_exceptions=False)
            return tc.post(
                f"/negotiations/{nid}/action",
                json={"action": "ACCEPT"},
                headers=sub["owner_h"],
            ).status_code

        out = _run_concurrent([_counter, _accept])
        db_v = SessionLocal()
        try:
            check_invariants(db_v)
        finally:
            db_v.close()
        ok = sorted(out) == [200, 409]
        return ok, f"codes={out}"

    # --- Scenario 4: Expiry vs Accept simultaneously ---
    def _scenario_expiry_vs_accept(sub: dict, *, with_lock: bool = True) -> tuple[bool, str]:
        lid = _make_approved_listing(sub, title="ExpVsAcc", capacity=2)
        s_i, e_i = _win(now, hours_ahead=16)
        c = TestClient(app)
        nid = c.post("/negotiations", json={
            "listing_id": lid, "start": s_i, "end": e_i,
            "vehicle_type": "CAR", "vehicle_number": "KA01EA1001", "offer_price_per_hour": 50,
        }, headers=sub["driver_h"]).json()["id"]

        # Align negotiation right at expiry threshold so worker expiry (slightly after deadline)
        # and owner ACCEPT race concurrently at transaction start.
        db_row = SessionLocal()
        try:
            nrow = db_row.query(Negotiation).filter(Negotiation.id == nid).first()
            nrow.expires_at = datetime.now(timezone.utc) + timedelta(seconds=0.5)
            db_row.commit()
        finally:
            db_row.close()

        def _expire():
            time.sleep(0.015)  # Align cleanly with FastAPI TestClient routing latency
            db_e = SessionLocal()
            try:
                return f"expired={expire_stale_negotiations(db_e, now=datetime.now(timezone.utc) + timedelta(seconds=5))}"
            finally:
                db_e.close()

        def _accept():
            tc = TestClient(app, raise_server_exceptions=False)
            return tc.post(
                f"/negotiations/{nid}/action",
                json={"action": "ACCEPT"},
                headers=sub["owner_h"],
            ).status_code

        out = _run_concurrent([_expire, _accept])
        db_v = SessionLocal()
        try:
            neg_final = db_v.query(Negotiation).filter(Negotiation.id == nid).first()
            bcount = db_v.query(Booking).filter(Booking.negotiation_id == nid).count()
            check_invariants(db_v)
        finally:
            db_v.close()
        clean_expired = (
            neg_final.status == NegotiationStatus.EXPIRED
            and bcount == 0
            and out == ["expired=1", 409]
        )
        clean_accepted = (
            neg_final.status == NegotiationStatus.ACCEPTED
            and bcount == 1
            and out == ["expired=0", 200]
        )
        ok = clean_expired or clean_accepted
        return ok, f"out={out}, status={neg_final.status.value}, bookings={bcount}"

    # --- Scenario 5: Start spam beyond 3 OPEN limit (6 threads simultaneously) ---
    def _scenario_start_spam(sub: dict) -> tuple[bool, str]:
        lid = _make_approved_listing(sub, title="SpamSpot", capacity=6)

        def _make_start(idx):
            s_i, e_i = _win(now, hours_ahead=3 + idx * 3, duration_h=1)
            def _fn():
                tc = TestClient(app, raise_server_exceptions=False)
                return tc.post("/negotiations", json={
                    "listing_id": lid, "start": s_i, "end": e_i,
                    "vehicle_type": "CAR", "vehicle_number": f"KA01SP{idx:02d}", "offer_price_per_hour": 50,
                }, headers=sub["driver_h"]).status_code
            return _fn

        out = _run_concurrent([_make_start(i) for i in range(6)])
        db_v = SessionLocal()
        try:
            open_cnt = (
                db_v.query(Negotiation)
                .filter(Negotiation.renter_id == sub["driver"].id, Negotiation.status == NegotiationStatus.OPEN)
                .count()
            )
            check_invariants(db_v)
        finally:
            db_v.close()
        ok = out.count(201) == 3 and out.count(409) == 3 and open_cnt == 3
        return ok, f"codes={out}, open={open_cnt}"

    scenarios = [
        ("duplicate_accepts", _scenario_dup_accept),
        ("two_negs_last_slot", _scenario_last_slot),
        ("counter_vs_accept", _scenario_counter_vs_accept),
        ("expiry_vs_accept", _scenario_expiry_vs_accept),
        ("start_spam_beyond_3_open", _scenario_start_spam),
    ]

    for label, fn in scenarios:
        orig_free = neg_svc.list_free_slots_for_listing
        orig_load = neg_svc._load_negotiation_full

        def _with_overlap_window(m_ctx):
            if label == "start_spam_beyond_3_open":
                def _slow_free(*args, **kwargs):
                    time.sleep(0.04)
                    return orig_free(*args, **kwargs)
                m_ctx.setattr(neg_svc, "list_free_slots_for_listing", _slow_free)
            elif label in ("counter_vs_accept", "duplicate_accepts", "two_negs_last_slot", "expiry_vs_accept"):
                def _slow_load(*args, **kwargs):
                    res = orig_load(*args, **kwargs)
                    time.sleep(0.04)
                    return res
                m_ctx.setattr(neg_svc, "_load_negotiation_full", _slow_load)

        sub_with = _fresh_subctx()
        try:
            with monkeypatch.context() as mw:
                _with_overlap_window(mw)
                with_ok, with_msg = fn(sub_with)
        finally:
            sub_with["db"].close()
        assert with_ok, f"{label} WITH lock failed: {with_msg}"

        sub_without = _fresh_subctx()
        try:
            with monkeypatch.context() as m:
                m.setattr(database_mod, "begin_immediate", _unlocked_deferred_tx)
                _with_overlap_window(m)
                try:
                    if label == "expiry_vs_accept":
                        # Force read-overlap window in unlocked mode: _unlocked_deferred_tx reads both OPEN
                        orig_expire = neg_svc._expire_single_negotiation_in_tx
                        def _slow_unlock_expire(db, neg, ref):
                            res = orig_expire(db, neg, ref)
                            if res:
                                time.sleep(0.05)
                            return res
                        m.setattr(neg_svc, "_expire_single_negotiation_in_tx", _slow_unlock_expire)
                        without_ok, without_msg = _scenario_expiry_vs_accept(sub_without, with_lock=False)
                    else:
                        without_ok, without_msg = fn(sub_without)
                except Exception as exc:
                    without_ok, without_msg = False, f"CAUGHT {type(exc).__name__}: {exc}"
                without_desc = (
                    f"CAUGHT FAILURE ({without_msg})" if not without_ok else f"MASKED ({without_msg})"
                )
                results_table.append((label, f"PASS ({with_msg})", without_desc))
        finally:
            sub_without["db"].close()

    print("\n--- P2 CONCURRENCY & MUTATION TABLE ---")
    for label, w_txt, wo_txt in results_table:
        print(f"  {label:<26} | with lock: {w_txt} | without lock: {wo_txt}")
        assert w_txt.startswith("PASS")
        assert wo_txt.startswith("CAUGHT FAILURE"), (
            f"Mutation check for {label} unexpectedly passed without lock: {wo_txt}"
        )


# ---------------------------------------------------------------------------
# 5. IDOR, privacy ("First L."), and ADMIN read-only
# ---------------------------------------------------------------------------

def test_idor_privacy_and_admin_readonly(neg_ctx: dict):
    client = TestClient(neg_ctx["app"])
    lid = _make_approved_listing(neg_ctx, price_per_hour=200, auto_accept=137)
    s_i, e_i = _win(neg_ctx["now"], hours_ahead=5)

    r_start = client.post("/negotiations", json={
        "listing_id": lid, "start": s_i, "end": e_i,
        "vehicle_type": "CAR", "vehicle_number": "KA01ID1234", "offer_price_per_hour": 120,
    }, headers=neg_ctx["driver_h"])
    assert r_start.status_code == 201
    nid = r_start.json()["id"]
    body = r_start.json()

    assert body["renter_display"] == "Rohan D."
    assert body["owner_display"] == "Priya K."
    assert body["counterparty_display"] == "Priya K."
    assert body["listing_address_private"] is None

    # No email/phone strings or secret threshold leaked; driver cannot see address_private while OPEN
    for role_label, resp in (
        ("driver_detail", client.get(f"/negotiations/{nid}", headers=neg_ctx["driver_h"])),
        ("owner_detail", client.get(f"/negotiations/{nid}", headers=neg_ctx["owner_h"])),
        ("driver_list", client.get("/negotiations", headers=neg_ctx["driver_h"])),
        ("owner_summary", client.get("/negotiations/summary", headers=neg_ctx["owner_h"])),
    ):
        txt = resp.text
        for pii in ("@test.local", "137", "auto_accept"):
            assert pii not in txt, f"{pii} leaked in {role_label}"
        if role_label.startswith("driver"):
            assert "Hidden Villa" not in txt, f"address_private leaked in {role_label}"

    # Third user gets 404 everywhere and empty list
    assert client.get(f"/negotiations/{nid}", headers=neg_ctx["outsider_h"]).status_code == 404
    assert client.post(
        f"/negotiations/{nid}/action", json={"action": "ACCEPT"}, headers=neg_ctx["outsider_h"]
    ).status_code == 404
    assert client.post(f"/negotiations/{nid}/seen", headers=neg_ctx["outsider_h"]).status_code == 404
    assert client.get("/negotiations", headers=neg_ctx["outsider_h"]).json() == []

    # Admin can read, cannot act or mark seen
    adm_get = client.get(f"/negotiations/{nid}", headers=neg_ctx["admin_h"])
    assert adm_get.status_code == 200
    assert adm_get.json()["viewer_role"] == "ADMIN"
    assert client.post(
        f"/negotiations/{nid}/action", json={"action": "ACCEPT"}, headers=neg_ctx["admin_h"]
    ).status_code == 403
    assert client.post(f"/negotiations/{nid}/seen", headers=neg_ctx["admin_h"]).status_code == 403
    assert any(n["id"] == nid for n in client.get("/negotiations?role=all", headers=neg_ctx["admin_h"]).json())


# ---------------------------------------------------------------------------
# 6. Money end-to-end (agreed rate, scaled BIKE cap, gate QR, payment, earnings)
# ---------------------------------------------------------------------------

def test_negotiation_money_end_to_end_with_scaled_daily_cap(neg_ctx: dict):
    """
    Listing: CAR=80/h, BIKE=35/h, daily_cap=300 (so BIKE list cap = ceil(300*35/80) = 132).
    Negotiated BIKE agreed_rate = 20/h.
    Negotiated scaled daily_cap = ceil(132 * 20 / 35) = ceil(75.428) = 76.
    """
    client = TestClient(neg_ctx["app"])
    lid = _make_approved_listing(
        neg_ctx,
        title="BIKE Negotiated Shed",
        price_per_hour=80,
        bike_price_per_hour=35,
        daily_cap=300,
        vehicle_types="BOTH",
    )
    # Book a 6-hour span starting 2 min from now so base fee hits negotiated scaled daily cap!
    # 6h * Rs 20/h = Rs 120 -> capped at Rs 76!
    s_dt = datetime.now(timezone.utc).replace(second=0, microsecond=0) + timedelta(minutes=2)
    e_dt = s_dt + timedelta(hours=6)

    start_resp = client.post("/negotiations", json={
        "listing_id": lid, "start": s_dt.isoformat(), "end": e_dt.isoformat(),
        "vehicle_type": "BIKE", "vehicle_number": "KA05BK7788", "offer_price_per_hour": 18,
    }, headers=neg_ctx["driver_h"])
    assert start_resp.status_code == 201
    nid = start_resp.json()["id"]

    # Owner counters 24 -> driver counters 20 -> owner accepts 20
    assert client.post(
        f"/negotiations/{nid}/action", json={"action": "COUNTER", "price_per_hour": 24}, headers=neg_ctx["owner_h"]
    ).status_code == 200
    reset_negotiation_rate_limits()
    assert client.post(
        f"/negotiations/{nid}/action", json={"action": "COUNTER", "price_per_hour": 20}, headers=neg_ctx["driver_h"]
    ).status_code == 200
    reset_negotiation_rate_limits()
    acc_resp = client.post(
        f"/negotiations/{nid}/action", json={"action": "ACCEPT"}, headers=neg_ctx["owner_h"]
    )
    assert acc_resp.status_code == 200
    acc_body = acc_resp.json()
    assert acc_body["status"] == "ACCEPTED"
    # Verify owner view does NOT leak qr_token
    assert acc_body["booking"]["qr_token"] is None

    # Renter view reveals private address & signed QR token
    driver_view = client.get(f"/negotiations/{nid}", headers=neg_ctx["driver_h"]).json()
    assert driver_view["listing_address_private"] == "77 Hidden Villa Lane, Stage 2"
    qr_token = driver_view["booking"]["qr_token"]
    booking_id = driver_view["booking"]["id"]
    assert qr_token
    assert (neg_ctx["qr_tmp"] / f"{booking_id}.png").exists()

    # Check DB scaled daily cap snapshot
    db = neg_ctx["db"]
    db_booking = db.query(Booking).filter(Booking.id == booking_id).first()
    assert db_booking.rate_snapshot == 20
    assert db_booking.daily_cap_snapshot == 76  # ceil(ceil(300*35/80) * 20 / 35)
    assert db_booking.negotiation_id == nid

    # Enter gate using QR -> backdate entry by 6 hours -> Exit -> Pay via MOCK_UPI
    entry_r = client.post("/gate/entry", json={"qr_token": qr_token})
    assert entry_r.status_code == 200, entry_r.text
    assert entry_r.json()["result"] == "GRANTED"

    db.expire_all()
    bk_edit = db.query(Booking).filter(Booking.id == booking_id).first()
    bk_edit.entry_time = datetime.now(timezone.utc) - timedelta(hours=6)
    db.commit()

    exit_r = client.post("/gate/exit", json={"qr_token": qr_token})
    assert exit_r.status_code == 200, exit_r.text
    bd = exit_r.json()["breakdown"]
    assert bd["base_fee"] == 76  # Capped cleanly at scaled daily cap 76!
    assert bd["total"] == 76

    pay_r = client.post(
        "/payments/pay",
        json={"booking_id": booking_id, "method": "MOCK_UPI", "upi_id": "rohan@okaxis"},
    )
    assert pay_r.status_code == 200, pay_r.text
    pay_data = pay_r.json()
    # Commission = 15% of 76 = ceil(11.4) = 12; owner = 76 - 12 = 64
    assert pay_data["amount"] == 76
    assert pay_data["platform_fee"] == 12
    assert pay_data["owner_earning"] == 64

    # Reconcile owner earnings & listing-bookings endpoints
    earn = client.get("/me/earnings", headers=neg_ctx["owner_h"]).json()
    assert earn["gross"] == 76
    assert earn["platform_fee"] == 12
    assert earn["net"] == 64
    assert earn["completed_count"] == 1

    owner_bks = client.get("/me/listing-bookings", headers=neg_ctx["owner_h"]).json()
    assert len(owner_bks) == 1
    assert owner_bks[0]["negotiated"] is True
    assert owner_bks[0]["rate_snapshot"] == 20
    assert owner_bks[0]["renter_display"] == "Rohan D."

    db_chk = SessionLocal()
    try:
        check_invariants(db_chk)
    finally:
        db_chk.close()


# ---------------------------------------------------------------------------
# 7. Summary/seen counts, 429 rate limit, SIMPLE scope, and seeded dataset
# ---------------------------------------------------------------------------

def test_summary_seen_and_429_throttle(neg_ctx: dict):
    client = TestClient(neg_ctx["app"])
    lid = _make_approved_listing(neg_ctx, price_per_hour=60)
    s_i, e_i = _win(neg_ctx["now"], hours_ahead=4)

    r_s = client.post("/negotiations", json={
        "listing_id": lid, "start": s_i, "end": e_i,
        "vehicle_type": "CAR", "vehicle_number": "KA01TH4290", "offer_price_per_hour": 40,
    }, headers=neg_ctx["driver_h"])
    assert r_s.status_code == 201
    nid = r_s.json()["id"]

    # Owner has 1 open, 1 awaiting action, 1 unseen event
    sum_o = client.get("/negotiations/summary", headers=neg_ctx["owner_h"]).json()
    assert sum_o["open_count"] == 1
    assert sum_o["awaiting_my_action"] == 1
    assert sum_o["unseen_events"] == 1

    # Owner marks seen -> unseen drops to 0
    seen_o = client.post(f"/negotiations/{nid}/seen", headers=neg_ctx["owner_h"]).json()
    assert seen_o["unseen_events"] == 0

    # Owner counters -> hits 200; immediate second action (<1s) hits 429; after 1.05s works!
    r1 = client.post(
        f"/negotiations/{nid}/action",
        json={"action": "COUNTER", "price_per_hour": 52},
        headers=neg_ctx["owner_h"],
    )
    assert r1.status_code == 200

    r_fast = client.post(
        f"/negotiations/{nid}/action",
        json={"action": "REJECT"},
        headers=neg_ctx["owner_h"],
    )
    assert r_fast.status_code == 429
    assert r_fast.headers.get("retry-after") == "1"

    time.sleep(1.05)
    # Driver marks seen, then withdraws cleanly (since 1.05s passed)
    assert client.get("/negotiations/summary", headers=neg_ctx["driver_h"]).json()["awaiting_my_action"] == 1
    r_after = client.post(
        f"/negotiations/{nid}/action", json={"action": "WITHDRAW"}, headers=neg_ctx["driver_h"]
    )
    assert r_after.status_code == 200


def test_simple_scope_disables_counters(neg_ctx: dict, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(settings, "negotiation_max_renter_offers", 1)
    monkeypatch.setattr(settings, "negotiation_max_owner_counters", 0)
    client = TestClient(neg_ctx["app"])

    pub = client.get("/config/public").json()
    assert pub["negotiation_max_renter_offers"] == 1
    assert pub["negotiation_max_owner_counters"] == 0

    lid = _make_approved_listing(neg_ctx, price_per_hour=60)
    s_i, e_i = _win(neg_ctx["now"], hours_ahead=4)
    r_s = client.post("/negotiations", json={
        "listing_id": lid, "start": s_i, "end": e_i,
        "vehicle_type": "CAR", "vehicle_number": "KA01SM1000", "offer_price_per_hour": 42,
    }, headers=neg_ctx["driver_h"])
    assert r_s.status_code == 201
    nid = r_s.json()["id"]

    # Owner cannot counter in SIMPLE mode
    r_ctr = client.post(
        f"/negotiations/{nid}/action",
        json={"action": "COUNTER", "price_per_hour": 50},
        headers=neg_ctx["owner_h"],
    )
    assert r_ctr.status_code == 409
    assert "SIMPLE" in r_ctr.json()["detail"]

    # Owner CAN accept or reject cleanly
    r_acc = client.post(
        f"/negotiations/{nid}/action",
        json={"action": "ACCEPT"},
        headers=neg_ctx["owner_h"],
    )
    assert r_acc.status_code == 200
    assert r_acc.json()["status"] == "ACCEPTED"


def test_seed_produces_three_demo_negotiations_cleanly(neg_ctx: dict):
    db = neg_ctx["db"]
    summary = seed_database(db=db, days=7, reset=True)
    assert summary["listings"] >= 14

    negs = db.query(Negotiation).order_by(Negotiation.id.asc()).all()
    statuses = [n.status for n in negs]
    assert len(negs) == 3
    assert NegotiationStatus.OPEN in statuses
    assert NegotiationStatus.ACCEPTED in statuses
    assert NegotiationStatus.REJECTED in statuses
    check_invariants(db)
