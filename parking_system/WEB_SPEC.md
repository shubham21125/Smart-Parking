# WEB SPEC: SmartPark custom frontend (HTML + SCSS + JS + GSAP)

## 1. Goals
A polished, animated, responsive web app in the "Edition Blue" design language (see Section 4 below, superseding Green Ledger and UI_SPEC.md section 3 tokens), talking to the existing FastAPI backend. Same features as the Streamlit app, better UX: live webcam QR scanning, smooth GSAP animation, instant UI updates without page reloads.

## 2. Hard constraints
- Do NOT change business rules, vision code, tests, seed logic or any API contract. The only allowed backend change: mount the built frontend as static files in backend/main.py (after all API routes) so one server serves everything. Any other backend need goes in the plan as a question.
- All 72 existing tests must still pass at the end of every layer (run pytest, show real output).
- Stack: Vite (vanilla JS, no framework), SCSS (sass), ES modules, GSAP 3 (use only plugins bundled in the gsap npm package; if one is missing, fall back to plain CSS/JS), Chart.js for charts, jsQR as a QR-decoding fallback. Nothing else without asking. No React/Vue/Tailwind/jQuery.
- Folder: parking_system/web/ (src/, public/, index.html, vite.config.js, package.json, package-lock.json). Build output web/dist/ is served by FastAPI. Dev server uses a Vite proxy to http://127.0.0.1:8000 for API routes.
- Works offline after build (no CDN). Fonts: self-host Inter and JetBrains Mono via npm packages (@fontsource) or fall back to system fonts.
- Security: never inject unescaped user data with innerHTML. Use a small safe templating helper (escape by default) or textContent. JWT kept in memory plus sessionStorage; every 401 clears it and redirects to login. Admin routes are guarded in the UI, but the server remains the authority.
- Accessibility: semantic HTML, labelled inputs, visible focus ring, keyboard navigation, aria-live for toasts and scan results, WCAG AA contrast, touch targets >= 44 px.
- Motion: respect prefers-reduced-motion using gsap.matchMedia() (reduced mode = instant state changes, no loops, no parallax).
- Performance: no layout thrash, animate only transform/opacity where possible, kill tweens and timelines on route change, pause polling when the tab is hidden or the route is left (AbortController + Page Visibility API).
- Time: backend sends UTC ISO strings. Display in DISPLAY_TZ (default Asia/Kolkata, one constant in src/config.js) with Intl.DateTimeFormat. Date/time inputs are interpreted in DISPLAY_TZ and sent to the API as UTC ISO with an explicit offset (backend rejects naive datetimes). Put this in one tested utility.
- Money: show whole rupees as "Rs 1,234". Never do fee math in the browser; display what the API returns.

