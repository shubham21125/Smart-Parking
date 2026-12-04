# Viva Voce Questions & Answers (25 Codebase-Specific Questions)

### 1. Why does the system run as two separate processes (`uvicorn` backend + `streamlit` frontend) instead of Streamlit querying SQLite directly?
Separation enforces a clean client-server contract (`SPEC.md` §3). **Process A** (`uvicorn backend.main:app` on port `8000`) owns the database engine (`parking.db`), business rules, authentication tokens, and the background `VisionWorker` thread. **Process B** (`streamlit run frontend/app.py` on port `8501`) only calls REST endpoints via `frontend/api_client.py` (`requests.Session`). That prevents SQLite multi-process write lock contention from Streamlit reruns, ensures every validation rule (`get_slot_status`, double-booking checks, JWT checks, fee calculation) lives in one authoritative backend place, and allows another client (such as a mobile app or curl script) to reuse the same API unchanged.

---

### 2. Why is the computer vision worker run as a daemon thread inside FastAPI's lifespan instead of Celery, Redis, or multiprocessing?
Because this is a single-machine local system (`SPEC.md` §2–§3) where adding Redis/Celery creates deployment complexity on Windows. Inside `backend/main.py`, FastAPI's `@asynccontextmanager` `lifespan` initializes the database, slots, and admin account, then starts `VisionWorker` (`vision/worker.py`), a `threading.Thread(..., daemon=True)` polling the video source every `VISION_INTERVAL` seconds (`3` s default). When FastAPI shuts down, `lifespan` calls `worker.stop()`, which sets `_stop_event` and joins cleanly within `2` seconds. Annotated JPEG frames stay in memory guarded by a `threading.Lock` (`_lock`), avoiding disk I/O thrashing and inter-process serialization overhead.

---

### 3. How does the Live Slots page stream video without `streamlit-webrtc`?
Streamlit's `frontend/pages/1_Live_Slots.py` defines `_live_view()` decorated with `@st.fragment(run_every=2)`. Every 2 seconds, only that fragment reruns cleanly—calling `GET /vision/frame.jpg` (the latest JPEG cached in `VisionWorker`'s memory buffer), `GET /vision/status`, and `GET /slots`. While `st.fragment` is less fluid than WebRTC video frames (updating at ~0.5–1 FPS), it requires zero browser ICE/STUN negotiation, zero WebRTC native dependencies, and works reliably on localhost.

---

### 4. How is thread safety ensured between `VisionWorker` and FastAPI HTTP request handlers?
In `vision/worker.py`, the shared module-level `_state` dictionary (`jpeg`, `status`, `source`, `last_frame_at`, `free_count`, `total_count`) is protected by `_lock = threading.Lock()`. Both writes (`_store_jpeg`, `_set_offline`) and reads (`get_latest_jpeg`, `get_vision_status`) acquire `_lock`, so FastAPI never serves a half-written JPEG buffer. For database updates (`cv_occupied`, `cv_updated_at`, and 60-second `occupancy_history` snapshots), the worker opens and closes its own short-lived `SessionLocal()` per frame rather than sharing a session object across threads.

---

### 5. Why store all datetimes in UTC in the database and convert to `DISPLAY_TZ` only for display?
Storing mixed local timestamps or naive datetimes creates subtle bugs across daylight saving boundaries, timezone changes, Python arithmetic, and SQL string comparisons. In `backend/models.py`, the custom `UTCDateTime(TypeDecorator)` class validates on write (`process_bind_param`) that every datetime has `tzinfo` and `utcoffset()`—raising `ValueError` if a naive datetime is passed—and normalizes it to UTC before persistence. Because SQLite drops timezone offsets on storage, `process_result_value` re-attaches `timezone.utc` when loading rows back. UI pages (`frontend/qr_utils.py`, `backend/services/receipt.py`, and `analytics.py`) convert UTC timestamps to `ZoneInfo(settings.display_tz)` (`Asia/Kolkata` by default) strictly at display/aggregation boundaries.

---

