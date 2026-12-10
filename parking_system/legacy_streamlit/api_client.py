"""
HTTP client for the Smart Parking backend API.

All frontend pages import from this module.  No backend DB code is ever
imported here — only HTTP calls via the ``requests`` library (spec §3).
"""
from __future__ import annotations

import logging
import os
from typing import Any

import requests

logger = logging.getLogger(__name__)

BACKEND_URL = os.getenv("BACKEND_URL", "http://127.0.0.1:8000")
_TIMEOUT = 5  # seconds
_SESSION = requests.Session()


# ---------------------------------------------------------------------------
# Private helpers
# ---------------------------------------------------------------------------

def _extract_error(resp: requests.Response) -> str:
    """Extract a readable message from FastAPI JSON error responses."""
    try:
        body = resp.json()
        detail = body.get("detail")
        if isinstance(detail, str):
            return detail
        if isinstance(detail, list) and detail:
            first = detail[0]
            if isinstance(first, dict) and "msg" in first:
                return str(first["msg"])
    except Exception:
        pass
    return f"Request failed with HTTP {resp.status_code}."


def _auth_headers(token: str | None) -> dict[str, str]:
    if not token:
        return {}
    return {"Authorization": f"Bearer {token}"}


def _request(
    method: str,
    path: str,
    token: str | None = None,
    json_body: dict[str, Any] | None = None,
    params: dict[str, Any] | None = None,
) -> tuple[Any | None, str | None]:
    """Execute an HTTP request and return (json_data, error_message)."""
    try:
        r = _SESSION.request(
            method=method,
            url=f"{BACKEND_URL}{path}",
            headers=_auth_headers(token),
            json=json_body,
            params=params,
            timeout=_TIMEOUT,
        )
        if r.ok:
            return r.json(), None
        return None, _extract_error(r)
    except requests.exceptions.ConnectionError:
        logger.warning("Backend unreachable at %s", BACKEND_URL)
        return None, f"Backend unreachable at {BACKEND_URL}."
    except Exception as exc:
        logger.warning("Request error on %s %s: %s", method, path, exc)
        return None, str(exc)


# ---------------------------------------------------------------------------
# Layer 1 — Vision & Slots
# ---------------------------------------------------------------------------

def get_vision_status() -> dict | None:
    """GET /vision/status -> dict or None on error."""
    data, _ = _request("GET", "/vision/status")
    return data


def get_frame_bytes() -> bytes | None:
    """GET /vision/frame.jpg -> raw JPEG bytes or None on error."""
    try:
        r = _SESSION.get(f"{BACKEND_URL}/vision/frame.jpg", timeout=_TIMEOUT)
        return r.content if r.status_code == 200 else None
    except Exception:
        return None


def get_slots() -> list[dict] | None:
    """GET /slots -> list of slot dicts or None on error."""
    data, _ = _request("GET", "/slots")
    return data


# ---------------------------------------------------------------------------
# Layer 2 — Auth & Bookings
# ---------------------------------------------------------------------------

def register_user(name: str, email: str, password: str) -> tuple[dict | None, str | None]:
    """POST /auth/register -> (token_payload, error_detail)."""
    return _request(
        "POST",
        "/auth/register",
        json_body={"name": name, "email": email, "password": password},
    )


def login_user(email: str, password: str) -> tuple[dict | None, str | None]:
    """POST /auth/login -> (token_payload, error_detail)."""
    return _request(
        "POST",
        "/auth/login",
        json_body={"email": email, "password": password},
    )


def get_me(token: str) -> tuple[dict | None, str | None]:
    """GET /auth/me -> (user_dict, error_detail)."""
    return _request("GET", "/auth/me", token=token)


def create_booking(
    token: str,
    slot_id: int,
    vehicle_number: str,
    vehicle_type: str,
    start_time_iso: str,
    end_time_iso: str,
) -> tuple[dict | None, str | None]:
    """POST /bookings -> (booking_dict, error_detail)."""
    return _request(
        "POST",
        "/bookings",
        token=token,
        json_body={
            "slot_id": slot_id,
            "vehicle_number": vehicle_number,
            "vehicle_type": vehicle_type,
            "start_time": start_time_iso,
            "end_time": end_time_iso,
        },
    )


def get_bookings(token: str) -> tuple[list[dict] | None, str | None]:
    """GET /bookings -> (list_of_bookings, error_detail)."""
    return _request("GET", "/bookings", token=token)


def cancel_booking(token: str, booking_id: int) -> tuple[dict | None, str | None]:
    """DELETE /bookings/{id} -> (updated_booking_dict, error_detail)."""
    return _request("DELETE", f"/bookings/{booking_id}", token=token)


def get_booking_qr_bytes(token: str, booking_id: int) -> bytes | None:
    """GET /bookings/{id}/qr.png -> raw PNG bytes or None on error."""
    try:
        r = _SESSION.get(
            f"{BACKEND_URL}/bookings/{booking_id}/qr.png",
            headers=_auth_headers(token),
            timeout=_TIMEOUT,
        )
        return r.content if r.status_code == 200 else None
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Layer 3 — Gate Entry & Logs
# ---------------------------------------------------------------------------

