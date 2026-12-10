import { DISPLAY_TZ } from "../config.js";
import { html } from "../utils/escape.js";
import { debounce, setSafeHtml } from "../utils/dom.js";
import { formatRs } from "../utils/money.js";
import { formatLocalDateTime } from "../utils/time.js";
import { buildCsvFilename } from "../utils/csv.js";
import {
  fetchAdminCsvBlob,
  getAdminAnalytics,
  getAdminBookings,
  getAdminGateLogs,
  getAdminListings,
  getAdminMarketplaceSummary,
  getAdminPayments,
  getAdminSlots,
  patchAdminListing,
  setSlotMaintenance,
} from "../api/admin.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderEmptyState } from "../ui/emptyState.js";
import { renderSkeleton } from "../ui/skeleton.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderAlertHead } from "../ui/alert.js";
import { renderTabs, bindTabs } from "../ui/tabs.js";
import { renderDataTable, bindDataTableEvents } from "../ui/dataTable.js";
import { openModal } from "../ui/modal.js";
import { iconSvg } from "../ui/icons.js";
import {
  animateAdminKpis,
  animateMaintenanceCardSettle,
  animateTableFirstRows,
  formatKpiValueString,
} from "../animations/adminDashboard.js";

const DAY_PRESETS = [7, 14, 30, 90, 365];
const LIMIT_OPTIONS = [50, 200, 500, 1000, 2000];
const CHART_DEFS = [
  {
    id: "daily",
    title: "Daily Revenue & Bookings",
    desc: "Daily settled revenue (Rs) alongside total booking volume.",
    ariaLabel: "Bar and line chart comparing daily parking revenue in rupees and booking counts",
  },
  {
    id: "hourly",
    title: "Hourly Arrivals & Occupancy",
    desc: "Arrivals by hour of day (IST) paired with average lot occupancy %.",
    ariaLabel: "Bar and line chart showing hourly parking arrivals and average occupancy percentage",
  },
  {
    id: "weekday",
    title: "Weekday Demand & Revenue",
    desc: "Monday-to-Sunday revenue distribution and reservation volume.",
    ariaLabel: "Bar and line chart showing weekday revenue and bookings Monday through Sunday",
  },
  {
    id: "vehicle",
    title: "Vehicle Mix",
    desc: "Booking share across CAR (solid slate black) and BIKE (hatched emerald green) vehicles.",
    ariaLabel: "Doughnut chart displaying CAR and BIKE booking counts and revenue",
  },
  {
    id: "zone",
    title: "Zone Revenue & Utilization",
    desc: "Revenue, bookings, and live occupied bays grouped by parking zone.",
    ariaLabel: "Grouped bar chart comparing revenue and bookings across parking zones",
  },
  {
    id: "occupancy",
    title: "Occupancy Timeline",
    desc: "Historical lot occupancy percentage samples across the selected window.",
    ariaLabel: "Area line chart of lot occupancy percentage over time",
  },
  {
    id: "commission",
    title: "Commission by Day",
    desc: "Daily marketplace owner net payouts (solid slate) stacked with platform commission (hatched green).",
    ariaLabel: "Stacked bar chart showing daily marketplace owner net payouts and platform fees",
  },
  {
    id: "negotiations",
    title: "Negotiations by Outcome",
    desc: "Price offer thread counts split by Accepted, Rejected, Expired, Open, Withdrawn, and Unavailable.",
    ariaLabel: "Bar chart summarizing negotiation outcomes across created offers",
  },
];

let mounted = false;
let ctxRef = null;
let chartsModule = null;
let activeFetchCtrl = null;
let activeRecordsCtrl = null;
const createdBlobUrls = new Set();

function revokeAllBlobs() {
  createdBlobUrls.forEach((u) => {
    try {
      URL.revokeObjectURL(u);
    } catch {
      // ignore revoke errors
    }
  });
  createdBlobUrls.clear();
}

function renderAdminKpiCardHtml({ key, label, rawValue, money = false, suffix = "", decimals = 0, tone = "info", delta = "" }) {
  const formatted = formatKpiValueString(rawValue, { money, suffix, decimals });
  return html`<article class="sp-kpi sp-kpi--${tone}" data-kpi-key="${key}">
    <div class="sp-kpi__label">${label}</div>
    <div
      class="sp-kpi__value"
      data-kpi-value
      data-kpi-target="${rawValue ?? 0}"
      data-kpi-money="${money ? "true" : "false"}"
      data-kpi-suffix="${suffix}"
      data-kpi-decimals="${decimals}"
    >${formatted}</div>
    ${delta ? html`<div class="sp-kpi__delta">${delta}</div>` : ""}
  </article>`;
}

function renderChartDataTable(chartId, analytics, marketplace = null) {
  if (chartId === "commission") {
    const rows = marketplace?.commission_by_day || [];
    return html`<table class="sp-table">
      <thead><tr><th>Date</th><th>Gross</th><th>Platform Fee</th><th>Owner Net</th><th>Completed</th></tr></thead>
      <tbody>
        ${rows.map(
          (r) => html`<tr>
            <td class="u-mono">${r.date}</td>
            <td class="u-mono">${formatRs(r.gross_rs)}</td>
            <td class="u-mono">${formatRs(r.platform_fee_rs)}</td>
            <td class="u-mono">${formatRs(r.owner_net_rs)}</td>
            <td class="u-mono">${r.completed_bookings}</td>
          </tr>`
        )}
      </tbody>
    </table>`;
  }
  if (chartId === "negotiations") {
    const n = marketplace?.negotiations || {};
    const opened = Number(n.opened || 0);
    const accepted = Number(n.accepted || 0);
    const rejected = Number(n.rejected || 0);
    const expired = Number(n.expired || 0);
    const withdrawn = Number(n.withdrawn || 0);
    const unavailable = Number(n.unavailable || 0);
    const stillOpen = Math.max(0, opened - accepted - rejected - expired - withdrawn - unavailable);
    const rows = [
      { outcome: "Accepted", count: accepted },
      { outcome: "Rejected", count: rejected },
      { outcome: "Expired", count: expired },
      { outcome: "Open", count: stillOpen },
      { outcome: "Withdrawn", count: withdrawn },
      { outcome: "Unavailable", count: unavailable },
    ];
    return html`<table class="sp-table">
      <thead><tr><th>Outcome</th><th>Threads</th><th>Share of Opened (${opened})</th></tr></thead>
      <tbody>
        ${rows.map((r) => {
          const pct = opened > 0 ? `${Math.round((r.count / opened) * 1000) / 10}%` : "0%";
          return html`<tr><td>${r.outcome}</td><td class="u-mono">${r.count}</td><td class="u-mono">${pct}</td></tr>`;
        })}
      </tbody>
    </table>`;
  }
  if (!analytics) return html`<div class="u-muted" style="padding: 12px;">No data loaded.</div>`;

  if (chartId === "daily") {
    const rows = analytics.daily_revenue || [];
    return html`<table class="sp-table">
      <thead><tr><th>Date</th><th>Revenue</th><th>Bookings</th></tr></thead>
      <tbody>
        ${rows.map(
          (r) => html`<tr><td class="u-mono">${r.date}</td><td class="u-mono">${formatRs(r.revenue_rs)}</td><td class="u-mono">${r.bookings}</td></tr>`
        )}
      </tbody>
    </table>`;
  }
  if (chartId === "hourly") {
    const rows = analytics.hourly_peaks || [];
    return html`<table class="sp-table">
      <thead><tr><th>Hour</th><th>Arrivals</th><th>Avg Occupancy</th></tr></thead>
      <tbody>
        ${rows.map(
          (r) => html`<tr><td class="u-mono">${r.label}</td><td class="u-mono">${r.arrivals}</td><td class="u-mono">${r.avg_occupancy_pct}%</td></tr>`
        )}
      </tbody>
    </table>`;
  }
  if (chartId === "weekday") {
    const rows = analytics.weekday_demand || [];
    return html`<table class="sp-table">
      <thead><tr><th>Weekday</th><th>Bookings</th><th>Revenue</th></tr></thead>
      <tbody>
        ${rows.map(
          (r) => html`<tr><td>${r.weekday}</td><td class="u-mono">${r.bookings}</td><td class="u-mono">${formatRs(r.revenue_rs)}</td></tr>`
        )}
      </tbody>
    </table>`;
  }
  if (chartId === "vehicle") {
    const rows = analytics.vehicle_mix || [];
    return html`<table class="sp-table">
      <thead><tr><th>Vehicle Type</th><th>Bookings</th><th>Revenue</th></tr></thead>
      <tbody>
        ${rows.map(
          (r) => html`<tr><td>${r.vehicle_type}</td><td class="u-mono">${r.count}</td><td class="u-mono">${formatRs(r.revenue_rs)}</td></tr>`
        )}
      </tbody>
    </table>`;
  }
  if (chartId === "zone") {
    const rows = analytics.zone_utilization || [];
    return html`<table class="sp-table">
      <thead><tr><th>Zone</th><th>Bookings</th><th>Revenue</th><th>Live Occupied</th></tr></thead>
      <tbody>
        ${rows.map(
          (r) => html`<tr><td>Zone ${r.zone}</td><td class="u-mono">${r.bookings}</td><td class="u-mono">${formatRs(r.revenue_rs)}</td><td class="u-mono">${r.current_occupied}/${r.total_slots}</td></tr>`
        )}
      </tbody>
    </table>`;
  }
  const rows = analytics.occupancy_trend || [];
  return html`<table class="sp-table">
    <thead><tr><th>Timestamp (${DISPLAY_TZ})</th><th>Occupied</th><th>Total</th><th>Occupancy</th></tr></thead>
    <tbody>
      ${rows.map(
        (r) => html`<tr><td class="u-mono">${formatLocalDateTime(r.timestamp, DISPLAY_TZ, false)}</td><td class="u-mono">${r.occupied_slots}</td><td class="u-mono">${r.total_slots}</td><td class="u-mono">${r.occupancy_pct}%</td></tr>`
      )}
    </tbody>
  </table>`;
}

