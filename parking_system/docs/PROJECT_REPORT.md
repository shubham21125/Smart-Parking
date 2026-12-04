# Project Report: Real-Time Vehicle Parking Management System Using Python and Computer Vision

---

## Abstract

Urban and campus parking facilities often suffer from two connected inefficiencies: drivers lose time searching for empty bays without real-time visibility, while entry/exit counters rely on error-prone manual ticketing, flat pricing, or insecure paper slips. This project implements a complete, local, single-machine **Real-Time Vehicle Parking Management System** in Python across five tightly integrated layers: **(L1)** OpenCV live bay occupancy sensing and display, **(L2)** role-based user authentication and conflict-free slot reservation, **(L3)** cryptographically signed JWT QR gate verification and logging, **(L4)** externalized `Decimal` fee computation with mock payment and automated `fpdf2` receipts, and **(L5)** an administrative analytics dashboard populated by a 30-day realistic simulator.

The architecture follows a strict two-process boundary—a **FastAPI + Uvicorn** backend process housing SQLite (`WAL` mode) and an in-memory background `VisionWorker` daemon thread, and a **Streamlit** multipage frontend communicating solely over REST HTTP (`requests.Session`). Verification across all **72 automated `pytest` test cases** achieves **100% pass rate**, including **100.0000% (1,200 / 1,200)** slot classification accuracy on the synthetic lot benchmark and a clean Windows fresh-clone installation and `Ctrl+C` process-tree teardown.

---

## 1. Introduction & Problem Statement

Conventional parking lots typically suffer from five operational gaps:
1. **No Live Bay Visibility:** Drivers enter blind and cruise lanes unnecessarily, creating congestion and emissions.
2. **Double-Booking & Stale Holds:** Online reservations fail when physical walk-ins occupy a bay or no-show reservations lock a bay indefinitely.
3. **Spoofable & Slow Gate Checks:** Plain sequential ticket numbers or paper receipts are easy to forge and do not capture exact entry/exit timestamps.
4. **Pricing Ambiguity:** Manual calculations frequently mishandle grace thresholds, started-hour rounding, half-rate two-wheelers, multi-day caps, and post-booking overstays.
5. **Lack of Operational Telemetry:** Operators lack hourly arrival curves, zone revenue splits, no-show metrics, and audit logs for denied gate entries.

This project addresses all five problems cleanly using standard Python tooling with **zero paid APIs, cloud services, Docker dependencies, or deep-learning model downloads**.

---

## 2. Objectives

- Build an **OpenCV occupancy pipeline** (`vision/detector.py`) paired with a deterministic 12-slot simulator (`vision/synthetic_lot.py`) and optional webcam/MP4 + interactive ROI calibration (`vision/slot_mapper.py`).
- Enforce **one canonical slot-status resolution function** (`get_slot_status`) combining live maintenance state, live camera occupancy, active vehicles, and near-term reservations across every endpoint and UI screen.
- Implement **strict reservation constraints**: PBKDF2-HMAC user auth, non-overlapping interval validation, 15-minute CV occupancy rule, per-user 3-reservation cap, and automatic no-show expiry.
- Generate **HMAC-signed QR tickets** using a dedicated `QR_SECRET` distinct from login authentication (`JWT_SECRET`), verified via `cv2.QRCodeDetector` + `QRCodeDetectorAruco` fallback with complete audit trails in `gate_logs`.
- Compute deterministic whole-rupee charges via **`Decimal` + `ROUND_CEILING`** driven by `config/fee_rules.json`, supporting zero-fee grace exits, mock UPI/Card payments, and downloadable PDF receipts (`fpdf2`).
- Provide **role-protected Admin Analytics (`HTTP 403` for non-admins)** with Plotly charts, filterable CSV exports, and one-click maintenance toggles.

---

## 3. System Architecture

