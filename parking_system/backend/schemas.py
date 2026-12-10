"""Pydantic request/response schemas for Layers 1 and 2."""
from __future__ import annotations

from datetime import datetime, timezone
from enum import Enum

from pydantic import BaseModel, Field, field_validator, model_validator

from backend.models import (
    AvailabilityMode,
    BookingStatus,
    GateDirection,
    GateResult,
    ListingStatus,
    ListingType,
    NegotiationActorRole,
    NegotiationEventKind,
    NegotiationStatus,
    NegotiationTurn,
    PaymentMethod,
    PaymentStatus,
    UserRole,
    VehicleType,
    VehicleTypesAllowed,
)


# ---------------------------------------------------------------------------
# Layer 1 — Vision & Slots
# ---------------------------------------------------------------------------

class SlotDisplayStatus(str, Enum):
    """Display status of a slot, computed by get_slot_status() (SPEC §7.1 + V3 §2a)."""
    MAINTENANCE = "MAINTENANCE"
    UNAVAILABLE = "UNAVAILABLE"
    OCCUPIED = "OCCUPIED"
    RESERVED = "RESERVED"
    VACANT = "VACANT"


class SlotBookingWindow(BaseModel):
    """Non-PII booked time window displayed on slots so users avoid 409 overlaps."""
    start_time: datetime
    end_time: datetime
    status: BookingStatus


class SlotOut(BaseModel):
    """Slot information returned by GET /slots."""
    id: int
    label: str
    zone: str
    is_maintenance: bool
    cv_occupied: bool
    cv_updated_at: datetime | None
    status: SlotDisplayStatus
    upcoming_bookings: list[SlotBookingWindow] = []

    model_config = {"from_attributes": True}


class VisionStatusOut(BaseModel):
    """Returned by GET /vision/status."""
    status: str           # "starting" | "online" | "camera offline"
    last_update: datetime | None
    free_slots: int
    total_slots: int
    source: str


# ---------------------------------------------------------------------------
# Layer 2 — Auth & Users
# ---------------------------------------------------------------------------

