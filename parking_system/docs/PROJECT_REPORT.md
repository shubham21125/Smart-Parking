# Project Report: ParkShare (SmartPark) — Smart Parking & Peer-to-Peer Marketplace

---

## Abstract

Urban parking facilities face two simultaneous inefficiencies: off-street facilities lack real-time bay visibility and automated barrier validation, while private residential/commercial driveways remain idle during peak work or shopping hours. **ParkShare (SmartPark) v3** solves both in one unified local-first platform pairing an **OpenCV-monitored Managed Lot (`L1–L5`)** with a **Peer-to-Peer Private Spot Marketplace**.

The system runs a **FastAPI + SQLite (`WAL` mode + `UTCDateTime`)** backend (`uvicorn :8000`) serving a custom Vite-built Single Page App (`web/dist/` using Emerald Slate tokens, vanilla ES modules, Lucide icons, GSAP, Chart.js 4, Leaflet, and `jsQR`, while archiving the original multipage Streamlit UI cleanly under `legacy_streamlit/` for `--legacy` fallback). Deterministic verification spans **162 backend `pytest` tests** (including multi-thread concurrency mutation checks and CSV injection guards), **38 frontend `vitest` tests** under `TZ=America/New_York`, **38/38 WCAG AA palette contrast checks**, and **7 Playwright + `@axe-core/playwright` end-to-end tests** across desktop (`1440 px`), tablet (`768 px`), and mobile (`390 px`) viewports.

---

## 1. Architecture & System Boundaries

FastAPI serves both the REST API and the static compiled SPA (`web/dist/` mounted last on `/`), isolating UI rendering from transactional persistence:
- **Backend (`parking_system/backend/`):** Owns SQLite WAL connections, `BEGIN IMMEDIATE` write serialization, `VisionWorker` daemon thread (`vision/worker.py`) sharing one lock-guarded annotated JPEG buffer, periodic stale-booking & stale-negotiation expiry, and business rules (`slot_status.py`, `booking.py`, `availability.py`, `listings.py`, `negotiation.py`, `fee_engine.py`, `qr_service.py`, `payment.py`, `receipt.py`, `analytics.py`).
- **Web SPA (`parking_system/web/`):** Tokenized SCSS (`abstracts/_tokens.scss` with `0` color literals elsewhere), Latin-only self-hosted `@fontsource/inter` & `@fontsource/jetbrains-mono` subsets, route-scoped lifecycle cleanup (maps, ScrollTriggers, Charts, Blob URLs, visibility-aware pollers), and strict escaped HTML rendering (`html` tagged template + `setSafeHtml`).
- **Legacy UI (`parking_system/legacy_streamlit/`):** Relocated from `frontend/` and launchable on `:8501` via `python run_all.py --legacy`.

```mermaid
flowchart LR
    Browser["Custom Web SPA (web/dist -> Vite, GSAP, Chart.js, Leaflet, jsQR, Lucide)"]
    Legacy["Legacy Streamlit UI (legacy_streamlit/ -> --legacy :8501)"]

    subgraph Backend["FastAPI Process (127.0.0.1:8000)"]
        API["REST Routers\n(/auth, /slots, /listings, /negotiations,\n/bookings, /gate, /payments, /admin)"]
        Static["Static Mount /\n(web/dist/index.html)"]
        Tasks["Async Lifespan & Expiry Loop"]
        Vision["VisionWorker Daemon Thread\n(OpenCV + threading.Lock JPEG buf)"]
        DB[("SQLite parking.db\nWAL + PRAGMA foreign_keys=ON\n+ BEGIN IMMEDIATE")]

        Tasks -->|periodic TTL expiry| SQLite
        Vision -->|cv_occupied & history| DB
        API <-->|SQLAlchemy 2.0 ORM| DB
        API -->|latest JPEG| Vision
    end

    Browser -->|"HTTP JSON + Bearer JWT"| API
    Browser -->|"Static App Bundle"| Static
    Legacy -->|"REST HTTP"| API
```

---

## 2. Database Schema & V3 Extensions

All datetimes use `UTCDateTime` (`backend/models.py`), rejecting naive datetimes on bind and restoring `timezone.utc` on read. Existing v1 databases upgrade idempotently at startup via `migrate_v3.ensure_v3_migrated(engine)`.