The application runs as **two isolated OS processes** orchestrated on Windows via `run_all.py`:
- **Process A (`uvicorn backend.main:app` on `:8000`):** Exposes FastAPI routers (`auth`, `bookings`, `gate`, `payments`, `admin`), `/slots`, `/vision/frame.jpg`, `/vision/status`, and `/health`. On startup lifespan, it initializes SQLite (`PRAGMA journal_mode=WAL`, `PRAGMA foreign_keys=ON`), seeds the 12 slots and `.env` admin user, and spawns `VisionWorker` as a daemon thread. `VisionWorker` reads frames at `VISION_INTERVAL` (`3` s), updates `slots.cv_occupied` and `occupancy_history` (every `60` s), triggers `expire_stale_bookings`, and writes annotated JPEGs to a `threading.Lock`-guarded memory buffer.
- **Process B (`streamlit run frontend/app.py` on `:8501`):** Renders five user/operator pages (`1_Live_Slots`, `2_Book_Slot`, `3_Gate_Scanner`, `4_Exit_and_Payment`, `5_Admin_Dashboard`). Streamlit never imports `backend.database` or ORM models; every interaction flows through `frontend/api_client.py` (`requests.Session`). Live monitoring polls `GET /vision/frame.jpg` inside `@st.fragment(run_every=2)` without WebRTC.

```mermaid
flowchart LR
    subgraph ProcessA["Process A: FastAPI Backend (:8000)"]
        Routers["FastAPI Routers\n(/auth, /bookings, /gate,\n/payments, /admin, /slots)"]
        VisionAPI["Vision Endpoints\n(/vision/frame.jpg, /vision/status)"]
        Worker["VisionWorker Thread\n(daemon, OpenCV detector)"]
        Buffer[("In-Memory JPEG\n(threading.Lock)")]
        DB[("SQLite parking.db\n(WAL Mode + UTCDateTime)")]

        Worker -->|detect_slots & annotate| Buffer
        Worker -->|update cv_occupied & expire bookings| DB
        VisionAPI -->|read bytes| Buffer
        Routers <-->|SQLAlchemy ORM| DB
    end

    subgraph ProcessB["Process B: Streamlit Frontend (:8501)"]
        UI["Multipage UI (L1 to L5)"]
        HTTP["frontend/api_client.py\n(requests.Session)"]
        UI --> HTTP
    end

    HTTP -->|"HTTP JSON + JWT Bearer\n& 2s JPEG Polling"| Routers
    HTTP -->|"GET /vision/frame.jpg"| VisionAPI
```

---

## 4. Database Design & Entity-Relationship Diagram

All persistent timestamps use a custom SQLAlchemy `UTCDateTime` `TypeDecorator` (`backend/models.py`) that rejects naive datetimes at bind time, normalizes values to UTC, and restores `timezone.utc` when SQLite returns naive ISO strings. Monetary values are stored in whole rupees (`Rs`, rounded UP cleanly via `Decimal`).

```mermaid
erDiagram
    users ||--o{ bookings : creates
    slots ||--o{ bookings : hosts
    bookings ||--o| payments : settles
    bookings ||--o{ gate_logs : audits

    users {
        int id PK
        string name
        string email UK
        string password_hash
        enum role "USER or ADMIN"
        datetime created_at "UTCDateTime"
    }

    slots {
        int id PK
        string label UK "e.g. A1 to B6"
        string zone "A or B"
        string roi_json
        bool is_maintenance
        bool cv_occupied
        datetime cv_updated_at "UTCDateTime"
    }

    bookings {
        int id PK
        int user_id FK
        int slot_id FK
        string vehicle_number
        enum vehicle_type "CAR or BIKE"
        datetime start_time "UTCDateTime"
        datetime end_time "UTCDateTime"
        enum status "RESERVED, ACTIVE, COMPLETED, CANCELLED, EXPIRED"
        datetime entry_time "nullable UTC"
        datetime exit_time "nullable UTC"
        datetime created_at "UTCDateTime"
    }

    payments {
        int id PK
        int booking_id FK "unique"
        int amount "whole Rs"
        int base_fee "whole Rs"
        int overstay_fee "whole Rs"
        enum method "MOCK_CARD or MOCK_UPI"
        enum status "PENDING or PAID"
        datetime paid_at "UTCDateTime"
    }

    gate_logs {
        int id PK
        datetime timestamp "UTCDateTime"
        enum direction "ENTRY or EXIT"
        int booking_id FK "nullable"
        enum result "GRANTED or DENIED"
        string reason
    }

    occupancy_history {
        int id PK
        datetime timestamp "UTCDateTime"
        int total_slots
        int occupied_slots
    }
```

---

## 5. Module Descriptions

