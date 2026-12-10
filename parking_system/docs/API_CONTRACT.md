# SmartPark API Contract

Derived directly from `backend/main.py`, `backend/routers/*.py`, `backend/schemas.py`, `backend/auth.py`, and `backend/services/*.py`.

- **Base URL:** Same origin (`/` when served by FastAPI; proxied from Vite `:5173` -> `http://127.0.0.1:8000` in `--dev` mode).
- **Timestamps:** All API timestamps are UTC-aware ISO-8601 strings (`+00:00` or `Z`). Requests sending naive datetimes are rejected (`422`).
- **Money:** Whole rupees (`int`) in `"Rs"`.
- **Error Envelope:**
  - `400 / 401 / 403 / 404 / 409 / 503`: `{"detail": "<human-readable message>"}`
  - `422` (Pydantic validation): `{"detail": [{"loc": [...], "msg": "...", "type": "..."}]}`

---

## 1. Meta, Vision & Slots

### `GET /config/public`
- **Auth:** Public
- **Response `200` (`PublicConfigOut`):**
  ```json
  {
    "demo_center": { "lat": 12.9716, "lng": 77.5946, "city": "Bengaluru" },
    "localities": ["Indiranagar", "Koramangala", "MG Road"],
    "display_tz": "Asia/Kolkata",
    "commission_pct": 15,
    "negotiation_turn_minutes": 30.0,
    "negotiation_cooldown_minutes": 60,
    "radius_options_km": [1, 2, 5, 10],
    "min_offer_pct": 50,
    "max_offer_pct": 100
  }
  ```

### `GET /health`
- **Auth:** Public
- **Response `200`:** `{"status": "ok"}`

### `GET /vision/status`
- **Auth:** Public
- **Response `200` (`VisionStatusOut`):**
  ```json
  {
    "status": "online",
    "last_update": "2026-12-01T14:00:00+00:00",
    "free_slots": 8,
    "total_slots": 12,
    "source": "synthetic"
  }
  ```
  `status` is `"starting" | "online" | "camera offline"`.

### `GET /vision/frame.jpg`
- **Auth:** Public
- **Response `200`:** `image/jpeg` bytes (annotated parking-lot frame).
- **Errors:** `503` `"Vision feed not ready yet."`

### `GET /slots`
- **Auth:** Public (lazily expires stale `RESERVED` bookings before computing status)
- **Response `200` (`list[SlotOut]`):**
  ```json
  [
    {
      "id": 1,
      "label": "A1",
      "zone": "A",
      "is_maintenance": false,
      "cv_occupied": false,
      "cv_updated_at": "2026-12-01T14:00:00+00:00",
      "status": "VACANT",
      "upcoming_bookings": [
        {
          "start_time": "2026-12-01T15:00:00+00:00",
          "end_time": "2026-12-01T16:00:00+00:00",
          "status": "RESERVED"
        }
      ]
    }
  ]
  ```
  `status` precedence: `MAINTENANCE > UNAVAILABLE > OCCUPIED > RESERVED > VACANT`. Returns managed-lot slots ordered by label.

---

## 2. Authentication (`/auth`)

Login JWTs use `HS256` signed with `JWT_SECRET` (24-hour expiry). Supply via `Authorization: Bearer <access_token>`.

### `POST /auth/register`
- **Auth:** Public
- **Request (`UserRegister`):**
  - `name`: `string` (`1..255`, non-blank)
  - `email`: `string` (`3..255`, trimmed/lowercased, contains `@` and `.` in domain)
  - `password`: `string` (`6..128`)
- **Response `201` (`TokenOut`):**
  ```json
  {
    "access_token": "<jwt>",
    "token_type": "bearer",
    "user": {
      "id": 2,
      "name": "Priya Nair",
      "email": "priya@example.com",
      "role": "USER",
      "created_at": "2026-12-01T14:00:00+00:00"
    }
  }
  ```
- **Errors:** `409` `"An account with this email already exists."`, `422` validation error.

### `POST /auth/login`
- **Auth:** Public
- **Request (`UserLogin`):**
  - `email`: `string` (`1..255`; accepts email or bare seeded admin username)
  - `password`: `string` (`1..128`)
- **Response `200` (`TokenOut`):** Same shape as `/auth/register`.
- **Errors:** `401` `"Invalid email or password."`, `422` validation error.

