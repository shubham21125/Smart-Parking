"""
2_Book_Slot.py — User registration/login, slot availability windows, booking & cancel (spec §7.2).

Talks exclusively to the FastAPI backend via frontend/api_client.py.
Displays all times in DISPLAY_TZ (default Asia/Kolkata) and converts inputs
to UTC-aware ISO-8601 before calling POST /bookings.
"""
from __future__ import annotations

import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from dotenv import load_dotenv

sys.path.insert(0, str(Path(__file__).parent.parent))
load_dotenv(Path(__file__).resolve().parent.parent.parent / ".env", override=False)

import streamlit as st
from api_client import (
    cancel_booking,
    create_booking,
    get_booking_qr_bytes,
    get_bookings,
    get_slots,
    login_user,
    register_user,
)
from theme import PALETTE, STATUS_HEX, inject_theme

inject_theme()

_DISPLAY_TZ = os.getenv("DISPLAY_TZ", "Asia/Kolkata")
_TZ = ZoneInfo(_DISPLAY_TZ)

_STATUS_COLOR: dict[str, str] = STATUS_HEX


def _fmt_local(iso_str: str | None) -> str:
    """Format an ISO-8601 UTC timestamp in DISPLAY_TZ."""
    if not iso_str:
        return "—"
    dt = datetime.fromisoformat(iso_str).astimezone(_TZ)
    return dt.strftime("%Y-%m-%d %H:%M %Z")


def _fmt_window(start_iso: str, end_iso: str, status: str) -> str:
    st_local = datetime.fromisoformat(start_iso).astimezone(_TZ)
    en_local = datetime.fromisoformat(end_iso).astimezone(_TZ)
    if st_local.date() == en_local.date():
        return f"{st_local:%H:%M}–{en_local:%H:%M} ({status})"
    return f"{st_local:%m-%d %H:%M}–{en_local:%m-%d %H:%M} ({status})"


# ---------------------------------------------------------------------------
# Header
# ---------------------------------------------------------------------------

st.markdown(
    f"<h1 style='color:{PALETTE['brand_a']};'>📅 Book a Parking Slot</h1>",
    unsafe_allow_html=True,
)
st.caption(
    f"All times shown in `{_DISPLAY_TZ}`. Up to 3 active RESERVED bookings per user; "
    "future bookings (> 15 min ahead) ignore current camera occupancy."
)

# ---------------------------------------------------------------------------
# Section 1: Authentication (Register / Login)
# ---------------------------------------------------------------------------

token: str | None = st.session_state.get("auth_token")
user: dict | None = st.session_state.get("auth_user")

if token and user:
    c_info, c_logout = st.columns([5, 1])
    c_info.success(
        f"Signed in as **{user['name']}** (`{user['email']}` · Role: `{user['role']}`)"
    )
    if c_logout.button("Logout", use_container_width=True):
        st.session_state.pop("auth_token", None)
        st.session_state.pop("auth_user", None)
        st.rerun()
else:
    st.subheader("Sign In or Register")
    tab_login, tab_register = st.tabs(["Login", "Register"])

    with tab_login:
        with st.form("login_form"):
            login_email = st.text_input("Email (or admin username)", placeholder="alice@example.com")
            login_password = st.text_input("Password", type="password")
            submitted_login = st.form_submit_button("Login", type="primary")
        if submitted_login:
            with st.spinner("Signing in…"):
                data, err = login_user(login_email, login_password)
            if err:
                st.error(err)
            elif data:
                st.session_state["auth_token"] = data["access_token"]
                st.session_state["auth_user"] = data["user"]
                st.success(f"Welcome back, {data['user']['name']}!")
                st.rerun()

    with tab_register:
        with st.form("register_form"):
            reg_name = st.text_input("Full Name", placeholder="Alice Sharma")
            reg_email = st.text_input("Email", placeholder="alice@example.com")
            reg_password = st.text_input("Password (min 6 chars)", type="password")
            submitted_reg = st.form_submit_button("Create Account", type="primary")
        if submitted_reg:
            with st.spinner("Creating account…"):
                data, err = register_user(reg_name, reg_email, reg_password)
            if err:
                st.error(err)
            elif data:
                st.session_state["auth_token"] = data["access_token"]
                st.session_state["auth_user"] = data["user"]
                st.success(f"Account created and signed in as {data['user']['name']}!")
                st.rerun()

    st.stop()

