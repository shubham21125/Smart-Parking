"""
migrate_v3.py — Idempotent database migration from SPEC v1 to SPEC V3 + Amendment A.

Usage (from parking_system/):
    python migrate_v3.py
    python migrate_v3.py --database-url sqlite:///./custom.db

Guarantees:
- Creates a timestamped backup file BEFORE touching non-temporary, file-backed DBs
  and prints the backup path.
- Executes PRAGMA foreign_keys=OFF OUTSIDE any SQLite transaction, runs DDL +
  table rebuild + data backfills inside ONE transaction, re-enables
  PRAGMA foreign_keys=ON, then fails loudly on PRAGMA foreign_key_check or
  PRAGMA integrity_check errors.
- Preserves existing v1 slot IDs, bookings, payments, gate_logs, and occupancy_history,
  and is safe to run multiple times (idempotent).
"""
from __future__ import annotations

import argparse
import logging
import os
import shutil
import sqlite3
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from dotenv import load_dotenv

logger = logging.getLogger("smartpark.migrate_v3")

load_dotenv(Path(__file__).resolve().parent / ".env", override=False)
sys.path.insert(0, str(Path(__file__).resolve().parent))


def _resolve_sqlite_file(database_url: str, root_dir: Path | None = None) -> Path | None:
    """Return concrete SQLite Path or None for :memory: / non-sqlite URLs."""
    from urllib.parse import unquote
    from sqlalchemy.engine import make_url

    if not str(database_url).startswith("sqlite"):
        return None
    try:
        parsed = make_url(str(database_url))
        raw = parsed.database
    except Exception:
        if not str(database_url).startswith("sqlite:///"):
            return None
        raw = unquote(str(database_url)[len("sqlite:///"):])

    if not raw or raw == ":memory:" or raw.startswith("file::memory:"):
        return None
    p = Path(raw)
    if not p.is_absolute():
        base = root_dir or Path(__file__).resolve().parent
        p = (base / p).resolve()
    return p


def _is_temp_db_path(db_path: Path) -> bool:
    """Detect OS temporary paths or pytest temp filenames so tests stay clean."""
    tmp_root = Path(tempfile.gettempdir()).resolve()
    try:
        db_path.resolve().relative_to(tmp_root)
        return True
    except ValueError:
        pass
    name = db_path.name.lower()
    return name.startswith("test_") or name.endswith("_tmp.db")


def _backup_sqlite_file(db_path: Path, *, force_backup: bool = False) -> Path | None:
    """Checkpoint WAL if present and copy *db_path* to a timestamped .bak file."""
    if not db_path.exists():
        msg = f"Database file {db_path} does not exist yet; skipping backup."
        logger.info(msg)
        print(f"[migrate_v3] {msg}")
        return None
    if not force_backup and _is_temp_db_path(db_path):
        msg = f"Backup skipped for temporary database: {db_path}"
        logger.info(msg)
        print(f"[migrate_v3] {msg}")
        return None

    # Flush WAL frames into the main DB file before copying so the backup is complete
    chk_conn = sqlite3.connect(str(db_path))
    try:
        chk_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    finally:
        chk_conn.close()

    ts = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    backup_path = db_path.with_name(f"{db_path.stem}.bak.{ts}{db_path.suffix}")
    counter = 1
    while backup_path.exists():
        backup_path = db_path.with_name(f"{db_path.stem}.bak.{ts}_{counter}{db_path.suffix}")
        counter += 1

    shutil.copy2(db_path, backup_path)
    msg = f"Created pre-migration backup: {backup_path}"
    logger.info(msg)
    print(f"[migrate_v3] {msg}")
    return backup_path


def _table_exists(cursor: sqlite3.Cursor, table: str) -> bool:
    row = cursor.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
        (table,),
    ).fetchone()
    return row is not None


def _column_names(cursor: sqlite3.Cursor, table: str) -> set[str]:
    rows = cursor.execute(f'PRAGMA table_info("{table}")').fetchall()
    return {r[1] for r in rows}


def _slots_has_global_label_unique(cursor: sqlite3.Cursor) -> bool:
    """Return True if slots still has a standalone UNIQUE index on `label` alone."""
    indexes = cursor.execute('PRAGMA index_list("slots")').fetchall()
    for idx in indexes:
        idx_name = idx[1]
        is_unique = bool(idx[2])
        if not is_unique:
            continue
        cols = [c[2] for c in cursor.execute(f'PRAGMA index_info("{idx_name}")').fetchall()]
        if cols == ["label"]:
            return True
    return False


