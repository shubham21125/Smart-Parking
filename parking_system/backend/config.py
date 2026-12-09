"""Application settings loaded from environment / .env (spec §5)."""
from __future__ import annotations

import os
from pathlib import Path

from dotenv import load_dotenv
from pydantic import BaseModel

_ENV_PATH = Path(__file__).resolve().parent.parent / ".env"
load_dotenv(_ENV_PATH, override=False)


def _require_env(name: str) -> str:
    """Read a required secret/credential from the environment without hard-coding defaults."""
    value = os.getenv(name)
    if not value:
        raise RuntimeError(
            f"Required environment variable '{name}' is not set. "
            f"Copy .env.example to .env and configure it."
        )
    return value


class Settings(BaseModel):
    """Typed application settings."""

    # Secrets (required in .env / environment — never hard-coded)
    jwt_secret: str
    qr_secret: str
    admin_username: str
    admin_password: str

    # Non-secret configuration defaults
    display_tz: str = "Asia/Kolkata"
    video_source: str = "synthetic"
    database_url: str = "sqlite:///./parking.db"
    detection_threshold: int = 500
    vision_interval: int = 3

    # ParkShare V3 configuration defaults
    demo_center_lat: float = 12.9716
    demo_center_lng: float = 77.5946
    demo_city: str = "Bengaluru"
    commission_pct: int = 15
    negotiation_turn_minutes: float = 30.0
    negotiation_cooldown_minutes: int = 60
    negotiation_max_renter_offers: int = 3
    negotiation_max_owner_counters: int = 3
    search_rate_limit_per_min: int = 60


def load_settings() -> Settings:
    """Instantiate Settings from the current environment."""
    raw_turn_min = float(os.getenv("NEGOTIATION_TURN_MINUTES", "30"))
    clamped_turn_min = max(0.01, raw_turn_min)
    raw_commission = int(os.getenv("COMMISSION_PCT", "15"))
    clamped_commission = max(0, min(100, raw_commission))
    scope = os.getenv("NEGOTIATION_SCOPE", "FULL").strip().upper()
    default_renter_offers = "1" if scope == "SIMPLE" else "3"
    default_owner_counters = "0" if scope == "SIMPLE" else "3"
    max_renter_offers = max(
        1, int(os.getenv("NEGOTIATION_MAX_RENTER_OFFERS", default_renter_offers))
    )
    max_owner_counters = max(
        0, int(os.getenv("NEGOTIATION_MAX_OWNER_COUNTERS", default_owner_counters))
    )
    return Settings(
        jwt_secret=_require_env("JWT_SECRET"),
        qr_secret=_require_env("QR_SECRET"),
        admin_username=_require_env("ADMIN_USERNAME"),
        admin_password=_require_env("ADMIN_PASSWORD"),
        display_tz=os.getenv("DISPLAY_TZ", "Asia/Kolkata"),
        video_source=os.getenv("VIDEO_SOURCE", "synthetic"),
        database_url=os.getenv("DATABASE_URL", "sqlite:///./parking.db"),
        detection_threshold=int(os.getenv("DETECTION_THRESHOLD", "500")),
        vision_interval=int(os.getenv("VISION_INTERVAL", "3")),
        demo_center_lat=float(os.getenv("DEMO_CENTER_LAT", "12.9716")),
        demo_center_lng=float(os.getenv("DEMO_CENTER_LNG", "77.5946")),
        demo_city=os.getenv("DEMO_CITY", "Bengaluru").strip() or "Bengaluru",
        commission_pct=clamped_commission,
        negotiation_turn_minutes=clamped_turn_min,
        negotiation_cooldown_minutes=max(1, int(os.getenv("NEGOTIATION_COOLDOWN_MINUTES", "60"))),
        negotiation_max_renter_offers=max_renter_offers,
        negotiation_max_owner_counters=max_owner_counters,
        search_rate_limit_per_min=max(1, int(os.getenv("SEARCH_RATE_LIMIT_PER_MIN", "60"))),
    )


settings = load_settings()
