# Known Issues & Operational Caveats

## 1. `VisionWorker` Frame-to-Database Staleness Window (Managed Lot)

- **Component:** `vision/worker.py` (`VisionWorker._process`, `_interval` = `VISION_POLL_SECONDS`, default `3s`).
- **Behavior:** `VisionWorker` captures a camera frame, runs ROI occupancy detection (`detect_slots`) in memory, and then writes `slot.cv_occupied` and `slot.cv_updated_at` for `MANAGED_LOT` slots using a short-lived `SessionLocal()` commit (without holding an outer `BEGIN IMMEDIATE` lock across frame detection). `OccupancyHistory` snapshots are appended every `60` seconds.
- **Impact:**
  1. There is an inherent staleness window of up to `~VISION_POLL_SECONDS` plus detection latency between a vehicle physically pulling into or leaving a managed-lot bay and `Slot.cv_occupied` reflecting that change in SQLite.
  2. Immediate-window bookings (`start_time <= now + 15 min` on `MANAGED_LOT`) evaluate `slot.cv_occupied` from the latest committed row inside `POST /bookings`'s `BEGIN IMMEDIATE` transaction; if the worker commits a camera flip concurrently right before or after a booking transaction, one request observes the pre-flip state and the other observes the post-flip state.
- **Design Decision:** Kept as-is per ParkShare N3a scope so camera polling never stalls transactional booking/gate writers. Gate admission (`POST /gate/entry`) remains gated by a valid `RESERVED` booking QR token and time window.

## 2. Single-Process In-Memory Rate Limiters

- `POST /listings/search` (`enforce_search_rate_limit`) and login rate limiting store request timestamps in process memory (`threading.Lock` + `deque`). This enforces limits accurately per worker process, assuming the default single-process FastAPI deployment over SQLite WAL.
