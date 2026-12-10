"""
Smart Parking System — Streamlit frontend entrypoint.

Defines page configuration, Midnight Garage navigation/branding via st.navigation,
and executes the active page without duplicating theme setup.
"""
from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import streamlit as st
from theme import BRAND_NAME, inject_theme, render_sidebar_brand

st.set_page_config(
    page_title=f"{BRAND_NAME} | Smart Parking",
    page_icon=":material/local_parking:",
    layout="wide",
    initial_sidebar_state="expanded",
)


def _home_page() -> None:
    """Render Home landing page (contents upgraded cleanly in U2)."""
    inject_theme()
    st.title(f"{BRAND_NAME} Management System")
    st.markdown(
        """
        Use the **sidebar** to navigate:

        | Page | Layer | Status |
        |------|-------|--------|
        | Live Slots | L1 | Active |
        | Book Slot | L2 | Active |
        | Gate Scanner | L3 | Active |
        | Exit & Payment | L4 | Active |
        | Admin Dashboard | L5 | Active |
        """
    )


inject_theme()

pg = st.navigation(
    [
        st.Page(_home_page, title="Home", icon=":material/home:", default=True),
        st.Page(
            "pages/1_Live_Slots.py",
            title="Live Slots",
            icon=":material/videocam:",
            url_path="Live_Slots",
        ),
        st.Page(
            "pages/2_Book_Slot.py",
            title="Book Slot",
            icon=":material/calendar_month:",
            url_path="Book_Slot",
        ),
        st.Page(
            "pages/3_Gate_Scanner.py",
            title="Gate Scanner",
            icon=":material/qr_code_scanner:",
            url_path="Gate_Scanner",
        ),
        st.Page(
            "pages/4_Exit_and_Payment.py",
            title="Exit & Payment",
            icon=":material/payments:",
            url_path="Exit_and_Payment",
        ),
        st.Page(
            "pages/5_Admin_Dashboard.py",
            title="Admin Dashboard",
            icon=":material/monitoring:",
            url_path="Admin_Dashboard",
        ),
    ],
    position="sidebar",
    expanded=True,
)

render_sidebar_brand()
pg.run()
