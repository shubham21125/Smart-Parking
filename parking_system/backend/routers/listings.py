"""Host & public listing endpoints (SPEC V3 §6 + Amendment A §A4)."""
from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from backend.auth import decode_access_token, get_current_user
from backend.database import get_db
from backend.models import BookingStatus, User
from backend.schemas import (
    AvailabilityBlockIn,
    AvailabilityBlockOut,
    AvailabilityWindowOut,
    ListingAvailabilityConfigOut,
    ListingAvailabilityPreviewIn,
    ListingAvailabilityPreviewOut,
    ListingAvailabilityPutIn,
    ListingCreateIn,
    ListingDeleteResultOut,
    ListingOwnerOut,
    ListingPauseIn,
    ListingPublicAvailabilityOut,
    ListingPublicOut,
    ListingQuoteIn,
    ListingQuoteOut,
    ListingSearchIn,
    ListingSearchOut,
    ListingUpdateIn,
    OwnerEarningsOut,
    OwnerListingBookingOut,
    QuickSellIn,
)
from backend.services.search import enforce_search_rate_limit, search_listings
from backend.services.listings import (
    add_listing_block,
    create_listing,
    create_quick_sell_window,
    delete_or_archive_listing,
    get_listing_or_404,
    get_owner_earnings,
    get_owner_listing_bookings,
    get_public_availability,
    list_my_listings,
    preview_unsaved_availability,
    quote_listing,
    remove_listing_block,
    set_listing_paused,
    to_listing_public_out,
    update_listing,
    update_listing_availability,
)

router = APIRouter(tags=["listings"])
_optional_bearer = HTTPBearer(auto_error=False)


def _get_optional_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(_optional_bearer),
    db: Session = Depends(get_db),
) -> User | None:
    if credentials is None or not credentials.credentials:
        return None
    try:
        payload = decode_access_token(credentials.credentials)
        user_id = int(payload["sub"])
    except (HTTPException, KeyError, TypeError, ValueError):
        return None
    return db.query(User).filter(User.id == user_id).first()


def _parse_optional_iso_dt(raw: str | None, field: str) -> datetime | None:
    if raw is None or not raw.strip():
        return None
    try:
        parsed = datetime.fromisoformat(raw.strip().replace("Z", "+00:00"))
    except ValueError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Invalid '{field}' ISO datetime.",
        ) from exc
    if parsed.tzinfo is None or parsed.utcoffset() is None:
        raise HTTPException(
            status_code=422,
            detail=f"'{field}' must include a timezone offset.",
        )
    return parsed.astimezone(timezone.utc)


@router.post(
    "/listings/search",
    response_model=ListingSearchOut,
    summary="Search nearest vacant parking spots matching window, vehicle type, and radius",
)
def post_search_listings(
    request: Request,
    payload: ListingSearchIn,
    db: Session = Depends(get_db),
) -> ListingSearchOut:
    client_host = request.client.host if request.client and request.client.host else "unknown"
    enforce_search_rate_limit(client_host)
    return search_listings(db, payload)


@router.post(
    "/listings/availability/preview",
    response_model=ListingAvailabilityPreviewOut,
    summary="Stateless 14-day draft availability preview (creates nothing)",
)
def post_availability_preview(
    payload: ListingAvailabilityPreviewIn,
    _current_user: User = Depends(get_current_user),
) -> ListingAvailabilityPreviewOut:
    return preview_unsaved_availability(payload)