### Backend (`parking_system/backend/`)
- `config.py`: Loads `.env` settings (`JWT_SECRET`, `QR_SECRET`, `ADMIN_USERNAME`, `ADMIN_PASSWORD`, `DISPLAY_TZ`, `VIDEO_SOURCE`, `DATABASE_URL`, `DETECTION_THRESHOLD`, `VISION_INTERVAL`) into a validated Pydantic `Settings` object.
- `database.py`: Configures SQLAlchemy `Engine`, `SessionLocal`, and connection pragmas (`WAL`, `synchronous=NORMAL`, `foreign_keys=ON`).
- `models.py`: Defines `UTCDateTime`, domain enums (`UserRole`, `BookingStatus`, `VehicleType`, `PaymentMethod`, `PaymentStatus`, `GateDirection`, `GateResult`), and all six relational ORM models.
- `auth.py`: Implements stdlib `hashlib.pbkdf2_hmac` password hashing (`100,000` SHA-256 iterations, `16`-byte salt, `hmac.compare_digest`), login JWT creation/decoding (`JWT_SECRET`, 24 h TTL), FastAPI dependencies (`get_current_user`, `require_admin`), and `.env` admin provisioning (`ensure_admin_seeded`).
- `schemas.py`: Request/response Pydantic schemas for auth, slots, bookings, gate entry/exit, payments, receipts, and admin analytics.
- `main.py`: FastAPI lifecycle manager, router registration, `/vision/frame.jpg`, `/vision/status`, `/slots`, and `/health`.
- `routers/` (`auth.py`, `bookings.py`, `gate.py`, `payments.py`, `admin.py`): REST endpoint adapters returning spec-compliant JSON (`{"detail": "..."}`) and HTTP status codes (`400`, `401`, `403`, `404`, `409`).
- `services/`:
  - `slot_status.py`: Authoritative `get_slot_status(slot, now, bookings)` precedence resolver.
  - `booking.py`: `create_booking`, `list_user_bookings`, `cancel_booking`, and `expire_stale_bookings`.
  - `qr_service.py`: `create_qr_token`, `generate_qr_png`, `decode_qr_token`, and `process_gate_entry`.
  - `fee_engine.py`: Externalized JSON rule loader and `Decimal` fee calculator (`calculate_fee`).
  - `payment.py`: `process_exit_scan`, `_validate_mock_payment_fields`, and `process_mock_payment`.
  - `receipt.py`: Generates downloadable PDF payment receipts using `fpdf2`.
  - `analytics.py`: Aggregates 30-day metrics (`Asia/Kolkata`), filters admin booking/payment/gate tables, toggles slot maintenance, and formats CSV downloads.

### Vision (`parking_system/vision/`)
- `slots.json`: Normalized 12-slot bounding-box coordinates (`A1`–`A6` top row, `B1`–`B6` bottom row).
- `synthetic_lot.py`: Deterministic `640×480` top-down parking lot simulator (`SyntheticLot(seed=42)`) rendering asphalt, lane markings, cars with roofs/windshields, and ground-truth labels.
- `detector.py`: Classical OpenCV pipeline (`detect_slots`) annotating slot boxes (`RED` occupied, `GREEN` free) and a top `"Free X / Total Y"` header.
- `worker.py`: Background thread with exponential retry backoff (`"starting"` -> `"online"` / `"camera offline"`) on video capture failures.
- `slot_mapper.py`: Interactive OpenCV mouse drag utility to remap ROIs onto real webcam/MP4 frames and save `slots.json`.

### Frontend & Tooling (`parking_system/frontend/`, `seed.py`, `run_all.py`)
- `frontend/api_client.py`: Central HTTP client using `requests.Session` targeting `http://127.0.0.1:8000` cleanly.
- `frontend/qr_utils.py`: Timezone display formatting (`DISPLAY_TZ`) and QR image decoding (`cv2.QRCodeDetector` + `QRCodeDetectorAruco` fallback).
- `frontend/pages/` (`1_Live_Slots.py` through `5_Admin_Dashboard.py`): Streamlit multipage dashboards.
- `seed.py`: CLI seeder creating admin/demo users, 30 days of rush-hour bookings with ~10% no-show rate, fee-engine payments, `gate_logs`, and `occupancy_history`.
- `run_all.py`: Cross-platform launcher starting backend and headless frontend together and tearing down the entire Windows process tree on `Ctrl+C` (`taskkill /F /T /PID` fallback) without leaving orphans.

---

## 6. Core Algorithms