class UserRegister(BaseModel):
    """Request body for POST /auth/register."""
    name: str = Field(..., min_length=1, max_length=255)
    email: str = Field(..., min_length=3, max_length=255)
    password: str = Field(..., min_length=6, max_length=128)

    @field_validator("name")
    @classmethod
    def _strip_name(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Name cannot be blank.")
        return cleaned

    @field_validator("email")
    @classmethod
    def _validate_email(cls, v: str) -> str:
        cleaned = v.strip().lower()
        if "@" not in cleaned or "." not in cleaned.split("@", 1)[1]:
            raise ValueError("Invalid email address format.")
        return cleaned


class UserLogin(BaseModel):
    """Request body for POST /auth/login (accepts email or admin username)."""
    email: str = Field(..., min_length=1, max_length=255)
    password: str = Field(..., min_length=1, max_length=128)

    @field_validator("email")
    @classmethod
    def _normalize_identifier(cls, v: str) -> str:
        cleaned = v.strip().lower()
        if not cleaned:
            raise ValueError("Email or username is required.")
        return cleaned


class UserOut(BaseModel):
    """Public user representation (never includes password_hash)."""
    id: int
    name: str
    email: str
    role: UserRole
    created_at: datetime

    model_config = {"from_attributes": True}


class TokenOut(BaseModel):
    """Returned on successful register or login."""
    access_token: str
    token_type: str = "bearer"
    user: UserOut


# ---------------------------------------------------------------------------
# Layer 2 — Bookings
# ---------------------------------------------------------------------------

def _ensure_utc_aware(value: datetime) -> datetime:
    """Reject naive datetimes (spec §5) and normalize aware datetimes to UTC."""
    if value.tzinfo is None or value.utcoffset() is None:
        raise ValueError("Datetime must include a timezone offset (naive datetimes are not allowed).")
    return value.astimezone(timezone.utc)


class BookingCreate(BaseModel):
    """Request body for POST /bookings (supports slot_id OR listing_id auto-selection)."""
    slot_id: int | None = Field(None, ge=1)
    listing_id: int | None = Field(None, ge=1)
    vehicle_number: str = Field(..., min_length=3, max_length=32)
    vehicle_type: VehicleType
    start_time: datetime
    end_time: datetime

    @field_validator("vehicle_number")
    @classmethod
    def _clean_vehicle(cls, v: str) -> str:
        cleaned = v.strip().upper()
        if len(cleaned) < 3:
            raise ValueError("Vehicle number must be at least 3 characters.")
        return cleaned

    @field_validator("start_time", "end_time")
    @classmethod
    def _require_tz_aware(cls, v: datetime) -> datetime:
        return _ensure_utc_aware(v)

    @model_validator(mode="after")
    def _require_target(self) -> "BookingCreate":
        if self.slot_id is None and self.listing_id is None:
            raise ValueError("Either slot_id or listing_id is required.")
        return self


class BookingOut(BaseModel):
    """Booking representation returned by booking endpoints."""
    id: int
    user_id: int
    slot_id: int
    listing_id: int | None = None
    listing_title: str | None = None
    slot_label: str
    zone: str
    vehicle_number: str
    vehicle_type: VehicleType
    start_time: datetime
    end_time: datetime
    status: BookingStatus
    entry_time: datetime | None
    exit_time: datetime | None
    rate_snapshot: int | None = None
    commission_pct_snapshot: int | None = None
    negotiation_id: int | None = None
    address_private: str | None = None
    created_at: datetime
    qr_token: str | None = None
    qr_url: str | None = None

    model_config = {"from_attributes": True}


# ---------------------------------------------------------------------------
# Layer 3 — Gate Scanner & Logs
# ---------------------------------------------------------------------------

class GateEntryRequest(BaseModel):
    """Request body for POST /gate/entry."""
    qr_token: str = Field(..., min_length=1)


class GateEntryOut(BaseModel):
    """Returned when POST /gate/entry grants access."""
    result: GateResult
    booking_id: int
    slot_label: str
    vehicle_number: str
    status: BookingStatus
    entry_time: datetime
    reason: str


class GateLogOut(BaseModel):
    """Audit row returned by GET /gate/logs."""
    id: int
    timestamp: datetime
    direction: GateDirection
    booking_id: int | None
    result: GateResult
    reason: str | None

    model_config = {"from_attributes": True}


# ---------------------------------------------------------------------------
# Layer 4 — Fee Breakdown, Exit Scan & Mock Payment
# ---------------------------------------------------------------------------

class FeeBreakdownOut(BaseModel):
    """Fee breakdown serialized in Rs (whole rupees)."""
    base_fee: int
    overstay_fee: int
    total: int
    duration_minutes: int
    currency: str = "Rs"
    lines: list[str]


class GateExitOut(BaseModel):
    """Returned by POST /gate/exit."""
    booking_id: int
    slot_label: str
    vehicle_number: str
    vehicle_type: VehicleType
    status: BookingStatus
    entry_time: datetime
    booked_end: datetime
    exit_time: datetime
    payment_required: bool
    completed: bool
    receipt_url: str | None = None
    breakdown: FeeBreakdownOut


class PaymentPayRequest(BaseModel):
    """Request body for POST /payments/pay."""
    booking_id: int = Field(..., ge=1)
    method: PaymentMethod
    qr_token: str | None = None
    card_number: str | None = None
    card_expiry: str | None = None
    card_cvv: str | None = None
    upi_id: str | None = None


class PaymentOut(BaseModel):
    """Returned after a successful mock payment."""
    payment_id: int
    booking_id: int
    slot_label: str
    vehicle_number: str
    booking_status: BookingStatus
    amount: int
    base_fee: int
    overstay_fee: int
    currency: str = "Rs"
    method: PaymentMethod
    status: PaymentStatus
    paid_at: datetime
    exit_time: datetime
    receipt_url: str
    platform_fee: int = 0
    owner_earning: int = 0
    commission_pct_snapshot: int = 0


# ---------------------------------------------------------------------------
# Layer 5 — Admin Analytics, Maintenance & Export
# ---------------------------------------------------------------------------

class SlotMaintenanceUpdate(BaseModel):
    """Request body for PATCH /admin/slots/{slot_id}."""
    is_maintenance: bool


class DailyRevenuePoint(BaseModel):
    date: str
    revenue_rs: int
    bookings: int


class HourlyPeakPoint(BaseModel):
    hour: int
    label: str
    arrivals: int
    avg_occupancy_pct: float


class WeekdayDemandPoint(BaseModel):
    weekday: str
    bookings: int
    revenue_rs: int


class VehicleMixPoint(BaseModel):
    vehicle_type: str
    count: int
    revenue_rs: int


class ZoneUtilizationPoint(BaseModel):
    zone: str
    bookings: int
    revenue_rs: int
    total_slots: int
    current_occupied: int


class OccupancyTrendPoint(BaseModel):
    timestamp: datetime
    occupied_slots: int
    total_slots: int
    occupancy_pct: float


class AdminAnalyticsOut(BaseModel):
    """KPI summary and chart series for the Admin Dashboard."""
    days: int
    display_tz: str
    total_revenue_rs: int
    base_revenue_rs: int
    overstay_revenue_rs: int
    total_bookings: int
    completed_bookings: int
    expired_bookings: int
    cancelled_bookings: int
    active_bookings: int
    reserved_bookings: int
    no_show_rate_pct: float
    avg_duration_minutes: float
    total_slots: int
    free_slots: int
    occupied_slots: int
    maintenance_slots: int
    current_occupancy_pct: float
    daily_revenue: list[DailyRevenuePoint]
    hourly_peaks: list[HourlyPeakPoint]
    weekday_demand: list[WeekdayDemandPoint]
    vehicle_mix: list[VehicleMixPoint]
    zone_utilization: list[ZoneUtilizationPoint]
    occupancy_trend: list[OccupancyTrendPoint]


class AdminBookingRow(BaseModel):
    """Enriched booking row for admin filtering and display."""
    id: int
    user_name: str
    user_email: str
    slot_label: str
    zone: str
    vehicle_number: str
    vehicle_type: VehicleType
    start_time: datetime
    end_time: datetime
    status: BookingStatus
    entry_time: datetime | None
    exit_time: datetime | None
    amount_rs: int
    created_at: datetime


class AdminPaymentRow(BaseModel):
    """Enriched payment row for admin filtering and display."""
    id: int
    booking_id: int
    slot_label: str
    vehicle_number: str
    vehicle_type: VehicleType
    amount_rs: int
    base_fee_rs: int
    overstay_fee_rs: int
    platform_fee_rs: int = 0
    owner_earning_rs: int = 0
    method: PaymentMethod
    status: PaymentStatus
    paid_at: datetime | None


# ---------------------------------------------------------------------------
# ParkShare V3 + Amendment A — Public Config, Listings & Availability
# ---------------------------------------------------------------------------

class DemoCenterOut(BaseModel):
    lat: float
    lng: float
    city: str


class PublicCoordOut(BaseModel):
    lat: float
    lng: float


class PublicConfigOut(BaseModel):
    demo_center: DemoCenterOut
    localities: list[str]
    locality_centers: dict[str, PublicCoordOut] = {}
    display_tz: str
    commission_pct: int
    negotiation_turn_minutes: float
    negotiation_cooldown_minutes: int
    negotiation_max_renter_offers: int = 3
    negotiation_max_owner_counters: int = 3
    radius_options_km: list[int]
    min_offer_pct: int = 50
    max_offer_pct: int = 100


class TimeSpanOut(BaseModel):
    start: datetime
    end: datetime


class AvailabilityRuleIn(BaseModel):
    weekday: int = Field(..., ge=0, le=6)
    start_time: str = Field(..., min_length=4, max_length=5)
    end_time: str = Field(..., min_length=4, max_length=5)


class AvailabilityRuleOut(BaseModel):
    id: int
    weekday: int
    start_time: str
    end_time: str

    model_config = {"from_attributes": True}


class AvailabilityWindowIn(BaseModel):
    start_utc: datetime
    end_utc: datetime
    note: str | None = Field(None, max_length=100)

    @field_validator("start_utc", "end_utc")
    @classmethod
    def _aware(cls, v: datetime) -> datetime:
        return _ensure_utc_aware(v)


class AvailabilityWindowOut(BaseModel):
    id: int
    start_utc: datetime
    end_utc: datetime
    note: str | None = None

    model_config = {"from_attributes": True}


class AvailabilityBlockIn(BaseModel):
    start_utc: datetime
    end_utc: datetime
    reason: str | None = Field(None, max_length=100)

    @field_validator("start_utc", "end_utc")
    @classmethod
    def _aware(cls, v: datetime) -> datetime:
        return _ensure_utc_aware(v)


class AvailabilityBlockOut(BaseModel):
    id: int
    start_utc: datetime
    end_utc: datetime
    reason: str | None = None

    model_config = {"from_attributes": True}


class ListingAvailabilityPutIn(BaseModel):
    availability_mode: AvailabilityMode
    available_from_utc: datetime | None = None
    available_until_utc: datetime | None = None
    min_booking_minutes: int = Field(30, ge=30, le=1440)
    max_booking_minutes: int = Field(1440, ge=30, le=1440)
    rules: list[AvailabilityRuleIn] = []
    windows: list[AvailabilityWindowIn] = []

    @field_validator("available_from_utc", "available_until_utc")
    @classmethod
    def _opt_aware(cls, v: datetime | None) -> datetime | None:
        return _ensure_utc_aware(v) if v is not None else None

    @model_validator(mode="after")
    def _check_bounds(self) -> "ListingAvailabilityPutIn":
        if self.max_booking_minutes < self.min_booking_minutes:
            raise ValueError("max_booking_minutes cannot be less than min_booking_minutes.")
        if (
            self.available_from_utc is not None
            and self.available_until_utc is not None
            and self.available_until_utc <= self.available_from_utc
        ):
            raise ValueError("available_until_utc must be after available_from_utc.")
        return self


class ListingAvailabilityPreviewIn(ListingAvailabilityPutIn):
    tz: str = Field("Asia/Kolkata", min_length=1, max_length=64)
    range_start_utc: datetime | None = None
    range_end_utc: datetime | None = None

    @field_validator("range_start_utc", "range_end_utc")
    @classmethod
    def _range_aware(cls, v: datetime | None) -> datetime | None:
        return _ensure_utc_aware(v) if v is not None else None


class ListingAvailabilityPreviewOut(BaseModel):
    valid: bool
    tz: str
    summary_text: str
    intervals: list[TimeSpanOut]
    warnings: list[str]


class ListingAvailabilityConfigOut(BaseModel):
    listing_id: int
    tz: str
    availability_mode: AvailabilityMode
    available_from_utc: datetime
    available_until_utc: datetime | None
    min_booking_minutes: int
    max_booking_minutes: int
    rules: list[AvailabilityRuleOut]
    windows: list[AvailabilityWindowOut]
    blocks: list[AvailabilityBlockOut]
    summary_text: str
    affected_future_bookings: int = 0


class ListingPublicAvailabilityOut(BaseModel):
    listing_id: int
    tz: str
    availability_mode: AvailabilityMode
    min_booking_minutes: int
    max_booking_minutes: int
    available_intervals: list[TimeSpanOut]
    busy_periods: list[TimeSpanOut]


class ListingCreateIn(BaseModel):
    title: str = Field(..., min_length=3, max_length=120)
    description: str = Field("", max_length=1000)
    locality: str = Field(..., min_length=2, max_length=120)
    city: str | None = Field(None, min_length=2, max_length=80)
    address_private: str = Field(..., min_length=5, max_length=255)
    lat: float = Field(..., ge=-90.0, le=90.0)
    lng: float = Field(..., ge=-180.0, le=180.0)
    vehicle_types: VehicleTypesAllowed = VehicleTypesAllowed.CAR
    price_per_hour: int = Field(..., ge=1, le=10000)
    bike_price_per_hour: int | None = Field(None, ge=1, le=10000)
    daily_cap: int | None = Field(None, ge=1, le=100000)
    negotiable: bool = False
    auto_accept_price_per_hour: int | None = Field(None, ge=1, le=10000)
    capacity: int = Field(1, ge=1, le=10)
    tz: str | None = Field(None, min_length=1, max_length=64)
    availability_mode: AvailabilityMode = AvailabilityMode.ALWAYS
    available_from_utc: datetime | None = None
    available_until_utc: datetime | None = None
    min_booking_minutes: int = Field(30, ge=30, le=1440)
    max_booking_minutes: int = Field(1440, ge=30, le=1440)
    rules: list[AvailabilityRuleIn] = []
    windows: list[AvailabilityWindowIn] = []

    @field_validator("title", "locality", "address_private")
    @classmethod
    def _strip_required(cls, v: str) -> str:
        cleaned = v.strip()
        if not cleaned:
            raise ValueError("Field cannot be blank.")
        return cleaned

    @field_validator("available_from_utc", "available_until_utc")
    @classmethod
    def _opt_aware(cls, v: datetime | None) -> datetime | None:
        return _ensure_utc_aware(v) if v is not None else None


class ListingUpdateIn(BaseModel):
    title: str | None = Field(None, min_length=3, max_length=120)
    description: str | None = Field(None, max_length=1000)
    locality: str | None = Field(None, min_length=2, max_length=120)
    city: str | None = Field(None, min_length=2, max_length=80)
    address_private: str | None = Field(None, min_length=5, max_length=255)
    lat: float | None = Field(None, ge=-90.0, le=90.0)
    lng: float | None = Field(None, ge=-180.0, le=180.0)
    vehicle_types: VehicleTypesAllowed | None = None
    price_per_hour: int | None = Field(None, ge=1, le=10000)
    bike_price_per_hour: int | None = Field(None, ge=1, le=10000)
    daily_cap: int | None = Field(None, ge=1, le=100000)
    negotiable: bool | None = None
    auto_accept_price_per_hour: int | None = Field(None, ge=1, le=10000)
    capacity: int | None = Field(None, ge=1, le=10)
    tz: str | None = Field(None, min_length=1, max_length=64)


class ListingPauseIn(BaseModel):
    paused: bool


class QuickSellIn(BaseModel):
    hours: int | None = Field(None, ge=1, le=12)
    until_local_time: str | None = Field(None, min_length=4, max_length=5)

    @model_validator(mode="after")
    def _one_of(self) -> "QuickSellIn":
        if (self.hours is None) == (self.until_local_time is None):
            raise ValueError("Specify exactly one of 'hours' (1..12) or 'until_local_time' ('HH:MM').")
        return self


class ListingSlotOut(BaseModel):
    id: int
    label: str
    zone: str
    is_maintenance: bool
    status: SlotDisplayStatus


class ListingPublicOut(BaseModel):
    id: int
    type: ListingType
    title: str
    description: str
    locality: str
    city: str
    lat: float
    lng: float
    vehicle_types: VehicleTypesAllowed
    price_per_hour: int
    bike_price_per_hour: int | None
    daily_cap: int | None
    negotiable: bool
    capacity: int
    status: ListingStatus
    tz: str
    availability_mode: AvailabilityMode
    min_booking_minutes: int
    max_booking_minutes: int
    availability_summary: str
    address_private: str | None = None
    created_at: datetime


class ListingOwnerOut(ListingPublicOut):
    owner_id: int
    rejection_reason: str | None = None
    approved_at: datetime | None = None
    auto_accept_price_per_hour: int | None = None
    available_from_utc: datetime
    available_until_utc: datetime | None = None
    rules: list[AvailabilityRuleOut] = []
    windows: list[AvailabilityWindowOut] = []
    blocks: list[AvailabilityBlockOut] = []
    slots: list[ListingSlotOut] = []


class ListingDeleteResultOut(BaseModel):
    listing_id: int
    deleted: bool
    paused: bool
    status: ListingStatus | None = None
    detail: str


class AdminListingRow(BaseModel):
    id: int
    owner_id: int
    owner_name: str
    owner_email: str
    type: ListingType
    title: str
    locality: str
    city: str
    vehicle_types: VehicleTypesAllowed
    price_per_hour: int
    bike_price_per_hour: int | None
    negotiable: bool
    capacity: int
    availability_mode: AvailabilityMode
    status: ListingStatus
    rejection_reason: str | None = None
    approved_at: datetime | None = None
    created_at: datetime


class AdminListingModerationIn(BaseModel):
    status: ListingStatus
    rejection_reason: str | None = Field(None, max_length=512)


# ---------------------------------------------------------------------------
# ParkShare N2 — Nearest Vacant Spot Search
# ---------------------------------------------------------------------------

class SearchMode(str, Enum):
    NOW = "now"
    WINDOW = "window"


class SearchSort(str, Enum):
    DISTANCE = "distance"
    PRICE = "price"


class ListingSearchIn(BaseModel):
    lat: float = Field(..., ge=-90.0, le=90.0)
    lng: float = Field(..., ge=-180.0, le=180.0)
    radius_km: float = Field(5.0, gt=0.0, le=25.0)
    mode: SearchMode = SearchMode.NOW
    start: datetime | None = None
    end: datetime | None = None
    vehicle_type: VehicleType = VehicleType.CAR
    max_price_per_hour: int | None = Field(None, ge=1, le=10000)
    sort: SearchSort = SearchSort.DISTANCE
    limit: int = Field(30, ge=1, le=100)
    exclude_listing_ids: list[int] = Field(default_factory=list, max_length=200)

    @field_validator("start", "end")
    @classmethod
    def _opt_aware_dt(cls, v: datetime | None) -> datetime | None:
        return _ensure_utc_aware(v) if v is not None else None


class ListingSearchItemOut(BaseModel):
    id: int
    type: ListingType
    title: str
    locality: str
    city: str
    lat: float
    lng: float
    distance_m: int
    walk_minutes_approx: int
    price_per_hour: int
    daily_cap: int | None = None
    vehicle_types: VehicleTypesAllowed
    negotiable: bool
    free_slots_in_window: int
    capacity: int
    available_until: datetime | None = None


class ListingSearchOut(BaseModel):
    mode: SearchMode
    search_start: datetime
    search_end: datetime
    radius_km: float
    total: int
    results: list[ListingSearchItemOut]
    nearest_outside_radius: list[ListingSearchItemOut]


# ---------------------------------------------------------------------------
# ParkShare N3a — Quote, Owner Earnings, and Owner Listing Bookings
# ---------------------------------------------------------------------------

class ListingQuoteIn(BaseModel):
    start: datetime
    end: datetime
    vehicle_type: VehicleType = VehicleType.CAR

    @field_validator("start", "end")
    @classmethod
    def _quote_dt_aware(cls, v: datetime) -> datetime:
        return _ensure_utc_aware(v)


class ListingQuoteOut(BaseModel):
    fits: bool
    friendly_reason_if_not: str | None = None
    rate_per_hour: int
    estimated_total: int
    daily_cap: int | None = None
    grace_minutes: int
    note: str | None = None


class OwnerListingEarningOut(BaseModel):
    listing_id: int
    title: str
    gross: int
    platform_fee: int
    net: int
    completed_count: int


class OwnerDailyEarningOut(BaseModel):
    date: str
    gross: int
    platform_fee: int = 0
    net: int


class OwnerEarningsOut(BaseModel):
    gross: int
    platform_fee: int
    net: int
    completed_count: int
    by_listing: list[OwnerListingEarningOut]
    last_30_days: list[OwnerDailyEarningOut]


class OwnerListingBookingOut(BaseModel):
    booking_id: int
    listing_id: int
    listing_title: str
    slot_label: str
    start_time: datetime
    end_time: datetime
    vehicle_type: VehicleType
    plate: str
    status: BookingStatus
    rate_snapshot: int | None = None
    negotiated: bool
    renter_display: str


# ---------------------------------------------------------------------------
# ParkShare P2 — Negotiation Schemas (SPEC V3 §7)
# ---------------------------------------------------------------------------

def _validate_whole_rupees(value: object, field_name: str) -> int:
    """Enforce whole integer rupees (reject floats and booleans)."""
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"{field_name} must be a whole number of rupees per hour.")
    if value < 1 or value > 10000:
        raise ValueError(f"{field_name} must be between 1 and 10000.")
    return int(value)


