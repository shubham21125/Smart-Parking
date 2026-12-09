"""
FastAPI application entry-point (spec §3).

Layer 1: /vision/frame.jpg, /vision/status, /slots, /health
Layer 2: /auth/register, /auth/login, /auth/me, /bookings, DELETE /bookings/{id}
Layer 3: /bookings/{id}/qr.png, /gate/entry, /gate/logs
Layer 4: /gate/exit, /payments/pay, /payments/{id}/receipt, /bookings/{id}/receipt.pdf
Layer 5: /admin/analytics, /admin/slots, PATCH /admin/slots/{id}, /admin/bookings,
         /admin/payments, /admin/gate-logs, /admin/csv-export
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import Depends, FastAPI, HTTPException, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from sqlalchemy.orm import Session

from backend.auth import ensure_admin_seeded
from backend.config import settings
from backend.database import Base, SessionLocal, engine, get_db
from backend.routers.admin import router as admin_router
from backend.routers.auth import router as auth_router
from backend.routers.bookings import router as bookings_router
from backend.routers.config_public import router as config_public_router
from backend.routers.gate import router as gate_router
from backend.routers.listings import router as listings_router
from backend.routers.negotiations import router as negotiations_router
from backend.routers.payments import router as payments_router
from backend.schemas import SlotOut, VisionStatusOut
from backend.services.analytics import ensure_slots_seeded, list_slots_with_status
from backend.services.booking import expire_stale_bookings
from backend.services.negotiation import expire_stale_negotiations
from migrate_v3 import ensure_v3_migrated
from vision.worker import VisionWorker, get_latest_jpeg, get_vision_status

logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

_EXPIRY_INTERVAL_SECONDS = 30


# ---------------------------------------------------------------------------
# Startup helpers
# ---------------------------------------------------------------------------

def _init_slots() -> None:
    """Populate the slots table on first run via shared ensure_slots_seeded."""
    db = SessionLocal()
    try:
        slots = ensure_slots_seeded(db)
        logger.info("Slots ready (%d total).", len(slots))
    finally:
        db.close()


def _init_admin() -> None:
    """Seed the ADMIN account from .env if missing."""
    db = SessionLocal()
    try:
        admin = ensure_admin_seeded(db)
        logger.info("Admin account ready: %s", admin.email)
    finally:
        db.close()


async def _periodic_expiry_task() -> None:
    """Background task: mark stale RESERVED bookings EXPIRED every 30 s (§7.2)."""
    while True:
        await asyncio.sleep(_EXPIRY_INTERVAL_SECONDS)
        db = SessionLocal()
        try:
            expired = expire_stale_bookings(db)
            if expired:
                logger.info("Periodic expiry marked %d booking(s) EXPIRED.", expired)
            expired_negs = expire_stale_negotiations(db)
            if expired_negs:
                logger.info("Periodic expiry marked %d negotiation(s) EXPIRED.", expired_negs)
        except Exception as exc:
            logger.error("Periodic expiry error: %s", exc, exc_info=True)
        finally:
            db.close()


# ---------------------------------------------------------------------------
# Application lifespan (startup / shutdown)
# ---------------------------------------------------------------------------

_worker: VisionWorker | None = None


@asynccontextmanager
async def lifespan(app: FastAPI):  # type: ignore[type-arg]
    global _worker

    ensure_v3_migrated(engine)
    Base.metadata.create_all(bind=engine)
    logger.info("Database tables ready.")

    _init_slots()
    _init_admin()

    _worker = VisionWorker(interval=settings.vision_interval)
    _worker.start()

    expiry_task = asyncio.create_task(_periodic_expiry_task())

    yield

    expiry_task.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await expiry_task

    if _worker:
        _worker.stop()


# ---------------------------------------------------------------------------
# FastAPI app
# ---------------------------------------------------------------------------

app = FastAPI(
    title="Smart Parking API",
    version="1.0.0",
    description="Real-Time Vehicle Parking Management System — backend API.",
    lifespan=lifespan,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

app.include_router(config_public_router)
app.include_router(auth_router)
app.include_router(listings_router)
app.include_router(negotiations_router)
app.include_router(bookings_router)
app.include_router(gate_router)
app.include_router(payments_router)
app.include_router(admin_router)


# ---------------------------------------------------------------------------
# Vision endpoints
# ---------------------------------------------------------------------------

@app.get("/vision/frame.jpg", tags=["vision"], summary="Latest annotated parking-lot JPEG")
def vision_frame() -> Response:
    """Return the most recent annotated JPEG produced by the vision worker."""
    jpeg = get_latest_jpeg()
    if jpeg is None:
        raise HTTPException(status_code=503, detail="Vision feed not ready yet.")
    return Response(content=jpeg, media_type="image/jpeg")


@app.get(
    "/vision/status",
    response_model=VisionStatusOut,
    tags=["vision"],
    summary="Vision worker health and slot counts",
)
def vision_status() -> dict[str, Any]:
    """Return the vision-worker operational status."""
    s = get_vision_status()
    return {
        "status": s["status"],
        "last_update": s.get("last_update"),
        "free_slots": s["free_slots"],
        "total_slots": s["total_slots"],
        "source": s["source"],
    }


# ---------------------------------------------------------------------------
# Slots endpoint
# ---------------------------------------------------------------------------

@app.get(
    "/slots",
    response_model=list[SlotOut],
    tags=["slots"],
    summary="All slots with computed display status and upcoming booked windows",
)
def list_slots(db: Session = Depends(get_db)) -> list[SlotOut]:
    """List every slot with canonical get_slot_status and upcoming booked windows."""
    return list_slots_with_status(db)


# ---------------------------------------------------------------------------
# Health check
# ---------------------------------------------------------------------------

@app.get("/health", tags=["meta"], summary="Liveness probe")
def health() -> dict[str, str]:
    """Always returns 200 OK while the process is alive."""
    return {"status": "ok"}


# ---------------------------------------------------------------------------
# Built web frontend static mount (must remain last, after all API routes)
# ---------------------------------------------------------------------------

_WEB_DIST_DIR = Path(__file__).resolve().parent.parent / "web" / "dist"
if _WEB_DIST_DIR.is_dir():
    app.mount("/", StaticFiles(directory=str(_WEB_DIST_DIR), html=True), name="web")
else:
    logger.info("Web bundle directory not found at %s; skipping static mount.", _WEB_DIST_DIR)
