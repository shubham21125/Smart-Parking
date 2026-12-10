"""
5_Admin_Dashboard.py — Admin-only analytics, charts, CSV export, and slot maintenance (spec §11 L5).

Talks exclusively to the FastAPI backend via frontend/api_client.py.
Requires an authenticated ADMIN user; non-admins receive 403 from /admin/*.
"""
from __future__ import annotations

import sys
from pathlib import Path

import pandas as pd
import plotly.express as px
import plotly.graph_objects as go
from dotenv import load_dotenv

sys.path.insert(0, str(Path(__file__).parent.parent))
load_dotenv(Path(__file__).resolve().parent.parent.parent / ".env", override=False)

import streamlit as st
from api_client import (
    get_admin_analytics,
    get_admin_bookings,
    get_admin_csv,
    get_admin_gate_logs,
    get_admin_payments,
    get_admin_slots,
    login_user,
    set_slot_maintenance,
)
from qr_utils import format_local_time, get_display_tz
from theme import (
    OCCUPANCY_AREA_COLORS,
    PALETTE,
    STATUS_HEX,
    VEHICLE_COLORS,
    WEEKDAY_SCALE,
    ZONE_COLORS,
    inject_theme,
    plotly_layout_kwargs,
)

inject_theme()

_PLOT_LAYOUT = plotly_layout_kwargs()

# ---------------------------------------------------------------------------
# Header & Admin Auth Gate
# ---------------------------------------------------------------------------

st.markdown(
    f"<h1 style='color:{PALETTE['brand_a']};'>📊 Admin Analytics & Management</h1>",
    unsafe_allow_html=True,
)
st.caption(
    f"Restricted to ADMIN accounts. All metrics and charts aggregated in `{get_display_tz()}`."
)

token: str | None = st.session_state.get("auth_token")
user: dict | None = st.session_state.get("auth_user")

if user and user.get("role") != "ADMIN":
    st.error(
        f"403 Forbidden: signed in as **{user['name']}** (`{user['role']}`). "
        "Admin privileges are required to view this dashboard."
    )
    if st.button("Switch Account / Logout"):
        st.session_state.pop("auth_token", None)
        st.session_state.pop("auth_user", None)
        st.rerun()
    st.stop()

if not token or not user:
    st.subheader("Admin Login")
    with st.form("admin_login_form"):
        adm_user = st.text_input("Admin Username or Email", placeholder="admin")
        adm_pass = st.text_input("Admin Password", type="password")
        login_btn = st.form_submit_button("Sign In as Admin", type="primary")
    if login_btn:
        with st.spinner("Authenticating…"):
            data, err = login_user(adm_user, adm_pass)
        if err:
            st.error(err)
        elif data:
            if data["user"]["role"] != "ADMIN":
                st.error("403 Forbidden: This account does not have ADMIN privileges.")
            else:
                st.session_state["auth_token"] = data["access_token"]
                st.session_state["auth_user"] = data["user"]
                st.rerun()
    st.stop()

# Signed in as ADMIN
top_l, top_mid, top_r = st.columns([4, 2, 1])
top_l.success(f"Admin signed in: **{user['name']}** (`{user['email']}`)")
days_window = top_mid.selectbox(
    "History Window",
    [7, 14, 30],
    index=2,
    format_func=lambda d: f"Last {d} days",
    label_visibility="collapsed",
)
if top_r.button("Logout", use_container_width=True):
    st.session_state.pop("auth_token", None)
    st.session_state.pop("auth_user", None)
    st.rerun()

# ---------------------------------------------------------------------------
# Fetch Analytics & Slots
# ---------------------------------------------------------------------------

with st.spinner("Loading analytics and slot states…"):
    analytics, err_a = get_admin_analytics(token, days=days_window)
    slots, err_s = get_admin_slots(token)

if err_a:
    st.error(f"Could not load analytics: {err_a}")
    st.stop()
if err_s or analytics is None or slots is None:
    st.error(f"Could not load slots: {err_s}")
    st.stop()

# ---------------------------------------------------------------------------
# Section 1: KPI Cards
# ---------------------------------------------------------------------------

k1, k2, k3, k4, k5, k6 = st.columns(6)
k1.metric(
    "Total Revenue",
    f"Rs {analytics['total_revenue_rs']:,}",
    delta=f"Rs {analytics['overstay_revenue_rs']} overstay",
)
k2.metric(
    "Live Occupancy",
    f"{analytics['occupied_slots']} / {analytics['total_slots']}",
    delta=f"{analytics['current_occupancy_pct']}% used",
)
k3.metric(
    "Total Bookings",
    f"{analytics['total_bookings']}",
    delta=f"{analytics['completed_bookings']} completed",
)
k4.metric("Avg Duration", f"{analytics['avg_duration_minutes']} min")
k5.metric(
    "No-Show Rate",
    f"{analytics['no_show_rate_pct']}%",
    delta=f"{analytics['expired_bookings']} expired",
)
k6.metric("Maintenance Slots", f"{analytics['maintenance_slots']}")

# ---------------------------------------------------------------------------
# Section 2: Interactive Plotly Charts
# ---------------------------------------------------------------------------

