"""
tests/test_vision.py — Layer 1 acceptance tests (spec §11 L1).

Checks:
  (a) Synthetic video runs without error
  (b) Detector accuracy >= 95 % over 100 frames x 12 slots = 1 200 slot-frames
  (c) GET /vision/frame.jpg returns a valid annotated JPEG
  (d) Killing / erroring the source does not crash the API and sets "camera offline"
  (e) GET /vision/status returns all required fields
  (f) GET /slots uses get_slot_status (all 4 precedence cases exercised)
"""
from __future__ import annotations

import io
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import MagicMock

import numpy as np
import pytest
from fastapi.testclient import TestClient
from PIL import Image


# ---------------------------------------------------------------------------
# App-level fixture (module scope = one lifespan for all tests)
# ---------------------------------------------------------------------------

@pytest.fixture(scope="module")
def client():
    """
    Start the FastAPI app (runs the lifespan -> creates DB + starts worker).
    Waits up to 10 s for the vision worker to produce its first JPEG.
    """
    from backend.database import engine
    from backend.main import app

    with TestClient(app, raise_server_exceptions=False) as c:
        for _ in range(20):
            r = c.get("/vision/frame.jpg")
            if r.status_code == 200:
                break
            time.sleep(0.5)
        yield c

    # Dispose pooled connections so Windows releases SQLite WAL files
    engine.dispose()
    root = Path(__file__).parent.parent
    for suffix in ("", "-wal", "-shm"):
        db_file = root / f"test_parking.db{suffix}"
        if db_file.exists():
            db_file.unlink()


# ===========================================================================
# (a) Synthetic lot runs without error
# ===========================================================================

def test_synthetic_lot_produces_valid_frames():
    """SyntheticLot.get_frame() returns BGR uint8 (480,640,3) and 12 bools."""
    from vision.synthetic_lot import SyntheticLot

    lot = SyntheticLot(seed=42)
    for _ in range(5):
        frame, gt = lot.get_frame()
        assert isinstance(frame, np.ndarray)
        assert frame.shape == (480, 640, 3)
        assert frame.dtype == np.uint8
        assert isinstance(gt, dict)
        assert len(gt) == 12
        assert all(isinstance(v, bool) for v in gt.values())


def test_synthetic_lot_is_deterministic():
    """The same seed produces the same sequence of ground-truth frames."""
    from vision.synthetic_lot import SyntheticLot

    lot_a = SyntheticLot(seed=99)
    lot_b = SyntheticLot(seed=99)
    for _ in range(5):
        _, gt_a = lot_a.get_frame()
        _, gt_b = lot_b.get_frame()
        assert gt_a == gt_b


def test_synthetic_lot_toggles_cars_occasionally():
    """Over 150 frames, at least one slot changes occupancy state."""
    from vision.synthetic_lot import SyntheticLot

    lot = SyntheticLot(seed=42)
    _, first_gt = lot.get_frame()
    saw_change = False
    for _ in range(149):
        _, gt = lot.get_frame()
        if gt != first_gt:
            saw_change = True
            break
    assert saw_change, "Expected at least one car to enter or leave over 150 frames"


# ===========================================================================
# (b) Detector accuracy >= 95 % over 100 frames
# ===========================================================================

def test_detector_accuracy_over_100_frames():
    """
    Run 100 frames through detect_slots and compare with ground truth.
    Accuracy across 1 200 slot-frames must be >= 95 %.
    """
    from vision.detector import detect_slots
    from vision.synthetic_lot import SyntheticLot

    lot = SyntheticLot(seed=42)
    slot_configs = lot.get_slots_config()
    threshold = int(os.environ.get("DETECTION_THRESHOLD", "500"))

    correct = 0
    total = 0

    for _ in range(100):
        frame, ground_truth = lot.get_frame()
        detections, _ = detect_slots(frame, slot_configs, threshold=threshold)

        for label, expected in ground_truth.items():
            if detections.get(label, False) == expected:
                correct += 1
            total += 1

    accuracy = correct / total
    print(f"\n  Detector accuracy: {accuracy:.4%} ({correct}/{total})")
    assert accuracy >= 0.95, (
        f"Accuracy {accuracy:.2%} is below 95% ({correct}/{total} correct slot-frames)"
    )


