"""
Admin-only management & analytics endpoints (spec §11 L5).

Every endpoint in this router enforces ADMIN role via ``Depends(require_admin)``,
returning HTTP 401 when unauthenticated and HTTP 403 for USER accounts.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Response, status
from sqlalchemy.orm import Session, selectinload

from backend.auth import require_admin
from backend.database import get_db
from backend.models import GateLog, Slot, User
from backend.schemas import (
    AdminAnalyticsOut,
    AdminBookingRow,
    AdminListingModerationIn,
    AdminListingRow,
    AdminMarketplaceSummaryOut,
    AdminPaymentRow,
    GateLogOut,
    SlotMaintenanceUpdate,
    SlotOut,
)
from backend.services.analytics import (
    build_csv_export,
    build_slot_out,
    compute_admin_analytics,
    compute_admin_marketplace_summary,
    list_admin_bookings,
    list_admin_payments,
    list_slots_with_status,
)
from backend.services.listings import list_admin_listings, moderate_listing

router = APIRouter(
    prefix="/admin",
    tags=["admin"],
    dependencies=[Depends(require_admin)],
)


@router.get(
    "/analytics",
    response_model=AdminAnalyticsOut,
    summary="KPI summary and chart series over 30-day history",
)
def get_analytics(
    days: int = Query(30, ge=1, le=365),
    db: Session = Depends(get_db),
) -> AdminAnalyticsOut:
    """Return KPIs and time-series / breakdown arrays for the Admin Dashboard."""
    return compute_admin_analytics(db, days=days)


@router.get(
    "/marketplace-summary",
    response_model=AdminMarketplaceSummaryOut,
    summary="Read-only marketplace revenue, commission, localities, and negotiation summary",
)
def get_marketplace_summary(
    days: int = Query(30, ge=1, le=365),
    db: Session = Depends(get_db),
) -> AdminMarketplaceSummaryOut:
    """Return read-only marketplace gross/fee/payout totals and negotiation outcomes (ADMIN only)."""
    return compute_admin_marketplace_summary(db, days=days)


@router.get(
    "/slots",
    response_model=list[SlotOut],
    summary="List all slots with maintenance flag and canonical status",
)
def get_admin_slots(db: Session = Depends(get_db)) -> list[SlotOut]:
    """Return all slots ordered by label using canonical get_slot_status."""
    return list_slots_with_status(db)


@router.patch(
    "/slots/{slot_id}",
    response_model=SlotOut,
    summary="Toggle slot maintenance flag",
)
def update_slot_maintenance(
    slot_id: int,
    payload: SlotMaintenanceUpdate,
    db: Session = Depends(get_db),
) -> SlotOut:
    """Set ``is_maintenance`` on *slot_id* and return its updated status."""
    slot = (
        db.query(Slot)
        .options(selectinload(Slot.bookings))
        .filter(Slot.id == slot_id)
        .first()
    )
    if slot is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Slot {slot_id} not found.",
        )

    slot.is_maintenance = payload.is_maintenance
    db.commit()
    db.refresh(slot)
    return build_slot_out(slot, datetime.now(timezone.utc))


@router.get(
    "/bookings",
    response_model=list[AdminBookingRow],
    summary="Filterable list of all bookings",
)
def get_admin_bookings(
    status_filter: str | None = Query(None, alias="status"),
    zone: str | None = Query(None),
    vehicle_type: str | None = Query(None),
    search: str | None = Query(None),
    days: int = Query(30, ge=1, le=365),
    limit: int = Query(500, ge=1, le=2000),
    db: Session = Depends(get_db),
) -> list[AdminBookingRow]:
    """Return bookings across all users filtered by query params."""
    return list_admin_bookings(
        db,
        status_filter=status_filter,
        zone_filter=zone,
        vehicle_type_filter=vehicle_type,
        search=search,
        days=days,
        limit=limit,
    )


@router.get(
    "/payments",
    response_model=list[AdminPaymentRow],
    summary="Filterable list of payments",
)
def get_admin_payments(
    method: str | None = Query(None),
    days: int = Query(30, ge=1, le=365),
    limit: int = Query(500, ge=1, le=2000),
    db: Session = Depends(get_db),
) -> list[AdminPaymentRow]:
    """Return payment records across all bookings."""
    return list_admin_payments(db, method_filter=method, days=days, limit=limit)


@router.get(
    "/gate-logs",
    response_model=list[GateLogOut],
    summary="Filterable gate audit logs",
)
def get_admin_gate_logs(
    direction: str | None = Query(None),
    result: str | None = Query(None),
    days: int = Query(30, ge=1, le=365),
    limit: int = Query(500, ge=1, le=2000),
    db: Session = Depends(get_db),
) -> list[GateLogOut]:
    """Return recent gate logs with optional direction/result filters."""
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    rows = (
        db.query(GateLog)
        .filter(GateLog.timestamp >= cutoff)
        .order_by(GateLog.timestamp.desc(), GateLog.id.desc())
        .all()
    )
    filtered: list[GateLogOut] = []
    for r in rows:
        if direction and direction != "ALL" and r.direction.value != direction:
            continue
        if result and result != "ALL" and r.result.value != result:
            continue
        filtered.append(GateLogOut.model_validate(r))
        if len(filtered) >= limit:
            break
    return filtered


@router.get(
    "/csv-export",
    summary="Export bookings, payments, gate_logs, or occupancy as CSV",
)
def export_csv(
    dataset: str = Query("bookings"),
    days: int = Query(30, ge=1, le=365),
    status_filter: str | None = Query(None, alias="status"),
    zone: str | None = Query(None),
    vehicle_type: str | None = Query(None),
    search: str | None = Query(None),
    db: Session = Depends(get_db),
    _admin: User = Depends(require_admin),
) -> Response:
    """Stream CSV attachment formatted in DISPLAY_TZ."""
    try:
        filename, csv_text = build_csv_export(
            db,
            dataset=dataset,
            days=days,
            status_filter=status_filter,
            zone_filter=zone,
            vehicle_type_filter=vehicle_type,
            search=search,
        )
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    return Response(
        content=csv_text,
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get(
    "/listings",
    response_model=list[AdminListingRow],
    summary="List marketplace listings filtered by moderation status",
)
def get_admin_listings(
    status_filter: str | None = Query(None, alias="status"),
    db: Session = Depends(get_db),
) -> list[AdminListingRow]:
    """Return all listings (optionally filtered by PENDING/APPROVED/REJECTED/PAUSED)."""
    return list_admin_listings(db, status_filter=status_filter)


@router.patch(
    "/listings/{listing_id}",
    response_model=AdminListingRow,
    summary="Approve, reject (with reason), or pause a listing",
)
def patch_admin_listing(
    listing_id: int,
    payload: AdminListingModerationIn,
    db: Session = Depends(get_db),
) -> AdminListingRow:
    """Update listing moderation status (ADMIN only)."""
    return moderate_listing(db, listing_id, payload)
