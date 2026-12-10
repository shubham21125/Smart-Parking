import {
  ArcElement,
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  DoughnutController,
  Filler,
  Legend,
  LineController,
  LineElement,
  LinearScale,
  PointElement,
  Tooltip,
} from "chart.js";
import { DISPLAY_TZ } from "../config.js";
import { formatRs } from "./money.js";
import { formatLocalDateTime } from "./time.js";
import { isReducedMotion } from "../animations/setup.js";

Chart.register(
  BarController,
  BarElement,
  LineController,
  LineElement,
  PointElement,
  DoughnutController,
  ArcElement,
  CategoryScale,
  LinearScale,
  Tooltip,
  Legend,
  Filler
);

const chartRegistry = new Map();

if (typeof window !== "undefined") {
  window.__SP_CHART_METRICS__ = () => ({
    activeCharts: chartRegistry.size,
    chartIds: Array.from(chartRegistry.keys()),
    charts: getActiveChartMetadata(),
  });
}

function createDiagonalHatchPattern(bgColor, stripeColor, canvasEl) {
  if (typeof document === "undefined") return bgColor;
  const targetCtx = canvasEl?.getContext?.("2d");
  if (!targetCtx || typeof targetCtx.createPattern !== "function") return bgColor;
  const tile = document.createElement("canvas");
  tile.width = 10;
  tile.height = 10;
  const tctx = tile.getContext("2d");
  if (!tctx) return bgColor;
  tctx.fillStyle = bgColor;
  tctx.fillRect(0, 0, 10, 10);
  tctx.strokeStyle = stripeColor;
  tctx.lineWidth = 2.2;
  tctx.beginPath();
  tctx.moveTo(-2, 10);
  tctx.lineTo(10, -2);
  tctx.moveTo(0, 12);
  tctx.lineTo(12, 0);
  tctx.stroke();
  return targetCtx.createPattern(tile, "repeat") || bgColor;
}

export function resolveChartTokens() {
  const cs =
    typeof window !== "undefined" && document?.documentElement
      ? getComputedStyle(document.documentElement)
      : null;
  const read = (name, fallback) => {
    const val = cs?.getPropertyValue(name)?.trim();
    return val || fallback;
  };
  return {
    chart1: read("--chart-1", ""),
    chart2: read("--chart-2", ""),
    chart3: read("--chart-3", ""),
    chart4: read("--chart-4", ""),
    chart5: read("--chart-5", ""),
    chart6: read("--chart-6", ""),
    areaFill: read("--chart-area-fill", ""),
    surface: read("--surface", ""),
    surface2: read("--surface-2", ""),
    text: read("--text", ""),
    muted: read("--muted", ""),
    mutedStrong: read("--muted-strong", ""),
    border: read("--border", ""),
    grid: read("--chart-grid", ""),
    fontSans: read("--font-sans", "sans-serif"),
    fontMono: read("--font-mono", "monospace"),
  };
}

export function destroyAllAdminCharts() {
  chartRegistry.forEach((instance) => {
    try {
      instance.destroy();
    } catch {
      // ignore destroy failures during fast teardown
    }
  });
  chartRegistry.clear();
}

export function getActiveChartMetadata() {
  const meta = [];
  chartRegistry.forEach((chart, id) => {
    meta.push({
      id,
      type: chart.config?.type || "",
      animationDisabled: chart.options?.animation === false,
      datasets: (chart.data?.datasets || []).map((ds) => ({
        label: ds.label || "",
        dataCount: Array.isArray(ds.data) ? ds.data.length : 0,
        backgroundColor: Array.isArray(ds._spMetaColors)
          ? [...ds._spMetaColors]
          : Array.isArray(ds.backgroundColor)
            ? ds.backgroundColor.map((c, idx) => (typeof c === "string" ? c : ds._spMetaColors?.[idx] || ""))
            : typeof ds.backgroundColor === "string"
              ? ds.backgroundColor
              : ds._spMetaColors || "",
        borderColor: ds.borderColor,
        borderWidth: ds.borderWidth ?? 0,
      })),
    });
  });
  return meta;
}

