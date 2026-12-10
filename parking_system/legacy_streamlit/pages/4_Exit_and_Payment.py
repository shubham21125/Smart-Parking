"""
4_Exit_and_Payment.py — Exit QR scan, fee breakdown, mock payment, PDF receipt (spec §7.4, §7.5).

Flow:
  1. Scan exit QR (st.camera_input or st.file_uploader) -> POST /gate/exit
  2. If total == 0 (within 15-min grace): skip payment, COMPLETED immediately, offer PDF receipt
  3. Otherwise: show itemized Rs fee breakdown, validate mock MOCK_UPI / MOCK_CARD,
     call POST /payments/pay -> COMPLETED, download PDF receipt
"""
from __future__ import annotations

import hashlib
import sys
from pathlib import Path

from dotenv import load_dotenv

sys.path.insert(0, str(Path(__file__).parent.parent))
load_dotenv(Path(__file__).resolve().parent.parent.parent / ".env", override=False)

import streamlit as st
from api_client import gate_exit, get_receipt_pdf, pay_booking
from qr_utils import decode_qr_from_bytes, format_local_time
from theme import PALETTE, inject_theme

inject_theme()


def _process_exit_qr(image_bytes: bytes, source_label: str, force: bool = False) -> None:
    """Decode QR with cv2.QRCodeDetector and call POST /gate/exit."""
    img_hash = hashlib.sha256(image_bytes).hexdigest()
    if not force and st.session_state.get("last_exit_qr_hash") == img_hash:
        return

    st.session_state["last_exit_qr_hash"] = img_hash
    st.session_state.pop("exit_payment", None)
    st.session_state.pop("exit_error", None)

    decoded = decode_qr_from_bytes(image_bytes)
    if not decoded:
        st.session_state.pop("exit_scan", None)
        st.session_state["exit_error"] = f"No QR code detected in the {source_label} image."
        st.rerun()

    with st.spinner("Computing parking fee at exit gate…"):
        data, err = gate_exit(decoded)

    if err:
        st.session_state.pop("exit_scan", None)
        st.session_state["exit_error"] = err
    elif data:
        st.session_state["exit_scan"] = data
        st.session_state["exit_qr_token"] = decoded
    st.rerun()


# ---------------------------------------------------------------------------
# Header
# ---------------------------------------------------------------------------

st.markdown(
    f"<h1 style='color:{PALETTE['brand_a']};'>💳 Exit Gate & Payment</h1>",
    unsafe_allow_html=True,
)
st.caption(
    "Scan your active entry/exit QR code to compute charges, complete mock payment "
    "(skipped for zero-fee grace exits <= 15 min), and download a PDF receipt."
)

# ---------------------------------------------------------------------------
# Top Exit Status / Reset bar
# ---------------------------------------------------------------------------

exit_scan: dict | None = st.session_state.get("exit_scan")
exit_payment: dict | None = st.session_state.get("exit_payment")
exit_error: str | None = st.session_state.get("exit_error")

if exit_error:
    c_err, c_rst = st.columns([5, 1])
    c_err.error(f"🔴 Exit Denied: {exit_error}")
    if c_rst.button("Reset Exit", use_container_width=True):
        st.session_state.pop("exit_error", None)
        st.session_state.pop("last_exit_qr_hash", None)
        st.rerun()

col_scan, col_checkout = st.columns([1, 1], gap="large")

# ---------------------------------------------------------------------------
# Left Column: QR Scanner (Camera Snapshot + Upload)
# ---------------------------------------------------------------------------

with col_scan:
    st.subheader("1. Scan Exit QR")
    tab_cam, tab_upload = st.tabs(["📷 Camera Snapshot", "📁 Upload QR Image"])

    with tab_cam:
        cam_photo = st.camera_input("Take a snapshot of your exit QR code", key="exit_cam")
        if cam_photo is not None:
            cam_bytes = cam_photo.getvalue()
            _process_exit_qr(cam_bytes, "camera snapshot")
            if st.button("Re-scan Exit Snapshot", key="exit_rescan_cam"):
                _process_exit_qr(cam_bytes, "camera snapshot", force=True)

    with tab_upload:
        uploaded = st.file_uploader(
            "Upload QR PNG / JPG",
            type=["png", "jpg", "jpeg"],
            key="exit_qr_uploader",
        )
        if uploaded is not None:
            up_bytes = uploaded.getvalue()
            st.image(up_bytes, caption=uploaded.name, width=200)
            _process_exit_qr(up_bytes, "uploaded")
            if st.button("Re-scan Exit QR", key="exit_rescan_upload"):
                _process_exit_qr(up_bytes, "uploaded", force=True)

    if exit_scan or exit_payment:
        if st.button("Clear / Scan Another Vehicle", use_container_width=True):
            for key in ("exit_scan", "exit_payment", "exit_error", "exit_qr_token", "last_exit_qr_hash"):
                st.session_state.pop(key, None)
            st.rerun()

