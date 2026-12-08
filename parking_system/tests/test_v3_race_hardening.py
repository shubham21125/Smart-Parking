"""
tests/test_v3_race_hardening.py — Multi-threaded file-backed SQLite concurrency
and idempotency verification for SmartPark / ParkShare N3a.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
import threading
import time

from fastapi.testclient import TestClient
import pytest
from sqlalchemy import event
from sqlalchemy.exc import IntegrityError

from backend.auth import create_access_token, hash_password
from backend.database import Base, SessionLocal, engine
from backend.models import (
    AvailabilityMode,
    Booking,
    BookingStatus,
    GateDirection,
    GateLog,
    GateResult,
    Listing,
    ListingStatus,
    ListingType,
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
from backend.services.booking import cancel_booking, expire_stale_bookings
from backend.services.qr_service import create_qr_token, process_gate_entry
import migrate_v3
from tests.invariants import check_invariants


@pytest.fixture()
def race_ctx():
    from backend.main import app

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)

    db = SessionLocal()
    now = datetime.now(timezone.utc)
    try:
        ensure_slots_seeded(db)
        admin = User(
            name="Admin Race",
            email="admin_race@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.ADMIN,
            created_at=now,
        )
        owner = User(
            name="Host Kavya",
            email="host_race@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        driver = User(
            name="Driver Vikram",
            email="driver_race@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        db.add_all([admin, owner, driver])
        db.commit()
        for u in (admin, owner, driver):
            db.refresh(u)

        yield {
            "app": app,
            "db": db,
            "admin": admin,
            "owner": owner,
            "driver": driver,
            "admin_headers": {"Authorization": f"Bearer {create_access_token(admin)}"},
            "owner_headers": {"Authorization": f"Bearer {create_access_token(owner)}"},
            "driver_headers": {"Authorization": f"Bearer {create_access_token(driver)}"},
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


@contextmanager
def _booking_load_delay(delay_seconds: float = 0.12):
    """Pause after loading a Booking row to exercise TOCTOU read->write overlap."""

    def _on_load(target, context):
        del target, context
        time.sleep(delay_seconds)

    event.listen(Booking, "load", _on_load)
    try:
        yield
    finally:
        event.remove(Booking, "load", _on_load)


@contextmanager
def _listing_load_delay(delay_seconds: float = 0.08):
    """Pause after loading a Listing row to exercise availability/booking races."""

    def _on_load(target, context):
        del target, context
        time.sleep(delay_seconds)

    event.listen(Listing, "load", _on_load)
    try:
        yield
    finally:
        event.remove(Listing, "load", _on_load)


def _seed_private_listing(
    db,
    owner_id: int,
    *,
    capacity: int = 2,
    price: int = 50,
    approved_offset_hours: int = -1,
) -> tuple[Listing, list[Slot]]:
    now = datetime.now(timezone.utc)
    lst = Listing(
        owner_id=owner_id,
        type=ListingType.PRIVATE,
        title="Race Guard Spot",
        description="Gated driveway",
        locality="Indiranagar",
        city="Bengaluru",
        address_private="12th Main Indiranagar",
        lat=12.978,
        lng=77.641,
        vehicle_types=VehicleTypesAllowed.BOTH,
        price_per_hour=price,
        bike_price_per_hour=25,
        daily_cap=price * 7,
        negotiable=False,
        capacity=capacity,
        status=ListingStatus.APPROVED,
        approved_at=now + timedelta(hours=approved_offset_hours),
        tz="Asia/Kolkata",
        availability_mode=AvailabilityMode.ALWAYS,
        available_from_utc=now - timedelta(days=1),
        available_until_utc=None,
        min_booking_minutes=30,
        max_booking_minutes=1440,
        created_at=now,
    )
    db.add(lst)
    db.flush()
    slots: list[Slot] = []
    for idx in range(1, capacity + 1):
        s = Slot(
            listing_id=lst.id,
            label=f"P{idx}",
            zone="PVT",
            is_maintenance=False,
            cv_occupied=False,
        )
        db.add(s)
        slots.append(s)
    db.commit()
    db.refresh(lst)
    for s in slots:
        db.refresh(s)
    return lst, slots


def _make_booking(
    db,
    *,
    user_id: int,
    listing: Listing,
    slot: Slot,
    start_time: datetime,
    end_time: datetime,
    booking_status: BookingStatus = BookingStatus.RESERVED,
    entry_time: datetime | None = None,
    exit_time: datetime | None = None,
    plate: str = "KA01RH0001",
    rate_snapshot: int | None = 50,
    commission_pct: int = 15,
) -> Booking:
    bk = Booking(
        user_id=user_id,
        slot_id=slot.id,
        listing_id=listing.id,
        vehicle_number=plate,
        vehicle_type=VehicleType.CAR,
        start_time=start_time,
        end_time=end_time,
        status=booking_status,
        entry_time=entry_time,
        exit_time=exit_time,
        rate_snapshot=rate_snapshot,
        daily_cap_snapshot=listing.daily_cap,
        commission_pct_snapshot=commission_pct,
        created_at=datetime.now(timezone.utc) - timedelta(hours=1),
    )
    db.add(bk)
    db.commit()
    db.refresh(bk)
    return bk


def test_concurrent_gate_entry_single_winner(race_ctx):
    """Two simultaneous /gate/entry scans on one QR produce 1 GRANTED + 1 DENIED."""
    db = race_ctx["db"]
    app = race_ctx["app"]
    now = datetime.now(timezone.utc)
    lst, slots = _seed_private_listing(db, race_ctx["owner"].id, capacity=1)
    bk = _make_booking(
        db,
        user_id=race_ctx["driver"].id,
        listing=lst,
        slot=slots[0],
        start_time=now + timedelta(minutes=2),
        end_time=now + timedelta(hours=2),
    )
    qr_token = create_qr_token(bk, now=now)

    barrier = threading.Barrier(2)

    def _scan(_idx: int) -> tuple[int, str]:
        c = TestClient(app)
        barrier.wait(timeout=10)
        resp = c.post("/gate/entry", json={"qr_token": qr_token})
        detail = resp.json().get("detail", "") if resp.status_code != 200 else "GRANTED"
        return resp.status_code, str(detail)

    with _booking_load_delay(0.12):
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(_scan, range(2)))

    codes = [c for c, _ in results]
    assert sorted(codes) == [200, 409], f"Expected [200, 409], got {results}"

    db.expire_all()
    logs = (
        db.query(GateLog)
        .filter(GateLog.booking_id == bk.id, GateLog.direction == GateDirection.ENTRY)
        .all()
    )
    assert len(logs) == 2
    assert {l.result for l in logs} == {GateResult.GRANTED, GateResult.DENIED}
    denied_reasons = [l.reason for l in logs if l.result == GateResult.DENIED]
    assert "ACTIVE" in denied_reasons[0]
    check_invariants(db)


def test_concurrent_gate_exit_and_idempotent_payment(race_ctx):
    """Concurrent zero-fee exits produce 1 GRANTED + 1 DENIED; concurrent pays stay single-row."""
    db = race_ctx["db"]
    app = race_ctx["app"]
    now = datetime.now(timezone.utc)
    lst, slots = _seed_private_listing(db, race_ctx["owner"].id, capacity=2)

    # Part A: Zero-fee exit within grace period
    bk_free = _make_booking(
        db,
        user_id=race_ctx["driver"].id,
        listing=lst,
        slot=slots[0],
        start_time=now - timedelta(minutes=8),
        end_time=now + timedelta(hours=2),
        booking_status=BookingStatus.ACTIVE,
        entry_time=now - timedelta(minutes=5),
        plate="KA01ZF0001",
    )
    qr_free = create_qr_token(bk_free, now=now - timedelta(hours=1))
    barrier_free = threading.Barrier(2)

    def _exit_scan(_idx: int) -> int:
        c = TestClient(app)
        barrier_free.wait(timeout=10)
        return c.post("/gate/exit", json={"qr_token": qr_free}).status_code

    with _booking_load_delay(0.12):
        with ThreadPoolExecutor(max_workers=2) as pool:
            free_codes = list(pool.map(_exit_scan, range(2)))

    assert sorted(free_codes) == [200, 409], f"Zero-fee concurrent exits: {free_codes}"
    db.expire_all()
    exit_logs = (
        db.query(GateLog)
        .filter(GateLog.booking_id == bk_free.id, GateLog.direction == GateDirection.EXIT)
        .all()
    )
    assert len(exit_logs) == 2
    assert {l.result for l in exit_logs} == {GateResult.GRANTED, GateResult.DENIED}

    # Part B: Concurrent /payments/pay with ownership-proving qr_token
    bk_paid = _make_booking(
        db,
        user_id=race_ctx["driver"].id,
        listing=lst,
        slot=slots[1],
        start_time=now - timedelta(hours=3),
        end_time=now - timedelta(hours=1),
        booking_status=BookingStatus.ACTIVE,
        entry_time=now - timedelta(hours=2, minutes=55),
        plate="KA01PD0002",
    )
    qr_paid = create_qr_token(bk_paid, now=now - timedelta(hours=4))
    bk_paid_id = int(bk_paid.id)
    barrier_pay = threading.Barrier(2)

    def _pay(_idx: int) -> tuple[int, int | None]:
        c = TestClient(app)
        barrier_pay.wait(timeout=10)
        r = c.post(
            "/payments/pay",
            json={
                "booking_id": bk_paid_id,
                "method": "MOCK_UPI",
                "upi_id": "driver@upi",
                "qr_token": qr_paid,
            },
        )
        pid = r.json().get("payment_id") if r.status_code == 200 else None
        return r.status_code, pid

    with _booking_load_delay(0.12):
        with ThreadPoolExecutor(max_workers=2) as pool:
            pay_results = list(pool.map(_pay, range(2)))

    assert [c for c, _ in pay_results] == [200, 200], f"Pay codes: {pay_results}"
    assert pay_results[0][1] == pay_results[1][1] and pay_results[0][1] is not None

    # Repeat pay WITHOUT qr_token returns 409
    c_no_qr = TestClient(app)
    r_no_qr = c_no_qr.post(
        "/payments/pay",
        json={
            "booking_id": bk_paid.id,
            "method": "MOCK_UPI",
            "upi_id": "driver@upi",
        },
    )
    assert r_no_qr.status_code == 409

    db.expire_all()
    assert db.query(Payment).filter(Payment.booking_id == bk_paid.id).count() == 1
    assert (
        db.query(GateLog)
        .filter(
            GateLog.booking_id == bk_paid.id,
            GateLog.direction == GateDirection.EXIT,
            GateLog.result == GateResult.GRANTED,
        )
        .count()
        == 1
    )
    check_invariants(db)


def test_cancel_vs_entry_race_consistent_state(race_ctx):
    """Cancel vs /gate/entry under concurrency produces 1 winner and consistent state."""
    db = race_ctx["db"]
    app = race_ctx["app"]
    driver_headers = race_ctx["driver_headers"]
    now = datetime.now(timezone.utc)
    lst, slots = _seed_private_listing(db, race_ctx["owner"].id, capacity=1)
    bk = _make_booking(
        db,
        user_id=race_ctx["driver"].id,
        listing=lst,
        slot=slots[0],
        start_time=now + timedelta(minutes=2),
        end_time=now + timedelta(hours=2),
    )
    qr_token = create_qr_token(bk, now=now)
    bk_id = int(bk.id)

    barrier = threading.Barrier(2)

    def _run(kind: str) -> int:
        c = TestClient(app)
        barrier.wait(timeout=10)
        if kind == "cancel":
            return c.delete(f"/bookings/{bk_id}", headers=driver_headers).status_code
        return c.post("/gate/entry", json={"qr_token": qr_token}).status_code

    with _booking_load_delay(0.12):
        with ThreadPoolExecutor(max_workers=2) as pool:
            codes = list(pool.map(_run, ["cancel", "entry"]))

    assert sorted(codes) == [200, 409], f"Cancel vs entry race codes: {codes}"
    db.expire_all()
    fresh = db.query(Booking).filter(Booking.id == bk.id).first()
    assert fresh is not None
    if fresh.status == BookingStatus.CANCELLED:
        assert fresh.entry_time is None
    else:
        assert fresh.status == BookingStatus.ACTIVE
        assert fresh.entry_time is not None
    check_invariants(db)


def test_expiry_vs_entry_race_at_boundary(race_ctx):
    """expire_stale_bookings vs process_gate_entry at 15-min boundary yields 1 winner."""
    db = race_ctx["db"]
    now = datetime.now(timezone.utc).replace(microsecond=0)
    # Exact 15-minute boundary: start_time == now - 15 min
    boundary_start = now - timedelta(minutes=15)
    lst, slots = _seed_private_listing(db, race_ctx["owner"].id, capacity=1)
    bk = _make_booking(
        db,
        user_id=race_ctx["driver"].id,
        listing=lst,
        slot=slots[0],
        start_time=boundary_start,
        end_time=boundary_start + timedelta(hours=2),
    )
    qr_token = create_qr_token(bk, now=boundary_start - timedelta(hours=1))
    barrier = threading.Barrier(2)

    def _run(kind: str) -> str:
        s = SessionLocal()
        try:
            barrier.wait(timeout=10)
            if kind == "expire":
                expired_count = expire_stale_bookings(s, now=now)
                return f"expired:{expired_count}"
            try:
                process_gate_entry(s, qr_token, now=now)
                return "entry:200"
            except Exception as exc:
                return f"entry:{getattr(exc, 'status_code', type(exc).__name__)}"
        finally:
            s.close()

    with _booking_load_delay(0.12):
        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = list(pool.map(_run, ["expire", "entry"]))

    db.expire_all()
    fresh = db.query(Booking).filter(Booking.id == bk.id).first()
    assert fresh is not None
    if fresh.status == BookingStatus.EXPIRED:
        assert fresh.entry_time is None
        assert "expired:1" in outcomes
        assert any(o.startswith("entry:4") for o in outcomes)
    else:
        assert fresh.status == BookingStatus.ACTIVE
        assert fresh.entry_time is not None
        assert "expired:0" in outcomes
        assert "entry:200" in outcomes
    check_invariants(db)


def test_availability_edits_vs_booking_creation_race(race_ctx):
    """8 mixed concurrent availability/capacity/block/quick-sell vs booking calls never 500."""
    db = race_ctx["db"]
    app = race_ctx["app"]
    owner_headers = race_ctx["owner_headers"]
    now = datetime.now(timezone.utc)
    lst, _ = _seed_private_listing(db, race_ctx["owner"].id, capacity=2, price=50)
    lid = int(lst.id)

    # Create 4 distinct renter tokens so per-user RESERVED cap (3) never masks concurrency
    driver_tokens: list[dict[str, str]] = []
    for i in range(4):
        u = User(
            name=f"Concurrent Driver {i}",
            email=f"cdriver_{i}@test.local",
            password_hash=hash_password("secret123"),
            role=UserRole.USER,
            created_at=now,
        )
        db.add(u)
        db.flush()
        driver_tokens.append({"Authorization": f"Bearer {create_access_token(u)}"})
    db.commit()

    start_a = now + timedelta(hours=2)
    end_a = start_a + timedelta(hours=2)

    actions = [
        ("book", 0),
        ("book", 1),
        ("avail", None),
        ("capacity", None),
        ("block", None),
        ("quicksell", None),
        ("pause", None),
        ("book", 2),
    ]
    barrier = threading.Barrier(len(actions))

    def _worker(spec: tuple[str, int | None]) -> tuple[str, int, str]:
        kind, idx = spec
        c = TestClient(app)
        barrier.wait(timeout=10)
        if kind == "book":
            assert idx is not None
            r = c.post(
                "/bookings",
                json={
                    "listing_id": lid,
                    "vehicle_number": f"KA01MX{idx:02d}",
                    "vehicle_type": "CAR",
                    "start_time": start_a.isoformat(),
                    "end_time": end_a.isoformat(),
                },
                headers=driver_tokens[idx],
            )
            return kind, r.status_code, r.text
        if kind == "avail":
            r = c.put(
                f"/listings/{lid}/availability",
                json={
                    "availability_mode": "SCHEDULED",
                    "min_booking_minutes": 30,
                    "max_booking_minutes": 480,
                    "rules": [{"weekday": (start_a.astimezone().weekday()), "start_time": "00:00", "end_time": "24:00"}],
                    "windows": [],
                },
                headers=owner_headers,
            )
            return kind, r.status_code, r.text
        if kind == "capacity":
            r = c.put(f"/listings/{lid}", json={"capacity": 1}, headers=owner_headers)
            return kind, r.status_code, r.text
        if kind == "block":
            r = c.post(
                f"/listings/{lid}/blocks",
                json={
                    "start_utc": start_a.isoformat(),
                    "end_utc": end_a.isoformat(),
                    "reason": "Concurrent maintenance",
                },
                headers=owner_headers,
            )
            return kind, r.status_code, r.text
        if kind == "quicksell":
            r = c.post(f"/listings/{lid}/quick-sell", json={"hours": 4}, headers=owner_headers)
            return kind, r.status_code, r.text
        r = c.patch(f"/listings/{lid}/pause", json={"paused": True}, headers=owner_headers)
        return kind, r.status_code, r.text

    with _listing_load_delay(0.06):
        with ThreadPoolExecutor(max_workers=len(actions)) as pool:
            results = list(pool.map(_worker, actions))

    for kind, code, body in results:
        assert code < 500, f"{kind} returned HTTP {code}: {body}"
        assert "database is locked" not in body.lower(), f"{kind} hit lock error: {body}"

    db.expire_all()
    check_invariants(db)


def test_payment_unique_constraint_and_migration_duplicate_guard(race_ctx, tmp_path):
    """Verify uq_payments_booking_id blocks duplicate rows & migrate_v3 validates duplicates."""
    db = race_ctx["db"]
    now = datetime.now(timezone.utc)
    lst, slots = _seed_private_listing(db, race_ctx["owner"].id, capacity=1)
    bk = _make_booking(
        db,
        user_id=race_ctx["driver"].id,
        listing=lst,
        slot=slots[0],
        start_time=now - timedelta(hours=2),
        end_time=now,
        booking_status=BookingStatus.COMPLETED,
        entry_time=now - timedelta(hours=1, minutes=50),
        exit_time=now,
    )
    p1 = Payment(
        booking_id=bk.id,
        amount=80,
        base_fee=80,
        overstay_fee=0,
        platform_fee=12,
        owner_earning=68,
        method=PaymentMethod.MOCK_CARD,
        status=PaymentStatus.COMPLETED,
        paid_at=now,
    )
    db.add(p1)
    db.commit()

    p2 = Payment(
        booking_id=bk.id,
        amount=80,
        base_fee=80,
        overstay_fee=0,
        platform_fee=12,
        owner_earning=68,
        method=PaymentMethod.MOCK_UPI,
        status=PaymentStatus.COMPLETED,
        paid_at=now,
    )
    db.add(p2)
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()
    check_invariants(db)

    # Verify migrate_v3 adds unique index on pre-index copy & fails loudly if duplicates exist
    import sqlite3
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from seed import seed_database

    clean_db = tmp_path / "recreate_idx.db"
    seed_url = f"sqlite:///{clean_db}"
    tmp_eng = create_engine(seed_url, connect_args={"check_same_thread": False})
    try:
        Base.metadata.create_all(bind=tmp_eng)
        TmpSession = sessionmaker(bind=tmp_eng, autoflush=False, autocommit=False)
        tsess = TmpSession()
        try:
            seed_database(db=tsess, days=7, reset=False)
        finally:
            tsess.close()
    finally:
        tmp_eng.dispose()

    # Rebuild payments without unique constraint to simulate an N2 pre-migration DB copy
    c2 = sqlite3.connect(str(clean_db))
    try:
        assert migrate_v3._payments_has_unique_booking_id(c2.cursor()) is True
        c2.execute("PRAGMA foreign_keys=OFF")
        c2.execute("CREATE TABLE payments_old AS SELECT * FROM payments")
        c2.execute("DROP TABLE payments")
        c2.execute(
            """
            CREATE TABLE payments (
                id INTEGER PRIMARY KEY,
                booking_id INTEGER NOT NULL REFERENCES bookings(id),
                amount NUMERIC(10, 2) NOT NULL,
                base_fee NUMERIC(10, 2) NOT NULL,
                overstay_fee NUMERIC(10, 2) NOT NULL,
                platform_fee INTEGER NOT NULL DEFAULT 0,
                owner_earning INTEGER NOT NULL DEFAULT 0,
                method VARCHAR(20) NOT NULL,
                status VARCHAR(20) NOT NULL,
                paid_at DATETIME
            )
            """
        )
        c2.execute("INSERT INTO payments SELECT * FROM payments_old")
        c2.execute("DROP TABLE payments_old")
        c2.commit()
        assert migrate_v3._payments_has_unique_booking_id(c2.cursor()) is False
    finally:
        c2.close()

    res = migrate_v3.migrate_database(database_url=seed_url)
    assert res["payments_unique_index"] is True
    assert res["prior_state"] == "needs_migration"
    res2 = migrate_v3.migrate_database(database_url=seed_url)
    assert res2["prior_state"] == "already_v3"

    # Now verify duplicate booking_id causes migrate_v3 to fail loudly
    dup_conn = sqlite3.connect(str(clean_db))
    try:
        assert migrate_v3._payments_has_unique_booking_id(dup_conn.cursor()) is True
        first_row = dup_conn.execute(
            "SELECT booking_id, amount, base_fee, overstay_fee, method, status FROM payments LIMIT 1"
        ).fetchone()
        assert first_row is not None
        dup_conn.execute("DROP INDEX uq_payments_booking_id")
        dup_conn.execute(
            "INSERT INTO payments (booking_id, amount, base_fee, overstay_fee, platform_fee, owner_earning, method, status) VALUES (?, ?, ?, ?, 0, ?, ?, ?)",
            (first_row[0], first_row[1], first_row[2], first_row[3], int(float(first_row[1])), first_row[4], first_row[5]),
        )
        dup_conn.commit()
    finally:
        dup_conn.close()

    with pytest.raises(RuntimeError, match="duplicate booking_id"):
        migrate_v3.migrate_database(database_url=seed_url)