function baseCartesianOptions(tokens, reduced, { legendPos = "bottom" } = {}) {
  return {
    responsive: true,
    maintainAspectRatio: false,
    animation: reduced ? false : { duration: 480 },
    interaction: { mode: "index", intersect: false },
    plugins: {
      legend: {
        display: true,
        position: legendPos,
        labels: {
          color: tokens.text,
          usePointStyle: true,
          boxWidth: 10,
          boxHeight: 10,
          font: { family: tokens.fontSans, size: 12, weight: "600" },
        },
      },
      tooltip: {
        backgroundColor: tokens.chart2,
        titleColor: tokens.surface,
        bodyColor: tokens.surface,
        padding: 10,
        cornerRadius: 8,
      },
    },
    scales: {
      x: {
        ticks: {
          color: tokens.muted,
          maxRotation: 35,
          autoSkip: true,
          maxTicksLimit: 10,
          font: { family: tokens.fontMono, size: 11 },
        },
        grid: { display: false },
      },
    },
  };
}

function createOrReplaceChart(id, canvasEl, config) {
  if (chartRegistry.has(id)) {
    try {
      chartRegistry.get(id).destroy();
    } catch {
      // ignore
    }
    chartRegistry.delete(id);
  }
  if (!canvasEl) return null;
  const ctx = canvasEl.getContext("2d");
  if (!ctx) return null;
  const instance = new Chart(ctx, config);
  chartRegistry.set(id, instance);
  return instance;
}

