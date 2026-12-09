"""
SQLAlchemy ORM models for all database tables (SPEC V1 + SPEC V3 + Amendment A).

All datetime columns store UTC and are guaranteed timezone-aware on read
and write via UTCDateTime (never use naive datetimes).
Enum values are stored as plain strings in SQLite.
"""
from __future__ import annotations

import enum
from datetime import datetime, timezone
from typing import Optional

from sqlalchemy import (
    Boolean,
    Column,
    DateTime,
    Enum as SAEnum,
    Float,
    ForeignKey,
    Index,
    Integer,
    Numeric,
    String,
    Text,
    TypeDecorator,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, relationship

from backend.database import Base


# ---------------------------------------------------------------------------
# Custom UTC-aware DateTime type (SQLite strips tzinfo by default)
# ---------------------------------------------------------------------------

class UTCDateTime(TypeDecorator):
    """Enforce timezone-aware UTC datetimes on bind and re-attach UTC on load."""

    impl = DateTime(timezone=True)
    cache_ok = True

    def process_bind_param(self, value: datetime | None, dialect: object) -> datetime | None:
        if value is None:
            return None
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("Naive datetimes are not allowed; provide a timezone-aware datetime.")
        return value.astimezone(timezone.utc)

    def process_result_value(self, value: datetime | None, dialect: object) -> datetime | None:
        if value is None:
            return None
        if value.tzinfo is None:
            return value.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)


# ---------------------------------------------------------------------------
# Enum definitions
# ---------------------------------------------------------------------------

class UserRole(str, enum.Enum):
    USER = "USER"
    ADMIN = "ADMIN"


class BookingStatus(str, enum.Enum):
    RESERVED = "RESERVED"
    ACTIVE = "ACTIVE"
    COMPLETED = "COMPLETED"
    CANCELLED = "CANCELLED"
    EXPIRED = "EXPIRED"


class VehicleType(str, enum.Enum):
    CAR = "CAR"
    BIKE = "BIKE"


class PaymentMethod(str, enum.Enum):
    MOCK_CARD = "MOCK_CARD"
    MOCK_UPI = "MOCK_UPI"


class PaymentStatus(str, enum.Enum):
    PENDING = "PENDING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"


class GateDirection(str, enum.Enum):
    ENTRY = "ENTRY"
    EXIT = "EXIT"


class GateResult(str, enum.Enum):
    GRANTED = "GRANTED"
    DENIED = "DENIED"


class ListingType(str, enum.Enum):
    PRIVATE = "PRIVATE"
    MANAGED_LOT = "MANAGED_LOT"


class VehicleTypesAllowed(str, enum.Enum):
    CAR = "CAR"
    BIKE = "BIKE"
    BOTH = "BOTH"


class ListingStatus(str, enum.Enum):
    PENDING = "PENDING"
    APPROVED = "APPROVED"
    REJECTED = "REJECTED"
    PAUSED = "PAUSED"


class AvailabilityMode(str, enum.Enum):
    ALWAYS = "ALWAYS"
    SCHEDULED = "SCHEDULED"


class NegotiationStatus(str, enum.Enum):
    OPEN = "OPEN"
    ACCEPTED = "ACCEPTED"
    REJECTED = "REJECTED"
    EXPIRED = "EXPIRED"
    WITHDRAWN = "WITHDRAWN"
    UNAVAILABLE = "UNAVAILABLE"


class NegotiationTurn(str, enum.Enum):
    RENTER = "RENTER"
    OWNER = "OWNER"


class NegotiationActorRole(str, enum.Enum):
    RENTER = "RENTER"
    OWNER = "OWNER"
    SYSTEM = "SYSTEM"


class NegotiationEventKind(str, enum.Enum):
    OFFER = "OFFER"
    COUNTER = "COUNTER"
    ACCEPT = "ACCEPT"
    REJECT = "REJECT"
    WITHDRAW = "WITHDRAW"
    EXPIRE = "EXPIRE"
    SYSTEM = "SYSTEM"


# ---------------------------------------------------------------------------
# Table models
# ---------------------------------------------------------------------------

class User(Base):
    """Registered users (both USER and ADMIN roles)."""
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(255), nullable=False)
    email = Column(String(255), unique=True, index=True, nullable=False)
    password_hash = Column(String(512), nullable=False)
    role = Column(SAEnum(UserRole, native_enum=False), default=UserRole.USER, nullable=False)
    created_at = Column(UTCDateTime, nullable=False)

    bookings: Mapped[list["Booking"]] = relationship("Booking", back_populates="user")
    listings: Mapped[list["Listing"]] = relationship("Listing", back_populates="owner")


