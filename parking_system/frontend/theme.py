"""
theme.py — Midnight Garage design system (UI_SPEC.md).

Single source of truth for CSS design tokens, global Streamlit overrides,
inline SVG icons/logo, HTML component helpers, and the shared Plotly template.
Pages import helpers/constants from here and must define no color literals.
"""
from __future__ import annotations

import base64
import html
from contextlib import contextmanager
from typing import Any, Iterator, Sequence

import plotly.graph_objects as go
import plotly.io as pio
import streamlit as st

BRAND_NAME = "SmartPark"
PLOTLY_TEMPLATE_NAME = "midnight_garage"

# ---------------------------------------------------------------------------
# Color tokens (also mirrored as CSS custom properties in inject_theme)
# ---------------------------------------------------------------------------

PALETTE: dict[str, str] = {
    "bg_0": "#060A13",
    "bg_1": "#0B1220",
    "surface": "#0F1A2E",
    "surface_2": "#16233B",
    "border": "#1F2F4A",
    "text": "#E8EEF9",
    "muted": "#8EA0BC",
    "brand_a": "#22D3EE",
    "brand_b": "#6366F1",
    "vacant": "#34D399",
    "occupied": "#FB7185",
    "reserved": "#FBBF24",
    "maintenance": "#94A3B8",
    "info": "#38BDF8",
}

STATUS_HEX: dict[str, str] = {
    "VACANT": PALETTE["vacant"],
    "OCCUPIED": PALETTE["occupied"],
    "RESERVED": PALETTE["reserved"],
    "MAINTENANCE": PALETTE["maintenance"],
    "ACTIVE": PALETTE["brand_a"],
    "COMPLETED": PALETTE["vacant"],
    "CANCELLED": PALETTE["maintenance"],
    "EXPIRED": PALETTE["muted"],
    "GRANTED": PALETTE["vacant"],
    "DENIED": PALETTE["occupied"],
    "PAID": PALETTE["vacant"],
    "PENDING": PALETTE["reserved"],
}

CHART_COLORWAY: tuple[str, ...] = (
    "#22D3EE",
    "#818CF8",
    "#34D399",
    "#FBBF24",
    "#FB7185",
    "#A78BFA",
)

# Dedicated non-green series colors for vehicle types and neutral telemetry
VEHICLE_COLORS: dict[str, str] = {
    "CAR": "#22D3EE",
    "BIKE": "#818CF8",
}

WEEKDAY_SCALE: tuple[str, ...] = ("#16233B", "#6366F1", "#22D3EE")
ZONE_COLORS: tuple[str, ...] = ("#22D3EE", "#818CF8")
OCCUPANCY_AREA_COLORS: dict[str, str] = {
    "line": "#22D3EE",
    "fill": "rgba(34, 211, 238, 0.18)",
}

# ---------------------------------------------------------------------------
# Inline SVG Icons & Brand Logo
# ---------------------------------------------------------------------------

_ICONS: dict[str, str] = {
    "home": '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V20a1 1 0 0 0 1 1h4v-6h4v6h4a1 1 0 0 0 1-1V9.5"/>',
    "camera": '<path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/>',
    "calendar": '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    "qr": '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3m4-3v7m-7 0h3"/>',
    "card": '<rect x="2" y="5" width="20" height="14" rx="2"/><path d="M2 10h20"/>',
    "upi": '<path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/>',
    "receipt": '<path d="M4 2v20l3-2 3 2 2-2 2 2 3-2 3 2V2H4z"/><path d="M8 7h8M8 11h8M8 15h5"/>',
    "chart": '<path d="M3 3v18h18"/><path d="m7 15 4-4 4 3 5-6"/>',
    "shield": '<path d="M12 2 4 5v6c0 5.5 3.5 9.7 8 11 4.5-1.3 8-5.5 8-11V5l-8-3z"/>',
    "lock": '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    "car": '<path d="M5 17h14v-5l-2-5H7l-2 5v5z"/><circle cx="7.5" cy="17" r="1.5"/><circle cx="16.5" cy="17" r="1.5"/>',
    "check": '<circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/>',
    "x": '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6M9 9l6 6"/>',
    "wrench": '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
    "clock": '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    "log": '<path d="M9 6h11M9 12h11M9 18h11M4 6h.01M4 12h.01M4 18h.01"/>',
    "user": '<circle cx="12" cy="8" r="4"/><path d="M4 20a8 8 0 0 1 16 0"/>',
    "arrow": '<path d="M5 12h14m-6-6 6 6-6 6"/>',
}


def icon_svg(name: str, size: int = 20, color: str = "currentColor", cls: str = "") -> str:
    """Return a crisp stroke inline SVG icon."""
    body = _ICONS.get(name, _ICONS["shield"])
    class_attr = f' class="{cls}"' if cls else ""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" '
        f'viewBox="0 0 24 24" fill="none" stroke="{color}" stroke-width="2" '
        f'stroke-linecap="round" stroke-linejoin="round"{class_attr} '
        f'aria-hidden="true">{body}</svg>'
    )


def brand_logo_svg(size: int = 34) -> str:
    """Inline SVG brand mark: bold geometric 'P' inside rounded brand-gradient tile."""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" '
        f'viewBox="0 0 40 40" fill="none" aria-label="{BRAND_NAME} logo">'
        '<defs><linearGradient id="mgBrandGrad" x1="0" y1="0" x2="40" y2="40" gradientUnits="userSpaceOnUse">'
        '<stop offset="0%" stop-color="#22D3EE"/><stop offset="100%" stop-color="#6366F1"/>'
        '</linearGradient></defs>'
        '<rect x="2" y="2" width="36" height="36" rx="10" fill="url(#mgBrandGrad)"/>'
        '<path d="M15 29V11h7.2c3.9 0 6.8 2.4 6.8 6.1 0 3.7-2.9 6.1-6.8 6.1H19.4V29H15zm4.4-9.6h2.5c1.7 0 2.7-.9 2.7-2.3s-1-2.3-2.7-2.3h-2.5v4.6z" '
        'fill="#060A13"/>'
        '</svg>'
    )


def sidebar_logo_data_uri() -> str:
    """Data-URI SVG lockup suitable for st.logo()."""
    svg = (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="196" height="40" viewBox="0 0 196 40" fill="none">'
        '<defs><linearGradient id="mgLockGrad" x1="0" y1="0" x2="38" y2="38" gradientUnits="userSpaceOnUse">'
        '<stop offset="0%" stop-color="#22D3EE"/><stop offset="100%" stop-color="#6366F1"/>'
        '</linearGradient></defs>'
        '<rect x="1" y="2" width="36" height="36" rx="10" fill="url(#mgLockGrad)"/>'
        '<path d="M14 29V11h7.2c3.9 0 6.8 2.4 6.8 6.1 0 3.7-2.9 6.1-6.8 6.1H18.4V29H14zm4.4-9.6h2.5c1.7 0 2.7-.9 2.7-2.3s-1-2.3-2.7-2.3h-2.5v4.6z" '
        'fill="#060A13"/>'
        f'<text x="48" y="22" fill="#E8EEF9" font-family="Inter, system-ui, Segoe UI, sans-serif" '
        f'font-size="18" font-weight="700" letter-spacing="-0.4">{BRAND_NAME}</text>'
        '<text x="48" y="34" fill="#8EA0BC" font-family="JetBrains Mono, monospace" '
        'font-size="9" font-weight="600" letter-spacing="1.2">NIGHT GARAGE OS</text>'
        '</svg>'
    )
    encoded = base64.b64encode(svg.encode("utf-8")).decode("ascii")
    return f"data:image/svg+xml;base64,{encoded}"


