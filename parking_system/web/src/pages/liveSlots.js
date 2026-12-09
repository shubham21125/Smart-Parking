import { POLL_INTERVAL_MS } from "../config.js";
import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { formatLocalDateTime } from "../utils/time.js";
import { createVisibilityPoller } from "../utils/poller.js";
import { getSlots } from "../api/slots.js";
import { fetchVisionFrameBlob, getVisionStatus } from "../api/vision.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderKpiCard } from "../ui/kpiCard.js";
import { renderCard } from "../ui/card.js";
import { renderSlotCard, updateSlotCardInPlace } from "../ui/slotCard.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderButton } from "../ui/button.js";
import { renderAlertHead } from "../ui/alert.js";
import { iconSvg } from "../ui/icons.js";
import {
  animateGridFlip,
  animateSlotStatusChange,
  createSlotIdleController,
  crossfadeCameraLayers,
  initCameraOverlayAnimations,
  tweenKpiValue,
} from "../animations/liveSlots.js";
import { gsap } from "../animations/setup.js";

const STATUS_RANK = {
  VACANT: 0,
  RESERVED: 1,
  OCCUPIED: 2,
  MAINTENANCE: 3,
};

let mounted = false;
let poller = null;
let idleCtrl = null;
let camOverlayCleanup = null;
let cleanupFns = [];
const liveBlobUrls = new Set();

function slotSublabel(slot) {
  const count = Array.isArray(slot.upcoming_bookings) ? slot.upcoming_bookings.length : 0;
  if (slot.status === "MAINTENANCE") return "Disabled";
  if (slot.status === "OCCUPIED") return slot.cv_occupied ? "CV detected" : "Active booking";
  if (slot.status === "RESERVED") return "Booked window";
  return count > 0 ? `${count} upcoming` : "Free now";
}

function sortSlotsList(list, sortMode) {
  const copy = [...list];
  if (sortMode === "available") {
    copy.sort((a, b) => {
      const rankDiff = (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9);
      if (rankDiff !== 0) return rankDiff;
      return a.label.localeCompare(b.label);
    });
  } else {
    copy.sort((a, b) => a.label.localeCompare(b.label));
  }
  return copy;
}

function revokeBlobUrl(url) {
  if (!url) return;
  if (liveBlobUrls.has(url)) {
    liveBlobUrls.delete(url);
  }
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore revoke errors
  }
}