### 6.1 Computer Vision Detection Pipeline (`vision/detector.py::detect_slots`)
For each captured BGR frame `F` and each configured ROI `[x, y, w, h]`:
1. Convert BGR -> Grayscale (`cv2.cvtColor(..., COLOR_BGR2GRAY)`).
2. Reduce camera noise via `cv2.GaussianBlur(gray, (3, 3), 1)`.
3. Segment local texture/edges against uniform asphalt via `cv2.adaptiveThreshold(..., maxValue=255, ADAPTIVE_THRESH_GAUSSIAN_C, THRESH_BINARY_INV, blockSize=25, C=10)`.
4. Suppress isolated pixel noise via `cv2.medianBlur(..., 5)` and dilate foreground contours (`3×3` kernel, 1 iteration).
5. Count active foreground pixels inside ROI: `non_zero = cv2.countNonZero(mask[y:y+h, x:x+w])`.
6. Classify bay occupied if `non_zero >= slot_threshold` (default `DETECTION_THRESHOLD = 500`), draw rectangle and `"Free X / Total Y"` overlay, and encode to JPEG.

### 6.2 Unified Slot-Status Precedence (`backend/services/slot_status.py::get_slot_status`)
First matching rule determines a bay's operational state across APIs and UI:
1. **`MAINTENANCE`** if `slot.is_maintenance` is `True`.
2. **`OCCUPIED`** if `slot.cv_occupied` is `True` OR an `ACTIVE` booking exists on that slot.
3. **`RESERVED`** if a `RESERVED` booking exists whose grace interval `[start_time, start_time + 15 min)` contains `now` OR whose `start_time` satisfies `now < start_time <= now + 15 min`.
4. **`VACANT`** otherwise.

### 6.3 Fee Calculation Algorithm (`backend/services/fee_engine.py::calculate_fee`)
Configured in `config/fee_rules.json` (`grace_minutes=15`, `first_hour_fee=20`, `additional_hour_fee=15`, `daily_cap=200`, `overstay_surcharge_per_hour=10`, `bike_multiplier=0.5`), evaluated strictly in `Decimal` with `ROUND_CEILING`:
1. Compute elapsed seconds `S = exit_utc - entry_utc`. If `S <= 15 min`, **`total = 0`** (`base_fee = 0`, `overstay_fee = 0`). Once `15 min` is exceeded, the grace period is **not** deducted.
2. Split `S` into `D = floor(S / 24h)` full-day blocks (each charged `daily_cap = Rs 200`) and remainder `R`:
   - If `0 < R <= 60 min`: `rem_fee = Rs 20`.
   - If `R > 60 min`: `rem_fee = min(20 + ceil((R - 60 min) / 60 min) * 15, 200)`.
   - Raw `base_dec = D * 200 + rem_fee`.
3. If `exit_utc > booked_end_utc`, compute `overstay_sec = exit_utc - booked_end_utc` and `overstay_dec = ceil(overstay_sec / 3600) * 10` (**uncapped**).
4. Multiply by `factor = 0.5` for `BIKE` (`1.0` for `CAR`), ceiling both `base_fee` and `overstay_fee` independently to whole integers (`int`), and return `total = base_fee + overstay_fee`.

#### Worked Fee Examples (All Verified in `tests/test_fee_engine.py`)

| Scenario (`case_id`) | Duration | Booked Window | Vehicle | Base (Rs) | Overstay (Rs) | Total (Rs) |
| :--- | :--- | :--- | :--- | ---: | ---: | ---: |
| `car_10m_grace` | 10 min | 1 h | CAR | 0 | 0 | **0** |
| `car_15m_exact_grace` | 15 min | 1 h | CAR | 0 | 0 | **0** |
| `car_16m_first_hour` | 16 min | 1 h | CAR | 20 | 0 | **20** |
| `car_60m_first_hour` | 60 min | 1 h | CAR | 20 | 0 | **20** |
| `car_61m_second_hour` | 61 min | 2 h | CAR | 35 | 0 | **35** |
| `car_2h01m` | 2 h 01 min | 3 h | CAR | 50 | 0 | **50** |
| `car_12h` | 12 h | 12 h | CAR | 185 | 0 | **185** |
| `car_13h_cap_reached` | 13 h | 13 h | CAR | 200 | 0 | **200** |
| `car_14h_capped` | 14 h | 14 h | CAR | 200 | 0 | **200** |
| `car_25h_day_plus_1h` | 25 h | 25 h | CAR | 220 | 0 | **220** |
| `car_10_to_1330_booked_1200_overstay` | 3 h 30 min | 2 h | CAR | 65 | 20 | **85** |
| `bike_61m_round_up` | 61 min | 2 h | BIKE | 18 | 0 | **18** |
| `bike_16m_half_first_hr` | 16 min | 1 h | BIKE | 10 | 0 | **10** |

