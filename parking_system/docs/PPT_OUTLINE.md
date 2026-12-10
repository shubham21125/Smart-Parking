# Presentation Outline: ParkShare (SmartPark) V3

**Target Length:** 15 Slides (~12–15 minutes presentation + ordered live demo)

---

## Slide 1: Title Slide
- **Title:** ParkShare (SmartPark) — Smart Parking & Peer-to-Peer Spot Marketplace
- **Subtitle:** Integrated Managed-Lot Computer Vision + Signed QR Access + Geolocation Marketplace + Price Negotiation
- **Talking Points:**
  - Unifies automated multi-bay parking lot management (`L1–L5`) with a peer-to-peer private driveway marketplace (`V3`) inside one local-first FastAPI + modern SPA stack.

---

## Slide 2: Problem Statement & Dual Solution Model
- **Managed Lot Pain Points:** Blind bay cruising, double bookings, spoofable paper tickets, imprecise fee math.
- **Urban Curb/Driveway Gap:** Private driveways sit empty during office/evening hours with no safe discovery, scheduling, or rate negotiation channel.
- **ParkShare Architecture Goal:** Shared core invariants (`UTCDateTime`, `Decimal` fees, signed QR entry/exit, SQLite `BEGIN IMMEDIATE`) serving both models cleanly.

---

## Slide 3: System Architecture & Single-Origin Deployment
- **Visual:** Architecture diagram showing `web/dist/` (custom Emerald Slate SPA with Vite, GSAP, Chart.js, Leaflet, Lucide, jsQR), `FastAPI` (`:8000`), daemon `VisionWorker` thread + JPEG lock, SQLite WAL (`parking.db`), and optional `legacy_streamlit/` fallback (`--legacy :8501`).
- **Key Points:** Strict backend business ownership; client computes zero fees authoritatively; single command `python run_all.py` on `127.0.0.1:8000` with clean `Ctrl+C` Windows teardown.

---

## Slide 4: Tech Stack & Design Constraints
- **Backend:** Python 3.10+, FastAPI, SQLAlchemy 2.0, SQLite (`WAL` + `BEGIN IMMEDIATE`), PyJWT, `hashlib.pbkdf2_hmac`, FPDF2, OpenCV, `qrcode[pil]`.
- **Frontend (`web/`):** Vanilla ES modules + Sass **Emerald Slate** design tokens (`0` literals outside `_tokens.scss`), self-hosted Latin-only `@fontsource/inter` & `@fontsource/jetbrains-mono`, Lucide SVG icons, GSAP 3 (`prefers-reduced-motion`), Chart.js 4, Leaflet, `jsQR`.
- **Verification:** `162` pytest + `38` vitest + `7` Playwright E2E + `@axe-core/playwright` (`0` serious/critical).

---

## Slide 5: V3 Database Schema & UTC / Concurrency Discipline
- **Visual:** 12-table Mermaid ER Diagram (`users`, `listings`, `availability_rules`, `availability_windows`, `availability_blocks`, `slots`, `bookings`, `payments`, `gate_logs`, `occupancy_history`, `negotiations`, `negotiation_events`).
- **Key Points:** Automatic idempotent startup migration (`migrate_v3.py`), `UTCDateTime` enforcement, `BEGIN IMMEDIATE` serialization, unique `Payment.booking_id` idempotency.

---

## Slide 6: L1 Computer Vision Pipeline & Canonical Slot Precedence
- **Visual:** Live Slots (`docs/screenshots/web/live_slots_1440.png`) + `Grayscale -> GaussianBlur -> AdaptiveThreshold -> MedianBlur -> Dilation -> CountNonZero`.
- **Key Points:** **`100.0000%` (1,200 / 1,200 frames)** benchmark on `SyntheticLot`; 4-tier single source of truth (`MAINTENANCE > OCCUPIED > RESERVED > VACANT`) updated via Admin toggles in real time.

---

## Slide 7: Geolocation Discovery, Privacy & DST-Safe Availability
- **Visual:** Find Parking (`docs/screenshots/web/find_1440.png`) + Spot Detail (`docs/screenshots/web/spot_1440.png`).
- **Key Points:** SQL bounding box + Haversine distance (`< 1 m` accuracy), ephemeral driver coordinates never placed in URLs, 3-decimal public spot rounding, `address_private` revealed only after confirmation, DST-aware `ZoneInfo` interval expansion verified in `TZ=America/New_York`.

---