def brand_icon_data_uri() -> str:
    """Square SVG data URI for collapsed sidebar st.logo icon_image."""
    encoded = base64.b64encode(brand_logo_svg(40).encode("utf-8")).decode("ascii")
    return f"data:image/svg+xml;base64,{encoded}"


def render_sidebar_brand() -> None:
    """Render sidebar brand header / st.logo plus session status pill."""
    st.logo(
        sidebar_logo_data_uri(),
        size="large",
        icon_image=brand_icon_data_uri(),
    )
    user = st.session_state.get("auth_user")
    with st.sidebar:
        if user:
            role = html.escape(str(user.get("role", "USER")))
            name = html.escape(str(user.get("name", "Driver")))
            email = html.escape(str(user.get("email", "")))
            st.markdown(
                f"""
                <div class="mg-side-user">
                    <div class="mg-side-user-top">
                        <span class="mg-side-user-name">{name}</span>
                        <span class="mg-chip mg-chip-info">{role}</span>
                    </div>
                    <div class="mg-side-user-mail">{email}</div>
                </div>
                """,
                unsafe_allow_html=True,
            )
        else:
            st.markdown(
                """
                <div class="mg-side-meta">
                    <span class="mg-node-dot" aria-hidden="true"></span>
                    <span>Local CV &amp; Gate Node</span>
                </div>
                """,
                unsafe_allow_html=True,
            )


# ---------------------------------------------------------------------------
# Global Stylesheet
# ---------------------------------------------------------------------------