def _payments_has_unique_booking_id(cursor: sqlite3.Cursor) -> bool:
    """Return True if payments has a standalone UNIQUE index/constraint on `booking_id`."""
    indexes = cursor.execute('PRAGMA index_list("payments")').fetchall()
    for idx in indexes:
        idx_name = idx[1]
        is_unique = bool(idx[2])
        if not is_unique:
            continue
        cols = [c[2] for c in cursor.execute(f'PRAGMA index_info("{idx_name}")').fetchall()]
        if cols == ["booking_id"]:
            return True
    return False


def _ensure_admin_id(cursor: sqlite3.Cursor, now_iso: str) -> int:
    from backend.auth import get_admin_email, hash_password
    from backend.config import settings

    admin_email = get_admin_email()
    row = cursor.execute("SELECT id FROM users WHERE email = ?", (admin_email,)).fetchone()
    if row is not None:
        return int(row[0])

    row_any_admin = cursor.execute("SELECT id FROM users WHERE role = 'ADMIN' LIMIT 1").fetchone()
    if row_any_admin is not None:
        return int(row_any_admin[0])

    cursor.execute(
        "INSERT INTO users (name, email, password_hash, role, created_at) VALUES (?, ?, ?, 'ADMIN', ?)",
        ("Admin", admin_email, hash_password(settings.admin_password), now_iso),
    )
    return int(cursor.lastrowid)


def _ensure_managed_lot_listing(cursor: sqlite3.Cursor, admin_id: int, now_iso: str) -> int:
    from backend.config import settings

    row = cursor.execute("SELECT id FROM listings WHERE type = 'MANAGED_LOT' LIMIT 1").fetchone()
    if row is not None:
        return int(row[0])

    city = settings.demo_city or "Bengaluru"
    cursor.execute(
        """
        INSERT INTO listings (
            owner_id, type, title, description, locality, city, address_private,
            lat, lng, vehicle_types, price_per_hour, bike_price_per_hour, daily_cap,
            negotiable, auto_accept_price_per_hour, capacity, status, rejection_reason,
            approved_at, tz, availability_mode, available_from_utc, available_until_utc,
            min_booking_minutes, max_booking_minutes, created_at
        ) VALUES (?, 'MANAGED_LOT', ?, ?, ?, ?, ?, ?, ?, 'BOTH', 20, 10, 200, 0, NULL, 12,
                  'APPROVED', NULL, ?, ?, 'ALWAYS', ?, NULL, 30, 1440, ?)
        """,
        (
            admin_id,
            "SmartPark Central Lot",
            "Live camera-monitored 12-slot managed parking facility.",
            "MG Road",
            city,
            f"MG Road Central Parking Facility, {city}",
            float(settings.demo_center_lat),
            float(settings.demo_center_lng),
            now_iso,
            settings.display_tz,
            now_iso,
            now_iso,
        ),
    )
    return int(cursor.lastrowid)


