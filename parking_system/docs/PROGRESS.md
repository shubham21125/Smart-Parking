# ParkShare (SmartPark) — Master Plan Progress Log

## P0 — Pre-Master Audit (No Behavior Change)

- **Git Checkpoint:** `pre-master checkpoint` committed on `main` at `16f2bca` (`tag: pre-master`), preserving all 66 uncommitted files from prior Edition Blue + N3a/N3b work on top of `2902bf8` ("second commit") and `cb57ad0` ("first commit").
- **Live Palette in `web/src/styles/abstracts/_tokens.scss`:** **Edition Blue** (`$mist: #EDE8F5`, `$soft: #ADBBDA`, `$slate: #8697C4`, `$mid: #7091E6`, `$blue: #3D52A0`, `$white: #FFFFFF`, `$ink: #212D58`).
- **Half-Applied Recolor Leftovers:**
  - `check_palette_tokens.mjs` reports `0` color literals outside `_tokens.scss` and `0` disallowed colors inside `_tokens.scss`; `web/public/favicon.svg` uses `#3D52A0` and `#FFFFFF`.
  - Minor textual/comment leftovers exist: `web/src/utils/adminCharts.js:398` has a stale Green Ledger comment (`// 4. Vehicle mix (doughnut): CAR = chart-2 (black), BIKE = chart-1 (brand green)`), and `adminCharts.js:401` renders solid fills without the diagonal hatch pattern described in `adminDashboard.js:58` / `WEB_SPEC.md:46`. `web/src/pages/hostListings.js:322` still uses the label `"Earnings Ledger"`, and `web/src/pages/spotDetail.js:1225` references `"Blue bars"`. All of these will be cleanly superseded during P1 (Emerald Slate).

### Baseline Verification Results (P0)

| Check | Command | Measured Result | Status |
| :--- | :--- | :--- | :--- |
| Backend unit & integration tests | `pytest -q` | `125 passed, 2 warnings` in `234.67s` (uses `test_parking.db`) | PASS |
| Frontend unit tests (`TZ=America/New_York`) | `npx vitest run` | `9` files, `38` tests passed (`2.58s`) | PASS |
| Production web bundle | `npm run build` | `102` modules built into `web/dist/` in `7.00s` | PASS |
| Contrast audit (Edition Blue) | `node scripts/check_contrast.mjs` | `13/13` pairs passed (note: script checks Edition Blue, not yet Emerald Slate) | PASS |
| Static palette token gate | `node scripts/check_palette_tokens.mjs` | `0` literals outside `_tokens.scss`, `0` invalid colors in `_tokens.scss` | PASS |
| Consolidated Playwright suite | `npm run e2e` | Exited `1` (`Error: No tests found`; `@playwright/test` `1.65.1` installed, no `e2e/` dir) | FAIL (Absent) |

### P0 Feature & Polish Audit