_GLOBAL_CSS = """
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@400;500;600;700&display=swap');

@property --mg-num {
    syntax: '<integer>';
    initial-value: 0;
    inherits: false;
}

:root {
    --bg-0: #060A13;
    --bg-1: #0B1220;
    --surface: #0F1A2E;
    --surface-2: #16233B;
    --border: #1F2F4A;
    --text: #E8EEF9;
    --muted: #8EA0BC;
    --brand-a: #22D3EE;
    --brand-b: #6366F1;
    --brand-grad: linear-gradient(135deg, #22D3EE, #6366F1);
    --vacant: #34D399;
    --occupied: #FB7185;
    --reserved: #FBBF24;
    --maintenance: #94A3B8;
    --info: #38BDF8;

    --radius-card: 14px;
    --radius-ctrl: 10px;
    --radius-chip: 999px;

    --sp-1: 4px;
    --sp-2: 8px;
    --sp-3: 12px;
    --sp-4: 16px;
    --sp-6: 24px;
    --sp-8: 32px;

    --shadow-card: 0 10px 30px -12px rgba(2, 6, 23, 0.72), 0 1px 0 rgba(232, 238, 249, 0.04) inset;
    --shadow-lift: 0 16px 38px -12px rgba(6, 10, 19, 0.9), 0 0 24px -8px rgba(34, 211, 238, 0.25);
    --glow-vacant: 0 0 20px rgba(52, 211, 153, 0.20);
    --glow-occupied: 0 0 18px rgba(251, 113, 133, 0.18);
    --glow-reserved: 0 0 20px rgba(251, 191, 36, 0.20);
    --glow-maintenance: 0 0 12px rgba(148, 163, 184, 0.14);

    --font-sans: 'Inter', system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
    --font-mono: 'JetBrains Mono', ui-monospace, 'Cascadia Code', Consolas, monospace;
}

/* ---- Keyframes ---- */
@keyframes mgFadeSlideUp {
    from { opacity: 0; transform: translateY(8px); }
    to { opacity: 1; transform: translateY(0); }
}

@keyframes mgAmbientDrift {
    0%   { transform: translate3d(0, 0, 0) scale(1); opacity: 0.45; }
    50%  { transform: translate3d(2%, -2%, 0) scale(1.05); opacity: 0.62; }
    100% { transform: translate3d(0, 0, 0) scale(1); opacity: 0.45; }
}

@keyframes mgGradientShift {
    0%   { background-position: 0% 50%; }
    50%  { background-position: 100% 50%; }
    100% { background-position: 0% 50%; }
}

@keyframes mgPulseDot {
    0%, 100% { transform: scale(1); opacity: 1; box-shadow: 0 0 0 0 rgba(251, 113, 133, 0.55); }
    50%      { transform: scale(1.18); opacity: 0.85; box-shadow: 0 0 0 6px rgba(251, 113, 133, 0); }
}

@keyframes mgVacantBreath {
    0%, 100% { box-shadow: 0 0 0 1px rgba(52, 211, 153, 0.45), 0 0 16px rgba(52, 211, 153, 0.14); }
    50%      { box-shadow: 0 0 0 1px rgba(52, 211, 153, 0.78), 0 0 24px rgba(52, 211, 153, 0.28); }
}

@keyframes mgReservedPulse {
    0%, 100% { box-shadow: 0 0 0 1px rgba(251, 191, 36, 0.48), 0 0 14px rgba(251, 191, 36, 0.12); }
    50%      { box-shadow: 0 0 0 1px rgba(251, 191, 36, 0.85), 0 0 24px rgba(251, 191, 36, 0.28); }
}

@keyframes mgScanSweep {
    0%   { transform: translateY(-100%); opacity: 0; }
    15%  { opacity: 0.9; }
    85%  { opacity: 0.9; }
    100% { transform: translateY(520%); opacity: 0; }
}

@keyframes mgQrLaser {
    0%, 100% { top: 8%; opacity: 0.85; }
    50%      { top: 88%; opacity: 1; }
}

@keyframes mgShimmer {
    0%   { background-position: 200% 0; }
    100% { background-position: -200% 0; }
}

@keyframes mgGateRaise {
    0%   { transform: rotate(0deg); }
    65%  { transform: rotate(-76deg); }
    85%  { transform: rotate(-68deg); }
    100% { transform: rotate(-72deg); }
}

@keyframes mgGateShake {
    0%, 100% { transform: translateX(0); }
    20%      { transform: translateX(-6px); }
    40%      { transform: translateX(5px); }
    60%      { transform: translateX(-4px); }
    80%      { transform: translateX(3px); }
}

@keyframes mgRingGreen {
    0%   { transform: scale(0.75); opacity: 0.85; }
    100% { transform: scale(1.65); opacity: 0; }
}

@keyframes mgRingRed {
    0%   { transform: scale(0.85); opacity: 0.95; }
    100% { transform: scale(1.55); opacity: 0; }
}

@keyframes mgCheckStroke {
    from { stroke-dashoffset: 100; }
    to   { stroke-dashoffset: 0; }
}

@keyframes mgButtonPulse {
    0%, 100% { box-shadow: 0 0 0 0 rgba(34, 211, 238, 0.45); }
    50%      { box-shadow: 0 0 0 8px rgba(34, 211, 238, 0); }
}

/* ---- Global canvas & typography ---- */
html, body, .stApp {
    background-color: var(--bg-0) !important;
    color: var(--text) !important;
    font-family: var(--font-sans) !important;
}

.stApp {
    overflow-x: hidden;
}

.mg-ambient-bg {
    position: fixed;
    inset: -12% -8% -8% -8%;
    z-index: 0;
    pointer-events: none;
    background:
        radial-gradient(640px 420px at 14% 10%, rgba(34, 211, 238, 0.11), transparent 70%),
        radial-gradient(680px 460px at 86% 18%, rgba(99, 102, 241, 0.11), transparent 72%),
        radial-gradient(520px 380px at 52% 92%, rgba(56, 189, 248, 0.06), transparent 70%);
    animation: mgAmbientDrift 28s ease-in-out infinite;
    will-change: transform, opacity;
}

[data-testid="stAppViewContainer"] > .main,
[data-testid="stMain"] {
    position: relative;
    z-index: 1;
}

.block-container,
[data-testid="stMainBlockContainer"] {
    padding-top: 1.35rem !important;
    padding-bottom: 2.5rem !important;
    max-width: 1380px;
}

h1, h2, h3, h4, .stMarkdown h1, .stMarkdown h2, .stMarkdown h3 {
    font-family: var(--font-sans) !important;
    font-weight: 700 !important;
    letter-spacing: -0.02em !important;
    color: var(--text) !important;
}

p, li, span, label, div {
    font-family: var(--font-sans);
}

code, pre, [data-testid="stMetricValue"], .mg-mono {
    font-family: var(--font-mono) !important;
}

/* ---- Hide Streamlit chrome without hiding mobile drawer button ---- */
.stDeployButton,
[data-testid="stAppDeployButton"],
#MainMenu,
footer,
[data-testid="stFooter"],
[data-testid="stToolbarActionButton"],
[data-testid="stHeaderActionElements"] {
    display: none !important;
}

header[data-testid="stHeader"] {
    background: transparent !important;
    backdrop-filter: none !important;
}

/* ---- Sidebar styling ---- */
section[data-testid="stSidebar"] {
    background-color: var(--bg-1) !important;
    border-right: 1px solid var(--border) !important;
}

[data-testid="stSidebarHeader"] {
    padding: var(--sp-4) var(--sp-4) var(--sp-2) var(--sp-4) !important;
    border-bottom: 1px solid rgba(31, 47, 74, 0.65);
    margin-bottom: var(--sp-2);
}

[data-testid="stLogo"] {
    max-height: 40px !important;
    height: auto !important;
}

[data-testid="stSidebarNav"] {
    padding-top: var(--sp-2) !important;
}

[data-testid="stSidebarNav"] a,
[data-testid="stSidebarNavLink"] {
    position: relative;
    min-height: 44px !important;
    border-radius: var(--radius-ctrl) !important;
    margin: 3px var(--sp-2) !important;
    padding: 8px 12px !important;
    color: var(--muted) !important;
    font-weight: 500 !important;
    transition: transform 180ms ease, background-color 180ms ease, color 180ms ease !important;
}

[data-testid="stSidebarNav"] a:hover,
[data-testid="stSidebarNavLink"]:hover {
    background: var(--surface) !important;
    color: var(--text) !important;
    transform: translateX(4px);
}

[data-testid="stSidebarNav"] a[aria-current="page"],
[data-testid="stSidebarNavLink"][aria-current="page"] {
    background: linear-gradient(90deg, rgba(34, 211, 238, 0.14), rgba(99, 102, 241, 0.08)) !important;
    color: var(--text) !important;
    font-weight: 600 !important;
}

[data-testid="stSidebarNav"] a[aria-current="page"]::before,
[data-testid="stSidebarNavLink"][aria-current="page"]::before {
    content: "";
    position: absolute;
    left: 0;
    top: 8px;
    bottom: 8px;
    width: 3px;
    border-radius: 0 3px 3px 0;
    background: var(--brand-grad);
}

.mg-side-user, .mg-side-meta {
    margin: var(--sp-3) var(--sp-1) 0;
    padding: var(--sp-3);
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-ctrl);
}

.mg-side-user-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}

.mg-side-user-name {
    font-size: 0.88rem;
    font-weight: 600;
    color: var(--text);
}

.mg-side-user-mail {
    font-family: var(--font-mono);
    font-size: 0.74rem;
    color: var(--muted);
    margin-top: 4px;
    overflow: hidden;
    text-overflow: ellipsis;
}

.mg-side-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 0.78rem;
    color: var(--muted);
}

.mg-node-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--brand-a);
    box-shadow: 0 0 8px rgba(34, 211, 238, 0.55);
    display: inline-block;
    flex-shrink: 0;
}

/* ---- Buttons ---- */
.stButton > button,
.stFormSubmitButton > button,
.stDownloadButton > button {
    min-height: 44px !important;
    border-radius: var(--radius-ctrl) !important;
    font-weight: 600 !important;
    letter-spacing: -0.01em;
    transition: transform 140ms ease, box-shadow 200ms ease, border-color 180ms ease, background 180ms ease !important;
}

.stButton > button[kind="primary"],
.stFormSubmitButton > button[kind="primary"],
.stFormSubmitButton > button[kind="primaryFormSubmit"],
.stDownloadButton > button[kind="primary"] {
    background: var(--brand-grad) !important;
    color: var(--bg-0) !important;
    border: none !important;
    box-shadow: 0 6px 20px -6px rgba(34, 211, 238, 0.45) !important;
}

.stButton > button[kind="primary"]:hover,
.stFormSubmitButton > button[kind="primary"]:hover,
.stFormSubmitButton > button[kind="primaryFormSubmit"]:hover,
.stDownloadButton > button[kind="primary"]:hover {
    transform: translateY(-1px);
    box-shadow: 0 10px 26px -6px rgba(34, 211, 238, 0.68), 0 0 0 1px rgba(232, 238, 249, 0.16) !important;
}

.stButton > button[kind="secondary"],
.stDownloadButton > button[kind="secondary"],
.stButton > button:not([kind="primary"]) {
    background: var(--surface) !important;
    color: var(--text) !important;
    border: 1px solid var(--border) !important;
}

.stButton > button[kind="secondary"]:hover,
.stDownloadButton > button[kind="secondary"]:hover,
.stButton > button:not([kind="primary"]):hover {
    background: var(--surface-2) !important;
    border-color: var(--brand-a) !important;
    box-shadow: 0 0 0 1px rgba(34, 211, 238, 0.25) !important;
}

.stButton > button:active,
.stFormSubmitButton > button:active,
.stDownloadButton > button:active {
    transform: scale(0.98) !important;
}

/* ---- Inputs, Selects, Date/Time Pickers ---- */
[data-testid="stTextInput"] input,
[data-testid="stNumberInput"] input,
[data-testid="stTextArea"] textarea,
[data-testid="stDateInput"] input,
[data-testid="stDateInput"] [role="group"],
[data-testid="stTimeInput"] [role="group"],
[data-baseweb="select"] > div {
    background-color: var(--surface) !important;
    border: 1px solid var(--border) !important;
    border-radius: var(--radius-ctrl) !important;
    color: var(--text) !important;
    min-height: 44px;
    transition: border-color 160ms ease, box-shadow 160ms ease !important;
}

[data-testid="stTextInput"] input:focus,
[data-testid="stNumberInput"] input:focus,
[data-testid="stTextArea"] textarea:focus,
[data-baseweb="select"] > div:focus-within,
[data-testid="stTimeInput"] [role="group"]:focus-within,
[data-testid="stDateInput"] [role="group"]:focus-within {
    border-color: var(--brand-a) !important;
    box-shadow: 0 0 0 3px rgba(34, 211, 238, 0.22) !important;
}

[data-baseweb="popover"],
ul[role="listbox"] {
    background-color: var(--surface-2) !important;
    border: 1px solid var(--border) !important;
    border-radius: var(--radius-ctrl) !important;
}

/* ---- Tabs ---- */
[data-baseweb="tab-list"] {
    gap: 8px;
    border-bottom: 1px solid var(--border) !important;
}

button[role="tab"] {
    min-height: 44px !important;
    color: var(--muted) !important;
    font-weight: 500 !important;
    padding: 8px 14px !important;
    transition: color 180ms ease !important;
}

button[role="tab"][aria-selected="true"] {
    color: var(--text) !important;
    font-weight: 600 !important;
}

[data-baseweb="tab-highlight"] {
    background: var(--brand-grad) !important;
    height: 3px !important;
    border-radius: 3px 3px 0 0;
    transition: transform 240ms cubic-bezier(0.22, 1, 0.36, 1), width 240ms cubic-bezier(0.22, 1, 0.36, 1) !important;
}

/* ---- Containers / Section Cards / Expanders ---- */
[data-testid="stVerticalBlockBorderWrapper"] {
    background: var(--surface) !important;
    border: 1px solid var(--border) !important;
    border-radius: var(--radius-card) !important;
    box-shadow: var(--shadow-card);
    padding: var(--sp-4) !important;
}

[data-testid="stExpander"] details {
    background: var(--surface) !important;
    border: 1px solid var(--border) !important;
    border-radius: var(--radius-card) !important;
}

[data-testid="stExpander"] summary {
    min-height: 44px;
    color: var(--text) !important;
    font-weight: 500;
}

/* ---- Native st.metric ---- */
[data-testid="stMetric"] {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 14px 16px;
    box-shadow: var(--shadow-card);
    transition: transform 180ms ease, border-color 180ms ease, box-shadow 180ms ease;
}

[data-testid="stMetric"]:hover {
    transform: translateY(-2px);
    border-color: rgba(34, 211, 238, 0.45);
    box-shadow: var(--shadow-lift);
}

[data-testid="stMetricLabel"] {
    color: var(--muted) !important;
    font-size: 0.82rem !important;
    font-weight: 500 !important;
}

[data-testid="stMetricValue"] {
    color: var(--text) !important;
    font-weight: 700 !important;
    letter-spacing: -0.02em;
}

/* ---- Alerts with left accent bar ---- */
[data-testid="stAlert"] {
    background: var(--surface) !important;
    border: 1px solid var(--border) !important;
    border-radius: var(--radius-ctrl) !important;
    color: var(--text) !important;
}

[data-testid="stNotificationContentSuccess"],
[data-baseweb="notification"][kind="positive"] {
    border-left: 4px solid var(--vacant) !important;
}

[data-testid="stNotificationContentError"],
[data-baseweb="notification"][kind="negative"] {
    border-left: 4px solid var(--occupied) !important;
}

[data-testid="stNotificationContentWarning"],
[data-baseweb="notification"][kind="warning"] {
    border-left: 4px solid var(--reserved) !important;
}

[data-testid="stNotificationContentInfo"],
[data-baseweb="notification"][kind="info"] {
    border-left: 4px solid var(--info) !important;
}

/* ---- File Uploader, Camera Input, DataFrame, Toast ---- */
[data-testid="stFileUploaderDropzone"] {
    background: var(--surface) !important;
    border: 1.5px dashed rgba(34, 211, 238, 0.45) !important;
    border-radius: var(--radius-card) !important;
    padding: var(--sp-4) !important;
    transition: border-color 180ms ease, background 180ms ease;
}

[data-testid="stFileUploaderDropzone"]:hover {
    background: var(--surface-2) !important;
    border-color: var(--brand-a) !important;
}

[data-testid="stCameraInput"] > div {
    background: var(--surface) !important;
    border: 1px solid var(--border) !important;
    border-radius: var(--radius-card) !important;
    overflow: hidden;
}

[data-testid="stDataFrame"] {
    border: 1px solid var(--border) !important;
    border-radius: var(--radius-card) !important;
    overflow: hidden;
    background: var(--surface) !important;
}

[data-testid="stToast"] {
    background: var(--surface-2) !important;
    border: 1px solid var(--brand-a) !important;
    border-radius: var(--radius-ctrl) !important;
    color: var(--text) !important;
    box-shadow: var(--shadow-lift) !important;
}

/* ---- Page links (nav pills / cards) ---- */
[data-testid="stPageLink-NavLink"] {
    min-height: 44px !important;
    border-radius: var(--radius-ctrl) !important;
    border: 1px solid var(--border) !important;
    background: var(--surface-2) !important;
    padding: 8px 14px !important;
    transition: transform 160ms ease, border-color 180ms ease, box-shadow 180ms ease !important;
}

[data-testid="stPageLink-NavLink"]:hover {
    transform: translateY(-2px);
    border-color: var(--brand-a) !important;
    box-shadow: var(--shadow-lift);
}

/* ---- Scrollbars ---- */
::-webkit-scrollbar {
    width: 8px;
    height: 8px;
}
::-webkit-scrollbar-track {
    background: var(--bg-0);
}
::-webkit-scrollbar-thumb {
    background: var(--border);
    border-radius: 999px;
}
::-webkit-scrollbar-thumb:hover {
    background: var(--muted);
}

/* ---- Reusable Component Classes ---- */
.mg-page-enter {
    animation: mgFadeSlideUp 380ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.mg-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--sp-4);
    padding: 18px 22px;
    background: linear-gradient(135deg, rgba(15, 26, 46, 0.92), rgba(22, 35, 59, 0.78));
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    box-shadow: var(--shadow-card);
    margin-bottom: var(--sp-4);
}

.mg-header-left {
    display: flex;
    align-items: center;
    gap: 14px;
}

.mg-header-icon {
    width: 44px;
    height: 44px;
    border-radius: 12px;
    background: linear-gradient(135deg, rgba(34, 211, 238, 0.18), rgba(99, 102, 241, 0.22));
    border: 1px solid rgba(34, 211, 238, 0.35);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--brand-a);
    flex-shrink: 0;
}

.mg-header-title {
    margin: 0 !important;
    font-size: 1.55rem !important;
    line-height: 1.2 !important;
    font-weight: 700 !important;
    letter-spacing: -0.02em !important;
    color: var(--text) !important;
}

.mg-header-sub {
    margin: 4px 0 0 0;
    color: var(--muted);
    font-size: 0.9rem;
}

.mg-hero-gradient {
    background: linear-gradient(90deg, #E8EEF9 0%, #22D3EE 45%, #818CF8 85%, #E8EEF9 100%);
    background-size: 220% auto;
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent !important;
    animation: mgGradientShift 8s ease infinite;
}

.mg-kpi {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 16px 18px;
    box-shadow: var(--shadow-card);
    transition: transform 180ms ease, border-color 180ms ease, box-shadow 180ms ease;
    position: relative;
    overflow: hidden;
}

.mg-kpi::before {
    content: "";
    position: absolute;
    left: 0;
    top: 0;
    right: 0;
    height: 2px;
    background: var(--tone-color, var(--brand-a));
    opacity: 0.85;
}

.mg-kpi:hover {
    transform: translateY(-2px);
    border-color: var(--tone-color, var(--brand-a));
    box-shadow: var(--shadow-lift);
}

.mg-kpi-enter {
    animation: mgFadeSlideUp 400ms cubic-bezier(0.22, 1, 0.36, 1) both;
}

.mg-kpi-label {
    font-size: 0.78rem;
    font-weight: 500;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--muted);
}

.mg-kpi-value {
    font-family: var(--font-mono);
    font-size: 1.65rem;
    font-weight: 700;
    color: var(--text);
    margin-top: 6px;
    line-height: 1.15;
}

.mg-kpi-delta {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 8px;
    padding: 2px 9px;
    border-radius: var(--radius-chip);
    font-size: 0.75rem;
    font-family: var(--font-mono);
    background: rgba(56, 189, 248, 0.12);
    color: var(--tone-color, var(--info));
    border: 1px solid rgba(56, 189, 248, 0.25);
}

.mg-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: var(--radius-chip);
    font-family: var(--font-mono);
    font-size: 0.72rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    border: 1px solid var(--border);
    white-space: nowrap;
}

.mg-chip-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: currentColor;
}

.mg-chip-vacant, .mg-chip-completed, .mg-chip-granted, .mg-chip-paid {
    color: var(--vacant);
    background: rgba(52, 211, 153, 0.12);
    border-color: rgba(52, 211, 153, 0.38);
}

.mg-chip-occupied, .mg-chip-denied {
    color: var(--occupied);
    background: rgba(251, 113, 133, 0.12);
    border-color: rgba(251, 113, 133, 0.38);
}

.mg-chip-reserved, .mg-chip-pending {
    color: var(--reserved);
    background: rgba(251, 191, 36, 0.12);
    border-color: rgba(251, 191, 36, 0.38);
}

.mg-chip-maintenance, .mg-chip-cancelled, .mg-chip-expired {
    color: var(--maintenance);
    background: rgba(148, 163, 184, 0.12);
    border-color: rgba(148, 163, 184, 0.32);
}

.mg-chip-active, .mg-chip-info {
    color: var(--brand-a);
    background: rgba(34, 211, 238, 0.12);
    border-color: rgba(34, 211, 238, 0.35);
}

.mg-live-badge {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 6px 14px;
    border-radius: var(--radius-chip);
    background: rgba(251, 113, 133, 0.12);
    border: 1px solid rgba(251, 113, 133, 0.42);
    color: var(--text);
    font-family: var(--font-mono);
    font-size: 0.78rem;
    font-weight: 700;
    letter-spacing: 0.08em;
}

.mg-live-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--occupied);
    display: inline-block;
    animation: mgPulseDot 1.8s ease-in-out infinite;
}

.mg-live-dot-ok {
    background: var(--vacant);
}

/* ---- Slot Cards ---- */
.mg-slot-grid {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
    gap: 10px;
    margin-bottom: var(--sp-3);
}

.mg-slot {
    position: relative;
    border-radius: var(--radius-ctrl);
    padding: 12px 8px;
    text-align: center;
    border: 1px solid var(--border);
    background: var(--surface);
    transition: transform 180ms ease, border-color 180ms ease;
    overflow: hidden;
}

.mg-slot:hover {
    transform: scale(1.04);
    z-index: 2;
}

.mg-slot-vacant {
    border-color: rgba(52, 211, 153, 0.55);
    background: rgba(52, 211, 153, 0.08);
    animation: mgVacantBreath 3.2s ease-in-out infinite;
}

.mg-slot-reserved {
    border-color: rgba(251, 191, 36, 0.58);
    background: rgba(251, 191, 36, 0.08);
    animation: mgReservedPulse 2.8s ease-in-out infinite;
}

.mg-slot-occupied {
    border-color: rgba(251, 113, 133, 0.58);
    background: rgba(251, 113, 133, 0.09);
    box-shadow: var(--glow-occupied);
}

.mg-slot-maintenance {
    border-color: rgba(148, 163, 184, 0.45);
    background: repeating-linear-gradient(
        -45deg,
        rgba(15, 26, 46, 0.95),
        rgba(15, 26, 46, 0.95) 8px,
        rgba(148, 163, 184, 0.10) 8px,
        rgba(148, 163, 184, 0.10) 16px
    );
}

.mg-slot-label {
    font-family: var(--font-mono);
    font-weight: 700;
    font-size: 1.05rem;
    color: var(--text);
}

.mg-slot-status {
    font-family: var(--font-mono);
    font-size: 0.66rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    margin-top: 3px;
}

.mg-slot-sub {
    font-size: 0.68rem;
    color: var(--muted);
    margin-top: 3px;
}

/* ---- Camera shell + scan line ---- */
.mg-cam-shell {
    position: relative;
    border-radius: var(--radius-card);
    border: 1px solid var(--border);
    background: var(--bg-0);
    overflow: hidden;
    aspect-ratio: 4 / 3;
    box-shadow: var(--shadow-card);
}

.mg-cam-shell img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
}

.mg-cam-scanline {
    position: absolute;
    left: 0;
    right: 0;
    height: 20%;
    top: 0;
    pointer-events: none;
    background: linear-gradient(180deg, transparent, rgba(34, 211, 238, 0.16), rgba(34, 211, 238, 0.45), transparent);
    animation: mgScanSweep 3.8s linear infinite;
}

.mg-cam-bracket {
    position: absolute;
    width: 22px;
    height: 22px;
    border-color: var(--brand-a);
    border-style: solid;
    pointer-events: none;
    opacity: 0.85;
}
.mg-cb-tl { top: 10px; left: 10px; border-width: 2px 0 0 2px; border-radius: 4px 0 0 0; }
.mg-cb-tr { top: 10px; right: 10px; border-width: 2px 2px 0 0; border-radius: 0 4px 0 0; }
.mg-cb-bl { bottom: 10px; left: 10px; border-width: 0 0 2px 2px; border-radius: 0 0 0 4px; }
.mg-cb-br { bottom: 10px; right: 10px; border-width: 0 2px 2px 0; border-radius: 0 0 4px 0; }

/* ---- Stepper ---- */
.mg-stepper {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 10px;
    margin-bottom: var(--sp-4);
}

.mg-step {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-ctrl);
    padding: 10px 12px;
    display: flex;
    align-items: center;
    gap: 10px;
    position: relative;
}

.mg-step-done {
    border-color: rgba(52, 211, 153, 0.5);
    background: rgba(52, 211, 153, 0.08);
}

.mg-step-active {
    border-color: var(--brand-a);
    background: linear-gradient(135deg, rgba(34, 211, 238, 0.14), rgba(99, 102, 241, 0.12));
    box-shadow: 0 0 18px -6px rgba(34, 211, 238, 0.45);
}

.mg-step-num {
    width: 26px;
    height: 26px;
    border-radius: 50%;
    font-family: var(--font-mono);
    font-size: 0.78rem;
    font-weight: 700;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--surface-2);
    color: var(--muted);
    flex-shrink: 0;
}

.mg-step-active .mg-step-num {
    background: var(--brand-grad);
    color: var(--bg-0);
}

.mg-step-done .mg-step-num {
    background: var(--vacant);
    color: var(--bg-0);
}

.mg-step-label {
    font-size: 0.84rem;
    font-weight: 600;
    color: var(--text);
}

/* ---- Notched Ticket Card & Laser ---- */
.mg-ticket {
    position: relative;
    background: linear-gradient(160deg, var(--surface), var(--surface-2));
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 18px 20px;
    box-shadow: var(--shadow-card);
    overflow: hidden;
}

.mg-ticket::before,
.mg-ticket::after {
    content: "";
    position: absolute;
    top: 50%;
    width: 18px;
    height: 18px;
    border-radius: 50%;
    background: var(--bg-0);
    border: 1px solid var(--border);
    transform: translateY(-50%);
}

.mg-ticket::before { left: -10px; }
.mg-ticket::after  { right: -10px; }

.mg-qr-stage {
    position: relative;
    display: inline-block;
    padding: 10px;
    border-radius: 12px;
    background: #FFFFFF;
    overflow: hidden;
}

.mg-qr-stage img {
    display: block;
    border-radius: 4px;
}

.mg-qr-laser {
    position: absolute;
    left: 6%;
    right: 6%;
    height: 2px;
    background: linear-gradient(90deg, transparent, var(--brand-a), var(--brand-b), transparent);
    box-shadow: 0 0 10px var(--brand-a);
    animation: mgQrLaser 2.6s ease-in-out infinite;
    pointer-events: none;
}

/* ---- Gate SVG Barrier ---- */
.mg-gate-box {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    padding: 18px 22px;
    display: flex;
    align-items: center;
    gap: 20px;
    margin-bottom: var(--sp-4);
}

.mg-gate-open {
    border-color: var(--vacant);
    background: rgba(52, 211, 153, 0.08);
    box-shadow: var(--glow-vacant);
}

.mg-gate-denied {
    border-color: var(--occupied);
    background: rgba(251, 113, 133, 0.09);
    box-shadow: var(--glow-occupied);
    animation: mgGateShake 420ms ease;
}

.mg-arm-open {
    transform-origin: 26px 52px;
    animation: mgGateRaise 550ms cubic-bezier(0.22, 1.28, 0.36, 1) forwards;
}

.mg-ring-green {
    transform-origin: center;
    animation: mgRingGreen 700ms ease-out forwards;
}

.mg-ring-red {
    transform-origin: center;
    animation: mgRingRed 550ms ease-out forwards;
}

.mg-check-path {
    stroke-dasharray: 100;
    stroke-dashoffset: 100;
    animation: mgCheckStroke 480ms ease-out forwards;
}

/* ---- Custom HTML Table (sticky header, hover, status chips) ---- */
.mg-table-wrap {
    max-height: 430px;
    overflow: auto;
    border: 1px solid var(--border);
    border-radius: var(--radius-card);
    background: var(--surface);
}

.mg-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 0.84rem;
}

.mg-table thead th {
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--surface-2);
    color: var(--muted);
    font-size: 0.74rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.05em;
    text-align: left;
    padding: 10px 12px;
    border-bottom: 1px solid var(--border);
    white-space: nowrap;
}

.mg-table tbody td {
    padding: 9px 12px;
    border-bottom: 1px solid rgba(31, 47, 74, 0.55);
    color: var(--text);
    white-space: nowrap;
}

.mg-table tbody tr:hover {
    background: rgba(34, 211, 238, 0.06);
}

/* ---- Stat Row, Empty State, Skeleton, Section Title ---- */
.mg-stat-row {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin: 8px 0;
}

.mg-stat-pill {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: var(--radius-ctrl);
    padding: 8px 12px;
    font-size: 0.8rem;
    color: var(--muted);
}

.mg-stat-pill strong {
    color: var(--text);
    font-family: var(--font-mono);
    margin-left: 6px;
}

.mg-empty {
    background: var(--surface);
    border: 1px dashed var(--border);
    border-radius: var(--radius-card);
    padding: 28px 20px;
    text-align: center;
    color: var(--muted);
}

.mg-skeleton {
    border-radius: var(--radius-card);
    border: 1px solid var(--border);
    background: linear-gradient(90deg, var(--surface) 25%, var(--surface-2) 50%, var(--surface) 75%);
    background-size: 200% 100%;
    animation: mgShimmer 1.6s infinite linear;
}

.mg-section-title {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 1.05rem;
    font-weight: 700;
    color: var(--text);
    margin-bottom: 10px;
}

.mg-pulse-btn .stDownloadButton > button {
    animation: mgButtonPulse 2.4s ease-in-out infinite;
}

/* ---- Responsive (<= 768px / 390px mobile) ---- */
@media (max-width: 768px) {
    .block-container,
    [data-testid="stMainBlockContainer"] {
        padding: 0.85rem 0.75rem 2rem !important;
    }

    [data-testid="stHorizontalBlock"] {
        flex-direction: column !important;
        gap: 0.75rem !important;
    }

    [data-testid="column"] {
        width: 100% !important;
        flex: 1 1 100% !important;
    }

    .mg-slot-grid {
        grid-template-columns: repeat(3, minmax(0, 1fr));
    }

    .mg-stepper {
        grid-template-columns: repeat(2, minmax(0, 1fr));
    }

    .mg-header {
        flex-direction: column;
        align-items: flex-start;
    }

    .mg-gate-box {
        flex-direction: column;
        align-items: flex-start;
    }
}

/* ---- Reduced Motion Compliance ---- */
@media (prefers-reduced-motion: reduce) {
    *, *::before, *::after {
        animation: none !important;
        transition: none !important;
    }
}
"""