### `GET /auth/me`
- **Auth:** Bearer JWT (`USER` or `ADMIN`)
- **Response `200` (`UserOut`):** `{ "id", "name", "email", "role", "created_at" }`
- **Errors:** `401` (missing, expired, or invalid token).

---

## 3. Bookings (`/bookings`)

### `POST /bookings`
- **Auth:** Bearer JWT (`USER` or `ADMIN`)
- **Request (`BookingCreate`):**
  - `slot_id`: `int >= 1` *(optional when `listing_id` is supplied)*
  - `listing_id`: `int >= 1` *(optional when `slot_id` is supplied; selects lowest natural-label free slot automatically)*
  - `vehicle_number`: `string` (`3..32`, trimmed/uppercased)
  - `vehicle_type`: `"CAR" | "BIKE"`
  - `start_time`: timezone-aware ISO datetime (`>= now - 1 min`)
  - `end_time`: timezone-aware ISO datetime (`end_time > start_time`, duration `30 min .. 24 h`)
- **Response `201` (`BookingOut`):**
  ```json
  {
    "id": 4,
    "user_id": 2,
    "slot_id": 1,
    "listing_id": 1,
    "listing_title": "SmartPark Central Lot",
    "slot_label": "A1",
    "zone": "A",
    "vehicle_number": "KA01AB1234",
    "vehicle_type": "CAR",
    "start_time": "2026-12-01T15:00:00+00:00",
    "end_time": "2026-12-01T17:00:00+00:00",
    "status": "RESERVED",
    "entry_time": null,
    "exit_time": null,
    "rate_snapshot": null,
    "commission_pct_snapshot": 0,
    "address_private": null,
    "created_at": "2026-12-01T14:00:00+00:00",
    "qr_token": "<qr_jwt>",
    "qr_url": "/bookings/4/qr.png"
  }
  ```
  `rate_snapshot` is `null` for `MANAGED_LOT` (uses `config/fee_rules.json`) and an integer Rs/h rate for `PRIVATE` bookings. `address_private` is populated only while `status` is `RESERVED` or `ACTIVE` on a `PRIVATE` listing. Executed inside a SQLite `BEGIN IMMEDIATE` write lock for concurrency safety.
- **Errors:**
  - `400`: past start time (`> 1 min`), `end_time <= start_time`, duration `< 30 min` or `> 24 h`, `slot_id` does not belong to `listing_id`
  - `401`: unauthenticated
  - `404`: slot or listing not found
  - `409`: own listing; listing not `APPROVED` / `PAUSED`; outside availability schedule or listing `min`/`max` duration; vehicle type unsupported; slot under maintenance; managed-lot slot currently `OCCUPIED` (<= 15 min); overlapping `RESERVED`/`ACTIVE` window; user already has 3 `RESERVED` bookings
  - `422`: naive datetime or field validation error (including missing both `slot_id` and `listing_id`)

### `GET /bookings`
- **Auth:** Bearer JWT (`USER` or `ADMIN`)
- **Response `200` (`list[BookingOut]`):** Current user's bookings ordered newest-first (lazily expires stale `RESERVED` rows). `qr_token` and `qr_url` are populated only for `RESERVED` / `ACTIVE` bookings.
- **Errors:** `401`.

### `GET /bookings/{booking_id}/qr.png`
- **Auth:** Bearer JWT (booking owner or `ADMIN`)
- **Response `200`:** `image/png` bytes (QR encoding signed `QR_SECRET` token).
- **Errors:** `401`, `403` (not owner/admin), `404`.

### `DELETE /bookings/{booking_id}`
- **Auth:** Bearer JWT (booking owner or `ADMIN`)
- **Response `200` (`BookingOut`):** Updated booking with `status: "CANCELLED"`, `qr_token: null`, `qr_url: null`.
- **Errors:** `401`, `403`, `404`, `409` (only `RESERVED` bookings can be cancelled).

---

## 4. Gate Scanner (`/gate`)

QR JWTs are signed with `QR_SECRET` (distinct from login `JWT_SECRET`), carrying `{ bid, vehicle, iat, exp = end_time + 6h }`.
**Important client rule:** `401` on `/gate/entry` or `/gate/exit` denotes an invalid/expired **QR token**, not an expired user login session.