| Audit Item | Status | Proof & Location | Target Phase |
| :--- | :--- | :--- | :--- |
| CSV formula-injection fix + tests | **ABSENT** | `backend/services/analytics.py:527-608` (`build_csv_export`) writes raw text cells (`user_name`, `user_email`, `vehicle_number`, `reason`) via `csv.writer` without `'` prefixing for `=`, `+`, `-`, `@`; `tests/test_admin.py` has no formula-injection tests. | **P4** (approved backend fix) |
| Consolidated Playwright suite (`npm run e2e`) on temp DB | **ABSENT** | `web/package.json:12` defines `"e2e": "playwright test"`, but `web/e2e/` and `web/playwright.config.*` do not exist (`npm run e2e` exits `1`: `Error: No tests found`). | **P4** (plus phase proofs in P1 & P3) |
| Streamlit moved to `legacy_streamlit/` with `run_all.py --legacy` | **ABSENT** | `parking_system/legacy_streamlit/` does not exist (`False`); Streamlit remains at `parking_system/frontend/` (`True`) and `run_all.py:123` targets `frontend/app.py`. | **P4** |
| Latin-only font imports | **ABSENT** | `web/src/main.js:1-9` imports `@fontsource/inter/{300..700}.css` and `@fontsource/jetbrains-mono/{400..700}.css`; `web/dist/assets/` includes `cyrillic`, `greek`, `latin-ext`, and `vietnamese` `.woff`/`.woff2` files even though `latin-*.css` subsets exist in `node_modules`. | **P4** |
| Docs (`README`, `PROJECT_REPORT`, `VIVA_QA`, `PPT_OUTLINE`, `KNOWN_ISSUES`) current | **ABSENT** | `README.md`, `PROJECT_REPORT.md`, `VIVA_QA.md`, and `PPT_OUTLINE.md` still document the v1 Streamlit two-process app, `72` tests, and old screenshots; `docs/KNOWN_ISSUES.md` has only 2 items (14 lines), missing public-ID endpoints, default secrets, `sessionStorage` JWT, mock payments, OSM tiles, BarcodeDetector, polling, and deferred V3 scope. | **P4** |
| Admin card heading icons inline | **ABSENT** | `web/src/styles/base/_reset.scss:26-32` sets `svg { display: block; }`, while `web/src/styles/components/_card.scss:32-35` has no `inline-flex`/`flex` on `.sp-card__title`. `web/src/pages/adminDashboard.js:346,358,382` (and `spotDetail.js:1184,1224,1238,1252`) place `${iconSvg(...)}` directly inside `<h2 class="sp-card__title">`, stacking icons above heading text. | **P4** (and P1 alignment audit) |
| Admin table rows reaching full opacity | **PARTIAL / UNVERIFIED AT RUNTIME** | CSS `_table.scss` sets no reduced opacity, and `animateTableFirstRows()` (`web/src/animations/adminDashboard.js:77-98`) tweens first 16 rows from `opacity: 0` to `opacity: 1` with `clearProps: "transform,opacity"`. However, Playwright runtime opacity verification under route-in stagger / rapid tab changes does not exist yet. | **P4** (verify & harden if needed) |
| Admin reachable on mobile for ADMIN only | **PRESENT** *(statically)* | `web/src/router.js:122-131` sets `/admin` `showInNav: true, showInMobile: false, requiresAdmin: true`. `web/src/ui/appShell.js:39-50,97-108,133-136` renders it in `.sp-sidebar__nav` with `data-nav-admin-only="true"` (`el.hidden = !isAdmin`), reachable on mobile via topbar menu `#sp-mobile-menu-btn` and bottom-bar More `#sp-mobile-more-btn`. Runtime 390 px check will confirm in P1 & P4. | Verified in **P1/P4** |
| Chart x-axis tick limits | **PRESENT** | `web/src/utils/adminCharts.js:166-175` configures `scales.x.ticks: { autoSkip: true, maxTicksLimit: 10, maxRotation: 35 }` in `baseCartesianOptions()`, inherited by all cartesian charts (`daily`, `hourly`, `weekday`, `zone`, `occupancy`, `host_earnings_30d`). | Done |
| Automatic startup migration | **PRESENT** | `backend/main.py:97` runs `ensure_v3_migrated(engine)` in `lifespan()` before `Base.metadata.create_all(bind=engine)`, implemented in `migrate_v3.py:679-744` and covered by `tests/test_v3_migration_and_commission.py::test_old_v1_database_migrates_automatically_on_app_startup`. | Done |
| ~25 COMPLETED marketplace bookings in seed | **ABSENT** | `seed.py:639-728` seeds historical bookings on the 12 `MANAGED_LOT` slots only (`rate_snapshot=None`, `platform_fee=0`); `_seed_marketplace_listings` (`seed.py:398-587`) adds only `3` future `RESERVED` private bookings and `0` `COMPLETED` marketplace bookings/payments (and `0` demo negotiations), leaving `GET /me/earnings` empty. | **P4** (3 demo negotiations in **P2/P4**) |
| Baseline test counts (`125` pytest) & web unit suites | **PRESENT** | `pytest`: `125/125` passed; `vitest` (`TZ=America/New_York`): `38/38` passed (`9` files); `npm run build`: `0` errors. | Done |

---

## P1 — Rebrand to Emerald Slate, Lucide Icons & Accessibility/Palette Gate

