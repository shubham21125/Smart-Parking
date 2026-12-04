"""
Background vision worker thread (spec §8).

Reads frames from the configured source, runs the slot detector, updates
slot.cv_occupied in the database, and stores the latest annotated JPEG in
shared memory for the /vision/frame.jpg endpoint.

Thread safety: a single threading.Lock protects the shared _state dict.
Error handling: any per-frame exception is caught; the thread retries with
exponential back-off and sets status = "camera_offline".  The FastAPI
process never crashes due to vision errors.
"""
from __future__ import annotations

import json
import logging
import threading
import time
from datetime import datetime, timezone
from typing import Union

import cv2
import numpy as np

logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# Shared in-memory state (written by worker, read by FastAPI endpoints)
# ---------------------------------------------------------------------------

_lock = threading.Lock()
_state: dict = {
    "jpeg": None,           # bytes | None — latest annotated JPEG
    "status": "starting",   # "starting" | "online" | "camera offline"
    "last_update": None,    # datetime | None
    "free_slots": 0,
    "total_slots": 0,
    "source": "unknown",
}


def get_latest_jpeg() -> bytes | None:
    """Return the most recently captured annotated JPEG, or None."""
    with _lock:
        return _state["jpeg"]


def get_vision_status() -> dict:
    """Return a snapshot of the current vision-worker status."""
    with _lock:
        return dict(_state)


def _store_jpeg(jpeg: bytes, free: int, total: int, source: str) -> None:
    with _lock:
        _state["jpeg"] = jpeg
        _state["status"] = "online"
        _state["last_update"] = datetime.now(timezone.utc)
        _state["free_slots"] = free
        _state["total_slots"] = total
        _state["source"] = source


def _set_offline(source: str) -> None:
    with _lock:
        _state["status"] = "camera offline"
        _state["source"] = source


# ---------------------------------------------------------------------------
# Worker class
# ---------------------------------------------------------------------------

class VisionWorker:
    """Daemon thread that continuously captures and processes video frames."""

    def __init__(self, interval: int = 3) -> None:
        self._interval = interval
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        """Start the worker daemon thread."""
        self._thread = threading.Thread(
            target=self._run, daemon=True, name="vision-worker"
        )
        self._thread.start()
        logger.info("Vision worker started (interval=%ds).", self._interval)

    def stop(self) -> None:
        """Signal the worker to stop and wait (up to 10 s)."""
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=10)
        logger.info("Vision worker stopped.")

    # ------------------------------------------------------------------
    # Routing
    # ------------------------------------------------------------------

    def _run(self) -> None:
        from backend.config import settings

        source = settings.video_source
        logger.info("Vision source: %s", source)

        if source == "synthetic":
            self._run_synthetic(source)
        elif source == "webcam":
            self._run_capture(0, source)
        else:
            self._run_capture(source, source)

    # ------------------------------------------------------------------
    # Synthetic source loop
    # ------------------------------------------------------------------

    def _run_synthetic(self, label: str) -> None:
        from vision.synthetic_lot import SyntheticLot

        lot = SyntheticLot(seed=42)
        slot_configs = self._load_slot_configs()
        last_hist = [time.monotonic()]
        backoff = 1.0

        while not self._stop.is_set():
            try:
                frame, _gt = lot.get_frame()
                self._process(frame, slot_configs, last_hist, label)
                backoff = 1.0
            except Exception as exc:
                logger.error("Synthetic worker error: %s", exc, exc_info=True)
                _set_offline(label)
                self._stop.wait(timeout=min(backoff, 30))
                backoff = min(backoff * 2, 30)
                continue

            self._stop.wait(timeout=self._interval)

    # ------------------------------------------------------------------
    # Webcam / file source loop
    # ------------------------------------------------------------------

    def _run_capture(self, src: Union[int, str], label: str) -> None:
        backoff = 1.0
        last_hist = [time.monotonic()]

        while not self._stop.is_set():
            cap = cv2.VideoCapture(src)
            if not cap.isOpened():
                logger.warning("Cannot open source %s; retrying in %ds.", src, int(backoff))
                _set_offline(label)
                self._stop.wait(timeout=backoff)
                backoff = min(backoff * 2, 30)
                continue

            slot_configs = self._load_slot_configs()
            backoff = 1.0

            while not self._stop.is_set():
                ok, frame = cap.read()
                if not ok:
                    logger.warning("Frame read failed for source %s.", src)
                    _set_offline(label)
                    break
                try:
                    self._process(frame, slot_configs, last_hist, label)
                except Exception as exc:
                    logger.error("Capture worker error: %s", exc, exc_info=True)
                    _set_offline(label)

                self._stop.wait(timeout=self._interval)

            cap.release()
            if not self._stop.is_set():
                self._stop.wait(timeout=backoff)
                backoff = min(backoff * 2, 30)

    # ------------------------------------------------------------------
    # Core processing
    # ------------------------------------------------------------------

    def _load_slot_configs(self) -> list[dict]:
        """Load slot ROI configs from the database (managed lot slots only)."""
        from sqlalchemy import or_
        from backend.database import SessionLocal
        from backend.models import Listing, ListingType, Slot

        db = SessionLocal()
        try:
            slots = (
                db.query(Slot)
                .outerjoin(Listing, Slot.listing_id == Listing.id)
                .filter(
                    Slot.roi_json.is_not(None),
                    or_(Slot.listing_id.is_(None), Listing.type == ListingType.MANAGED_LOT),
                )
                .all()
            )
            configs = []
            for s in slots:
                if s.roi_json:
                    configs.append(
                        {
                            "label": s.label,
                            "zone": s.zone,
                            "roi": json.loads(s.roi_json),
                        }
                    )
            return configs
        finally:
            db.close()

    def _process(
        self,
        frame: np.ndarray,
        slot_configs: list[dict],
        last_hist: list[float],
        source: str,
    ) -> None:
        """Run detection, update managed-lot DB slots, encode JPEG, store in shared state."""
        from sqlalchemy import or_
        from vision.detector import detect_slots
        from backend.config import settings
        from backend.database import SessionLocal
        from backend.models import Listing, ListingType, OccupancyHistory, Slot

        detections, annotated = detect_slots(
            frame, slot_configs, threshold=settings.detection_threshold
        )

        now = datetime.now(timezone.utc)
        total = len(slot_configs)
        free = 0

        db = SessionLocal()
        try:
            managed_slots = (
                db.query(Slot)
                .outerjoin(Listing, Slot.listing_id == Listing.id)
                .filter(
                    Slot.roi_json.is_not(None),
                    or_(Slot.listing_id.is_(None), Listing.type == ListingType.MANAGED_LOT),
                )
                .all()
            )
            for slot in managed_slots:
                occ = detections.get(slot.label, False)
                slot.cv_occupied = occ
                slot.cv_updated_at = now
                if not occ:
                    free += 1

            # Append occupancy history every 60 seconds
            if time.monotonic() - last_hist[0] >= 60:
                db.add(
                    OccupancyHistory(
                        timestamp=now,
                        total_slots=total,
                        occupied_slots=total - free,
                    )
                )
                last_hist[0] = time.monotonic()

            db.commit()
        except Exception:
            db.rollback()
            raise
        finally:
            db.close()

        ok, buf = cv2.imencode(".jpg", annotated, [cv2.IMWRITE_JPEG_QUALITY, 85])
        if ok:
            _store_jpeg(buf.tobytes(), free, total, source)