# ---------------------------------------------------------------------------
# Section 2: Slot Status + Booked Time Windows & Booking Form
# ---------------------------------------------------------------------------

with st.spinner("Loading slots and schedule…"):
    slots = get_slots()

if slots is None:
    st.error("Cannot reach backend API. Ensure `uvicorn backend.main:app` is running.")
    st.stop()

col_avail, col_form = st.columns([3, 2], gap="large")

with col_avail:
    st.subheader("Slot Availability & Booked Windows")
    st.caption(
        "Check booked time windows below before submitting so your slot does not overlap."
    )
    for slot in slots:
        status_str = slot["status"]
        color = _STATUS_COLOR.get(status_str, PALETTE["maintenance"])
        windows = slot.get("upcoming_bookings", [])
        if windows:
            win_text = " · ".join(
                _fmt_window(w["start_time"], w["end_time"], w["status"])
                for w in windows
            )
        else:
            win_text = "No upcoming reservations"

        cv_note = " · 📷 CV occupied now" if slot.get("cv_occupied") else ""
        st.markdown(
            f"<div style='border-left:4px solid {color}; background:{PALETTE['surface']}; "
            f"padding:8px 12px; border-radius:6px; margin-bottom:6px;'>"
            f"<strong style='color:{color};'>{slot['label']}</strong> "
            f"<span style='color:{PALETTE['muted']};'>(Zone {slot['zone']} · {status_str}{cv_note})</span>"
            f"<div style='color:{PALETTE['text']}; font-size:0.86rem; margin-top:2px;'>"
            f"Booked windows: {win_text}</div></div>",
            unsafe_allow_html=True,
        )

with col_form:
    st.subheader("New Reservation")
    now_local = datetime.now(timezone.utc).astimezone(_TZ)
    default_start = (now_local + timedelta(minutes=25)).replace(second=0, microsecond=0)
    default_end = default_start + timedelta(hours=1)

    slot_options = {
        f"{s['label']} (Zone {s['zone']} — {s['status']})": s["id"]
        for s in slots
    }

    with st.form("booking_form"):
        selected_label = st.selectbox("Select Slot", list(slot_options.keys()))
        vehicle_number = st.text_input("Vehicle Number", placeholder="KA01AB1234")
        vehicle_type = st.selectbox("Vehicle Type", ["CAR", "BIKE"])

        d1, t1 = st.columns(2)
        start_date = d1.date_input("Start Date", value=default_start.date())
        start_time_val = t1.time_input(
            "Start Time", value=default_start.time(), step=timedelta(minutes=1)
        )

        d2, t2 = st.columns(2)
        end_date = d2.date_input("End Date", value=default_end.date())
        end_time_val = t2.time_input(
            "End Time", value=default_end.time(), step=timedelta(minutes=1)
        )

        submit_booking = st.form_submit_button("Book Slot", type="primary", use_container_width=True)

    if submit_booking:
        start_dt = datetime.combine(start_date, start_time_val, tzinfo=_TZ).astimezone(timezone.utc)
        end_dt = datetime.combine(end_date, end_time_val, tzinfo=_TZ).astimezone(timezone.utc)
        slot_id = slot_options[selected_label]

        with st.spinner("Creating reservation…"):
            created, err = create_booking(
                token=token,
                slot_id=slot_id,
                vehicle_number=vehicle_number,
                vehicle_type=vehicle_type,
                start_time_iso=start_dt.isoformat(),
                end_time_iso=end_dt.isoformat(),
            )

        if err:
            st.error(f"Booking rejected: {err}")
        elif created:
            st.session_state["last_booked"] = created
            st.rerun()