def _can_inject_this_run() -> bool:
    """Avoid injecting duplicate style tags within a single Streamlit script run."""
    try:
        from streamlit.runtime.scriptrunner_utils.script_run_context import get_script_run_ctx

        ctx = get_script_run_ctx()
        if ctx is None:
            return True
        run_token = id(ctx.cursors)
        if getattr(ctx, "_mg_theme_run_token", None) == run_token:
            return False
        setattr(ctx, "_mg_theme_run_token", run_token)
        return True
    except Exception:
        return True


def inject_theme() -> None:
    """Inject Midnight Garage design tokens, fonts, and component CSS once per run."""
    if not _can_inject_this_run():
        return
    st.markdown(
        f'<style id="mg-theme-css">{_GLOBAL_CSS}</style>'
        '<div class="mg-ambient-bg" aria-hidden="true"></div>',
        unsafe_allow_html=True,
    )


# ---------------------------------------------------------------------------
# UI Component Helpers
# ---------------------------------------------------------------------------

def status_chip(status: str) -> str:
    """Return a styled pill HTML string for any parking/booking/gate/payment status."""
    key = str(status or "INFO").strip().upper()
    cls_suffix = key.lower()
    valid = {
        "vacant", "occupied", "reserved", "maintenance",
        "active", "completed", "cancelled", "expired",
        "granted", "denied", "paid", "pending",
    }
    cls = f"mg-chip-{cls_suffix}" if cls_suffix in valid else "mg-chip-info"
    return (
        f'<span class="mg-chip {cls}">'
        f'<span class="mg-chip-dot" aria-hidden="true"></span>'
        f'{html.escape(key)}</span>'
    )