def test_detect_slots_returns_correct_shape_and_per_slot_threshold():
    """detect_slots honours per-slot threshold overrides and preserves shape."""
    from vision.detector import detect_slots
    from vision.synthetic_lot import SyntheticLot

    lot = SyntheticLot(seed=7)
    frame, _ = lot.get_frame()
    configs = lot.get_slots_config()
    configs[0]["threshold"] = 999_999  # force first slot vacant via per-slot override

    detections, annotated = detect_slots(frame, configs)

    assert annotated.shape == frame.shape
    assert annotated.dtype == frame.dtype
    assert len(detections) == 12
    assert detections[configs[0]["label"]] is False


# ===========================================================================
# (c) GET /vision/frame.jpg returns a valid JPEG
# ===========================================================================

def test_vision_frame_endpoint_returns_valid_jpeg(client: TestClient):
    """The endpoint returns HTTP 200 with a valid 640x480 JPEG image."""
    r = client.get("/vision/frame.jpg")
    assert r.status_code == 200, f"Expected 200, got {r.status_code}"
    assert r.headers.get("content-type") == "image/jpeg"

    img = Image.open(io.BytesIO(r.content))
    assert img.format == "JPEG"
    assert img.size == (640, 480)


# ===========================================================================
# (d) Killing / failing the source does not crash the API
# ===========================================================================

def test_failing_source_sets_camera_offline_without_crashing_api(client: TestClient):
    """
    When the video source cannot be opened or fails mid-stream, VisionWorker
    marks status as 'camera offline' and the FastAPI endpoints stay healthy.
    """
    from vision import worker as worker_mod

    saved_state = dict(worker_mod._state)
    worker = worker_mod.VisionWorker(interval=1)
    try:
        # Run capture loop against a nonexistent file in a thread briefly
        import threading

        t = threading.Thread(
            target=worker._run_capture,
            args=("/nonexistent/missing_lot.mp4", "/nonexistent/missing_lot.mp4"),
            daemon=True,
        )
        t.start()
        for _ in range(20):
            if worker_mod.get_vision_status()["status"] == "camera offline":
                break
            time.sleep(0.1)
        worker.stop()
        t.join(timeout=3)

        r_status = client.get("/vision/status")
        assert r_status.status_code == 200
        assert r_status.json()["status"] == "camera offline"

        assert client.get("/health").status_code == 200
        assert client.get("/slots").status_code == 200
        assert client.get("/vision/frame.jpg").status_code in (200, 503)
    finally:
        with worker_mod._lock:
            worker_mod._state.update(saved_state)


# ===========================================================================
# (e) GET /vision/status returns all required fields
# ===========================================================================

def test_vision_status_shape(client: TestClient):
    """GET /vision/status returns all schema fields with correct types."""
    r = client.get("/vision/status")
    assert r.status_code == 200
    data = r.json()

    assert set(data.keys()) >= {"status", "free_slots", "total_slots", "source", "last_update"}
    assert data["total_slots"] == 12
    assert isinstance(data["free_slots"], int)
    assert data["status"] in ("starting", "online", "camera offline")


# ===========================================================================
# (f) GET /slots uses get_slot_status — all 4 precedence cases + UTC DB
# ===========================================================================

def test_slots_endpoint_returns_all_12_slots_with_valid_status(client: TestClient):
    """GET /slots returns 12 ordered slots with valid statuses and UTC timestamps."""
    r = client.get("/slots")
    assert r.status_code == 200
    slots = r.json()
    assert len(slots) == 12
    assert [s["label"] for s in slots] == [
        "A1", "A2", "A3", "A4", "A5", "A6",
        "B1", "B2", "B3", "B4", "B5", "B6",
    ]

    valid_statuses = {"VACANT", "OCCUPIED", "RESERVED", "MAINTENANCE"}
    for slot in slots:
        assert slot["status"] in valid_statuses
        if slot["cv_updated_at"] is not None:
            dt = datetime.fromisoformat(slot["cv_updated_at"])
            assert dt.tzinfo is not None


