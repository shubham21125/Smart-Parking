import { DISPLAY_TZ } from "../config.js";
import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { formatRs } from "../utils/money.js";
import {
  formatLocalTimeOnly,
  getZonedTodayString,
  zonedInputToUtcIso,
} from "../utils/time.js";
import {
  formatAccuracyText,
  formatDistance,
  formatWalkApprox,
  isLowAccuracy,
  requestBrowserLocation,
} from "../utils/location.js";
import { getPublicConfig } from "../api/config.js";
import { searchListings } from "../api/listings.js";
import { createMapView } from "../ui/mapView.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderAlertHead } from "../ui/alert.js";
import { renderEmptyState } from "../ui/emptyState.js";
import { renderSkeleton } from "../ui/skeleton.js";
import { iconSvg } from "../ui/icons.js";
import {
  animateLocationPulse,
  animateMarkerPopIn,
  animateSearchResultsIn,
  captureResultCardsFlip,
  playResultCardsFlip,
} from "../animations/find.js";
import { isReducedMotion } from "../animations/setup.js";

const NOW_DURATIONS = [60, 120, 180, 240];
const CHOOSE_DURATIONS = [
  { mins: 30, label: "30 mins" },
  { mins: 60, label: "1 hour" },
  { mins: 120, label: "2 hours" },
  { mins: 180, label: "3 hours" },
  { mins: 240, label: "4 hours" },
  { mins: 480, label: "8 hours" },
  { mins: 720, label: "12 hours" },
];

function zoomForRadius(km) {
  if (km <= 1) return 15;
  if (km <= 2) return 14;
  if (km <= 5) return 13;
  return 12;
}

function defaultStartTimeNextSlot() {
  const future = new Date(Date.now() + 60 * 60 * 1000);
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: DISPLAY_TZ,
    hourCycle: "h23",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(future);
  const hh = parts.find((p) => p.type === "hour")?.value || "10";
  return `${hh}:00`;
}

let findMounted = false;
let findMapCtrl = null;
let findSearchCtrl = null;
let findSearchDebounce = null;

function clearFindTimers() {
  if (findSearchDebounce !== null) {
    window.clearTimeout(findSearchDebounce);
    findSearchDebounce = null;
  }
}

function abortFindSearch() {
  clearFindTimers();
  if (findSearchCtrl) {
    findSearchCtrl.abort();
    findSearchCtrl = null;
  }
}

export function stopActivity() {
  abortFindSearch();
}

export function unmount() {
  findMounted = false;
  abortFindSearch();
  if (findMapCtrl) {
    findMapCtrl.destroy();
    findMapCtrl = null;
  }
}

