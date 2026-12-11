# ParkShare (SmartPark) — Smart Parking & Peer-to-Peer Spot Marketplace

A complete local-first **Smart Parking & Peer-to-Peer Driveway Marketplace** built with a **FastAPI** backend, an OpenCV slot-occupancy pipeline, SQLite (`WAL` mode + strict UTC timestamps), and a custom modern SPA in `web/` (**HTML, Graphite Coral SCSS tokens, vanilla ES modules, GSAP, Chart.js, Leaflet, Lucide, jsQR**) — plus the archived multipage Streamlit UI under `legacy_streamlit/` (`--legacy`).

Everything runs locally on a single machine with **zero cloud API keys, zero payment fees, and zero external model weight downloads**.

---

## Key Capabilities

| Area | Highlight Features | Key Modules |
| :--- | :--- | :--- |
| **L1 — Managed Lot Live Feed** | Daemon `VisionWorker` OpenCV contour/threshold detector, synthetic 12-bay simulator + webcam/MP4 support, `2 s` polling grid | `vision/worker.py`, `vision/detector.py`, `vision/synthetic_lot.py`, `backend/services/slot_status.py`, `web/src/pages/liveSlots.js` |
| **L2 — Managed Lot Booking** | PBKDF2-HMAC auth, JWT login (`sessionStorage`), half-open overlap guard, 15-min CV rule, 3-booking cap, no-show expiry | `backend/auth.py`, `backend/services/booking.py`, `backend/routers/bookings.py`, `web/src/pages/bookSlot.js` |
| **L3 — Signed QR Gate Access** | Separate `QR_SECRET` HS256 tickets, browser `jsQR` / `BarcodeDetector` upload & webcam scanner, barrier animation & `gate_logs` | `backend/services/qr_service.py`, `backend/routers/gate.py`, `web/src/pages/gateScanner.js`, `web/src/ui/qrScanner.js` |
| **L4 — Fee Engine & Receipts** | Whole-rupee `Decimal` (`ROUND_CEILING`) billing (`grace=15m`, hourly snapshot/capped rates, overstay surcharge), mock UPI/Card, `fpdf2` PDF receipts | `config/fee_rules.json`, `backend/services/fee_engine.py`, `backend/services/payment.py`, `backend/services/receipt.py`, `web/src/pages/exitPayment.js` |
| **L5 — Admin & Marketplace Summary** | Role-protected analytics, `15%` platform commission breakdown, listing moderation, formula-safe CSV exports, maintenance toggles | `backend/services/analytics.py`, `backend/routers/admin.py`, `web/src/pages/adminDashboard.js`, `web/src/utils/adminCharts.js` |
| **V3 — Peer Spot Marketplace** | Geolocation Haversine search (coords never placed in URLs), timezone-aware DST-safe weekly/dated schedules & blocks, Host wizard & earnings | `backend/services/listings.py`, `backend/services/availability.py`, `web/src/pages/{findParking,spotDetail,hostListings,hostEdit}.js` |
| **V3 — Price Negotiation** | Configurable `FULL` (`3` offers / `3` counters) & `SIMPLE` (`1` / `0`) scopes, zero-leak auto-accept, `BEGIN IMMEDIATE` locks, cooldown & fallback search | `backend/services/negotiation.py`, `backend/routers/negotiations.py`, `web/src/pages/offers.js` |

---

## System Architecture

FastAPI (`uvicorn :8000`) serves both the REST JSON API and the production Vite bundle (`web/dist/` mounted last on `/`), isolating UI rendering from database transactions while sharing one in-memory JPEG buffer with `VisionWorker`.

```mermaid
flowchart LR
    Browser["Browser SPA (web/dist -> Vite, GSAP, Chart.js, Leaflet, jsQR, Lucide)"]
    Legacy["Legacy Streamlit UI (legacy_streamlit/ -> opt-in --legacy :8501)"]

    subgraph Backend["FastAPI Server (uvicorn 127.0.0.1:8000)"]
        API["REST Routers\n(/auth, /slots, /listings, /negotiations,\n/bookings, /gate, /payments, /admin)"]
        Static["Static Mount /\n(web/dist/index.html + Latin fonts)"]
        Tasks["Lifespan & Async Expiry Task\n(booking & negotiation TTL cleanup)"]
        Vision["VisionWorker Daemon Thread\n(OpenCV adaptiveThreshold + lock JPEG buf)"]
        SQLite[("SQLite DB (parking.db)\nWAL Mode + PRAGMA foreign_keys=ON\n+ BEGIN IMMEDIATE write locks")]

        Tasks -->|periodic expiry| SQLite
        Vision -->|cv_occupied & occupancy_history| SQLite
        API <-->|SQLAlchemy 2.0 ORM| SQLite
        API -->|reads latest JPEG| Vision
    end

    Browser -->|"HTTP JSON + Bearer JWT + 2s/8s Polling"| API
    Browser -->|"GET / & assets"| Static
    Legacy -->|"HTTP REST (optional --legacy)"| API
```