### `POST /gate/entry`
- **Auth:** Public (QR token validated in body)
- **Request (`GateEntryRequest`):** `{ "qr_token": "<string>" }`
- **Response `200` (`GateEntryOut`):**
  ```json
  {
    "result": "GRANTED",
    "booking_id": 4,
    "slot_label": "A1",
    "vehicle_number": "KA01AB1234",
    "status": "ACTIVE",
    "entry_time": "2026-12-01T15:02:00+00:00",
    "reason": "Entry granted for KA01AB1234 at slot A1."
  }
  ```
- **Errors (all denials logged to `gate_logs` as `DENIED`):**
  - `401`: empty, expired, tampered signature, malformed claims, or login JWT presented as QR
  - `403`: vehicle mismatch; too early (`< start_time - 10 min`); past grace window (`> start_time + 15 min`, marks booking `EXPIRED`)
  - `404`: booking not found
  - `409`: booking already `ACTIVE` (reused QR), `CANCELLED`, `COMPLETED`, or `EXPIRED`
  - `422`: schema error

### `POST /gate/exit`
- **Auth:** Public (QR token validated in body)
- **Request (`GateEntryRequest`):** `{ "qr_token": "<string>" }`
- **Response `200` (`GateExitOut`):**
  ```json
  {
    "booking_id": 4,
    "slot_label": "A1",
    "vehicle_number": "KA01AB1234",
    "vehicle_type": "CAR",
    "status": "ACTIVE",
    "entry_time": "2026-12-01T15:02:00+00:00",
    "booked_end": "2026-12-01T17:00:00+00:00",
    "exit_time": "2026-12-01T16:15:00+00:00",
    "payment_required": true,
    "completed": false,
    "receipt_url": null,
    "breakdown": {
      "base_fee": 35,
      "overstay_fee": 0,
      "total": 35,
      "duration_minutes": 73,
      "currency": "Rs",
      "lines": ["First hour: Rs 20", "Additional 1 started hour(s) @ Rs 15: Rs 15", "Total payable: Rs 35"]
    }
  }
  ```
  - **Zero-fee path (`breakdown.total == 0`, within grace period):** `payment_required: false`, `completed: true`, `status: "COMPLETED"`, `receipt_url: "/bookings/{id}/receipt.pdf"`.
- **Errors:** `401`, `403`, `404`, `409` (booking status != `ACTIVE`), `422`.

### `GET /gate/logs`
- **Auth:** Public *(by existing backend design; returns non-PII gate audit rows)*
- **Query:** `limit: int = 50` (`1..200`)
- **Response `200` (`list[GateLogOut]`):**
  `[{ "id": 1, "timestamp": "...", "direction": "ENTRY"|"EXIT", "booking_id": 4|null, "result": "GRANTED"|"DENIED", "reason": "..." }]`
- **Errors:** `422`.

---

## 5. Payments & PDF Receipts

### `POST /payments/pay`
- **Auth:** Public
- **Request (`PaymentPayRequest`):**
  - `booking_id`: `int >= 1`
  - `method`: `"MOCK_UPI" | "MOCK_CARD"`
  - `qr_token`: optional `string`
  - `upi_id`: required for `MOCK_UPI`, regex `^[a-zA-Z0-9._-]{2,}@[a-zA-Z0-9]{2,}$`
  - `card_number`: required for `MOCK_CARD`, 16 digits (spaces/hyphens stripped)
  - `card_expiry`: required for `MOCK_CARD`, `MM/YY` (`01..12`)
  - `card_cvv`: required for `MOCK_CARD`, 3 or 4 digits
- **Response `200` (`PaymentOut`):**
  ```json
  {
    "payment_id": 1,
    "booking_id": 4,
    "slot_label": "A1",
    "vehicle_number": "KA01AB1234",
    "booking_status": "COMPLETED",
    "amount": 35,
    "base_fee": 35,
    "overstay_fee": 0,
    "currency": "Rs",
    "method": "MOCK_UPI",
    "status": "COMPLETED",
    "paid_at": "2026-12-01T16:16:00+00:00",
    "exit_time": "2026-12-01T16:16:00+00:00",
    "receipt_url": "/payments/1/receipt",
    "platform_fee": 0,
    "owner_earning": 35,
    "commission_pct_snapshot": 0
  }
  ```
  - **Commission split:** For `PRIVATE` bookings (`listing.type == "PRIVATE"` or `rate_snapshot != null`), `platform_fee = ceil(amount * commission_pct_snapshot / 100)` and `owner_earning = amount - platform_fee`. For `MANAGED_LOT` bookings, `platform_fee = 0`, `owner_earning = amount`, `commission_pct_snapshot = 0`.
  - **Idempotent retries:** Repeating `POST /payments/pay` on an already `COMPLETED` booking with a valid ownership-proving `qr_token` (`bid` and `vehicle` match booking) returns the stored payment (`HTTP 200`, same `payment_id`, no new row, no extra `GateLog`). Repeating without a matching `qr_token` returns `409`.