def live_badge(label: str = "LIVE", online: bool = True) -> str:
    """Return a pulsing LIVE badge HTML pill."""
    dot_cls = "mg-live-dot" if online else "mg-live-dot"
    text_state = html.escape(label if online else "OFFLINE")
    return (
        f'<span class="mg-live-badge">'
        f'<span class="{dot_cls}" aria-hidden="true"></span>'
        f'<span>{text_state}</span></span>'
    )


def page_header(
    title: str,
    subtitle: str = "",
    icon_svg: str = "",
    right_html: str = "",
) -> None:
    """Render a consistent framed page header outside auto-refreshing fragments."""
    icon_block = (
        f'<div class="mg-header-icon">{icon_svg or icon_svg_default()}</div>'
    )
    sub_block = f'<p class="mg-header-sub">{html.escape(subtitle)}</p>' if subtitle else ""
    right_block = f'<div>{right_html}</div>' if right_html else ""
    st.markdown(
        f"""
        <div class="mg-header mg-page-enter">
            <div class="mg-header-left">
                {icon_block}
                <div>
                    <h1 class="mg-header-title">{html.escape(title)}</h1>
                    {sub_block}
                </div>
            </div>
            {right_block}
        </div>
        """,
        unsafe_allow_html=True,
    )


def icon_svg_default() -> str:
    return icon_svg("shield", size=22, color=PALETTE["brand_a"])