### 6. Why are there two separate JWT secrets (`JWT_SECRET` and `QR_SECRET`)?
Separation of cryptographic domain prevents **confused-deputy token substitution attacks** (`SPEC.md` §7.3):
- **`JWT_SECRET`** signs user login bearer tokens in `backend/auth.py` (`type: "access"`, `sub`, `email`, `role`, `24 h` expiry).
- **`QR_SECRET`** signs parking gate QR tokens in `backend/services/qr_service.py` (`{bid, vehicle, iat, exp = end_time + 6h}`).
Because the gate validator checks signatures against `QR_SECRET`, an ordinary login bearer JWT pasted or encoded into a QR image fails signature verification cleanly (`Invalid QR token signature`) and is logged as `DENIED` (verified in `tests/test_qr.py::test_missing_booking_vehicle_mismatch_and_login_jwt_denied`).

---

### 7. Why embed a signed JWT inside the QR code instead of just putting the booking ID (`{"bid": 577}`)?
A plain booking ID inside a QR code is trivial to forge or brute-force (`1`, `2`, `3`...) at an unmanned gate scanner, allowing someone to spoof another driver's reservation or replay arbitrary IDs. Wrapping `{bid, vehicle, iat, exp}` inside an HS256-signed JWT prevents forgery without knowing `QR_SECRET`, binds the ticket cryptographically to the specific `vehicle` plate, and enforces token expiration (`booked end_time + 6 h`) locally without extra token lookup tables—while the backend still verifies live DB status (`RESERVED` on entry, `ACTIVE` on exit) to prevent replay!

---

### 8. Walk through the exact 4-tier precedence in `get_slot_status(slot, now, bookings)` and why order matters.
Implemented once in `backend/services/slot_status.py` (`SPEC.md` §7.1), first match wins:
1. **`MAINTENANCE`** if `slot.is_maintenance` is `True`. Operational lock always overrides cameras or upcoming bookings.
2. **`OCCUPIED`** if `slot.cv_occupied` is `True` OR an `ACTIVE` booking exists on that slot. Even if the camera temporarily misses a parked vehicle (or sensor glitches vacant), an entered driver (`ACTIVE` booking) keeps the bay occupied; conversely, a walk-in/stray car seen by CV marks the bay occupied even without a booking.
3. **`RESERVED`** if any `RESERVED` booking satisfies `[start_time, start_time + 15 min)` containing `now`, OR `start_time` lies within `(now, now + 15 min]`.
4. **`VACANT`** otherwise.
Centralizing this in one function guarantees `GET /slots`, booking validation, Live Slots UI, and Admin views never disagree.

---

### 9. Why does a booking starting 2 hours from now show as `VACANT` right now, and how do users still avoid conflicts?
In `get_slot_status()`, `RESERVED` has a 15-minute look-ahead (`start_time <= now + 15 min`) and 15-minute entry grace window so a bay isn't artificially locked out all morning before a future reservation starts. To stop drivers on `2_Book_Slot.py` from seeing green `VACANT` and then unexpectedly hitting `409 Conflict` when picking a future hour, the page fetches each slot's `upcoming_bookings` windows (`SlotOut` in `backend/services/analytics.py`) and displays every `Booked windows:` range explicitly next to the slot card.

---

### 10. Explain how double-booking is prevented in `backend/services/booking.py`.
First, `create_booking` validates `start_time >= now - 1 min`, `30 min <= duration <= 24 h`, and lazily runs `expire_stale_bookings()` so lapsed `RESERVED` holds don't falsely block a slot. Next, it filters existing `RESERVED` or `ACTIVE` bookings on that `slot_id` and rejects with `HTTP 409 Conflict` if any booking satisfies the strict half-open interval overlap condition:
```python
existing.start_time < payload.end_time and existing.end_time > payload.start_time
```
Because strict `<` and `>` are used instead of `<=`/`>=`, exact back-to-back touching bookings (e.g., `10:00–12:00` followed by `12:00–14:00`) are allowed while any positive overlap returns `409`.

---

### 11. Why does the `cv_occupied` check apply ONLY if `start_time <= now + 15 min`?
Suppose Bay `A2` currently has a car physically parked in it (`cv_occupied == True`), and a driver wants to reserve `A2` for tomorrow morning or 3 hours from now. Rejecting future reservations based on instantaneous camera occupancy would make advance booking almost impossible during busy hours. Therefore `create_booking()` applies the live `OCCUPIED` block ONLY when `start_time` is within 15 minutes of `now` (`payload.start_time <= ref + timedelta(minutes=15)`), letting advance reservations proceed unless blocked by maintenance or an overlapping reservation.

---