- **Errors:** `400` (invalid UPI/card format, or zero-fee exit requiring no payment), `401`/`403` (invalid or mismatched `qr_token`), `404`, `409` (booking not `ACTIVE`, or `COMPLETED` without valid `qr_token`), `422`.

### `GET /payments/{payment_id}/receipt`
- **Auth:** Public *(by existing backend design; receipt IDs are numeric/guessable)*
- **Response `200`:** `application/pdf` (`Content-Disposition: attachment; filename="receipt_booking_{booking_id}.pdf"`)
- **Errors:** `404`.

### `GET /bookings/{booking_id}/receipt.pdf`
- **Auth:** Public *(by existing backend design; booking IDs are numeric/guessable)*
- **Response `200`:** `application/pdf` (available for any `COMPLETED` booking, paid or zero-fee).
- **Errors:** `404`, `409` (booking not `COMPLETED`).

---

## 6. Admin Analytics, Maintenance & Exports (`/admin`)

All `/admin/*` endpoints enforce `Depends(require_admin)` -> `401` if unauthenticated, `403` `"Admin privileges required."` for `USER` accounts.

### `GET /admin/analytics`
- **Query:** `days: int = 30` (`1..365`)
- **Response `200` (`AdminAnalyticsOut`):**
  - Scalars: `days`, `display_tz`, `total_revenue_rs`, `base_revenue_rs`, `overstay_revenue_rs`, `total_bookings`, `completed_bookings`, `expired_bookings`, `cancelled_bookings`, `active_bookings`, `reserved_bookings`, `no_show_rate_pct`, `avg_duration_minutes`, `total_slots`, `free_slots`, `occupied_slots`, `maintenance_slots`, `current_occupancy_pct`
  - Series arrays:
    - `daily_revenue`: `[{ date, revenue_rs, bookings }]`
    - `hourly_peaks`: `[{ hour, label, arrivals, avg_occupancy_pct }]`
    - `weekday_demand`: `[{ weekday, bookings, revenue_rs }]`
    - `vehicle_mix`: `[{ vehicle_type, count, revenue_rs }]`
    - `zone_utilization`: `[{ zone, bookings, revenue_rs, total_slots, current_occupied }]`
    - `occupancy_trend`: `[{ timestamp, occupied_slots, total_slots, occupancy_pct }]`

### `GET /admin/slots`
- **Response `200` (`list[SlotOut]`):** All slots ordered by label.

### `PATCH /admin/slots/{slot_id}`
- **Request (`SlotMaintenanceUpdate`):** `{ "is_maintenance": boolean }`
- **Response `200` (`SlotOut`):** Updated slot state (immediately reflected on `GET /slots`).
- **Errors:** `401`, `403`, `404`.

### `GET /admin/bookings`
- **Query:** `status?`, `zone?`, `vehicle_type?`, `search?`, `days=30` (`1..365`), `limit=500` (`1..2000`)
- **Response `200` (`list[AdminBookingRow]`):**
  `{ id, user_name, user_email, slot_label, zone, vehicle_number, vehicle_type, start_time, end_time, status, entry_time, exit_time, amount_rs, created_at }`

### `GET /admin/payments`
- **Query:** `method?`, `days=30` (`1..365`), `limit=500` (`1..2000`)
- **Response `200` (`list[AdminPaymentRow]`):**
  `{ id, booking_id, slot_label, vehicle_number, vehicle_type, amount_rs, base_fee_rs, overstay_fee_rs, method, status, paid_at }`

### `GET /admin/gate-logs`
- **Query:** `direction?`, `result?`, `days=30` (`1..365`), `limit=500` (`1..2000`)
- **Response `200` (`list[GateLogOut]`):** `{ id, timestamp, direction, booking_id, result, reason }`