def kpi_card(
    label: str,
    value: Any,
    delta: str | None = None,
    tone: str = "info",
    index: int = 0,
    inside_fragment: bool = False,
) -> str:
    """Return a styled KPI card HTML block with tone indicator and optional delta."""
    tone_map = {
        "brand": PALETTE["brand_a"],
        "indigo": PALETTE["brand_b"],
        "vacant": PALETTE["vacant"],
        "occupied": PALETTE["occupied"],
        "reserved": PALETTE["reserved"],
        "maintenance": PALETTE["maintenance"],
        "info": PALETTE["info"],
    }
    tone_color = tone_map.get(tone, PALETTE["info"])
    anim_cls = "" if inside_fragment else " mg-kpi-enter"
    delay_style = "" if inside_fragment else f" animation-delay: {index * 55}ms;"
    delta_html = (
        f'<div class="mg-kpi-delta" style="--tone-color:{tone_color};">{html.escape(delta)}</div>'
        if delta
        else ""
    )
    return (
        f'<div class="mg-kpi{anim_cls}" style="--tone-color:{tone_color};{delay_style}">'
        f'<div class="mg-kpi-label">{html.escape(label)}</div>'
        f'<div class="mg-kpi-value">{html.escape(str(value))}</div>'
        f'{delta_html}</div>'
    )