### 12. How does booking auto-expiry work without needing a separate Celery Beat scheduler?
`expire_stale_bookings(db, now)` marks any `Booking` with `status == RESERVED` and `start_time + 15 min < now` as `EXPIRED`. It runs via two complementary paths:
1. **Lazily on read/write:** Called at the start of `GET /slots`, `list_user_bookings`, `create_booking`, `cancel_booking`, and `compute_admin_analytics`, guaranteeing stale data never leaks into UI responses or blocks new bookings.
2. **Periodically in background:** Invoked from `VisionWorker`'s loop inside FastAPI (`main.py` callback), keeping historical statuses fresh even when nobody opens the frontend.
In addition, scanning a stale QR at `POST /gate/entry` past `start_time + 15 min` immediately flips that booking to `EXPIRED` and logs `DENIED`.

---

### 13. Explain the difference between the UI `RESERVED` display window and the Gate Scanner entry window.
- **`get_slot_status` display rule (§7.1):** Shows a slot as `RESERVED` from `15 min` before `start_time` up to `start_time + 15 min` so drivers looking at the lot grid see bays about to be occupied.
- **Gate Scanner entry rule (§7.3):** Enforced in `process_gate_entry()` (`backend/services/qr_service.py`) allowing physical entry strictly within `[start_time - 10 min, start_time + 15 min]`. Keeping these rules in separate modules (`slot_status.py` vs `qr_service.py`) keeps UI display concerns cleanly decoupled from physical barrier authorization.

---

### 14. How does OpenCV classify whether each parking slot is occupied in `vision/detector.py`?
For every captured BGR frame, `detect_slots(frame, slot_configs, threshold=500)` performs classical morphological edge/texture thresholding:
1. Convert the frame to grayscale (`cv2.cvtColor(..., cv2.COLOR_BGR2GRAY)`).
2. Smooth camera noise with `cv2.GaussianBlur(gray, (3, 3), 1)`.
3. Apply local contrast-adaptive inverse binary thresholding (`cv2.adaptiveThreshold(..., THRESH_BINARY_INV, blockSize=25, C=10)`). Empty asphalt has uniform intensity so most pixels become `0`; parked cars introduce strong texture, body edges, headlights, and windshields (`255`).
4. Clean speckles using `cv2.medianBlur(..., 5)` and thicken foreground features with a `3x3` rectangular `cv2.dilate(..., iterations=1)`.
5. Crop each slot's `[x, y, w, h]` ROI from `vision/slots.json`, run `cv2.countNonZero(roi)`, and mark `occupied = count >= slot_threshold` (using per-slot override or global `DETECTION_THRESHOLD=500`).
Across 100 frames (1,200 slot inspections) on `SyntheticLot`, this pipeline achieves **100.0000% accuracy (1200/1200)**.

---

### 15. What are the computer vision detector's limits on a real CCTV camera feed?
1. **Shadows & Sudden Lighting Changes:** Strong tree/building shadows crossing an empty bay create edges that `adaptiveThreshold` can count as foreground pixels, causing false `OCCUPIED` readings.
2. **Perspective & Oblique Viewing Angles:** Fixed rectangular `[x, y, w, h]` ROIs only align cleanly with overhead/near-overhead cameras; tall SUVs/vans in adjacent foreground rows can visually overlap behind them unless homography warping (`cv2.getPerspectiveTransform`) or angled polygons are used.
3. **Static Calibration:** Moving or shaking the camera invalidates pixel coordinates in `vision/slots.json`, requiring re-calibration via `vision/slot_mapper.py`.
4. **No Object Class Semantics:** Pixel counting detects *change/texture vs asphalt*, so it cannot distinguish a parked car from a motorcycle, pedestrian cart, or cardboard box—hence vehicle type (`CAR`/`BIKE`) comes from booking metadata.

---

### 16. Why does `frontend/qr_utils.py` use `cv2.QRCodeDetector` with a `cv2.QRCodeDetectorAruco` fallback?
Dense QR images containing full signed JWT strings have higher module density (Version 5–6 QR). In testing across 100 generated QR PNGs and synthetic camera frames, standard `cv2.QRCodeDetector().detectAndDecode()` succeeded ~95% of the time, occasionally failing on quiet-zone or high-density variations, whereas combining `cv2.QRCodeDetector` with OpenCV's newer `cv2.QRCodeDetectorAruco` fallback (both shipped in `opencv-python` with zero extra packages!) achieved 100% deterministic decoding across test frames and snapshot uploads.