### `GET /admin/csv-export`
- **Query:** `dataset` (`"bookings" | "payments" | "gate_logs" | "occupancy"`), `days=30`, plus `status?`, `zone?`, `vehicle_type?`, `search?` (applied when `dataset=bookings`)
- **Security:** String data cells starting with spreadsheet formula characters (`=`, `+`, `-`, `@`) are prefixed with a leading single quote (`'`) to prevent CSV formula injection; numeric fields and CSV header rows remain unmodified.
- **Response `200`:** `text/csv; charset=utf-8` attachment (`{dataset}_{days}d.csv`) formatted in `DISPLAY_TZ`.
- **Errors:** `400` `"Unsupported CSV dataset: ..."`, `401`, `403`.

### `GET /admin/marketplace-summary`
- **Query:** `days: int = 30` (`1..365`)
- **Response `200` (`AdminMarketplaceSummaryOut`):**
  - Read-only aggregation reconciling directly with `payments` (`COMPLETED` within trailing `days`), `listings` (`PRIVATE`), `bookings`, and `negotiations`:
  - `days`, `display_tz`, `gross_rs` (sum of completed `PRIVATE` payments), `platform_fee_rs` (sum of `Payment.platform_fee`), `owner_net_rs` (sum of `Payment.owner_earning` for `PRIVATE` listings; `gross_rs == platform_fee_rs + owner_net_rs`), `completed_bookings` (completed `PRIVATE` bookings in window), `active_listings` (approved `PRIVATE`), `pending_listings` (pending `PRIVATE`).
  - `bookings_by_listing_type`: `[{ listing_type ("MANAGED_LOT"|"PRIVATE"), count, revenue_rs }]`
  - `top_5_localities`: `[{ locality, city, completed_bookings, gross_rs }]` (top 5 private marketplace neighborhoods ordered by completed bookings desc)
  - `negotiations`: `{ opened, accepted, rejected, expired, withdrawn, unavailable, acceptance_rate_pct }` (`acceptance_rate_pct = round(accepted / opened * 100, 1)`)
  - `commission_by_day`: `[{ date, gross_rs, platform_fee_rs, owner_net_rs, completed_bookings }]` (full daily sequence in `DISPLAY_TZ`)
- **Errors:** `401`, `403`.

### `GET /admin/listings`
- **Query:** `status?` (`PENDING | APPROVED | REJECTED | PAUSED`)
- **Response `200` (`list[AdminListingRow]`):** All listings ordered newest-first with owner metadata and approval/rejection state.
- **Errors:** `401`, `403`.

### `PATCH /admin/listings/{listing_id}`
- **Request (`AdminListingModerationIn`):** `{ "status": "APPROVED"|"REJECTED"|"PAUSED", "rejection_reason"?: string }`
- **Response `200` (`AdminListingRow`):** Approved listings receive `approved_at` timestamp; `REJECTED` requires non-blank `rejection_reason` and clears `approved_at`.
- **Errors:** `400`, `401`, `403`, `404`, `409` (`MANAGED_LOT`).

---

## 7. Host Listings & Availability (`/listings`, `/me/listings`)

All mutating endpoints require Bearer auth and enforce `listing.owner_id == current_user.id` (`403` for non-owners, `404` when missing).

### `POST /listings`
- **Auth:** Bearer JWT (`USER` or `ADMIN`)
- **Request (`ListingCreateIn`):** `{ title, description?, locality, city?, address_private, lat, lng, vehicle_types ("CAR"|"BIKE"|"BOTH"), price_per_hour, bike_price_per_hour?, daily_cap?, negotiable, auto_accept_price_per_hour?, capacity (1..10), tz?, availability_mode ("ALWAYS"|"SCHEDULED"), available_from_utc?, available_until_utc?, min_booking_minutes (30..1440), max_booking_minutes (min..1440), rules?, windows? }`
- **Response `201` (`ListingOwnerOut`):** Starts `PENDING` admin approval; auto-creates slots `P1..P{capacity}`.
- **Errors:** `401`, `422` (validation, rule overlap, `start == end`, bounds).

### `GET /me/listings`
- **Auth:** Bearer JWT
- **Response `200` (`list[ListingOwnerOut]`):** Caller's own listings with slots (`MAINTENANCE > UNAVAILABLE > OCCUPIED > RESERVED > VACANT`), weekly rules, active future dated windows (`end_utc > now`), active blocks, and private fields (`address_private`, `auto_accept_price_per_hour`).

### `GET /listings/{listing_id}`
- **Auth:** Optional Bearer JWT
- **Response `200` (`ListingPublicOut`):** Rounded public coordinates (`3` decimals). `address_private` is `null` unless the caller is the owner, an `ADMIN`, or holds a `RESERVED`/`ACTIVE` booking on the listing. `auto_accept_price_per_hour` is never returned here.
- **Errors:** `404`.