def _create_new_v3_tables_and_indexes(cursor: sqlite3.Cursor) -> None:
    cursor.execute(
        """
        CREATE TABLE IF NOT EXISTS listings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            owner_id INTEGER NOT NULL REFERENCES users(id),
            type VARCHAR(11) NOT NULL DEFAULT 'PRIVATE',
            title VARCHAR(120) NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            locality VARCHAR(120) NOT NULL,
            city VARCHAR(80) NOT NULL,
            address_private VARCHAR(255) NOT NULL,
            lat FLOAT NOT NULL,
            lng FLOAT NOT NULL,
            vehicle_types VARCHAR(4) NOT NULL DEFAULT 'CAR',
            price_per_hour INTEGER NOT NULL,
            bike_price_per_hour INTEGER,
            daily_cap INTEGER,
            negotiable BOOLEAN NOT NULL DEFAULT 0,
            auto_accept_price_per_hour INTEGER,
            capacity INTEGER NOT NULL DEFAULT 1,
            status VARCHAR(8) NOT NULL DEFAULT 'PENDING',
            rejection_reason VARCHAR(512),
            approved_at DATETIME,
            tz VARCHAR(64) NOT NULL DEFAULT 'Asia/Kolkata',
            availability_mode VARCHAR(9) NOT NULL DEFAULT 'ALWAYS',
            available_from_utc DATETIME NOT NULL,
            available_until_utc DATETIME,
            min_booking_minutes INTEGER NOT NULL DEFAULT 30,
            max_booking_minutes INTEGER NOT NULL DEFAULT 1440,
            created_at DATETIME NOT NULL
        )
        """
    )
    cursor.execute("CREATE INDEX IF NOT EXISTS ix_listings_id ON listings (id)")
    cursor.execute("CREATE INDEX IF NOT EXISTS ix_listings_owner_id ON listings (owner_id)")
    cursor.execute(
        "CREATE INDEX IF NOT EXISTS ix_listings_status_coords ON listings (status, lat, lng)"
    )

    cursor.execute(
        """
        CREATE TABLE IF NOT EXISTS availability_rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            listing_id INTEGER NOT NULL REFERENCES listings(id),
            weekday INTEGER NOT NULL,
            start_time VARCHAR(5) NOT NULL,
            end_time VARCHAR(5) NOT NULL
        )
        """
    )
    cursor.execute("CREATE INDEX IF NOT EXISTS ix_availability_rules_id ON availability_rules (id)")
    cursor.execute(
        "CREATE INDEX IF NOT EXISTS ix_avail_rules_listing_wd ON availability_rules (listing_id, weekday)"
    )

    cursor.execute(
        """
        CREATE TABLE IF NOT EXISTS availability_windows (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            listing_id INTEGER NOT NULL REFERENCES listings(id),
            start_utc DATETIME NOT NULL,
            end_utc DATETIME NOT NULL,
            note VARCHAR(100)
        )
        """
    )
    cursor.execute("CREATE INDEX IF NOT EXISTS ix_availability_windows_id ON availability_windows (id)")
    cursor.execute(
        "CREATE INDEX IF NOT EXISTS ix_avail_win_listing_span ON availability_windows (listing_id, start_utc, end_utc)"
    )

    cursor.execute(
        """
        CREATE TABLE IF NOT EXISTS availability_blocks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            listing_id INTEGER NOT NULL REFERENCES listings(id),
            start_utc DATETIME NOT NULL,
            end_utc DATETIME NOT NULL,
            reason VARCHAR(100)
        )
        """
    )
    cursor.execute("CREATE INDEX IF NOT EXISTS ix_availability_blocks_id ON availability_blocks (id)")
    cursor.execute(
        "CREATE INDEX IF NOT EXISTS ix_avail_blk_listing_span ON availability_blocks (listing_id, start_utc, end_utc)"
    )

    cursor.execute(
        """
        CREATE TABLE IF NOT EXISTS negotiations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            listing_id INTEGER NOT NULL REFERENCES listings(id),
            renter_id INTEGER NOT NULL REFERENCES users(id),
            owner_id INTEGER NOT NULL REFERENCES users(id),
            vehicle_type VARCHAR(4) NOT NULL,
            vehicle_number VARCHAR(32) NOT NULL,
            start_utc DATETIME NOT NULL,
            end_utc DATETIME NOT NULL,
            list_price_snapshot INTEGER NOT NULL,
            current_price INTEGER NOT NULL,
            status VARCHAR(11) NOT NULL DEFAULT 'OPEN',
            turn VARCHAR(6) NOT NULL DEFAULT 'OWNER',
            renter_offers_used INTEGER NOT NULL DEFAULT 1,
            owner_counters_used INTEGER NOT NULL DEFAULT 0,
            expires_at DATETIME NOT NULL,
            booking_id INTEGER REFERENCES bookings(id),
            renter_seen_event_id INTEGER NOT NULL DEFAULT 0,
            owner_seen_event_id INTEGER NOT NULL DEFAULT 0,
            created_at DATETIME NOT NULL,
            updated_at DATETIME NOT NULL
        )
        """
    )
    cursor.execute("CREATE INDEX IF NOT EXISTS ix_negotiations_id ON negotiations (id)")
    cursor.execute(
        "CREATE INDEX IF NOT EXISTS ix_neg_listing_renter ON negotiations (listing_id, renter_id, status)"
    )
    cursor.execute(
        "CREATE INDEX IF NOT EXISTS ix_neg_owner_status ON negotiations (owner_id, status, expires_at)"
    )

    cursor.execute(
        """
        CREATE TABLE IF NOT EXISTS negotiation_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            negotiation_id INTEGER NOT NULL REFERENCES negotiations(id),
            actor_id INTEGER REFERENCES users(id),
            actor_role VARCHAR(6) NOT NULL,
            kind VARCHAR(8) NOT NULL,
            price_per_hour INTEGER,
            note VARCHAR(200),
            created_at DATETIME NOT NULL
        )
        """
    )
    cursor.execute("CREATE INDEX IF NOT EXISTS ix_negotiation_events_id ON negotiation_events (id)")
    cursor.execute(
        "CREATE INDEX IF NOT EXISTS ix_negotiation_events_neg_id ON negotiation_events (negotiation_id)"
    )