---

## Entity-Relationship Diagram (V3 Schema)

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

    users {
        int id PK
        string name
        string email UK
        string password_hash
        enum role "USER | ADMIN"
        datetime created_at
    }

    listings {
        int id PK
        int owner_id FK
        enum type "MANAGED_LOT | PRIVATE"
        string title
        string locality
        string city
        string address_private
        float lat
        float lng
        enum vehicle_types "CAR | BIKE | BOTH"
        int price_per_hour
        int bike_price_per_hour "nullable"
        int daily_cap "nullable"
        bool negotiable
        int auto_accept_price_per_hour "private threshold"
        int capacity
        enum status "PENDING | APPROVED | REJECTED | PAUSED"
        string tz "IANA timezone"
        enum availability_mode "ALWAYS | SCHEDULED"
    }

    availability_rules {
        int id PK
        int listing_id FK
        int day_of_week "0=Mon .. 6=Sun"
        string start_local_time "HH:MM"
        string end_local_time "HH:MM or 24:00"
    }

    availability_windows {
        int id PK
        int listing_id FK
        datetime start_utc
        datetime end_utc
        string note
    }

    availability_blocks {
        int id PK
        int listing_id FK
        datetime start_utc
        datetime end_utc
        string reason
    }

    slots {
        int id PK
        int listing_id FK
        string label
        string zone "A | B | PVT"
        string roi_json
        bool is_maintenance
        bool cv_occupied
        datetime cv_updated_at
    }

    negotiations {
        int id PK
        int listing_id FK
        int renter_id FK
        int owner_id FK
        int booking_id FK "unique nullable"
        enum status "OPEN | ACCEPTED | REJECTED | EXPIRED | WITHDRAWN | UNAVAILABLE"
        enum turn "RENTER | OWNER"
        int list_price_snapshot
        int current_price
        int renter_offers_used
        int owner_counters_used
        datetime expires_at
    }

    negotiation_events {
        int id PK
        int negotiation_id FK
        int actor_id FK "nullable SYSTEM"
        enum actor_role "RENTER | OWNER | SYSTEM"
        enum kind "OFFER | COUNTER | ACCEPT | REJECT | WITHDRAW | EXPIRE | SYSTEM"
        int price_per_hour "nullable"
        string note "escaped <=200 chars"
        datetime created_at
    }

    bookings {
        int id PK
        int user_id FK
        int slot_id FK
        int listing_id FK
        int negotiation_id FK "unique nullable"
        string vehicle_number
        enum vehicle_type "CAR | BIKE"
        datetime start_time
        datetime end_time
        enum status "RESERVED | ACTIVE | COMPLETED | CANCELLED | EXPIRED"
        int rate_snapshot
        int daily_cap_snapshot
        int commission_pct_snapshot
        datetime entry_time
        datetime exit_time
    }

    payments {
        int id PK
        int booking_id FK "unique"
        int amount
        int base_fee
        int overstay_fee
        int platform_fee
        int owner_earning
        enum method "MOCK_UPI | MOCK_CARD"
        enum status "PENDING | COMPLETED | FAILED"
        datetime paid_at
    }

    gate_logs {
        int id PK
        datetime timestamp
        enum direction "ENTRY | EXIT"
        int booking_id FK "nullable"
        enum result "GRANTED | DENIED"
        string reason
    }

    occupancy_history {
        int id PK
        datetime timestamp
        int total_slots
        int occupied_slots
    }