@router.post(
    "/listings",
    response_model=ListingOwnerOut,
    status_code=status.HTTP_201_CREATED,
    summary="Create a new private spot listing (starts as PENDING approval)",
)
def post_create_listing(
    payload: ListingCreateIn,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> ListingOwnerOut:
    return create_listing(db, current_user, payload)


@router.get(
    "/me/listings",
    response_model=list[ListingOwnerOut],
    summary="List all listings owned by the authenticated user",
)
def get_my_listings(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[ListingOwnerOut]:
    return list_my_listings(db, current_user)


@router.get(
    "/listings/{listing_id}",
    response_model=ListingPublicOut,
    summary="Get listing details (address_private revealed only to owner, ADMIN, or active/reserved booker)",
)
def get_listing_detail(
    listing_id: int,
    current_user: User | None = Depends(_get_optional_user),
    db: Session = Depends(get_db),
) -> ListingPublicOut:
    listing = get_listing_or_404(db, listing_id)
    return to_listing_public_out(db, listing, current_user)


@router.put(
    "/listings/{listing_id}",
    response_model=ListingOwnerOut,
    summary="Update an owned private listing's details and pricing",
)
def put_update_listing(
    listing_id: int,
    payload: ListingUpdateIn,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> ListingOwnerOut:
    return update_listing(db, current_user, listing_id, payload)


@router.patch(
    "/listings/{listing_id}/pause",
    response_model=ListingOwnerOut,
    summary="Pause or resume an already-approved owned listing",
)
def patch_pause_listing(
    listing_id: int,
    payload: ListingPauseIn,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> ListingOwnerOut:
    return set_listing_paused(db, current_user, listing_id, payload.paused)


@router.delete(
    "/listings/{listing_id}",
    response_model=ListingDeleteResultOut,
    summary="Delete an unused listing or pause a listing with historical records",
)
def delete_listing(
    listing_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> ListingDeleteResultOut:
    return delete_or_archive_listing(db, current_user, listing_id)


@router.put(
    "/listings/{listing_id}/availability",
    response_model=ListingAvailabilityConfigOut,
    summary="Atomically replace listing availability mode, validity, rules, windows, and min/max stay",
)
def put_listing_availability(
    listing_id: int,
    payload: ListingAvailabilityPutIn,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> ListingAvailabilityConfigOut:
    return update_listing_availability(db, current_user, listing_id, payload)


@router.get(
    "/listings/{listing_id}/availability",
    response_model=ListingPublicAvailabilityOut,
    summary="Public merged availability intervals and busy periods (max 31 days)",
)
def get_listing_availability(
    listing_id: int,
    from_param: str | None = Query(None, alias="from"),
    to_param: str | None = Query(None, alias="to"),
    current_user: User | None = Depends(_get_optional_user),
    db: Session = Depends(get_db),
) -> ListingPublicAvailabilityOut:
    from_dt = _parse_optional_iso_dt(from_param, "from")
    to_dt = _parse_optional_iso_dt(to_param, "to")
    return get_public_availability(
        db,
        listing_id,
        from_dt=from_dt,
        to_dt=to_dt,
        current_user=current_user,
    )


@router.post(
    "/listings/{listing_id}/blocks",
    response_model=AvailabilityBlockOut,
    status_code=status.HTTP_201_CREATED,
    summary="Add an unavailability block to an owned listing",
)
def post_listing_block(
    listing_id: int,
    payload: AvailabilityBlockIn,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> AvailabilityBlockOut:
    block = add_listing_block(
        db,
        current_user,
        listing_id,
        start_utc=payload.start_utc,
        end_utc=payload.end_utc,
        reason=payload.reason,
    )
    return AvailabilityBlockOut.model_validate(block)


@router.delete(
    "/listings/{listing_id}/blocks/{block_id}",
    summary="Remove an unavailability block from an owned listing",
)
def delete_listing_block(
    listing_id: int,
    block_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> dict[str, bool]:
    remove_listing_block(db, current_user, listing_id, block_id)
    return {"deleted": True}


@router.post(
    "/listings/{listing_id}/quick-sell",
    response_model=AvailabilityWindowOut,
    status_code=status.HTTP_201_CREATED,
    summary="Open a listing immediately for N hours or until a local wall-clock time",
)
def post_quick_sell(
    listing_id: int,
    payload: QuickSellIn,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> AvailabilityWindowOut:
    win = create_quick_sell_window(db, current_user, listing_id, payload)
    return AvailabilityWindowOut.model_validate(win)


@router.post(
    "/listings/{listing_id}/quote",
    response_model=ListingQuoteOut,
    summary="Quote price and availability fit for a booking window on a listing",
)
def post_listing_quote(
    listing_id: int,
    payload: ListingQuoteIn,
    db: Session = Depends(get_db),
) -> ListingQuoteOut:
    return quote_listing(db, listing_id, payload)


@router.get(
    "/me/earnings",
    response_model=OwnerEarningsOut,
    summary="Owner earnings summary across caller's PRIVATE listings",
)
def get_my_earnings(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> OwnerEarningsOut:
    return get_owner_earnings(db, current_user)


@router.get(
    "/me/listing-bookings",
    response_model=list[OwnerListingBookingOut],
    summary="Masked booking list across caller's owned PRIVATE listings",
)
def get_my_listing_bookings(
    status_param: str | None = Query(None, alias="status"),
    limit: int = Query(50, ge=1, le=200),
    listing_id: int | None = Query(None, ge=1),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[OwnerListingBookingOut]:
    parsed_status: BookingStatus | None = None
    if status_param is not None and status_param.strip():
        try:
            parsed_status = BookingStatus(status_param.strip().upper())
        except ValueError as exc:
            raise HTTPException(
                status_code=422,
                detail=f"Invalid booking status filter '{status_param}'.",
            ) from exc
    return get_owner_listing_bookings(
        db,
        current_user,
        status_filter=parsed_status,
        limit=limit,
        listing_id=listing_id,
    )
