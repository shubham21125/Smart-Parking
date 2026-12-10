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

---

## ParkShare V3 & Production Engineering Questions (Questions 26–50)

### 26. How does geolocation radius search work, and why use a SQL bounding box before computing Haversine distance?
`POST /listings/search` (`backend/services/listings.py`) computes `bounding_box(lat, lng, radius_km)` using trigonometric latitude/longitude bounds (`delta_lat = radius_km / 111.32`, adjusted longitude `delta_lng = delta_lat / cos(lat)`), letting SQLite narrow rows using simple numeric comparisons before Python evaluates exact great-circle distance `haversine_distance_m` (`R = 6,371,000 m`) and walks sorted spots. Unit/integration checks in `tests/test_v3_search_and_geo.py` verify Haversine accuracy within `<1 m` tolerance on city pairs like Bengaluru–Mysuru (~128 km) and Mumbai–Pune (~120 km).

---

### 27. How does the frontend communicate geolocation precision and handle low GPS accuracy or denied permission?
`web/src/utils/location.js` validates finite bounds (`[-90,90]` / `[-180,180]`) and classifies horizontal `accuracyM`: `Accuracy within X m` for good fixes and a clear warning banner when `accuracy > 250 m` with `"Improve accuracy"` / `"Adjust pin"` / locality preset fallbacks. Denying browser geolocation keeps the app fully functional via locality dropdown or manual pin placement without breaking search.

---

### 28. Why are the driver's `lat` and `lng` coordinates NEVER placed in URL query strings or stored in `parking.db`?
Putting raw home/current GPS coordinates in URL hash query params (`#/find?lat=...&lng=...`) leaks precise physical location into browser history, server access logs, `Referer` headers, and shared screenshots. Keeping the user's coordinates strictly in ephemeral memory (`web/src/store.js` with tab-scoped fallback helpers) and transmitting them only in `POST /listings/search` JSON request bodies ensures user location stays private (`tests/test_v3_search_and_geo.py` verifies `lat`/`lng` are neither logged nor persisted).

---

### 29. How does the availability engine (`backend/services/availability.py`) evaluate weekly rules cleanly across DST transitions?
Every listing stores its IANA timezone (`listing.tz`, e.g., `Asia/Kolkata` or `America/New_York`) and recurring weekly rules (`day_of_week`, `start_local_time`, `end_local_time`, supporting overnight midnight wraps like `20:00 -> 08:00` and `"24:00"`). `availability_intervals()` expands calendar dates strictly in `ZoneInfo(listing.tz)`, converts each boundary instant cleanly to UTC (`astimezone(timezone.utc)`), appends dated `AvailabilityWindow` intervals, and subtracts owner `AvailabilityBlock` intervals in UTC—preserving exact duration across 23-hour spring-forward and 25-hour fall-back days (`tests/test_v3_availability.py` & `vitest` `TZ=America/New_York`).

---

### 30. Walk through the negotiation state machine and turn rules in `backend/services/negotiation.py`.
Every negotiation starts `OPEN` on an `APPROVED`, negotiable `PRIVATE` listing with `turn = OWNER` (`renter_offers_used = 1`). Participants invoke `POST /negotiations/{id}/action`:
- While `OPEN`, `RENTER` may `WITHDRAW` at any time.
- The active turn holder (`OWNER` or `RENTER`) may `ACCEPT`, `REJECT`, or `COUNTER` (subject to `NEGOTIATION_MAX_RENTER_OFFERS` / `NEGOTIATION_MAX_OWNER_COUNTERS`; `SIMPLE` sets `1` / `0` and rejects counters with `409`).
- Terminal states (`ACCEPTED`, `REJECTED`, `WITHDRAWN`, `EXPIRED`, `UNAVAILABLE`) are permanent—stale `OPEN` threads past `expires_at` transition to `EXPIRED` with a `SYSTEM` event lazily on read or periodically in the FastAPI background loop.

---

