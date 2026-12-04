# Presentation Outline: Real-Time Vehicle Parking Management System

**Target Length:** 14 Slides (~12–15 minutes presentation + live demo)

---

## Slide 1: Title Slide
- **Title:** Real-Time Vehicle Parking Management System Using Python and Computer Vision
- **Subtitle:** Integrated 5-Layer Architecture — CV Slot Detection, Smart Booking, Signed QR Access, Automated Fee Engine & Admin Analytics
- **Presenter Details:** Name(s), Roll Number(s), Guide, Department, Academic Year
- **Talking Points:**
  - Introduce the project motivation: urban parking congestion costs drivers time and fuel due to zero live bay visibility and manual barrier bottlenecks.
  - Highlight the engineering goal: build a complete, offline-first, multi-layer parking system running locally with deterministic financial math and full test coverage.

---

## Slide 2: Problem Statement & Objectives
- **Visual:** Split comparison card — *Manual / Disconnected Parking* vs *Our Unified 5-Layer System*.
- **Key Points:**
  - Traditional gates have no visibility into individual bays, causing cruising delays and slot overbooking.
  - Paper/manual fee ticketing causes arithmetic disputes, slow exits, and zero historical usage insights.
- **Objectives:**
  - Automate slot occupancy sensing via OpenCV background analysis.
  - Prevent double-booking and stale holds via strict interval checks and grace-period expiry.
  - Replace paper tickets with tamper-resistant JWT-signed QR codes and automated PDF receipts.
  - Deliver an admin analytics suite powered by real computed transactions.
- **Talking Points:**
  - Emphasize that every design choice was governed by an engineering spec prioritizing accuracy (`Decimal`, UTC storage, single status precedence function).

---

## Slide 3: System Architecture (Two-Process Design)
- **Visual:** Mermaid Architecture Diagram (Process A: FastAPI + VisionWorker + SQLite WAL <-> HTTP <-> Process B: Streamlit Multipage UI).
- **Key Points:**
  - Strict decoupling: Streamlit frontend communicates strictly over REST HTTP (`requests.Session`), never importing SQLAlchemy models or opening `parking.db`.
  - Background CV runs inside FastAPI's lifespan as a daemon thread (`VisionWorker`) sharing annotated JPEGs via a `threading.Lock`-guarded memory buffer.
- **Talking Points:**
  - Explain why running `VisionWorker` inside FastAPI instead of Celery/Redis eliminates external broker dependencies on Windows while keeping HTTP handlers non-blocking.
  - Explain `st.fragment(run_every=2)` polling `GET /vision/frame.jpg` instead of brittle WebRTC peers.

---

## Slide 4: Tech Stack & Project Constraints
- **Visual:** Layered stack diagram (Presentation -> API/Auth -> Vision/QR -> Persistence -> Testing).
- **Key Points:**
  - **Backend:** Python 3.10+, FastAPI, Uvicorn, SQLAlchemy 2.0 (SQLite WAL), PyJWT, Pydantic v2, `hashlib.pbkdf2_hmac`.
  - **Vision & QR:** OpenCV (`opencv-python`), NumPy, `qrcode[pil]`.
  - **Frontend & Reporting:** Streamlit, Plotly, Pandas, FPDF2, Requests.
  - **Verification:** Pytest + HTTPX (72 automated test cases).
- **Talking Points:**
  - Highlight zero external API keys, zero cloud billing, zero pretrained weight downloads, and zero heavyweight queue brokers.

---

## Slide 5: Database Schema & UTC Discipline
- **Visual:** Mermaid ER Diagram (`users`, `slots`, `bookings`, `payments`, `gate_logs`, `occupancy_history`).
- **Key Points:**
  - Six normalized relational tables with foreign keys enforced (`PRAGMA foreign_keys=ON`) and WAL journaling (`PRAGMA journal_mode=WAL`).
  - Custom SQLAlchemy `UTCDateTime` `TypeDecorator` rejects naive datetimes on write and re-attaches `timezone.utc` on SQLite readback; conversion to `Asia/Kolkata` occurs strictly at presentation time.
