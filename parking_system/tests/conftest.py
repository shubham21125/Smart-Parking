"""
tests/conftest.py

Sets test environment variables BEFORE any app module is imported,
and adds parking_system/ to sys.path so all imports resolve correctly.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path

# ---------------------------------------------------------------------------
# 1. Extend sys.path so "from backend.xxx import …" works under pytest
# ---------------------------------------------------------------------------
_ROOT = Path(__file__).parent.parent  # …/parking_system/
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

# ---------------------------------------------------------------------------
# 2. Override env vars BEFORE any Settings() instantiation
#    Use a temp DB file so tests never touch the production parking.db
# ---------------------------------------------------------------------------
os.environ["DATABASE_URL"] = f"sqlite:///{_ROOT / 'test_parking.db'}"
os.environ["VIDEO_SOURCE"] = "synthetic"
os.environ["JWT_SECRET"] = "test_jwt_secret_key_32_chars_long"
os.environ["QR_SECRET"] = "test_qr_secret_key_32_chars_long_x"
os.environ["ADMIN_USERNAME"] = "admin"
os.environ["ADMIN_PASSWORD"] = "AdminPass123"
os.environ["DETECTION_THRESHOLD"] = "500"
os.environ["VISION_INTERVAL"] = "1"

import tempfile
import pytest


@pytest.fixture(scope="session", autouse=True)
def _isolate_qr_dir_for_tests():
    """Keep all pytest-generated QR PNGs out of production data/qr_codes/."""
    from backend.services import qr_service

    orig_dir = qr_service.QR_DIR
    with tempfile.TemporaryDirectory(prefix="sp_test_qr_") as tmp_dir:
        qr_service.QR_DIR = Path(tmp_dir)
        yield
    qr_service.QR_DIR = orig_dir
