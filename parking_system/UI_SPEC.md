# UI SPEC: Midnight Garage design system

## 1. Goals
Make the app look like a polished modern product (smart-city / night-garage feel): consistent color system, one shared design system, tasteful animation, and zero change to behavior.

## 2. Hard constraints
- Do NOT modify backend/, vision/, tests/, seed.py or any API contract. Frontend only (frontend/, .streamlit/config.toml, README screenshots/docs).
- All 72 existing tests must still pass. Run pytest at the end of each layer with real output.
- No new Python dependencies. No JS frameworks. Animation is CSS (and inline SVG) injected with st.markdown(unsafe_allow_html=True). st.components.v1.html only if a feature truly needs JS, and say why.
- Must work offline. Web fonts (Inter, JetBrains Mono) may be loaded with a CSS @import, but the fallback stack (system-ui, Segoe UI, Roboto, monospace) must look good with no network.
- Respect `@media (prefers-reduced-motion: reduce)`: disable all non-essential animation.
- Keep every existing feature, widget key and session_state behavior working (login, booking, QR scan, payment, admin, maintenance toggle).
- Do not use emoji as the main visual language. Use inline SVG icons (simple stroke icons) or Streamlit Material icons.

## 3. Design tokens (define once as CSS variables in frontend/theme.py)
--bg-0 #060A13 page | --bg-1 #0B1220 sidebar | --surface #0F1A2E card | --surface-2 #16233B raised/hover | --border #1F2F4A
--text #E8EEF9 | --muted #8EA0BC
--brand-a #22D3EE | --brand-b #6366F1 | --brand-grad linear-gradient(135deg,#22D3EE,#6366F1)
--vacant #34D399 | --occupied #FB7185 | --reserved #FBBF24 | --maintenance #94A3B8 | --info #38BDF8
Radius: 14px cards, 10px inputs/buttons, 999px chips. Spacing scale 4/8/12/16/24/32. Shadows: soft layered, plus a colored glow for status.
Typography: Inter for UI (700 headings, 500 labels, 400 body), JetBrains Mono for numbers, IDs, timestamps and plates. Heading letter-spacing -0.02em.
Rule: green/red/amber are ONLY for status/success/error/money meaning. Brand and neutral data series use the cyan to indigo family.
Chart colorway: #22D3EE #818CF8 #34D399 #FBBF24 #FB7185 #A78BFA. CAR vs BIKE must NOT use green.
Contrast: body text on any surface must meet WCAG AA.
.streamlit/config.toml theme: base dark, primaryColor #22D3EE, backgroundColor #060A13, secondaryBackgroundColor #0B1220, textColor #E8EEF9. Keep headless/gatherUsageStats settings.

## 4. Shared module: frontend/theme.py (single source of truth)
- inject_theme(): injects all CSS once per page run (variables, fonts, base overrides, keyframes). Pages must not contain their own color literals.
- Hides Streamlit chrome (Deploy button, footer, main menu) and tidies top padding.
- Styles Streamlit natives: sidebar, buttons (primary = gradient, hover glow, press scale; secondary = ghost), inputs/selects/date/time pickers (cyan focus ring), tabs (animated underline), expanders, st.metric, st.dataframe container, alerts (success/warning/error/info with left accent bar), file uploader, camera input, download button, scrollbars, st.toast.
- Component helpers returning HTML strings or rendering directly: page_header(title, subtitle, icon_svg), kpi_card(label, value, delta, tone), status_chip(status), slot_card(label, status, sublabel), section_card(title) context manager, stat_row(items), empty_state(msg), skeleton(height), live_badge(), ticket_card(...) for QR, step_indicator(steps, current).
- plotly_template(): a registered Plotly template (transparent paper/plot bg, grid rgba(142,160,188,0.12), Inter font, colorway from section 3, hovermode "x unified", styled hover labels, rounded legend, margins tuned). Admin charts must use it, with animated transitions (transition duration ~400ms) where supported.
- BRAND_NAME constant (default "SmartPark") so the product can be renamed in one place later. A small inline SVG logo mark (parking "P" in a rounded square with the brand gradient).

