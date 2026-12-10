"""
3_Gate_Scanner.py — QR entry gate scanner (spec §3, §7.3, §10).

Supports both:
  1. Webcam snapshot via st.camera_input
  2. Image upload fallback via st.file_uploader

QR codes are decoded locally using OpenCV's cv2.QRCodeDetector (frontend/qr_utils.py)
and verified via POST /gate/entry. Displays an OPEN/CLOSED gate indicator and the
recent gate_logs audit trail.
"""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path

from dotenv import load_dotenv

sys.path.insert(0, str(Path(__file__).parent.parent))
load_dotenv(Path(__file__).resolve().parent.parent.parent / ".env", override=False)

import streamlit as st
from api_client import gate_entry, get_gate_logs
from qr_utils import decode_qr_from_bytes, format_local_time
from theme import PALETTE, STATUS_HEX, inject_theme

inject_theme()


def _process_qr_image(image_bytes: bytes, source_label: str, force: bool = False) -> None:
    """Decode image with cv2.QRCodeDetector and submit token to POST /gate/entry."""
    img_hash = hashlib.sha256(image_bytes).hexdigest()
    if not force and st.session_state.get("last_qr_img_hash") == img_hash:
        return

    st.session_state["last_qr_img_hash"] = img_hash

    decoded = decode_qr_from_bytes(image_bytes)
    if not decoded:
        st.session_state["gate_state"] = (
            "DENIED",
            {"detail": f"No QR code detected in the {source_label} image."},
        )
        st.rerun()

    with st.spinner("Verifying QR code at gate…"):
        data, err = gate_entry(decoded)

    if err:
        st.session_state["gate_state"] = ("DENIED", {"detail": err})
    elif data:
        st.session_state["gate_state"] = ("OPEN", data)
    st.rerun()


# ---------------------------------------------------------------------------
# Header
# ---------------------------------------------------------------------------

st.markdown(
    f"<h1 style='color:{PALETTE['brand_a']};'>🔍 Entry Gate QR Scanner</h1>",
    unsafe_allow_html=True,
)
st.caption(
    "Uses `st.camera_input` (snapshot) or PNG/JPG upload, decoded with `cv2.QRCodeDetector`. "
    "All granted and denied scans are logged in `gate_logs`."
)

# ---------------------------------------------------------------------------
# Top Gate Status Banner (OPEN / CLOSED)
# ---------------------------------------------------------------------------

gate_state = st.session_state.get("gate_state")

if gate_state is None:
    st.markdown(
        f"""
        <div style="
            background:{PALETTE['surface']}; border:2px solid {PALETTE['border']}; border-radius:12px;
            padding:18px 22px; margin-bottom:16px;
        ">
            <div style="color:{PALETTE['muted']}; font-size:0.85rem; font-weight:600;">GATE STATUS</div>
            <div style="color:{PALETTE['text']}; font-size:1.5rem; font-weight:700; margin-top:4px;">
                🔒 GATE CLOSED — Ready for QR Scan
            </div>
        </div>
        """,
        unsafe_allow_html=True,
    )
else:
    state_kind, payload = gate_state
    c_banner, c_reset = st.columns([5, 1])
    if state_kind == "OPEN":
        c_banner.markdown(
            f"""
            <div style="
                background:{PALETTE['vacant']}1a; border:2px solid {PALETTE['vacant']}; border-radius:12px;
                padding:18px 22px; margin-bottom:16px;
            ">
                <div style="color:{PALETTE['vacant']}; font-size:0.85rem; font-weight:700;">GATE STATUS</div>
                <div style="color:{PALETTE['vacant']}; font-size:1.5rem; font-weight:700; margin-top:4px;">
                    🟢 GATE OPEN — Entry Granted
                </div>
                <div style="color:{PALETTE['text']}; margin-top:6px;">
                    Booking <strong>#{payload['booking_id']}</strong> ·
                    Slot <strong>{payload['slot_label']}</strong> ·
                    Vehicle <strong>{payload['vehicle_number']}</strong> ·
                    Entered at <code>{format_local_time(payload['entry_time'])}</code>
                </div>
            </div>
            """,
            unsafe_allow_html=True,
        )
    else:
        c_banner.markdown(
            f"""
            <div style="
                background:{PALETTE['occupied']}1a; border:2px solid {PALETTE['occupied']}; border-radius:12px;
                padding:18px 22px; margin-bottom:16px;
            ">
                <div style="color:{PALETTE['occupied']}; font-size:0.85rem; font-weight:700;">GATE STATUS</div>
                <div style="color:{PALETTE['occupied']}; font-size:1.5rem; font-weight:700; margin-top:4px;">
                    🔴 GATE CLOSED — Entry Denied
                </div>
                <div style="color:{PALETTE['text']}; margin-top:6px;">
                    Reason: {payload.get('detail', 'Entry denied.')}
                </div>
            </div>
            """,
            unsafe_allow_html=True,
        )

    if c_reset.button("Reset Gate", use_container_width=True):
        st.session_state.pop("gate_state", None)
        st.session_state.pop("last_qr_img_hash", None)
        st.rerun()

# ---------------------------------------------------------------------------
# Scanner Inputs (Camera Snapshot + Image Upload Fallback)
# ---------------------------------------------------------------------------

col_scan, col_logs = st.columns([1, 1], gap="large")

with col_scan:
    st.subheader("Scan Entry QR")
    tab_cam, tab_upload = st.tabs(["📷 Camera Snapshot", "📁 Upload QR Image"])

    with tab_cam:
        cam_photo = st.camera_input("Take a snapshot of your booking QR code")
        if cam_photo is not None:
            cam_bytes = cam_photo.getvalue()
            _process_qr_image(cam_bytes, "camera snapshot")
            if st.button("Re-scan Camera Snapshot", key="rescan_cam"):
                _process_qr_image(cam_bytes, "camera snapshot", force=True)

    with tab_upload:
        uploaded = st.file_uploader(
            "Upload QR PNG / JPG",
            type=["png", "jpg", "jpeg"],
            key="qr_uploader",
        )
        if uploaded is not None:
            up_bytes = uploaded.getvalue()
            st.image(up_bytes, caption=uploaded.name, width=200)
            _process_qr_image(up_bytes, "uploaded")
            if st.button("Re-scan Uploaded QR", key="rescan_upload"):
                _process_qr_image(up_bytes, "uploaded", force=True)

# ---------------------------------------------------------------------------
# Gate Audit Logs
# ---------------------------------------------------------------------------

with col_logs:
    st.subheader("Recent Gate Logs")
    logs, log_err = get_gate_logs(limit=25)
    if log_err:
        st.error(f"Could not fetch gate logs: {log_err}")
    elif not logs:
        st.info("No gate entry attempts recorded yet.")
    else:
        for row in logs:
            res = row["result"]
            color = STATUS_HEX.get(res, PALETTE["occupied"])
            bid_text = f"Booking #{row['booking_id']}" if row["booking_id"] else "Unlinked QR"
            st.markdown(
                f"<div style='border-left:4px solid {color}; background:{PALETTE['surface']}; "
                f"padding:8px 12px; border-radius:6px; margin-bottom:6px;'>"
                f"<strong style='color:{color};'>{res}</strong> "
                f"<span style='color:{PALETTE['muted']};'>({row['direction']} · {bid_text} · "
                f"{format_local_time(row['timestamp'])})</span>"
                f"<div style='color:{PALETTE['text']}; font-size:0.86rem; margin-top:2px;'>"
                f"{row.get('reason') or '—'}</div></div>",
                unsafe_allow_html=True,
            )