class Listing(Base):
    """Marketplace private parking listing or the canonical managed lot."""
    __tablename__ = "listings"
    __table_args__ = (
        Index("ix_listings_status_coords", "status", "lat", "lng"),
    )

    id = Column(Integer, primary_key=True, index=True)
    owner_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    type = Column(SAEnum(ListingType, native_enum=False), default=ListingType.PRIVATE, nullable=False)
    title = Column(String(120), nullable=False)
    description = Column(Text, default="", nullable=False)
    locality = Column(String(120), nullable=False)
    city = Column(String(80), nullable=False)
    address_private = Column(String(255), nullable=False)
    lat = Column(Float, nullable=False)
    lng = Column(Float, nullable=False)
    vehicle_types = Column(
        SAEnum(VehicleTypesAllowed, native_enum=False),
        default=VehicleTypesAllowed.CAR,
        nullable=False,
    )
    price_per_hour = Column(Integer, nullable=False)
    bike_price_per_hour = Column(Integer, nullable=True)
    daily_cap = Column(Integer, nullable=True)
    negotiable = Column(Boolean, default=False, nullable=False)
    auto_accept_price_per_hour = Column(Integer, nullable=True)
    capacity = Column(Integer, default=1, nullable=False)
    status = Column(
        SAEnum(ListingStatus, native_enum=False),
        default=ListingStatus.PENDING,
        nullable=False,
    )
    rejection_reason = Column(String(512), nullable=True)
    approved_at = Column(UTCDateTime, nullable=True)
    tz = Column(String(64), default="Asia/Kolkata", nullable=False)
    availability_mode = Column(
        SAEnum(AvailabilityMode, native_enum=False),
        default=AvailabilityMode.ALWAYS,
        nullable=False,
    )
    available_from_utc = Column(UTCDateTime, nullable=False)
    available_until_utc = Column(UTCDateTime, nullable=True)
    min_booking_minutes = Column(Integer, default=30, nullable=False)
    max_booking_minutes = Column(Integer, default=1440, nullable=False)
    created_at = Column(UTCDateTime, nullable=False)

    owner: Mapped["User"] = relationship("User", back_populates="listings")
    slots: Mapped[list["Slot"]] = relationship(
        "Slot", back_populates="listing", cascade="all, delete-orphan"
    )
    availability_rules: Mapped[list["AvailabilityRule"]] = relationship(
        "AvailabilityRule", back_populates="listing", cascade="all, delete-orphan"
    )
    availability_windows: Mapped[list["AvailabilityWindow"]] = relationship(
        "AvailabilityWindow", back_populates="listing", cascade="all, delete-orphan"
    )
    availability_blocks: Mapped[list["AvailabilityBlock"]] = relationship(
        "AvailabilityBlock", back_populates="listing", cascade="all, delete-orphan"
    )
    bookings: Mapped[list["Booking"]] = relationship("Booking", back_populates="listing")


class AvailabilityRule(Base):
    """Recurring weekly window in the listing's local timezone (Amendment A)."""
    __tablename__ = "availability_rules"
    __table_args__ = (
        Index("ix_avail_rules_listing_wd", "listing_id", "weekday"),
    )

    id = Column(Integer, primary_key=True, index=True)
    listing_id = Column(Integer, ForeignKey("listings.id"), nullable=False, index=True)
    weekday = Column(Integer, nullable=False)      # 0=Mon .. 6=Sun
    start_time = Column(String(5), nullable=False) # "HH:MM"
    end_time = Column(String(5), nullable=False)   # "HH:MM" or "24:00"

    listing: Mapped["Listing"] = relationship("Listing", back_populates="availability_rules")


class AvailabilityWindow(Base):
    """One-off dated UTC availability window (Amendment A)."""
    __tablename__ = "availability_windows"
    __table_args__ = (
        Index("ix_avail_win_listing_span", "listing_id", "start_utc", "end_utc"),
    )

    id = Column(Integer, primary_key=True, index=True)
    listing_id = Column(Integer, ForeignKey("listings.id"), nullable=False, index=True)
    start_utc = Column(UTCDateTime, nullable=False)
    end_utc = Column(UTCDateTime, nullable=False)
    note = Column(String(100), nullable=True)

    listing: Mapped["Listing"] = relationship("Listing", back_populates="availability_windows")