### 6.4 Signed QR Entry/Exit Protocol (`backend/services/qr_service.py`)
1. On booking creation, sign payload `{"bid": booking.id, "vehicle": booking.vehicle_number, "iat": ..., "exp": booking.end_time + 6h}` with `QR_SECRET` (`HS256`) and render PNG (`data/qr_codes/{id}.png`).
2. `POST /gate/entry` validates signature & expiry against `QR_SECRET`, loads the booking, matches plate string, requires `status == RESERVED` (distinct HTTP `409` messages for `ACTIVE`, `CANCELLED`, `COMPLETED`, `EXPIRED`), and enforces `[start_time - 10 min, start_time + 15 min]`. Every outcome inserts a row into `gate_logs`.
3. `POST /gate/exit` verifies the QR token on an `ACTIVE` booking, runs `calculate_fee()`, and either auto-completes (`total == 0`) or returns itemized checkout charges finalized by `POST /payments/pay` (`process_mock_payment`) + `/bookings/{id}/receipt.pdf`.

---

## 7. Testing & Verification (72/72 Passing)

Running `pytest -s -v` executed **72 automated tests** across 8 test modules with **72 passed, 0 failed, 0 skipped**:

### Test Suite Inventory

1. **`tests/test_admin.py` (10 tests):**
   - `test_admin_endpoints_reject_unauthenticated_and_non_admin[GET-/admin/analytics]`
   - `test_admin_endpoints_reject_unauthenticated_and_non_admin[GET-/admin/slots]`
   - `test_admin_endpoints_reject_unauthenticated_and_non_admin[PATCH-/admin/slots/1]`
   - `test_admin_endpoints_reject_unauthenticated_and_non_admin[GET-/admin/bookings]`
   - `test_admin_endpoints_reject_unauthenticated_and_non_admin[GET-/admin/payments]`
   - `test_admin_endpoints_reject_unauthenticated_and_non_admin[GET-/admin/gate-logs]`
   - `test_admin_endpoints_reject_unauthenticated_and_non_admin[GET-/admin/csv-export?dataset=bookings]`
   - `test_seeded_30_day_analytics_and_real_fee_engine`
   - `test_admin_filters_and_csv_export`
   - `test_maintenance_toggle_updates_live_slots_and_blocks_bookings`
2. **`tests/test_api_flow.py` (2 tests):**
   - `test_seeded_admin_can_login`
   - `test_register_login_book_and_cancel_flow`
3. **`tests/test_booking.py` (10 tests):**
   - `test_bookings_require_auth`
   - `test_overlapping_booking_returns_409_and_touching_succeeds`
   - `test_overlap_with_active_booking_returns_409`
   - `test_immediate_booking_on_cv_occupied_slot_returns_409`
   - `test_future_booking_on_cv_occupied_slot_succeeds`
   - `test_maintenance_slot_rejected_409`
   - `test_max_3_reserved_bookings_per_user`
   - `test_auto_expiry_unit_and_lazy_on_read`
   - `test_booking_time_validation_and_naive_rejection`
   - `test_cancel_rules_ownership_and_status`
4. **`tests/test_exit_payment.py` (4 tests):**
   - `test_paid_exit_upi_flow_and_pdf_receipt`
   - `test_paid_exit_mock_card_validation_and_success`
   - `test_zero_fee_exit_skips_payment_and_provides_pdf`
   - `test_exit_denied_when_not_active_or_invalid_qr`
5. **`tests/test_fee_engine.py` (16 tests):**
   - `test_spec_worked_examples` (13 parametrized worked cases matching Section 6.3 above)
   - `test_bike_overstay_rounds_up_and_uncapped_overstay`
   - `test_custom_fee_rules_json_is_editable`
   - `test_fee_engine_rejects_naive_and_negative_duration`