- **Palette Migration:** Completely superseded Edition Blue (and stale Green Ledger labels/comments) in `web/src/styles/abstracts/_tokens.scss`, `web/public/favicon.svg`, `WEB_SPEC.md`, all SCSS partials under `web/src/styles/`, `web/src/utils/adminCharts.js`, `web/src/ui/statusChip.js`, `web/src/ui/barrierGate.js`, `web/src/ui/appShell.js`, `web/src/ui/mapView.js`, and left-over text (`"Earnings Ledger"` -> `"Host Payouts & Settlement"`, `"solid blue / hatched mid blue"` -> `"solid slate black / hatched emerald green"`, `"Blue bars"` -> `"Emerald green bars"`, `"blue pin/marker"` -> `"emerald pin/marker"`).
- **Lucide Icons & Bundle Size:** Replaced custom UI SVG paths in `web/src/ui/icons.js` with tree-shaken `lucide` (`^1.89.0`) icon definitions (`width/height` normalized to `16 / 18 / 20 / 24 px`, `stroke-width="1.75"`) and aligned banner draw-stroke checkmarks (`bookSlot.js`, `exitPayment.js`, `spotDetail.js`) to Lucide `CircleCheck` geometry. Main entry JS bundle moved from `44.22 kB` gzip to `45.84 kB` gzip (`+1.62 kB` delta, well below the `15 KB` ceiling).
- **Accessibility & UI Polish Highlights Resolved During Gate:**
  - Enforced `secondary-strong` (`#475569`) on all `#F1F5F9` grey-fill surfaces (`_utilities.scss`, `_table.scss`, `_toast.scss`, `_stepper.scss`, `_button.scss`).
  - Added `role="img"` to Leaflet `DivIcon` wrappers (`sp-map__pin`, `sp-map__user-dot`) and replaced Leaflet's hardcoded multi-color SVG attribution flag prefix with a clean attribution link.
  - Added `tabindex="0"` and `role="region"` keyboard scroll support to `#gate-timeline-list` (`gateScanner.js`) and `.sp-table-wrap` (`dataTable.js`).
  - Normalized interactive hit targets (`min-height: 44px`) on `.sp-btn--sm`, `.sp-input__toggle`, `.sp-toast__close`, `.leaflet-bar a`, `.leaflet-popup-close-button`, `.sp-map__spot-chip`, and `[72, 44]` Leaflet spot `DivIcon`s.
  - Fixed `.sp-card__title` inline flex icon alignment (`Admin` & `Spot` headings) and solid `#B91C1C` destructive modal confirm buttons (`.sp-btn--danger-solid`).

### Non-Color Distinguishing Features (Grayscale Proof)

| Status / State | Text Label | Icon | Border / Fill / Pattern (`docs/screenshots/p1/grayscale_*.png`) |
| :--- | :--- | :--- | :--- |
| `VACANT` / `AVAILABLE` | `VACANT` | `CircleCheck` | White `#FFFFFF` card / `#DCFCE7` pill fill, `2px solid` perimeter |
| `OCCUPIED` | `OCCUPIED` | `Car` | Soft `#FEE2E2` fill, `2px solid` border |
| `RESERVED` | `RESERVED` / `PENDING` | `Clock` | Soft `#FEF3C7` fill, `2px dashed` border |
| `MAINTENANCE` | `MAINTENANCE` | `Wrench` | `2px solid` border + diagonal repeating hazard stripes |
| `PAUSED` / `OFFLINE` / `EXPIRED` | Explicit badge label | `Pause` / `WifiOff` / `TimerOff` | Neutral slate fill `#E2E8F0` + `1.5px` border |
| `ONLINE` / `NEGOTIABLE` / `INFO` | Explicit badge label | `Wifi` / `Tag` / `Info` | `#CCFBF1` soft teal fill + `1.5px solid` border |
| `GRANTED` (Gate & Log) | `GRANTED` | `CircleCheck` | Solid border (`2px`), raised barrier arm |
| `DENIED` / `REJECTED` (Gate & Approval) | `DENIED` / `REJECTED` | `CircleX` | `2px dashed` border + lowered barrier arm + left-bar toast `"Error:"` |
| Vehicle Mix Chart (`CAR` / `BIKE`) | `CAR` / `BIKE` | Legend swatch | `CAR` solid `#0F172A`; `BIKE` `#15803D` with `#86EFAC` diagonal hatch pattern |

### Verify Script Expectation Changes (P1)

- `scripts/check_contrast.mjs`: Replaced the 7 Edition Blue variables (`mist..ink`) and 13 Edition Blue contrast pairs with the Emerald Slate `_tokens.scss` variable set and 38 Emerald Slate pairs (text, muted-strong on grey/border, white on action/hover/destructive confirm, accent/status icons, dark surfaces, and chart series/bright outlines). Threshold rules (`>=4.5:1` normal text, `>=3.0:1` icons/graphics/chart series) remain unchanged.
- `scripts/check_palette_tokens.mjs`: Replaced `ALLOWED_HEX` (7 Edition Blue hexes) and `ALLOWED_RGB_KEYS` with the 27 Emerald Slate hex/RGB values; zero structural or tolerance relaxations (`color-mix` still restricted to `transparent`, 0 literals outside `_tokens.scss`).

### Verification Gate Results (P1)