---

### 17. Explain the `calculate_fee()` algorithm in `backend/services/fee_engine.py`, and why `Decimal` is used instead of `float`.
`fee_engine.py` uses Python's `decimal.Decimal` with `ROUND_CEILING` (`_ceil_int`) so hour fractions and `0.5` bike multipliers never suffer IEEE-754 float drift (e.g., avoiding `17.5` rounding bugs). Given `(entry, exit, booked_end, vehicle_type)` and JSON rules from `config/fee_rules.json`:
1. If elapsed duration ≤ `grace_minutes` (`15`), **`base_fee = 0`**, **`overstay_fee = 0`**, **`total = 0`**. (Grace is **not deducted** once `15 min` is exceeded.)
2. Split elapsed duration into full `24 h` blocks (each billed at `daily_cap` = `Rs 200`) plus remaining seconds:
   - Remainder `<= 60 min` -> `first_hour_fee` (`Rs 20`).
   - Remainder `> 60 min` -> `first_hour_fee + ceil((rem - 60m) / 60m) * additional_hour_fee` (`Rs 15`/hr), capped per remainder day at `daily_cap` (`Rs 200`).
3. If `exit > booked_end`, compute `overstay_minutes = ceil((exit - booked_end) / 60)` and bill `ceil(overstay_hours) * overstay_surcharge_per_hour` (`Rs 10`/hr, **uncapped**).
4. For `BIKE`, multiply raw base fee and raw overstay fee independently by `bike_multiplier` (`0.5`) and round **UP** to whole rupees (`61 min` -> `35 * 0.5 = 17.5` -> **`Rs 18`**).
5. `total = base_fee + overstay_fee`.

---

### 18. Why is a vehicle parked past `daily_cap` still charged overstay fees?
The `daily_cap` (`Rs 200` per 24 h block) bounds standard base parking charges so legitimate day-parkers aren't overcharged. However, **overstay beyond `booked_end`** (`STEP c` in `SPEC.md` §7.4) violates the reserved time window and risks delaying the next reservation on that bay; leaving `overstay_fee` uncapped preserves an economic disincentive against overstaying past the booked slot.

---

### 19. How are passwords stored safely without adding `bcrypt` or `passlib`?
Per `SPEC.md` §2, `backend/auth.py` uses Python's standard library `hashlib.pbkdf2_hmac`:
- On `hash_password(password)`: generates a fresh 16-byte cryptographic salt via `os.urandom(16)`, derives a 256-bit key with **100,000 iterations of PBKDF2-HMAC-SHA256**, and stores `"<salt_hex>:<hash_hex>"`.
- On `verify_password(password, stored_hash)`: splits the salt, recomputes the PBKDF2 digest, and compares digests using constant-time `hmac.compare_digest` to prevent timing side-channel leaks.

---

### 20. How is Admin Role-Based Access Control (RBAC) enforced across the backend and UI?
Users hold an explicit `UserRole` enum (`USER` or `ADMIN`). During startup lifespan and `seed.py`, `ensure_admin_seeded(db)` creates the initial admin user using `ADMIN_USERNAME` and `ADMIN_PASSWORD` from `.env` (`get_admin_email()` maps plain `admin` -> `admin@parking.local`). Registration (`POST /auth/register`) always creates `UserRole.USER` accounts—ignoring any client-supplied role. Every `/admin/*` endpoint in `backend/routers/admin.py` includes `dependencies=[Depends(require_admin)]`, which checks bearer authentication (`HTTP 401` if missing/invalid) and then raises **`HTTP 403 Forbidden`** if `current_user.role != UserRole.ADMIN`.

---

### 21. Why does `backend/database.py` enable SQLite `WAL` mode and `PRAGMA foreign_keys=ON`?
SQLite disables foreign key enforcement by default and uses rollback journaling that blocks readers whenever a writer holds a lock. Via SQLAlchemy's `@event.listens_for(Engine, "connect")` listener in `backend/database.py`:
- `PRAGMA journal_mode=WAL` enables Write-Ahead Logging so FastAPI HTTP readers (`GET /slots`, analytics queries) do not block when `VisionWorker` or booking requests write updates.
- `PRAGMA synchronous=NORMAL` balances crash safety and fast local commits under WAL.
- `PRAGMA foreign_keys=ON` ensures database-level referential integrity across `bookings`, `payments`, and `gate_logs`.

