"""
tests/test_v3_migration_and_commission.py — V1-to-V3 idempotent migration
preservation tests (on a real copy of a v1 schema DB) + 200-sample commission math tests.
"""
from __future__ import annotations

import math
import random
import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from backend.services.fee_engine import compute_commission
from migrate_v3 import migrate_database


def _create_seeded_v1_database(db_path: Path) -> dict:
    """Create a pure v1-schema SQLite DB matching SPEC §6 with sample v1 records."""
    conn = sqlite3.connect(str(db_path))
    cur = conn.cursor()
    cur.executescript(
        """
        PRAGMA foreign_keys=ON;
        CREATE TABLE users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name VARCHAR(255) NOT NULL,
            email VARCHAR(255) NOT NULL UNIQUE,
            password_hash VARCHAR(512) NOT NULL,
            role VARCHAR(5) NOT NULL DEFAULT 'USER',
            created_at DATETIME NOT NULL
        );
        CREATE TABLE slots (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            label VARCHAR(16) NOT NULL UNIQUE,
            zone VARCHAR(8) NOT NULL,
            roi_json TEXT,
            is_maintenance BOOLEAN NOT NULL DEFAULT 0,
            cv_occupied BOOLEAN NOT NULL DEFAULT 0,
            cv_updated_at DATETIME
        );
        CREATE TABLE bookings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL REFERENCES users(id),
            slot_id INTEGER NOT NULL REFERENCES slots(id),
            vehicle_number VARCHAR(32) NOT NULL,
            vehicle_type VARCHAR(4) NOT NULL,
            start_time DATETIME NOT NULL,
            end_time DATETIME NOT NULL,
            status VARCHAR(9) NOT NULL,
            entry_time DATETIME,
            exit_time DATETIME,
            created_at DATETIME NOT NULL
        );
        CREATE TABLE payments (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            booking_id INTEGER NOT NULL REFERENCES bookings(id),
            amount NUMERIC(10,2) NOT NULL,
            base_fee NUMERIC(10,2) NOT NULL,
            overstay_fee NUMERIC(10,2) NOT NULL,
            method VARCHAR(9) NOT NULL,
            status VARCHAR(9) NOT NULL,
            paid_at DATETIME
        );
        CREATE TABLE gate_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp DATETIME NOT NULL,
            direction VARCHAR(5) NOT NULL,
            booking_id INTEGER REFERENCES bookings(id),
            result VARCHAR(7) NOT NULL,
            reason VARCHAR(512)
        );
        CREATE TABLE occupancy_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp DATETIME NOT NULL,
            total_slots INTEGER NOT NULL,
            occupied_slots INTEGER NOT NULL
        );
        """
    )

    now = datetime(2026, 11, 20, 10, 0, tzinfo=timezone.utc)
    iso = lambda dt: dt.strftime("%Y-%m-%d %H:%M:%S.%f")

    cur.execute(
        "INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (1, 'Admin', 'admin@parking.local', '00:11', 'ADMIN', ?)",
        (iso(now),),
    )
    cur.execute(
        "INSERT INTO users (id, name, email, password_hash, role, created_at) VALUES (2, 'Aarav', 'aarav@test.local', '00:11', 'USER', ?)",
        (iso(now),),
    )

    for idx in range(1, 13):
        zone = "A" if idx <= 6 else "B"
        num = idx if idx <= 6 else idx - 6
        label = f"{zone}{num}"
        cur.execute(
            "INSERT INTO slots (id, label, zone, roi_json, is_maintenance, cv_occupied, cv_updated_at) VALUES (?, ?, ?, '[0,0,10,10]', 0, 0, ?)",
            (idx, label, zone, iso(now)),
        )

    expected_booking_slots = {}
    for b_id in range(1, 6):
        slot_id = ((b_id - 1) % 12) + 1
        zone = "A" if slot_id <= 6 else "B"
        num = slot_id if slot_id <= 6 else slot_id - 6
        expected_booking_slots[b_id] = f"{zone}{num}"
        st = now + timedelta(days=b_id)
        en = st + timedelta(hours=2)
        cur.execute(
            """
            INSERT INTO bookings (id, user_id, slot_id, vehicle_number, vehicle_type, start_time, end_time, status, entry_time, exit_time, created_at)
            VALUES (?, 2, ?, ?, 'CAR', ?, ?, 'COMPLETED', ?, ?, ?)
            """,
            (b_id, slot_id, f"KA01V1{b_id:02d}", iso(st), iso(en), iso(st), iso(en), iso(st)),
        )
        cur.execute(
            "INSERT INTO payments (id, booking_id, amount, base_fee, overstay_fee, method, status, paid_at) VALUES (?, ?, 35, 35, 0, 'MOCK_UPI', 'COMPLETED', ?)",
            (b_id, b_id, iso(en)),
        )
        cur.execute(
            "INSERT INTO gate_logs (id, timestamp, direction, booking_id, result, reason) VALUES (?, ?, 'ENTRY', ?, 'GRANTED', 'OK')",
            (b_id, iso(st), b_id),
        )

    cur.execute(
        "INSERT INTO occupancy_history (id, timestamp, total_slots, occupied_slots) VALUES (1, ?, 12, 3)",
        (iso(now),),
    )
    conn.commit()

    snapshot = {
        "slot_ids": [r[0] for r in cur.execute("SELECT id FROM slots ORDER BY id").fetchall()],
        "booking_ids": [r[0] for r in cur.execute("SELECT id FROM bookings ORDER BY id").fetchall()],
        "payment_ids": [r[0] for r in cur.execute("SELECT id FROM payments ORDER BY id").fetchall()],
        "gate_log_ids": [r[0] for r in cur.execute("SELECT id FROM gate_logs ORDER BY id").fetchall()],
        "payment_sum": float(cur.execute("SELECT SUM(amount) FROM payments").fetchone()[0]),
        "booking_slot_labels": expected_booking_slots,
    }
    conn.close()
    return snapshot