### 31. What makes an offer "binding" in ParkShare, and what happens if the last bay disappears right when it is accepted?
Because an accepted offer guarantees the spot immediately, clicking **Accept** does not open a second "confirm booking" step—inside the same `BEGIN IMMEDIATE` transaction (`_accept_in_current_tx`), it calls `book_in_current_tx(..., negotiated=True)` to lock a concrete slot (`RESERVED`) with `rate_snapshot = agreed_price`, `negotiation_id`, and scaled `daily_cap_snapshot`, then generates the signed QR PNG after commit. If another driver booked the last bay or the owner added a block right before `ACCEPT`, re-validation fails inside the transaction, persists `UNAVAILABLE` + a `SYSTEM` timeline event, returns `HTTP 409`, and surfaces `fallback_defaults` so the driver can book an affordable nearby alternative in two clicks.

---

### 32. How is the owner's `auto_accept_price_per_hour` threshold protected against leakage?
1. Public schemas (`ListingPublicOut`, search results, quote responses, negotiation responses) omit the column completely.
2. When auto-accept fires on an initial offer (`POST /negotiations`) or higher renter `COUNTER`, the system records an automatic `ACCEPT` with an opaque `"Auto-accepted by listing terms"` (`SYSTEM`) note and never puts the owner's secret figure in JSON fields, HTTP 4xx error messages, timeline events, or server logs—verified programmatically across every HTTP response and DOM node in both `tests/test_v3_negotiation.py` and Playwright Proof 5 (`e2e/p3_negotiation.spec.mjs`).

---

### 33. Why does SQLite need `BEGIN IMMEDIATE` here, and how did mutation testing prove the lock is real?
Under Python `sqlite3`'s default `DEFERRED` transaction mode, two concurrent threads reading free slots first both see a slot free before either upgrades to a write lock—causing classic TOCTOU double-bookings, exceeding the 3-OPEN thread cap, or non-monotonic interleaved counters. `database_mod.begin_immediate(db)` forces SQLite's writer lock *before* reading state. Monkeypatching `begin_immediate` to a deferred lock in `tests/test_v3_negotiation.py::test_concurrency_and_mutation_checks` reliably triggers invariant violations (`CAUGHT FAILURE` across duplicate accepts, last-slot negotiation race, counter vs accept, expiry vs accept, and 6-thread offer spam), proving the locks actually enforce serialization.

---

### 34. How are duplicate exit payment requests made idempotent?
`payments.booking_id` carries a SQLite `UNIQUE` constraint (enforced during migration in `migrate_v3.py`), and `process_mock_payment()` executes under `BEGIN IMMEDIATE`. If a client retries `POST /payments/pay` for an already `COMPLETED` booking due to a network timeout and attaches a valid matching `qr_token` (`bid` and `vehicle` match), the service returns `HTTP 200` with the existing settled `PaymentOut` without inserting duplicate rows or extra gate logs; retries without proof of ownership return `409` (`tests/test_v3_race_hardening.py`).

---

### 35. How is Insecure Direct Object Reference (IDOR) prevented across listings, bookings, and negotiations?
- Private negotiation reads (`GET /negotiations/{id}`), seen markers (`POST /seen`), and actions (`POST /action`) check participant identity (`renter_id` / `owner_id`) and return **`HTTP 404`** (not `403`, preventing thread-ID enumeration!) to third parties, while granting `ADMIN` read-only `GET` access.
- Participant names render strictly via `mask_display_name()` (`"First L."`) with zero email/phone PII exposed to counterparties, and `address_private` stays withheld until confirmation.
- Host mutations (`PUT`/`PATCH`/`DELETE /listings/{id}`, blocks, quick-sell) verify `listing.owner_id == current_user.id` (`403` / `404`).

---

### 36. Explain the platform commission math (`compute_commission`) and daily cap scaling on negotiated bookings.
Per SPEC V3 §2d, `PRIVATE` payments split total whole-rupee fare via `platform_fee = ceil(total_rs * commission_pct_snapshot / 100)` (`Decimal` + `ROUND_CEILING`) and `owner_earning = total_rs - platform_fee` (`MANAGED_LOT` keeps `0` fee). On negotiated bookings, `daily_cap_snapshot` scales proportionally as `ceil(list_daily_cap_snapshot * agreed_rate / list_effective_rate)` (verified in `tests/test_v3_negotiation.py::test_negotiation_money_end_to_end_with_scaled_daily_cap`).