```mermaid
erDiagram
    users ||--o{ listings : owns
    users ||--o{ bookings : reserves
    users ||--o{ negotiations : negotiates
    listings ||--o{ slots : contains
    listings ||--o{ availability_rules : defines
    listings ||--o{ availability_windows : adds
    listings ||--o{ availability_blocks : blocks
    listings ||--o{ negotiations : hosts
    slots ||--o{ bookings : hosts
    bookings ||--o| payments : settles
    bookings ||--o{ gate_logs : audits
    bookings |o--o| negotiations : originates_from
    negotiations ||--o{ negotiation_events : records
```

---

## 3. Marketplace Model & Commission Engine

- **Unified Listing & Slot Model (`ListingType.MANAGED_LOT` vs `PRIVATE`):**
  Every rentable physical location owns `1..N` rows in `slots`. The 12-bay facility (`A1`–`B6`) is modeled as one `MANAGED_LOT` listing (`zone` `"A"`/`"B"`), while host spots create `PRIVATE` listings (`capacity` `1..10`, zone `"PVT"`, `PENDING -> APPROVED` admin moderation lifecycle, `PAUSED`, or `REJECTED` with explicit reason).
- **Effective Hourly Rate (`effective_listing_hourly_rate`) & Daily Cap:**
  `CAR` uses `price_per_hour`; `BIKE` uses `bike_price_per_hour` when specified, or `ceil(price_per_hour * bike_multiplier)` (`0.5`). On booking confirmation, the effective hourly rate and scaled daily cap are snapshotted onto `Booking.rate_snapshot` and `Booking.daily_cap_snapshot` (with negotiated deals scaling daily cap as `ceil(list_daily_cap_snapshot * agreed_rate / list_effective_rate)`).
- **Platform Commission Split (`compute_commission`):**
  For `PRIVATE` bookings (`commission_pct_snapshot`, default `15%`), `platform_fee = ceil(total_rs * pct / 100)` using `Decimal(ROUND_CEILING)` and `owner_earning = total_rs - platform_fee`, guaranteeing `platform_fee + owner_earning == total_rs` in whole rupees. `MANAGED_LOT` bookings keep `platform_fee = 0`.
- **Host Earnings & Admin Marketplace Analytics:**
  - `GET /me/earnings` aggregates `COMPLETED` paid `PRIVATE` bookings across gross, platform fee, net payout, per-listing breakdown, and 30-day series.
  - `GET /admin/marketplace-summary?days=` provides read-only (`ADMIN`-only, `403` for `USER`, `401` logged out) reconciliation against `payments`, `listings`, `bookings`, and `negotiations` (gross, platform fee, owner net, active/pending listings, `bookings_by_listing_type`, `top_5_localities`, negotiation acceptance funnel, and `commission_by_day`).

---

## 4. Availability Engine with DST Handling (`backend/services/availability.py`)

Private spots support two schedules:
- **`ALWAYS`:** Continuous `[available_from_utc, available_until_utc)` validity bounded by search horizon.
- **`SCHEDULED`:** Union of recurring weekly `AvailabilityRule` intervals (`day_of_week`, `start_local_time`, `end_local_time`, supporting overnight midnight wrap such as `20:00–08:00` and `"24:00"`) plus explicit dated `AvailabilityWindow` ranges, minus owner `AvailabilityBlock` periods.
- **Timezone & DST Correctness:** Weekly rules are expanded strictly in the listing's IANA `ZoneInfo(listing.tz)` calendar date and converted per boundary instant to UTC before subtraction and intersection—ensuring overnight spans across spring-forward (`23h` local day) and fall-back (`25h` local day) shifts compute exact elapsed instants (`tests/test_v3_availability.py` & Vitest under `TZ=America/New_York`).

---

## 5. Geolocation & Privacy Model

- **Distance & Filtering (`POST /listings/search`):** Prefilters candidates by SQL bounding box (`bounding_box(lat, lng, radius_km)`) before computing exact great-circle distance (`haversine_distance_m`, verified `< 1 m` error on Bengaluru-Mysuru and Mumbai-Pune routes) and approximate walk time (`80 m/min`).
- **Privacy Protections:**
  1. Driver GPS coordinates (`lat`, `lng`) exist **only** in ephemeral client state (`store.js` / `#find-parking`) and JSON POST bodies—never in hash routes or query parameters, preventing browser history/referrer leaks.
  2. Public listing responses (`GET /listings/{id}`, `POST /listings/search`) round coordinates to **3 decimal places** (`~110 m` block granularity) and withhold `address_private` until the caller holds an owner/admin role or an active `RESERVED`/`ACTIVE` booking on that spot.
  3. Negotiation threads and owner booking lists expose counterparty names strictly as `"First L."` (`mask_display_name`) with zero email or phone fields.

