"""
tests/test_api_flow.py — End-to-end API flow tests for Layer 2 (spec §11 L2).

Verifies:
  - Seeded admin login via ADMIN_USERNAME and admin email
  - User registration, duplicate email rejection (409), login, /auth/me
  - Full register -> login -> list slots -> book -> verify slot window -> cancel -> verify cancelled
"""
from __future__ import annotations

import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from backend.database import engine


@pytest.fixture(scope="module")
def api_client():
    from backend.main import app

    with TestClient(app, raise_server_exceptions=False) as c:
        for _ in range(20):
            if c.get("/vision/frame.jpg").status_code == 200:
                break
            time.sleep(0.3)
        yield c

    engine.dispose()
    root = Path(__file__).parent.parent
    for suffix in ("", "-wal", "-shm"):
        p = root / f"test_parking.db{suffix}"
        if p.exists():
            p.unlink()


def test_seeded_admin_can_login(api_client: TestClient):
    username = os.environ["ADMIN_USERNAME"]
    password = os.environ["ADMIN_PASSWORD"]

    r = api_client.post("/auth/login", json={"email": username, "password": password})
    assert r.status_code == 200
    body = r.json()
    assert body["user"]["role"] == "ADMIN"
    assert body["access_token"]

    r_bad = api_client.post("/auth/login", json={"email": username, "password": "wrong"})
    assert r_bad.status_code == 401


def test_register_login_book_and_cancel_flow(api_client: TestClient):
    # 1. Register user
    r_reg = api_client.post(
        "/auth/register",
        json={"name": "Priya Nair", "email": "priya@example.com", "password": "password123"},
    )
    assert r_reg.status_code == 201
    assert r_reg.json()["user"]["role"] == "USER"

    # Duplicate email -> 409
    r_dup = api_client.post(
        "/auth/register",
        json={"name": "Priya Two", "email": "priya@example.com", "password": "password123"},
    )
    assert r_dup.status_code == 409

    # 2. Login
    r_login = api_client.post(
        "/auth/login",
        json={"email": "priya@example.com", "password": "password123"},
    )
    assert r_login.status_code == 200
    token = r_login.json()["access_token"]
    headers = {"Authorization": f"Bearer {token}"}

    r_me = api_client.get("/auth/me", headers=headers)
    assert r_me.status_code == 200
    assert r_me.json()["email"] == "priya@example.com"

    # 3. Pick a slot and book 1 hour in the future (valid regardless of CV occupancy)
    slots = api_client.get("/slots").json()
    target_slot = slots[0]

    now = datetime.now(timezone.utc)
    start = now + timedelta(hours=1)
    end = start + timedelta(hours=2)

    r_book = api_client.post(
        "/bookings",
        headers=headers,
        json={
            "slot_id": target_slot["id"],
            "vehicle_number": "MH12DE1433",
            "vehicle_type": "CAR",
            "start_time": start.isoformat(),
            "end_time": end.isoformat(),
        },
    )
    assert r_book.status_code == 201
    booking = r_book.json()
    assert booking["slot_label"] == target_slot["label"]
    assert booking["status"] == "RESERVED"

    # 4. Verify slot exposes upcoming booked window
    slots_after = api_client.get("/slots").json()
    matched = next(s for s in slots_after if s["id"] == target_slot["id"])
    assert len(matched["upcoming_bookings"]) == 1
    assert matched["upcoming_bookings"][0]["status"] == "RESERVED"

    # 5. List my bookings
    r_list = api_client.get("/bookings", headers=headers)
    assert r_list.status_code == 200
    assert any(b["id"] == booking["id"] and b["status"] == "RESERVED" for b in r_list.json())

    # 6. Cancel booking
    r_cancel = api_client.delete(f"/bookings/{booking['id']}", headers=headers)
    assert r_cancel.status_code == 200
    assert r_cancel.json()["status"] == "CANCELLED"

    # 7. Slot upcoming windows no longer shows the cancelled booking
    slots_final = api_client.get("/slots").json()
    matched_final = next(s for s in slots_final if s["id"] == target_slot["id"])
    assert matched_final["upcoming_bookings"] == []

    # Clean up QR PNG created during API flow test
    from backend.services.qr_service import get_qr_path
    qr_file = get_qr_path(booking["id"])
    if qr_file.exists():
        qr_file.unlink()