export function stopActivity() {
  if (activeFetchCtrl) {
    activeFetchCtrl.abort();
    activeFetchCtrl = null;
  }
  if (activeRecordsCtrl) {
    activeRecordsCtrl.abort();
    activeRecordsCtrl = null;
  }
  if (chartsModule) {
    chartsModule.destroyAllAdminCharts();
  }
}

export function unmount() {
  mounted = false;
  stopActivity();
  revokeAllBlobs();
  ctxRef = null;
}

export async function mount(container, ctx) {
  mounted = true;
  ctxRef = ctx;

  const renderLocked = (title = "Admin Access Required", message = null) => {
    stopActivity();
    const user = ctx.store.getState().auth.user;
    const msg =
      message ||
      (user
        ? `Signed in as ${user.name} (${user.role}). Only ADMIN accounts can access analytics and maintenance controls.`
        : "Sign in with an ADMIN account to inspect analytics, manage slot maintenance, and export CSV reports.");
    setSafeHtml(
      container,
      html`<div class="u-stack sp-admin-shell">
        ${renderPageHeader({
          title: "Admin Dashboard",
          subtitle: `Operations analytics, slot maintenance, records audit, and CSV exports in ${DISPLAY_TZ}.`,
          icon: "chart",
        })}
        ${renderEmptyState({
          locked: true,
          title,
          message: msg,
          action: html`<a href="#/login?next=%2Fadmin" class="sp-btn sp-btn--primary sp-btn--sm">Sign In as Admin</a>
            <a href="#/home" class="sp-btn sp-btn--sm">Go Home</a>`,
        })}
      </div>`
    );
  };

  // Hard client-side guard: zero /admin/* requests unless stored user role is ADMIN
  const initialAuth = ctx.store.getState().auth;
  if (!initialAuth.token || initialAuth.user?.role !== "ADMIN") {
    renderLocked();
    return;
  }

  const state = {
    days: 30,
    loadingMain: true,
    lastUpdatedIso: null,
    analytics: null,
    marketplace: null,
    slots: [],
    maintPendingIds: new Set(),
    maintFeedback: new Map(), // slotId -> { text, tone: "ok" | "error" }
    activeTab: "bookings", // "bookings" | "payments" | "gate_logs"
    loadingRecords: true,
    records: {
      bookings: [],
      payments: [],
      gate_logs: [],
    },
    filters: {
      bookings: { status: "ALL", zone: "ALL", vehicle_type: "ALL", search: "", limit: 500 },
      payments: { method: "ALL", limit: 500 },
      gate_logs: { direction: "ALL", result: "ALL", limit: 500 },
    },
    pagination: {
      bookings: { page: 1, pageSize: 50 },
      payments: { page: 1, pageSize: 50 },
      gate_logs: { page: 1, pageSize: 50 },
    },
    downloadingDataset: null,
    adminView: "overview", // "overview" | "approvals"
    approvalsFilter: "PENDING", // "PENDING" | "APPROVED" | "REJECTED" | "PAUSED" | "ALL"
    listings: [],
    loadingListings: false,
    listingBusyIds: new Set(),
  };

  setSafeHtml(
    container,
    html`<div class="u-stack sp-admin-shell" id="admin-dashboard-root">
      ${renderPageHeader({
        title: "Admin Dashboard",
        subtitle: `Analytics, slot maintenance control, listing moderation, searchable audit logs, and CSV export (${DISPLAY_TZ}).`,
        icon: "chart",
      })}

      <section class="sp-admin-bar" aria-label="Dashboard controls" data-animate-section>
        <div class="sp-admin-bar__presets" role="group" aria-label="Days window">
          <span class="u-muted" style="font-size: 0.82rem; font-weight: 600;">Window:</span>
          ${DAY_PRESETS.map(
            (d) => html`<button
              type="button"
              class="sp-preset-btn"
              data-days-preset="${d}"
              aria-pressed="${d === state.days ? "true" : "false"}"
            >
              ${d}d
            </button>`
          )}
        </div>
        <div class="sp-admin-bar__actions">
          <span class="sp-admin-bar__meta" id="admin-last-updated">Loading analytics...</span>
          <button type="button" class="sp-btn sp-btn--sm" id="admin-refresh-btn">
            ${iconSvg("refresh", { size: 14 })}
            <span>Refresh</span>
          </button>
        </div>
      </section>

      <div class="sp-admin-top-tabs" role="group" aria-label="Admin workspace views" data-animate-section>
        <button type="button" class="sp-preset-btn" id="admin-view-tab-overview" data-admin-view-tab="overview" aria-pressed="true">
          Overview & Analytics
        </button>
        <button type="button" class="sp-preset-btn" id="admin-view-tab-approvals" data-admin-view-tab="approvals" aria-pressed="false">
          <span>Listing Approvals</span>
          <span class="sp-nav-badge sp-nav-badge--urgent" id="admin-pending-listings-badge" hidden>0</span>
        </button>
      </div>

      <div id="admin-overview-panel" class="sp-admin-panel">
        <section id="admin-kpi-section" class="sp-admin-kpi-groups" data-animate-section>
          ${renderSkeleton({ variant: "card", height: 180, label: "Loading analytics KPIs" })}
        </section>

        <section class="sp-charts-grid" id="admin-charts-section" data-animate-section>
          ${CHART_DEFS.map(
            (c) => html`<article class="sp-chart-card" id="admin-chart-card-${c.id}" data-chart-id="${c.id}" aria-label="${c.ariaLabel}">
              <div class="sp-chart-card__head">
                <div>
                  <h2 class="sp-chart-card__title">${c.title}</h2>
                  <p class="sp-chart-card__desc">${c.desc}</p>
                </div>
                <button
                  type="button"
                  class="sp-btn sp-btn--sm"
                  data-chart-data-toggle="${c.id}"
                  aria-expanded="false"
                  aria-controls="admin-chart-data-${c.id}"
                >
                  View data
                </button>
              </div>
              <div class="sp-chart-card__canvas-wrap">
                <canvas id="admin-chart-canvas-${c.id}" role="img" aria-label="${c.ariaLabel}"></canvas>
              </div>
              <div class="sp-chart-card__data-panel" id="admin-chart-data-${c.id}" tabindex="0" role="region" aria-label="${c.title} data table" hidden></div>
            </article>`
          )}
        </section>

        <section class="sp-card" id="admin-maint-section" data-animate-section>
          <div class="sp-card__header">
            <div>
              <h2 class="sp-card__title">${iconSvg("wrench", { size: 17 })} Slot Maintenance Grid</h2>
              <p class="sp-card__subtitle" id="admin-maint-summary">Loading parking bays...</p>
            </div>
          </div>
          <div class="sp-card__body" id="admin-maint-body">
            ${renderSkeleton({ variant: "card", height: 140, label: "Loading slots maintenance grid" })}
          </div>
        </section>

        <section class="sp-card" id="admin-records-section" data-animate-section>
          <div class="sp-card__header">
            <div>
              <h2 class="sp-card__title">${iconSvg("log", { size: 17 })} Records & CSV Export</h2>
              <p class="sp-card__subtitle">Filterable audit tables (up to 2,000 rows) and authenticated CSV exports.</p>
            </div>
          </div>
          <div class="sp-card__body">
            ${renderTabs({
              id: "admin-records-tabs",
              activeId: state.activeTab,
              tabs: [
                { id: "bookings", label: "Bookings" },
                { id: "payments", label: "Payments" },
                { id: "gate_logs", label: "Gate Logs" },
              ],
            })}
            <div id="admin-records-filters"></div>
            <div id="admin-records-table-mount"></div>
            <div id="admin-csv-panel"></div>
          </div>
        </section>
      </div>

      <section class="sp-card sp-admin-panel" id="admin-approvals-panel" hidden>
        <div class="sp-card__header">
          <div>
            <h2 class="sp-card__title">${iconSvg("building", { size: 17 })} Listing Approvals</h2>
            <p class="sp-card__subtitle" id="admin-approvals-summary">Review pending host parking spots before they go live in search.</p>
          </div>
          <div class="sp-preset-group" role="group" aria-label="Approval status filter">
            ${["PENDING", "APPROVED", "REJECTED", "PAUSED", "ALL"].map(
              (st) => html`<button
                type="button"
                class="sp-preset-btn"
                data-approvals-filter="${st}"
                aria-pressed="${state.approvalsFilter === st ? "true" : "false"}"
              >
                ${st}
              </button>`
            )}
          </div>
        </div>
        <div class="sp-card__body" id="admin-approvals-body">
          ${renderSkeleton({ variant: "card", height: 140, label: "Loading listing approvals" })}
        </div>
      </section>
    </div>`
  );

  const overviewPanelEl = container.querySelector("#admin-overview-panel");
  const approvalsPanelEl = container.querySelector("#admin-approvals-panel");
  const approvalsBodyEl = container.querySelector("#admin-approvals-body");
  const approvalsSummaryEl = container.querySelector("#admin-approvals-summary");
  const pendingBadgeEl = container.querySelector("#admin-pending-listings-badge");
  const kpiSectionEl = container.querySelector("#admin-kpi-section");
  const lastUpdatedEl = container.querySelector("#admin-last-updated");
  const refreshBtn = container.querySelector("#admin-refresh-btn");
  const chartsSectionEl = container.querySelector("#admin-charts-section");
  const maintBodyEl = container.querySelector("#admin-maint-body");
  const maintSummaryEl = container.querySelector("#admin-maint-summary");
  const tabsEl = container.querySelector('[data-tabs-id="admin-records-tabs"]');
  const filtersMountEl = container.querySelector("#admin-records-filters");
  const tableMountEl = container.querySelector("#admin-records-table-mount");
  const csvPanelEl = container.querySelector("#admin-csv-panel");

  const handleApiError = (err) => {
    if (err?.name === "AbortError" || !mounted) return true;
    if (err?.status === 403) {
      // Stale ADMIN role on client or forbidden response: lock without clearing session
      renderLocked(
        "Admin Privileges Required (HTTP 403)",
        err?.detail || "Your session no longer holds ADMIN permissions. Your session remains active."
      );
      return true;
    }
    return false;
  };

  const renderKpis = () => {
    if (!mounted || !kpiSectionEl || !state.analytics) return;
    const a = state.analytics;

    setSafeHtml(
      kpiSectionEl,
      html`
        <div class="sp-admin-kpi-group">
          <div class="sp-admin-kpi-group__title">Revenue (${a.days}d window)</div>
          <div class="sp-admin-kpi-group__grid">
            ${renderAdminKpiCardHtml({ key: "total_revenue_rs", label: "Total Revenue", rawValue: a.total_revenue_rs, money: true, tone: "brand" })}
            ${renderAdminKpiCardHtml({ key: "base_revenue_rs", label: "Base Fee Revenue", rawValue: a.base_revenue_rs, money: true, tone: "brand" })}
            ${renderAdminKpiCardHtml({ key: "overstay_revenue_rs", label: "Overstay Revenue", rawValue: a.overstay_revenue_rs, money: true, tone: "brand" })}
          </div>
        </div>

        <div class="sp-admin-kpi-group">
          <div class="sp-admin-kpi-group__title">Bookings Breakdown</div>
          <div class="sp-admin-kpi-group__grid sp-admin-kpi-group__grid--six">
            ${renderAdminKpiCardHtml({ key: "total_bookings", label: "Total Bookings", rawValue: a.total_bookings, tone: "brand" })}
            ${renderAdminKpiCardHtml({ key: "completed_bookings", label: "Completed", rawValue: a.completed_bookings, tone: "vacant" })}
            ${renderAdminKpiCardHtml({ key: "active_bookings", label: "Active Inside", rawValue: a.active_bookings, tone: "online" })}
            ${renderAdminKpiCardHtml({ key: "reserved_bookings", label: "Reserved", rawValue: a.reserved_bookings, tone: "reserved" })}
            ${renderAdminKpiCardHtml({ key: "expired_bookings", label: "Expired", rawValue: a.expired_bookings, tone: "occupied" })}
            ${renderAdminKpiCardHtml({ key: "cancelled_bookings", label: "Cancelled", rawValue: a.cancelled_bookings, tone: "maintenance" })}
          </div>
        </div>

        <div class="sp-admin-kpi-group">
          <div class="sp-admin-kpi-group__title">Occupancy & Operations</div>
          <div class="sp-admin-kpi-group__grid sp-admin-kpi-group__grid--five">
            ${renderAdminKpiCardHtml({ key: "total_slots", label: "Total Slots", rawValue: a.total_slots, tone: "brand" })}
            ${renderAdminKpiCardHtml({ key: "free_slots", label: "Free Slots", rawValue: a.free_slots, tone: "vacant" })}
            ${renderAdminKpiCardHtml({ key: "occupied_slots", label: "Occupied Slots", rawValue: a.occupied_slots, tone: "occupied" })}
            ${renderAdminKpiCardHtml({ key: "maintenance_slots", label: "Maintenance Slots", rawValue: a.maintenance_slots, tone: "maintenance" })}
            ${renderAdminKpiCardHtml({ key: "current_occupancy_pct", label: "Current Occupancy", rawValue: a.current_occupancy_pct, suffix: "%", decimals: 1, tone: "brand" })}
          </div>
          <div class="sp-admin-kpi-group__grid sp-admin-kpi-group__grid--two">
            ${renderAdminKpiCardHtml({ key: "no_show_rate_pct", label: "No-Show Rate", rawValue: a.no_show_rate_pct, suffix: "%", decimals: 1, tone: "brand" })}
            ${renderAdminKpiCardHtml({ key: "avg_duration_minutes", label: "Avg Stay Duration", rawValue: a.avg_duration_minutes, suffix: " min", decimals: 1, tone: "brand" })}
          </div>
        </div>

        ${state.marketplace
          ? html`<div class="sp-admin-kpi-group" id="admin-marketplace-kpi-group">
              <div class="sp-admin-kpi-group__title">Marketplace (${state.marketplace.days}d window)</div>
              <div class="sp-admin-kpi-group__grid sp-admin-kpi-group__grid--five">
                ${renderAdminKpiCardHtml({ key: "mkt_gross_rs", label: "Marketplace Gross", rawValue: state.marketplace.gross_rs, money: true, tone: "brand" })}
                ${renderAdminKpiCardHtml({ key: "mkt_platform_fee_rs", label: "Platform Commission", rawValue: state.marketplace.platform_fee_rs, money: true, tone: "vacant" })}
                ${renderAdminKpiCardHtml({ key: "mkt_owner_net_rs", label: "Owner Net Payouts", rawValue: state.marketplace.owner_net_rs, money: true, tone: "online" })}
                ${renderAdminKpiCardHtml({
                  key: "mkt_active_listings",
                  label: "Active Listings",
                  rawValue: state.marketplace.active_listings,
                  tone: "reserved",
                  delta: `${state.marketplace.pending_listings} pending · ${state.marketplace.completed_bookings} completed`,
                })}
                ${renderAdminKpiCardHtml({
                  key: "mkt_acceptance_rate_pct",
                  label: "Offer Acceptance",
                  rawValue: state.marketplace.negotiations?.acceptance_rate_pct ?? 0,
                  suffix: "%",
                  decimals: 1,
                  tone: "brand",
                  delta: `${state.marketplace.negotiations?.accepted ?? 0}/${state.marketplace.negotiations?.opened ?? 0} offers`,
                })}
              </div>
              <div class="u-cluster" style="justify-content: space-between; margin-top: 6px; font-size: 0.82rem;">
                <span class="u-muted">
                  <strong>Mix:</strong>
                  ${(state.marketplace.bookings_by_listing_type || [])
                    .map((t) => `${t.listing_type}: ${t.count} (${formatRs(t.revenue_rs)})`)
                    .join(" · ")}
                </span>
                <span class="u-muted">
                  <strong>Top Localities:</strong>
                  ${(state.marketplace.top_5_localities || []).length
                    ? state.marketplace.top_5_localities
                        .map((loc) => `${loc.locality} (${loc.completed_bookings})`)
                        .join(", ")
                    : "None yet"}
                </span>
              </div>
            </div>`
          : ""}
      `
    );

    animateAdminKpis(kpiSectionEl, ctxRef?.gsapCtx);
  };

  const renderCharts = async () => {
    if (!mounted || !state.analytics) return;
    if (!chartsModule) {
      chartsModule = await import("../utils/adminCharts.js");
      if (!mounted || ctxRef?.signal?.aborted) return;
    }

    const canvasMap = {};
    for (const def of CHART_DEFS) {
      canvasMap[def.id] = container.querySelector(`#admin-chart-canvas-${def.id}`);
      const dataPanel = container.querySelector(`#admin-chart-data-${def.id}`);
      if (dataPanel) {
        setSafeHtml(dataPanel, renderChartDataTable(def.id, state.analytics, state.marketplace));
      }
    }
    chartsModule.renderAllAdminCharts(state.analytics, canvasMap, state.marketplace);
  };

  const bindChartDataToggles = () => {
    chartsSectionEl?.querySelectorAll("[data-chart-data-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const cid = btn.getAttribute("data-chart-data-toggle");
        const panel = container.querySelector(`#admin-chart-data-${cid}`);
        if (!panel) return;
        const nextOpen = panel.hidden;
        panel.hidden = !nextOpen;
        btn.setAttribute("aria-expanded", nextOpen ? "true" : "false");
        btn.textContent = nextOpen ? "Hide data" : "View data";
      });
    });
  };

  const renderMaintenanceGrid = () => {
    if (!mounted || !maintBodyEl) return;
    if (!Array.isArray(state.slots) || state.slots.length === 0) {
      setSafeHtml(maintBodyEl, renderEmptyState({ title: "No parking slots found", icon: "wrench" }));
      return;
    }
    const maintCount = state.slots.filter((s) => s.is_maintenance).length;
    if (maintSummaryEl) {
      maintSummaryEl.textContent = `${state.slots.length} bays total · ${maintCount} in maintenance`;
    }

    setSafeHtml(
      maintBodyEl,
      html`<div class="sp-maint-grid">
        ${state.slots.map((slot) => {
          const isPending = state.maintPendingIds.has(slot.id);
          const fb = state.maintFeedback.get(slot.id);
          const fbCls =
            fb?.tone === "error"
              ? "sp-maint-card__feedback--error"
              : fb?.tone === "ok"
                ? "sp-maint-card__feedback--ok"
                : "";
          return html`<article
            class="sp-maint-card sp-maint-card--${String(slot.status || (slot.is_maintenance ? "MAINTENANCE" : "VACANT")).toLowerCase()}"
            data-maint-slot-id="${slot.id}"
          >
            <div class="sp-maint-card__head">
              <div>
                <div class="sp-maint-card__label">${slot.label}</div>
                <div class="sp-maint-card__meta">Zone ${slot.zone}</div>
              </div>
              <div data-maint-status>${renderStatusChip(slot.status)}</div>
            </div>
            <div class="sp-maint-card__meta">
              CV: ${slot.cv_occupied ? "Occupied" : "Clear"} · Maintenance: ${slot.is_maintenance ? "ON" : "OFF"}
            </div>
            <div class="sp-maint-card__feedback ${fbCls}" role="status" data-maint-feedback>
              ${fb ? fb.text : ""}
            </div>
            <button
              type="button"
              class="sp-btn ${slot.is_maintenance ? "sp-btn--primary" : ""} sp-btn--sm"
              data-maint-toggle="${slot.id}"
              ${isPending ? "disabled" : ""}
            >
              ${isPending ? html`<span class="sp-inline-spinner" aria-hidden="true"></span>` : iconSvg("wrench", { size: 14 })}
              <span>
                ${isPending
                  ? "Updating..."
                  : slot.is_maintenance
                    ? "Restore to Active"
                    : "Enable Maintenance"}
              </span>
            </button>
          </article>`;
        })}
      </div>`
    );

    maintBodyEl.querySelectorAll("[data-maint-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = Number(btn.getAttribute("data-maint-toggle"));
        const target = state.slots.find((s) => s.id === sid);
        if (!target || state.maintPendingIds.has(sid)) return;
        if (!target.is_maintenance) {
          confirmEnableMaintenance(target);
        } else {
          executeMaintenanceToggle(target, false);
        }
      });
    });
  };

  const confirmEnableMaintenance = (slot) => {
    const modal = openModal({
      title: `Enable Maintenance · Slot ${slot.label}`,
      body: html`<p>
          Mark parking bay <strong class="u-mono">${slot.label}</strong> (Zone ${slot.zone}) under maintenance?
        </p>
        <p class="u-muted" style="font-size: 0.88rem; margin-top: 8px;">
          Live Slots will show <strong>MAINTENANCE</strong> immediately and new reservations on this bay will be blocked (HTTP 409) until restored.
        </p>`,
      footer: html`<button type="button" class="sp-btn sp-btn--sm" id="maint-modal-cancel">Cancel</button>
        <button type="button" class="sp-btn sp-btn--ink sp-btn--sm" id="maint-modal-confirm">Enable Maintenance</button>`,
    });

    modal.element.querySelector("#maint-modal-cancel")?.addEventListener("click", modal.close);
    modal.element.querySelector("#maint-modal-confirm")?.addEventListener("click", () => {
      modal.close();
      executeMaintenanceToggle(slot, true);
    });
  };

  const executeMaintenanceToggle = async (slot, nextMaintFlag) => {
    const idx = state.slots.findIndex((s) => s.id === slot.id);
    if (idx < 0) return;

    const prevSnapshot = { ...state.slots[idx] };
    // Optimistic update
    state.maintPendingIds.add(slot.id);
    state.slots[idx] = {
      ...prevSnapshot,
      is_maintenance: nextMaintFlag,
      status: nextMaintFlag ? "MAINTENANCE" : prevSnapshot.cv_occupied ? "OCCUPIED" : "VACANT",
    };
    state.maintFeedback.set(slot.id, {
      text: `Saving maintenance=${nextMaintFlag}...`,
      tone: "info",
    });
    renderMaintenanceGrid();

    try {
      const updated = await setSlotMaintenance(slot.id, nextMaintFlag, ctxRef.signal);
      if (!mounted || ctxRef.signal.aborted) return;

      const curIdx = state.slots.findIndex((s) => s.id === slot.id);
      if (curIdx >= 0) {
        state.slots[curIdx] = updated;
      }
      state.maintPendingIds.delete(slot.id);
      state.maintFeedback.set(slot.id, {
        text: `Server status: ${updated.status} (HTTP 200)`,
        tone: "ok",
      });
      renderMaintenanceGrid();
      animateMaintenanceCardSettle(maintBodyEl.querySelector(`[data-maint-slot-id="${slot.id}"]`), ctxRef?.gsapCtx);

      ctxRef.store.pushToast({
        title: `Slot ${updated.label} · ${updated.status}`,
        message: nextMaintFlag
          ? `Slot ${updated.label} placed under maintenance.`
          : `Slot ${updated.label} restored (${updated.status}).`,
        tone: "success",
      });
    } catch (err) {
      if (handleApiError(err)) return;

      // Optimistic rollback
      const curIdx = state.slots.findIndex((s) => s.id === slot.id);
      if (curIdx >= 0) {
        state.slots[curIdx] = prevSnapshot;
      }
      state.maintPendingIds.delete(slot.id);
      state.maintFeedback.set(slot.id, {
        text: `Rolled back · ${err?.detail || "Update failed"}`,
        tone: "error",
      });
      renderMaintenanceGrid();

      ctxRef.store.pushToast({
        title: `Maintenance Failed · ${slot.label}`,
        message: err?.detail || "Could not update slot maintenance flag; state rolled back.",
        tone: "error",
      });
    }
  };

  const renderRecordsFilters = () => {
    if (!mounted || !filtersMountEl) return;
    const zones = Array.from(new Set(state.slots.map((s) => s.zone).filter(Boolean))).sort();

    if (state.activeTab === "bookings") {
      const f = state.filters.bookings;
      setSafeHtml(
        filtersMountEl,
        html`<div class="sp-records-filters">
          <div class="sp-field sp-records-filters__field">
            <label class="sp-field__label" for="admin-bk-status">Status</label>
            <select id="admin-bk-status" class="sp-select">
              ${["ALL", "RESERVED", "ACTIVE", "COMPLETED", "CANCELLED", "EXPIRED"].map(
                (v) => html`<option value="${v}" ${f.status === v ? "selected" : ""}>${v}</option>`
              )}
            </select>
          </div>
          <div class="sp-field sp-records-filters__field">
            <label class="sp-field__label" for="admin-bk-zone">Zone</label>
            <select id="admin-bk-zone" class="sp-select">
              ${["ALL", ...zones].map(
                (v) => html`<option value="${v}" ${f.zone === v ? "selected" : ""}>${v === "ALL" ? "ALL" : `Zone ${v}`}</option>`
              )}
            </select>
          </div>
          <div class="sp-field sp-records-filters__field">
            <label class="sp-field__label" for="admin-bk-vtype">Vehicle Type</label>
            <select id="admin-bk-vtype" class="sp-select">
              ${["ALL", "CAR", "BIKE"].map(
                (v) => html`<option value="${v}" ${f.vehicle_type === v ? "selected" : ""}>${v}</option>`
              )}
            </select>
          </div>
          <div class="sp-field sp-records-filters__field sp-records-filters__field--grow">
            <label class="sp-field__label" for="admin-bk-search">Search</label>
            <input
              type="search"
              id="admin-bk-search"
              class="sp-input"
              placeholder="ID, driver name, email, slot, or plate..."
              value="${f.search}"
            />
          </div>
          <div class="sp-field sp-records-filters__field">
            <label class="sp-field__label" for="admin-rec-limit">Max rows</label>
            <select id="admin-rec-limit" class="sp-select">
              ${LIMIT_OPTIONS.map(
                (v) => html`<option value="${v}" ${f.limit === v ? "selected" : ""}>${v}</option>`
              )}
            </select>
          </div>
        </div>`
      );

      const debouncedSearch = debounce((val) => {
        state.filters.bookings.search = val;
        state.pagination.bookings.page = 1;
        loadRecords();
      }, 300);

      filtersMountEl.querySelector("#admin-bk-status")?.addEventListener("change", (e) => {
        state.filters.bookings.status = e.target.value;
        state.pagination.bookings.page = 1;
        loadRecords();
      });
      filtersMountEl.querySelector("#admin-bk-zone")?.addEventListener("change", (e) => {
        state.filters.bookings.zone = e.target.value;
        state.pagination.bookings.page = 1;
        loadRecords();
      });
      filtersMountEl.querySelector("#admin-bk-vtype")?.addEventListener("change", (e) => {
        state.filters.bookings.vehicle_type = e.target.value;
        state.pagination.bookings.page = 1;
        loadRecords();
      });
      filtersMountEl.querySelector("#admin-bk-search")?.addEventListener("input", (e) => {
        debouncedSearch(e.target.value);
      });
      filtersMountEl.querySelector("#admin-rec-limit")?.addEventListener("change", (e) => {
        state.filters.bookings.limit = Number(e.target.value) || 500;
        state.pagination.bookings.page = 1;
        loadRecords();
      });
      return;
    }

    if (state.activeTab === "payments") {
      const f = state.filters.payments;
      setSafeHtml(
        filtersMountEl,
        html`<div class="sp-records-filters">
          <div class="sp-field sp-records-filters__field">
            <label class="sp-field__label" for="admin-pay-method">Method</label>
            <select id="admin-pay-method" class="sp-select">
              ${["ALL", "MOCK_UPI", "MOCK_CARD"].map(
                (v) => html`<option value="${v}" ${f.method === v ? "selected" : ""}>${v}</option>`
              )}
            </select>
          </div>
          <div class="sp-field sp-records-filters__field">
            <label class="sp-field__label" for="admin-rec-limit">Max rows</label>
            <select id="admin-rec-limit" class="sp-select">
              ${LIMIT_OPTIONS.map(
                (v) => html`<option value="${v}" ${f.limit === v ? "selected" : ""}>${v}</option>`
              )}
            </select>
          </div>
        </div>`
      );

      filtersMountEl.querySelector("#admin-pay-method")?.addEventListener("change", (e) => {
        state.filters.payments.method = e.target.value;
        state.pagination.payments.page = 1;
        loadRecords();
      });
      filtersMountEl.querySelector("#admin-rec-limit")?.addEventListener("change", (e) => {
        state.filters.payments.limit = Number(e.target.value) || 500;
        state.pagination.payments.page = 1;
        loadRecords();
      });
      return;
    }

    // gate_logs
    const f = state.filters.gate_logs;
    setSafeHtml(
      filtersMountEl,
      html`<div class="sp-records-filters">
        <div class="sp-field sp-records-filters__field">
          <label class="sp-field__label" for="admin-log-dir">Direction</label>
          <select id="admin-log-dir" class="sp-select">
            ${["ALL", "ENTRY", "EXIT"].map(
              (v) => html`<option value="${v}" ${f.direction === v ? "selected" : ""}>${v}</option>`
            )}
          </select>
        </div>
        <div class="sp-field sp-records-filters__field">
          <label class="sp-field__label" for="admin-log-result">Result</label>
          <select id="admin-log-result" class="sp-select">
            ${["ALL", "GRANTED", "DENIED"].map(
              (v) => html`<option value="${v}" ${f.result === v ? "selected" : ""}>${v}</option>`
            )}
          </select>
        </div>
        <div class="sp-field sp-records-filters__field">
          <label class="sp-field__label" for="admin-rec-limit">Max rows</label>
          <select id="admin-rec-limit" class="sp-select">
            ${LIMIT_OPTIONS.map(
              (v) => html`<option value="${v}" ${f.limit === v ? "selected" : ""}>${v}</option>`
            )}
          </select>
        </div>
      </div>`
    );

    filtersMountEl.querySelector("#admin-log-dir")?.addEventListener("change", (e) => {
      state.filters.gate_logs.direction = e.target.value;
      state.pagination.gate_logs.page = 1;
      loadRecords();
    });
    filtersMountEl.querySelector("#admin-log-result")?.addEventListener("change", (e) => {
      state.filters.gate_logs.result = e.target.value;
      state.pagination.gate_logs.page = 1;
      loadRecords();
    });
    filtersMountEl.querySelector("#admin-rec-limit")?.addEventListener("change", (e) => {
      state.filters.gate_logs.limit = Number(e.target.value) || 500;
      state.pagination.gate_logs.page = 1;
      loadRecords();
    });
  };

  const getColumnsForTab = (tab) => {
    if (tab === "bookings") {
      return [
        { key: "id", label: "ID", mono: true, render: (r) => `#${r.id}` },
        { key: "user_name", label: "Driver Name" },
        { key: "user_email", label: "Email" },
        { key: "slot_label", label: "Slot", mono: true },
        { key: "zone", label: "Zone", mono: true },
        { key: "vehicle_number", label: "Plate", mono: true },
        { key: "vehicle_type", label: "Type", render: (r) => renderStatusChip(r.vehicle_type) },
        { key: "status", label: "Status", render: (r) => renderStatusChip(r.status) },
        { key: "amount_rs", label: "Paid", mono: true, render: (r) => formatRs(r.amount_rs) },
        { key: "start_time", label: "Start", mono: true, render: (r) => formatLocalDateTime(r.start_time, DISPLAY_TZ) },
        { key: "end_time", label: "End", mono: true, render: (r) => formatLocalDateTime(r.end_time, DISPLAY_TZ) },
        { key: "entry_time", label: "Entry", mono: true, render: (r) => (r.entry_time ? formatLocalDateTime(r.entry_time, DISPLAY_TZ) : "—") },
        { key: "exit_time", label: "Exit", mono: true, render: (r) => (r.exit_time ? formatLocalDateTime(r.exit_time, DISPLAY_TZ) : "—") },
      ];
    }
    if (tab === "payments") {
      return [
        { key: "id", label: "Pay ID", mono: true, render: (r) => `#${r.id}` },
        { key: "booking_id", label: "Booking", mono: true, render: (r) => `#${r.booking_id}` },
        { key: "slot_label", label: "Slot", mono: true },
        { key: "vehicle_number", label: "Plate", mono: true },
        { key: "vehicle_type", label: "Type", render: (r) => renderStatusChip(r.vehicle_type) },
        { key: "amount_rs", label: "Total", mono: true, render: (r) => formatRs(r.amount_rs) },
        { key: "base_fee_rs", label: "Base", mono: true, render: (r) => formatRs(r.base_fee_rs) },
        { key: "overstay_fee_rs", label: "Overstay", mono: true, render: (r) => formatRs(r.overstay_fee_rs) },
        { key: "method", label: "Method", mono: true },
        { key: "status", label: "Status", render: (r) => renderStatusChip(r.status) },
        { key: "paid_at", label: "Paid At", mono: true, render: (r) => (r.paid_at ? formatLocalDateTime(r.paid_at, DISPLAY_TZ, true) : "—") },
      ];
    }
    return [
      { key: "id", label: "Log ID", mono: true, render: (r) => `#${r.id}` },
      { key: "timestamp", label: "Timestamp", mono: true, render: (r) => formatLocalDateTime(r.timestamp, DISPLAY_TZ, true) },
      { key: "direction", label: "Direction", render: (r) => renderStatusChip(r.direction) },
      { key: "result", label: "Result", render: (r) => renderStatusChip(r.result) },
      { key: "booking_id", label: "Booking", mono: true, render: (r) => (r.booking_id ? `#${r.booking_id}` : "—") },
      { key: "reason", label: "Reason" },
    ];
  };

  const renderRecordsTable = ({ animateRows = true } = {}) => {
    if (!mounted || !tableMountEl) return;
    const tab = state.activeTab;
    const rows = state.records[tab] || [];
    const pg = state.pagination[tab];

    setSafeHtml(
      tableMountEl,
      renderDataTable({
        id: `admin-${tab}`,
        columns: getColumnsForTab(tab),
        rows,
        page: pg.page,
        pageSize: pg.pageSize,
        loading: state.loadingRecords,
        emptyTitle: `No ${tab.replace("_", " ")} records found`,
        emptyMessage: `Adjust filters or increase the ${state.days}d window.`,
      })
    );

    if (!state.loadingRecords && rows.length > 0 && animateRows) {
      animateTableFirstRows(tableMountEl, ctxRef?.gsapCtx);
    }

    bindDataTableEvents(tableMountEl, {
      onPageChange: (nextPage) => {
        state.pagination[tab].page = nextPage;
        renderRecordsTable({ animateRows: true });
      },
      onPageSizeChange: (nextSize) => {
        state.pagination[tab].pageSize = nextSize;
        state.pagination[tab].page = 1;
        renderRecordsTable({ animateRows: true });
      },
    });
  };

  const renderCsvPanel = () => {
    if (!mounted || !csvPanelEl) return;
    const datasets = [
      { id: "bookings", label: "Download Bookings CSV" },
      { id: "payments", label: "Download Payments CSV" },
      { id: "gate_logs", label: "Download Gate Logs CSV" },
      { id: "occupancy", label: "Download Occupancy CSV" },
    ];

    setSafeHtml(
      csvPanelEl,
      html`<div class="sp-csv-panel">
        <div class="sp-csv-panel__buttons">
          ${datasets.map(
            (ds) => html`<button
              type="button"
              class="sp-btn sp-btn--sm"
              data-csv-dataset="${ds.id}"
              ${state.downloadingDataset === ds.id ? "disabled" : ""}
            >
              ${iconSvg("download", { size: 14 })}
              <span>${state.downloadingDataset === ds.id ? "Exporting..." : ds.label}</span>
            </button>`
          )}
        </div>
        <p class="sp-csv-panel__note">
          <strong>Export scope:</strong> Bookings CSV uses your active <strong>${state.days}d</strong> window plus active Bookings table filters. Payments, Gate Logs, and Occupancy CSVs cover the full <strong>${state.days}d</strong> window and ignore table filters (per backend export rules).
        </p>
      </div>`
    );

    csvPanelEl.querySelectorAll("[data-csv-dataset]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const ds = btn.getAttribute("data-csv-dataset");
        if (!ds || state.downloadingDataset) return;
        state.downloadingDataset = ds;
        renderCsvPanel();

        const params = { dataset: ds, days: state.days };
        if (ds === "bookings") {
          const bf = state.filters.bookings;
          if (bf.status && bf.status !== "ALL") params.status = bf.status;
          if (bf.zone && bf.zone !== "ALL") params.zone = bf.zone;
          if (bf.vehicle_type && bf.vehicle_type !== "ALL") params.vehicle_type = bf.vehicle_type;
          if (bf.search.trim()) params.search = bf.search.trim();
        }

        try {
          const { blob } = await fetchAdminCsvBlob(params, ctxRef.signal);
          if (!mounted || ctxRef.signal.aborted) return;

          revokeAllBlobs();
          const url = URL.createObjectURL(blob);
          createdBlobUrls.add(url);
          const filename = buildCsvFilename(ds, state.days);

          const a = document.createElement("a");
          a.href = url;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          a.remove();

          ctxRef.store.pushToast({
            title: "CSV Export Ready",
            message: `Downloaded ${filename}.`,
            tone: "success",
          });
        } catch (err) {
          if (!handleApiError(err)) {
            ctxRef.store.pushToast({
              title: "CSV Export Failed",
              message: err?.detail || "Could not export CSV dataset.",
              tone: "error",
            });
          }
        } finally {
          state.downloadingDataset = null;
          if (mounted) renderCsvPanel();
        }
      });
    });
  };

  const loadRecords = async () => {
    if (!mounted) return;
    if (activeRecordsCtrl) {
      activeRecordsCtrl.abort();
    }
    activeRecordsCtrl = new AbortController();
    const ctrl = activeRecordsCtrl;

    state.loadingRecords = true;
    renderRecordsTable({ animateRows: false });

    const tab = state.activeTab;
    try {
      let rows = [];
      if (tab === "bookings") {
        const f = state.filters.bookings;
        rows = await getAdminBookings(
          {
            status: f.status,
            zone: f.zone,
            vehicle_type: f.vehicle_type,
            search: f.search.trim() || undefined,
            days: state.days,
            limit: f.limit,
          },
          ctrl.signal
        );
      } else if (tab === "payments") {
        const f = state.filters.payments;
        rows = await getAdminPayments(
          {
            method: f.method,
            days: state.days,
            limit: f.limit,
          },
          ctrl.signal
        );
      } else {
        const f = state.filters.gate_logs;
        rows = await getAdminGateLogs(
          {
            direction: f.direction,
            result: f.result,
            days: state.days,
            limit: f.limit,
          },
          ctrl.signal
        );
      }

      if (!mounted || ctrl.signal.aborted) return;
      state.records[tab] = Array.isArray(rows) ? rows : [];
      state.loadingRecords = false;
      renderRecordsTable({ animateRows: true });
    } catch (err) {
      if (handleApiError(err)) return;
      state.loadingRecords = false;
      state.records[tab] = [];
      renderRecordsTable({ animateRows: false });
      ctxRef.store.pushToast({
        title: "Records Load Failed",
        message: err?.detail || "Could not fetch admin records.",
        tone: "error",
      });
    } finally {
      if (activeRecordsCtrl === ctrl) {
        activeRecordsCtrl = null;
      }
    }
  };

  const updateApprovalsBadgeAndFilterUi = () => {
    const pendingCount = state.listings.filter((l) => l.status === "PENDING").length;
    if (pendingBadgeEl) {
      pendingBadgeEl.hidden = pendingCount === 0;
      pendingBadgeEl.textContent = pendingCount > 99 ? "99+" : String(pendingCount);
    }
    container.querySelectorAll("[data-approvals-filter]").forEach((b) => {
      b.setAttribute(
        "aria-pressed",
        b.getAttribute("data-approvals-filter") === state.approvalsFilter ? "true" : "false"
      );
    });
  };

  const renderApprovalsPanel = () => {
    if (!mounted || !approvalsBodyEl) return;
    updateApprovalsBadgeAndFilterUi();
    const pendingCount = state.listings.filter((l) => l.status === "PENDING").length;
    if (approvalsSummaryEl) {
      approvalsSummaryEl.textContent = `${pendingCount} pending review · ${state.listings.length} total marketplace listings`;
    }
    if (state.loadingListings) {
      setSafeHtml(approvalsBodyEl, renderSkeleton({ variant: "card", height: 140, label: "Loading listings" }));
      return;
    }

    const filtered = state.listings.filter((l) =>
      state.approvalsFilter === "ALL" ? true : l.status === state.approvalsFilter
    );

    if (!filtered.length) {
      setSafeHtml(
        approvalsBodyEl,
        renderEmptyState({
          icon: "check",
          title: `No ${state.approvalsFilter === "ALL" ? "" : state.approvalsFilter + " "}listings`,
          message: "Switch status filters or wait for hosts to publish new spots.",
        })
      );
      return;
    }

    setSafeHtml(
      approvalsBodyEl,
      html`<div class="sp-approval-list">
        ${filtered.map((row) => {
          const isManaged = row.type === "MANAGED_LOT";
          const busy = state.listingBusyIds.has(row.id);
          return html`<article class="sp-approval-row" data-admin-listing-id="${row.id}">
            <div class="sp-approval-row__main">
              <div class="u-cluster">
                <h3 class="sp-approval-row__title">${row.title}</h3>
                ${renderStatusChip(row.status)}
                ${renderStatusChip(row.vehicle_types)}
                ${isManaged ? renderStatusChip("MANAGED_LOT") : ""}
              </div>
              <div class="sp-approval-row__meta">
                <span><strong>Host:</strong> ${row.owner_name} (${row.owner_email})</span>
                <span>&middot;</span>
                <span>${row.locality}, ${row.city}</span>
                <span>&middot;</span>
                <span class="u-mono">${formatRs(row.price_per_hour)}/hr${row.bike_price_per_hour ? ` (Bike ${formatRs(row.bike_price_per_hour)}/hr)` : ""}</span>
                <span>&middot;</span>
                <span>Mode: ${row.availability_mode}</span>
                <span>&middot;</span>
                <span>Capacity ${row.capacity}</span>
              </div>
              ${row.rejection_reason
                ? html`<div class="sp-alert sp-alert--error" role="status">
                    ${renderAlertHead("error")}
                    <div class="sp-alert__detail"><strong>Rejection reason:</strong> ${row.rejection_reason}</div>
                  </div>`
                : ""}
            </div>
            <div class="sp-approval-row__actions">
              ${!isManaged
                ? html`${row.status !== "APPROVED"
                      ? html`<button type="button" class="sp-btn sp-btn--primary" data-approve-listing="${row.id}" ${busy ? "disabled" : ""}>
                          ${iconSvg("check", { size: 15 })}
                          <span>Approve</span>
                        </button>`
                      : ""}
                    ${row.status !== "REJECTED"
                      ? html`<button type="button" class="sp-btn sp-btn--danger" data-reject-listing="${row.id}" ${busy ? "disabled" : ""}>
                          ${iconSvg("x", { size: 15 })}
                          <span>Reject</span>
                        </button>`
                      : ""}
                    ${row.status === "APPROVED"
                      ? html`<button type="button" class="sp-btn" data-pause-listing="${row.id}" ${busy ? "disabled" : ""}>
                          ${iconSvg("pause", { size: 15 })}
                          <span>Pause</span>
                        </button>`
                      : ""}`
                : html`<span class="sp-chip sp-chip--info">Managed Hub</span>`}
            </div>
          </article>`;
        })}
      </div>`
    );

    approvalsBodyEl.querySelectorAll("[data-approve-listing]").forEach((btn) => {
      btn.addEventListener("click", () => handleModerateListing(Number(btn.getAttribute("data-approve-listing")), "APPROVED"));
    });
    approvalsBodyEl.querySelectorAll("[data-pause-listing]").forEach((btn) => {
      btn.addEventListener("click", () => handleModerateListing(Number(btn.getAttribute("data-pause-listing")), "PAUSED"));
    });
    approvalsBodyEl.querySelectorAll("[data-reject-listing]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const lid = Number(btn.getAttribute("data-reject-listing"));
        const target = state.listings.find((item) => item.id === lid);
        if (target) openRejectListingModal(target);
      });
    });
  };

  const handleModerateListing = async (listingId, targetStatus, rejectionReason = null) => {
    if (!mounted) return;
    state.listingBusyIds.add(listingId);
    renderApprovalsPanel();
    try {
      const payload =
        targetStatus === "REJECTED"
          ? { status: targetStatus, rejection_reason: rejectionReason }
          : { status: targetStatus };
      const updated = await patchAdminListing(listingId, payload, ctxRef.signal);
      if (!mounted || ctxRef.signal.aborted) return;
      state.listings = state.listings.map((item) => (item.id === listingId ? updated : item));
      state.listingBusyIds.delete(listingId);
      renderApprovalsPanel();
      ctxRef.store.pushToast({
        title: `Listing #${listingId} ${updated.status}`,
        message: `"${updated.title}" is now ${updated.status}.`,
        tone: "success",
      });
    } catch (err) {
      if (handleApiError(err)) return;
      state.listingBusyIds.delete(listingId);
      renderApprovalsPanel();
      ctxRef.store.pushToast({
        title: "Moderation update failed",
        message: err?.detail || "Could not update listing status.",
        tone: "error",
      });
    }
  };

  const openRejectListingModal = (listing) => {
    const modal = openModal({
      title: `Reject "${listing.title}"?`,
      body: html`<div class="u-stack" style="gap: 10px;">
        <p class="u-muted" style="font-size: 0.86rem;">
          Provide a clear reason for <span class="u-mono">${listing.owner_name}</span>. This message is shown on their Host dashboard.
        </p>
        <div class="sp-field">
          <label class="sp-field__label" for="admin-reject-reason">Rejection Reason (required)</label>
          <textarea
            id="admin-reject-reason"
            class="sp-textarea"
            maxlength="512"
            placeholder="Gate clearance photo missing or pin sits outside residential bay"
          ></textarea>
          <span class="sp-field__error" id="admin-reject-error" hidden>Please enter a rejection reason.</span>
        </div>
      </div>`,
      footer: html`<button type="button" class="sp-btn" data-modal-close>Cancel</button>
        <button type="button" class="sp-btn sp-btn--danger-solid" id="admin-reject-confirm-btn">Confirm Rejection</button>`,
    });

    const reasonInput = modal.element.querySelector("#admin-reject-reason");
    const errorEl = modal.element.querySelector("#admin-reject-error");
    const confirmBtn = modal.element.querySelector("#admin-reject-confirm-btn");

    confirmBtn?.addEventListener("click", async () => {
      const reason = String(reasonInput?.value || "").trim();
      if (!reason) {
        if (errorEl) errorEl.hidden = false;
        reasonInput?.focus();
        return;
      }
      if (errorEl) errorEl.hidden = true;
      modal.close();
      await handleModerateListing(listing.id, "REJECTED", reason);
    });
  };

  const loadAnalyticsAndSlots = async ({ includeRecords = true } = {}) => {
    if (!mounted) return;
    if (activeFetchCtrl) {
      activeFetchCtrl.abort();
    }
    activeFetchCtrl = new AbortController();
    const ctrl = activeFetchCtrl;

    if (lastUpdatedEl) lastUpdatedEl.textContent = "Refreshing...";
    if (refreshBtn) refreshBtn.disabled = true;

    try {
      const [analytics, marketplace, slots, adminListings] = await Promise.all([
        getAdminAnalytics(state.days, ctrl.signal),
        getAdminMarketplaceSummary(state.days, ctrl.signal),
        getAdminSlots(ctrl.signal),
        getAdminListings("ALL", ctrl.signal),
      ]);
      if (!mounted || ctrl.signal.aborted) return;

      state.analytics = analytics;
      state.marketplace = marketplace;
      state.slots = Array.isArray(slots) ? slots : [];
      state.listings = Array.isArray(adminListings) ? adminListings : [];
      state.loadingMain = false;
      state.loadingListings = false;
      state.lastUpdatedIso = new Date().toISOString();

      if (lastUpdatedEl) {
        lastUpdatedEl.textContent = `Last updated ${formatLocalDateTime(state.lastUpdatedIso, DISPLAY_TZ, true)}`;
      }
      renderKpis();
      await renderCharts();
      renderMaintenanceGrid();
      renderApprovalsPanel();
      renderRecordsFilters();
      renderCsvPanel();
      if (includeRecords) {
        await loadRecords();
      }
    } catch (err) {
      if (handleApiError(err)) return;
      if (lastUpdatedEl) lastUpdatedEl.textContent = "Load failed";
      ctxRef.store.pushToast({
        title: "Admin Load Failed",
        message: err?.detail || "Could not load analytics from backend.",
        tone: "error",
      });
    } finally {
      if (refreshBtn && mounted) refreshBtn.disabled = false;
      if (activeFetchCtrl === ctrl) activeFetchCtrl = null;
    }
  };

  container.querySelectorAll("[data-admin-view-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextView = btn.getAttribute("data-admin-view-tab");
      if (!nextView || nextView === state.adminView) return;
      state.adminView = nextView;
      container.querySelectorAll("[data-admin-view-tab]").forEach((b) => {
        b.setAttribute("aria-pressed", b.getAttribute("data-admin-view-tab") === nextView ? "true" : "false");
      });
      if (overviewPanelEl) overviewPanelEl.hidden = nextView !== "overview";
      if (approvalsPanelEl) approvalsPanelEl.hidden = nextView !== "approvals";
      if (nextView === "approvals") renderApprovalsPanel();
    });
  });

  container.querySelectorAll("[data-approvals-filter]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const f = btn.getAttribute("data-approvals-filter");
      if (!f || f === state.approvalsFilter) return;
      state.approvalsFilter = f;
      renderApprovalsPanel();
    });
  });

  // Wire top controls bar & tabs
  container.querySelectorAll("[data-days-preset]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextDays = Number(btn.getAttribute("data-days-preset"));
      if (!Number.isFinite(nextDays) || nextDays === state.days) return;
      state.days = nextDays;
      container.querySelectorAll("[data-days-preset]").forEach((b) => {
        b.setAttribute("aria-pressed", Number(b.getAttribute("data-days-preset")) === nextDays ? "true" : "false");
      });
      state.pagination.bookings.page = 1;
      state.pagination.payments.page = 1;
      state.pagination.gate_logs.page = 1;
      loadAnalyticsAndSlots({ includeRecords: true });
    });
  });

  refreshBtn?.addEventListener("click", () => {
    loadAnalyticsAndSlots({ includeRecords: true });
  });

  bindChartDataToggles();
  bindTabs(tabsEl, (nextTab) => {
    if (nextTab === state.activeTab) return;
    state.activeTab = nextTab;
    renderRecordsFilters();
    loadRecords();
  });

  renderRecordsFilters();
  renderCsvPanel();
  await loadAnalyticsAndSlots({ includeRecords: true });

  ctx.signal.addEventListener(
    "abort",
    () => {
      stopActivity();
      revokeAllBlobs();
    },
    { once: true }
  );
}
