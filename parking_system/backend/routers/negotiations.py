"""Turn-based price negotiation endpoints (SPEC V3 §7 + approved action route)."""
from __future__ import annotations

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.orm import Session

from backend.auth import get_current_user
from backend.database import get_db
from backend.models import NegotiationStatus, User
from backend.schemas import (
    NegotiationActionIn,
    NegotiationDetailOut,
    NegotiationOut,
    NegotiationSeenOut,
    NegotiationStartIn,
    NegotiationSummaryOut,
)
from backend.services.negotiation import (
    get_negotiation_detail,
    get_negotiation_summary,
    list_negotiations,
    mark_negotiation_seen,
    perform_negotiation_action,
    start_negotiation,
)

router = APIRouter(prefix="/negotiations", tags=["negotiations"])


@router.get(
    "/summary",
    response_model=NegotiationSummaryOut,
    summary="Unread counts, awaiting-action badge, and open negotiations summary",
)
def get_summary(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> NegotiationSummaryOut:
    return get_negotiation_summary(db, current_user)


@router.get(
    "",
    response_model=list[NegotiationOut],
    summary="List negotiations for the authenticated driver or listing owner",
)
def get_negotiations(
    role: str | None = Query(None, pattern="^(renter|owner|all)$"),
    status_filter: NegotiationStatus | None = Query(None, alias="status"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> list[NegotiationOut]:
    return list_negotiations(
        db,
        current_user,
        role_filter=role,
        status_filter=status_filter,
    )


@router.post(
    "",
    response_model=NegotiationDetailOut,
    status_code=status.HTTP_201_CREATED,
    summary="Start a price negotiation on an approved negotiable listing",
)
def post_negotiation(
    payload: NegotiationStartIn,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> NegotiationDetailOut:
    return start_negotiation(db, current_user, payload)


@router.get(
    "/{negotiation_id}",
    response_model=NegotiationDetailOut,
    summary="Fetch full negotiation thread, events, booking ticket (if accepted), or fallback defaults",
)
def get_negotiation(
    negotiation_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> NegotiationDetailOut:
    return get_negotiation_detail(db, current_user, negotiation_id)


@router.post(
    "/{negotiation_id}/action",
    response_model=NegotiationDetailOut,
    summary="Perform COUNTER, ACCEPT, REJECT, or WITHDRAW on an open negotiation",
)
def post_negotiation_action(
    negotiation_id: int,
    payload: NegotiationActionIn,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> NegotiationDetailOut:
    return perform_negotiation_action(db, current_user, negotiation_id, payload)


@router.post(
    "/{negotiation_id}/seen",
    response_model=NegotiationSeenOut,
    summary="Mark all events in a negotiation thread as seen by the caller",
)
def post_negotiation_seen(
    negotiation_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
) -> NegotiationSeenOut:
    return mark_negotiation_seen(db, current_user, negotiation_id)