---

## 6. Negotiation State Machine (`backend/services/negotiation.py`)

- **Configurable Scope (`NEGOTIATION_SCOPE`):** `FULL` sets `NEGOTIATION_MAX_RENTER_OFFERS=3` and `NEGOTIATION_MAX_OWNER_COUNTERS=3`; `SIMPLE` sets `1` / `0` and hides all counter controls in `#/offers`.
- **State Machine Transitions:**
  - `OPEN` alternates turn strictly between `OWNER` and `RENTER` via unified `POST /negotiations/{id}/action` (`COUNTER`, `ACCEPT`, `REJECT`, `WITHDRAW`), throttled to `1 req/s/negotiation` (`HTTP 429`).
  - Renter offers must stay in `[ceil(0.5 * eff_rate), eff_rate]` and strictly increase; owner counters stay between renter's current offer and list effective rate and strictly decrease.
  - **Zero-Leak Auto-Accept:** Every renter offer (`POST` and renter `COUNTER`) checks `offer >= auto_accept_price_per_hour` inside the transaction without ever returning, logging, or leaking the owner's threshold.
  - **Binding Accept & `UNAVAILABLE` Fallback:** Accepting invokes `book_in_current_tx(..., negotiated=True)` atomically inside `BEGIN IMMEDIATE`. If capacity, availability, block, or the 3-booking cap fails at commit time, the thread commits `UNAVAILABLE` + a `SYSTEM` event and returns `409` alongside `fallback_defaults` (`start`, `end`, `vehicle_type`, `exclude_listing_ids`, `max_price_per_hour`) to prefill nearby affordable alternatives.

---

## 7. Concurrency Hardening & Mutation-Test Evidence

Every state-changing operation (booking creation, entry/exit scan, idempotent payment, negotiation start/counter/accept/expire) acquires SQLite's write lock up front via `database_mod.begin_immediate(db)` (`BEGIN IMMEDIATE`), re-reading fresh state inside the lock before mutating rows.

Both N3a booking/gate hardening and P2 negotiation threads were audited under real multi-threaded contention alongside **without-lock mutation checks** (monkeypatching `begin_immediate` to deferred transactions so `tests/invariants.py::check_invariants` proves failure when locking is disabled):

| Scenario | With `BEGIN IMMEDIATE` Lock | Without Lock Mutation Check (`test_v3_negotiation.py`) |
| :--- | :--- | :--- |
| `duplicate_accepts` | `PASS (codes=[200, 409], bookings=1)` | `CAUGHT FAILURE`: Slot double-booked (`#1` vs `#2` overlap) |
| `two_negs_last_slot` | `PASS (codes=[200, 409], bookings=1)` | `CAUGHT FAILURE`: Slot double-booked (`#1` vs `#2` overlap) |
| `counter_vs_accept` | `PASS (codes=[200, 409])` | `CAUGHT FAILURE`: Both applied / non-monotonic events (`ev#2 > ev#3`) |
| `expiry_vs_accept` | `PASS (out=['expired=0', 200], status=ACCEPTED, bookings=1)` | `CAUGHT FAILURE`: Booking linked to `EXPIRED` negotiation |
| `start_spam_beyond_3_open` | `PASS (codes=[201..409], open=3)` | `CAUGHT FAILURE`: Renter exceeded max 3 OPEN (`found 6`) |

---

## 8. Design System ("Emerald Slate") & Accessibility