| Check | Command | Measured Result | Status |
| :--- | :--- | :--- | :--- |
| Backend unit & integration tests | `pytest -q` | `125 passed, 2 warnings` (`0` edited assertions) | PASS |
| Frontend unit tests (`TZ=America/New_York`) | `npx vitest run` | `9` files, `38` tests passed (`3.05s`) | PASS |
| Production web bundle | `npm run build` | Entry JS `45.84 kB` gzip (`+1.62 kB` vs P0 `44.22 kB`); CSS `42.61 kB` + `6.46 kB` gzip | PASS |
| Contrast audit (Emerald Slate) | `node scripts/check_contrast.mjs` | `38/38` pairs passed (`4.55:1` min normal text, `3.19:1` min UI graphics) | PASS |
| Static palette token gate | `node scripts/check_palette_tokens.mjs` | `0` literals outside `_tokens.scss`, `0` invalid colors inside `_tokens.scss` | PASS |
| Color-literal grep (`web/src` excl. `_tokens.scss`) | PowerShell `Select-String` | `0` color literal hits outside `_tokens.scss` | PASS |
| Playwright Emerald Slate route crawl (`e2e/p1_emerald_slate.spec.mjs`) | `npx playwright test e2e/p1_emerald_slate.spec.mjs` | `1` passed (`1.9m`); temp DB + temp QR dir; `parking.db` untouched | PASS |
| Computed computed-color crawl | Inside P1 spec | `25` distinct Emerald Slate DOM colors (+ `#86EFAC`/`#334155` canvas series), `0` disallowed colors | PASS |
| Accessibility (`@axe-core/playwright`) | Inside P1 spec | `0` serious or critical issues across all routes, Approvals tab, modal & toast | PASS |
| Responsive layout & 44 px targets (`390/768/1440 px`) | Inside P1 spec | `0` horizontal overflow px; `0` sub-44 px interactive targets | PASS |
| Admin / UI checks (inline icons, row opacity, mobile ADMIN, chart ticks, cleanup) | Inside P1 spec | `0` misaligned heading icons; `0` rows opacity `< 0.99`; `6` active charts; `0` leaked maps/charts; `0` console/page errors | PASS |

---

## P2 — Negotiation Backend, Concurrency Locks, Seed & Tests

- **Configuration & Public Contract:** Added `NEGOTIATION_MAX_RENTER_OFFERS` (default `3`, `1` in `NEGOTIATION_SCOPE=SIMPLE`) and `NEGOTIATION_MAX_OWNER_COUNTERS` (default `3`, `0` in `NEGOTIATION_SCOPE=SIMPLE`) in `backend/config.py`, exposed via `GET /config/public` (`PublicConfigOut`). Documented `/negotiations/*` and unified `POST /negotiations/{id}/action` in `docs/API_CONTRACT.md`.
- **Negotiation Service & Router:** Implemented `backend/services/negotiation.py` and `backend/routers/negotiations.py` (`GET /negotiations/summary`, `GET /negotiations`, `POST /negotiations`, `GET /negotiations/{id}`, `POST /negotiations/{id}/action`, `POST /negotiations/{id}/seen`), plus periodic expiry in `backend/main.py` (`_periodic_expiry_task`) and FK-safe `reset_database_schema` in `backend/database.py`.
- **Rules & Security Guarantees:**
  - All state transitions execute under `database_mod.begin_immediate(db)` with fresh state re-read inside SQLite's write lock.
  - Whole-rupee range (`[ceil(0.5 * eff_rate), eff_rate]`), strict monotonicity, configurable round limits, `<= 3` OPEN per renter, overlapping `REJECTED` cooldown, sanitized plain-text notes (`<= 200` chars, control chars stripped), `"First L."` masking, non-participant `404` IDOR isolation, read-only `ADMIN`, and `1 action/s/negotiation` `429` throttle.
  - Auto-accept checked on every renter offer without exposing `auto_accept_price_per_hour` in any response, event, note, error, or log.
  - Acceptance atomically calls `book_in_current_tx(..., negotiated=True)` (`daily_cap_snapshot = ceil(list_daily_cap_snapshot * agreed_rate / list_effective_rate)`), generating signed QR post-commit or committing `UNAVAILABLE` + `SYSTEM` event before returning `409`.
- **Seed & Invariants:** Added 3 deterministic demo negotiations in `seed.py` (`OPEN` awaiting owner, `ACCEPTED` paired with a `RESERVED` booking, `REJECTED`) and extended `tests/invariants.py` (`check_invariants`).
- **Playwright Gate Fix (Non-Backend):** Added `260 ms` CSS hover-transition settle margin (`> 160 ms` border transition) and `waitSettled(page)` on `#/404` & `#/offline` in `web/e2e/p1_emerald_slate.spec.mjs`.

### P2 Concurrency & Without-Lock Mutation Evidence