# Confirmation banner + QR code right after a successful booking
last_booked: dict | None = st.session_state.get("last_booked")
if last_booked:
    st.markdown("---")
    st.subheader(f"✅ Reservation Confirmed — Booking #{last_booked['id']}")
    c_conf, c_qr = st.columns([3, 1])
    with c_conf:
        st.success(
            f"Booked **{last_booked['slot_label']}** (Zone {last_booked['zone']}) "
            f"for **{last_booked['vehicle_number']}** ({last_booked['vehicle_type']}).\n\n"
            f"Window: `{_fmt_local(last_booked['start_time'])}` → "
            f"`{_fmt_local(last_booked['end_time'])}`"
        )
        st.info("Present this QR code at the Gate Scanner for entry (valid 10 min before to 15 min after start time).")
    with c_qr:
        qr_bytes = get_booking_qr_bytes(token, last_booked["id"])
        if qr_bytes:
            st.image(qr_bytes, caption=f"Booking #{last_booked['id']} QR", width=200)
            st.download_button(
                "Download QR PNG",
                data=qr_bytes,
                file_name=f"booking_{last_booked['id']}_qr.png",
                mime="image/png",
                key=f"dl_confirm_{last_booked['id']}",
            )

# ---------------------------------------------------------------------------
# Section 3: My Bookings & Cancellation
# ---------------------------------------------------------------------------

st.markdown("---")
st.subheader("My Bookings")

bookings, err = get_bookings(token)
if err:
    st.error(f"Could not load bookings: {err}")
elif not bookings:
    st.info("You have no bookings yet. Create one using the form above.")
else:
    for b in bookings:
        b_status = b["status"]
        color = _STATUS_COLOR.get(b_status, PALETTE["maintenance"])
        c_det, c_act = st.columns([5, 1])
        c_det.markdown(
            f"<div style='border:1px solid {color}; background:{color}12; "
            f"padding:10px 14px; border-radius:8px; margin-bottom:6px;'>"
            f"<strong style='color:{PALETTE['brand_a']};'>#{b['id']}</strong> · "
            f"Slot <strong>{b['slot_label']}</strong> (Zone {b['zone']}) · "
            f"<strong>{b['vehicle_number']}</strong> ({b['vehicle_type']}) · "
            f"<span style='color:{color}; font-weight:700;'>{b_status}</span>"
            f"<div style='color:{PALETTE['muted']}; font-size:0.88rem; margin-top:4px;'>"
            f"Window: {_fmt_local(b['start_time'])} → {_fmt_local(b['end_time'])}</div></div>",
            unsafe_allow_html=True,
        )
        if b_status == "RESERVED":
            if c_act.button("Cancel", key=f"cancel_{b['id']}", use_container_width=True):
                with st.spinner("Cancelling…"):
                    _, cancel_err = cancel_booking(token, b["id"])
                if cancel_err:
                    st.error(cancel_err)
                else:
                    if last_booked and last_booked["id"] == b["id"]:
                        st.session_state.pop("last_booked", None)
                    st.success(f"Booking #{b['id']} cancelled.")
                    st.rerun()
        else:
            c_act.caption(b_status)

        if b_status in ("RESERVED", "ACTIVE"):
            with st.expander(f"Show / Download Entry QR for Booking #{b['id']}"):
                b_qr = get_booking_qr_bytes(token, b["id"])
                if b_qr:
                    q1, q2 = st.columns([1, 3])
                    q1.image(b_qr, width=180)
                    q2.download_button(
                        "Download QR PNG",
                        data=b_qr,
                        file_name=f"booking_{b['id']}_qr.png",
                        mime="image/png",
                        key=f"dl_list_{b['id']}",
                    )
                    if b.get("qr_token"):
                        q2.code(b["qr_token"], language="text")
