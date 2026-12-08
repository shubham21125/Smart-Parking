"""Payment and PDF receipt endpoints (spec §7.5)."""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy.orm import Session, selectinload

from backend.database import get_db
from backend.models import Booking, BookingStatus, Payment
from backend.schemas import PaymentOut, PaymentPayRequest
from backend.services.fee_engine import calculate_booking_fee
from backend.services.payment import process_mock_payment
from backend.services.receipt import generate_receipt_pdf

router = APIRouter(tags=["payments"])


@router.post(
    "/payments/pay",
    response_model=PaymentOut,
    summary="Simulate mock card or UPI payment and complete exit",
)
def pay_booking(
    payload: PaymentPayRequest,
    db: Session = Depends(get_db),
) -> PaymentOut:
    """Validate mock payment credentials, store payment, complete booking, log EXIT GRANTED."""
    booking, payment, breakdown = process_mock_payment(db, payload)
    return PaymentOut(
        payment_id=payment.id,
        booking_id=booking.id,
        slot_label=booking.slot.label,
        vehicle_number=booking.vehicle_number,
        booking_status=booking.status,
        amount=breakdown.total,
        base_fee=breakdown.base_fee,
        overstay_fee=breakdown.overstay_fee,
        method=payment.method,
        status=payment.status,
        paid_at=payment.paid_at,  # type: ignore[arg-type]
        exit_time=booking.exit_time,  # type: ignore[arg-type]
        receipt_url=f"/payments/{payment.id}/receipt",
        platform_fee=int(payment.platform_fee or 0),
        owner_earning=int(payment.owner_earning or 0),
        commission_pct_snapshot=int(booking.commission_pct_snapshot or 0),
    )


@router.get(
    "/payments/{payment_id}/receipt",
    summary="Download PDF receipt for a completed payment",
)
def get_payment_receipt(
    payment_id: int,
    db: Session = Depends(get_db),
) -> Response:
    """Generate and return a PDF receipt for *payment_id*."""
    payment = (
        db.query(Payment)
        .options(
            selectinload(Payment.booking).selectinload(Booking.slot),
            selectinload(Payment.booking).selectinload(Booking.listing),
        )
        .filter(Payment.id == payment_id)
        .first()
    )
    if payment is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Payment #{payment_id} not found.",
        )

    booking = payment.booking
    entry_dt = booking.entry_time or booking.start_time
    exit_dt = booking.exit_time or payment.paid_at or entry_dt
    breakdown = calculate_booking_fee(booking, entry=entry_dt, exit_dt=exit_dt)
    pdf_bytes = generate_receipt_pdf(booking, breakdown, payment=payment)

    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="receipt_booking_{booking.id}.pdf"'},
    )


@router.get(
    "/bookings/{booking_id}/receipt.pdf",
    summary="Download PDF receipt for any COMPLETED booking (including zero-fee exits)",
)
def get_booking_receipt(
    booking_id: int,
    db: Session = Depends(get_db),
) -> Response:
    """Generate and return a PDF receipt for a completed booking (paid or zero-fee)."""
    booking = (
        db.query(Booking)
        .options(
            selectinload(Booking.slot),
            selectinload(Booking.listing),
            selectinload(Booking.payments),
        )
        .filter(Booking.id == booking_id)
        .first()
    )
    if booking is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Booking #{booking_id} not found.",
        )

    if booking.status != BookingStatus.COMPLETED:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Receipt only available for COMPLETED bookings (status: {booking.status.value}).",
        )

    entry_dt = booking.entry_time or booking.start_time
    exit_dt = booking.exit_time or entry_dt
    breakdown = calculate_booking_fee(booking, entry=entry_dt, exit_dt=exit_dt)
    payment = booking.payments[-1] if booking.payments else None
    pdf_bytes = generate_receipt_pdf(booking, breakdown, payment=payment)

    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="receipt_booking_{booking.id}.pdf"'},
    )