```

---

## Tech Stack

- **Backend:** Python `3.10+` (`3.13` verified on Windows), FastAPI, Uvicorn, Pydantic v2, SQLAlchemy 2.0, SQLite (`WAL` + `BEGIN IMMEDIATE`), PyJWT, `hashlib.pbkdf2_hmac` (`100,000` SHA-256 iterations), FPDF2, OpenCV (`opencv-python`), NumPy, `qrcode[pil]`.
- **Frontend (`web/`):** Node `18+` (Vite 6, Sass, vanilla ES modules), Graphite Coral token architecture, `@fontsource/inter` & `@fontsource/jetbrains-mono` (Latin subsets only), Lucide icons, GSAP 3 + `ScrollTrigger`, Chart.js 4, Leaflet 1.9, `jsQR`.
- **Verification:** `pytest` (`162` tests), `vitest` (`38` tests in `TZ=America/New_York`), Playwright + `@axe-core/playwright` (`7` E2E specs across 390/768/1440 px), contrast & static palette gates (`0` literals outside `_tokens.scss`).

---

## Windows Setup & Running (PowerShell)

> **Important PowerShell Notes (Windows PowerShell 5.1):**
> - Run Python/backend commands from inside **`parking_system/`** (`Set-Location parking_system`).
> - Do **not** use `&&` in Windows PowerShell 5.1; separate chained commands with **`;`** instead.
> - Requires **Python 3.10+** and **Node.js 18+** (`node -v`).

### 1. Python Environment & Dependencies
```powershell
Set-Location parking_system
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
```

### 2. Configure Environment (`.env`)
```powershell
Copy-Item .env.example .env
```
> **Security Note:** `.env` is ignored by Git (`.gitignore`). Edit `.env` to replace `JWT_SECRET`, `QR_SECRET`, and `ADMIN_PASSWORD` with strong custom values before exposing on a network. Keep `NEGOTIATION_SCOPE=FULL` (default `3` offers / `3` counters) or set `NEGOTIATION_SCOPE=SIMPLE` (`1` offer, no counters).

### 3. Build the Web Frontend
```powershell
Set-Location web
npm ci
npm run build
Set-Location ..
```

### 4. Seed the Deterministic Dataset
```powershell
python seed.py --reset
```
Creates the 12-bay managed lot (`A1`–`B6`), `30` days of rush-hour managed history, `.env` admin user, `6` demo drivers, `8` spot owners, `14` private listings (`11 APPROVED`, `2 PENDING`, `1 REJECTED`), `25 COMPLETED` marketplace bookings with real `15%` platform fee / owner earnings splits, `3` future reservations, and `3` demo negotiation threads (`OPEN`, `ACCEPTED`, `REJECTED`).

### 5. Launch ParkShare
```powershell
python run_all.py
```
- **Web App:** `http://localhost:8000/`
- **Swagger API Docs:** `http://localhost:8000/docs`
- **Optional modes:**
  - `python run_all.py --dev` — also starts Vite HMR dev server (`http://127.0.0.1:5173`)
  - `python run_all.py --legacy` — also launches the archived Streamlit UI (`legacy_streamlit/app.py` on `:8501`)
  - `python run_all.py --lan` — opt-in `0.0.0.0` binding (change default credentials in `.env` first)
- Press **`Ctrl+C`** to shut down cleanly (`run_all.py` terminates the entire child process tree on Windows without orphan listeners).

---

## Running Verification Tests

```powershell
# 1. Backend tests (162 tests across unit, CV, migration, fee, geo, concurrency & security suites)
Set-Location parking_system
pytest -q

# 2. Frontend unit tests (38 tests, forced DST timezone check)
Set-Location web
$env:TZ="America/New_York"; npx vitest run

# 3. Palette contrast & token hygiene gates
node ..\scripts\check_contrast.mjs
node ..\scripts\check_palette_tokens.mjs

# 4. Consolidated end-to-end Playwright suite (uses temp DB + temp QR dir only; never touches parking.db)
npm run e2e
```

---

## Demo Walkthrough & Accounts

| Role | Login Identifier | Password | Highlight Flows |
| :--- | :--- | :--- | :--- |
| **Admin** | `admin` *(or `admin@parking.local`)* | `AdminPass123` *(or `.env` override)* | `#/admin` KPIs, Marketplace charts + `"View data"`, Listing Approvals, Maintenance Grid, CSV export |
| **Driver (Demo)** | `rohan.demo@parking.local` *(also `aarav`, `priya`, `sneha`, `kavya`, `vikram` `.demo@parking.local`)* | `DemoPass123` | `#/find` geolocation search, `#/spot` direct booking & Make Offer, `#/offers` counter/accept/fallback, `#/gate`, `#/exit` |
| **Host / Owner** | `owner1.demo@parking.local` .. `owner8.demo@parking.local` | `DemoPass123` | `#/host` listings, OPEN offer count badges, net earnings ledger, `#/host-edit` availability wizard & blocks |