def test_migrate_v3_preserves_v1_data_creates_backup_and_is_idempotent(tmp_path):
    v1_db = tmp_path / "copy_of_v1.db"
    before = _create_seeded_v1_database(v1_db)

    # First run with force_backup=True verifies timestamped .bak copy before DDL
    url = f"sqlite:///{v1_db}"
    res1 = migrate_database(url, force_backup=True)
    assert res1["slots_rebuilt"] is True
    assert res1["bookings_backfilled"] == 5
    assert res1["payments_backfilled"] == 5
    assert res1["backup_path"] is not None
    backup_file = Path(res1["backup_path"])
    assert backup_file.exists() and backup_file.stat().st_size > 0

    # Second run must be completely idempotent and leave counts/rows unchanged
    res2 = migrate_database(url, force_backup=False)
    assert res2["slots_rebuilt"] is False
    assert res2["bookings_backfilled"] == 0
    assert res2["payments_backfilled"] == 0

    conn = sqlite3.connect(str(v1_db))
    cur = conn.cursor()
    try:
        assert [r[0] for r in cur.execute("SELECT id FROM slots ORDER BY id").fetchall()] == before["slot_ids"]
        assert [r[0] for r in cur.execute("SELECT id FROM bookings ORDER BY id").fetchall()] == before["booking_ids"]
        assert [r[0] for r in cur.execute("SELECT id FROM payments ORDER BY id").fetchall()] == before["payment_ids"]
        assert [r[0] for r in cur.execute("SELECT id FROM gate_logs ORDER BY id").fetchall()] == before["gate_log_ids"]
        assert float(cur.execute("SELECT SUM(amount) FROM payments").fetchone()[0]) == before["payment_sum"]

        # Every booking still resolves to the exact same slot label
        rows = cur.execute(
            "SELECT b.id, s.label FROM bookings b JOIN slots s ON s.id = b.slot_id ORDER BY b.id"
        ).fetchall()
        assert dict(rows) == before["booking_slot_labels"]

        # Historical MANAGED_LOT payments have platform_fee=0 and owner_earning=amount
        pay_splits = cur.execute(
            "SELECT CAST(ROUND(amount) AS INTEGER), platform_fee, owner_earning FROM payments"
        ).fetchall()
        for total, pf, oe in pay_splits:
            assert pf == 0
            assert oe == total

        # Two distinct PRIVATE listings can each create 'P1' slots without label collision
        cur.execute(
            """
            INSERT INTO listings (owner_id, type, title, locality, city, address_private, lat, lng,
                                  vehicle_types, price_per_hour, capacity, status, tz, availability_mode,
                                  available_from_utc, min_booking_minutes, max_booking_minutes, created_at)
            VALUES (2, 'PRIVATE', 'Spot One', 'Koramangala', 'Bengaluru', 'Addr 1', 12.93, 77.62,
                    'CAR', 40, 1, 'APPROVED', 'Asia/Kolkata', 'ALWAYS', '2026-11-20 10:00:00', 30, 1440, '2026-11-20 10:00:00')
            """
        )
        l1 = cur.lastrowid
        cur.execute(
            """
            INSERT INTO listings (owner_id, type, title, locality, city, address_private, lat, lng,
                                  vehicle_types, price_per_hour, capacity, status, tz, availability_mode,
                                  available_from_utc, min_booking_minutes, max_booking_minutes, created_at)
            VALUES (2, 'PRIVATE', 'Spot Two', 'Indiranagar', 'Bengaluru', 'Addr 2', 12.97, 77.64,
                    'CAR', 50, 1, 'APPROVED', 'Asia/Kolkata', 'ALWAYS', '2026-11-20 10:00:00', 30, 1440, '2026-11-20 10:00:00')
            """
        )
        l2 = cur.lastrowid
        cur.execute("INSERT INTO slots (listing_id, label, zone) VALUES (?, 'P1', 'PVT')", (l1,))
        cur.execute("INSERT INTO slots (listing_id, label, zone) VALUES (?, 'P1', 'PVT')", (l2,))
        conn.commit()

        assert cur.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert cur.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        conn.close()