- **Talking Points:**
  - Explain how naive-datetime bugs during DST or midnight transitions break fee durations and booking overlaps, and how `UTCDateTime` eliminates them globally.

---

## Slide 6: Layer 1 — Computer Vision Pipeline & Slot Status Fusion
- **Visual:** `docs/screenshots/01_live_slots.png` alongside the 5-stage OpenCV pipeline (`Grayscale -> GaussianBlur -> AdaptiveThreshold -> MedianBlur -> Dilation -> CountNonZero`).
- **Key Points:**
  - `SyntheticLot` provides a reproducible 12-slot top-down lot (verified 100% accuracy across 1,200 frames) with pluggable support for `webcam` or `.mp4` files and `slot_mapper.py` ROI calibration.
  - **Single Authoritative Precedence (`get_slot_status`):**
    1. `MAINTENANCE` -> 2. `OCCUPIED` (CV or `ACTIVE` booking) -> 3. `RESERVED` (within `[start, start+15m)` or next 15 min) -> 4. `VACANT`.
- **Talking Points:**
  - Point out in the screenshot how the camera banner shows `Free 6 / Total 12` (pure CV) while the unified grid shows `5 / 12` because slot `A1` is `RESERVED` starting within 15 minutes — demonstrating real CV + reservation state fusion!

---

## Slide 7: Layer 2 — Authentication & Smart Booking Rules
- **Visual:** `docs/screenshots/02_book_slot_qr.png` + Reservation rule checklist.
- **Key Points:**
  - Password hashing with `hashlib.pbkdf2_hmac` (100k iterations, 16-byte random salt) + `JWT_SECRET` bearer authentication.
  - Interval overlap rule: `existing.start < new_end and existing.end > new_start` rejects double-bookings with `HTTP 409` while permitting exact back-to-back handoffs.
  - **15-Minute CV Rule:** Immediate bookings check live CV occupancy, whereas advance bookings (>15 min ahead) ignore current transient physical occupancy.
  - Per-user cap of 3 `RESERVED` bookings + automatic no-show expiry (`start_time + 15 min`).
- **Talking Points:**
  - Mention showing upcoming booked windows directly in the Book Slot UI so users avoid blind 409 conflicts.

---

## Slide 8: Layer 3 — Signed QR Codes & Entry Gate Control
- **Visual:** Side-by-side `docs/screenshots/03_gate_scanner_granted.png` and `docs/screenshots/04_gate_scanner_denied.png`.
- **Key Points:**
  - QR embeds an HS256 JWT signed with a **separate** `QR_SECRET` (`{bid, vehicle, iat, exp = end_time + 6h}`).
  - Dual OpenCV decoding (`QRCodeDetector` + `QRCodeDetectorAruco` fallback) handles dense JWT QR payloads reliably from camera snapshots or uploads.
  - Entry gate enforces signature, expiration, vehicle match, `RESERVED` status, and arrival window `[start - 10m, start + 15m]`.
  - Every attempt (`GRANTED` or `DENIED` with specific reason) is permanently audited in `gate_logs`.
- **Talking Points:**
  - Explain why reusing a scanned `ACTIVE` QR is immediately denied with `ALREADY_ENTERED` (preventing passback/tailgating), and why login JWTs are rejected at the gate.

---

## Slide 9: Layer 4 — Fee Engine, Checkout & PDF Receipts
- **Visual:** `docs/screenshots/05_exit_fee_payment.png` and `docs/screenshots/06_exit_receipt.png`.
- **Key Points:**
  - Rules externalized in `config/fee_rules.json` (`grace=15m`, `first_hr=Rs 20`, `addl_hr=Rs 15`, `daily_cap=Rs 200`, `overstay=Rs 10/hr`, `bike_multiplier=0.5`).
  - Pure `Decimal` math with `ROUND_CEILING` eliminates floating-point rounding drift.
  - Non-deductible grace rule (≤15 min free, >15 min bills full elapsed duration); overstay surcharge applies per started hour past `booked_end` without cap.
  - Zero-fee exits skip payment and go straight to `COMPLETED` + downloadable `fpdf2` PDF receipt.