class AvailabilityBlock(Base):
    """Owner unavailability override subtracted from availability (Amendment A)."""
    __tablename__ = "availability_blocks"
    __table_args__ = (
        Index("ix_avail_blk_listing_span", "listing_id", "start_utc", "end_utc"),
    )

    id = Column(Integer, primary_key=True, index=True)
    listing_id = Column(Integer, ForeignKey("listings.id"), nullable=False, index=True)
    start_utc = Column(UTCDateTime, nullable=False)
    end_utc = Column(UTCDateTime, nullable=False)
    reason = Column(String(100), nullable=True)

    listing: Mapped["Listing"] = relationship("Listing", back_populates="availability_blocks")


class Slot(Base):
    """Physical parking slot with optional CV state and parent listing."""
    __tablename__ = "slots"
    __table_args__ = (
        UniqueConstraint("listing_id", "label", name="uq_slots_listing_label"),
    )

    id = Column(Integer, primary_key=True, index=True)
    listing_id = Column(Integer, ForeignKey("listings.id"), nullable=True, index=True)
    label = Column(String(16), index=True, nullable=False)   # e.g. A1 or P1
    zone = Column(String(8), nullable=False)                 # e.g. A, B, PVT
    roi_json = Column(Text, nullable=True)    # JSON: [x, y, w, h] detection ROI (managed lot)
    is_maintenance = Column(Boolean, default=False, nullable=False)
    cv_occupied = Column(Boolean, default=False, nullable=False)
    cv_updated_at = Column(UTCDateTime, nullable=True)

    listing: Mapped[Optional["Listing"]] = relationship("Listing", back_populates="slots")
    bookings: Mapped[list["Booking"]] = relationship("Booking", back_populates="slot")


class Booking(Base):
    """A parking reservation or active parking session."""
    __tablename__ = "bookings"
    __table_args__ = (
        Index("ix_bookings_slot_window", "slot_id", "status", "start_time", "end_time"),
    )

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id"), nullable=False)
    slot_id = Column(Integer, ForeignKey("slots.id"), nullable=False)
    listing_id = Column(Integer, ForeignKey("listings.id"), nullable=True, index=True)
    vehicle_number = Column(String(32), nullable=False)
    vehicle_type = Column(SAEnum(VehicleType, native_enum=False), nullable=False)
    start_time = Column(UTCDateTime, nullable=False)
    end_time = Column(UTCDateTime, nullable=False)
    status = Column(
        SAEnum(BookingStatus, native_enum=False),
        default=BookingStatus.RESERVED,
        nullable=False,
    )
    entry_time = Column(UTCDateTime, nullable=True)
    exit_time = Column(UTCDateTime, nullable=True)
    rate_snapshot = Column(Integer, nullable=True)
    daily_cap_snapshot = Column(Integer, nullable=True)
    commission_pct_snapshot = Column(Integer, nullable=True)
    negotiation_id = Column(
        Integer,
        ForeignKey("negotiations.id", use_alter=True, name="fk_booking_negotiation"),
        nullable=True,
    )
    created_at = Column(UTCDateTime, nullable=False)

    user: Mapped["User"] = relationship("User", back_populates="bookings")
    slot: Mapped["Slot"] = relationship("Slot", back_populates="bookings")
    listing: Mapped[Optional["Listing"]] = relationship("Listing", back_populates="bookings")
    payments: Mapped[list["Payment"]] = relationship("Payment", back_populates="booking")
    gate_logs: Mapped[list["GateLog"]] = relationship("GateLog", back_populates="booking")


class Payment(Base):
    """Payment record for a completed parking session."""
    __tablename__ = "payments"
    __table_args__ = (
        UniqueConstraint("booking_id", name="uq_payments_booking_id"),
    )

    id = Column(Integer, primary_key=True, index=True)
    booking_id = Column(Integer, ForeignKey("bookings.id"), nullable=False)
    amount = Column(Numeric(10, 2), nullable=False)
    base_fee = Column(Numeric(10, 2), nullable=False)
    overstay_fee = Column(Numeric(10, 2), nullable=False)
    platform_fee = Column(Integer, default=0, nullable=False)
    owner_earning = Column(Integer, default=0, nullable=False)
    method = Column(SAEnum(PaymentMethod, native_enum=False), nullable=False)
    status = Column(
        SAEnum(PaymentStatus, native_enum=False),
        default=PaymentStatus.PENDING,
        nullable=False,
    )
    paid_at = Column(UTCDateTime, nullable=True)

    booking: Mapped["Booking"] = relationship("Booking", back_populates="payments")


