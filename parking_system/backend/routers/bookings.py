"""Booking endpoints: create, list, cancel, and QR PNG retrieval."""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Response, status
from sqlalchemy.orm import Session

from backend.auth import get_current_user
from backend.database import get_db
from backend.models import Booking, BookingStatus, ListingType, User, UserRole
from backend.schemas import BookingCreate, BookingOut
from backend.services.booking import cancel_booking, create_booking, list_user_bookings
from backend.services.qr_service import create_qr_token, generate_qr_png, get_qr_path

router = APIRouter(prefix="/bookings", tags=["bookings"])


def _to_booking_out(booking: Booking) -> BookingOut:
    qr_token: str | None = None
    qr_url: str | None = None
    if booking.status in (BookingStatus.RESERVED, BookingStatus.ACTIVE):
        qr_token = create_qr_token(booking)
        qr_url = f"/bookings/{booking.id}/qr.png"

    listing = getattr(booking, "listing", None)
    address_private: str | None = None
    if (
        listing is not None
        and listing.type == ListingType.PRIVATE
        and booking.status in (BookingStatus.RESERVED, BookingStatus.ACTIVE)
    ):
        address_private = listing.address_private

    return BookingOut(
        id=booking.id,
        user_id=booking.user_id,
        slot_id=booking.slot_id,
        listing_id=booking.listing_id,
        listing_title=listing.title if listing is not None else None,
        slot_label=booking.slot.label,
        zone=booking.slot.zone,
        vehicle_number=booking.vehicle_number,
        vehicle_type=booking.vehicle_type,
        start_time=booking.start_time,
        end_time=booking.end_time,
        status=booking.status,
        entry_time=booking.entry_time,
        exit_time=booking.exit_time,
        rate_snapshot=booking.rate_snapshot,
        commission_pct_snapshot=booking.commission_pct_snapshot,
        negotiation_id=booking.negotiation_id,
        address_private=address_private,
        created_at=booking.created_at,
        qr_token=qr_token,
        qr_url=qr_url,
    )


@router.post(
    "",
    response_model=BookingOut,
    status_code=status.HTTP_201_CREATED,
    summary="Create a new parking reservation and signed QR PNG",
)
def post_booking(
    payload: BookingCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> BookingOut:
    """Create a RESERVED booking after validating all §7.2 constraints."""
    booking = create_booking(db, current_user, payload)
    return _to_booking_out(booking)


@router.get(
    "",
    response_model=list[BookingOut],
    summary="List the current user's bookings",
)
def get_bookings(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[BookingOut]:
    """List bookings owned by the authenticated user (lazily expires stale ones)."""
    bookings = list_user_bookings(db, current_user)
    return [_to_booking_out(b) for b in bookings]


@router.get(
    "/{booking_id}/qr.png",
    summary="Download the signed QR code PNG for a booking",
)
def get_booking_qr_png(
    booking_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> Response:
    """Return the signed QR PNG image (owner or ADMIN only)."""
    booking = db.query(Booking).filter(Booking.id == booking_id).first()
    if booking is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail=f"Booking {booking_id} not found.",
        )

    if booking.user_id != current_user.id and current_user.role != UserRole.ADMIN:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="You can only access QR codes for your own bookings.",
        )

    qr_path = get_qr_path(booking.id)
    if not qr_path.exists():
        qr_path = generate_qr_png(booking)

    return Response(content=qr_path.read_bytes(), media_type="image/png")


@router.delete(
    "/{booking_id}",
    response_model=BookingOut,
    summary="Cancel a RESERVED booking",
)
def delete_booking(
    booking_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> BookingOut:
    """Cancel a RESERVED booking owned by the current user."""
    booking = cancel_booking(db, current_user, booking_id)
    return _to_booking_out(booking)