st.markdown("---")
st.subheader("Revenue & Usage Analytics")

ch1, ch2 = st.columns(2, gap="large")

with ch1:
    df_daily = pd.DataFrame(analytics["daily_revenue"])
    if not df_daily.empty:
        fig_rev = go.Figure()
        fig_rev.add_bar(
            x=df_daily["date"],
            y=df_daily["revenue_rs"],
            name="Revenue (Rs)",
            marker_color=PALETTE["brand_a"],
        )
        fig_rev.add_scatter(
            x=df_daily["date"],
            y=df_daily["bookings"],
            name="Bookings",
            yaxis="y2",
            line=dict(color=PALETTE["brand_b"], width=2),
        )
        fig_rev.update_layout(
            title="Daily Revenue (Rs) & Booking Volume",
            yaxis=dict(title="Revenue (Rs)"),
            yaxis2=dict(title="Bookings", overlaying="y", side="right"),
            legend=dict(orientation="h", y=1.06, x=0),
            **_PLOT_LAYOUT,
        )
        st.plotly_chart(fig_rev, width="stretch")
    else:
        st.info("No daily revenue records in this window.")

with ch2:
    df_hourly = pd.DataFrame(analytics["hourly_peaks"])
    if not df_hourly.empty:
        fig_hr = go.Figure()
        fig_hr.add_bar(
            x=df_hourly["label"],
            y=df_hourly["arrivals"],
            name="Arrivals",
            marker_color=PALETTE["brand_a"],
        )
        fig_hr.add_scatter(
            x=df_hourly["label"],
            y=df_hourly["avg_occupancy_pct"],
            name="Avg Occupancy %",
            yaxis="y2",
            line=dict(color=PALETTE["reserved"], width=2),
        )
        fig_hr.update_layout(
            title="Hourly Arrival Peaks & Average Occupancy",
            yaxis=dict(title="Arrivals"),
            yaxis2=dict(title="Occupancy %", overlaying="y", side="right", range=[0, 105]),
            legend=dict(orientation="h", y=1.06, x=0),
            **_PLOT_LAYOUT,
        )
        st.plotly_chart(fig_hr, width="stretch")

ch3, ch4, ch5 = st.columns([2, 1, 1], gap="medium")

with ch3:
    df_wk = pd.DataFrame(analytics["weekday_demand"])
    if not df_wk.empty:
        fig_wk = px.bar(
            df_wk,
            x="weekday",
            y="bookings",
            color="revenue_rs",
            color_continuous_scale=list(WEEKDAY_SCALE),
            title="Weekday Demand & Revenue",
            labels={"weekday": "Day", "bookings": "Bookings", "revenue_rs": "Revenue (Rs)"},
        )
        fig_wk.update_layout(**_PLOT_LAYOUT)
        st.plotly_chart(fig_wk, width="stretch")

with ch4:
    df_veh = pd.DataFrame(analytics["vehicle_mix"])
    if not df_veh.empty and df_veh["count"].sum() > 0:
        fig_veh = px.pie(
            df_veh,
            names="vehicle_type",
            values="count",
            color="vehicle_type",
            color_discrete_map=VEHICLE_COLORS,
            hole=0.45,
            title="Vehicle Mix",
        )
        fig_veh.update_layout(**_PLOT_LAYOUT)
        st.plotly_chart(fig_veh, width="stretch")

with ch5:
    df_zone = pd.DataFrame(analytics["zone_utilization"])
    if not df_zone.empty:
        fig_zone = px.bar(
            df_zone,
            x="zone",
            y="revenue_rs",
            text="bookings",
            color="zone",
            color_discrete_sequence=list(ZONE_COLORS),
            title="Zone Revenue (Rs)",
            labels={"zone": "Zone", "revenue_rs": "Revenue (Rs)"},
        )
        fig_zone.update_layout(showlegend=False, **_PLOT_LAYOUT)
        st.plotly_chart(fig_zone, width="stretch")

df_occ = pd.DataFrame(analytics["occupancy_trend"])
if not df_occ.empty:
    df_occ["local_time"] = (
        pd.to_datetime(df_occ["timestamp"], format="ISO8601", utc=True)
        .dt.tz_convert(get_display_tz())
    )
    fig_occ = px.area(
        df_occ,
        x="local_time",
        y="occupancy_pct",
        title="Historical Lot Occupancy (%) Timeline",
        labels={"local_time": "Time", "occupancy_pct": "Occupancy %"},
    )
    fig_occ.update_traces(
        line_color=OCCUPANCY_AREA_COLORS["line"],
        fillcolor=OCCUPANCY_AREA_COLORS["fill"],
    )
    fig_occ.update_yaxes(range=[0, 105])
    fig_occ.update_layout(**_PLOT_LAYOUT)
    st.plotly_chart(fig_occ, width="stretch")

# ---------------------------------------------------------------------------
# Section 3: Slot Maintenance Toggling
# ---------------------------------------------------------------------------

st.markdown("---")
st.subheader("Slot Maintenance Control")
st.caption(
    "Toggling maintenance immediately updates `get_slot_status` on the Live Slots page and blocks new bookings (409)."
)