## Slide 8: Price Negotiation State Machine (`FULL` vs `SIMPLE`)
- **Visual:** Accepted Offer Thread (`docs/screenshots/web/offers_accepted_1440.png`) + State Flow (`OFFER -> COUNTER -> ACCEPT / REJECT / WITHDRAW / EXPIRE / UNAVAILABLE`).
- **Key Points:** Configurable round limits (`3/3` or `1/0`), monotonic offers, zero-leak `auto_accept`, cooldown after rejection, atomic binding acceptance (`book_in_current_tx`), fallback search within budget on failed threads, `"First L."` privacy masking, `404` IDOR isolation.

---

## Slide 9: Signed QR Gate Control, Fee Engine & Receipts
- **Visual:** Gate Granted (`docs/screenshots/web/gate_granted_1440.png`), Denied (`docs/screenshots/web/gate_denied_1440.png`), Exit Paid (`docs/screenshots/web/exit_paid_1440.png`).
- **Key Points:** Distinct `JWT_SECRET` vs `QR_SECRET`; browser `jsQR` / `BarcodeDetector` upload & webcam scanner; replay denial logging; whole-rupee `Decimal` tariff calculation + `15%` platform commission split + automated `fpdf2` receipt.

---

## Slide 10: Host Console & Admin Marketplace Analytics
- **Visual:** Host Dashboard (`docs/screenshots/web/host_1440.png`) & Admin Analytics (`docs/screenshots/web/admin_1440.png`).
- **Key Points:** Host OPEN offer badges, listing wizard/availability editor, net payouts tracking; Admin 8-chart analytics suite (including **Commission by Day** & **Negotiations by Outcome** with accessible `"View data"` tables), Listing Approvals tab, formula-injection-safe CSV export.

---

## Slide 11: Concurrency & Without-Lock Mutation Evidence
- **Visual:** 5-scenario without-lock mutation comparison table (`duplicate_accepts`, `two_negs_last_slot`, `counter_vs_accept`, `expiry_vs_accept`, `start_spam_beyond_3_open`).
- **Key Points:** Demonstrates that removing `BEGIN IMMEDIATE` causes deterministic invariant failures caught by `check_invariants()`, while locking yields single-winner `200`/`409` serialization cleanly.

---

## Slide 12: Accessibility, Responsive Design & Quality Metrics
- **Visual:** Desktop `1440 px` & Mobile `390 px` screenshots (`home_1440`, `admin_390`).
- **Highlights:** `38/38` WCAG AA contrast pairs, `0` color literals outside `_tokens.scss`, `44 px` interactive touch targets, keyboard-only traversal (`Esc` modals, focusable chart tables), `prefers-reduced-motion` GSAP/Chart.js support, Latin-only fonts (`45.96 kB` entry JS gzip, `0` CLS).

---

## Slide 13: Verification Summary (Exact Measured Counts)
- **Backend (`pytest`):** **162 / 162 passed** across `16` test modules.
- **Frontend Unit (`vitest` `TZ=America/New_York`):** **38 / 38 passed** across `9` test files.
- **End-to-End (`npm run e2e`):** **7 / 7 Playwright specs passed** across `3` consolidated suites (`p1_emerald_slate`, `p3_negotiation`, `p4_e2e_suite`) with **`0` Axe serious/critical violations**.

---

## Slide 14: Ordered Live Demo Walkthrough (~4 minutes)
1. **`python run_all.py`** -> Open `http://localhost:8000` (show Home telemetry KPIs & Hero).
2. **Geolocation Search (`#/find`)** -> Sign in as `rohan.demo@parking.local` (`DemoPass123`), click **Use my location**, open **Church St Shaded Porch** (`#/spot`).
3. **Negotiate -> Accept (`#/offers`)** -> Submit `Rs 55/h` offer -> switch tab to `owner1.demo@parking.local` -> counter `Rs 62/h` -> switch back to driver -> Accept -> show revealed private courtyard address & QR pass.
4. **QR Gate -> Exit Pay (`#/gate` -> `#/exit`)** -> Upload QR -> **GRANTED**, re-scan -> **DENIED**, settle at Exit -> verify live earnings increase on `owner1`'s `#/host` dashboard.
5. **Fallback after Reject** -> Reject a sample offer -> trigger pre-filled nearby alternative within budget (`Within my budget`).
6. **Admin (`admin` / `AdminPass123` on `#/admin`)** -> Inspect Marketplace KPIs, **Commission by Day** & **Negotiations by Outcome** (`"View data"`), approve pending listing, toggle maintenance -> live sync on `#/live`, download sanitized CSV.

---

## Slide 15: Limitations & Future Scope
- **Known Trade-offs:** Single-process SQLite rate limits, `sessionStorage` JWTs, mock payments, OSM tile privacy, `3 s` CV polling lag (`docs/KNOWN_ISSUES.md`).
- **Roadmap:** PostgreSQL exclusion constraints, ONNX/YOLO + ALPR, Razorpay/Stripe webhooks, MQTT/GPIO boom barriers, host photos & payouts.