### Recommended Live Demo Flow
1. **Home & Geolocation Search (`#/home` -> `#/find`):** Sign in as `rohan.demo@parking.local`, click **Use my location**, filter radius/time window, and inspect distance-sorted spots on Leaflet.
2. **Make an Offer & Counter (`#/spot` -> `#/offers`):** Pick **Church St Shaded Porch** (`owner1`), submit a negotiated hourly offer (`KA01P4E2E1`), respond as `owner1.demo@parking.local` with a counter (`Rs 62/h`), then accept as Rohan to unlock the revealed private courtyard address and signed QR ticket.
3. **Gate Entry & Exit Payment (`#/gate` -> `#/exit`):** Upload the QR PNG at Gate Scanner (**Entry Granted**), rescan to show duplicate **Entry Denied**, then run Exit & Payment (**Mock UPI**) to reconcile the exact `15%` platform fee and `owner1`'s live updated net payout on `#/host`.
4. **Reject & Fallback Search (`#/offers`):** On a rejected negotiation, inspect the pre-filled **Find another nearby spot** fallback (budget filter ON, rejected spot excluded) and reserve an alternative bay.
5. **Admin Marketplace & Approvals (`#/admin` -> `#/live`):** Sign in as `admin`, review **Marketplace Commission by Day** & **Negotiations by Outcome** charts + `"View data"` tables, approve pending **Indiranagar 100ft Stilt Bay**, toggle a slot to `MAINTENANCE` (verifying instant sync on `#/live`), and download a formula-safe CSV.

---

## Screenshots (`docs/screenshots/web/`)

| Screen | 1440 px Desktop | 390 px Mobile |
| :--- | :--- | :--- |
| **Hero Home** | ![Home Desktop](docs/screenshots/web/home_1440.png) | ![Home Mobile](docs/screenshots/web/home_390.png) |
| **Find Parking** | ![Find Parking Desktop](docs/screenshots/web/find_1440.png) | ![Find Parking Mobile](docs/screenshots/web/find_390.png) |
| **Spot Detail & Rules** | ![Spot Detail Desktop](docs/screenshots/web/spot_1440.png) | ![Spot Detail Mobile](docs/screenshots/web/spot_390.png) |
| **Offers Inbox & Accepted Ticket** | ![Offers Accepted Desktop](docs/screenshots/web/offers_accepted_1440.png) | ![Offers Accepted Mobile](docs/screenshots/web/offers_accepted_390.png) |
| **Gate Granted / Exit Paid** | ![Exit Paid Desktop](docs/screenshots/web/exit_paid_1440.png) | ![Gate Granted Mobile](docs/screenshots/web/gate_granted_390.png) |
| **Admin Marketplace & Analytics** | ![Admin Desktop](docs/screenshots/web/admin_1440.png) | ![Admin Mobile](docs/screenshots/web/admin_390.png) |
| **Host Dashboard & Approvals** | ![Host Desktop](docs/screenshots/web/host_1440.png) | ![Live Slots Mobile](docs/screenshots/web/live_slots_390.png) |

---

## Known Limitations & Future Scope

See [docs/KNOWN_ISSUES.md](docs/KNOWN_ISSUES.md) for security trade-offs, operational caveats (single-process in-memory rate limits, `sessionStorage` JWTs, mock payments, OSM tile privacy, `VisionWorker` polling lag), and deferred v3 extensions (host photos, wallets/payouts, reviews, disputes, owner check-in). Future production steps include PostgreSQL + `EXCLUDE USING GIST` booking constraints, ONNX/YOLO inference with ALPR, real payment webhooks, and IoT boom-barrier relays.

---

## Additional Documentation

- [Project Report](docs/PROJECT_REPORT.md)
- [API Contract](docs/API_CONTRACT.md)
- [Viva Voce Q&A (51 Questions)](docs/VIVA_QA.md)
- [Presentation Outline](docs/PPT_OUTLINE.md)
- [Known Issues & Caveats](docs/KNOWN_ISSUES.md)
- [Implementation Progress & Verification Logs](docs/PROGRESS.md)