---

### 22. How does zero-fee exit work (`<= 15 min`), and how are PDF receipts generated?
In `backend/services/payment.py::process_exit_scan()`, if `calculate_fee()` returns `total == 0`:
- No `Payment` row is created (`payment_required = False`).
- `Booking.status` immediately transitions from `ACTIVE` to **`COMPLETED`**, `exit_time` is recorded, `gate_logs` records an `EXIT / GRANTED` event (`"Zero-fee grace exit"`), and `receipt_url` (`/bookings/{id}/receipt.pdf`) becomes downloadable immediately.
For `total > 0`, booking stays `ACTIVE` until `POST /payments/pay` (`process_mock_payment`) validates mock UPI/Card inputs, writes the `payments` row (`PAID`), flips booking to `COMPLETED`, and logs `EXIT / GRANTED`. `backend/services/receipt.py::generate_receipt_pdf()` uses `fpdf2` (`FPDF`) to render formatted ASCII/UTF-safe PDF bytes in memory (`Booking ID`, `Slot`, `Vehicle`, timestamps converted to `DISPLAY_TZ`, itemized fee lines, payment method, and `PAID`/`FREE GRACE EXIT` status).

---

### 23. How does `seed.py` ensure analytics revenue matches actual fee rules rather than fake random numbers?
Instead of inserting synthetic random numbers into `payments`, `seed.py` builds 30 days of realistic `Booking` trajectories across weekday rush peaks (morning ~09:00–11:00 and evening ~17:00–20:00, higher weekday demand, mixed `CAR` ~72% / `BIKE` ~28%, ~10% no-show `EXPIRED` rate, occasional minor overstays) and computes **every single payment amount** by calling `calculate_fee(entry_time, exit_time, booked_end, vehicle_type, fee_rules)` directly. Re-running `python seed.py --reset` produces deterministic, mathematically reconcilable 30-day totals (`Rs 20,896` across 576 bookings / 494 payments / 721 `occupancy_history` rows in the verified baseline).

---

### 24. How does `run_all.py` prevent lingering orphaned Python/Uvicorn processes on Windows when pressing `Ctrl+C`?
Previously, passing `--reload` to Uvicorn spawned an extra `WatchFiles` child worker on Windows where `proc.terminate()` only stopped the parent PID, leaving child processes alive. In the polished `run_all.py`:
- Uvicorn runs cleanly without `--reload` (eliminating extra grandchild processes and avoiding reloads when `parking.db` or `slots.json` updates).
- Streamlit runs with `--server.headless true --browser.gatherUsageStats false` and `stdin=subprocess.DEVNULL` so first-run onboarding prompts never hang waiting for stdin.
- The `finally:` teardown calls `_stop_process()` on both processes: first `proc.terminate()` + `wait(timeout=5)`, and if either lingers on Windows, falls back to `taskkill /F /T /PID <pid>` to terminate the entire process tree—verified via `Ctrl+C` (`CTRL_C_EVENT`) testing with zero remaining Python processes or listening ports.

---

### 25. What would change to take this local college project to production scale?
1. **Concurrency & Database:** Migrate SQLite to PostgreSQL (`DATABASE_URL`), wrapping booking overlap checks in `SELECT ... FOR UPDATE` or a `tstzrange` PostgreSQL `EXCLUDE USING GIST` constraint to eliminate TOCTOU race windows under simultaneous multi-worker writes.
2. **Computer Vision:** Replace `adaptiveThreshold` with a quantized local ONNX/YOLOv8 detector plus perspective-corrected slot polygons (`cv2.pointPolygonTest`) and RTSP multi-camera ingestion, plus optional ALPR (`Plate` OCR) at barriers.
3. **Payment & Security:** Replace `MOCK_UPI`/`MOCK_CARD` with Razorpay/Stripe checkout + HMAC webhook signatures, store QR nonce/revocation state or single-use `jti`, rate-limit auth/gate endpoints, and enforce HTTPS reverse proxy (`Nginx`/`Caddy`) + non-default `env` secrets.
4. **Gate Hardware:** Connect `process_gate_entry` / `process_exit_scan` approvals to an MQTT topic or Raspberry Pi GPIO relay driving physical boom barriers and LED slot indicators.
