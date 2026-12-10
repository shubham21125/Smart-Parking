# Known Issues, Security Trade-offs & Deferred Scope

## 1. Public-by-Design Endpoints with Sequential/Guessable IDs
- **Endpoints:** `GET /slots`, `GET /vision/frame.jpg`, `GET /vision/status`, `GET /config/public`, `POST /listings/search`, `GET /listings/{id}`, `GET /listings/{id}/availability`, `POST /listings/{id}/quote`, `GET /gate/logs`, `GET /bookings/{id}/receipt.pdf`, `GET /payments/{id}/receipt`.
- **Behavior & Risk:** Public discovery routes omit authentication by design so drivers can inspect availability without registering, and receipt endpoints resolve numeric IDs (`1, 2, 3...`) without a bearer header so standalone download links work directly.
- **Mitigation:** Private host street addresses (`address_private`), emails/phones, and `auto_accept_price_per_hour` are stripped from public responses; negotiation endpoints require participation (`404` otherwise). Receipt downloads remain strictly suitable only for demo non-PII environments unless tokenized behind signed download URLs.

## 2. Default Secrets & Credentials in `.env.example`
- **Behavior:** `.env.example` contains placeholder `JWT_SECRET`, `QR_SECRET`, and `ADMIN_PASSWORD=CHANGE_ME_ADMIN_PASSWORD` (and the default demo seed creates `AdminPass123` / `DemoPass123` when unmodified `.env` defaults apply).
- **Mitigation:** `.env` is excluded from Git in `.gitignore`. `run_all.py` binds exclusively to `127.0.0.1` by default and prints an explicit banner warning whenever `--lan` (`0.0.0.0`) is passed. Production deployments must set cryptographically random `>=32`-char secrets and custom admin passwords before starting.

## 3. Single-Process In-Memory Rate Limiters
- **Components:** `POST /listings/search` (`SEARCH_RATE_LIMIT_PER_MIN`, default `60` req/min/IP) and `POST /negotiations/{id}/action` (`1` action/sec per `negotiation_id`) track request timestamps in process memory (`threading.Lock` + `deque`/`dict`).
- **Caveat:** Rate-limit windows reset on server restart and apply per worker process, assuming a single Uvicorn process over SQLite WAL.

## 4. JWT Tokens in `sessionStorage` vs `HttpOnly` Cookies
- **Design Choice:** The custom SPA (`web/src/store.js`) stores bearer JWTs in `window.sessionStorage` rather than `HttpOnly` cookies so per-tab demos (e.g., signing in simultaneously as driver and owner in separate tabs or localhost proxies) stay isolated without CORS/CSRF cookie complexity.
- **Trade-off & Mitigation:** A successful XSS payload could read `sessionStorage`. Mitigated across all UI components (`web/src/utils/escape.js`, `dom.js`) via mandatory escaped `html` template interpolation, plain-text server stripping of control characters, and zero `innerHTML` of untrusted strings.

## 5. Simulated Payment Settlement (`MOCK_UPI` & `MOCK_CARD`)
- **Behavior:** `POST /payments/pay` validates UPI handle syntax / 16-digit card formatting locally and records deterministic settled rows without connecting to Razorpay, Stripe, NPCI, or webhook verification. Zero real financial transfers occur.

## 6. OpenStreetMap Tile Requests Leak Viewed Bounds
- **Behavior:** When Leaflet renders maps in `Find Parking`, `Spot Detail`, or the `Host Editor`, the browser requests map tiles directly from `tile.openstreetmap.org`. Those third-party HTTP requests disclose viewed map center coordinates to OpenStreetMap tile servers.
- **Offline Handling:** Running offline or behind strict egress blocking cleanly falls back without crashing UI routes (verified in Playwright offline suite).

## 7. `VisionWorker` Frame-to-Database Staleness Window (Managed Lot)
- **Component:** `vision/worker.py` (`VisionWorker._process`, `VISION_INTERVAL=3` s default).
- **Behavior:** `VisionWorker` captures a frame, runs OpenCV `detect_slots`, stores the annotated JPEG under `_lock`, and updates `Slot.cv_occupied` / `OccupancyHistory` (every `60 s`) in a short-lived transaction without holding an outer lock across image processing.
- **Impact:** Up to `~3 s` staleness can occur between physical lot changes and `cv_occupied` reads inside immediate booking transactions (`start_time <= now + 15 min`). Accepted by design so camera polling never stalls booking/gate transactions.

## 8. Native `BarcodeDetector` Camera Path Untested in Headless CI
- **Component:** `web/src/ui/qrScanner.js`.
- **Behavior:** Live QR scanning prefers Chromium's native `BarcodeDetector` when available and falls back to bundled `jsQR` across `<canvas>` snapshots and PNG uploads. Headless Playwright runs verify the `jsQR` image-upload and canvas decoding pipeline cleanly; live hardware `webcam` + native `BarcodeDetector` hardware paths depend on OS camera drivers and HTTPS / `localhost` secure-context permissions (`navigator.mediaDevices`).

## 9. Visibility-Aware HTTP Polling Instead of WebSockets / SSE
- **Behavior:** Live updates use periodic polling (`2 s` on `#/live`, `5 s` gate logs, `8 s` offers summary and thread detail while the tab is visible). Polling pauses automatically when `document.hidden === true`, off-route, or logged out, but real-time changes still exhibit up to `2–8 s` latency compared to push WebSockets/SSE.

## 10. Explicitly Deferred V3 Marketplace Features
To keep core booking, negotiation, availability, and fee reconciliation rock-solid within local scope, the following marketplace extensions are intentionally deferred:
- Host-uploaded spot photographs and gallery storage
- Stored driver wallets, escrow holds, and automated NEFT/IMPS owner payouts
- Two-way star reviews, comments, and reputation badges
- Formal booking dispute resolution & refund ticketing UI
- Owner manual check-in override button (owners rely on signed QR entry/exit flows)