### `PUT /listings/{listing_id}`
- **Auth:** Bearer JWT (owner only)
- **Request (`ListingUpdateIn`):** Editable details, pricing, negotiability, capacity (`1..10`), `tz`. Resets `REJECTED` listings back to `PENDING`.
- **Response `200` (`ListingOwnerOut`).**
- **Errors:** `401`, `403`, `404`, `409` (`MANAGED_LOT`, or shrinking capacity below booked slots), `422`.

### `PATCH /listings/{listing_id}/pause`
- **Auth:** Bearer JWT (owner only)
- **Request (`ListingPauseIn`):** `{ "paused": boolean }`
- **Response `200` (`ListingOwnerOut`):** Toggles `APPROVED <-> PAUSED` only when `approved_at` is set.
- **Errors:** `401`, `403`, `404`, `409` (`PENDING`/`REJECTED` cannot self-approve/resume; `MANAGED_LOT`).

### `DELETE /listings/{listing_id}`
- **Auth:** Bearer JWT (owner only)
- **Response `200` (`ListingDeleteResultOut`):** Deletes if zero bookings/negotiations exist; otherwise transitions an approved listing to `PAUSED` when no `RESERVED`/`ACTIVE` bookings or `OPEN` negotiations remain.
- **Errors:** `401`, `403`, `404`, `409`.

### `PUT /listings/{listing_id}/availability`
- **Auth:** Bearer JWT (owner only)
- **Request (`ListingAvailabilityPutIn`):** `{ availability_mode, available_from_utc?, available_until_utc?, min_booking_minutes, max_booking_minutes, rules, windows }`
- **Response `200` (`ListingAvailabilityConfigOut`):** Atomically replaces config, leaves existing bookings intact, and returns `affected_future_bookings` count.
- **Errors:** `401`, `403`, `404`, `409` (`MANAGED_LOT`), `422` (max 14 rules, no overlap across midnight/week wrap, `start != end`, `end == "24:00"` allowed, max 20 active dated windows 30 min..31 days).

### `POST /listings/availability/preview`
- **Auth:** Bearer JWT (creates nothing)
- **Request (`ListingAvailabilityPreviewIn`):** Draft schedule fields + `tz` + optional `range_start_utc`/`range_end_utc` (capped at `14` days).
- **Response `200` (`ListingAvailabilityPreviewOut`):** `{ valid, tz, summary_text, intervals, warnings }`.
- **Errors:** `400`, `401`, `422`.

### `GET /listings/{listing_id}/availability`
- **Auth:** Optional Bearer JWT (public; max `31`-day span via `?from=&to=`)
- **Response `200` (`ListingPublicAvailabilityOut`):** `{ listing_id, tz, availability_mode, min_booking_minutes, max_booking_minutes, available_intervals: [{ start, end }], busy_periods: [{ start, end }] }` (non-PII full-capacity busy windows).
- **Errors:** `400`, `404`.

### `POST /listings/{listing_id}/blocks` & `DELETE /listings/{listing_id}/blocks/{block_id}`
- **Auth:** Bearer JWT (owner only)
- **Request (`AvailabilityBlockIn`):** `{ start_utc, end_utc, reason? }`
- **Response:** `201` (`AvailabilityBlockOut`) / `200` (`{"deleted": true}`).
- **Errors:** `401`, `403`, `404`, `409`, `422`.

### `POST /listings/{listing_id}/quick-sell`
- **Auth:** Bearer JWT (owner only; `APPROVED` active listings only)
- **Request (`QuickSellIn`):** `{ "hours": 1..12 }` OR `{ "until_local_time": "HH:MM" | "24:00" }`
- **Response `201` (`AvailabilityWindowOut`):** Creates dated window starting at current minute floored (`second=0, microsecond=0`).
- **Errors:** `400`, `401`, `403`, `404`, `409` (not `APPROVED`/unpaused, expired validity, or 20 active windows limit), `422`.

### `POST /listings/{listing_id}/quote`
- **Auth:** Public (creates nothing)
- **Request (`ListingQuoteIn`):** `{ start, end, vehicle_type ("CAR"|"BIKE") }`
- **Response `200` (`ListingQuoteOut`):** `{ fits, friendly_reason_if_not, rate_per_hour, estimated_total, daily_cap, grace_minutes, note }`. Reuses canonical `availability_intervals`, free-slot check, and snapshot pricing rules.
- **Errors:** `404`, `422`.

