"""Shared frontend QR decoding (cv2.QRCodeDetector) and timezone formatting helpers."""
from __future__ import annotations

import os
from datetime import datetime
from zoneinfo import ZoneInfo

import cv2
import numpy as np


def get_display_tz() -> str:
    """Return configured display timezone (default Asia/Kolkata)."""
    return os.getenv("DISPLAY_TZ", "Asia/Kolkata")


def format_local_time(iso_str: object) -> str:
    """Format an ISO-8601 UTC timestamp in DISPLAY_TZ (handles None/NaN safely)."""
    if not isinstance(iso_str, str) or not iso_str.strip():
        return "—"
    dt = datetime.fromisoformat(iso_str).astimezone(ZoneInfo(get_display_tz()))
    return dt.strftime("%Y-%m-%d %H:%M:%S %Z")


def decode_qr_from_bytes(image_bytes: bytes) -> str | None:
    """Decode a QR payload string from PNG/JPEG bytes using OpenCV QR detectors."""
    if not image_bytes:
        return None
    arr = np.frombuffer(image_bytes, dtype=np.uint8)
    bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if bgr is None:
        return None

    gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    upscaled = cv2.resize(gray, None, fx=2.0, fy=2.0, interpolation=cv2.INTER_NEAREST)

    for det in (cv2.QRCodeDetector(), cv2.QRCodeDetectorAruco()):
        for candidate in (bgr, upscaled):
            text, _, _ = det.detectAndDecode(candidate)
            if text:
                return text.strip()
    return None