def slot_card(label: str, status: str, sublabel: str = "") -> str:
    """Return HTML for a single parking slot card matching UI_SPEC §5 animations."""
    st_upper = str(status or "MAINTENANCE").upper()
    color = STATUS_HEX.get(st_upper, PALETTE["maintenance"])
    cls_map = {
        "VACANT": "mg-slot-vacant",
        "RESERVED": "mg-slot-reserved",
        "OCCUPIED": "mg-slot-occupied",
        "MAINTENANCE": "mg-slot-maintenance",
    }
    state_cls = cls_map.get(st_upper, "mg-slot-maintenance")
    glyph = ""
    if st_upper == "OCCUPIED":
        glyph = f'<div style="margin-bottom:2px;">{icon_svg("car", size=16, color=color)}</div>'
    elif st_upper == "MAINTENANCE":
        glyph = f'<div style="margin-bottom:2px;">{icon_svg("wrench", size=15, color=color)}</div>'
    sub_html = f'<div class="mg-slot-sub">{html.escape(sublabel)}</div>' if sublabel else ""
    return (
        f'<div class="mg-slot {state_cls}">'
        f'{glyph}'
        f'<div class="mg-slot-label">{html.escape(label)}</div>'
        f'<div class="mg-slot-status" style="color:{color};">{html.escape(st_upper)}</div>'
        f'{sub_html}</div>'
    )


@contextmanager
def section_card(title: str = "", subtitle: str = "", icon_html: str = "") -> Iterator[None]:
    """Context manager wrapping st.container(border=True) with a clean header."""
    with st.container(border=True):
        if title:
            ico = icon_html or icon_svg("shield", size=18, color=PALETTE["brand_a"])
            sub = f'<div style="color:{PALETTE["muted"]};font-size:0.84rem;margin-bottom:10px;">{html.escape(subtitle)}</div>' if subtitle else ""
            st.markdown(
                f'<div class="mg-section-title">{ico}<span>{html.escape(title)}</span></div>{sub}',
                unsafe_allow_html=True,
            )
        yield


def stat_row(items: Sequence[tuple[str, Any]]) -> str:
    """Return a horizontal row of compact key/value stat pills."""
    pills = "".join(
        f'<div class="mg-stat-pill">{html.escape(str(k))}<strong>{html.escape(str(v))}</strong></div>'
        for k, v in items
    )
    return f'<div class="mg-stat-row">{pills}</div>'


def empty_state(msg: str, icon_name: str = "info") -> None:
    """Render a centered dashed empty-state card."""
    ico = icon_svg("clock" if icon_name == "info" else icon_name, size=26, color=PALETTE["muted"])
    st.markdown(
        f'<div class="mg-empty">{ico}<div style="margin-top:8px;">{html.escape(msg)}</div></div>',
        unsafe_allow_html=True,
    )


def skeleton(height: int = 96) -> None:
    """Render a shimmer loading placeholder."""
    st.markdown(
        f'<div class="mg-skeleton" style="height:{int(height)}px;" aria-label="Loading"></div>',
        unsafe_allow_html=True,
    )


def step_indicator(steps: Sequence[str], current: int) -> str:
    """Render a multi-step horizontal progress indicator (1-based current step)."""
    nodes = []
    for idx, name in enumerate(steps, start=1):
        if idx < current:
            cls = "mg-step mg-step-done"
            num = icon_svg("check", size=14, color=PALETTE["bg_0"])
        elif idx == current:
            cls = "mg-step mg-step-active"
            num = str(idx)
        else:
            cls = "mg-step"
            num = str(idx)
        nodes.append(
            f'<div class="{cls}">'
            f'<div class="mg-step-num">{num}</div>'
            f'<div class="mg-step-label">{html.escape(name)}</div>'
            f'</div>'
        )
    return f'<div class="mg-stepper">{"".join(nodes)}</div>'


