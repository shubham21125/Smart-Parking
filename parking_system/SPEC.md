# SPEC: Real-Time Vehicle Parking Management System

## 1. Overview
Local, single-machine system with five layers:
L1 Live slot display (computer vision) | L2 Booking | L3 QR entry gate | L4 Fee engine + exit/payment | L5 Admin analytics.
Everything runs locally with no paid APIs or cloud services.

## 2. Tech stack (final dependency list; adding anything else requires asking me)
Python 3.10+, fastapi, uvicorn, sqlalchemy, pydantic, python-dotenv, pyjwt,
opencv-python, numpy, qrcode[pil], pandas, plotly, streamlit, requests, fpdf2, pytest, httpx (for tests).
Password hashing: stdlib hashlib.pbkdf2_hmac (no extra package).
NOT allowed: streamlit-webrtc, celery, redis, docker, any ML model download.

## 3. Architecture (two processes only)
- Process A, backend: `uvicorn backend.main:app`. FastAPI plus a background vision thread started in the app lifespan. The thread reads the video source, runs detection every N seconds, updates the DB, and keeps the latest annotated JPEG in memory.
- Process B, frontend: `streamlit run frontend/app.py`. Talks to the backend ONLY through HTTP (requests). Never imports backend DB code.
- `python run_all.py` starts both. `python seed.py` seeds the DB.
- The live feed is shown by polling GET /vision/frame.jpg every 1 to 2 s using st.fragment(run_every=...). No WebRTC.
- Webcam QR scanning uses st.camera_input (snapshot) plus an image-upload fallback. State this limitation in the README.

## 4. Folder structure
parking_system/
  SPEC.md, README.md, requirements.txt, .env.example, run_all.py, seed.py
  config/fee_rules.json
  backend/ main.py, config.py, database.py, models.py, schemas.py, auth.py
  backend/services/ slot_status.py, booking.py, qr_service.py, fee_engine.py, payment.py, analytics.py, receipt.py
  vision/ synthetic_lot.py, slot_mapper.py, detector.py, worker.py, slots.json
  frontend/ app.py, api_client.py, pages/ (1_Live_Slots, 2_Book_Slot, 3_Gate_Scanner, 4_Exit_and_Payment, 5_Admin_Dashboard)
  data/ qr_codes/, (optional) sample_parking.mp4
  tests/ test_fee_engine.py, test_slot_status.py, test_booking.py, test_qr.py, test_vision.py, test_api_flow.py
  docs/ PROJECT_REPORT.md

## 5. Global conventions
- Times: store UTC (timezone-aware datetimes) in the DB. Display in the timezone from env DISPLAY_TZ (default Asia/Kolkata). Never use naive datetimes.
- Money: Decimal internally, whole rupees in output (round UP). Currency "Rs".
- Secrets in `.env` (never hard-coded): QR_SECRET, JWT_SECRET, ADMIN_USERNAME, ADMIN_PASSWORD, DISPLAY_TZ, VIDEO_SOURCE (synthetic | webcam | path/to/file.mp4).
- Code: type hints, docstrings, small modules, no TODO stubs, no dead code.
- Errors return JSON {"detail": "..."} with correct HTTP codes (400, 401, 403, 404, 409).

## 6. Database tables
users(id, name, email unique, password_hash, role[USER|ADMIN], created_at)
slots(id, label unique e.g. A1, zone, roi_json, is_maintenance bool, cv_occupied bool, cv_updated_at)
bookings(id, user_id, slot_id, vehicle_number, vehicle_type[CAR|BIKE], start_time, end_time, status[RESERVED|ACTIVE|COMPLETED|CANCELLED|EXPIRED], entry_time, exit_time, created_at)
payments(id, booking_id, amount, base_fee, overstay_fee, method[MOCK_CARD|MOCK_UPI], status, paid_at)
gate_logs(id, timestamp, direction[ENTRY|EXIT], booking_id nullable, result[GRANTED|DENIED], reason)
occupancy_history(id, timestamp, total_slots, occupied_slots)

## 7. Business rules (authoritative)

### 7.1 Slot status: ONE function, `get_slot_status(slot, now)`. Precedence, first match wins:
1. MAINTENANCE if slot.is_maintenance
2. OCCUPIED if slot.cv_occupied OR a booking with status ACTIVE exists
3. RESERVED if a RESERVED booking exists whose window [start_time, start_time + 15 min grace) contains `now`, or whose start_time is within the next 15 minutes
4. VACANT otherwise
All endpoints and UI pages must use this function. Do not duplicate this logic.

### 7.2 Booking
- start_time must be >= now - 1 min, duration 30 min to 24 h, end_time > start_time.
- Reject (409) any booking whose window overlaps another RESERVED or ACTIVE booking on the same slot.
- Reject (409) a slot in MAINTENANCE.
- The CV-occupied check applies ONLY if start_time is within 15 minutes of now. Future bookings ignore the current CV state.
- Auto-expire: RESERVED bookings not entered by start_time + 15 min become EXPIRED (checked by a periodic task and lazily on read).
- One user may have at most 3 RESERVED bookings.
- Users must be registered and logged in (JWT bearer). Cancel allowed only for status RESERVED.

### 7.3 QR entry/exit
- QR payload is a JWT signed with QR_SECRET: {bid, vehicle, iat, exp = booking end_time + 6 h}. It is different from the login JWT.
- Entry allowed only if: signature valid, token not expired, booking.status == RESERVED, and now is within [start_time - 10 min, start_time + 15 min].
- On success: status becomes ACTIVE, entry_time = now, log GRANTED. Every failure is logged DENIED with a human-readable reason. Reusing an already-used entry QR must be denied.
- Exit uses the same QR; requires status ACTIVE.