export function mount(container, ctx) {
  mounted = true;
  cleanupFns = [];

  let zoneFilter = "ALL";
  let sortMode = "label";
  let activeLayer = 0;
  const layerUrls = [null, null];
  let hasFirstFrame = false;
  let lastSlots = [];

  const cardNodes = new Map();
  const prevStatuses = new Map();
  const zoneSections = new Map();

  setSafeHtml(
    container,
    html`<div class="u-stack">
      ${renderPageHeader({
        title: "Live Slots",
        subtitle: "Annotated OpenCV camera feed and real-time slot occupancy synced every 2 s.",
        icon: "camera",
        actions: html`<span class="sp-live-badge" id="live-badge">
            <span class="sp-live-badge__icon" id="live-badge-icon" aria-hidden="true">${iconSvg("clock", { size: 16 })}</span>
            <span id="live-badge-text">CONNECTING</span>
          </span>
          <span class="sp-live-meta" id="live-last-updated">Last updated: —</span>`,
      })}

      <div class="sp-alert sp-alert--error" id="live-offline-banner" hidden role="alert">
        ${renderAlertHead("error")}
        <div class="u-cluster" style="justify-content: space-between; width: 100%;">
          <span>Cannot reach backend API. Polling will recover automatically once uvicorn is back online.</span>
          ${renderButton({ label: "Retry Now", size: "sm", icon: "refresh", id: "live-retry-btn" })}
        </div>
      </div>

      <section class="sp-grid sp-grid--4" aria-label="Live lot KPIs">
        ${renderKpiCard({
          id: "live-kpi-free",
          label: "Free / Total",
          value: html`<span id="live-val-free">—</span><span class="u-muted"> / </span><span id="live-val-total">—</span>`,
          delta: "VACANT slots",
          tone: "vacant",
        })}
        ${renderKpiCard({
          id: "live-kpi-occ",
          label: "Occupied",
          value: html`<span id="live-val-occ">—</span>`,
          delta: "CV or ACTIVE",
          tone: "occupied",
        })}
        ${renderKpiCard({
          id: "live-kpi-res",
          label: "Reserved",
          value: html`<span id="live-val-res">—</span>`,
          delta: "Within 15-min window",
          tone: "reserved",
        })}
        ${renderKpiCard({
          id: "live-kpi-cam",
          label: "Camera Feed",
          value: html`<span id="live-val-cam">Starting...</span>`,
          delta: "synthetic",
          tone: "online",
        })}
      </section>

      <div class="sp-live-layout">
        ${renderCard({
          title: "Live Camera Feed",
          subtitle: "Double-buffered frame cross-fade with corner ROI overlay.",
          icon: "camera",
          body: html`<div class="u-stack">
            <div class="sp-cam-panel" id="live-cam-panel">
              <img class="sp-cam-panel__img" data-cam-img="0" alt="Annotated live parking lot feed" />
              <img class="sp-cam-panel__img" data-cam-img="1" alt="" aria-hidden="true" />
              <div class="sp-skeleton sp-cam-panel__skeleton" id="live-cam-skeleton" role="status" aria-label="Loading camera frame"></div>
              <div class="sp-cam-panel__offline" id="live-cam-offline" hidden>
                <strong>Camera Offline</strong>
                <span class="sp-cam-panel__offline-sub">Vision worker retrying automatically...</span>
              </div>
              <div class="sp-cam-panel__scanline" data-cam-scanline aria-hidden="true"></div>
              <div class="sp-scanner__bracket sp-scanner__bracket--tl sp-cam-panel__bracket" aria-hidden="true"></div>
              <div class="sp-scanner__bracket sp-scanner__bracket--tr sp-cam-panel__bracket" aria-hidden="true"></div>
              <div class="sp-scanner__bracket sp-scanner__bracket--bl sp-cam-panel__bracket" aria-hidden="true"></div>
              <div class="sp-scanner__bracket sp-scanner__bracket--br sp-cam-panel__bracket" aria-hidden="true"></div>
            </div>
            <div class="u-cluster" style="justify-content: space-between;">
              <span class="sp-live-meta" id="live-cam-source">Source: —</span>
              <span class="sp-live-meta" id="live-cam-updated">Frame: —</span>
            </div>
          </div>`,
        })}

        ${renderCard({
          title: "Slot Status Grid",
          subtitle: "Updates in place every 2 s; only changed slots animate.",
          icon: "car",
          body: html`<div>
            <div class="sp-live-toolbar">
              <div class="u-cluster" role="group" aria-label="Filter by zone" id="live-zone-filters">
                <button type="button" class="sp-btn sp-btn--sm sp-btn--primary" data-zone-filter="ALL">All Zones</button>
                <button type="button" class="sp-btn sp-btn--sm" data-zone-filter="A">Zone A</button>
                <button type="button" class="sp-btn sp-btn--sm" data-zone-filter="B">Zone B</button>
              </div>
              <button type="button" class="sp-btn sp-btn--sm" id="live-sort-toggle">Order: Label</button>
            </div>

            <div class="sp-live-zones" id="live-zones-container">
              <div class="sp-skeleton sp-skeleton--card" id="live-grid-skeleton" role="status" aria-label="Loading slot grid"></div>
            </div>

            <div class="sp-live-legend" aria-label="Slot status legend">
              ${renderStatusChip("VACANT")}
              ${renderStatusChip("OCCUPIED")}
              ${renderStatusChip("RESERVED")}
              ${renderStatusChip("MAINTENANCE")}
            </div>
          </div>`,
        })}
      </div>
    </div>`
  );

  const badgeEl = container.querySelector("#live-badge");
  const badgeIconEl = container.querySelector("#live-badge-icon");
  const badgeTextEl = container.querySelector("#live-badge-text");
  const camKpiEl = container.querySelector("#live-kpi-cam");
  const lastUpdatedEl = container.querySelector("#live-last-updated");
  const offlineBanner = container.querySelector("#live-offline-banner");
  const freeValEl = container.querySelector("#live-val-free");
  const totalValEl = container.querySelector("#live-val-total");
  const occValEl = container.querySelector("#live-val-occ");
  const resValEl = container.querySelector("#live-val-res");
  const camValEl = container.querySelector("#live-val-cam");
  const camDeltaEl = container.querySelector("#live-kpi-cam .sp-kpi__delta");
  const camPanelEl = container.querySelector("#live-cam-panel");
  const camImgs = [
    container.querySelector('[data-cam-img="0"]'),
    container.querySelector('[data-cam-img="1"]'),
  ];
  const camSkeletonEl = container.querySelector("#live-cam-skeleton");
  const camOfflineEl = container.querySelector("#live-cam-offline");
  const camSourceEl = container.querySelector("#live-cam-source");
  const camUpdatedEl = container.querySelector("#live-cam-updated");
  const zonesContainer = container.querySelector("#live-zones-container");
  const sortToggleBtn = container.querySelector("#live-sort-toggle");
  const filterBtns = Array.from(container.querySelectorAll("[data-zone-filter]"));

  idleCtrl = createSlotIdleController(zonesContainer);
  camOverlayCleanup = initCameraOverlayAnimations(camPanelEl);

  const applyFilterAndSortToDom = () => {
    if (!lastSlots.length) return;
    const byZone = new Map();
    for (const s of lastSlots) {
      if (!byZone.has(s.zone)) byZone.set(s.zone, []);
      byZone.get(s.zone).push(s);
    }

    for (const [zone, sectionEl] of zoneSections.entries()) {
      const visible = zoneFilter === "ALL" || zoneFilter === zone;
      sectionEl.hidden = !visible;
      const gridEl = sectionEl.querySelector(".sp-zone-grid");
      const sorted = sortSlotsList(byZone.get(zone) || [], sortMode);
      sorted.forEach((slot) => {
        const node = cardNodes.get(slot.id);
        if (node && gridEl) {
          gridEl.appendChild(node);
        }
      });
    }
  };

  const syncZoneFilterButtons = () => {
    filterBtns.forEach((btn) => {
      const active = btn.getAttribute("data-zone-filter") === zoneFilter;
      btn.classList.toggle("sp-btn--primary", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  };

  filterBtns.forEach((btn) => {
    const onClick = () => {
      const next = btn.getAttribute("data-zone-filter");
      if (next === zoneFilter) return;
      zoneFilter = next;
      syncZoneFilterButtons();
      animateGridFlip(zonesContainer, applyFilterAndSortToDom);
    };
    btn.addEventListener("click", onClick);
    cleanupFns.push(() => btn.removeEventListener("click", onClick));
  });

  if (sortToggleBtn) {
    const onSortClick = () => {
      sortMode = sortMode === "label" ? "available" : "label";
      sortToggleBtn.textContent = sortMode === "available" ? "Order: Available First" : "Order: Label";
      animateGridFlip(zonesContainer, applyFilterAndSortToDom);
    };
    sortToggleBtn.addEventListener("click", onSortClick);
    cleanupFns.push(() => sortToggleBtn.removeEventListener("click", onSortClick));
  }

  const updateSlotsGrid = (slots) => {
    lastSlots = slots;
    const isInitialBuild = cardNodes.size === 0;

    if (isInitialBuild) {
      const byZone = new Map();
      slots.forEach((s) => {
        if (!byZone.has(s.zone)) byZone.set(s.zone, []);
        byZone.get(s.zone).push(s);
      });

      const zoneNames = Array.from(byZone.keys()).sort();
      zonesContainer.replaceChildren();

      zoneNames.forEach((zone) => {
        const section = document.createElement("section");
        section.className = "sp-zone-section";
        section.dataset.zone = zone;
        setSafeHtml(
          section,
          html`<div class="sp-zone-section__title">Zone ${zone}</div>
            <div class="sp-zone-grid"></div>`
        );
        const gridEl = section.querySelector(".sp-zone-grid");
        const zoneSlots = sortSlotsList(byZone.get(zone), sortMode);

        zoneSlots.forEach((slot) => {
          const holder = document.createElement("div");
          setSafeHtml(
            holder,
            renderSlotCard({
              id: slot.id,
              label: slot.label,
              status: slot.status,
              sublabel: slotSublabel(slot),
            })
          );
          const cardEl = holder.firstElementChild;
          cardNodes.set(slot.id, cardEl);
          prevStatuses.set(slot.id, slot.status);
          gridEl.appendChild(cardEl);
          idleCtrl.syncCardIdle(cardEl, slot.status);
        });

        zoneSections.set(zone, section);
        zonesContainer.appendChild(section);
      });
      return;
    }

    // Subsequent polls: diff-only updates on existing DOM nodes
    slots.forEach((slot) => {
      const cardEl = cardNodes.get(slot.id);
      if (!cardEl) return;
      const oldStatus = prevStatuses.get(slot.id);
      const nextSub = slotSublabel(slot);

      if (oldStatus !== slot.status) {
        prevStatuses.set(slot.id, slot.status);
        updateSlotCardInPlace(cardEl, { status: slot.status, sublabel: nextSub });
        idleCtrl.syncCardIdle(cardEl, slot.status);
        animateSlotStatusChange(cardEl, ctx.gsapCtx);
      } else {
        const subEl = cardEl.querySelector("[data-slot-sub]");
        if (subEl && subEl.textContent !== nextSub) {
          subEl.textContent = nextSub;
        }
      }
    });

    if (sortMode === "available") {
      applyFilterAndSortToDom();
    }
  };

  const applyFrameBlob = async (blob, signal) => {
    if (!mounted || signal.aborted) return;
    const nextUrl = URL.createObjectURL(blob);
    liveBlobUrls.add(nextUrl);

    const nextLayer = 1 - activeLayer;
    const prevLayer = activeLayer;
    const nextImg = camImgs[nextLayer];
    const prevImg = camImgs[prevLayer];
    const prevUrl = layerUrls[prevLayer];

    nextImg.src = nextUrl;
    try {
      await nextImg.decode();
    } catch {
      // fallback if image decode throws on rapid abort
    }

    if (!mounted || signal.aborted) {
      revokeBlobUrl(nextUrl);
      return;
    }

    if (!hasFirstFrame) {
      camSkeletonEl.hidden = true;
    }

    await crossfadeCameraLayers(nextImg, prevImg, { isFirst: !hasFirstFrame });

    if (!mounted || signal.aborted) {
      revokeBlobUrl(nextUrl);
      return;
    }

    activeLayer = nextLayer;
    layerUrls[nextLayer] = nextUrl;
    hasFirstFrame = true;

    if (prevUrl && prevUrl !== nextUrl) {
      revokeBlobUrl(prevUrl);
      layerUrls[prevLayer] = null;
    }
  };

  const setCamVisualState = (mode) => {
    if (camKpiEl) {
      camKpiEl.classList.toggle("sp-kpi--online", mode === "online");
      camKpiEl.classList.toggle("sp-kpi--offline", mode === "offline");
      camKpiEl.classList.toggle("sp-kpi--reserved", mode === "starting");
    }
    if (badgeIconEl) {
      const iconName = mode === "online" ? "online" : mode === "offline" ? "offline" : "clock";
      setSafeHtml(badgeIconEl, iconSvg(iconName, { size: 16 }));
    }
  };

  const setOfflineVisual = () => {
    if (!mounted) return;
    offlineBanner.hidden = false;
    badgeEl.classList.remove("sp-live-badge--online");
    badgeEl.classList.add("sp-live-badge--offline");
    setCamVisualState("offline");
    badgeTextEl.textContent = "OFFLINE";
    camValEl.textContent = "Offline";
    if (camDeltaEl) camDeltaEl.textContent = "Backend unreachable";
  };

  const pollOnce = async (signal) => {
    const [slotsResult, statusResult, frameResult] = await Promise.allSettled([
      getSlots(signal),
      getVisionStatus(signal),
      fetchVisionFrameBlob(signal),
    ]);

    if (!mounted || signal.aborted) return;

    const slotsOk = slotsResult.status === "fulfilled";
    const statusOk = statusResult.status === "fulfilled";

    if (!slotsOk && !statusOk) {
      const reason = slotsResult.reason || statusResult.reason;
      if (reason?.name === "AbortError") return;
      setOfflineVisual();
      return;
    }

    offlineBanner.hidden = true;

    if (slotsOk && Array.isArray(slotsResult.value)) {
      const slots = slotsResult.value;
      const total = slots.length;
      const free = slots.filter((s) => s.status === "VACANT").length;
      const occupied = slots.filter((s) => s.status === "OCCUPIED").length;
      const reserved = slots.filter((s) => s.status === "RESERVED").length;

      tweenKpiValue(freeValEl, free, { ctx: ctx.gsapCtx });
      totalValEl.textContent = String(total);
      tweenKpiValue(occValEl, occupied, { ctx: ctx.gsapCtx });
      tweenKpiValue(resValEl, reserved, { ctx: ctx.gsapCtx });

      updateSlotsGrid(slots);
      lastUpdatedEl.textContent = `Last updated: ${formatLocalDateTime(new Date().toISOString(), undefined, true)}`;
    }

    if (statusOk && statusResult.value) {
      const vs = statusResult.value;
      const camSt = vs.status || "unknown";
      const isOnline = camSt === "online";
      const isCamOffline = camSt === "camera offline";

      badgeEl.classList.toggle("sp-live-badge--online", isOnline);
      badgeEl.classList.toggle("sp-live-badge--offline", !isOnline);
      setCamVisualState(isOnline ? "online" : isCamOffline ? "offline" : "starting");
      badgeTextEl.textContent = isOnline ? "LIVE" : isCamOffline ? "CAM OFFLINE" : "STARTING";

      camValEl.textContent = isOnline ? "Online" : isCamOffline ? "Camera Offline" : "Starting";
      if (camDeltaEl) camDeltaEl.textContent = vs.source || "synthetic";
      camSourceEl.textContent = `Source: ${vs.source || "synthetic"}`;
      camUpdatedEl.textContent = `Frame: ${formatLocalDateTime(vs.last_update, undefined, true)}`;
      camOfflineEl.hidden = !isCamOffline;
    }

    if (frameResult.status === "fulfilled" && frameResult.value) {
      await applyFrameBlob(frameResult.value, signal);
    } else if (frameResult.status === "rejected") {
      const err = frameResult.reason;
      if (err?.status === 503 && !hasFirstFrame) {
        // Worker still starting: keep skeleton visible instead of a blank box
        camSkeletonEl.hidden = false;
      }
    }
  };

  poller = createVisibilityPoller(pollOnce, POLL_INTERVAL_MS, ctx.signal);
  poller.start();

  const retryBtn = container.querySelector("#live-retry-btn");
  if (retryBtn) {
    const onRetry = () => pollOnce(ctx.signal);
    retryBtn.addEventListener("click", onRetry);
    cleanupFns.push(() => retryBtn.removeEventListener("click", onRetry));
  }
}

export function stopActivity() {
  poller?.stop();
  poller = null;
}

export function unmount() {
  mounted = false;
  stopActivity();
  cleanupFns.forEach((fn) => fn());
  cleanupFns = [];
  idleCtrl?.destroy();
  idleCtrl = null;
  camOverlayCleanup?.();
  camOverlayCleanup = null;

  gsap.killTweensOf(
    "[data-cam-img], #live-val-free, #live-val-occ, #live-val-res, [data-slot-id], [data-slot-ring], [data-slot-glow], [data-cam-scanline], [data-live-dot]"
  );

  document.querySelectorAll("[data-cam-img]").forEach((img) => {
    img.removeAttribute("src");
  });

  for (const url of Array.from(liveBlobUrls)) {
    revokeBlobUrl(url);
  }
  liveBlobUrls.clear();
}