- **Talking Points:**
  - Walk quickly through a concrete calculation shown in the screenshot (159 min with 1h overstay -> Base Rs 50 + Overstay Rs 10 = Rs 60 via Mock UPI -> PDF Receipt).

---

## Slide 10: Layer 5 — 30-Day Seeder & Admin Analytics Dashboard
- **Visual:** `docs/screenshots/07_admin_dashboard_kpis_charts.png` and `docs/screenshots/08_admin_maintenance_toggle.png`.
- **Key Points:**
  - Role-based access control (`ADMIN` seeded from `.env`, non-admins receive `HTTP 403`).
  - `seed.py` builds 30 days of weekday/rush-hour synthetic bookings whose revenues pass through the **real** `calculate_fee()` engine.
  - Interactive Plotly visualizations: KPI strip, Daily Revenue & Bookings, Hourly Arrival/Occupancy curves, Weekday demand, Vehicle mix, Zone revenue, Occupancy timeline.
  - Live **Slot Maintenance Control** (`MAINTENANCE` overrides all CV/booking states cleanly) and filterable CSV exports.
- **Talking Points:**
  - Highlight how toggling `B6` into `MAINTENANCE` immediately propagates to `Live Slots` and blocks new bookings cleanly.

---

## Slide 11: Testing Strategy & Quantitative Verification
- **Visual:** Test breakdown bar/table summarizing all **72 automated tests** across 8 files.
- **Key Points:**
  - **72/72 pytest cases passing** (`test_fee_engine` [16], `test_vision` [16], `test_booking` [10], `test_slot_status` [10], `test_admin` [10], `test_qr` [4], `test_exit_payment` [4], `test_api_flow` [2]).
  - Computer Vision detector benchmark: **100.0000% accuracy (1,200 / 1,200 slot classifications)** over 100 synthetic frames.
  - Windows fresh-clone + `Ctrl+C` tree shutdown verified with **zero orphaned child processes**.
- **Talking Points:**
  - Emphasize that every worked financial example in the spec is encoded verbatim as a parametrized `pytest` case so future config edits cannot silently regress math.

---

## Slide 12: Live Demo Flow (or Backup Walkthrough)
- **Visual:** Flowchart of the 2-minute live walkthrough (`Live Slots -> Register & Book -> Gate Scan GRANT -> Gate Re-scan DENY -> Exit Pay & PDF -> Admin Charts & Maintenance`).
- **Talking Points:**
  - Briefly narrate the exact steps being executed live on `http://localhost:8501` and `http://localhost:8000/docs`.

---

## Slide 13: Known Limitations & Engineering Trade-offs
- **Visual:** Structured 2×2 trade-off matrix.
- **Key Points:**
  - **Snapshot QR Scanning (`st.camera_input`):** Intentional constraint to avoid heavy WebRTC browser dependencies.
  - **Classical Thresholding Detector:** Fast CPU-only detection without ML weights, sensitive to outdoor shadows or skewed cameras.
  - **Single-Node SQLite:** Excellent zero-setup portability; lacks multi-writer row locks for distributed gates.
  - **Mock Payment Flow:** Simulates UPI/Card validation cleanly without live banking SDK credentials.
- **Talking Points:**
  - Frame these transparently as deliberate scope boundaries with clear modular upgrade interfaces.

---

## Slide 14: Future Scope & Conclusion
- **Visual:** Roadmap diagram (`LPR -> YOLO/ONNX -> Payment Gateway -> IoT Barriers -> Mobile App`).
- **Key Points:**
  - **ALPR / OCR** for automatic plate matching at barriers.
  - **YOLO / ONNX object detection** for weather-, shadow-, and angle-invariant bay sensing.
  - **Razorpay / Stripe webhooks**, **PostgreSQL** row locking, **Raspberry Pi / MQTT boom barriers**, and a **mobile companion app**.
  - **Conclusion:** Successfully built and verified a cohesive, maintainable, spec-compliant Smart Parking Management System ready for local demonstration and modular real-world extension.
- **Talking Points:**
  - Conclude cleanly and invite questions for the Viva / Q&A session.