def _validate_clean_note(value: str | None) -> str | None:
    """Strip ASCII control characters and enforce max 200-char plain-text note."""
    if value is None:
        return None
    cleaned_chars: list[str] = []
    for ch in str(value):
        code = ord(ch)
        if ch in ("\n", "\r", "\t"):
            cleaned_chars.append(" ")
        elif code < 32 or code == 127:
            continue
        else:
            cleaned_chars.append(ch)
    cleaned = " ".join("".join(cleaned_chars).split())
    if not cleaned:
        return None
    if len(cleaned) > 200:
        raise ValueError("Note cannot exceed 200 characters.")
    return cleaned


class NegotiationActionKind(str, Enum):
    COUNTER = "COUNTER"
    ACCEPT = "ACCEPT"
    REJECT = "REJECT"
    WITHDRAW = "WITHDRAW"


class NegotiationStartIn(BaseModel):
    listing_id: int = Field(..., ge=1)
    start: datetime
    end: datetime
    vehicle_type: VehicleType
    vehicle_number: str = Field(..., min_length=3, max_length=32)
    offer_price_per_hour: int
    note: str | None = None

    @field_validator("start", "end")
    @classmethod
    def _neg_start_aware(cls, v: datetime) -> datetime:
        return _ensure_utc_aware(v)

    @field_validator("vehicle_number")
    @classmethod
    def _clean_neg_vehicle(cls, v: str) -> str:
        cleaned = " ".join(v.strip().upper().split())
        if len(cleaned) < 3 or not all(ch.isalnum() or ch in ("-", " ") for ch in cleaned):
            raise ValueError("Enter a valid vehicle registration number (alphanumeric, 3-32 chars).")
        if sum(1 for ch in cleaned if ch.isalnum()) < 3:
            raise ValueError("Vehicle registration number must contain at least 3 alphanumeric characters.")
        return cleaned

    @field_validator("offer_price_per_hour", mode="before")
    @classmethod
    def _whole_offer(cls, v: object) -> int:
        return _validate_whole_rupees(v, "offer_price_per_hour")

    @field_validator("note")
    @classmethod
    def _clean_start_note(cls, v: str | None) -> str | None:
        return _validate_clean_note(v)


