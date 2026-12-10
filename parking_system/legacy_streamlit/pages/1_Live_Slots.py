"""
1_Live_Slots.py — real-time parking lot display (spec §3, §8, §10).

Auto-refreshes every 2 seconds using st.fragment(run_every=2).
Requires Streamlit >= 1.33 (st.fragment with run_every support).
"""
from __future__ import annotations

import os
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from dotenv import load_dotenv

# Add frontend/ to sys.path so api_client is importable
sys.path.insert(0, str(Path(__file__).parent.parent))
load_dotenv(Path(__file__).resolve().parent.parent.parent / ".env", override=False)

import streamlit as st
from api_client import get_frame_bytes, get_slots, get_vision_status
from theme import PALETTE, STATUS_HEX, inject_theme

inject_theme()

_DISPLAY_TZ = os.getenv("DISPLAY_TZ", "Asia/Kolkata")

# ---------------------------------------------------------------------------
# Style helpers
# ---------------------------------------------------------------------------

_STATUS_CFG: dict[str, tuple[str, str]] = {
    "VACANT":      (STATUS_HEX["VACANT"], "🟩"),
    "OCCUPIED":    (STATUS_HEX["OCCUPIED"], "🟥"),
    "RESERVED":    (STATUS_HEX["RESERVED"], "🟨"),
    "MAINTENANCE": (STATUS_HEX["MAINTENANCE"], "🔧"),
}


def _format_local_time(iso_str: str | None) -> str:
    """Convert an ISO-8601 UTC timestamp string to DISPLAY_TZ."""
    if not iso_str:
        return "—"
    try:
        dt = datetime.fromisoformat(iso_str)
        local_dt = dt.astimezone(ZoneInfo(_DISPLAY_TZ))
        return local_dt.strftime("%Y-%m-%d %H:%M:%S %Z")
    except Exception:
        return str(iso_str)


def _render_zone_grid(zone: str, zone_slots: list[dict]) -> str:
    """Build an atomic HTML CSS-grid block for one parking zone (no nested columns)."""
    cards_html = []
    for slot in zone_slots:
        label = slot["label"]
        status = slot["status"]
        color, icon = _STATUS_CFG.get(status, (PALETTE["maintenance"], "?"))
        cards_html.append(
            f"<div style='background:{color}18; border:2px solid {color}; "
            f"border-radius:10px; padding:10px 4px; text-align:center;'>"
            f"<div style='font-size:1.3rem; line-height:1;'>{icon}</div>"
            f"<div style='color:{color}; font-weight:700; font-size:1.0rem; margin-top:4px;'>{label}</div>"
            f"<div style='color:{PALETTE['muted']}; font-size:0.65rem; white-space:nowrap; margin-top:2px;'>{status}</div>"
            f"</div>"
        )
    grid = "".join(cards_html)
    cols_count = max(1, len(zone_slots))
    return (
        f"<div style='color:{PALETTE['brand_a']}; font-weight:600; margin:8px 0 6px 0;'>Zone {zone}</div>"
        f"<div style='display:grid; grid-template-columns:repeat({cols_count}, minmax(0, 1fr)); "
        f"gap:8px; margin-bottom:10px;'>{grid}</div>"
    )


# ---------------------------------------------------------------------------
# Auto-refreshing fragment (re-runs every 2 seconds)
# ---------------------------------------------------------------------------

@st.fragment(run_every=2)
def _live_view() -> None:
    vision_st = get_vision_status()
    slots = get_slots()

    # ── Backend connectivity check ─────────────────────────────────────
    if vision_st is None:
        st.error(
            "Cannot reach the backend API. "
            "Start it with `uvicorn backend.main:app --port 8000`."
        )
        return

    cam = vision_st.get("status", "unknown")
    source = vision_st.get("source", "synthetic")
    last_local = _format_local_time(vision_st.get("last_update"))

    # Compute slot counts from canonical GET /slots (uses get_slot_status §7.1)
    if slots is not None and len(slots) > 0:
        total = len(slots)
        free = sum(1 for s in slots if s["status"] == "VACANT")
        occupied = sum(1 for s in slots if s["status"] == "OCCUPIED")
        reserved = sum(1 for s in slots if s["status"] == "RESERVED")
    else:
        total = vision_st.get("total_slots", 0)
        free = vision_st.get("free_slots", 0)
        occupied = max(0, total - free)
        reserved = 0

    # ── Top KPI strip ──────────────────────────────────────────────────
    m1, m2, m3, m4 = st.columns(4)
    m1.metric("Free / Total Slots", f"{free} / {total}")
    m2.metric("Occupied", f"{occupied}")
    m3.metric("Reserved", f"{reserved}")
    cam_label = "Online" if cam == "online" else ("Starting" if cam == "starting" else "Camera Offline")
    m4.metric("Camera Feed", cam_label, delta=source)

    if cam == "online":
        st.success(
            f"Camera **online** (`{source}`) · "
            f"**{free} free** / {total} total · Last updated: `{last_local}`"
        )
    elif cam == "starting":
        st.info("Vision worker is starting up…")
    else:
        st.warning(f"Camera offline (`{source}`) — vision worker is retrying with back-off.")

    col_feed, col_grid = st.columns([1, 1], gap="medium")

    # ── Live camera feed ───────────────────────────────────────────────
    with col_feed:
        st.subheader("Live Camera Feed")
        frame = get_frame_bytes()
        if frame:
            st.image(frame, caption=f"Annotated lot ({source})", width="stretch")
        else:
            st.info("Waiting for first annotated frame from vision worker…")

    # ── Slot status grid ───────────────────────────────────────────────
    with col_grid:
        st.subheader("Slot Status Grid")
        if not slots:
            st.info("Loading slot data…")
            return

        zones: dict[str, list[dict]] = {}
        for s in slots:
            zones.setdefault(s["zone"], []).append(s)

        zones_html = "".join(
            _render_zone_grid(zone, zone_slots)
            for zone, zone_slots in sorted(zones.items())
        )
        legend_items = " &nbsp;&nbsp; ".join(
            f"<span style='color:{color}; font-size:0.82rem;'>{icon} {status}</span>"
            for status, (color, icon) in _STATUS_CFG.items()
        )
        st.markdown(
            f"{zones_html}"
            f"<div style='margin-top:10px; padding-top:8px; border-top:1px solid {PALETTE['border']};'>{legend_items}</div>",
            unsafe_allow_html=True,
        )


# ---------------------------------------------------------------------------
# Page layout
# ---------------------------------------------------------------------------

st.markdown(
    f"<h1 style='color:{PALETTE['brand_a']};'>📷 Live Slot Display</h1>",
    unsafe_allow_html=True,
)
st.caption(
    "Auto-refreshes every 2 seconds via `st.fragment(run_every=2)` from the local vision worker."
)

_live_view()