---

### 37. How is a spot's effective hourly rate computed for Cars vs Bikes?
`effective_listing_hourly_rate()` returns `price_per_hour` for `CAR`, `bike_price_per_hour` when explicitly set on the listing for `BIKE`, or `ceil(price_per_hour * bike_multiplier)` (`0.5`) when omitted. That single helper feeds `/listings/search`, `/listings/{id}/quote`, booking rate snapshots, and negotiation min/max bounds so quotes and charges never drift.

---

### 38. Compare serving the custom `web/` SPA from FastAPI vs the archived `legacy_streamlit/` frontend.
The custom `web/` Vite SPA eliminates full-page Python script reruns, cuts static bundle delivery to cached assets (`~46 kB` entry JS + `~16 kB` CSS gzip with Latin-only fonts), enables interactive Leaflet pin placement, real-time camera `jsQR` scanning, GSAP feedback with `prefers-reduced-motion` support, accessible ARIA tabs/modals (`0` Axe serious issues), and dual-context workflows—while keeping `legacy_streamlit/` operational via `python run_all.py --legacy` against the exact same REST API.

---

### 39. Why store JWT tokens in `sessionStorage` instead of `HttpOnly` cookies, and what security assumption does that introduce?
Storing tokens in `sessionStorage` isolates tabs so a single Chrome session can run a driver tab (`rohan`) and an owner tab (`owner1`) concurrently without cookie overwrite, and clears automatically when the tab closes. The trade-off is exposure to JavaScript if XSS were ever present (impossible under our strict `html` escaping pipeline, zero `innerHTML` on user text, and server-side note sanitization), documented openly in `docs/KNOWN_ISSUES.md`.

---

### 40. How is Cross-Site Scripting (XSS) prevented when rendering host spot titles, descriptions, and negotiation notes?
1. On write, backend validators strip control characters and enforce plain text length bounds (`<= 200` chars for negotiation notes).
2. On render in `web/`, every dynamic interpolation passes through the `html` tagged template (`web/src/utils/escape.js`) inside `setSafeHtml()` (`dom.js`), HTML-encoding `<`, `>`, `&`, `"`, `'`, and `/` into harmless text nodes—verified by Playwright Proofs 8 & P4 injecting `<script>` / `<img onerror=...>` payloads in both listing titles and negotiation notes.

---

### 41. How does `build_csv_export` stop CSV formula injection in Excel / Google Sheets?
Spreadsheet software evaluates cells beginning with `=`, `+`, `-`, or `@` as executable formulas (`=CMD|...`). `backend/services/analytics.py::sanitize_csv_cell()` prefixes any **string** cell starting with `("=", "+", "-", "@")` with a leading single quote (`'`) across every row in `bookings`, `payments`, `gate_logs`, and `occupancy` CSV exports while keeping numeric columns (`booking_id`, `amount_rs`, `occupancy_pct`) and CSV header row names untouched (`tests/test_p4_admin_and_security.py`).

---

### 42. Why can browser webcam QR scanning fail over plain HTTP `--lan` IPs?
Browsers restrict `navigator.mediaDevices.getUserMedia()` to **Secure Contexts** (`https://...` or `http://localhost` / `http://127.0.0.1`). Accessing `run_all.py --lan` over `http://192.168.x.x:8000` blocks live camera access unless served behind HTTPS/reverse proxy, so `web/src/ui/qrScanner.js` detects missing media permissions cleanly and guides operators to the **Upload QR Image** tab seamlessly.

---

### 43. Explain the difference between browser QR scanning (`BarcodeDetector` + `jsQR`) and server/legacy OpenCV scanning.
On the web SPA (`web/src/ui/qrScanner.js`), `BarcodeDetector` (Chromium hardware-accelerated native API when supported) is tried first with automatic pure-JS fallback to bundled **`jsQR`** decoding RGBA frames from an HTML5 `<canvas>`—requiring zero backend image upload to read a ticket before sending `{ qr_token }` JSON to `/gate/entry`. In headless/legacy Python tests (`legacy_streamlit/qr_utils.py`), `cv2.QRCodeDetector` + `QRCodeDetectorAruco` performs native decoding directly in Python.