class NegotiationActionIn(BaseModel):
    action: NegotiationActionKind
    price_per_hour: int | None = None
    note: str | None = None

    @field_validator("price_per_hour", mode="before")
    @classmethod
    def _whole_counter(cls, v: object) -> int | None:
        if v is None:
            return None
        return _validate_whole_rupees(v, "price_per_hour")

    @field_validator("note")
    @classmethod
    def _clean_action_note(cls, v: str | None) -> str | None:
        return _validate_clean_note(v)


class NegotiationEventOut(BaseModel):
    id: int
    negotiation_id: int
    actor_role: NegotiationActorRole
    actor_display: str
    kind: NegotiationEventKind
    price_per_hour: int | None = None
    note: str | None = None
    created_at: datetime


class NegotiationFallbackDefaultsOut(BaseModel):
    start: datetime
    end: datetime
    vehicle_type: VehicleType
    exclude_listing_ids: list[int]
    max_price_per_hour: int


class NegotiationOut(BaseModel):
    id: int
    listing_id: int
    listing_title: str
    listing_locality: str
    listing_city: str
    listing_address_private: str | None = None
    renter_display: str
    owner_display: str
    counterparty_display: str
    viewer_role: str
    vehicle_type: VehicleType
    vehicle_number: str
    start_utc: datetime
    end_utc: datetime
    list_price_snapshot: int
    current_price: int
    renter_last_offer: int
    owner_last_counter: int | None = None
    min_offer_price: int
    max_offer_price: int
    status: NegotiationStatus
    turn: NegotiationTurn
    renter_offers_used: int
    owner_counters_used: int
    max_renter_offers: int
    max_owner_counters: int
    expires_at: datetime
    booking_id: int | None = None
    booking: BookingOut | None = None
    unseen_count: int = 0
    is_unread: bool = False
    awaiting_my_action: bool = False
    fallback_defaults: NegotiationFallbackDefaultsOut | None = None
    created_at: datetime
    updated_at: datetime