export async function mount(container, ctx) {
  findMounted = true;
  abortFindSearch();
  if (findMapCtrl) {
    findMapCtrl.destroy();
    findMapCtrl = null;
  }
  const mapRef = {
    get value() { return findMapCtrl; },
    set value(v) { findMapCtrl = v; },
  };
  let mounted = true;

  let publicCfg = {
    demo_center: { lat: 12.9716, lng: 77.5946, city: "Bengaluru" },
    localities: ["Indiranagar", "Koramangala", "MG Road", "Ulsoor", "Jayanagar", "Richmond Town"],
    locality_centers: {
      "MG Road": { lat: 12.9716, lng: 77.5946 },
      Indiranagar: { lat: 12.9784, lng: 77.6408 },
      Koramangala: { lat: 12.9352, lng: 77.6245 },
    },
    radius_options_km: [1, 2, 5, 10],
    display_tz: DISPLAY_TZ,
  };

  try {
    const cfg = await getPublicConfig(ctx.signal);
    if (cfg && mounted) publicCfg = cfg;
  } catch {
    // fallback safely to defaults if config unavailable offline
  }
  if (!mounted || ctx.signal.aborted) return;

  const baseRadii = Array.isArray(publicCfg.radius_options_km) && publicCfg.radius_options_km.length
    ? publicCfg.radius_options_km.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0)
    : [1, 2, 5, 10];
  const radii = Array.from(new Set([...baseRadii, 25])).sort((a, b) => a - b);

  const savedWin = ctx.store.getState().searchWindow;
  const state = {
    locating: false,
    geolocFeedback: null, // { reason, title, detail }
    mode: savedWin?.mode || "now", // "now" | "window"
    nowDurationMin: savedWin?.mode === "now" && savedWin?.durationMin ? Number(savedWin.durationMin) : 120,
    windowDate: savedWin?.date || getZonedTodayString(DISPLAY_TZ),
    windowStart: savedWin?.time || defaultStartTimeNextSlot(),
    windowDurationMin: savedWin?.mode === "window" && savedWin?.durationMin ? Number(savedWin.durationMin) : 120,
    vehicleType: savedWin?.vehicleType || "CAR",
    radiusKm: radii.includes(5) ? 5 : radii[0],
    maxPrice: "",
    sort: "distance", // "distance" | "price"
    selectedLocality: "",
    mobileTab: "list", // "list" | "map"
    loading: false,
    searchError: null,
    searchData: null, // ListingSearchOut
    activeListingId: null,
    selectedListingId: null,
  };

  const destroyMap = () => {
    if (findMapCtrl) {
      findMapCtrl.destroy();
      findMapCtrl = null;
    }
  };

  const abortSearch = () => {
    abortFindSearch();
  };

  const syncWindowToStore = () => {
    try {
      if (state.mode === "now") {
        const startDt = new Date();
        const endDt = new Date(startDt.getTime() + Number(state.nowDurationMin) * 60000);
        const inp = defaultStartTimeNextSlot();
        ctx.store.setSearchWindow({
          mode: "now",
          date: getZonedTodayString(DISPLAY_TZ, startDt.getTime()),
          time: state.windowStart || inp,
          durationMin: Number(state.nowDurationMin) || 120,
          startIso: startDt.toISOString(),
          endIso: endDt.toISOString(),
          vehicleType: state.vehicleType,
        });
      } else {
        const startIso = zonedInputToUtcIso(state.windowDate, state.windowStart, DISPLAY_TZ);
        const durMin = Number(state.windowDurationMin) || 120;
        const endIso = new Date(Date.parse(startIso) + durMin * 60000).toISOString();
        ctx.store.setSearchWindow({
          mode: "window",
          date: state.windowDate,
          time: state.windowStart,
          durationMin: durMin,
          startIso,
          endIso,
          vehicleType: state.vehicleType,
        });
      }
    } catch {
      // Ignore transient invalid input while typing
    }
  };

  setSafeHtml(
    container,
    html`<div class="u-stack sp-find-shell" id="find-parking-root">
      ${renderPageHeader({
        title: "Find Parking",
        subtitle: `Discover nearest vacant driveways and lot bays sorted by straight-line distance around ${publicCfg.demo_center?.city || "Bengaluru"}.`,
        icon: "mapPin",
      })}

      <section class="sp-find-controls" aria-label="Search controls" data-animate-section>
        <div class="sp-find-controls__loc-actions">
          <button type="button" class="sp-btn sp-btn--primary" id="find-geoloc-btn">
            ${iconSvg("compass", { size: 16 })}
            <span>Use my location</span>
          </button>
          <button type="button" class="sp-btn" id="find-demo-loc-btn">
            ${iconSvg("mapPin", { size: 16 })}
            <span>Use demo location</span>
          </button>
          <div class="sp-field" style="min-width: 190px; flex: 1 1 200px;">
            <label class="sp-field__label" for="find-locality-select" style="position: absolute; left: -9999px;">Search locality</label>
            <select id="find-locality-select" class="sp-select" aria-label="Search a Bengaluru locality">
              <option value="">Search a locality...</option>
              ${(publicCfg.localities || []).map((loc) => html`<option value="${loc}">${loc}</option>`)}
            </select>
          </div>
          <button type="button" class="sp-btn sp-btn--ghost" id="find-clear-loc-btn">
            ${iconSvg("close", { size: 15 })}
            <span>Clear location</span>
          </button>
        </div>

        <div id="find-location-status-mount"></div>

        <div class="sp-find-controls__row">
          <div class="sp-field" style="flex: 0 0 auto;">
            <span class="sp-field__label">When</span>
            <div class="sp-preset-group" role="group" aria-label="Time mode">
              <button type="button" class="sp-preset-btn" data-find-mode="now" aria-pressed="${state.mode === "now" ? "true" : "false"}">Now</button>
              <button type="button" class="sp-preset-btn" data-find-mode="window" aria-pressed="${state.mode === "window" ? "true" : "false"}">Choose time</button>
            </div>
          </div>

          <div class="sp-find-controls__field" id="find-now-dur-wrap" ${state.mode === "window" ? "hidden" : ""}>
            <label class="sp-field__label" for="find-now-duration">Duration from now</label>
            <select id="find-now-duration" class="sp-select">
              ${NOW_DURATIONS.map(
                (m) => html`<option value="${m}" ${m === state.nowDurationMin ? "selected" : ""}>${m / 60} hour${m > 60 ? "s" : ""}</option>`
              )}
            </select>
          </div>

          <div class="sp-find-controls__row" id="find-window-inputs" ${state.mode === "now" ? "hidden" : ""} style="flex: 2 1 360px;">
            <div class="sp-find-controls__field">
              <label class="sp-field__label" for="find-win-date">Date (${DISPLAY_TZ})</label>
              <input id="find-win-date" type="date" class="sp-input" value="${state.windowDate}" />
            </div>
            <div class="sp-find-controls__field">
              <label class="sp-field__label" for="find-win-start">Start (${DISPLAY_TZ})</label>
              <input id="find-win-start" type="time" class="sp-input" value="${state.windowStart}" />
            </div>
            <div class="sp-find-controls__field">
              <label class="sp-field__label" for="find-win-duration">Length</label>
              <select id="find-win-duration" class="sp-select">
                ${CHOOSE_DURATIONS.map(
                  (d) => html`<option value="${d.mins}" ${d.mins === state.windowDurationMin ? "selected" : ""}>${d.label}</option>`
                )}
              </select>
            </div>
          </div>

          <div class="sp-field" style="flex: 0 0 auto;">
            <span class="sp-field__label">Vehicle</span>
            <div class="sp-preset-group" role="group" aria-label="Vehicle type">
              <button type="button" class="sp-preset-btn" data-find-vtype="CAR" aria-pressed="${state.vehicleType === "CAR" ? "true" : "false"}">Car</button>
              <button type="button" class="sp-preset-btn" data-find-vtype="BIKE" aria-pressed="${state.vehicleType === "BIKE" ? "true" : "false"}">Bike</button>
            </div>
          </div>

          <div class="sp-field" style="flex: 0 0 auto;">
            <span class="sp-field__label">Radius</span>
            <div class="sp-preset-group" role="group" aria-label="Search radius">
              ${radii.map(
                (rKm) => html`<button
                  type="button"
                  class="sp-preset-btn"
                  data-find-radius="${rKm}"
                  aria-pressed="${rKm === state.radiusKm ? "true" : "false"}"
                >
                  ${rKm} km
                </button>`
              )}
            </div>
          </div>

          <div class="sp-find-controls__field" style="max-width: 150px;">
            <label class="sp-field__label" for="find-max-price">Max Price (Rs/hr)</label>
            <input id="find-max-price" type="number" min="1" max="10000" class="sp-input u-mono" placeholder="Any" value="" />
          </div>

          <div class="sp-field" style="flex: 0 0 auto;">
            <span class="sp-field__label">Sort</span>
            <div class="sp-preset-group" role="group" aria-label="Sort results">
              <button type="button" class="sp-preset-btn" data-find-sort="distance" aria-pressed="true">Nearest</button>
              <button type="button" class="sp-preset-btn" data-find-sort="price" aria-pressed="false">Lowest price</button>
            </div>
          </div>
        </div>
      </section>

      <div class="sp-find-mobile-switch" role="group" aria-label="Mobile view switcher">
        <button type="button" class="sp-preset-btn" id="find-mobile-tab-list" aria-pressed="true">List View</button>
        <button type="button" class="sp-preset-btn" id="find-mobile-tab-map" aria-pressed="false">Map View</button>
      </div>

      <section class="sp-find-workspace" id="find-workspace">
        <div class="sp-find-workspace__list" id="find-results-mount"></div>
        <div class="sp-find-workspace__map" id="find-map-column">
          <div id="find-map-mount"></div>
        </div>
      </section>
    </div>`
  );

  const locStatusMount = container.querySelector("#find-location-status-mount");
  const resultsMount = container.querySelector("#find-results-mount");
  const mapColEl = container.querySelector("#find-map-column");
  const mapMountEl = container.querySelector("#find-map-mount");
  const localitySelect = container.querySelector("#find-locality-select");
  const nowDurWrap = container.querySelector("#find-now-dur-wrap");
  const winInputsWrap = container.querySelector("#find-window-inputs");
  const geolocBtn = container.querySelector("#find-geoloc-btn");
  const clearLocBtn = container.querySelector("#find-clear-loc-btn");

  const initCenter = ctx.store.getState().location || publicCfg.demo_center || { lat: 12.9716, lng: 77.5946 };

  mapRef.value = createMapView(mapMountEl, {
    center: { lat: initCenter.lat, lng: initCenter.lng },
    zoom: zoomForRadius(state.radiusKm),
    radiusKm: state.radiusKm,
    showRadiusCircle: true,
    interactivePin: true,
    heightPx: 460,
    pin: ctx.store.getState().location
      ? { lat: ctx.store.getState().location.lat, lng: ctx.store.getState().location.lng, label: "Search center" }
      : { lat: initCenter.lat, lng: initCenter.lng, label: "Drop pin" },
    userLocation:
      ctx.store.getState().location?.source === "gps"
        ? ctx.store.getState().location
        : null,
    onPinMove: ({ lat, lng }) => {
      state.geolocFeedback = null;
      state.selectedLocality = "";
      if (localitySelect) localitySelect.value = "";
      ctx.store.setLocation({
        lat,
        lng,
        label: "Custom map pin",
        source: "pin",
        accuracyM: null,
      });
      renderLocationBanner();
      runSearch();
    },
    onMarkerSelect: (marker) => {
      state.selectedListingId = marker.id;
      state.activeListingId = marker.id;
      syncCardHighlight({ scrollIntoView: true });
    },
    onMarkerHover: (marker) => {
      state.activeListingId = marker ? marker.id : state.selectedListingId;
      syncCardHighlight({ scrollIntoView: false });
      mapRef.value?.setActiveMarker(state.activeListingId);
    },
    onModeChange: () => {
      animateMarkerPopIn(mapMountEl, ctx.gsapCtx);
    },
  });

  const syncCardHighlight = ({ scrollIntoView = false } = {}) => {
    if (!mounted || !resultsMount) return;
    resultsMount.querySelectorAll("[data-find-listing-id]").forEach((cardEl) => {
      const id = Number(cardEl.getAttribute("data-find-listing-id"));
      const active = state.activeListingId === id;
      cardEl.classList.toggle("sp-find-card--active", active);
      if (active && scrollIntoView) {
        cardEl.scrollIntoView({
          block: "nearest",
          behavior: isReducedMotion() ? "auto" : "smooth",
        });
      }
    });
  };

  const syncMapFromState = () => {
    const mapCtrl = mapRef.value;
    if (!mapCtrl) return;
    const loc = ctx.store.getState().location;
    const targetCenter = loc || publicCfg.demo_center || { lat: 12.9716, lng: 77.5946 };
    mapCtrl.setRadiusKm(state.radiusKm);
    mapCtrl.setCenter({ lat: targetCenter.lat, lng: targetCenter.lng }, zoomForRadius(state.radiusKm));
    mapCtrl.setPin({ lat: targetCenter.lat, lng: targetCenter.lng, label: loc ? loc.label : "Drop pin" });
    mapCtrl.setUserLocation(loc && loc.accuracyM != null ? { lat: loc.lat, lng: loc.lng, accuracyM: loc.accuracyM } : null);

    const items = state.searchData?.results || [];
    const markers = items.map((it) => ({
      id: it.id,
      lat: it.lat,
      lng: it.lng,
      title: it.title,
      locality: it.locality,
      city: it.city,
      priceText: formatRs(it.price_per_hour),
      distanceText: formatDistance(it.distance_m),
      walkText: formatWalkApprox(it.walk_minutes_approx),
      href: `#/spot?id=${it.id}`,
      status: "vacant",
    }));
    mapCtrl.setMarkers(markers);
    animateMarkerPopIn(mapMountEl, ctx.gsapCtx);
    if (loc && loc.accuracyM != null) {
      animateLocationPulse(mapMountEl, ctx.gsapCtx);
    }
  };

  const renderLocationBanner = () => {
    if (!mounted || !locStatusMount) return;
    const loc = ctx.store.getState().location;
    if (clearLocBtn) clearLocBtn.disabled = !loc && !state.geolocFeedback;

    if (state.geolocFeedback) {
      const fb = state.geolocFeedback;
      setSafeHtml(
        locStatusMount,
        html`<div class="sp-alert sp-alert--warning" role="alert" id="find-geoloc-status" data-geoloc-reason="${fb.reason}">
          ${renderAlertHead("warning", fb.title)}
          <div class="sp-alert__detail">${fb.detail}</div>
        </div>`
      );
      return;
    }

    if (!loc) {
      setSafeHtml(
        locStatusMount,
        html`<div class="u-muted" style="font-size: 0.84rem;" id="find-location-prompt">
          No active coordinates saved yet (kept strictly in browser session memory when set, never in URLs).
        </div>`
      );
      return;
    }

    const accText = loc.accuracyM != null ? formatAccuracyText(loc.accuracyM) : "";
    const lowAcc = loc.accuracyM != null && isLowAccuracy(loc.accuracyM);

    setSafeHtml(
      locStatusMount,
      html`<div class="u-stack" style="gap: 8px;">
        <div class="u-cluster" style="justify-content: space-between; font-size: 0.85rem;">
          <div class="u-cluster">
            <span class="sp-chip sp-chip--vacant" id="find-active-loc-chip">
              <span>${loc.label}</span>
            </span>
            ${accText
              ? html`<span class="sp-chip sp-chip--info" id="find-accuracy-label">${accText}</span>`
              : ""}
            <span class="u-mono u-muted">${loc.lat.toFixed(4)}, ${loc.lng.toFixed(4)}</span>
          </div>
          ${loc.source === "gps"
            ? html`<button type="button" class="sp-btn sp-btn--sm" id="find-improve-acc-btn" style="min-height: 44px;">
                ${iconSvg("compass", { size: 14 })}
                <span>Improve accuracy</span>
              </button>`
            : ""}
        </div>

        ${lowAcc
          ? html`<div class="sp-alert sp-alert--warning" role="status" id="find-accuracy-warn">
              ${renderAlertHead("warning", html`Approximate Laptop / Network Location (${accText})`)}
              <div class="sp-alert__detail u-cluster" style="justify-content: space-between; margin-top: 4px;">
                <span>Accuracy exceeds 1,000 m. Drag the map pin to your exact destination or retry high-accuracy GPS.</span>
                <button type="button" class="sp-btn sp-btn--sm" id="find-adjust-pin-btn" style="min-height: 44px;">Adjust pin</button>
              </div>
            </div>`
          : ""}
      </div>`
    );

    locStatusMount.querySelector("#find-improve-acc-btn")?.addEventListener("click", () => {
      handleGeolocate({ enableHighAccuracy: true });
    });

    locStatusMount.querySelector("#find-adjust-pin-btn")?.addEventListener("click", () => {
      setMobileTab("map");
      mapMountEl?.scrollIntoView({ behavior: isReducedMotion() ? "auto" : "smooth", block: "center" });
      ctx.store.pushToast({
        title: "Adjust pin on map",
        message: "Click or drag the emerald pin to set an exact coordinate.",
        tone: "info",
      });
    });
  };

  const renderResults = ({ flipFrom = null } = {}) => {
    if (!mounted || !resultsMount) return;
    const loc = ctx.store.getState().location;

    if (!loc) {
      setSafeHtml(
        resultsMount,
        html`<section class="sp-card">
          <div class="sp-card__body">
            ${renderEmptyState({
              icon: "mapPin",
              title: "Choose Your Search Location",
              message: "Share GPS location, tap Use demo location, pick a locality, or click anywhere on the map to rank the nearest available parking spots.",
              actionHtml: html`<button type="button" class="sp-btn sp-btn--primary" id="find-empty-demo-btn">Use demo location</button>`,
            })}
          </div>
        </section>`
      );
      resultsMount.querySelector("#find-empty-demo-btn")?.addEventListener("click", () => selectDemoCenter());
      return;
    }

    if (state.loading) {
      setSafeHtml(
        resultsMount,
        html`<div class="u-stack" style="gap: 12px;">
          ${renderSkeleton({ variant: "card", height: 140, label: "Searching nearby spots" })}
          ${renderSkeleton({ variant: "card", height: 140 })}
          ${renderSkeleton({ variant: "card", height: 140 })}
        </div>`
      );
      return;
    }

    if (state.searchError) {
      setSafeHtml(
        resultsMount,
        html`<div class="sp-alert sp-alert--error" role="alert" id="find-error-alert">
          ${renderAlertHead("error", state.searchError.title)}
          <div class="sp-alert__detail">${state.searchError.detail}</div>
        </div>`
      );
      return;
    }

    const data = state.searchData;
    const items = data?.results || [];
    const outside = data?.nearest_outside_radius || [];

    if (!items.length) {
      const nearest = outside[0];
      const largerChips = radii.filter((r) => r > state.radiusKm);
      const nextRadius =
        (nearest ? largerChips.find((r) => r * 1000 >= nearest.distance_m) : null) ||
        largerChips[0] ||
        null;
      const nearestMsg = nearest
        ? `Nothing within ${state.radiusKm} km. Nearest qualifying spot is ${formatDistance(nearest.distance_m)} away.`
        : `No vacant qualifying spots match these filters within ${state.radiusKm} km.`;

      setSafeHtml(
        resultsMount,
        html`<div class="u-stack" style="gap: 12px;">
          <section class="sp-card" id="find-empty-radius">
            <div class="sp-card__body">
              ${renderEmptyState({
                icon: "mapPin",
                title: `No Spots Within ${state.radiusKm} km`,
                message: nearestMsg,
                actionHtml:
                  nextRadius !== null
                    ? html`<button type="button" class="sp-btn sp-btn--primary" id="find-widen-radius-btn" data-widen-km="${nextRadius}">
                        Widen radius to ${nextRadius} km
                      </button>`
                    : "",
              })}
            </div>
          </section>

          ${outside.length
            ? html`<div class="u-stack" style="gap: 8px;" id="find-nearest-outside-list">
                <strong style="font-size: 0.9rem;">Nearest Qualifying Options Beyond ${state.radiusKm} km</strong>
                ${outside.map(
                  (o) => html`<article class="sp-find-card" data-outside-id="${o.id}">
                    <div class="sp-find-card__head">
                      <div>
                        <h3 class="sp-find-card__title">${o.title}</h3>
                        <span class="sp-find-card__loc">${o.locality}, ${o.city}</span>
                      </div>
                      <span class="sp-chip sp-chip--info">${formatDistance(o.distance_m)}</span>
                    </div>
                    <div class="sp-find-card__foot">
                      <span class="sp-find-card__price">${formatRs(o.price_per_hour)}/hr &middot; ${o.free_slots_in_window} free</span>
                      <a href="#/spot?id=${o.id}" class="sp-btn">View spot</a>
                    </div>
                  </article>`
                )}
              </div>`
            : ""}
        </div>`
      );

      resultsMount.querySelector("#find-widen-radius-btn")?.addEventListener("click", (e) => {
        const km = Number(e.currentTarget.getAttribute("data-widen-km")) || radii[radii.length - 1] || 25;
        state.radiusKm = km;
        container.querySelectorAll("[data-find-radius]").forEach((b) => {
          b.setAttribute("aria-pressed", Number(b.getAttribute("data-find-radius")) === km ? "true" : "false");
        });
        runSearch();
      });
      return;
    }

    setSafeHtml(
      resultsMount,
      html`<div class="u-cluster" style="justify-content: space-between; font-size: 0.85rem;">
          <strong id="find-result-count">${items.length} qualifying spot${items.length === 1 ? "" : "s"} within ${state.radiusKm} km</strong>
          <span class="u-mono u-muted">${formatLocalTimeOnly(data.search_start, DISPLAY_TZ)}&ndash;${formatLocalTimeOnly(data.search_end, DISPLAY_TZ)} IST</span>
        </div>
        ${items.map((item) => {
          const untilLabel = item.available_until
            ? `Free until ${formatLocalTimeOnly(item.available_until, DISPLAY_TZ)}`
            : "Open 24/7";
          const isSelected = state.activeListingId === item.id;
          return html`<article
            class="sp-find-card ${isSelected ? "sp-find-card--active" : ""}"
            data-find-listing-id="${item.id}"
          >
            <div class="sp-find-card__head">
              <div>
                <h2 class="sp-find-card__title">
                  <button
                    type="button"
                    class="sp-find-card__pick"
                    data-find-focus="${item.id}"
                    aria-label="${item.title}, ${item.locality}, ${formatRs(item.price_per_hour)} per hour, ${formatDistance(item.distance_m)}"
                  >${item.title}</button>
                </h2>
                <div class="sp-find-card__loc">${item.locality}, ${item.city}</div>
              </div>
              <div class="u-cluster">
                ${renderStatusChip("VACANT")}
                ${item.type === "MANAGED_LOT" ? renderStatusChip("MANAGED_LOT") : ""}
              </div>
            </div>

            <div class="sp-find-card__metrics">
              <div class="u-cluster">
                <span class="sp-find-card__price">${formatRs(item.price_per_hour)}/hr</span>
                ${item.negotiable ? renderStatusChip("NEGOTIABLE") : ""}
              </div>
              <div class="u-cluster u-muted">
                <span class="u-mono">${formatDistance(item.distance_m)}</span>
                <span>&middot;</span>
                <span>${formatWalkApprox(item.walk_minutes_approx)}</span>
              </div>
            </div>

            <div class="sp-find-card__foot">
              <div class="u-cluster u-muted" style="font-size: 0.84rem;">
                <span><strong>${item.free_slots_in_window}</strong> of ${item.capacity} free</span>
                <span>&middot;</span>
                <span class="u-mono" data-find-until="${item.id}">${untilLabel}</span>
              </div>
              <a href="#/spot?id=${item.id}" class="sp-btn sp-btn--primary" data-find-inspect="${item.id}">
                <span>Inspect spot</span>
                ${iconSvg("arrow", { size: 15 })}
              </a>
            </div>
          </article>`;
        })}`
    );

    if (flipFrom) {
      playResultCardsFlip(flipFrom, resultsMount, ctx.gsapCtx);
    } else {
      animateSearchResultsIn(resultsMount, ctx.gsapCtx);
    }

    const cardEls = Array.from(resultsMount.querySelectorAll("[data-find-listing-id]"));
    const focusBtns = cardEls.map((el) => el.querySelector("[data-find-focus]"));
    cardEls.forEach((cardEl, idx) => {
      const id = Number(cardEl.getAttribute("data-find-listing-id"));
      const focusBtn = focusBtns[idx];
      const selectCard = () => {
        state.selectedListingId = id;
        state.activeListingId = id;
        syncCardHighlight({ scrollIntoView: false });
        mapRef.value?.focusMarker(id, { openPopup: true, pan: true });
      };
      cardEl.addEventListener("mouseenter", () => {
        state.activeListingId = id;
        syncCardHighlight({ scrollIntoView: false });
        mapRef.value?.setActiveMarker(id);
      });
      cardEl.addEventListener("mouseleave", () => {
        state.activeListingId = state.selectedListingId;
        syncCardHighlight({ scrollIntoView: false });
        mapRef.value?.setActiveMarker(state.activeListingId);
      });
      cardEl.addEventListener("click", (e) => {
        if (e.target.closest("a")) return;
        selectCard();
      });
      focusBtn?.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" && idx + 1 < focusBtns.length) {
          e.preventDefault();
          focusBtns[idx + 1]?.focus();
          const nextId = Number(cardEls[idx + 1].getAttribute("data-find-listing-id"));
          state.activeListingId = nextId;
          syncCardHighlight({ scrollIntoView: false });
          mapRef.value?.setActiveMarker(nextId);
        } else if (e.key === "ArrowUp" && idx > 0) {
          e.preventDefault();
          focusBtns[idx - 1]?.focus();
          const prevId = Number(cardEls[idx - 1].getAttribute("data-find-listing-id"));
          state.activeListingId = prevId;
          syncCardHighlight({ scrollIntoView: false });
          mapRef.value?.setActiveMarker(prevId);
        }
      });
    });
  };

  const buildSearchPayload = () => {
    const loc = ctx.store.getState().location;
    if (!loc) return null;

    const payload = {
      lat: loc.lat,
      lng: loc.lng,
      radius_km: Number(state.radiusKm) || 5,
      mode: state.mode,
      vehicle_type: state.vehicleType,
      sort: state.sort,
      limit: 30,
    };

    if (state.maxPrice !== "" && Number(state.maxPrice) > 0) {
      payload.max_price_per_hour = Math.round(Number(state.maxPrice));
    }

    if (state.mode === "now") {
      const startDt = new Date();
      const endDt = new Date(startDt.getTime() + Number(state.nowDurationMin) * 60000);
      payload.start = startDt.toISOString();
      payload.end = endDt.toISOString();
    } else {
      const startIso = zonedInputToUtcIso(state.windowDate, state.windowStart, DISPLAY_TZ);
      const endDt = new Date(Date.parse(startIso) + Number(state.windowDurationMin) * 60000);
      payload.start = startIso;
      payload.end = endDt.toISOString();
    }
    return payload;
  };

  const runSearch = async ({ useFlip = false } = {}) => {
    if (!mounted || !findMounted) return;
    syncWindowToStore();
    const loc = ctx.store.getState().location;
    if (!loc) {
      renderResults();
      syncMapFromState();
      return;
    }

    let payload;
    try {
      payload = buildSearchPayload();
    } catch (parseErr) {
      state.loading = false;
      state.searchError = {
        title: "Invalid date or time",
        detail: parseErr?.message || "Check chosen start date and time.",
      };
      renderResults();
      return;
    }
    if (!payload) return;

    const flipState = useFlip ? captureResultCardsFlip(resultsMount) : null;
    abortSearch();
    findSearchCtrl = new AbortController();
    const activeAbort = findSearchCtrl;

    if (!useFlip) {
      state.loading = true;
      state.searchError = null;
      renderResults();
    }

    try {
      const res = await searchListings(payload, activeAbort.signal);
      if (!mounted || !findMounted || activeAbort.signal.aborted || ctx.signal.aborted) return;
      state.loading = false;
      state.searchError = null;
      state.searchData = res;
      renderResults({ flipFrom: flipState });
      syncMapFromState();
    } catch (err) {
      if (!mounted || !findMounted || err?.name === "AbortError" || ctx.signal.aborted) return;
      state.loading = false;
      state.searchError = {
        title: err?.status === 429 ? "Too Many Search Requests (429)" : "Search Unavailable",
        detail: err?.detail || "Could not complete parking search right now.",
      };
      renderResults();
      syncMapFromState();
    } finally {
      if (findSearchCtrl === activeAbort) findSearchCtrl = null;
    }
  };

  const scheduleSearch = ({ useFlip = false } = {}) => {
    syncWindowToStore();
    if (!mounted || !findMounted) return;
    abortSearch();
    findSearchDebounce = window.setTimeout(() => {
      findSearchDebounce = null;
      runSearch({ useFlip });
    }, 300);
  };

  const handleGeolocate = async ({ enableHighAccuracy = false } = {}) => {
    if (!mounted || state.locating) return;
    state.locating = true;
    if (geolocBtn) geolocBtn.disabled = true;

    const res = await requestBrowserLocation({
      enableHighAccuracy,
      timeout: 10000,
      maximumAge: 60000,
    });
    if (!mounted || ctx.signal.aborted) return;

    state.locating = false;
    if (geolocBtn) geolocBtn.disabled = false;

    if (!res.ok) {
      state.geolocFeedback = res;
      renderLocationBanner();
      return;
    }

    state.geolocFeedback = null;
    state.selectedLocality = "";
    if (localitySelect) localitySelect.value = "";
    ctx.store.setLocation({
      lat: res.lat,
      lng: res.lng,
      label: enableHighAccuracy ? "My location (high accuracy)" : "My location",
      source: "gps",
      accuracyM: res.accuracyM,
    });
    renderLocationBanner();
    await runSearch();
  };

  const selectDemoCenter = () => {
    const dc = publicCfg.demo_center || { lat: 12.9716, lng: 77.5946, city: "Bengaluru" };
    state.geolocFeedback = null;
    state.selectedLocality = "";
    if (localitySelect) localitySelect.value = "";
    ctx.store.setLocation({
      lat: dc.lat,
      lng: dc.lng,
      label: `${dc.city} Demo Center`,
      source: "demo",
      accuracyM: null,
    });
    renderLocationBanner();
    runSearch();
  };

  const setMobileTab = (tab) => {
    state.mobileTab = tab;
    container.querySelector("#find-mobile-tab-list")?.setAttribute("aria-pressed", tab === "list" ? "true" : "false");
    container.querySelector("#find-mobile-tab-map")?.setAttribute("aria-pressed", tab === "map" ? "true" : "false");
    resultsMount?.classList.toggle("sp-find-workspace__list--hidden-mobile", tab !== "list");
    mapColEl?.classList.toggle("sp-find-workspace__map--hidden-mobile", tab !== "map");
    if (tab === "map") {
      window.requestAnimationFrame(() => mapRef.value?.invalidateSize());
    }
  };

  // Wire controls
  geolocBtn?.addEventListener("click", () => handleGeolocate({ enableHighAccuracy: false }));
  container.querySelector("#find-demo-loc-btn")?.addEventListener("click", selectDemoCenter);

  clearLocBtn?.addEventListener("click", () => {
    abortSearch();
    state.geolocFeedback = null;
    state.searchData = null;
    state.searchError = null;
    state.activeListingId = null;
    state.selectedListingId = null;
    state.selectedLocality = "";
    if (localitySelect) localitySelect.value = "";
    ctx.store.clearLocation();
    renderLocationBanner();
    renderResults();
    syncMapFromState();
  });

  localitySelect?.addEventListener("change", () => {
    const locName = localitySelect.value;
    if (!locName) return;
    const coords =
      publicCfg.locality_centers?.[locName] ||
      publicCfg.demo_center ||
      { lat: 12.9716, lng: 77.5946 };
    state.geolocFeedback = null;
    state.selectedLocality = locName;
    ctx.store.setLocation({
      lat: coords.lat,
      lng: coords.lng,
      label: locName,
      source: "locality",
      accuracyM: null,
    });
    renderLocationBanner();
    runSearch();
  });

  container.querySelectorAll("[data-find-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = btn.getAttribute("data-find-mode");
      if (!m || m === state.mode) return;
      state.mode = m;
      container.querySelectorAll("[data-find-mode]").forEach((b) => {
        b.setAttribute("aria-pressed", b.getAttribute("data-find-mode") === m ? "true" : "false");
      });
      if (nowDurWrap) nowDurWrap.hidden = m !== "now";
      if (winInputsWrap) winInputsWrap.hidden = m !== "window";
      scheduleSearch();
    });
  });

  container.querySelector("#find-now-duration")?.addEventListener("change", (e) => {
    state.nowDurationMin = Number(e.target.value) || 120;
    scheduleSearch();
  });
  container.querySelector("#find-win-date")?.addEventListener("change", (e) => {
    state.windowDate = e.target.value;
    scheduleSearch();
  });
  container.querySelector("#find-win-start")?.addEventListener("change", (e) => {
    state.windowStart = e.target.value;
    scheduleSearch();
  });
  container.querySelector("#find-win-duration")?.addEventListener("change", (e) => {
    state.windowDurationMin = Number(e.target.value) || 120;
    scheduleSearch();
  });

  container.querySelectorAll("[data-find-vtype]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const vt = btn.getAttribute("data-find-vtype");
      if (!vt || vt === state.vehicleType) return;
      state.vehicleType = vt;
      container.querySelectorAll("[data-find-vtype]").forEach((b) => {
        b.setAttribute("aria-pressed", b.getAttribute("data-find-vtype") === vt ? "true" : "false");
      });
      scheduleSearch();
    });
  });

  container.querySelectorAll("[data-find-radius]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const km = Number(btn.getAttribute("data-find-radius"));
      if (!km || km === state.radiusKm) return;
      state.radiusKm = km;
      container.querySelectorAll("[data-find-radius]").forEach((b) => {
        b.setAttribute("aria-pressed", Number(b.getAttribute("data-find-radius")) === km ? "true" : "false");
      });
      scheduleSearch();
    });
  });

  container.querySelector("#find-max-price")?.addEventListener("input", (e) => {
    state.maxPrice = e.target.value;
    scheduleSearch();
  });
  container.querySelector("#find-max-price")?.addEventListener("change", (e) => {
    state.maxPrice = e.target.value;
    scheduleSearch();
  });

  container.querySelectorAll("[data-find-sort]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const s = btn.getAttribute("data-find-sort");
      if (!s || s === state.sort) return;
      state.sort = s;
      container.querySelectorAll("[data-find-sort]").forEach((b) => {
        b.setAttribute("aria-pressed", b.getAttribute("data-find-sort") === s ? "true" : "false");
      });
      scheduleSearch({ useFlip: true });
    });
  });

  container.querySelector("#find-mobile-tab-list")?.addEventListener("click", () => setMobileTab("list"));
  container.querySelector("#find-mobile-tab-map")?.addEventListener("click", () => setMobileTab("map"));

  setMobileTab("list");
  renderLocationBanner();
  syncWindowToStore();
  if (ctx.store.getState().location) {
    await runSearch();
  } else {
    renderResults();
    syncMapFromState();
  }

  ctx.signal.addEventListener(
    "abort",
    () => {
      mounted = false;
      abortSearch();
    },
    { once: true }
  );
}