| Scenario | With `BEGIN IMMEDIATE` Lock | Without Lock Mutation Check | Status |
| :--- | :--- | :--- | :--- |
| `duplicate_accepts` | `PASS (codes=[409, 200], bookings=1)` | `CAUGHT FAILURE`: Slot 13 double-booked (`#1` vs `#2` overlap) | PASS |
| `two_negs_last_slot` | `PASS (codes=[200, 409], bookings=1)` | `CAUGHT FAILURE`: Slot 13 double-booked (`#1` vs `#2` overlap) | PASS |
| `counter_vs_accept` | `PASS (codes=[409, 200])` | `CAUGHT FAILURE`: Both succeeded / non-monotonic events (`ev#2 > ev#3`) | PASS |
| `expiry_vs_accept` | `PASS (out=['expired=0', 200], status=ACCEPTED, bookings=1)` | `CAUGHT FAILURE`: `Booking #1` linked to `EXPIRED` negotiation | PASS |
| `start_spam_beyond_3_open` | `PASS (codes=[409, 409, 201, 201, 201, 409], open=3)` | `CAUGHT FAILURE`: Renter exceeded max 3 OPEN (found `6`) | PASS |

### P2 Verification Gate Results

| Check | Command | Measured Result | Status |
| :--- | :--- | :--- | :--- |
| Backend unit, concurrency & integration tests | `pytest -q` | `158 passed, 2 warnings` in `207.81s` (`125` untouched + `33` new P2 tests; temp DB & temp QR dir) | PASS |
| Frontend unit tests (`TZ=America/New_York`) | `npx vitest run` | `9` files, `38` tests passed (`2.03s`) | PASS |
| Production web bundle | `npm run build` | Entry JS `45.84 kB` gzip; `0` build errors | PASS |
| Contrast audit (Emerald Slate) | `node scripts/check_contrast.mjs` | `38/38` pairs passed | PASS |
| Static palette token gate | `node scripts/check_palette_tokens.mjs` | `0` literals outside `_tokens.scss`, `0` invalid colors inside `_tokens.scss` | PASS |
| Color-literal grep (`web/src` excl. `_tokens.scss`) | PowerShell `Select-String` | `0` matches outside `_tokens.scss` | PASS |
| Playwright Emerald Slate + axe + layout (`390/768/1440`) | `npx playwright test e2e/p1_emerald_slate.spec.mjs` | `1` passed (`1.2m`); `25` computed Emerald Slate colors, `0` axe serious/critical, `0` overflow, `0` sub-44 px targets | PASS |


---

## P3 — Negotiation Frontend, Notifications, Fallback & Proofs

- **API Client, Utilities & Store:** Created `web/src/api/negotiations.js` (`getNegotiationSummary`, `listNegotiations`, `startNegotiation`, `getNegotiationDetail`, `actOnNegotiation`, `markNegotiationSeen`), `web/src/utils/blobTracker.js` (`createBlobTracker`, `triggerBlobDownload`, `window.__SP_BLOB_METRICS__`), and extended `web/src/utils/poller.js` (`.pause()`, `routeScoped`, `window.__SP_POLL_METRICS__`). Updated `web/src/store.js` (`publicConfig`, `pendingOfferIntent`, `offersAnnouncement`, auth-clear badge reset) and `web/src/ui/appShell.js` (`#sp-offers-aria-live` polite status region).
- **Negotiation Status Tokens & Icons (`Lucide`):** Mapped negotiation chips in `web/src/ui/statusChip.js` and `web/src/styles/components/_chip.scss`:
  - `OPEN`: amber (`clock` icon, dashed amber border + `"OPEN"` text)
  - `ACCEPTED`: green (`check` icon, solid green border + `"ACCEPTED"` text)
  - `REJECTED`: red (`x` icon, `2px` dashed red border + `"REJECTED"` text)
  - `UNAVAILABLE`: red (`ban` icon, solid red border + `"UNAVAILABLE"` text)
  - `EXPIRED`: slate (`timerOff` icon, solid slate border + `"EXPIRED"` text)
  - `WITHDRAWN`: slate (`undo` icon, solid slate border + `"WITHDRAWN"` text)
- **Pages & Animations (`web/src/pages/`, `web/src/animations/offers.js`, `web/src/styles/pages/_offers.scss`):**
  - `#/spot`: Enabled `"Make an offer"` flow (`#spot-offer-panel`), whole-rupee stepper + quick-step presets + API min/max hints, `200`-char note counter, binding notice, guest login-and-return via `pendingOfferIntent`, tracked QR blob URLs.
  - `#/offers` & `#/offers?id=`: Inbox tabs (`"As driver"`, `"As owner"`, read-only `"All"` for `ADMIN`), `1 s` live countdowns, unread dot, skeleton/empty states, thread timeline with escaped text notes, action panel (`Accept`, `Counter` with stepper, `Reject`, renter `Withdraw`), out-of-turn disabled explanation, `SIMPLE` scope hiding `#offer-counter-section` (`max_owner_counters === 0`), animated SVG countdown ring (`Waiting for <name>, expires in mm:ss`), `ACCEPTED` QR ticket + revealed private address, failed thread fallback (`"Find another nearby spot"` with `"Within my budget"` ON by default + `"Include all prices"` toggle + failed listing excluded).
  - `#/host` & `#/host-edit`: Listing cards show `"N OPEN offer(s)"` link (`[data-listing-open-offers]`); auto-accept range hint matched to backend bounds `[ceil(0.5 * effRate), effRate]`.
  - Background `8 s` summary poller in `web/src/main.js` stops immediately on tab hide (`document.hidden`), off-route thread pollers (`routePollers === 0`), and logout (`activePollers === 0`), triggering toast + `#sp-offers-aria-live` announcement on new unseen events.