- **Single Token Source (`web/src/styles/abstracts/_tokens.scss`):** Clean off-white `#F8FAFC` page, crisp `#FFFFFF` cards (`#E2E8F0` hairline border), dark hero `#080D0B` + sidebar `#101A15` / `#153D29`, brand emerald action `#15803D` (`#166534` hover), hero/dark highlight `#22C55E`, and `#0F172A` / `#64748B` / `#475569` text hierarchy. Automated static palette audit guarantees **`0` color literals outside `_tokens.scss`** and **`0` disallowed colors**.
- **Colorblind-Safe Dual Encoding:** Every status badge (`VACANT`/`APPROVED`/`ACCEPTED`, `OCCUPIED`/`DENIED`/`REJECTED`/`UNAVAILABLE`, `RESERVED`/`PENDING`/`OPEN`, `ONLINE`/`NEGOTIABLE`, `MAINTENANCE`/`EXPIRED`/`WITHDRAWN`), chart series (`CAR` solid `#0F172A` vs `BIKE` `#15803D` hatched, dark `#0F172A` bar borders), and gate banner combines color, a Lucide icon (`1.75` stroke), explicit uppercase label + toast prefix (`Success:`, `Info:`, `Warning:`, `Error:`), and distinct border strokes (verified in grayscale screenshots).
- **WCAG AA & Keyboard Verification:** `38/38` computed contrast pairs PASS (`>= 4.5:1` text, `>= 3:1` graphics/large text); `0` sub-44 px touch targets and `0` horizontal overflow at `390`, `768`, and `1440 px`; `tabindex="0" role="region"` scrollable tables and logs; complete keyboard-only flow (`Tab`/`Shift+Tab`/`Enter`/`Space`/`Escape`) and `prefers-reduced-motion` GSAP + Chart.js compliance with **`0` Axe serious/critical issues**.

---

## 9. Testing Strategy & Measured Counts

| Layer / Suite | Scope | Measured Result |
| :--- | :--- | :--- |
| **`pytest -v` (16 modules, `162` tests)** | `test_admin` (`10`), `test_api_flow` (`2`), `test_booking` (`10`), `test_exit_payment` (`4`), `test_fee_engine` (`16`), `test_p4_admin_and_security` (`4`), `test_qr` (`4`), `test_slot_status` (`10`), `test_v3_availability` (`8`), `test_v3_listings_and_concurrency` (`4`), `test_v3_marketplace_fees_and_earnings` (`28`), `test_v3_migration_and_commission` (`3`), `test_v3_negotiation` (`33`), `test_v3_race_hardening` (`6`), `test_v3_search_and_geo` (`4`), `test_vision` (`16`) | **`162 passed`** (`169.83 s`); CV accuracy `1,200 / 1,200` (`100.0000%`); temp DBs only |
| **`vitest` (`TZ=America/New_York`)** | Timezone/DST helpers, validation, admin utils, Zustand-style store, Haversine/privacy, search window, HTML escaping, money formatting, router guards (`9` files) | **`38 passed`** |
| **Static Design & Contrast Audits** | `scripts/check_contrast.mjs` + `scripts/check_palette_tokens.mjs` + PowerShell grep + Latin-only Vite build | **`38/38` contrast**, **`0`** literals outside `_tokens.scss`, entry JS **`45.96 kB`** gzip |
| **Playwright + Axe (`npm run e2e`)** | Consolidated temporary-DB suites (`p1_emerald_slate`, `p3_negotiation`, `p4_e2e_suite`) covering Journeys (a)–(e), keyboard walkthroughs, reduced motion, offline mode, cleanup after 5 route cycles, `390/768/1440 px` targets, Performance CLS (`0`), and security/XSS/IDOR | **`7/7` E2E specs PASS** (`0` Axe serious/critical, `0` unexpected console/page errors) |

---

## 10. Visual Showcase (`docs/screenshots/web/`)

| Flow | Preview |
| :--- | :--- |
| **Home Hero & Telemetry (`1440 px`)** | ![Home Hero](screenshots/web/home_1440.png) |
| **Geolocation Spot Search (`1440 px`)** | ![Find Parking](screenshots/web/find_1440.png) |
| **Accepted Offer QR & Revealed Address (`1440 px`)** | ![Accepted Offer](screenshots/web/offers_accepted_1440.png) |
| **Exit Paid Settlement (`1440 px`)** | ![Exit Paid](screenshots/web/exit_paid_1440.png) |
| **Admin Marketplace Commission & Negotiations (`1440 px`)** | ![Admin Analytics](screenshots/web/admin_1440.png) |
| **Host Earnings & Listings (`1440 px`)** | ![Host Dashboard](screenshots/web/host_1440.png) |
| **Mobile `390 px` Admin Marketplace & Offers** | ![Admin Mobile](screenshots/web/admin_390.png) |

---

## 11. Known Limitations & Future Scope

Operational caveats (public IDs on non-PII discovery/receipt endpoints, default dev `.env.example` warnings, in-memory single-process rate limits, `sessionStorage` JWT trade-offs, mock payments, OSM tile lookups, `VisionWorker` `3 s` polling lag, untested native `BarcodeDetector` path in headless Chromium, HTTP polling) and deferred V3 features are catalogued in [KNOWN_ISSUES.md](KNOWN_ISSUES.md).