## 5. Animation catalog (CSS only, subtle, 150-600 ms; infinite ones must be slow and low-intensity)
Global: page fade + 8px slide-up on first load; slow drifting radial-gradient mesh background (fixed, low opacity, pointer-events none, GPU-friendly transform/opacity only).
Sidebar: brand header with logo; active page has a gradient left bar; hover nudges item 4px.
Cards/KPIs: hover lift + border glow; KPI numbers count up on first load (CSS @property counter or similar, with a static fallback).
Live Slots: "LIVE" badge with a pulsing red dot; a soft scan-line sweeping over the camera frame; slot cards: VACANT = gentle green breathing glow, RESERVED = slow amber pulse, OCCUPIED = static with subtle car-silhouette icon, MAINTENANCE = diagonal hazard-stripe texture; hover scales 1.04.
Gate Scanner: an inline SVG barrier gate; on GRANTED the arm rotates up with a spring ease and a green ring ripples out; on DENIED the card shakes once and a red ring flashes, the arm stays down. Result text fades in.
Booking: step indicator (Choose slot > Details > Confirm > QR) with animated progress; success state draws an animated checkmark (SVG stroke-dashoffset); the QR is shown in a ticket-style card with notched edges and a laser line sweeping over the QR.
Exit/Payment: fee breakdown rows stagger-fade in; the total counts up; payment success draws a checkmark and softly pulses the receipt download button.
Admin: KPI cards stagger in; chart containers fade in; maintenance toggle shows a spinner then a toast; tables get row hover highlight and sticky headers.
Loading: use skeleton shimmer blocks instead of bare spinners where data loads.

## 6. st.fragment(run_every=2) rule (Live Slots)
The fragment re-renders every 2 s. Animations must NOT restart or flicker on each refresh, and the camera frame must not flash. The agent must TEST this in Chromium (for example by sampling element.getAnimations() startTime or comparing screenshots across refreshes) and then choose the approach that works: keep the DOM structure stable so React reuses nodes, keep entry animations OUTSIDE the fragment, use only continuous (infinite) animations inside it, and render the camera frame in a way that avoids flashing (for example an <img> with a base64 src inside a stable container, with a CSS cross-fade). Document the finding in the report.

## 7. Page redesign requirements
Home (app.py): hero with BRAND_NAME, tagline, animated gradient headline; 4 live stat tiles (free slots, occupancy %, today's bookings, camera status) fetched from the existing API with graceful fallback if the backend is down; five feature cards (one per layer) that link to their pages (st.page_link) with icons and hover effect; a "how it works" 4-step strip. Sidebar must show "Home" instead of "app", with icons and the brand header (use st.navigation/st.Page with Material icons if the installed Streamlit supports it and nothing breaks; otherwise a CSS-only solution; run_all.py must keep working unchanged).
Live Slots: header with live badge; 4 KPI cards; camera panel with a rounded frame, overlay corner brackets and the scan-line; zone grids with the new slot cards; legend as chips; "last updated" in the mono font.
Book Slot: stepper; slot picker as selectable cards showing status and booked windows (not plain list rows); form in a section card; success state per section 5; "My Bookings" as ticket cards with status chips and the QR in an expander.
Gate Scanner: two-tab layout (Camera / Upload) with a styled viewfinder frame; the SVG barrier component; result card; recent scan log as a timeline list with GRANTED/DENIED chips.
Exit and Payment: scan step, then breakdown card (itemized lines, bold animated total), then payment method tabs (UPI / Card) styled as payment cards, then success + receipt. Zero-fee exit shows a friendly "No charge, grace period" card.
Admin Dashboard: sticky filter bar, KPI strip with tone colors, charts in section cards using plotly_template (fixed CAR/BIKE colors, no green for neutral series), slot maintenance as a toggle grid with state chips, tables in tabs with styled status chips and CSV buttons. Non-admin 403 view is a tidy locked-state card.
Login/register areas: centered auth card with brand logo, clean tabs.
Responsive: usable on a 390 px phone width; columns stack; no horizontal page scroll; touch targets >= 44 px.

## 8. Acceptance criteria
U1 Done when: theme.py exists with all tokens/helpers/template; config.toml updated; sidebar branding works and shows "Home"; Streamlit chrome hidden; pytest 72/72; no color literals outside theme.py (grep proof).
U2 Done when: Home and Live Slots are redesigned; animations verified not to restart/flicker over 10 consecutive refreshes (evidence from the test in section 6); reduced-motion verified; desktop and 390 px screenshots.
U3 Done when: Book Slot and Gate Scanner redesigned; granted and denied animations both captured; stepper, ticket QR and laser line work; QR download and camera/upload paths still work.
U4 Done when: Exit/Payment and Admin redesigned; count-up and checkmark animations work; all charts use the shared template; CAR/BIKE not green; maintenance toggle still updates Live Slots; 403 view styled.
U5 Done when: full manual-style walkthrough in the browser (register, book, scan in, exit, pay, admin) passes with zero Streamlit exceptions; before/after screenshots saved to docs/screenshots/ui_v2/; README and PROJECT_REPORT screenshots updated; pytest 72/72 with real output; a short list of known UI limitations.

## 9. Working rules
Planning mode. One layer at a time: build, test, screenshot with the browser tool, report against the checklist, then STOP. Real command output only. If a design choice conflicts with a Streamlit limitation, pick the closest working option, say so in one line, and continue.