### `GET /me/earnings`
- **Auth:** Bearer JWT
- **Response `200` (`OwnerEarningsOut`):** `{ gross, platform_fee, net, completed_count, by_listing: [{ listing_id, title, gross, platform_fee, net, completed_count }], last_30_days: [{ date, gross, platform_fee, net }] }`. Includes only `COMPLETED` paid bookings across caller's own `PRIVATE` listings (`MANAGED_LOT` excluded).
- **Errors:** `401`.

### `GET /me/listing-bookings`
- **Auth:** Bearer JWT
- **Query:** `status?` (`RESERVED | ACTIVE | COMPLETED | CANCELLED | EXPIRED` or empty), `limit=50` (`1..200`), `listing_id?` (owned listing filter)
- **Response `200` (`list[OwnerListingBookingOut]`):** `{ booking_id, listing_id, listing_title, slot_label, start_time, end_time, vehicle_type, plate, status, rate_snapshot, negotiated, renter_display }` where `renter_display` is `"First L."` (never exposes renter email or phone).
- **Errors:** `401`, `403` (`listing_id` not owned by caller), `404` (`listing_id` not found), `422`.

---

## 8. Public Runtime Config & Nearest Spot Search (`GET /config/public`, `POST /listings/search`)

### `GET /config/public`
- **Auth:** Public
- **Response `200` (`PublicConfigOut`):** `{ demo_center: { lat, lng, city }, localities: string[], locality_centers: { [locality]: { lat, lng } }, display_tz, commission_pct, negotiation_turn_minutes, negotiation_cooldown_minutes, negotiation_max_renter_offers, negotiation_max_owner_counters, radius_options_km, min_offer_pct, max_offer_pct }`. Locality coordinates are centroids rounded to 3 decimals. `negotiation_max_renter_offers` (default `3`, `1` in `SIMPLE` scope) and `negotiation_max_owner_counters` (default `3`, `0` in `SIMPLE` scope) govern round limits.

### `POST /listings/search`
- **Auth:** Public (in-memory rate limit: `SEARCH_RATE_LIMIT_PER_MIN`, default `60` req/min/client -> `429` with `Retry-After`)
- **Privacy:** User `lat`/`lng` are accepted ONLY in the JSON request body and never stored or logged. Response coordinates are rounded to `3` decimals; `address_private`, `auto_accept_price_per_hour`, and exclusion reasons are never returned.
- **Request (`ListingSearchIn`):** `{ lat, lng, radius_km (0..25, default 5), mode ("now"|"window"), start?, end?, vehicle_type ("CAR"|"BIKE"), max_price_per_hour?, sort ("distance"|"price"), limit (1..100, default 30), exclude_listing_ids[] }`
- **Response `200` (`ListingSearchOut`):** `{ mode, search_start, search_end, radius_km, total, results: [...], nearest_outside_radius: [...] }` where each item includes `{ id, type, title, locality, city, lat, lng, distance_m, walk_minutes_approx, price_per_hour, daily_cap, vehicle_types, negotiable, free_slots_in_window, capacity, available_until }`. `price_per_hour` is the effective hourly rate for the requested `vehicle_type`.
- **Errors:** `400` (window out of bounds / > 1 min in past), `422`, `429` (rate limit exceeded).

---

## 9. Price Negotiations (`/negotiations`)

Available only on `APPROVED`, `negotiable` `PRIVATE` listings. Counterparty names are formatted strictly as `"First L."` without email or phone. `listing.auto_accept_price_per_hour` is never returned or logged in any response, error, event, or note. Non-participants receive `404` across read, seen, and action endpoints; `ADMIN` has read-only access (`200` on `GET`, `403` on `/action` and `/seen`).

### `GET /negotiations/summary`
- **Auth:** Bearer JWT
- **Response `200` (`NegotiationSummaryOut`):** `{ open_count, awaiting_my_action, unseen_events, latest_event_id, latest_event_preview }` (lazily expires stale negotiations).