_BADGE_COLOR = STATUS_HEX

zones: dict[str, list[dict]] = {}
for s in slots:
    zones.setdefault(s["zone"], []).append(s)

for zone, zone_slots in sorted(zones.items()):
    st.markdown(f"**Zone {zone}**")
    cols = st.columns(len(zone_slots))
    for col, slot in zip(cols, zone_slots):
        with col:
            st_str = slot["status"]
            clr = _BADGE_COLOR.get(st_str, PALETTE["maintenance"])
            st.markdown(
                f"<div style='border:1px solid {clr}; background:{clr}18; border-radius:8px; "
                f"padding:8px; text-align:center; margin-bottom:4px;'>"
                f"<strong style='color:{clr};'>{slot['label']}</strong><br/>"
                f"<span style='color:{PALETTE['muted']}; font-size:0.75rem;'>{st_str}</span></div>",
                unsafe_allow_html=True,
            )
            is_maint = bool(slot["is_maintenance"])
            btn_label = "Clear Maint." if is_maint else "Set Maint."
            if st.button(btn_label, key=f"maint_{slot['id']}", use_container_width=True):
                _, m_err = set_slot_maintenance(token, slot["id"], not is_maint)
                if m_err:
                    st.error(m_err)
                else:
                    st.rerun()

# ---------------------------------------------------------------------------
# Section 4: Filterable Data Tables & CSV Export
# ---------------------------------------------------------------------------

st.markdown("---")
st.subheader("Filterable Records & CSV Export")

tab_b, tab_p, tab_g = st.tabs(["📅 Bookings", "💳 Payments", "🚪 Gate Logs"])

with tab_b:
    f1, f2, f3, f4 = st.columns(4)
    f_status = f1.selectbox("Status", ["ALL", "COMPLETED", "RESERVED", "ACTIVE", "EXPIRED", "CANCELLED"])
    f_zone = f2.selectbox("Zone", ["ALL", "A", "B"])
    f_vtype = f3.selectbox("Vehicle Type", ["ALL", "CAR", "BIKE"])
    f_search = f4.text_input("Search (plate, user, slot)", placeholder="KA01 / Aarav")

    b_rows, b_err = get_admin_bookings(
        token,
        days=days_window,
        status=f_status,
        zone=f_zone,
        vehicle_type=f_vtype,
        search=f_search,
    )
    if b_err:
        st.error(b_err)
    else:
        df_b = pd.DataFrame(b_rows or [])
        if not df_b.empty:
            for dt_col in ("start_time", "end_time", "entry_time", "exit_time"):
                df_b[dt_col] = df_b[dt_col].apply(format_local_time)
            st.dataframe(df_b, width="stretch", hide_index=True)
        else:
            st.info("No bookings match the selected filters.")

        csv_bytes, csv_err = get_admin_csv(
            token,
            dataset="bookings",
            days=days_window,
            status=f_status,
            zone=f_zone,
            vehicle_type=f_vtype,
            search=f_search,
        )
        if csv_bytes is not None:
            st.download_button(
                "📥 Download Bookings CSV",
                data=csv_bytes,
                file_name=f"bookings_{days_window}d.csv",
                mime="text/csv",
                key="dl_bookings_csv",
            )
        elif csv_err:
            st.error(csv_err)

with tab_p:
    p_method = st.selectbox("Payment Method", ["ALL", "MOCK_UPI", "MOCK_CARD"])
    p_rows, p_err = get_admin_payments(token, days=days_window, method=p_method)
    if p_err:
        st.error(p_err)
    else:
        df_p = pd.DataFrame(p_rows or [])
        if not df_p.empty:
            df_p["paid_at"] = df_p["paid_at"].apply(format_local_time)
            st.dataframe(df_p, width="stretch", hide_index=True)
        else:
            st.info("No payment records in this window.")

        p_csv, _ = get_admin_csv(token, dataset="payments", days=days_window)
        if p_csv is not None:
            st.download_button(
                "📥 Download Payments CSV",
                data=p_csv,
                file_name=f"payments_{days_window}d.csv",
                mime="text/csv",
                key="dl_payments_csv",
            )

with tab_g:
    g1, g2 = st.columns(2)
    g_dir = g1.selectbox("Direction", ["ALL", "ENTRY", "EXIT"])
    g_res = g2.selectbox("Result", ["ALL", "GRANTED", "DENIED"])
    g_rows, g_err = get_admin_gate_logs(token, days=days_window, direction=g_dir, result=g_res)
    if g_err:
        st.error(g_err)
    else:
        df_g = pd.DataFrame(g_rows or [])
        if not df_g.empty:
            df_g["timestamp"] = df_g["timestamp"].apply(format_local_time)
            st.dataframe(df_g, width="stretch", hide_index=True)
        else:
            st.info("No gate logs match these filters.")

        g_csv, _ = get_admin_csv(token, dataset="gate_logs", days=days_window)
        if g_csv is not None:
            st.download_button(
                "📥 Download Gate Logs CSV",
                data=g_csv,
                file_name=f"gate_logs_{days_window}d.csv",
                mime="text/csv",
                key="dl_glogs_csv",
            )