def test_compute_commission_exact_sum_200_random_totals():
    rng = random.Random(202612)
    pct_choices = [0, 5, 10, 15, 20, 33, 100]
    totals = [rng.randint(1, 50_000) for _ in range(200)]

    for idx, total in enumerate(totals):
        pct = pct_choices[idx % len(pct_choices)]
        platform_fee, owner_earning = compute_commission(total, pct)
        expected_fee = math.ceil(total * pct / 100) if pct > 0 else 0
        assert platform_fee == expected_fee
        assert owner_earning >= 0
        assert platform_fee + owner_earning == total

    assert compute_commission(0, 15) == (0, 0)
    assert compute_commission(101, 15) == (16, 85)


def test_old_v1_database_migrates_automatically_on_app_startup(tmp_path, monkeypatch):
    """
    Point the FastAPI backend lifespan at an authentic v1-schema SQLite DB on
    temp disk (with _is_temp_db_path temporarily disabled inside tmp_path so
    first-real-migration backup executes cleanly without polluting workspace)
    and verify auto-migration + backup on 1st startup, then 0 extra backups on 2nd.
    """
    import asyncio
    from sqlalchemy import create_engine
    import migrate_v3 as mig_mod
    from backend import database as db_mod
    from backend import main as main_mod

    monkeypatch.setattr(mig_mod, "_is_temp_db_path", lambda _p: False)
    app_db = tmp_path / "app_legacy_v1.db"
    before = _create_seeded_v1_database(app_db)

    temp_engine = create_engine(
        f"sqlite:///{app_db}",
        connect_args={"check_same_thread": False},
    )
    orig_engine = main_mod.engine
    orig_db_engine = db_mod.engine
    orig_session_bind = db_mod.SessionLocal.kw.get("bind")

    try:
        main_mod.engine = temp_engine
        db_mod.engine = temp_engine
        db_mod.SessionLocal.configure(bind=temp_engine)

        # First startup on old v1 DB -> auto-backs up & migrates cleanly
        async def _boot_once():
            async with main_mod.lifespan(main_mod.app):
                pass

        asyncio.run(_boot_once())
        baks_after_1 = list(tmp_path.glob("app_legacy_v1.bak.*.db"))
        assert len(baks_after_1) == 1

        # Second startup on already-migrated DB -> creates ZERO additional backups
        asyncio.run(_boot_once())
        baks_after_2 = list(tmp_path.glob("app_legacy_v1.bak.*.db"))
        assert len(baks_after_2) == 1
    finally:
        temp_engine.dispose()
        main_mod.engine = orig_engine
        db_mod.engine = orig_db_engine
        db_mod.SessionLocal.configure(bind=orig_session_bind or orig_db_engine)

    conn = sqlite3.connect(str(app_db))
    cur = conn.cursor()
    try:
        assert [r[0] for r in cur.execute("SELECT id FROM slots ORDER BY id").fetchall()] == before["slot_ids"]
        assert [r[0] for r in cur.execute("SELECT id FROM bookings ORDER BY id").fetchall()] == before["booking_ids"]
        assert [r[0] for r in cur.execute("SELECT id FROM payments ORDER BY id").fetchall()] == before["payment_ids"]
        assert float(cur.execute("SELECT SUM(amount) FROM payments").fetchone()[0]) == before["payment_sum"]
        assert cur.execute("PRAGMA foreign_key_check").fetchall() == []
        assert cur.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    finally:
        conn.close()