- **Responsive Card & Test Helper Fixes:** Fixed `.sp-card__header` flex wrapping and `.sp-chip` `flex-shrink: 0` in `web/src/styles/components/_card.scss` and `_chip.scss` so badges stay unclipped at `390 px`, and added transient fading-toast cleanup before `runAxeClean` + `300 ms` settle before mobile screenshots (`web/e2e/helpers/audit.mjs`, `web/e2e/p1_emerald_slate.spec.mjs`).
- **Deterministic P2 Mutation Window Fix:** Added read-overlap delay inside `counter_vs_accept` / `duplicate_accepts` / `two_negs_last_slot` and non-timestamp secret threshold (`137`) in `tests/test_v3_negotiation.py` (pre-master test suites untouched).

### Proof 4 Forced Server Rejections (Verbatim from Playwright Run)

| Validation Case | HTTP Status | Returned Detail Message |
| :--- | :--- | :--- |
| Out-of-range offer | `422` | `"Offer price Rs 10/h is out of range; enter a whole rupee between Rs 40/h and Rs 80/h."` |
| Own listing | `409` | `"Owners cannot negotiate on their own listing."` |
| Rejection cooldown | `409` | `"Rejection cooldown active for this listing and overlapping window; wait 60 minutes or try another spot."` |
| Non-monotonic offer | `422` | `"Driver offer must increase strictly above your previous offer of Rs 45/h."` |
| Round limit reached | `409` | `"Renter offer limit (3) reached; you can only accept, reject, or withdraw."` |
| Max 3 OPEN threads | `409` | `"Drivers may have at most 3 OPEN negotiations at once."` |

### Grayscale Verification & Screenshots (`docs/screenshots/p3/`)

- `grayscale_offers_inbox.png` & `grayscale_offers_timeline.png`: Even without color, statuses remain unambiguous via distinct `Lucide` icons (`clock`, `check`, `x`, `ban`, `timerOff`, `undo`), explicit uppercase text labels, and border stroke differences (dashed bold border on `REJECTED` vs dashed amber on `OPEN` vs solid border on `ACCEPTED`).
- Captured `1440 px` and `390 px` screenshots in `docs/screenshots/p3/`: `spot_offer_{1440,390}.png`, `offers_inbox_{1440,390}.png`, `offers_thread_open_{1440,390}.png`, `offers_thread_accepted_{1440,390}.png`, `offers_thread_fallback_{1440,390}.png`, `host_open_offers_1440.png`.

### P3 Verification Gate Results

| Check | Command | Measured Result | Status |
| :--- | :--- | :--- | :--- |
| Backend unit, concurrency & integration tests | `pytest -q` | `158 passed, 2 warnings` in `200.62s` (temp DB & temp QR dir; `parking.db` untouched) | PASS |
| Frontend unit tests (`TZ=America/New_York`) | `npx vitest run` | `9` files, `38` tests passed (`1.84s`) | PASS |
| Production web bundle | `npm run build` | Entry JS `47.07 kB` gzip (`131.95 kB` raw), Entry CSS `43.69 kB` gzip (`159.91 kB` raw); `0` errors | PASS |
| Contrast audit (Emerald Slate) | `node ..\scripts\check_contrast.mjs` | `38/38` pairs passed | PASS |
| Static palette token gate | `node ..\scripts\check_palette_tokens.mjs` | `0` literals outside `_tokens.scss`, `0` invalid colors in `_tokens.scss` | PASS |
| Color-literal grep (`web/src` excl. `_tokens.scss`) | PowerShell `Select-String` | `0` matches outside `_tokens.scss` | PASS |
| Playwright suites (`P1` + `P3` Proofs 1–12) | `npx playwright test e2e/p1_emerald_slate.spec.mjs e2e/p3_negotiation.spec.mjs --reporter=list` | `4 passed (3.0m)`; `25` computed Emerald Slate DOM colors, `0` Axe serious/critical, `0` overflow (`390/768/1440 px`), `0` sub-44 px targets, `0` leaked maps/ScrollTriggers/blobs/routePollers after 5 cycles, `0` unexpected console/page errors | PASS |