6. **`tests/test_qr.py` (4 tests):**
   - `test_qr_payload_claims_and_png_decodable_with_cv2`
   - `test_valid_qr_grants_entry_and_sets_active`
   - `test_all_denial_reasons_are_distinct_and_logged`
   - `test_missing_booking_vehicle_mismatch_and_login_jwt_denied`
7. **`tests/test_slot_status.py` (10 tests):**
   - `test_precedence_1_maintenance_overrides_occupied_and_reserved`
   - `test_precedence_2_cv_occupied_overrides_reserved`
   - `test_precedence_2_active_booking_overrides_vacant_cv_and_reserved`
   - `test_precedence_3_reserved_inside_grace_window`
   - `test_precedence_3_reserved_at_exact_grace_end_is_vacant`
   - `test_precedence_3_reserved_starts_within_next_15_min`
   - `test_precedence_3_future_reserved_beyond_15_min_is_vacant`
   - `test_non_active_non_reserved_bookings_do_not_occupy_or_reserve`
   - `test_precedence_4_vacant`
   - `test_naive_datetime_rejected`
8. **`tests/test_vision.py` (16 tests):**
   - `test_synthetic_lot_produces_valid_frames`
   - `test_synthetic_lot_is_deterministic`
   - `test_synthetic_lot_toggles_cars_occasionally`
   - `test_detector_accuracy_over_100_frames` (**`100.0000% (1200/1200)`**)
   - `test_detect_slots_returns_correct_shape_and_per_slot_threshold`
   - `test_vision_frame_endpoint_returns_valid_jpeg`
   - `test_failing_source_sets_camera_offline_without_crashing_api`
   - `test_vision_status_shape`
   - `test_slots_endpoint_returns_all_12_slots_with_valid_status`
   - `test_slot_status_rule1_maintenance` through `test_slot_status_rule4_vacant` (7 precedence integration checks)

---

## 8. Results & Application Screenshots

Clean seeded baseline (`python seed.py --reset`): **`576` bookings**, **`494` payments**, **`721` `occupancy_history` rows** spanning 30 days (`Rs 20,896` over the trailing 30-day analytics window, `9.1%` no-show rate, `132.8 min` average stay).

### Layer 1: Live Slot Display
![Live Slots](screenshots/01_live_slots.png)

### Layer 2: Reservation & Signed QR Generation
![Book Slot with QR](screenshots/02_book_slot_qr.png)

### Layer 3: Gate Scanner — Entry Granted & Replay Denied
![Gate Scanner Granted](screenshots/03_gate_scanner_granted.png)
![Gate Scanner Denied](screenshots/04_gate_scanner_denied.png)

### Layer 4: Exit Fee Breakdown, Mock Payment & PDF Receipt
![Exit Fee Breakdown and Payment](screenshots/05_exit_fee_payment.png)
![Exit Receipt Download](screenshots/06_exit_receipt.png)

### Layer 5: Admin Analytics Dashboard & Maintenance Control
![Admin KPIs and Charts](screenshots/07_admin_dashboard_kpis_charts.png)
![Admin Maintenance Control and Tables](screenshots/08_admin_maintenance_toggle.png)

---

## 9. Known Limitations

- **Snapshot Camera QR Scanning:** Browser constraints (`no streamlit-webrtc`) restrict Gate/Exit camera scans to single snapshots via `st.camera_input` plus PNG/JPG upload fallback.
- **Simulated Payments:** `MOCK_UPI` and `MOCK_CARD` perform format validation only without real payment gateway integration.
- **Classical Pixel Thresholding Sensitivity:** Real CCTV feeds require camera-mounted overhead views and stable lighting; heavy shadows or skewed camera angles reduce raw adaptive-threshold accuracy compared to the synthetic feed.
- **SQLite Single-Machine Concurrency:** Lacks multi-node database locking and row-level reservations under simultaneous multi-worker bursts.

---

## 10. Conclusion

All five layers of the **Real-Time Vehicle Parking Management System** have been implemented cleanly, integrated across strict HTTP process boundaries, documented, and validated end-to-end. Combining classical OpenCV bay detection with authoritative reservation precedence, cryptographic QR gate control, exact `Decimal` billing, and historical analytics delivers an authentic, maintainable smart-parking architecture that is simple to demo locally and modular enough to evolve toward YOLO-based detection, ALPR, PostgreSQL, and IoT barrier hardware.