### 7.4 Fee engine (config/fee_rules.json, editable)
Defaults: grace_minutes 15; first_hour_fee 20; additional_hour_fee 15; daily_cap 200; overstay_surcharge_per_hour 10; bike_multiplier 0.5.
calculate_fee(entry, exit, booked_end, vehicle_type) -> FeeBreakdown(base_fee, overstay_fee, total, duration_minutes, lines[]).
Algorithm:
a) duration = exit - entry. If duration <= grace_minutes: base = 0. (Grace is NOT deducted once exceeded.)
b) Otherwise split into full 24 h blocks (each costs daily_cap) plus a remainder. Remainder fee = first_hour_fee for up to 60 min, plus additional_hour_fee for each started hour after that, capped at daily_cap.
c) overstay_minutes = max(0, exit - booked_end). overstay_fee = ceil(overstay_minutes / 60) * overstay_surcharge_per_hour. Not capped.
d) BIKE: multiply base_fee and overstay_fee by bike_multiplier, then round UP to whole rupees.
e) total = base + overstay.
Worked examples (must be unit tests), car, no overstay unless stated:
- 10 min -> Rs 0
- 15 min exactly -> Rs 0
- 16 min -> Rs 20
- 60 min -> Rs 20
- 61 min -> Rs 35
- 2 h 01 min -> Rs 50
- 12 h -> Rs 185
- 13 h -> Rs 200 (cap reached)
- 14 h -> Rs 200
- 25 h -> Rs 220 (one 24 h block = 200, plus 1 h = 20)
- Entry 10:00, booked end 12:00, exit 13:30 -> base 65 + overstay (2 started hours x 10 = 20) = Rs 85
- BIKE 61 min -> Rs 18 (17.5 rounded up)
- BIKE 16 min -> Rs 10

### 7.5 Payment (mock)
POST /gate/exit computes the fee and returns the breakdown. POST /payments/pay simulates MOCK_CARD or MOCK_UPI (always succeeds after validating a fake card format or UPI id), then sets COMPLETED, exit_time, stores the payment, logs EXIT GRANTED. A zero-fee exit needs no payment step. Receipt available as PDF (fpdf2).

## 8. Computer vision rules
- Source selected by VIDEO_SOURCE. Default `synthetic`.
- synthetic_lot.py: deterministic (seeded) top-down lot, 12 slots in 2 rows, painted lines, asphalt-textured background. "Cars" are filled rectangles with random texture/windshield details so edge-density detection works. It exposes ground truth per frame (dict slot_label -> bool) for testing. Cars toggle occasionally.
- slot_mapper.py: CLI tool using cv2 mouse callbacks to draw rectangles on a frame and save slots.json. For synthetic mode, slots.json is auto-generated.
- detector.py: per-slot ROI -> grayscale -> Gaussian blur -> adaptive threshold -> median blur -> dilate -> count non-zero pixels. Vacant if count < threshold (configurable per slot or global). Returns per-slot booleans plus an annotated frame (green = vacant, red = occupied, label, "Free X / Total Y" banner).
- worker.py: background thread; every N seconds (default 3) update slots.cv_occupied, append to occupancy_history every 60 s, store the latest JPEG. If the source fails, retry with backoff and mark the status as "camera offline" in GET /vision/status. Never crash the API.
- Endpoints: GET /vision/frame.jpg, GET /vision/status.

## 9. Working rules for the agent
1. Work in PLANNING mode. For each layer: update the plan, build, run tests, then STOP and report. Never start the next layer without my go-ahead.
2. No TODO stubs, no fake or mocked core logic (only payment is mocked, by design).
3. Run commands yourself and show real output. Do not claim "tests pass" without running pytest.
4. For anything with a UI, use the browser tool to open the page, interact with it, and attach screenshots as artifacts.
5. When something is ambiguous, choose a sensible default, state it in one line, and continue. Only ask me when it changes the architecture.
6. After each layer, give a "Done when" checklist with each item marked verified or not verified.
7. Do not modify the business rules in section 7 without telling me.

## 10. Frontend style
Streamlit dark theme (.streamlit/config.toml), accents cyan #22d3ee and green #22c55e, red #ef4444 for occupied. Each page has a clear title, loading states, and friendly error messages.

## 11. Layer acceptance criteria
L1 Done when: (a) synthetic video runs; (b) detector matches synthetic ground truth on >= 95% of slot-frames over 100 frames; (c) GET /vision/frame.jpg returns a valid annotated JPEG; (d) killing the source does not crash the API; (e) the Live Slots page auto-refreshes and shows the correct free/total count; (f) tests/test_vision.py passes.
L2 Done when: register, login, and booking work end to end via the UI; overlapping booking returns 409; future booking on a currently CV-occupied slot succeeds; immediate booking on an occupied slot returns 409; auto-expiry test passes; get_slot_status tests cover all 4 precedence cases.
L3 Done when: valid QR grants entry and sets ACTIVE; reusing the QR, a tampered token, an expired token, a too-early scan, and a wrong-status booking are each denied with a distinct reason; all attempts appear in gate_logs; the scanner page works via both camera snapshot and upload.
L4 Done when: every worked example in 7.4 passes as a unit test; the full flow (exit scan, fee breakdown, mock pay, COMPLETED, PDF receipt) works in the UI; a zero-fee exit skips payment.
L5 Done when: admin login works and non-admins get 403; all KPIs and charts render from 30 days of seeded data; CSV export works; marking a slot as maintenance immediately changes its status on the Live Slots page and blocks new bookings.
