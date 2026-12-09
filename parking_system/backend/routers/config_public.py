"""Public runtime config & locality discovery metadata (SPEC V3 §4)."""
from __future__ import annotations

from collections import defaultdict

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from backend.config import settings
from backend.database import get_db
from backend.models import Listing, ListingStatus
from backend.schemas import DemoCenterOut, PublicConfigOut, PublicCoordOut
from backend.services.geo import round_public_coord

router = APIRouter(prefix="/config", tags=["config"])

_FALLBACK_LOCALITY_COORDS: dict[str, tuple[float, float]] = {
    "MG Road": (12.9716, 77.5946),
    "Indiranagar": (12.9784, 77.6408),
    "Koramangala": (12.9352, 77.6245),
}


@router.get(
    "/public",
    response_model=PublicConfigOut,
    summary="Non-secret demo center coordinates, localities list, and marketplace bounds",
)
def get_public_config(db: Session = Depends(get_db)) -> PublicConfigOut:
    rows = (
        db.query(Listing.locality, Listing.lat, Listing.lng)
        .filter(Listing.status == ListingStatus.APPROVED)
        .order_by(Listing.locality.asc(), Listing.id.asc())
        .all()
    )
    coords_acc: dict[str, list[tuple[float, float]]] = defaultdict(list)
    for loc, lat, lng in rows:
        if loc:
            coords_acc[loc].append((float(lat), float(lng)))

    locality_centers: dict[str, PublicCoordOut] = {}
    for loc, pts in coords_acc.items():
        avg_lat = sum(p[0] for p in pts) / len(pts)
        avg_lng = sum(p[1] for p in pts) / len(pts)
        locality_centers[loc] = PublicCoordOut(
            lat=round_public_coord(avg_lat),
            lng=round_public_coord(avg_lng),
        )

    for loc, (dlat, dlng) in _FALLBACK_LOCALITY_COORDS.items():
        if loc not in locality_centers:
            locality_centers[loc] = PublicCoordOut(
                lat=round_public_coord(dlat),
                lng=round_public_coord(dlng),
            )

    localities = sorted(locality_centers.keys())
    return PublicConfigOut(
        demo_center=DemoCenterOut(
            lat=float(settings.demo_center_lat),
            lng=float(settings.demo_center_lng),
            city=settings.demo_city,
        ),
        localities=localities,
        locality_centers=locality_centers,
        display_tz=settings.display_tz,
        commission_pct=settings.commission_pct,
        negotiation_turn_minutes=settings.negotiation_turn_minutes,
        negotiation_cooldown_minutes=settings.negotiation_cooldown_minutes,
        negotiation_max_renter_offers=settings.negotiation_max_renter_offers,
        negotiation_max_owner_counters=settings.negotiation_max_owner_counters,
        radius_options_km=[1, 2, 5, 10],
        min_offer_pct=50,
        max_offer_pct=100,
    )