class GateLog(Base):
    """Audit log for every gate entry/exit attempt."""
    __tablename__ = "gate_logs"

    id = Column(Integer, primary_key=True, index=True)
    timestamp = Column(UTCDateTime, nullable=False)
    direction = Column(SAEnum(GateDirection, native_enum=False), nullable=False)
    booking_id = Column(Integer, ForeignKey("bookings.id"), nullable=True)
    result = Column(SAEnum(GateResult, native_enum=False), nullable=False)
    reason = Column(String(512), nullable=True)

    booking: Mapped[Optional["Booking"]] = relationship("Booking", back_populates="gate_logs")


class OccupancyHistory(Base):
    """Periodic snapshot of lot occupancy for analytics."""
    __tablename__ = "occupancy_history"

    id = Column(Integer, primary_key=True, index=True)
    timestamp = Column(UTCDateTime, nullable=False)
    total_slots = Column(Integer, nullable=False)
    occupied_slots = Column(Integer, nullable=False)


class Negotiation(Base):
    """Turn-based price negotiation thread between a renter and a listing owner."""
    __tablename__ = "negotiations"
    __table_args__ = (
        Index("ix_neg_listing_renter", "listing_id", "renter_id", "status"),
        Index("ix_neg_owner_status", "owner_id", "status", "expires_at"),
    )

    id = Column(Integer, primary_key=True, index=True)
    listing_id = Column(Integer, ForeignKey("listings.id"), nullable=False, index=True)
    renter_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    owner_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    vehicle_type = Column(SAEnum(VehicleType, native_enum=False), nullable=False)
    vehicle_number = Column(String(32), nullable=False)
    start_utc = Column(UTCDateTime, nullable=False)
    end_utc = Column(UTCDateTime, nullable=False)
    list_price_snapshot = Column(Integer, nullable=False)
    current_price = Column(Integer, nullable=False)
    status = Column(
        SAEnum(NegotiationStatus, native_enum=False),
        default=NegotiationStatus.OPEN,
        nullable=False,
    )
    turn = Column(SAEnum(NegotiationTurn, native_enum=False), default=NegotiationTurn.OWNER, nullable=False)
    renter_offers_used = Column(Integer, default=1, nullable=False)
    owner_counters_used = Column(Integer, default=0, nullable=False)
    expires_at = Column(UTCDateTime, nullable=False)
    booking_id = Column(Integer, ForeignKey("bookings.id"), nullable=True)
    renter_seen_event_id = Column(Integer, default=0, nullable=False)
    owner_seen_event_id = Column(Integer, default=0, nullable=False)
    created_at = Column(UTCDateTime, nullable=False)
    updated_at = Column(UTCDateTime, nullable=False)

    listing: Mapped["Listing"] = relationship("Listing", foreign_keys=[listing_id])
    renter: Mapped["User"] = relationship("User", foreign_keys=[renter_id])
    owner: Mapped["User"] = relationship("User", foreign_keys=[owner_id])
    booking: Mapped[Optional["Booking"]] = relationship("Booking", foreign_keys=[booking_id])
    events: Mapped[list["NegotiationEvent"]] = relationship(
        "NegotiationEvent", back_populates="negotiation", cascade="all, delete-orphan"
    )


class NegotiationEvent(Base):
    """Immutable timeline event inside a negotiation thread."""
    __tablename__ = "negotiation_events"

    id = Column(Integer, primary_key=True, index=True)
    negotiation_id = Column(Integer, ForeignKey("negotiations.id"), nullable=False, index=True)
    actor_id = Column(Integer, ForeignKey("users.id"), nullable=True)
    actor_role = Column(SAEnum(NegotiationActorRole, native_enum=False), nullable=False)
    kind = Column(SAEnum(NegotiationEventKind, native_enum=False), nullable=False)
    price_per_hour = Column(Integer, nullable=True)
    note = Column(String(200), nullable=True)
    created_at = Column(UTCDateTime, nullable=False)

    negotiation: Mapped["Negotiation"] = relationship("Negotiation", back_populates="events")