def migrate_connection(
    dbapi_conn: Any,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """
    Run the idempotent V3 + Amendment A migration on an open sqlite3 connection.

    Ensures PRAGMA foreign_keys=OFF executes OUTSIDE any transaction before
    BEGIN, performs all DDL and backfills inside ONE transaction, restores
    PRAGMA foreign_keys=ON, and validates PRAGMA foreign_key_check & integrity_check.
    """
    ref_now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_iso = ref_now.strftime("%Y-%m-%d %H:%M:%S.%f")

    prev_iso = getattr(dbapi_conn, "isolation_level", "")
    # Roll back any implicit transaction if one was open
    if getattr(dbapi_conn, "in_transaction", False):
        dbapi_conn.rollback()
    dbapi_conn.isolation_level = None

    cursor = dbapi_conn.cursor()
    summary: dict[str, Any] = {
        "slots_rebuilt": False,
        "bookings_backfilled": 0,
        "payments_backfilled": 0,
        "managed_lot_id": None,
    }
    try:
        # PRAGMA foreign_keys=OFF MUST execute OUTSIDE a transaction in SQLite
        assert not dbapi_conn.in_transaction, "Expected autocommit before PRAGMA foreign_keys=OFF"
        cursor.execute("PRAGMA busy_timeout=10000")
        cursor.execute("PRAGMA foreign_keys=OFF")

        cursor.execute("BEGIN")
        try:
            # Ensure core v1 tables exist if called on an empty database
            if not _table_exists(cursor, "users"):
                from backend.database import Base
                import backend.models  # noqa: F401
                cursor.execute("COMMIT")
                cursor.execute("PRAGMA foreign_keys=ON")
                # Let callers on blank DB create fresh V3 tables first
                raise RuntimeError("Cannot migrate an uninitialized database with no users table.")

            _create_new_v3_tables_and_indexes(cursor)

            # Backfill missing Amendment A columns on `listings` if an older schema existed
            listing_cols = _column_names(cursor, "listings")
            listing_alters = [
                ("approved_at", "ALTER TABLE listings ADD COLUMN approved_at DATETIME"),
                ("availability_mode", "ALTER TABLE listings ADD COLUMN availability_mode VARCHAR(9) NOT NULL DEFAULT 'ALWAYS'"),
                ("available_from_utc", f"ALTER TABLE listings ADD COLUMN available_from_utc DATETIME NOT NULL DEFAULT '{now_iso}'"),
                ("available_until_utc", "ALTER TABLE listings ADD COLUMN available_until_utc DATETIME"),
                ("min_booking_minutes", "ALTER TABLE listings ADD COLUMN min_booking_minutes INTEGER NOT NULL DEFAULT 30"),
                ("max_booking_minutes", "ALTER TABLE listings ADD COLUMN max_booking_minutes INTEGER NOT NULL DEFAULT 1440"),
            ]
            for col_name, ddl in listing_alters:
                if col_name not in listing_cols:
                    cursor.execute(ddl)

            admin_id = _ensure_admin_id(cursor, now_iso)
            managed_lot_id = _ensure_managed_lot_listing(cursor, admin_id, now_iso)
            summary["managed_lot_id"] = managed_lot_id

            # Rebuild slots table when migrating from v1 (missing listing_id or global UNIQUE(label))
            slot_cols = _column_names(cursor, "slots")
            needs_slot_rebuild = ("listing_id" not in slot_cols) or _slots_has_global_label_unique(cursor)
            if needs_slot_rebuild:
                cursor.execute(
                    """
                    CREATE TABLE slots_v3 (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        listing_id INTEGER REFERENCES listings(id),
                        label VARCHAR(16) NOT NULL,
                        zone VARCHAR(8) NOT NULL,
                        roi_json TEXT,
                        is_maintenance BOOLEAN NOT NULL DEFAULT 0,
                        cv_occupied BOOLEAN NOT NULL DEFAULT 0,
                        cv_updated_at DATETIME,
                        CONSTRAINT uq_slots_listing_label UNIQUE (listing_id, label)
                    )
                    """
                )
                if "listing_id" in slot_cols:
                    cursor.execute(
                        """
                        INSERT INTO slots_v3 (id, listing_id, label, zone, roi_json, is_maintenance, cv_occupied, cv_updated_at)
                        SELECT id, COALESCE(listing_id, ?), label, zone, roi_json, is_maintenance, cv_occupied, cv_updated_at
                        FROM slots
                        """,
                        (managed_lot_id,),
                    )
                else:
                    cursor.execute(
                        """
                        INSERT INTO slots_v3 (id, listing_id, label, zone, roi_json, is_maintenance, cv_occupied, cv_updated_at)
                        SELECT id, ?, label, zone, roi_json, is_maintenance, cv_occupied, cv_updated_at
                        FROM slots
                        """,
                        (managed_lot_id,),
                    )
                cursor.execute("DROP TABLE slots")
                cursor.execute("ALTER TABLE slots_v3 RENAME TO slots")
                cursor.execute("CREATE INDEX IF NOT EXISTS ix_slots_id ON slots (id)")
                cursor.execute("CREATE INDEX IF NOT EXISTS ix_slots_listing_id ON slots (listing_id)")
                cursor.execute("CREATE INDEX IF NOT EXISTS ix_slots_label ON slots (label)")
                summary["slots_rebuilt"] = True
            else:
                cursor.execute(
                    "UPDATE slots SET listing_id = ? WHERE listing_id IS NULL",
                    (managed_lot_id,),
                )

            # Backfill bookings V3 columns
            booking_cols = _column_names(cursor, "bookings")
            booking_alters = [
                ("listing_id", "ALTER TABLE bookings ADD COLUMN listing_id INTEGER REFERENCES listings(id)"),
                ("rate_snapshot", "ALTER TABLE bookings ADD COLUMN rate_snapshot INTEGER"),
                ("daily_cap_snapshot", "ALTER TABLE bookings ADD COLUMN daily_cap_snapshot INTEGER"),
                ("commission_pct_snapshot", "ALTER TABLE bookings ADD COLUMN commission_pct_snapshot INTEGER"),
                ("negotiation_id", "ALTER TABLE bookings ADD COLUMN negotiation_id INTEGER"),
            ]
            for col_name, ddl in booking_alters:
                if col_name not in booking_cols:
                    cursor.execute(ddl)
            cursor.execute("CREATE INDEX IF NOT EXISTS ix_bookings_listing_id ON bookings (listing_id)")
            cursor.execute(
                "CREATE INDEX IF NOT EXISTS ix_bookings_slot_window ON bookings (slot_id, status, start_time, end_time)"
            )
            cursor.execute(
                """
                UPDATE bookings
                SET listing_id = (SELECT slots.listing_id FROM slots WHERE slots.id = bookings.slot_id)
                WHERE listing_id IS NULL
                """
            )
            summary["bookings_backfilled"] = cursor.rowcount

            # Backfill payments V3 columns (MANAGED_LOT: platform_fee=0, owner_earning=total)
            payment_cols = _column_names(cursor, "payments")
            if "platform_fee" not in payment_cols:
                cursor.execute("ALTER TABLE payments ADD COLUMN platform_fee INTEGER NOT NULL DEFAULT 0")
            if "owner_earning" not in payment_cols:
                cursor.execute("ALTER TABLE payments ADD COLUMN owner_earning INTEGER NOT NULL DEFAULT 0")

            cursor.execute(
                """
                UPDATE payments
                SET platform_fee = 0,
                    owner_earning = CAST(ROUND(amount) AS INTEGER)
                WHERE platform_fee = 0 AND owner_earning = 0 AND amount > 0
                """
            )
            summary["payments_backfilled"] = cursor.rowcount

            if not _payments_has_unique_booking_id(cursor):
                dup_rows = cursor.execute(
                    """
                    SELECT booking_id, COUNT(*)
                    FROM payments
                    GROUP BY booking_id
                    HAVING COUNT(*) > 1
                    LIMIT 5
                    """
                ).fetchall()
                if dup_rows:
                    raise RuntimeError(
                        "Cannot add UNIQUE index on payments.booking_id; "
                        f"duplicate booking_id rows found: {dup_rows}"
                    )
                cursor.execute(
                    "CREATE UNIQUE INDEX IF NOT EXISTS uq_payments_booking_id "
                    "ON payments (booking_id)"
                )
            summary["payments_unique_index"] = _payments_has_unique_booking_id(cursor)

            cursor.execute("COMMIT")
        except Exception:
            if dbapi_conn.in_transaction:
                cursor.execute("ROLLBACK")
            raise

        # Re-enable foreign keys and verify referential + structural integrity
        cursor.execute("PRAGMA foreign_keys=ON")
        fk_rows = cursor.execute("PRAGMA foreign_key_check").fetchall()
        if fk_rows:
            raise RuntimeError(f"PRAGMA foreign_key_check reported violations: {fk_rows}")

        integ_rows = cursor.execute("PRAGMA integrity_check").fetchall()
        if integ_rows != [("ok",)]:
            raise RuntimeError(f"PRAGMA integrity_check failed: {integ_rows}")

        return summary
    finally:
        cursor.close()
        try:
            dbapi_conn.isolation_level = prev_iso
        except Exception:
            pass


def _inspect_migration_state(cursor: sqlite3.Cursor) -> str:
    """Return 'fresh', 'needs_migration', or 'already_v3'."""
    if not _table_exists(cursor, "users"):
        return "fresh"

    required_tables = (
        "listings",
        "availability_rules",
        "availability_windows",
        "availability_blocks",
        "negotiations",
        "negotiation_events",
        "slots",
        "bookings",
        "payments",
    )
    for tbl in required_tables:
        if not _table_exists(cursor, tbl):
            return "needs_migration"

    listing_cols = _column_names(cursor, "listings")
    for col in (
        "approved_at",
        "availability_mode",
        "available_from_utc",
        "available_until_utc",
        "min_booking_minutes",
        "max_booking_minutes",
    ):
        if col not in listing_cols:
            return "needs_migration"

    slot_cols = _column_names(cursor, "slots")
    if "listing_id" not in slot_cols or _slots_has_global_label_unique(cursor):
        return "needs_migration"

    booking_cols = _column_names(cursor, "bookings")
    for col in (
        "listing_id",
        "rate_snapshot",
        "daily_cap_snapshot",
        "commission_pct_snapshot",
        "negotiation_id",
    ):
        if col not in booking_cols:
            return "needs_migration"

    payment_cols = _column_names(cursor, "payments")
    if (
        "platform_fee" not in payment_cols
        or "owner_earning" not in payment_cols
        or not _payments_has_unique_booking_id(cursor)
    ):
        return "needs_migration"

    if cursor.execute("SELECT 1 FROM listings WHERE type = 'MANAGED_LOT' LIMIT 1").fetchone() is None:
        # Only require managed lot backfill if slots/bookings already exist or listings missing
        if cursor.execute("SELECT 1 FROM slots LIMIT 1").fetchone() is not None:
            return "needs_migration"

    if cursor.execute("SELECT 1 FROM slots WHERE listing_id IS NULL LIMIT 1").fetchone() is not None:
        return "needs_migration"

    if cursor.execute("SELECT 1 FROM bookings WHERE listing_id IS NULL LIMIT 1").fetchone() is not None:
        return "needs_migration"

    if (
        cursor.execute(
            "SELECT 1 FROM payments WHERE platform_fee = 0 AND owner_earning = 0 AND amount > 0 LIMIT 1"
        ).fetchone()
        is not None
    ):
        return "needs_migration"

    return "already_v3"


def migrate_database(
    database_url: str | None = None,
    *,
    force_backup: bool = False,
    now: datetime | None = None,
) -> dict[str, Any]:
    """Run migrate_v3 on *database_url* (default settings.database_url)."""
    from backend.config import settings

    target_url = database_url or settings.database_url
    root_dir = Path(__file__).resolve().parent
    db_file = _resolve_sqlite_file(target_url, root_dir=root_dir)
    if db_file is None:
        raise ValueError(f"migrate_v3 requires a file-backed sqlite:/// URL (got: {target_url})")

    state = "fresh"
    if db_file.exists():
        probe = sqlite3.connect(str(db_file))
        try:
            cur = probe.cursor()
            state = _inspect_migration_state(cur)
            cur.close()
        finally:
            probe.close()

    backup_path: Path | None = None
    if state == "needs_migration" or force_backup:
        backup_path = _backup_sqlite_file(db_file, force_backup=force_backup)

    if state == "fresh":
        from sqlalchemy import create_engine
        from backend.database import Base
        import backend.models  # noqa: F401

        init_engine = create_engine(target_url, connect_args={"check_same_thread": False})
        try:
            Base.metadata.create_all(bind=init_engine)
        finally:
            init_engine.dispose()

    conn = sqlite3.connect(str(db_file))
    try:
        summary = migrate_connection(conn, now=now)
        summary["prior_state"] = state
        summary["backup_path"] = str(backup_path) if backup_path else None
        summary["database_path"] = str(db_file)
        return summary
    finally:
        conn.close()


def ensure_v3_migrated(
    target_engine: Any,
    *,
    now: datetime | None = None,
) -> dict[str, Any]:
    """
    Automatic backend startup migration check:
      - Fresh DB: skips migration and lets create_all() build V3 tables cleanly.
      - Old v1 DB: backs up non-temp DB (first real migration only) & runs migrate_connection().
      - Already-migrated DB: logs schema already at V3 and does not create another backup.
    """
    url_str = str(target_engine.url)
    root_dir = Path(__file__).resolve().parent
    db_file = _resolve_sqlite_file(url_str, root_dir=root_dir)

    if db_file is not None and not db_file.exists():
        logger.info("Fresh database (%s); V3 schema will be created cleanly on startup.", db_file)
        return {"status": "fresh", "database_path": str(db_file), "backup_path": None}

    if db_file is not None:
        url_str = f"sqlite:///{db_file.as_posix()}"
        probe = sqlite3.connect(str(db_file))
        try:
            cur = probe.cursor()
            state = _inspect_migration_state(cur)
            cur.close()
        finally:
            probe.close()

        if state == "fresh":
            logger.info("Fresh database (%s); V3 schema will be created cleanly on startup.", db_file)
            return {"status": "fresh", "database_path": str(db_file), "backup_path": None}

        if state == "already_v3":
            logger.info("Database schema already at V3 (%s); skipping migration.", db_file)
            return {"status": "already_v3", "database_path": str(db_file), "backup_path": None}

        logger.info("Legacy database detected at %s; running automatic V3 migration...", db_file)
        target_engine.dispose()
        summary = migrate_database(url_str, force_backup=False, now=now)
        logger.info(
            "Migrated v1 database to V3 cleanly (slots_rebuilt=%s, bookings_backfilled=%s, payments_backfilled=%s, backup=%s).",
            summary["slots_rebuilt"],
            summary["bookings_backfilled"],
            summary["payments_backfilled"],
            summary.get("backup_path"),
        )
        return {"status": "migrated", **summary}

    # Fallback for :memory: engine
    raw_conn = target_engine.raw_connection()
    try:
        cur = raw_conn.cursor()
        state = _inspect_migration_state(cur)
        cur.close()
        if state == "fresh":
            logger.info("Fresh in-memory database; initializing V3 schema cleanly.")
            return {"status": "fresh", "backup_path": None}
        if state == "already_v3":
            logger.info("In-memory database schema already at V3.")
            return {"status": "already_v3", "backup_path": None}
        summary = migrate_connection(raw_conn, now=now)
        return {"status": "migrated", "backup_path": None, **summary}
    finally:
        raw_conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Migrate SmartPark v1 SQLite database to V3 + Amendment A.")
    parser.add_argument(
        "--database-url",
        default=None,
        help="Target sqlite:/// URL (defaults to DATABASE_URL from env / .env).",
    )
    args = parser.parse_args()
    result = migrate_database(args.database_url)
    print(f"[migrate_v3] Migration completed cleanly: {result}")


if __name__ == "__main__":
    main()