def test_slot_status_rule1_maintenance():
    """Rule 1: MAINTENANCE overrides OCCUPIED and RESERVED."""
    from backend.schemas import SlotDisplayStatus
    from backend.services.slot_status import get_slot_status

    slot = MagicMock()
    slot.is_maintenance = True
    slot.cv_occupied = True

    assert get_slot_status(slot, datetime.now(timezone.utc), []) == SlotDisplayStatus.MAINTENANCE


def test_slot_status_rule2_occupied_by_cv():
    """Rule 2: OCCUPIED when cv_occupied is True."""
    from backend.schemas import SlotDisplayStatus
    from backend.services.slot_status import get_slot_status

    slot = MagicMock()
    slot.is_maintenance = False
    slot.cv_occupied = True

    assert get_slot_status(slot, datetime.now(timezone.utc), []) == SlotDisplayStatus.OCCUPIED


def test_slot_status_rule2_occupied_by_active_booking():
    """Rule 2: OCCUPIED when an ACTIVE booking exists."""
    from backend.schemas import SlotDisplayStatus
    from backend.services.slot_status import get_slot_status

    slot = MagicMock()
    slot.is_maintenance = False
    slot.cv_occupied = False

    booking = MagicMock()
    booking.status.value = "ACTIVE"

    assert get_slot_status(slot, datetime.now(timezone.utc), [booking]) == SlotDisplayStatus.OCCUPIED


def test_slot_status_rule3_reserved_starts_soon():
    """Rule 3: RESERVED when booking starts within next 15 minutes."""
    from backend.schemas import SlotDisplayStatus
    from backend.services.slot_status import get_slot_status

    now = datetime.now(timezone.utc)
    slot = MagicMock()
    slot.is_maintenance = False
    slot.cv_occupied = False

    booking = MagicMock()
    booking.status.value = "RESERVED"
    booking.start_time = now + timedelta(minutes=5)

    assert get_slot_status(slot, now, [booking]) == SlotDisplayStatus.RESERVED


def test_slot_status_rule3_reserved_in_grace_window():
    """Rule 3: RESERVED when now is in [start_time, start_time + 15 min)."""
    from backend.schemas import SlotDisplayStatus
    from backend.services.slot_status import get_slot_status

    now = datetime.now(timezone.utc)
    slot = MagicMock()
    slot.is_maintenance = False
    slot.cv_occupied = False

    booking = MagicMock()
    booking.status.value = "RESERVED"
    booking.start_time = now - timedelta(minutes=10)

    assert get_slot_status(slot, now, [booking]) == SlotDisplayStatus.RESERVED


def test_slot_status_rule3_not_reserved_after_grace():
    """RESERVED booking past 15 min grace does not mark slot RESERVED."""
    from backend.schemas import SlotDisplayStatus
    from backend.services.slot_status import get_slot_status

    now = datetime.now(timezone.utc)
    slot = MagicMock()
    slot.is_maintenance = False
    slot.cv_occupied = False

    booking = MagicMock()
    booking.status.value = "RESERVED"
    booking.start_time = now - timedelta(minutes=20)

    assert get_slot_status(slot, now, [booking]) == SlotDisplayStatus.VACANT


def test_slot_status_rule4_vacant():
    """Rule 4: VACANT when none of the higher-precedence rules match."""
    from backend.schemas import SlotDisplayStatus
    from backend.services.slot_status import get_slot_status

    slot = MagicMock()
    slot.is_maintenance = False
    slot.cv_occupied = False

    assert get_slot_status(slot, datetime.now(timezone.utc), []) == SlotDisplayStatus.VACANT
