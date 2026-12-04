"""
PDF parking receipt generator using fpdf2 (spec §5, §7.5).

Uses ASCII "Rs" currency and DISPLAY_TZ timestamps.
"""
from __future__ import annotations

from datetime import datetime
from zoneinfo import ZoneInfo

from fpdf import FPDF

from backend.config import settings
from backend.models import Booking, Payment
from backend.services.fee_engine import FeeBreakdown


def _fmt_tz(dt: datetime | None) -> str:
    if dt is None:
        return "-"
    local_dt = dt.astimezone(ZoneInfo(settings.display_tz))
    return local_dt.strftime("%Y-%m-%d %H:%M:%S %Z")


def generate_receipt_pdf(
    booking: Booking,
    breakdown: FeeBreakdown,
    payment: Payment | None = None,
) -> bytes:
    """Render a clean PDF receipt for a completed booking and return raw bytes."""
    pdf = FPDF()
    pdf.set_auto_page_break(auto=True, margin=15)
    pdf.add_page()

    # Header
    pdf.set_font("Helvetica", "B", 16)
    pdf.cell(0, 10, "Smart Parking Management System", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", "", 11)
    pdf.cell(0, 7, "Official Parking Fee Receipt", new_x="LMARGIN", new_y="NEXT")
    pdf.ln(3)

    # Metadata block
    pdf.set_font("Helvetica", "B", 11)
    receipt_ref = f"PAY-{payment.id}" if payment is not None else f"ZERO-FEE-B{booking.id}"
    pdf.cell(0, 8, f"Receipt Reference: {receipt_ref}", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", "", 10)

    slot_label = booking.slot.label if booking.slot else str(booking.slot_id)
    zone = booking.slot.zone if booking.slot else "-"
    vtype = booking.vehicle_type.value if hasattr(booking.vehicle_type, "value") else str(booking.vehicle_type)

    rows = [
        ("Booking ID", f"#{booking.id}"),
        ("Parking Slot", f"{slot_label} (Zone {zone})"),
        ("Vehicle", f"{booking.vehicle_number} ({vtype})"),
        ("Entry Time", _fmt_tz(booking.entry_time)),
        ("Booked End", _fmt_tz(booking.end_time)),
        ("Exit Time", _fmt_tz(booking.exit_time)),
        ("Duration", f"{breakdown.duration_minutes} min"),
    ]
    if payment is not None:
        method_str = payment.method.value if hasattr(payment.method, "value") else str(payment.method)
        status_str = payment.status.value if hasattr(payment.status, "value") else str(payment.status)
        rows.append(("Payment Method", f"{method_str} ({status_str})"))
        rows.append(("Paid At", _fmt_tz(payment.paid_at)))
    else:
        rows.append(("Payment Method", "WAIVED (Grace Period - Zero Fee)"))

    for label, value in rows:
        pdf.cell(52, 7, f"{label}:", border=0)
        pdf.cell(0, 7, value, new_x="LMARGIN", new_y="NEXT")

    pdf.ln(4)

    # Breakdown lines
    pdf.set_font("Helvetica", "B", 11)
    pdf.cell(0, 8, "Fee Breakdown", new_x="LMARGIN", new_y="NEXT")
    pdf.set_font("Helvetica", "", 10)
    for line in breakdown.lines:
        pdf.cell(0, 6, f"  - {line}", new_x="LMARGIN", new_y="NEXT")

    pdf.ln(4)
    pdf.set_font("Helvetica", "B", 12)
    pdf.cell(
        0,
        9,
        f"Base: Rs {breakdown.base_fee}   |   Overstay: Rs {breakdown.overstay_fee}   |   Total Paid: Rs {breakdown.total}",
        border=1,
        new_x="LMARGIN",
        new_y="NEXT",
    )

    return bytes(pdf.output())