export function renderAllAdminCharts(analytics, canvasMap, marketplace = null) {
  destroyAllAdminCharts();
  if (!analytics || !canvasMap) return;

  const t = resolveChartTokens();
  const reduced = isReducedMotion();

  // 1. Daily revenue (bars) + bookings (dashed line with rotated square points, second axis)
  const daily = Array.isArray(analytics.daily_revenue) ? analytics.daily_revenue : [];
  if (canvasMap.daily) {
    const opts = baseCartesianOptions(t, reduced);
    opts.plugins.tooltip.callbacks = {
      label: (ctx) =>
        ctx.dataset.yAxisID === "yRev"
          ? `${ctx.dataset.label}: ${formatRs(ctx.parsed.y)}`
          : `${ctx.dataset.label}: ${ctx.parsed.y}`,
    };
    opts.scales.yRev = {
      type: "linear",
      position: "left",
      beginAtZero: true,
      title: { display: true, text: "Revenue (Rs)", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: {
        color: t.muted,
        callback: (val) => formatRs(val),
        font: { family: t.fontMono, size: 11 },
      },
      grid: { color: t.grid },
    };
    opts.scales.yCount = {
      type: "linear",
      position: "right",
      beginAtZero: true,
      title: { display: true, text: "Bookings", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: { precision: 0, color: t.muted, font: { family: t.fontMono, size: 11 } },
      grid: { drawOnChartArea: false },
    };

    createOrReplaceChart("daily", canvasMap.daily, {
      type: "bar",
      data: {
        labels: daily.map((d) => d.date),
        datasets: [
          {
            type: "bar",
            label: "Revenue (Rs)",
            data: daily.map((d) => d.revenue_rs),
            backgroundColor: t.chart1,
            borderColor: t.chart2,
            borderWidth: 1.5,
            borderRadius: 4,
            yAxisID: "yRev",
            order: 2,
          },
          {
            type: "line",
            label: "Bookings",
            data: daily.map((d) => d.bookings),
            borderColor: t.chart2,
            backgroundColor: t.chart3,
            pointBackgroundColor: t.chart3,
            pointBorderColor: t.chart2,
            pointBorderWidth: 1.5,
            borderWidth: 2,
            borderDash: [6, 4],
            pointStyle: "rectRot",
            pointRadius: 4,
            tension: 0.25,
            yAxisID: "yCount",
            order: 1,
          },
        ],
      },
      options: opts,
    });
  }

  // 2. Hourly arrivals (bars) + avg occupancy % (dashed line with triangles, second axis)
  const hourly = Array.isArray(analytics.hourly_peaks) ? analytics.hourly_peaks : [];
  if (canvasMap.hourly) {
    const opts = baseCartesianOptions(t, reduced);
    opts.plugins.tooltip.callbacks = {
      label: (ctx) =>
        ctx.dataset.yAxisID === "yPct"
          ? `${ctx.dataset.label}: ${ctx.parsed.y}%`
          : `${ctx.dataset.label}: ${ctx.parsed.y}`,
    };
    opts.scales.yCount = {
      type: "linear",
      position: "left",
      beginAtZero: true,
      title: { display: true, text: "Arrivals", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: { precision: 0, color: t.muted, font: { family: t.fontMono, size: 11 } },
      grid: { color: t.grid },
    };
    opts.scales.yPct = {
      type: "linear",
      position: "right",
      beginAtZero: true,
      suggestedMax: 100,
      title: { display: true, text: "Avg Occupancy %", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: { color: t.muted, callback: (v) => `${v}%`, font: { family: t.fontMono, size: 11 } },
      grid: { drawOnChartArea: false },
    };

    createOrReplaceChart("hourly", canvasMap.hourly, {
      type: "bar",
      data: {
        labels: hourly.map((h) => h.label),
        datasets: [
          {
            type: "bar",
            label: "Arrivals",
            data: hourly.map((h) => h.arrivals),
            backgroundColor: t.chart1,
            borderColor: t.chart2,
            borderWidth: 1.5,
            borderRadius: 4,
            yAxisID: "yCount",
            order: 2,
          },
          {
            type: "line",
            label: "Avg Occupancy %",
            data: hourly.map((h) => h.avg_occupancy_pct),
            borderColor: t.chart2,
            backgroundColor: t.chart3,
            pointBackgroundColor: t.chart3,
            pointBorderColor: t.chart2,
            pointBorderWidth: 1.5,
            borderWidth: 2.5,
            borderDash: [5, 3],
            pointStyle: "triangle",
            pointRadius: 4,
            tension: 0.25,
            yAxisID: "yPct",
            order: 1,
          },
        ],
      },
      options: opts,
    });
  }

  // 3. Weekday demand and revenue
  const weekday = Array.isArray(analytics.weekday_demand) ? analytics.weekday_demand : [];
  if (canvasMap.weekday) {
    const opts = baseCartesianOptions(t, reduced);
    opts.plugins.tooltip.callbacks = {
      label: (ctx) =>
        ctx.dataset.yAxisID === "yRev"
          ? `${ctx.dataset.label}: ${formatRs(ctx.parsed.y)}`
          : `${ctx.dataset.label}: ${ctx.parsed.y}`,
    };
    opts.scales.yRev = {
      type: "linear",
      position: "left",
      beginAtZero: true,
      title: { display: true, text: "Revenue (Rs)", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: { color: t.muted, callback: (v) => formatRs(v), font: { family: t.fontMono, size: 11 } },
      grid: { color: t.grid },
    };
    opts.scales.yCount = {
      type: "linear",
      position: "right",
      beginAtZero: true,
      title: { display: true, text: "Bookings", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: { precision: 0, color: t.muted, font: { family: t.fontMono, size: 11 } },
      grid: { drawOnChartArea: false },
    };

    createOrReplaceChart("weekday", canvasMap.weekday, {
      type: "bar",
      data: {
        labels: weekday.map((w) => w.weekday),
        datasets: [
          {
            type: "bar",
            label: "Revenue (Rs)",
            data: weekday.map((w) => w.revenue_rs),
            backgroundColor: t.chart1,
            borderColor: t.chart2,
            borderWidth: 1.5,
            borderRadius: 4,
            yAxisID: "yRev",
            order: 2,
          },
          {
            type: "line",
            label: "Bookings",
            data: weekday.map((w) => w.bookings),
            borderColor: t.chart6,
            backgroundColor: t.chart5,
            pointBackgroundColor: t.chart5,
            pointBorderColor: t.chart2,
            pointBorderWidth: 1.5,
            borderWidth: 2,
            borderDash: [8, 3],
            pointStyle: "circle",
            pointRadius: 4,
            tension: 0.25,
            yAxisID: "yCount",
            order: 1,
          },
        ],
      },
      options: opts,
    });
  }

  // 4. Vehicle mix (doughnut): CAR = chart-2 (solid dark slate), BIKE = chart-1 (emerald green diagonal hatch)
  const vmix = Array.isArray(analytics.vehicle_mix) ? analytics.vehicle_mix : [];
  if (canvasMap.vehicle) {
    const bikeHatch = createDiagonalHatchPattern(t.chart1, t.chart5, canvasMap.vehicle);
    const colorForType = (vt) => (String(vt).toUpperCase() === "CAR" ? t.chart2 : bikeHatch);
    createOrReplaceChart("vehicle", canvasMap.vehicle, {
      type: "doughnut",
      data: {
        labels: vmix.map((v) => v.vehicle_type),
        datasets: [
          {
            label: "Vehicle Mix",
            data: vmix.map((v) => v.count),
            backgroundColor: vmix.map((v) => colorForType(v.vehicle_type)),
            borderColor: t.surface,
            borderWidth: 2,
            hoverOffset: 4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: reduced ? false : { duration: 480 },
        cutout: "58%",
        plugins: {
          legend: {
            display: true,
            position: "bottom",
            labels: {
              color: t.text,
              usePointStyle: true,
              boxWidth: 12,
              font: { family: t.fontSans, size: 12, weight: "600" },
            },
          },
          tooltip: {
            backgroundColor: t.chart2,
            titleColor: t.surface,
            bodyColor: t.surface,
            padding: 10,
            cornerRadius: 8,
            callbacks: {
              label: (ctx) => {
                const row = vmix[ctx.dataIndex];
                if (!row) return String(ctx.parsed);
                return `${row.vehicle_type}: ${row.count} bookings (${formatRs(row.revenue_rs)})`;
              },
            },
          },
        },
      },
    });
  }

  // 5. Zone revenue & utilization
  const zones = Array.isArray(analytics.zone_utilization) ? analytics.zone_utilization : [];
  if (canvasMap.zone) {
    const opts = baseCartesianOptions(t, reduced);
    opts.plugins.tooltip.callbacks = {
      label: (ctx) => {
        const z = zones[ctx.dataIndex];
        if (ctx.dataset.yAxisID === "yRev") {
          return `${ctx.dataset.label}: ${formatRs(ctx.parsed.y)}`;
        }
        return z
          ? `${ctx.dataset.label}: ${ctx.parsed.y} (Live occupied: ${z.current_occupied}/${z.total_slots})`
          : `${ctx.dataset.label}: ${ctx.parsed.y}`;
      },
    };
    opts.scales.yRev = {
      type: "linear",
      position: "left",
      beginAtZero: true,
      title: { display: true, text: "Revenue (Rs)", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: { color: t.muted, callback: (v) => formatRs(v), font: { family: t.fontMono, size: 11 } },
      grid: { color: t.grid },
    };
    opts.scales.yCount = {
      type: "linear",
      position: "right",
      beginAtZero: true,
      title: { display: true, text: "Bookings", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: { precision: 0, color: t.muted, font: { family: t.fontMono, size: 11 } },
      grid: { drawOnChartArea: false },
    };

    createOrReplaceChart("zone", canvasMap.zone, {
      type: "bar",
      data: {
        labels: zones.map((z) => `Zone ${z.zone}`),
        datasets: [
          {
            label: "Revenue (Rs)",
            data: zones.map((z) => z.revenue_rs),
            backgroundColor: t.chart1,
            borderColor: t.chart2,
            borderWidth: 1.5,
            borderRadius: 4,
            yAxisID: "yRev",
          },
          {
            label: "Bookings",
            data: zones.map((z) => z.bookings),
            backgroundColor: createDiagonalHatchPattern(t.chart3, t.chart1, canvasMap.zone),
            borderColor: t.chart2,
            borderWidth: 1.5,
            borderRadius: 4,
            yAxisID: "yCount",
          },
        ],
      },
      options: opts,
    });
  }

  // 6. Occupancy timeline (area/line)
  const occ = Array.isArray(analytics.occupancy_trend) ? analytics.occupancy_trend : [];
  if (canvasMap.occupancy) {
    const opts = baseCartesianOptions(t, reduced);
    opts.plugins.tooltip.callbacks = {
      title: (items) => {
        const idx = items?.[0]?.dataIndex;
        const point = idx != null ? occ[idx] : null;
        return point ? formatLocalDateTime(point.timestamp, DISPLAY_TZ, false) : "";
      },
      label: (ctx) => {
        const point = occ[ctx.dataIndex];
        return point
          ? `Occupancy: ${point.occupancy_pct}% (${point.occupied_slots}/${point.total_slots} slots)`
          : `${ctx.parsed.y}%`;
      },
    };
    opts.scales.y = {
      type: "linear",
      beginAtZero: true,
      suggestedMax: 100,
      title: { display: true, text: "Occupancy %", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: { color: t.muted, callback: (v) => `${v}%`, font: { family: t.fontMono, size: 11 } },
      grid: { color: t.grid },
    };

    createOrReplaceChart("occupancy", canvasMap.occupancy, {
      type: "line",
      data: {
        labels: occ.map((p) => formatLocalDateTime(p.timestamp, DISPLAY_TZ, false).replace(" IST", "")),
        datasets: [
          {
            label: "Lot Occupancy %",
            data: occ.map((p) => p.occupancy_pct),
            borderColor: t.chart1,
            backgroundColor: t.areaFill,
            pointBackgroundColor: t.chart3,
            pointBorderColor: t.chart2,
            pointBorderWidth: 1.5,
            borderWidth: 2.5,
            pointStyle: "circle",
            pointRadius: occ.length > 40 ? 1.5 : 3,
            pointHoverRadius: 5,
            fill: true,
            tension: 0.25,
          },
        ],
      },
      options: opts,
    });
  }

  // 7. Marketplace Commission by Day (stacked Owner Net + Platform Fee bars)
  const commDays = Array.isArray(marketplace?.commission_by_day) ? marketplace.commission_by_day : [];
  if (canvasMap.commission) {
    const opts = baseCartesianOptions(t, reduced);
    opts.plugins.tooltip.callbacks = {
      label: (ctx) => {
        const pt = commDays[ctx.dataIndex];
        if (!pt) return `${ctx.dataset.label}: ${formatRs(ctx.parsed.y)}`;
        return `${ctx.dataset.label}: ${formatRs(ctx.parsed.y)} (Gross ${formatRs(pt.gross_rs)} · ${pt.completed_bookings} booking${pt.completed_bookings === 1 ? "" : "s"})`;
      },
    };
    opts.scales.x.stacked = true;
    opts.scales.y = {
      type: "linear",
      stacked: true,
      beginAtZero: true,
      title: { display: true, text: "Amount (Rs)", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: { color: t.muted, callback: (v) => formatRs(v), font: { family: t.fontMono, size: 11 } },
      grid: { color: t.grid },
    };

    const feeHatch = createDiagonalHatchPattern(t.chart1, t.chart5, canvasMap.commission);
    createOrReplaceChart("commission", canvasMap.commission, {
      type: "bar",
      data: {
        labels: commDays.map((d) => String(d.date || "").slice(5)),
        datasets: [
          {
            label: "Owner Net (Rs)",
            data: commDays.map((d) => d.owner_net_rs),
            backgroundColor: t.chart2,
            _spMetaColors: t.chart2,
            borderColor: t.chart2,
            borderWidth: 1.5,
            borderRadius: 4,
            stack: "mkt",
          },
          {
            label: "Platform Fee (Rs)",
            data: commDays.map((d) => d.platform_fee_rs),
            backgroundColor: feeHatch,
            _spMetaColors: t.chart1,
            borderColor: t.chart2,
            borderWidth: 1.5,
            borderRadius: 4,
            stack: "mkt",
          },
        ],
      },
      options: opts,
    });
  }

  // 8. Negotiations by Outcome (bar chart across Emerald Slate colorway tokens)
  const negStats = marketplace?.negotiations || {};
  if (canvasMap.negotiations) {
    const openedTotal = Number(negStats.opened || 0);
    const accepted = Number(negStats.accepted || 0);
    const rejected = Number(negStats.rejected || 0);
    const expired = Number(negStats.expired || 0);
    const withdrawn = Number(negStats.withdrawn || 0);
    const unavailable = Number(negStats.unavailable || 0);
    const stillOpen = Math.max(0, openedTotal - accepted - rejected - expired - withdrawn - unavailable);
    const outcomeRows = [
      { label: "Accepted", count: accepted, color: t.chart1 },
      { label: "Rejected", count: rejected, color: t.chart4 },
      { label: "Expired", count: expired, color: t.chart6 },
      { label: "Open", count: stillOpen, color: t.chart3 },
      { label: "Withdrawn", count: withdrawn, color: t.chart5 },
      { label: "Unavailable", count: unavailable, color: t.chart2 },
    ];
    const opts = baseCartesianOptions(t, reduced);
    opts.plugins.legend.display = false;
    opts.plugins.tooltip.callbacks = {
      label: (ctx) => {
        const count = Number(ctx.parsed.y || 0);
        const pct = openedTotal > 0 ? Math.round((count / openedTotal) * 1000) / 10 : 0;
        return `${ctx.label}: ${count} (${pct}% of ${openedTotal})`;
      },
    };
    opts.scales.y = {
      type: "linear",
      beginAtZero: true,
      title: { display: true, text: "Negotiations", color: t.muted, font: { family: t.fontSans, size: 11 } },
      ticks: { precision: 0, color: t.muted, font: { family: t.fontMono, size: 11 } },
      grid: { color: t.grid },
    };

    createOrReplaceChart("negotiations", canvasMap.negotiations, {
      type: "bar",
      data: {
        labels: outcomeRows.map((o) => o.label),
        datasets: [
          {
            label: "Negotiation Outcomes",
            data: outcomeRows.map((o) => o.count),
            backgroundColor: outcomeRows.map((o) => o.color),
            _spMetaColors: outcomeRows.map((o) => o.color),
            borderColor: t.chart2,
            borderWidth: 1.5,
            borderRadius: 6,
          },
        ],
      },
      options: opts,
    });
  }
}

export function renderHostEarningsChart(last30Days, canvasEl) {
  if (!canvasEl) return null;
  const t = resolveChartTokens();
  const reduced = isReducedMotion();
  const rows = Array.isArray(last30Days) ? last30Days : [];
  const opts = baseCartesianOptions(t, reduced);
  opts.animation = reduced ? false : { duration: 420 };
  opts.plugins.tooltip.callbacks = {
    title: (items) => {
      const idx = items?.[0]?.dataIndex;
      const point = idx != null ? rows[idx] : null;
      return point ? String(point.date || "") : "";
    },
    label: (ctx) => {
      const point = rows[ctx.dataIndex];
      if (!point) return formatRs(ctx.parsed.y);
      return `Net: ${formatRs(point.net)} | Gross: ${formatRs(point.gross)} | Fee: ${formatRs(point.platform_fee)}`;
    },
  };
  opts.scales.y = {
    type: "linear",
    beginAtZero: true,
    title: { display: true, text: "Net Earnings (Rs)", color: t.muted, font: { family: t.fontSans, size: 11 } },
    ticks: { color: t.muted, callback: (v) => formatRs(v), font: { family: t.fontMono, size: 11 } },
    grid: { color: t.grid },
  };

  return createOrReplaceChart("host_earnings_30d", canvasEl, {
    type: "bar",
    data: {
      labels: rows.map((p) => String(p.date || "").slice(5)),
      datasets: [
        {
          label: "Daily Net Earnings (Rs)",
          data: rows.map((p) => Number(p.net || 0)),
          backgroundColor: t.chart1,
          borderColor: t.chart2,
          borderWidth: 1.5,
          borderRadius: 4,
        },
      ],
    },
    options: opts,
  });
}
