# WEB SPEC: SmartPark custom frontend (HTML + SCSS + JS + GSAP)

## 1. Goals
A polished, animated, responsive web app in the "Emerald Slate" design language (see Section 4 below, superseding Edition Blue, Green Ledger, and UI_SPEC.md section 3 tokens), talking to the existing FastAPI backend. Same features as the Streamlit app, better UX: live webcam QR scanning, smooth GSAP animation, instant UI updates without page reloads.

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

## 4. Design system (Emerald Slate — final palette superseding Edition Blue and Green Ledger)
Note: This **"Emerald Slate"** design language supersedes Edition Blue, Green Ledger, and UI_SPEC.md section 3 across the entire custom web frontend.

Allowed Colors ONLY (defined once in `web/src/styles/abstracts/_tokens.scss`; zero color literals outside `_tokens.scss`; colors mixed only with `transparent`):
- **Surfaces:** page `#F8FAFC` | card `#FFFFFF` | border `#E2E8F0` | subtle fill `#F1F5F9`
- **Light Text:** main `#0F172A` | secondary `#64748B` (only on white `#FFFFFF` or page `#F8FAFC`, never on grey fills) | secondary-strong `#475569` (on `#F1F5F9`, `#E2E8F0`, and chips)
- **Dark Surfaces:** sidebar `#101A15` | sidebar active `#153D29` | hero `#080D0B` | on-dark text `#FFFFFF` | on-dark muted `#A7B8AE` | on-dark hairline `rgba(255, 255, 255, 0.08)`
- **Brand:** accent `#16A34A` (bars, icons, large text, graphics only; never white text on `#16A34A`) | action `#15803D` (primary buttons and links on light surfaces with `#FFFFFF` text) | action-hover `#166534` | highlight `#22C55E` (only on dark surfaces, plus outlined chart points)
- **Status Triads (solid icon/border/bar | text-safe shade | soft fill):**
  - Available green: `#16A34A` | `#166534` | `#DCFCE7`
  - Occupied red: `#DC2626` | `#B91C1C` | `#FEE2E2`
  - Reserved amber: `#D97706` | `#92400E` | `#FEF3C7`
  - Online teal: `#0D9488` | `#0F766E` | `#CCFBF1`
  - Offline & Maintenance slate: `#64748B` | `#475569` | `#E2E8F0`
- **Charts:** colorway `#15803D`, `#0F172A`, `#22C55E`, `#64748B`, `#86EFAC`, `#334155`; `CAR` = `#0F172A` solid, `BIKE` = `#15803D` diagonal hatch; bright series (`#22C55E`, `#86EFAC`) on white carry a `1.5 px` `#0F172A` outline plus dash/point/hatch distinction. Never use red/amber for neutral series.

Radii, Shadows & Surface Styling:
- Radius `14 px` cards, `10 px` controls, `999 px` chips; spacing scale `4/8/12/16/24/32`; soft layered shadows using `#0F172A` at 6–10% alpha. Inter (`@fontsource`) + JetBrains Mono with tabular numerals.
- Desktop sidebar `#101A15` and mobile bottom bar/drawer share dark styling; hover `white` at 6%; ACTIVE item `#153D29` background, `3 px` `#22C55E` indicator, `#FFFFFF` text, `#22C55E` icon. Top bar `#FFFFFF` with `1 px #E2E8F0` border.
- Home Hero `#080D0B` with radial emerald glows (`#22C55E` at 14–18% top-right, `#16A34A` ~10% bottom-left), `#FFFFFF` display headline, `#A7B8AE` subtitle, `#22C55E` eyebrow, primary `#22C55E`/`#0F172A` CTA, secondary `transparent` with on-dark hairline border.
- Cards: white `#FFFFFF`, `1 px #E2E8F0` border, subtle shadow, `3 px` `#16A34A` top accent (`--kpi-bar` status color ONLY when KPI represents a status), slight hover lift.
- Buttons: primary `#15803D` (`#166534` hover) + `#FFFFFF`; secondary `#FFFFFF` + `#E2E8F0`; ghost transparent + `#15803D`; destructive outline `#B91C1C` with icon + solid `#B91C1C` (`#FFFFFF` text) confirm modal button; disabled `#F1F5F9` + `#475569`. Focus ring `2 px` `#16A34A` offset `2 px` on light, `#22C55E` on dark.
- Status badges ALWAYS pair icon + text label + color + distinct border/fill: `APPROVED`/`GRANTED` -> Available (`#DCFCE7`/`#166534` check), `PENDING` -> Reserved (`#FEF3C7`/`#92400E` dashed amber clock), `REJECTED`/`DENIED` -> Occupied (`#FEE2E2`/`#B91C1C` X), `PAUSED`/`MAINTENANCE`/`OFFLINE` -> Slate (`#E2E8F0`/`#475569` with hazard stripes on maintenance), `ONLINE`/`Negotiable` -> Teal (`#CCFBF1`/`#0F766E` wifi/tag).
- Alerts & Toasts: white `#FFFFFF` card, status left bar, icon, and visible prefix (`Success:`, `Info:`, `Warning:`, `Error:`).
- Map & Identity: OSM tiles natural; markers brand green with white ring, selected `#0F172A`; radar dark surface `#080D0B` + `#22C55E`; accuracy circle `#16A34A` low alpha; logo mark & `/favicon.svg` white `P` on `#16A34A`->`#15803D` rounded square. Lucide icons (`16/18/20/24 px`, `stroke-width="1.75"`). PDF receipts stay neutral.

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