# ---------------------------------------------------------------------------
# Right Column: Fee Breakdown, Payment Form, Receipt Download
# ---------------------------------------------------------------------------

with col_checkout:
    st.subheader("2. Fee Breakdown & Checkout")

    if exit_scan is None:
        st.info("Scan an ACTIVE booking's QR code on the left to calculate the exit fee.")
        st.stop()

    bd = exit_scan["breakdown"]

    st.markdown(
        f"""
        <div style="border:1px solid {PALETTE['border']}; background:{PALETTE['surface']}; border-radius:10px;
                    padding:14px 16px; margin-bottom:12px;">
            <div><strong style="color:{PALETTE['brand_a']};">Booking #{exit_scan['booking_id']}</strong> ·
                Slot <strong>{exit_scan['slot_label']}</strong> ·
                <strong>{exit_scan['vehicle_number']}</strong> ({exit_scan['vehicle_type']})</div>
            <div style="color:{PALETTE['muted']}; font-size:0.88rem; margin-top:6px;">
                Entry: <code>{format_local_time(exit_scan['entry_time'])}</code><br/>
                Booked End: <code>{format_local_time(exit_scan['booked_end'])}</code><br/>
                Exit Scan: <code>{format_local_time(exit_scan['exit_time'])}</code><br/>
                Duration: <strong>{bd['duration_minutes']} min</strong>
            </div>
        </div>
        """,
        unsafe_allow_html=True,
    )

    m1, m2, m3 = st.columns(3)
    m1.metric("Base Fee", f"Rs {bd['base_fee']}")
    m2.metric("Overstay Fee", f"Rs {bd['overstay_fee']}")
    m3.metric("Total Due", f"Rs {bd['total']}")

    with st.expander("Fee Line Items", expanded=True):
        for line in bd["lines"]:
            st.write(f"- {line}")

    # Case A: Zero-fee exit (grace period <= 15 min) -> skip payment step
    if exit_scan.get("completed") and not exit_scan.get("payment_required"):
        st.success(
            "🟢 **GATE OPEN — Zero-Fee Exit (Grace Period ≤ 15 min)**\n\n"
            f"Booking #{exit_scan['booking_id']} is now **COMPLETED**. No payment required."
        )
        receipt_url = exit_scan.get("receipt_url")
        if receipt_url:
            pdf_bytes = get_receipt_pdf(receipt_url)
            if pdf_bytes:
                st.download_button(
                    "📄 Download Zero-Fee PDF Receipt",
                    data=pdf_bytes,
                    file_name=f"receipt_booking_{exit_scan['booking_id']}.pdf",
                    mime="application/pdf",
                    type="primary",
                    use_container_width=True,
                )

    # Case B: Payment already completed in this session
    elif exit_payment is not None:
        st.success(
            f"🟢 **GATE OPEN — Payment Completed (`{exit_payment['booking_status']}`)**\n\n"
            f"Paid **Rs {exit_payment['amount']}** via `{exit_payment['method']}` "
            f"(Payment #{exit_payment['payment_id']})."
        )
        pdf_bytes = get_receipt_pdf(exit_payment["receipt_url"])
        if pdf_bytes:
            st.download_button(
                "📄 Download PDF Receipt",
                data=pdf_bytes,
                file_name=f"receipt_booking_{exit_payment['booking_id']}.pdf",
                mime="application/pdf",
                type="primary",
                use_container_width=True,
            )

    # Case C: Payment required (total > 0)
    else:
        st.markdown("---")
        st.markdown("### Mock Payment")
        method = st.radio(
            "Payment Method",
            ["MOCK_UPI", "MOCK_CARD"],
            horizontal=True,
        )

        with st.form("payment_form"):
            upi_id = None
            card_num = None
            card_exp = None
            card_cvv = None

            if method == "MOCK_UPI":
                upi_id = st.text_input("UPI ID", placeholder="driver@upi")
            else:
                card_num = st.text_input("Card Number (16 digits)", placeholder="4111 1111 1111 1111")
                c_exp, c_cvv = st.columns(2)
                card_exp = c_exp.text_input("Expiry (MM/YY)", placeholder="12/28")
                card_cvv = c_cvv.text_input("CVV", placeholder="123", type="password")

            pay_btn = st.form_submit_button(
                f"Pay Rs {bd['total']} & Complete Exit",
                type="primary",
                use_container_width=True,
            )

        if pay_btn:
            req_payload = {
                "booking_id": exit_scan["booking_id"],
                "method": method,
                "qr_token": st.session_state.get("exit_qr_token"),
                "upi_id": upi_id,
                "card_number": card_num,
                "card_expiry": card_exp,
                "card_cvv": card_cvv,
            }
            with st.spinner("Processing mock payment…"):
                pay_data, pay_err = pay_booking(req_payload)

            if pay_err:
                st.error(f"Payment failed: {pay_err}")
            elif pay_data:
                st.session_state["exit_payment"] = pay_data
                st.rerun()