class NegotiationDetailOut(NegotiationOut):
    events: list[NegotiationEventOut]


class NegotiationSummaryOut(BaseModel):
    open_count: int
    awaiting_my_action: int
    unseen_events: int
    latest_event_id: int = 0
    latest_event_preview: str | None = None


class NegotiationSeenOut(BaseModel):
    negotiation_id: int
    seen_event_id: int
    unseen_events: int


class MarketplaceBookingTypePoint(BaseModel):
    listing_type: str
    count: int
    revenue_rs: int


class MarketplaceLocalityPoint(BaseModel):
    locality: str
    city: str
    completed_bookings: int
    gross_rs: int


class MarketplaceCommissionDayPoint(BaseModel):
    date: str
    gross_rs: int
    platform_fee_rs: int
    owner_net_rs: int
    completed_bookings: int


class MarketplaceNegotiationStatsOut(BaseModel):
    opened: int
    accepted: int
    rejected: int
    expired: int
    withdrawn: int = 0
    unavailable: int = 0
    acceptance_rate_pct: float


class AdminMarketplaceSummaryOut(BaseModel):
    days: int
    display_tz: str
    gross_rs: int
    platform_fee_rs: int
    owner_net_rs: int
    completed_bookings: int
    active_listings: int
    pending_listings: int
    bookings_by_listing_type: list[MarketplaceBookingTypePoint]
    top_5_localities: list[MarketplaceLocalityPoint]
    negotiations: MarketplaceNegotiationStatsOut
    commission_by_day: list[MarketplaceCommissionDayPoint]





