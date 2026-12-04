"""Geospatial helpers for straight-line haversine distance and SQL bounding boxes."""
from __future__ import annotations

import math

EARTH_RADIUS_M = 6_371_000.0
WALK_SPEED_M_PER_MIN = 80.0


def haversine_distance_m(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    """Great-circle haversine distance in meters between two WGS84 coordinates."""
    phi1 = math.radians(lat1)
    phi2 = math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lng2 - lng1)

    sin_half_phi = math.sin(dphi * 0.5)
    sin_half_lam = math.sin(dlambda * 0.5)
    a = sin_half_phi * sin_half_phi + math.cos(phi1) * math.cos(phi2) * sin_half_lam * sin_half_lam
    c = 2.0 * math.atan2(math.sqrt(a), math.sqrt(max(0.0, 1.0 - a)))
    return EARTH_RADIUS_M * c


def bounding_box(
    lat: float,
    lng: float,
    radius_km: float,
) -> tuple[float, float, float, float]:
    """
    Compute (min_lat, max_lat, min_lng, max_lng) slightly buffered (~1%) around
    *(lat, lng)* so SQL prefiltering never clips radius-edge listings due to earth curvature.
    """
    radius_m = max(0.0, float(radius_km)) * 1000.0 * 1.01
    dlat = math.degrees(radius_m / EARTH_RADIUS_M)
    min_lat = max(-90.0, lat - dlat)
    max_lat = min(90.0, lat + dlat)

    cos_lat = math.cos(math.radians(lat))
    if abs(cos_lat) < 1e-4 or min_lat <= -89.9 or max_lat >= 89.9:
        min_lng, max_lng = -180.0, 180.0
    else:
        dlng = math.degrees(radius_m / (EARTH_RADIUS_M * cos_lat))
        if dlng >= 180.0:
            min_lng, max_lng = -180.0, 180.0
        else:
            min_lng = lng - dlng
            max_lng = lng + dlng
    return min_lat, max_lat, min_lng, max_lng


def walk_minutes_approx(distance_m: float) -> int:
    """Walking duration at 80 m/min rounded up to whole minutes ('approx')."""
    if distance_m <= 0:
        return 0
    return int(math.ceil(distance_m / WALK_SPEED_M_PER_MIN))


def round_public_coord(value: float) -> float:
    """Round listing coordinates to 3 decimals (~110 m) for public privacy."""
    return round(float(value), 3)