---

### 44. Why use visibility-aware HTTP polling (`2 s` / `8 s`) instead of WebSockets or Server-Sent Events?
Polling (`web/src/utils/poller.js`) requires zero persistent socket state in FastAPI reloaders/SQLite WAL and cleanly handles proxy buffers. Checking `document.hidden` pauses all background `GET /negotiations/summary` (`8 s`), thread (`8 s`), and live-slot (`2 s`) timers immediately on tab switch, logout, or route leave (`window.__SP_POLL_METRICS__` confirms `routePollers === 0` after unmounting), keeping idle background cost zero at the trade-off of up to `2–8 s` update lag.

---

### 45. How does `VisionWorker` buffer annotated camera frames safely without file locking or corrupt JPEGs?
`vision/worker.py` encodes each processed OpenCV frame to JPEG bytes in memory, then acquires a lightweight `threading.Lock` (`_lock`) strictly during the pointer swap into `_state["jpeg"]` (double-buffering pattern—neither detection CPU work nor FastAPI network streaming runs inside the lock), preventing torn images under concurrent `/vision/frame.jpg` polling.

---

### 46. How does the SPA handle GSAP animations cleanly without memory leaks or failing `prefers-reduced-motion`?
All route tweens and `ScrollTrigger` instances are registered inside `gsap.context(...)` (`ctxRef`) in `web/src/router.js` and immediately reverted on route leave via `gsapCtx.revert()` + explicit `stopActivity()` / `unmount()` cleanup (verified across 5 repeated route cycles in Playwright Proof 11 with `scrollTriggers === 0`). All animation helpers consult `isReducedMotion()` (`window.matchMedia("(prefers-reduced-motion: reduce)")`) and Chart.js sets `animation: false` immediately when reduced motion is requested.

---

### 47. Why are parking fees and marketplace quotes NEVER computed authoritatively in the browser?
Clocks differ across client machines, local tariffs (`config/fee_rules.json`), commission snapshots, daily cap rules, and `BIKE` ceiling arithmetic (`Decimal`) can be tampered with in browser DevTools. The SPA renders read-only backend responses from `POST /listings/{id}/quote`, `POST /gate/exit`, and `POST /payments/pay`; every monetary calculation and settlement happens exclusively on the Python server inside transactional boundaries.

---

### 48. How does Leaflet behave cleanly when external OpenStreetMap tile servers are blocked or offline?
In `web/src/ui/mapView.js` and `p4_e2e_suite.spec.mjs` Journey (e), interactive spot markers (`DivIcon`), user accuracy circles, and dark radar fallback plots still render accurately using bundled vector DOM markers cleanly over the map container even if external HTTP calls (`tile.openstreetmap.org`) abort, producing zero unhandled exceptions or UI freezes.

---

### 49. Why does checkout use `MOCK_UPI` and `MOCK_CARD` instead of a live payment gateway?
Integration with Razorpay/Stripe requires merchant KYC, public HTTPS webhook endpoints, secret API keys, and test card credentials—breaking the core single-machine offline zero-cloud constraint (`SPEC.md` §2). Structuring checkout around real transactional invariants (`Booking` lifecycle state guards, idempotent `Payment` unique key, commission splits, and itemized PDF receipts) allows swapping in a production gateway adapter cleanly inside `backend/services/payment.py`.

---

### 50. How does `GET /admin/marketplace-summary` reconcile with the `payments` table and separate Managed Lot metrics?
`compute_admin_marketplace_summary()` keeps legacy `/admin/analytics` and Managed Lot zone breakdowns untouched while querying `COMPLETED` payments joined with `Booking -> Listing`: `PRIVATE` payments drive `gross_rs`, `platform_fee_rs`, `owner_net_rs` (matching `sum(p.platform_fee)` across the entire table and satisfying `gross_rs == platform_fee_rs + owner_net_rs`), `bookings_by_listing_type` splits both `MANAGED_LOT` and `PRIVATE` revenues cleanly, and `tests/test_p4_admin_and_security.py` reconciles every scalar and daily series bucket against raw SQL rows.