---

## P4 — Marketplace Analytics, Seed History, CSV Security, Legacy Move, E2E & Docs

- **CSV Formula-Injection Fix (`backend/services/analytics.py`):** Added `sanitize_csv_cell()` / `_sanitize_csv_row()` prefixing text cells starting with `=`, `+`, `-`, or `@` with a single quote (`'`) across `bookings`, `payments`, `gate_logs`, and `occupancy` CSV exports while keeping numbers and header rows untouched (`tests/test_p4_admin_and_security.py`).
- **Admin Marketplace Summary Endpoint & UI (`GET /admin/marketplace-summary?days=`):**
  - Read-only `ADMIN`-only endpoint (`401` logged out, `403` non-admin) returning `gross_rs`, `platform_fee_rs`, `owner_net_rs` (reconciling 1:1 with `payments` table `PRIVATE` settlements & `gross_rs == platform_fee_rs + owner_net_rs`), `completed_bookings`, `active_listings`, `pending_listings`, `bookings_by_listing_type`, `top_5_localities`, `negotiations` stats (`opened`, `accepted`, `rejected`, `expired`, `withdrawn`, `unavailable`, `acceptance_rate_pct`), and daily `commission_by_day` series (`docs/API_CONTRACT.md`).
  - Added `"Marketplace"` 5-card KPI row + locality/type breakdown and 2 shared-token Chart.js visualizations (`Commission by Day` stacked Owner Net + hatched Platform Fee; `Negotiations by Outcome`) with accessible `"View data"` (`tabindex="0" role="region"`) tables in `web/src/pages/adminDashboard.js` and `web/src/utils/adminCharts.js` (updated `web/e2e/p1_emerald_slate.spec.mjs` active chart expectation from `6` to `8`).
- **Seed Completed Marketplace History (`seed.py`):** Added `_seed_completed_marketplace_bookings()` creating `25` deterministic `COMPLETED` `PRIVATE` bookings weighted toward weekdays across approved listings, computed strictly via `calculate_booking_fee()` and `compute_commission()` with GRANTED `GateLog` entries and `COMPLETED` payments so owner earnings (`GET /me/earnings`) and Admin Marketplace charts are populated cleanly while preserving managed-lot metrics and the `3` P2 demo negotiations.
- **Relocation, Launcher, Fonts & Security Hygiene:**
  - Moved Streamlit UI from `frontend/` to `legacy_streamlit/` via `git mv`; updated `run_all.py` (`--legacy` points to `legacy_streamlit/app.py`, default binds `127.0.0.1:8000` with built `web/dist` instructions, preserving `--dev` and `--lan` credential warnings).
  - Switched `web/src/main.js` to Latin-only `@fontsource/inter/latin-{300..700}.css` and `@fontsource/jetbrains-mono/latin-{400..700}.css` (reduced dist CSS from `159.91 kB` / `43.69 kB` gzip down to `105.16 kB` / `15.97 kB` gzip; `18` Latin font files only).
  - Hardened `.gitignore` (covering `.env`, `*.db*`, `data/qr_codes/*`, `node_modules/`, `dist/`, Playwright outputs, caches, `debug.log`) and updated `.env.example` with loud credential replacement warning and `NEGOTIATION_SCOPE` / limit variables.
- **Consolidated E2E Suite (`npm run e2e`) & Docs:** Added `web/e2e/p4_e2e_suite.spec.mjs` exercising Journeys (a)–(e), keyboard-only traversal (`Tab`/`Enter`/`Space`/`Escape` across 9 routes/states), mobile RBAC hiding `#/admin` from non-admins, reduced motion + localhost-only offline mode, Performance API metrics, and generated fresh `docs/screenshots/web/` (`1440 px` & `390 px`) assets. Updated `README.md` (with Mermaid architecture & ER diagrams, PowerShell setup notes, demo credentials), `docs/API_CONTRACT.md`, `docs/PROJECT_REPORT.md`, `docs/VIVA_QA.md` (kept Q1–Q25 + added Q26–Q50), `docs/PPT_OUTLINE.md`, and `docs/KNOWN_ISSUES.md`.

### P4 Verification Gate Results