### `GET /negotiations`
- **Auth:** Bearer JWT
- **Query:** `role?` (`renter|owner|all`), `status?` (`OPEN|ACCEPTED|REJECTED|EXPIRED|WITHDRAWN|UNAVAILABLE`)
- **Response `200` (`list[NegotiationOut]`):** Caller's negotiation threads (`all` for `ADMIN` read-only view), newest-updated first, including `viewer_role`, `counterparty_display`, `renter_last_offer`, `owner_last_counter`, `unseen_count`, `awaiting_my_action`, and `fallback_defaults` for failed threads (`start`, `end`, `vehicle_type`, `exclude_listing_ids`, `max_price_per_hour` = renter's last offer).

### `POST /negotiations`
- **Auth:** Bearer JWT
- **Request (`NegotiationStartIn`):** `{ listing_id, start, end, vehicle_type, vehicle_number, offer_price_per_hour, note? }`
  - `offer_price_per_hour` must be a whole integer number of rupees between `ceil(0.5 * effective_rate)` and `effective_rate`.
  - `note` has control characters stripped and max `200` characters.
- **Behavior:** Validates under `BEGIN IMMEDIATE` (not own listing, `APPROVED` & negotiable `PRIVATE`, supported `vehicle_type`, satisfiable window & free slot, renter `< 3` `OPEN` negotiations, no overlapping `REJECTED` cooldown within `NEGOTIATION_COOLDOWN_MINUTES`). If `offer_price_per_hour >= auto_accept_price_per_hour`, atomically runs `ACCEPT` booking creation (`SYSTEM` event) inside the same transaction.
- **Response `201` (`NegotiationDetailOut`):** Full thread + timeline `events[]`. `listing_address_private` and `booking` (`RESERVED`, `rate_snapshot = agreed_rate`, `daily_cap_snapshot = ceil(list_daily_cap_snapshot * agreed_rate / list_effective_rate)`, `qr_token` for renter/admin) appear immediately on auto-accept.
- **Errors:** `400` (invalid window), `401`, `404`, `409` (own listing, non-negotiable, wrong vehicle type, unavailable window, `3 OPEN` limit, cooldown), `422` (non-integer or out-of-range offer, invalid vehicle plate, note `> 200` chars).

### `GET /negotiations/{negotiation_id}`
- **Auth:** Bearer JWT (participant or read-only `ADMIN`; `404` otherwise)
- **Response `200` (`NegotiationDetailOut`):** Full thread with timeline `events[]`, `booking` (when `ACCEPTED`), and `fallback_defaults` (when `REJECTED | EXPIRED | WITHDRAWN | UNAVAILABLE`).

### `POST /negotiations/{negotiation_id}/action`
- **Auth:** Bearer JWT (participant `RENTER` or `OWNER`; `403` for non-participant `ADMIN`; `404` for third parties)
- **Rate limit:** Max `1` action per second per `negotiation_id` (`429` with `Retry-After: 1`).
- **Request (`NegotiationActionIn`):** `{ action: "COUNTER" | "ACCEPT" | "REJECT" | "WITHDRAW", price_per_hour?, note? }`
  - `WITHDRAW`: `RENTER` only at any time while `OPEN`.
  - `ACCEPT`, `REJECT`, `COUNTER`: turn holder only while `OPEN` (`409` out of turn or expired/terminal).
  - `COUNTER`: enforces round limits (`NEGOTIATION_MAX_OWNER_COUNTERS`, `NEGOTIATION_MAX_RENTER_OFFERS`; `0` counters in `SIMPLE` scope returns `409`), range, and strict monotonicity (`OWNER` decreases strictly; `RENTER` increases strictly and checks `auto_accept_price_per_hour`).
  - `ACCEPT`: re-validates listing status (`APPROVED`), availability/blocks, free slot, and renter `< 3 RESERVED` under `BEGIN IMMEDIATE`; creates booking via `book_in_current_tx` with agreed rate + scaled cap (`ceil(list_daily_cap_snapshot * agreed_rate / list_effective_rate)`) and generates signed QR PNG post-commit. Any re-validation failure persists `UNAVAILABLE` with a `SYSTEM` event and returns `409`.
- **Response `200` (`NegotiationDetailOut`).**
- **Errors:** `401`, `403` (owner `WITHDRAW` / `ADMIN` write), `404`, `409` (out-of-turn, round limit, expired, unavailable, already terminal), `422` (monotonicity, range, missing price), `429`.

### `POST /negotiations/{negotiation_id}/seen`
- **Auth:** Bearer JWT (participant; `403` for non-participant `ADMIN`; `404` for third parties)
- **Response `200` (`NegotiationSeenOut`):** `{ negotiation_id, seen_event_id, unseen_events }`.