## 3. Architecture
- Single-page app with a hash router (#/home, #/live, #/book, #/gate, #/exit, #/admin, #/login). Each page is a module exporting mount(container, ctx) and unmount() so listeners, polling and GSAP contexts are cleaned up (use gsap.context()).
- src/ layout: main.js, router.js, store.js (tiny pub/sub state for auth and toasts), api/ (client.js with fetch wrapper, auth header, error normalisation { status, detail }, one module per backend area), ui/ (reusable components: button, card, kpiCard, statusChip, slotCard, toast, modal, tabs, stepper, ticketCard, skeleton, emptyState, dataTable, qrScanner, barrierGate), pages/, utils/ (time.js, money.js, dom.js, escape.js), animations/ (timelines and helpers), styles/ (SCSS).
- SCSS: 7-1 style (abstracts/_tokens.scss with variables and CSS custom properties, _mixins.scss, _functions.scss; base/; layout/; components/; pages/; main.scss). BEM naming. Use CSS custom properties for colors so charts and JS can read them. No color literals outside abstracts/_tokens.scss.
- Pages are registered in one routes table so new pages (a future marketplace) plug in without touching the core.
- Backend serves web/dist at "/" via StaticFiles (html=True), mounted last. run_all.py starts the backend only (plus an optional --dev flag that also starts Vite). If web/dist is missing, run_all.py prints the exact build command (cd web && npm install && npm run build). The old Streamlit frontend stays available behind a --legacy flag until W6.
- docs/API_CONTRACT.md: generated from the real backend (endpoint, method, auth, request, response, errors). The frontend must follow it.

## 4. Design system (Edition Blue — supersedes Green Ledger and UI_SPEC.md section 3)
Note: This **"Edition Blue"** monochrome-blue editorial palette supersedes the earlier **Green Ledger** palette (and UI_SPEC.md section 3) across the entire custom web frontend.

Allowed Colors ONLY (defined once in `web/src/styles/abstracts/_tokens.scss`; zero color literals outside `_tokens.scss`):
- `mist` `#EDE8F5` | `soft` `#ADBBDA` | `slate` `#8697C4` | `mid` `#7091E6` | `blue` `#3D52A0` | `white` `#FFFFFF` | `ink` `#212D58` (darkened shade of blue, same hue) | `transparent`.
- Colors may only be mixed with `transparent` (alpha). Never mix two colors or introduce gray, black, red, amber, or green hues.

Token Mapping & Surface Feel (Shopify Editions aesthetic):
- `bg-0` = `mist` (`#EDE8F5`), `surface` = `white` (`#FFFFFF`), `surface-2` = `mist`, `border` = `soft` (`#ADBBDA`), `text` = `ink` (`#212D58`), `muted` = `blue` (`#3D52A0`, 5.99:1 on `mist`, 7.21:1 on `white`), `brand` = `blue`, `brand-hover` = `ink`, `brand-soft` = `soft`, `accent-light` = `mid` (`#7091E6`).
- Cards: rounded `18px` (`16–20 px`) radius (`10 px` controls/inputs, `999 px` chips), soft diffuse blue-tinted shadows (`rgba` of `blue` at low alpha), generous spacing `4/8/12/16/24/32`. Home hero features a `mist`-to-`soft` gradient with `ink` & `blue` text and a large Light (`Inter 300`) display headline with tight tracking. Inter for UI, JetBrains Mono for numbers, IDs, plates, and timestamps.
- Layout & Controls: Fixed solid `blue` desktop sidebar and mobile bottom tab bar with `white` text, active item as a `white` pill with `blue` text, hover as `ink` fill with `white` text, and `2 px` `white` focus ring with offset (`blue` focus ring elsewhere). Top bar `white`. Primary button solid `blue` with `white` text (hover `ink`); secondary `white` with `blue` border; ghost `transparent` with `blue` text; disabled `soft` background with `blue` text at reduced alpha. Content links `blue` and underlined. White text is allowed only on `blue` or `ink`. Destructive triggers (cancel booking, reject, delete) use an outline button with an icon paired with a confirm modal whose confirm button is solid `ink`.
- Status Without Hue (grayscale distinguishable via icon + label + border/fill):
  - `VACANT`: `white` fill, `2 px` solid `blue` border, check icon, label, gentle `mid` breathing glow.
  - `OCCUPIED`: solid `blue` fill, `white` text, car icon, label.
  - `RESERVED`: `soft` fill, dashed `blue` border, clock icon, `ink` text, label.
  - `MAINTENANCE`: `mist` fill with diagonal `slate` hazard stripes, wrench icon, `ink` text, label.
  - `GRANTED`: solid `blue` chip with check icon (`#3D52A0` / `#FFFFFF`), barrier SVG arm `blue` with `mid` ripple ring. `DENIED`: `white` chip with dashed `blue` border, X icon, bold `ink` text, barrier SVG shake + dashed `ink` ring.
  - Alerts & Toasts (`success` / `info` / `warning` / `error`): `white` background with a `6 px` left bar (`blue`, `mid`, `slate`, `ink` respectively), icon, and visible prefix (`Success:`, `Info:`, `Warning:`, `Error:`).
  - Listing & Negotiation Badges: `APPROVED` (`blue` solid + `white` + check), `PENDING` (`soft` + dashed `blue` + `ink` + clock), `REJECTED` (`white` + dashed `ink` + bold `ink` + x), `PAUSED` (`mist` + `slate` border + `ink` + pause), `Negotiable` (`mist` + `blue` border + `ink` + tag).
- Charts & Map: Chart series `blue`, `mid`, `slate`, `soft` in order (series < 3:1 vs `white` get a `1.5 px` `blue` outline) distinguished by dash, point shape, and canvas patterns (`CAR` = solid `blue`, `BIKE` = `mid` with diagonal hatch). Leaflet tiles use reduced-saturation CSS filter while markers, accuracy/radius circles, popups, tooltips, and compass radar use tokens only. `BRAND_NAME` `"SmartPark"` in `src/config.js`; logo mark & `/favicon.svg` in `blue` (`#3D52A0`) and `white` (`#FFFFFF`). Skeleton shimmer in `soft`/`mist`; ambient mesh in faint `mid` tint. PDF receipts stay neutral.

## 5. GSAP animation catalog (every animation is a function in src/animations/, reusable, and reduced-motion aware)
Global: route transition (outgoing fades and slides 12 px, incoming staggers its sections in); slow drifting gradient-mesh background (transform/opacity only); custom focus and press feedback on buttons (scale 0.97); optional magnetic hover on primary CTAs (desktop only, subtle); smooth scroll reveal with ScrollTrigger for long pages.
Home: hero timeline (logo, headline split by words/chars with a gradient sweep, subtitle, CTAs, stat tiles staggered); stat numbers tween up from 0; five feature cards stagger in on scroll and tilt slightly toward the pointer on hover; how-it-works steps draw a connecting line as they enter.
Live Slots: numbers tween from old to new value on each poll (no restart or flicker because JS controls updates); only slot cards whose status changed animate (color morph, a quick scale pop, a ring pulse); VACANT cards breathe softly, RESERVED pulse slowly (looping, low intensity, paused when offscreen); camera panel uses two stacked images with a cross-fade (preload next frame, then swap) so frames never flash; LIVE badge dot pulses; scan-line sweeps over the feed; use Flip when the grid order or filter changes.
Book Slot: stepper progress bar animates between steps; slot cards select with a spring lift; form sections slide in; on success an SVG checkmark draws itself, confetti-free; the QR ticket unfolds (clip/scale reveal), a laser line sweeps over the QR, and the ticket gets a subtle holographic gradient shift on pointer move.
Gate Scanner: viewfinder corner brackets animate; the SVG barrier gate arm rotates up on GRANTED with an elastic ease, a green ring ripples out and the result text types/fades in; on DENIED the card shakes once, a red ring flashes and the arm stays down; the scan timeline items slide in.
Exit and Payment: fee lines stagger in, the total counts up, payment method cards flip/slide between UPI and Card, success draws a checkmark and the receipt button pulses once.
Admin: KPI cards stagger and count up; Chart.js charts animate on first render and when the date filter changes; the maintenance toggle shows an inline spinner then a toast; tables fade rows in on filter change.
Toasts: slide in from the top-right with a progress bar, stack, and auto-dismiss; error toasts persist longer.
Skeleton shimmer blocks while any data is loading; never show a blank panel.

## 6. Pages and behavior (match the backend; derive exact endpoints from the code)
Home: hero, live stat tiles (free slots, occupancy %, today's bookings, camera status) with graceful offline state, five feature cards linking to pages, how-it-works strip.
Auth: login and register in a centered card with tabs; validation messages inline; after login return to the page the user wanted. Seeded admin can log in with the .env credentials.
Live Slots: KPI row (free/total, occupied, reserved, camera status), camera panel, zone grids with slot cards and status chips, legend, "last updated" in mono font. Polls the slots/status endpoints and the frame every 2 s.
Book Slot (login required): stepper (Choose slot, Details, Confirm, QR). Slot cards show status and upcoming booked windows. Details: date, start time, duration (30 min to 24 h), vehicle number, vehicle type CAR/BIKE with client-side hints but server-side authority; show server errors (409 overlap, 409 maintenance, limit of 3) as friendly inline messages. Confirmation shows the QR ticket with download. "My Bookings" lists tickets with status chips, cancel (RESERVED only) with a confirm modal, and QR in a modal.
Gate Scanner: tabs Camera and Upload. Camera tab uses getUserMedia with a live viewfinder and continuous decoding (BarcodeDetector when available, jsQR fallback), with a camera-switch button, torch toggle where supported, and graceful permission-denied and no-camera states. A decoded QR calls the entry endpoint once (debounce, lock until the result animation completes). Upload tab decodes an image file. Show the barrier animation and the exact denial reason from the server. Recent scan log from the gate-log endpoint if the API exposes one; otherwise keep a local session timeline and say so in the plan.
Exit and Payment: scan (same scanner component), then fee breakdown (itemised lines from the API), payment method (MOCK UPI / MOCK CARD with input masking and validation messages matching the backend rules), success state, PDF receipt download via an authenticated fetch to a blob. Zero-fee exit shows a "No charge, within grace period" card and skips payment.
Admin (ADMIN only): date-range filter; KPI strip; Chart.js charts (daily revenue plus bookings, hourly arrivals plus avg occupancy, weekday demand, vehicle mix, zone revenue, occupancy timeline) using the colorway; slot maintenance toggle grid; tabs for Bookings, Payments, Gate Logs with filters, sticky-header tables, status chips, pagination or virtual rows if large, and CSV download via authenticated fetch. Non-admin sees a styled locked-state card.
404 and offline pages: friendly, animated.

## 7. Quality and testing
- Unit tests with vitest for utils (time conversion, money, escape, router parsing). Keep it small.
- End-to-end smoke script with Playwright run from web/e2e/ (not added to requirements.txt; dev-only in package.json): register, login, book, scan-in via upload of the generated QR PNG, exit and pay, admin view, maintenance toggle reflected on Live Slots.
- Visual checks at 390, 768 and 1440 px, reduced-motion mode, and offline font fallback.
- Lighthouse-style sanity: no console errors, no layout shift on load, JS bundle reasonable (report size).
- No XSS: include a test that a vehicle number like <img src=x onerror=alert(1)> renders as text.

## 8. Layer acceptance criteria
W1 Done when: web/ builds with npm run build; npm run dev works with the proxy; FastAPI serves web/dist at "/" without breaking any API route; run_all.py updated (backend, --dev, --legacy); docs/API_CONTRACT.md complete; app shell (sidebar, top bar, router, toasts, auth store, API client, UI kit, GSAP setup with reduced-motion) works with placeholder pages; time/money/escape utils tested; pytest 72/72.
W2 Done when: Home and Live Slots are fully built; numbers tween on poll; only changed slot cards animate; camera panel never flashes across 20 consecutive frames (evidence); polling stops when the tab is hidden or the route changes (evidence); desktop and 390 px screenshots; reduced-motion verified.
W3 Done when: login/register/logout work with route guards; the booking flow works end to end including all server error cases shown nicely; QR ticket with laser line and download works; My Bookings with cancel works; checkmark animation captured; XSS test passes.
W4 Done when: live webcam scan (or a simulated video feed of the QR PNG as a fake camera in Playwright) grants entry exactly once; upload path works; GRANTED and DENIED animations both captured with the server's reason text; exit flow shows the fee breakdown, pays with UPI and Card, downloads the PDF; zero-fee path skips payment.
W5 Done when: admin dashboard renders all KPIs and six-plus charts from seeded data; filters and CSV downloads work; maintenance toggle updates Live Slots; non-admin and logged-out users are blocked with the styled state; tables are usable with 500+ rows.
W6 Done when: the full Playwright e2e passes; vitest passes; pytest 72/72; responsive and reduced-motion checks done; Streamlit frontend moved to legacy_streamlit/ (kept, not deleted) and removed from run_all.py defaults; README, PROJECT_REPORT, VIVA_QA, PPT_OUTLINE updated (new architecture diagram, stack, screenshots, new viva questions on SPA vs server-rendered, JWT storage, XSS handling, GSAP usage); fresh-clone test (npm install, build, python seed.py, python run_all.py) passes; known-issues list written.

## 9. Working rules
Planning mode. One layer at a time: build, run tests, verify in the browser with screenshots (and short screen recordings of key animations where the browser tool allows), report against the checklist, then STOP. Real command output only. Never claim a test passes without running it. When a choice is ambiguous, pick a sensible default, state it in one line, and continue; ask only if it changes the architecture or needs a backend change.
