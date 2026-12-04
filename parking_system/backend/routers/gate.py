"""Gate scanner endpoints: POST /gate/entry, POST /gate/exit, GET /gate/logs (spec §7.3, §7.5)."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from backend.database import get_db
from backend.models import GateLog
from backend.schemas import (
    FeeBreakdownOut,
    GateEntryOut,
    GateEntryRequest,
    GateExitOut,
    GateLogOut,
)
from backend.services.payment import process_exit_scan
from backend.services.qr_service import process_gate_entry

router = APIRouter(prefix="/gate", tags=["gate"])


@router.post(
    "/entry",
    response_model=GateEntryOut,
    summary="Validate entry QR token and open gate on success",
)
def gate_entry(
    payload: GateEntryRequest,
    db: Session = Depends(get_db),
) -> GateEntryOut:
    """Validate QR JWT and grant or deny entry (every attempt logged in gate_logs)."""
    booking, log_row = process_gate_entry(db, payload.qr_token)
    return GateEntryOut(
        result=log_row.result,
        booking_id=booking.id,
        slot_label=booking.slot.label,
        vehicle_number=booking.vehicle_number,
        status=booking.status,
        entry_time=booking.entry_time,  # type: ignore[arg-type]
        reason=log_row.reason or "Entry granted.",
    )


@router.post(
    "/exit",
    response_model=GateExitOut,
    summary="Validate exit QR token and compute parking fee breakdown",
)
def gate_exit(
    payload: GateEntryRequest,
    db: Session = Depends(get_db),
) -> GateExitOut:
    """
    Compute the fee for an ACTIVE booking.  If the fee is Rs 0 (within grace),
    the exit completes immediately without requiring a payment step (spec §7.5).
    """
    booking, breakdown, exit_dt, completed = process_exit_scan(db, payload.qr_token)
    entry_dt = booking.entry_time or booking.start_time

    return GateExitOut(
        booking_id=booking.id,
        slot_label=booking.slot.label,
        vehicle_number=booking.vehicle_number,
        vehicle_type=booking.vehicle_type,
        status=booking.status,
        entry_time=entry_dt,
        booked_end=booking.end_time,
        exit_time=exit_dt,
        payment_required=not completed,
        completed=completed,
        receipt_url=f"/bookings/{booking.id}/receipt.pdf" if completed else None,
        breakdown=FeeBreakdownOut(
            base_fee=breakdown.base_fee,
            overstay_fee=breakdown.overstay_fee,
            total=breakdown.total,
            duration_minutes=breakdown.duration_minutes,
            lines=breakdown.lines,
        ),
    )


@router.get(
    "/logs",
    response_model=list[GateLogOut],
    summary="List recent gate entry/exit log entries",
)
def list_gate_logs(
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db),
) -> list[GateLogOut]:
    """Return recent gate audit log records ordered newest-first."""
    rows = (
        db.query(GateLog)
        .order_by(GateLog.timestamp.desc(), GateLog.id.desc())
        .limit(limit)
        .all()
    )
    return [GateLogOut.model_validate(r) for r in rows]