def ticket_card(
    booking_id: int | str,
    slot_label: str,
    zone: str,
    vehicle_number: str,
    vehicle_type: str,
    window_text: str,
    status: str,
    qr_b64: str | None = None,
    note: str = "",
) -> str:
    """Render a notched parking pass card, optionally with a laser-swept QR image."""
    qr_block = ""
    if qr_b64:
        qr_block = (
            f'<div class="mg-qr-stage">'
            f'<img src="data:image/png;base64,{qr_b64}" width="170" height="170" alt="Booking QR"/>'
            f'<div class="mg-qr-laser" aria-hidden="true"></div>'
            f'</div>'
        )
    note_html = f'<div style="color:{PALETTE["muted"]};font-size:0.82rem;margin-top:8px;">{html.escape(note)}</div>' if note else ""
    return (
        f'<div class="mg-ticket">'
        f'<div style="display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;">'
        f'<div style="flex:1;min-width:220px;">'
        f'<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">'
        f'<span class="mg-mono" style="color:{PALETTE["brand_a"]};font-weight:700;font-size:1rem;">BOOKING #{html.escape(str(booking_id))}</span>'
        f'{status_chip(status)}'
        f'</div>'
        f'<div style="margin-top:10px;font-size:0.96rem;color:{PALETTE["text"]};">'
        f'Slot <strong class="mg-mono">{html.escape(slot_label)}</strong> (Zone {html.escape(zone)}) &middot; '
        f'<strong class="mg-mono">{html.escape(vehicle_number)}</strong> ({html.escape(vehicle_type)})'
        f'</div>'
        f'<div class="mg-mono" style="margin-top:6px;font-size:0.82rem;color:{PALETTE["muted"]};">{html.escape(window_text)}</div>'
        f'{note_html}'
        f'</div>'
        f'{qr_block}'
        f'</div>'
        f'</div>'
    )


def gate_barrier_svg(state: str = "IDLE") -> str:
    """Return an inline SVG barrier illustration animated for OPEN vs DENIED states."""
    st_up = state.upper()
    if st_up == "OPEN":
        ring = f'<circle cx="95" cy="36" r="22" fill="none" stroke="{PALETTE["vacant"]}" stroke-width="3" class="mg-ring-green"/>'
        arm_cls = "mg-arm-open"
        lamp = PALETTE["vacant"]
    elif st_up == "DENIED":
        ring = f'<circle cx="95" cy="52" r="22" fill="none" stroke="{PALETTE["occupied"]}" stroke-width="3" class="mg-ring-red"/>'
        arm_cls = ""
        lamp = PALETTE["occupied"]
    else:
        ring = ""
        arm_cls = ""
        lamp = PALETTE["brand_a"]

    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="140" height="72" viewBox="0 0 140 72" fill="none" aria-hidden="true">'
        f'<rect x="10" y="34" width="24" height="32" rx="5" fill="{PALETTE["surface_2"]}" stroke="{PALETTE["border"]}" stroke-width="2"/>'
        f'<circle cx="22" cy="42" r="4" fill="{lamp}"/>'
        f'{ring}'
        f'<g class="{arm_cls}">'
        f'<rect x="26" y="48" width="98" height="8" rx="4" fill="{lamp}"/>'
        f'<rect x="44" y="48" width="12" height="8" fill="{PALETTE["bg_0"]}" opacity="0.55"/>'
        f'<rect x="72" y="48" width="12" height="8" fill="{PALETTE["bg_0"]}" opacity="0.55"/>'
        f'<rect x="100" y="48" width="12" height="8" fill="{PALETTE["bg_0"]}" opacity="0.55"/>'
        f'</g>'
        f'<line x1="6" y1="67" x2="134" y2="67" stroke="{PALETTE["border"]}" stroke-width="2" stroke-linecap="round"/>'
        '</svg>'
    )


def animated_checkmark_svg(size: int = 44) -> str:
    """Return an animated green checkmark SVG drawn via stroke-dashoffset."""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{size}" height="{size}" viewBox="0 0 48 48" fill="none" aria-hidden="true">'
        f'<circle cx="24" cy="24" r="20" stroke="{PALETTE["vacant"]}" stroke-width="3" fill="rgba(52,211,153,0.12)"/>'
        f'<path d="M15 24.5 21 30.5 33.5 18" stroke="{PALETTE["vacant"]}" stroke-width="3.2" '
        f'stroke-linecap="round" stroke-linejoin="round" class="mg-check-path"/>'
        '</svg>'
    )


def render_table_html(headers: Sequence[str], rows: Sequence[Sequence[str]]) -> str:
    """Build a scrollable sticky-header HTML table supporting embedded status_chip HTML."""
    ths = "".join(f"<th>{html.escape(h)}</th>" for h in headers)
    trs = "".join(
        "<tr>" + "".join(f"<td>{cell}</td>" for cell in row) + "</tr>"
        for row in rows
    )
    return (
        '<div class="mg-table-wrap"><table class="mg-table">'
        f"<thead><tr>{ths}</tr></thead>"
        f"<tbody>{trs}</tbody>"
        "</table></div>"
    )


# ---------------------------------------------------------------------------
# Plotly Template Registry
# ---------------------------------------------------------------------------

def plotly_template() -> str:
    """Register and return the Midnight Garage Plotly template name."""
    tmpl = go.layout.Template(
        layout=go.Layout(
            font=dict(
                family="Inter, system-ui, -apple-system, Segoe UI, Roboto, sans-serif",
                color=PALETTE["text"],
                size=12,
            ),
            colorway=list(CHART_COLORWAY),
            paper_bgcolor="rgba(0,0,0,0)",
            plot_bgcolor="rgba(0,0,0,0)",
            hovermode="x unified",
            hoverlabel=dict(
                bgcolor=PALETTE["surface_2"],
                bordercolor=PALETTE["border"],
                font=dict(color=PALETTE["text"], family="JetBrains Mono, monospace", size=12),
            ),
            title=dict(font=dict(size=15, color=PALETTE["text"]), x=0.0, xanchor="left"),
            xaxis=dict(
                gridcolor="rgba(142,160,188,0.12)",
                zerolinecolor="rgba(142,160,188,0.18)",
                linecolor=PALETTE["border"],
                tickfont=dict(color=PALETTE["muted"]),
                title=dict(font=dict(color=PALETTE["muted"])),
            ),
            yaxis=dict(
                gridcolor="rgba(142,160,188,0.12)",
                zerolinecolor="rgba(142,160,188,0.18)",
                linecolor=PALETTE["border"],
                tickfont=dict(color=PALETTE["muted"]),
                title=dict(font=dict(color=PALETTE["muted"])),
            ),
            legend=dict(
                orientation="h",
                y=1.08,
                x=0,
                bgcolor="rgba(15,26,46,0.7)",
                bordercolor=PALETTE["border"],
                borderwidth=1,
                font=dict(color=PALETTE["text"], size=11),
            ),
            margin=dict(l=24, r=20, t=64, b=24),
        )
    )
    pio.templates[PLOTLY_TEMPLATE_NAME] = tmpl
    return PLOTLY_TEMPLATE_NAME


def plotly_layout_kwargs(**overrides: Any) -> dict[str, Any]:
    """Return layout keyword arguments wired to the registered Midnight Garage template."""
    layout: dict[str, Any] = {
        "template": plotly_template(),
        "transition": {"duration": 400, "easing": "cubic-in-out"},
    }
    layout.update(overrides)
    return layout