| Check | Command | Measured Result | Status |
| :--- | :--- | :--- | :--- |
| Backend full test suite | `pytest -v --tb=short` | `162 passed, 2 warnings` in `169.83s` (`16` modules; `125` baseline + `33` P2 + `4` P4; temp DBs only) | PASS |
| Frontend unit tests (`TZ=America/New_York`) | `npx vitest run` | `9` files, `38` tests passed (`1.56s`) | PASS |
| Production web bundle (Latin fonts) | `npm run build` | Entry JS `47.07 kB` gzip (`131.95 kB` raw); Entry CSS `15.97 kB` gzip (`105.16 kB` raw); `18` Latin-only font files; `0` errors | PASS |
| Contrast audit (Emerald Slate) | `node ..\scripts\check_contrast.mjs` | `38/38` pairs passed | PASS |
| Static palette token gate | `node ..\scripts\check_palette_tokens.mjs` | `0` literals outside `_tokens.scss`, `0` invalid colors inside `_tokens.scss` | PASS |
| Color-literal grep (`web/src` excl. `_tokens.scss`) | PowerShell `Select-String` | `0` matches outside `_tokens.scss` | PASS |
| Consolidated Playwright suite (`P1` + `P3` + `P4`) | `npm run e2e` | `7 passed (3.7m)`; `25` computed Emerald Slate colors, `0` Axe serious/critical (incl. modal & live toast), `0` overflow (`390/768/1440`), `0` sub-44 px targets, CLS `0` (`homePerf` `120/185 ms`, `adminPerf` `132/195 ms`), `0` unexpected console/page errors | PASS |

---

## P5 — Fresh-Clone Verification, Clean Teardown, Final Gate & Release

- **Fresh-Clone End-to-End Test (Temp Directory, Zero Cached Artifacts):**
  - Exported committed repo via `git archive` (no `node_modules/`, `dist/`, `parking.db`, `.env`, caches, or `qr_codes/`) into OS temp directory `smartpark-p5-clone`.
  - Executed `npm ci` (`added 74 packages in 15s`), `npm run build` (`5.32 s`, `0` errors), `Copy-Item .env.example .env`, and `python seed.py` (`616 bookings`, `521 payments`, `721 occupancy_history` rows).
  - Started `python run_all.py`, verified `/health` (`200 ok`), `/` SPA HTML (`200`), `/docs` Swagger (`200`), `/admin/analytics` (`599` trailing bookings), `/admin/marketplace-summary` (`25` completed marketplace bookings, `Rs 2,766` gross, `gross == fee + net`), complete booking -> QR `GRANTED` entry -> exit journey, then triggered clean process-tree teardown (`EXIT_CODE=0`, `PORT_8000_AFTER_STOP=FREED`, `ORPHAN_CLONE_PROCS=0`), and deleted the temp directory cleanly.
- **P5 Fixes Kept Strictly Minimal:** Added Windows `SIGBREAK` handler in `run_all.py` alongside `SIGTERM`/`KeyboardInterrupt` so targeted console-group stop signals trigger the identical tree-teardown `finally:` path safely, and aligned `_slow_load` on `expiry_vs_accept` in P2's `tests/test_v3_negotiation.py` for deterministic unlocked mutation failure detection.
- **Production Demo Database Reseeded:** Cleaned all temporary artifacts (`test_parking.db*`, `debug.log`, non-`.gitkeep` QR files) and ran `python seed.py --reset` (`617 bookings`, `522 payments`, `721 occupancy_history` rows).

### P5 Final Verification Gate Results

| Check | Command | Measured Result | Status |
| :--- | :--- | :--- | :--- |
| Backend full test suite | `pytest -q` | `162 passed, 2 warnings` in `154.24s` (`16` modules; temp DBs only) | PASS |
| Frontend unit tests (`TZ=America/New_York`) | `npx vitest run` | `9` files, `38` tests passed (`1.45s`) | PASS |
| Production web bundle (Latin fonts) | `npm run build` | Entry JS `47.07 kB` gzip (`131.95 kB` raw); Entry CSS `15.97 kB` gzip (`105.16 kB` raw); `0` errors | PASS |
| Contrast audit (Emerald Slate) | `node ..\scripts\check_contrast.mjs` | `38/38` pairs passed | PASS |
| Static palette token gate | `node ..\scripts\check_palette_tokens.mjs` | `0` literals outside `_tokens.scss`, `0` invalid colors inside `_tokens.scss` | PASS |
| Color-literal grep (`web/src` excl. `_tokens.scss`) | PowerShell `Select-String` | `0` matches outside `_tokens.scss` | PASS |
| Consolidated Playwright suite (`P1` + `P3` + `P4`) | `npm run e2e` | `7 passed (3.9m)`; `25` computed Emerald Slate colors, `0` Axe serious/critical, `0` overflow (`390/768/1440`), `0` sub-44 px targets, CLS `0`, `0` unexpected console/page errors | PASS |

- **Release:** Tagged `v3-final` (alongside `master-p5`).
