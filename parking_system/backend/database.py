"""SQLAlchemy engine, session factory, declarative base, and SQLite write-lock helpers (SPEC V3 §2c)."""
from __future__ import annotations

import threading
from contextlib import contextmanager
from typing import Iterator

from sqlalchemy import create_engine, event
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from backend.config import settings

engine = create_engine(
    settings.database_url,
    connect_args={"check_same_thread": False},  # required for SQLite + threads
    echo=False,
)

# Thread-local flag consumed by the SQLAlchemy SQLite "begin" event hook so
# write-critical transactions (booking creation, negotiation acceptance) acquire
# a SQLite RESERVED lock up front via BEGIN IMMEDIATE.
_tx_local = threading.local()


@event.listens_for(engine, "connect")
def _set_sqlite_pragmas(dbapi_connection, connection_record) -> None:
    """
    Configure SQLite WAL mode, busy_timeout, and foreign keys.

    Default driver isolation remains '' (DML autobegin only) so read-only
    queries like session.refresh() do not hold stale read snapshots across
    sessions. When begin_immediate() runs, the SQLAlchemy 'begin' hook switches
    isolation_level=None on the connection and emits an explicit BEGIN IMMEDIATE.
    """
    cursor = dbapi_connection.cursor()
    cursor.execute("PRAGMA busy_timeout=10000")
    cursor.execute("PRAGMA journal_mode=WAL")
    cursor.execute("PRAGMA synchronous=NORMAL")
    cursor.execute("PRAGMA foreign_keys=ON")
    cursor.close()


@event.listens_for(engine, "begin")
def _emit_sqlite_begin(conn) -> None:
    """Emit BEGIN IMMEDIATE via driver isolation_level=None when requested."""
    if getattr(_tx_local, "immediate", False):
        conn.connection.dbapi_connection.isolation_level = None
        conn.exec_driver_sql("BEGIN IMMEDIATE")
        conn.info["_used_immediate"] = True


class Base(DeclarativeBase):
    pass


SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)


@contextmanager
def begin_immediate(db: Session) -> Iterator[Session]:
    """
    Acquire a SQLite RESERVED write lock immediately via BEGIN IMMEDIATE on *db*.

    Closes any prior read-only snapshot transaction started earlier in the
    request (such as FastAPI's get_current_user) before acquiring the lock so
    competing writers serialize cleanly instead of racing on DEFERRED reads.
    """
    if db.in_transaction():
        if db.new or db.dirty or db.deleted:
            db.flush()
        db.commit()

    prev_flag = getattr(_tx_local, "immediate", False)
    _tx_local.immediate = True
    try:
        db.begin()
        conn = db.connection()
    except Exception:
        _tx_local.immediate = prev_flag
        raise
    _tx_local.immediate = prev_flag

    try:
        yield db
        db.commit()
    except Exception:
        if db.in_transaction():
            db.rollback()
        raise
    finally:
        # Restore standard driver isolation when returning connection to pool
        try:
            raw_conn = conn.connection.dbapi_connection
            if raw_conn is not None and not raw_conn.in_transaction:
                raw_conn.isolation_level = ""
            conn.info.pop("_used_immediate", None)
        except Exception:
            pass


def reset_database_schema(target_engine=None) -> None:
    """Drop and recreate all ORM tables safely even across mutual FKs on SQLite."""
    eng = target_engine or engine
    with eng.connect().execution_options(isolation_level="AUTOCOMMIT") as conn:
        if eng.dialect.name == "sqlite":
            conn.exec_driver_sql("PRAGMA foreign_keys=OFF")
        try:
            Base.metadata.drop_all(bind=conn)
            Base.metadata.create_all(bind=conn)
        finally:
            if eng.dialect.name == "sqlite":
                conn.exec_driver_sql("PRAGMA foreign_keys=ON")


def get_db():
    """FastAPI dependency: provide a SQLAlchemy session and close it on exit."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