def gate_entry(qr_token: str) -> tuple[dict | None, str | None]:
    """POST /gate/entry -> (gate_entry_result, error_detail)."""
    return _request("POST", "/gate/entry", json_body={"qr_token": qr_token})


def get_gate_logs(limit: int = 50) -> tuple[list[dict] | None, str | None]:
    """GET /gate/logs -> (list_of_gate_logs, error_detail)."""
    return _request("GET", f"/gate/logs?limit={limit}")


# ---------------------------------------------------------------------------
# Layer 4 — Exit, Mock Payment & PDF Receipt
# ---------------------------------------------------------------------------

def gate_exit(qr_token: str) -> tuple[dict | None, str | None]:
    """POST /gate/exit -> (gate_exit_out, error_detail)."""
    return _request("POST", "/gate/exit", json_body={"qr_token": qr_token})


def pay_booking(payload: dict[str, Any]) -> tuple[dict | None, str | None]:
    """POST /payments/pay -> (payment_out, error_detail)."""
    return _request("POST", "/payments/pay", json_body=payload)


def get_receipt_pdf(receipt_path: str) -> bytes | None:
    """Fetch raw PDF receipt bytes from receipt_url (e.g. /payments/1/receipt)."""
    try:
        r = _SESSION.get(f"{BACKEND_URL}{receipt_path}", timeout=_TIMEOUT)
        return r.content if r.status_code == 200 else None
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Layer 5 — Admin Analytics, Maintenance & CSV Export
# ---------------------------------------------------------------------------

def get_admin_analytics(token: str, days: int = 30) -> tuple[dict | None, str | None]:
    """GET /admin/analytics -> (analytics_dict, error_detail)."""
    return _request("GET", "/admin/analytics", token=token, params={"days": days})


def get_admin_slots(token: str) -> tuple[list[dict] | None, str | None]:
    """GET /admin/slots -> (slots_list, error_detail)."""
    return _request("GET", "/admin/slots", token=token)


def set_slot_maintenance(
    token: str,
    slot_id: int,
    is_maintenance: bool,
) -> tuple[dict | None, str | None]:
    """PATCH /admin/slots/{id} -> (updated_slot, error_detail)."""
    return _request(
        "PATCH",
        f"/admin/slots/{slot_id}",
        token=token,
        json_body={"is_maintenance": is_maintenance},
    )


def get_admin_bookings(
    token: str,
    days: int = 30,
    status: str | None = None,
    zone: str | None = None,
    vehicle_type: str | None = None,
    search: str | None = None,
) -> tuple[list[dict] | None, str | None]:
    """GET /admin/bookings -> (rows, error_detail)."""
    params: dict[str, Any] = {"days": days}
    if status and status != "ALL":
        params["status"] = status
    if zone and zone != "ALL":
        params["zone"] = zone
    if vehicle_type and vehicle_type != "ALL":
        params["vehicle_type"] = vehicle_type
    if search:
        params["search"] = search
    return _request("GET", "/admin/bookings", token=token, params=params)


def get_admin_payments(
    token: str,
    days: int = 30,
    method: str | None = None,
) -> tuple[list[dict] | None, str | None]:
    """GET /admin/payments -> (rows, error_detail)."""
    params: dict[str, Any] = {"days": days}
    if method and method != "ALL":
        params["method"] = method
    return _request("GET", "/admin/payments", token=token, params=params)


def get_admin_gate_logs(
    token: str,
    days: int = 30,
    direction: str | None = None,
    result: str | None = None,
) -> tuple[list[dict] | None, str | None]:
    """GET /admin/gate-logs -> (rows, error_detail)."""
    params: dict[str, Any] = {"days": days}
    if direction and direction != "ALL":
        params["direction"] = direction
    if result and result != "ALL":
        params["result"] = result
    return _request("GET", "/admin/gate-logs", token=token, params=params)


def get_admin_csv(
    token: str,
    dataset: str,
    days: int = 30,
    status: str | None = None,
    zone: str | None = None,
    vehicle_type: str | None = None,
    search: str | None = None,
) -> tuple[bytes | None, str | None]:
    """GET /admin/csv-export -> (csv_bytes, error_detail)."""
    params: dict[str, Any] = {"dataset": dataset, "days": days}
    if status and status != "ALL":
        params["status"] = status
    if zone and zone != "ALL":
        params["zone"] = zone
    if vehicle_type and vehicle_type != "ALL":
        params["vehicle_type"] = vehicle_type
    if search:
        params["search"] = search
    try:
        r = _SESSION.get(
            f"{BACKEND_URL}/admin/csv-export",
            headers=_auth_headers(token),
            params=params,
            timeout=_TIMEOUT,
        )
        if r.ok:
            return r.content, None
        return None, _extract_error(r)
    except Exception as exc:
        return None, str(exc)



