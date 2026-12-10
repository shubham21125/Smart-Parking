import { DISPLAY_TZ } from "../config.js";
import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { formatRs } from "../utils/money.js";
import { parseFastApi422 } from "../utils/validators.js";
import {
  formatLocalDateTime,
  formatUtcIsoToZonedDate,
  getZonedTodayString,
  localDateHhmmToUtcIso,
  utcIsoToZonedInputs,
  build14DayScheduleStrip,
} from "../utils/time.js";
import { getPublicConfig } from "../api/config.js";
import {
  createListing,
  getListing,
  getListingAvailability,
  getMyListings,
  previewListingAvailability,
  updateListing,
  updateListingAvailability,
} from "../api/listings.js";
import { createMapView } from "../ui/mapView.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderStepper } from "../ui/stepper.js";
import { renderTabs, bindTabs } from "../ui/tabs.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderEmptyState } from "../ui/emptyState.js";
import { renderSkeleton } from "../ui/skeleton.js";
import { iconSvg } from "../ui/icons.js";
import { renderAlertHead } from "../ui/alert.js";
import { animateStepPanelIn, animateStepperProgress } from "../animations/bookSlot.js";

const WEEKDAY_NAMES = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const WIZARD_STEPS = ["Details & Pin", "Availability", "Pricing & Limits", "Preview & Submit"];
const TZ_CHOICES = ["Asia/Kolkata", "America/New_York", "Europe/London", "UTC"];

const SCHEDULE_PRESETS = [
  { id: "workdays", label: "Mon–Fri 09:00–18:00" },
  { id: "nights", label: "Nights 20:00–08:00" },
  { id: "weekends", label: "Weekends 00:00–24:00" },
  { id: "custom", label: "Custom" },
];

const DURATION_OPTIONS = [
  { mins: 30, label: "30 mins" },
  { mins: 60, label: "1 hour" },
  { mins: 120, label: "2 hours" },
  { mins: 180, label: "3 hours" },
  { mins: 240, label: "4 hours" },
  { mins: 480, label: "8 hours" },
  { mins: 720, label: "12 hours" },
  { mins: 1440, label: "24 hours" },
];

let mounted = false;
let activeMap = null;
let lastGeoAccuracyM = null;
let geoWatchCtrl = null;

function destroyActiveMap() {
  if (activeMap) {
    activeMap.destroy();
    activeMap = null;
  }
}

function emptyWeeklyGrid() {
  return Array.from({ length: 7 }, () => []);
}

function buildPresetGrid(presetId) {
  const grid = emptyWeeklyGrid();
  if (presetId === "workdays") {
    for (let d = 0; d < 5; d += 1) {
      grid[d].push({ start_time: "09:00", end_time: "18:00" });
    }
  } else if (presetId === "nights") {
    for (let d = 0; d < 7; d += 1) {
      grid[d].push({ start_time: "20:00", end_time: "08:00" });
    }
  } else if (presetId === "weekends") {
    grid[5].push({ start_time: "00:00", end_time: "24:00" });
    grid[6].push({ start_time: "00:00", end_time: "24:00" });
  }
  return grid;
}

function rulesArrayToGrid(rules = []) {
  const grid = emptyWeeklyGrid();
  for (const r of rules) {
    const wd = Number(r.weekday);
    if (wd >= 0 && wd <= 6) {
      grid[wd].push({ start_time: r.start_time || "09:00", end_time: r.end_time || "18:00" });
    }
  }
  return grid;
}

function gridToRulesArray(grid) {
  const out = [];
  for (let weekday = 0; weekday < 7; weekday += 1) {
    for (const slot of grid[weekday] || []) {
      const start_time = String(slot.start_time || "").trim();
      const end_time = String(slot.end_time || "").trim();
      if (start_time && end_time) {
        out.push({ weekday, start_time, end_time });
      }
    }
  }
  return out;
}

export async function mount(container, ctx) {
  mounted = true;
  destroyActiveMap();
  lastGeoAccuracyM = null;
  geoWatchCtrl = ctx.signal;

  const rawId = ctx.query?.id;
  const hasIdParam = rawId !== undefined && rawId !== "";
  const editId = hasIdParam && /^[1-9]\d*$/.test(String(rawId).trim()) ? Number(rawId) : null;

  if (hasIdParam && !editId) {
    setSafeHtml(
      container,
      html`<div class="u-stack">
        ${renderPageHeader({
          title: "Invalid Listing ID",
          subtitle: "Listing identifier must be a positive integer.",
          icon: "alert",
        })}
        <section class="sp-card">
          <div class="sp-card__body">
            ${renderEmptyState({
              icon: "alert",
              title: "Listing Not Found",
              message: "Check the URL or return to your Host dashboard.",
              actionHtml: html`<a href="#/host" class="sp-btn sp-btn--primary">Back to Host Listings</a>`,
            })}
          </div>
        </section>
      </div>`
    );
    return;
  }

  let publicCfg = {
    demo_center: { lat: 12.9716, lng: 77.5946, city: "Bengaluru" },
    localities: ["Indiranagar", "Koramangala", "MG Road", "HSR Layout", "Whitefield", "Jayanagar"],
    display_tz: DISPLAY_TZ,
    commission_pct: 15,
  };

  setSafeHtml(
    container,
    html`<div class="u-stack sp-host-shell" id="host-edit-root">
      ${renderSkeleton({ variant: "card", height: 220, label: "Loading listing editor" })}
    </div>`
  );

  let ownedListing = null;
  if (editId) {
    try {
      const [cfgRes, myList] = await Promise.all([
        getPublicConfig(ctx.signal).catch(() => null),
        getMyListings(ctx.signal),
      ]);
      if (!mounted || ctx.signal.aborted) return;
      if (cfgRes) publicCfg = cfgRes;
      ownedListing = (Array.isArray(myList) ? myList : []).find((l) => l.id === editId) || null;
      if (!ownedListing) {
        let publicExists = false;
        try {
          await getListing(editId, ctx.signal);
          publicExists = true;
        } catch {
          publicExists = false;
        }
        if (!mounted || ctx.signal.aborted) return;
        setSafeHtml(
          container,
          html`<div class="u-stack">
            ${renderPageHeader({
              title: publicExists ? "Access Restricted" : `Listing #${editId} Not Found`,
              subtitle: publicExists
                ? "Only the listing owner can view or edit schedule and pricing settings."
                : "This listing does not exist or has been removed.",
              icon: "lock",
            })}
            <section class="sp-card">
              <div class="sp-card__body">
                ${renderEmptyState({
                  icon: "lock",
                  title: publicExists ? "You Do Not Own This Listing" : "Listing Unavailable",
                  message: publicExists
                    ? `Listing #${editId} belongs to another host account. Open Host Listings to manage your own spots.`
                    : `Listing #${editId} could not be loaded.`,
                  actionHtml: html`<a href="#/host" class="sp-btn sp-btn--primary">Back to My Listings</a>`,
                })}
              </div>
            </section>
          </div>`
        );
        return;
      }
    } catch (err) {
      if (!mounted || err?.name === "AbortError") return;
      setSafeHtml(
        container,
        html`<div class="sp-alert sp-alert--error" role="alert">
          ${renderAlertHead("error", "Could not load listing")}
          <div class="sp-alert__detail">${err?.detail || "Request failed."}</div>
        </div>`
      );
      return;
    }
  } else {
    try {
      const cfg = await getPublicConfig(ctx.signal);
      if (cfg && mounted) publicCfg = cfg;
    } catch {
      // fall back safely to default Bengaluru config
    }
    if (!mounted || ctx.signal.aborted) return;
  }

  const isEdit = Boolean(ownedListing);
  const initialTz = ownedListing?.tz || publicCfg.display_tz || DISPLAY_TZ;
  const initialFromDate = ownedListing?.available_from_utc
    ? formatUtcIsoToZonedDate(ownedListing.available_from_utc, initialTz)
    : getZonedTodayString(initialTz);
  const initialUntilDate = ownedListing?.available_until_utc
    ? formatUtcIsoToZonedDate(ownedListing.available_until_utc, initialTz)
    : "";

  const initialWindows = (ownedListing?.windows || []).map((w, idx) => {
    const s = utcIsoToZonedInputs(w.start_utc, initialTz);
    const e = utcIsoToZonedInputs(w.end_utc, initialTz);
    const sameDate = e.date === s.date;
    const endTime = !sameDate && e.time === "00:00" ? "24:00" : e.time;
    return {
      key: `win-${idx}-${w.id || Date.now()}`,
      date: s.date,
      start_time: s.time,
      end_time: endTime,
      note: w.note || "",
    };
  });

  const state = {
    isEdit,
    editTab: "details", // "details" | "availability"
    step: 1,
    prevStep: 1,
    submitting: false,
    stepError: null,
    fieldErrors: {},
    previewLoading: false,
    previewResult: null,
    previewError: null,
    publicAvail: null,
    affectedFutureBookings: null,
    schedulePreset: isEdit && ownedListing.availability_mode === "SCHEDULED" ? "custom" : "workdays",
    form: {
      title: ownedListing?.title || "",
      locality: ownedListing?.locality || publicCfg.localities?.[0] || "Indiranagar",
      city: ownedListing?.city || publicCfg.demo_center?.city || "Bengaluru",
      address_private: ownedListing?.address_private || "",
      description: ownedListing?.description || "",
      capacity: String(ownedListing?.capacity ?? 1),
      lat: Number(ownedListing?.lat ?? publicCfg.demo_center?.lat ?? 12.9716),
      lng: Number(ownedListing?.lng ?? publicCfg.demo_center?.lng ?? 77.5946),
      tz: initialTz,
      availability_mode: ownedListing?.availability_mode || "ALWAYS",
      weeklyGrid:
        ownedListing && ownedListing.rules?.length
          ? rulesArrayToGrid(ownedListing.rules)
          : buildPresetGrid("workdays"),
      windows: initialWindows,
      available_from_date: initialFromDate,
      available_until_date: initialUntilDate,
      vehicle_types: ownedListing?.vehicle_types || "CAR",
      price_per_hour: String(ownedListing?.price_per_hour ?? 60),
      bike_price_per_hour:
        ownedListing?.bike_price_per_hour != null ? String(ownedListing.bike_price_per_hour) : "",
      daily_cap: ownedListing?.daily_cap != null ? String(ownedListing.daily_cap) : "",
      negotiable: Boolean(ownedListing?.negotiable),
      auto_accept_price_per_hour:
        ownedListing?.auto_accept_price_per_hour != null
          ? String(ownedListing.auto_accept_price_per_hour)
          : "",
      min_booking_minutes: String(ownedListing?.min_booking_minutes ?? 60),
      max_booking_minutes: String(ownedListing?.max_booking_minutes ?? 720),
    },
  };

  const buildAvailabilityPayload = () => {
    const f = state.form;
    const tz = f.tz || DISPLAY_TZ;
    const todayStr = getZonedTodayString(tz);
    let availableFromUtc = null;
    if (f.available_from_date && f.available_from_date > todayStr) {
      availableFromUtc = localDateHhmmToUtcIso(f.available_from_date, "00:00", tz);
    } else if (isEdit && f.available_from_date) {
      availableFromUtc = localDateHhmmToUtcIso(f.available_from_date, "00:00", tz);
    }
    const availableUntilUtc = f.available_until_date
      ? localDateHhmmToUtcIso(f.available_until_date, "24:00", tz)
      : null;

    const rules = f.availability_mode === "SCHEDULED" ? gridToRulesArray(f.weeklyGrid) : [];
    const windows = [];
    if (f.availability_mode === "SCHEDULED") {
      for (const w of f.windows) {
        if (!w.date || !w.start_time || !w.end_time) continue;
        const start_utc = localDateHhmmToUtcIso(w.date, w.start_time, tz);
        const end_utc = localDateHhmmToUtcIso(w.date, w.end_time, tz);
        windows.push({
          start_utc,
          end_utc,
          note: w.note?.trim() || null,
        });
      }
    }

    return {
      availability_mode: f.availability_mode,
      available_from_utc: availableFromUtc,
      available_until_utc: availableUntilUtc,
      min_booking_minutes: Number(f.min_booking_minutes) || 30,
      max_booking_minutes: Number(f.max_booking_minutes) || 1440,
      rules,
      windows,
    };
  };

  const validateDetails = () => {
    const f = state.form;
    const errs = {};
    if (f.title.trim().length < 3) errs.title = "Title must be at least 3 characters.";
    if (f.locality.trim().length < 2) errs.locality = "Locality must be at least 2 characters.";
    if (f.address_private.trim().length < 5) errs.address_private = "Private address must be at least 5 characters.";
    const cap = Number(f.capacity);
    if (!Number.isInteger(cap) || cap < 1 || cap > 10) errs.capacity = "Capacity must be 1–10 bays.";
    if (!Number.isFinite(Number(f.lat)) || Math.abs(Number(f.lat)) > 90) errs.lat = "Valid latitude required.";
    if (!Number.isFinite(Number(f.lng)) || Math.abs(Number(f.lng)) > 180) errs.lng = "Valid longitude required.";
    return errs;
  };

  const validateSchedule = () => {
    const f = state.form;
    const errs = {};
    if (f.available_until_date && f.available_from_date && f.available_until_date < f.available_from_date) {
      errs.available_until_date = "End date must be on or after start date.";
    }
    if (f.availability_mode === "SCHEDULED") {
      const rules = gridToRulesArray(f.weeklyGrid);
      for (const r of rules) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(r.start_time)) {
          errs.weeklyGrid = `Invalid start time "${r.start_time}" (use HH:MM).`;
          break;
        }
        if (!/^(?:([01]\d|2[0-3]):[0-5]\d|24:00)$/.test(r.end_time)) {
          errs.weeklyGrid = `Invalid end time "${r.end_time}" (use HH:MM or 24:00).`;
          break;
        }
        if (r.start_time === r.end_time) {
          errs.weeklyGrid = "Weekly rule start and end times cannot be identical (use 00:00 to 24:00 for full day).";
          break;
        }
      }
      if (!rules.length && !f.windows.length) {
        errs.weeklyGrid = "Add at least one weekly schedule rule or one dated open window, or choose All the time.";
      }
      for (const w of f.windows) {
        if (!w.date || !w.start_time || !w.end_time) {
          errs.windows = "Complete date, start time, and end time for all dated windows.";
          break;
        }
        try {
          const sMs = Date.parse(localDateHhmmToUtcIso(w.date, w.start_time, f.tz));
          const eMs = Date.parse(localDateHhmmToUtcIso(w.date, w.end_time, f.tz));
          if (!(eMs > sMs)) {
            errs.windows = `Dated window on ${w.date} must end after it starts.`;
            break;
          }
        } catch (err) {
          errs.windows = err?.message || "Invalid dated window.";
          break;
        }
      }
    }
    return errs;
  };

  const validatePricing = () => {
    const f = state.form;
    const errs = {};
    const price = Number(f.price_per_hour);
    if (!Number.isInteger(price) || price < 1 || price > 10000) {
      errs.price_per_hour = "Hourly car rate must be an integer between Rs 1 and Rs 10,000.";
    }
    if (f.bike_price_per_hour.trim() !== "") {
      const bp = Number(f.bike_price_per_hour);
      if (!Number.isInteger(bp) || bp < 1 || bp > 10000) {
        errs.bike_price_per_hour = "Bike rate must be an integer between Rs 1 and Rs 10,000.";
      }
    }
    if (f.daily_cap.trim() !== "") {
      const dc = Number(f.daily_cap);
      if (!Number.isInteger(dc) || dc < (Number.isInteger(price) ? price : 1)) {
        errs.daily_cap = "Daily cap must be an integer >= hourly car rate.";
      }
    }
    if (f.negotiable && f.auto_accept_price_per_hour.trim() !== "") {
      const aa = Number(f.auto_accept_price_per_hour);
      const bikeFallback = Number.isInteger(price) ? Math.ceil(price * 0.5) : 1;
      const bikeEff = f.bike_price_per_hour.trim() !== "" ? Number(f.bike_price_per_hour) : bikeFallback;
      const refRate =
        f.vehicle_types === "BIKE"
          ? bikeEff
          : f.vehicle_types === "BOTH"
            ? Math.min(price, bikeEff)
            : price;
      const maxRate = f.vehicle_types === "BIKE" ? bikeEff : price;
      const minRate = Number.isFinite(refRate) ? Math.max(1, Math.ceil(refRate * 0.5)) : 1;
      if (!Number.isInteger(aa) || aa < minRate || (Number.isInteger(maxRate) && aa > maxRate)) {
        errs.auto_accept_price_per_hour = `Auto-accept rate must be an integer between Rs ${minRate} and Rs ${maxRate}.`;
      }
    }
    const minM = Number(f.min_booking_minutes);
    const maxM = Number(f.max_booking_minutes);
    if (maxM < minM) {
      errs.max_booking_minutes = "Max booking stay cannot be less than min booking stay.";
    }
    return errs;
  };

  const runServerPreview = async () => {
    if (!mounted) return;
    state.previewLoading = true;
    state.previewError = null;
    renderCurrentView({ animatePanel: false });

    try {
      const avail = buildAvailabilityPayload();
      const res = await previewListingAvailability(
        {
          ...avail,
          tz: state.form.tz,
        },
        ctx.signal
      );
      if (!mounted || ctx.signal.aborted) return;
      state.previewResult = res;
      state.previewLoading = false;
      renderCurrentView({ animatePanel: false });
    } catch (err) {
      if (!mounted || err?.name === "AbortError") return;
      state.previewLoading = false;
      state.previewError = err?.detail || "Could not preview 14-day schedule.";
      renderCurrentView({ animatePanel: false });
    }
  };

  const renderDetailsFields = () => {
    const f = state.form;
    const err = state.fieldErrors;
    return html`<div class="u-stack" style="gap: 16px;">
      <div class="sp-form-grid-2">
        <div class="sp-field">
          <label class="sp-field__label" for="host-title">Spot Title</label>
          <input id="host-title" type="text" class="sp-input ${err.title ? "sp-input--error" : ""}" maxlength="120" value="${f.title}" placeholder="Shaded Indiranagar Driveway" />
          ${err.title ? html`<span class="sp-field__error" role="alert">${err.title}</span>` : ""}
        </div>
        <div class="sp-field">
          <label class="sp-field__label" for="host-locality">Locality / Neighbourhood</label>
          <input id="host-locality" type="text" list="host-locality-list" class="sp-input ${err.locality ? "sp-input--error" : ""}" maxlength="120" value="${f.locality}" placeholder="Indiranagar" />
          <datalist id="host-locality-list">
            ${(publicCfg.localities || []).map((loc) => html`<option value="${loc}"></option>`)}
          </datalist>
          ${err.locality ? html`<span class="sp-field__error" role="alert">${err.locality}</span>` : ""}
        </div>
      </div>

      <div class="sp-form-grid-3">
        <div class="sp-field">
          <label class="sp-field__label" for="host-city">City</label>
          <input id="host-city" type="text" class="sp-input" maxlength="80" value="${f.city}" />
        </div>
        <div class="sp-field">
          <label class="sp-field__label" for="host-capacity">Spaces / Capacity</label>
          <input id="host-capacity" type="number" min="1" max="10" class="sp-input ${err.capacity ? "sp-input--error" : ""}" value="${f.capacity}" />
          ${err.capacity ? html`<span class="sp-field__error" role="alert">${err.capacity}</span>` : ""}
        </div>
        <div class="sp-field">
          <label class="sp-field__label" for="host-tz">Listing Timezone</label>
          <select id="host-tz" class="sp-select">
            ${Array.from(new Set([f.tz, ...TZ_CHOICES])).map(
              (tzVal) => html`<option value="${tzVal}" ${f.tz === tzVal ? "selected" : ""}>${tzVal}</option>`
            )}
          </select>
        </div>
      </div>

      <div class="sp-field">
        <label class="sp-field__label" for="host-address">Private Street Address (hidden until booking confirmed)</label>
        <input id="host-address" type="text" class="sp-input ${err.address_private ? "sp-input--error" : ""}" maxlength="255" value="${f.address_private}" placeholder="12th Main Road, HAL 2nd Stage (Gate B)" />
        ${err.address_private
          ? html`<span class="sp-field__error" role="alert">${err.address_private}</span>`
          : html`<span class="sp-field__hint">Public search shows your locality and rounded area; exact address stays private.</span>`}
      </div>

      <div class="sp-field">
        <label class="sp-field__label" for="host-desc">Driver Notes & Access Instructions (optional)</label>
        <textarea id="host-desc" class="sp-textarea" maxlength="1000" placeholder="Covered porch bay, fits SUV or hatchback, call buzzer #2">${f.description}</textarea>
      </div>

      <div class="u-stack" style="gap: 10px;">
        <div class="u-cluster" style="justify-content: space-between;">
          <div>
            <strong>Pin Spot Location</strong>
            <p class="sp-field__hint">Click/tap on the map or drag the emerald marker to place your entrance pin.</p>
          </div>
          <button type="button" class="sp-btn" id="host-use-geoloc-btn">
            ${iconSvg("compass", { size: 16 })}
            <span>Use current location</span>
          </button>
        </div>
        <div id="host-edit-map-mount"></div>
        <div class="sp-form-grid-2">
          <div class="sp-field">
            <label class="sp-field__label" for="host-lat">Latitude</label>
            <input id="host-lat" type="number" step="0.00001" class="sp-input u-mono ${err.lat ? "sp-input--error" : ""}" value="${Number(f.lat).toFixed(5)}" />
          </div>
          <div class="sp-field">
            <label class="sp-field__label" for="host-lng">Longitude</label>
            <input id="host-lng" type="number" step="0.00001" class="sp-input u-mono ${err.lng ? "sp-input--error" : ""}" value="${Number(f.lng).toFixed(5)}" />
          </div>
        </div>
      </div>
    </div>`;
  };

  const renderScheduleFields = () => {
    const f = state.form;
    const err = state.fieldErrors;
    return html`<div class="u-stack" style="gap: 16px;">
      <div class="u-cluster" style="justify-content: space-between;">
        <div>
          <strong>Availability Schedule</strong>
          <p class="sp-field__hint">All recurring times apply in <span class="u-mono">${f.tz}</span> wall-clock time.</p>
        </div>
        <span class="sp-chip sp-chip--info">TZ: ${f.tz}</span>
      </div>

      <div class="sp-mode-cards" role="group" aria-label="Availability mode">
        <button type="button" class="sp-mode-card" data-avail-mode="ALWAYS" aria-pressed="${f.availability_mode === "ALWAYS" ? "true" : "false"}">
          <span class="sp-mode-card__title">All the time (24/7)</span>
          <span class="sp-mode-card__desc">Open continuously except during explicit unavailability blocks.</span>
        </button>
        <button type="button" class="sp-mode-card" data-avail-mode="SCHEDULED" aria-pressed="${f.availability_mode === "SCHEDULED" ? "true" : "false"}">
          <span class="sp-mode-card__title">Set times</span>
          <span class="sp-mode-card__desc">Choose weekday/night presets, weekly day ranges, or specific open dates.</span>
        </button>
      </div>

      ${f.availability_mode === "SCHEDULED"
        ? html`<div class="u-stack" style="gap: 16px;">
            <div class="u-stack" style="gap: 8px;">
              <span class="sp-field__label">Quick Presets</span>
              <div class="sp-preset-group" role="group" aria-label="Schedule presets">
                ${SCHEDULE_PRESETS.map(
                  (p) => html`<button
                    type="button"
                    class="sp-preset-btn"
                    data-sched-preset="${p.id}"
                    aria-pressed="${state.schedulePreset === p.id ? "true" : "false"}"
                  >
                    ${p.label}
                  </button>`
                )}
              </div>
            </div>

            <div class="u-stack" style="gap: 8px;">
              <div class="u-cluster" style="justify-content: space-between;">
                <span class="sp-field__label">Weekly Hours Grid (Mon–Sun)</span>
                <span class="sp-field__hint">Use HH:MM; e.g. 20:00 &rarr; 08:00 wraps overnight, 00:00 &rarr; 24:00 is all day.</span>
              </div>
              ${err.weeklyGrid ? html`<div class="sp-alert sp-alert--error" role="alert">${renderAlertHead("error")}<div class="sp-alert__detail">${err.weeklyGrid}</div></div>` : ""}

              <div class="sp-weekly-grid">
                ${WEEKDAY_NAMES.map((dayName, wd) => {
                  const slots = f.weeklyGrid[wd] || [];
                  return html`<div class="sp-weekly-grid__day" data-weekday-row="${wd}">
                    <div class="sp-weekly-grid__day-head">
                      <span class="sp-weekly-grid__day-name">${dayName} (${slots.length})</span>
                      <div class="sp-weekly-grid__day-actions">
                        <button type="button" class="sp-btn" data-add-day-range="${wd}">
                          ${iconSvg("plus", { size: 14 })}
                          <span>Add range</span>
                        </button>
                        ${slots.length > 0
                          ? html`<button type="button" class="sp-btn" data-copy-weekdays="${wd}">Copy to weekdays</button>
                              <button type="button" class="sp-btn" data-copy-all="${wd}">Copy to other days</button>`
                          : ""}
                      </div>
                    </div>
                    ${slots.length > 0
                      ? html`<div class="sp-weekly-grid__ranges">
                          ${slots.map(
                            (r, idx) => html`<div class="sp-weekly-grid__range-row">
                              <input
                                type="text"
                                class="sp-input u-mono"
                                style="max-width: 110px;"
                                aria-label="${dayName} range ${idx + 1} start"
                                data-rule-wd="${wd}"
                                data-rule-idx="${idx}"
                                data-rule-field="start_time"
                                value="${r.start_time}"
                                placeholder="09:00"
                              />
                              <span>&rarr;</span>
                              <input
                                type="text"
                                class="sp-input u-mono"
                                style="max-width: 110px;"
                                aria-label="${dayName} range ${idx + 1} end"
                                data-rule-wd="${wd}"
                                data-rule-idx="${idx}"
                                data-rule-field="end_time"
                                value="${r.end_time}"
                                placeholder="18:00"
                              />
                              ${r.end_time < r.start_time
                                ? html`<span class="sp-chip sp-chip--reserved">Overnight</span>`
                                : ""}
                              <button
                                type="button"
                                class="sp-btn sp-btn--danger"
                                data-del-rule-wd="${wd}"
                                data-del-rule-idx="${idx}"
                                aria-label="Remove ${dayName} range ${idx + 1}"
                              >
                                ${iconSvg("trash", { size: 14 })}
                                <span>Remove</span>
                              </button>
                            </div>`
                          )}
                        </div>`
                      : html`<span class="u-muted" style="font-size: 0.8rem;">Closed on ${dayName}</span>`}
                  </div>`;
                })}
              </div>
            </div>

            <div class="u-stack" style="gap: 8px;">
              <div class="u-cluster" style="justify-content: space-between;">
                <span class="sp-field__label">Extra One-Off Open Dates (${f.windows.length})</span>
                <button type="button" class="sp-btn" id="host-add-dated-win-btn">
                  ${iconSvg("plus", { size: 15 })}
                  <span>Add dated window</span>
                </button>
              </div>
              ${err.windows ? html`<div class="sp-alert sp-alert--error" role="alert">${renderAlertHead("error")}<div class="sp-alert__detail">${err.windows}</div></div>` : ""}
              ${f.windows.map(
                (w, idx) => html`<div class="sp-blocks-panel__row" data-dated-win-idx="${idx}">
                  <div class="u-cluster" style="flex: 1;">
                    <input type="date" class="sp-input" style="max-width: 160px;" data-win-idx="${idx}" data-win-field="date" value="${w.date}" aria-label="Window ${idx + 1} date" />
                    <input type="text" class="sp-input u-mono" style="max-width: 100px;" data-win-idx="${idx}" data-win-field="start_time" value="${w.start_time}" aria-label="Window ${idx + 1} start" placeholder="09:00" />
                    <span>&rarr;</span>
                    <input type="text" class="sp-input u-mono" style="max-width: 100px;" data-win-idx="${idx}" data-win-field="end_time" value="${w.end_time}" aria-label="Window ${idx + 1} end" placeholder="18:00" />
                    <input type="text" class="sp-input" style="max-width: 180px;" data-win-idx="${idx}" data-win-field="note" value="${w.note}" aria-label="Window ${idx + 1} note" placeholder="Optional note" />
                  </div>
                  <button type="button" class="sp-btn sp-btn--danger" data-del-win-idx="${idx}">
                    ${iconSvg("trash", { size: 14 })}
                    <span>Remove</span>
                  </button>
                </div>`
              )}
            </div>
          </div>`
        : html`<div class="sp-alert sp-alert--info" role="status">
            ${renderAlertHead("info", "24/7 Continuous Availability Selected")}
            <div class="sp-alert__detail">Your spot stays searchable all day and night during its validity period, minus any one-off blocks you add.</div>
          </div>`}

      <div class="sp-form-grid-2">
        <div class="sp-field">
          <label class="sp-field__label" for="host-avail-from">Available From (${f.tz})</label>
          <input id="host-avail-from" type="date" class="sp-input" value="${f.available_from_date}" />
        </div>
        <div class="sp-field">
          <label class="sp-field__label" for="host-avail-until">Available Until (optional)</label>
          <input id="host-avail-until" type="date" class="sp-input ${err.available_until_date ? "sp-input--error" : ""}" value="${f.available_until_date}" />
          ${err.available_until_date
            ? html`<span class="sp-field__error" role="alert">${err.available_until_date}</span>`
            : html`<span class="sp-field__hint">Leave blank to stay open indefinitely.</span>`}
        </div>
      </div>
    </div>`;
  };

  const renderStayLimitsFields = () => {
    const f = state.form;
    const err = state.fieldErrors;
    return html`<div class="sp-form-grid-2">
      <div class="sp-field">
        <label class="sp-field__label" for="host-min-stay">Minimum Booking Duration</label>
        <select id="host-min-stay" class="sp-select">
          ${DURATION_OPTIONS.map(
            (d) => html`<option value="${d.mins}" ${Number(f.min_booking_minutes) === d.mins ? "selected" : ""}>${d.label}</option>`
          )}
        </select>
      </div>
      <div class="sp-field">
        <label class="sp-field__label" for="host-max-stay">Maximum Booking Duration</label>
        <select id="host-max-stay" class="sp-select ${err.max_booking_minutes ? "sp-input--error" : ""}">
          ${DURATION_OPTIONS.map(
            (d) => html`<option value="${d.mins}" ${Number(f.max_booking_minutes) === d.mins ? "selected" : ""}>${d.label}</option>`
          )}
        </select>
        ${err.max_booking_minutes ? html`<span class="sp-field__error" role="alert">${err.max_booking_minutes}</span>` : ""}
      </div>
    </div>`;
  };

  const renderPricingFields = () => {
    const f = state.form;
    const err = state.fieldErrors;
    const priceNum = Number(f.price_per_hour) || 0;
    const fallbackBikeRate = priceNum > 0 ? Math.ceil(priceNum * 0.5) : 0;

    return html`<div class="u-stack" style="gap: 16px;">
      <div class="u-stack" style="gap: 8px;">
        <span class="sp-field__label">Vehicle Types Accepted</span>
        <div class="sp-preset-group" role="group" aria-label="Vehicle types">
          ${["CAR", "BIKE", "BOTH"].map(
            (vt) => html`<button
              type="button"
              class="sp-preset-btn"
              data-vtype-choice="${vt}"
              aria-pressed="${f.vehicle_types === vt ? "true" : "false"}"
            >
              ${vt === "CAR" ? "Cars only" : vt === "BIKE" ? "Bikes only" : "Cars & Bikes (BOTH)"}
            </button>`
          )}
        </div>
      </div>

      <div class="sp-form-grid-3">
        <div class="sp-field">
          <label class="sp-field__label" for="host-price-hr">Base Hourly Rate (Rs/hr)</label>
          <input id="host-price-hr" type="number" min="1" max="10000" class="sp-input u-mono ${err.price_per_hour ? "sp-input--error" : ""}" value="${f.price_per_hour}" />
          ${err.price_per_hour ? html`<span class="sp-field__error" role="alert">${err.price_per_hour}</span>` : ""}
        </div>

        ${f.vehicle_types !== "CAR"
          ? html`<div class="sp-field">
              <label class="sp-field__label" for="host-bike-hr">Bike Hourly Rate (Rs/hr, optional)</label>
              <input id="host-bike-hr" type="number" min="1" max="10000" class="sp-input u-mono ${err.bike_price_per_hour ? "sp-input--error" : ""}" value="${f.bike_price_per_hour}" placeholder="Auto: Rs ${fallbackBikeRate}" />
              ${err.bike_price_per_hour
                ? html`<span class="sp-field__error" role="alert">${err.bike_price_per_hour}</span>`
                : html`<span class="sp-field__hint">Defaults to 50% (Rs ${fallbackBikeRate}/hr) if empty.</span>`}
            </div>`
          : ""}

        <div class="sp-field">
          <label class="sp-field__label" for="host-daily-cap">Daily Price Cap (Rs/24h, optional)</label>
          <input id="host-daily-cap" type="number" min="1" max="100000" class="sp-input u-mono ${err.daily_cap ? "sp-input--error" : ""}" value="${f.daily_cap}" placeholder="No daily cap" />
          ${err.daily_cap ? html`<span class="sp-field__error" role="alert">${err.daily_cap}</span>` : ""}
        </div>
      </div>

      <div class="sp-card" style="padding: 14px;">
        <div class="u-stack" style="gap: 10px;">
          <label class="u-cluster" style="cursor: pointer;">
            <input id="host-negotiable" type="checkbox" style="width: 20px; height: 20px;" ${f.negotiable ? "checked" : ""} />
            <strong>Allow drivers to negotiate hourly price</strong>
          </label>
          ${f.negotiable
            ? html`<div class="sp-field">
                <label class="sp-field__label" for="host-auto-accept">Private Auto-Accept Rate (Rs/hr, optional)</label>
                <input id="host-auto-accept" type="number" min="1" max="10000" class="sp-input u-mono ${err.auto_accept_price_per_hour ? "sp-input--error" : ""}" value="${f.auto_accept_price_per_hour}" placeholder="Never auto-accept" />
                ${err.auto_accept_price_per_hour
                  ? html`<span class="sp-field__error" role="alert">${err.auto_accept_price_per_hour}</span>`
                  : html`<span class="sp-field__hint">Private: drivers never see this floor. Offers at or above it accept automatically.</span>`}
              </div>`
            : html`<span class="sp-field__hint">Drivers book directly at your listed hourly rate without negotiation rounds.</span>`}
        </div>
      </div>

      ${!isEdit ? renderStayLimitsFields() : ""}
    </div>`;
  };

  const renderPreviewSection = () => {
    const f = state.form;
    const p = state.previewResult;
    const dayBars = p ? build14DayScheduleStrip(p.intervals || [], [], p.tz || f.tz) : [];

    return html`<div class="u-stack" style="gap: 16px;" id="host-preview-panel">
      <div class="sp-card" style="padding: 16px;">
        <div class="u-stack" style="gap: 10px;">
          <div class="u-cluster" style="justify-content: space-between;">
            <strong>Server Availability Summary (${f.tz})</strong>
            <button type="button" class="sp-btn" id="host-refresh-preview-btn" ${state.previewLoading ? "disabled" : ""}>
              ${iconSvg("refresh", { size: 15 })}
              <span>${state.previewLoading ? "Computing..." : "Refresh preview"}</span>
            </button>
          </div>
          ${state.previewError
            ? html`<div class="sp-alert sp-alert--error" role="alert">${renderAlertHead("error")}<div class="sp-alert__detail">${state.previewError}</div></div>`
            : state.previewLoading
              ? renderSkeleton({ height: 84, label: "Loading 14-day schedule preview" })
              : p
                ? html`<div class="sp-alert ${p.valid ? "sp-alert--success" : "sp-alert--error"}" role="status">
                      ${renderAlertHead(p.valid ? "success" : "error", html`<span id="host-preview-summary">${p.summary_text}</span>`)}
                      ${(p.warnings || []).length
                        ? html`<ul style="margin: 6px 0 0 18px;">${p.warnings.map((w) => html`<li>${w}</li>`)}</ul>`
                        : html`<div class="sp-alert__detail">${(p.intervals || []).length} open interval(s) scheduled over the next 14 days.</div>`}
                    </div>
                    <div class="sp-preview-14d" id="host-preview-14d">
                      ${dayBars.map(
                        (d) => html`<div class="sp-preview-14d__day">
                          <span class="sp-preview-14d__date">${d.shortDate}</span>
                          <div class="sp-preview-14d__bar-track" aria-hidden="true">
                            ${d.segments.map(
                              (seg) => html`<div
                                class="sp-preview-14d__bar-seg"
                                style="left: ${seg.leftPct.toFixed(1)}%; width: ${Math.max(2, seg.widthPct).toFixed(1)}%;"
                              ></div>`
                            )}
                          </div>
                          <span class="sp-preview-14d__hours">${d.hoursLabel} open</span>
                        </div>`
                      )}
                    </div>`
                : html`<p class="u-muted">Click Refresh preview to validate schedule with the server.</p>`}
        </div>
      </div>

      ${!isEdit
        ? html`<div class="sp-card" style="padding: 16px;">
            <div class="u-stack" style="gap: 8px;">
              <strong>Listing Summary</strong>
              <div class="u-cluster" style="justify-content: space-between;">
                <span class="u-muted">Title & Area</span>
                <strong>${f.title} &middot; ${f.locality}, ${f.city}</strong>
              </div>
              <div class="u-cluster" style="justify-content: space-between;">
                <span class="u-muted">Pricing & Vehicles</span>
                <span class="u-mono">${formatRs(Number(f.price_per_hour) || 0)}/hr &middot; ${f.vehicle_types}${f.negotiable ? " &middot; Negotiable" : ""}</span>
              </div>
              <div class="u-cluster" style="justify-content: space-between;">
                <span class="u-muted">Stay Limits</span>
                <span class="u-mono">${f.min_booking_minutes}–${f.max_booking_minutes} min</span>
              </div>
              <p class="sp-field__hint">New spots start in PENDING moderation until approved by an admin.</p>
            </div>
          </div>`
        : ""}
    </div>`;
  };

  const captureDetailsFromDom = () => {
    const f = state.form;
    const t = container.querySelector("#host-title");
    const loc = container.querySelector("#host-locality");
    const city = container.querySelector("#host-city");
    const addr = container.querySelector("#host-address");
    const desc = container.querySelector("#host-desc");
    const cap = container.querySelector("#host-capacity");
    const tzSel = container.querySelector("#host-tz");
    const latEl = container.querySelector("#host-lat");
    const lngEl = container.querySelector("#host-lng");
    if (t) f.title = t.value;
    if (loc) f.locality = loc.value;
    if (city) f.city = city.value;
    if (addr) f.address_private = addr.value;
    if (desc) f.description = desc.value;
    if (cap) f.capacity = cap.value;
    if (tzSel) f.tz = tzSel.value;
    if (latEl && Number.isFinite(Number(latEl.value))) f.lat = Number(latEl.value);
    if (lngEl && Number.isFinite(Number(lngEl.value))) f.lng = Number(lngEl.value);
  };

  const captureScheduleFromDom = () => {
    const f = state.form;
    const fromEl = container.querySelector("#host-avail-from");
    const untilEl = container.querySelector("#host-avail-until");
    if (fromEl) f.available_from_date = fromEl.value;
    if (untilEl) f.available_until_date = untilEl.value;
  };

  const capturePricingFromDom = () => {
    const f = state.form;
    const priceEl = container.querySelector("#host-price-hr");
    const bikeEl = container.querySelector("#host-bike-hr");
    const capEl = container.querySelector("#host-daily-cap");
    const negEl = container.querySelector("#host-negotiable");
    const autoEl = container.querySelector("#host-auto-accept");
    const minEl = container.querySelector("#host-min-stay");
    const maxEl = container.querySelector("#host-max-stay");
    if (priceEl) f.price_per_hour = priceEl.value;
    if (bikeEl) f.bike_price_per_hour = bikeEl.value;
    if (capEl) f.daily_cap = capEl.value;
    if (negEl) f.negotiable = Boolean(negEl.checked);
    if (autoEl) f.auto_accept_price_per_hour = autoEl.value;
    if (minEl) f.min_booking_minutes = minEl.value;
    if (maxEl) f.max_booking_minutes = maxEl.value;
  };

  const mountDetailsMapIfPresent = () => {
    const mountEl = container.querySelector("#host-edit-map-mount");
    if (!mountEl) {
      destroyActiveMap();
      return;
    }
    destroyActiveMap();
    activeMap = createMapView(mountEl, {
      center: { lat: state.form.lat, lng: state.form.lng },
      zoom: 14,
      interactivePin: true,
      heightPx: 290,
      userLocation: lastGeoAccuracyM
        ? { lat: state.form.lat, lng: state.form.lng, accuracyM: lastGeoAccuracyM }
        : null,
      pin: { lat: state.form.lat, lng: state.form.lng, label: state.form.title || "Spot location" },
      onPinMove: ({ lat, lng }) => {
        state.form.lat = Number(lat.toFixed(6));
        state.form.lng = Number(lng.toFixed(6));
        const latInput = container.querySelector("#host-lat");
        const lngInput = container.querySelector("#host-lng");
        if (latInput) latInput.value = state.form.lat.toFixed(5);
        if (lngInput) lngInput.value = state.form.lng.toFixed(5);
      },
    });
  };

  const bindCommonEvents = () => {
    container.querySelector("#host-lat")?.addEventListener("change", () => {
      captureDetailsFromDom();
      activeMap?.setPin({ lat: state.form.lat, lng: state.form.lng });
      activeMap?.setCenter({ lat: state.form.lat, lng: state.form.lng });
    });
    container.querySelector("#host-lng")?.addEventListener("change", () => {
      captureDetailsFromDom();
      activeMap?.setPin({ lat: state.form.lat, lng: state.form.lng });
      activeMap?.setCenter({ lat: state.form.lat, lng: state.form.lng });
    });
    container.querySelector("#host-tz")?.addEventListener("change", () => {
      captureDetailsFromDom();
    });

    container.querySelector("#host-use-geoloc-btn")?.addEventListener("click", () => {
      if (typeof navigator === "undefined" || !navigator.geolocation) {
        ctx.store.pushToast({
          title: "Location unavailable",
          message: "Geolocation is not supported in this browser; drop a pin on the map instead.",
          tone: "error",
        });
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          if (!mounted || geoWatchCtrl?.aborted) return;
          const { latitude, longitude, accuracy } = pos.coords;
          state.form.lat = Number(latitude.toFixed(6));
          state.form.lng = Number(longitude.toFixed(6));
          lastGeoAccuracyM = Number.isFinite(accuracy) ? accuracy : null;
          const latEl = container.querySelector("#host-lat");
          const lngEl = container.querySelector("#host-lng");
          if (latEl) latEl.value = state.form.lat.toFixed(5);
          if (lngEl) lngEl.value = state.form.lng.toFixed(5);
          activeMap?.setCenter({ lat: state.form.lat, lng: state.form.lng }, 15);
          activeMap?.setPin({ lat: state.form.lat, lng: state.form.lng });
          if (lastGeoAccuracyM) {
            activeMap?.setUserLocation({ lat: state.form.lat, lng: state.form.lng, accuracyM: lastGeoAccuracyM });
          }
          ctx.store.pushToast({
            title: "Pin centered on current location",
            message: `${state.form.lat.toFixed(4)}, ${state.form.lng.toFixed(4)}`,
            tone: "success",
          });
        },
        (geoErr) => {
          if (!mounted) return;
          ctx.store.pushToast({
            title: "Could not read GPS",
            message: geoErr?.message || "Permission denied — drop or drag the pin on the map manually.",
            tone: "error",
          });
        },
        { enableHighAccuracy: true, timeout: 7000 }
      );
    });

    container.querySelectorAll("[data-avail-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureScheduleFromDom();
        state.form.availability_mode = btn.getAttribute("data-avail-mode");
        state.fieldErrors = {};
        renderCurrentView({ animatePanel: false });
      });
    });

    container.querySelectorAll("[data-sched-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureScheduleFromDom();
        const pid = btn.getAttribute("data-sched-preset");
        state.schedulePreset = pid;
        if (pid !== "custom") {
          state.form.weeklyGrid = buildPresetGrid(pid);
        }
        state.fieldErrors = {};
        renderCurrentView({ animatePanel: false });
      });
    });

    container.querySelectorAll("[data-add-day-range]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureScheduleFromDom();
        const wd = Number(btn.getAttribute("data-add-day-range"));
        if (state.form.weeklyGrid[wd].length >= 4) return;
        state.form.weeklyGrid[wd].push({ start_time: "09:00", end_time: "18:00" });
        state.schedulePreset = "custom";
        renderCurrentView({ animatePanel: false });
      });
    });

    container.querySelectorAll("[data-del-rule-wd]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureScheduleFromDom();
        const wd = Number(btn.getAttribute("data-del-rule-wd"));
        const idx = Number(btn.getAttribute("data-del-rule-idx"));
        state.form.weeklyGrid[wd].splice(idx, 1);
        state.schedulePreset = "custom";
        renderCurrentView({ animatePanel: false });
      });
    });

    container.querySelectorAll("[data-copy-weekdays]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureScheduleFromDom();
        const src = Number(btn.getAttribute("data-copy-weekdays"));
        const cloned = (state.form.weeklyGrid[src] || []).map((r) => ({ ...r }));
        for (let wd = 0; wd < 5; wd += 1) {
          state.form.weeklyGrid[wd] = cloned.map((r) => ({ ...r }));
        }
        state.schedulePreset = "custom";
        renderCurrentView({ animatePanel: false });
      });
    });

    container.querySelectorAll("[data-copy-all]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureScheduleFromDom();
        const src = Number(btn.getAttribute("data-copy-all"));
        const cloned = (state.form.weeklyGrid[src] || []).map((r) => ({ ...r }));
        for (let wd = 0; wd < 7; wd += 1) {
          state.form.weeklyGrid[wd] = cloned.map((r) => ({ ...r }));
        }
        state.schedulePreset = "custom";
        renderCurrentView({ animatePanel: false });
      });
    });

    container.querySelectorAll("[data-rule-wd]").forEach((inp) => {
      inp.addEventListener("input", () => {
        const wd = Number(inp.getAttribute("data-rule-wd"));
        const idx = Number(inp.getAttribute("data-rule-idx"));
        const field = inp.getAttribute("data-rule-field");
        if (state.form.weeklyGrid[wd]?.[idx]) {
          state.form.weeklyGrid[wd][idx][field] = inp.value;
          state.schedulePreset = "custom";
        }
      });
    });

    container.querySelector("#host-add-dated-win-btn")?.addEventListener("click", () => {
      captureScheduleFromDom();
      state.form.windows.push({
        key: `win-${Date.now()}-${state.form.windows.length}`,
        date: getZonedTodayString(state.form.tz),
        start_time: "09:00",
        end_time: "18:00",
        note: "",
      });
      renderCurrentView({ animatePanel: false });
    });

    container.querySelectorAll("[data-del-win-idx]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureScheduleFromDom();
        const idx = Number(btn.getAttribute("data-del-win-idx"));
        state.form.windows.splice(idx, 1);
        renderCurrentView({ animatePanel: false });
      });
    });

    container.querySelectorAll("[data-win-idx]").forEach((inp) => {
      inp.addEventListener("input", () => {
        const idx = Number(inp.getAttribute("data-win-idx"));
        const field = inp.getAttribute("data-win-field");
        if (state.form.windows[idx]) {
          state.form.windows[idx][field] = inp.value;
        }
      });
    });

    container.querySelectorAll("[data-vtype-choice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        capturePricingFromDom();
        state.form.vehicle_types = btn.getAttribute("data-vtype-choice");
        renderCurrentView({ animatePanel: false });
      });
    });

    container.querySelector("#host-negotiable")?.addEventListener("change", () => {
      capturePricingFromDom();
      renderCurrentView({ animatePanel: false });
    });

    container.querySelector("#host-refresh-preview-btn")?.addEventListener("click", () => {
      if (isEdit) {
        captureScheduleFromDom();
        capturePricingFromDom();
        const errs = validateSchedule();
        if (Object.keys(errs).length) {
          state.fieldErrors = errs;
          renderCurrentView({ animatePanel: false });
          return;
        }
      }
      runServerPreview();
    });
  };

  const renderWizard = ({ animatePanel = true } = {}) => {
    const fromPct = Math.round(((state.prevStep - 1) / (WIZARD_STEPS.length - 1)) * 100);
    const toPct = Math.round(((state.step - 1) / (WIZARD_STEPS.length - 1)) * 100);

    let panelBody = "";
    if (state.step === 1) panelBody = renderDetailsFields();
    else if (state.step === 2) panelBody = renderScheduleFields();
    else if (state.step === 3) panelBody = renderPricingFields();
    else panelBody = renderPreviewSection();

    destroyActiveMap();
    setSafeHtml(
      container,
      html`<div class="u-stack sp-host-shell" id="host-edit-root">
        ${renderPageHeader({
          title: "Sell Your Spot",
          subtitle: "Publish your idle parking bay in 4 quick steps with transparent fees and flexible scheduling.",
          icon: "sliders",
          actions: html`<a href="#/host" class="sp-btn">Back to My Listings</a>`,
        })}

        <section class="sp-card">
          <div class="sp-card__body sp-wizard-panel">
            ${renderStepper({ steps: WIZARD_STEPS, current: state.step, fillPct: fromPct })}
            ${state.stepError
              ? html`<div class="sp-alert sp-alert--error" role="alert">
                  ${renderAlertHead("error", state.stepError)}
                </div>`
              : ""}
            <div id="host-wizard-step-panel">${panelBody}</div>

            <div class="sp-wizard-footer">
              <div>
                ${state.step > 1
                  ? html`<button type="button" class="sp-btn" id="host-wiz-back-btn">Back</button>`
                  : ""}
              </div>
              <div class="u-cluster">
                ${state.step < 4
                  ? html`<button type="button" class="sp-btn sp-btn--primary" id="host-wiz-next-btn">
                      <span>Continue</span>
                      ${iconSvg("arrow", { size: 16 })}
                    </button>`
                  : html`<button type="button" class="sp-btn sp-btn--primary" id="host-wizard-submit-btn" ${state.submitting ? "disabled" : ""}>
                      ${iconSvg("check", { size: 16 })}
                      <span>${state.submitting ? "Publishing..." : "Publish Listing"}</span>
                    </button>`}
              </div>
            </div>
          </div>
        </section>
      </div>`
    );

    const fillEl = container.querySelector(".sp-stepper__fill");
    const panelEl = container.querySelector("#host-wizard-step-panel");
    animateStepperProgress(fillEl, toPct, ctx.gsapCtx);
    if (animatePanel && state.step !== state.prevStep) {
      animateStepPanelIn(panelEl, state.step >= state.prevStep ? 1 : -1, ctx.gsapCtx);
      state.prevStep = state.step;
    }

    if (state.step === 1) {
      mountDetailsMapIfPresent();
    }
    bindCommonEvents();

    container.querySelector("#host-wiz-back-btn")?.addEventListener("click", () => {
      if (state.step === 2) captureScheduleFromDom();
      else if (state.step === 3) capturePricingFromDom();
      state.prevStep = state.step;
      state.step -= 1;
      state.stepError = null;
      state.fieldErrors = {};
      renderWizard({ animatePanel: true });
    });

    container.querySelector("#host-wiz-next-btn")?.addEventListener("click", () => {
      state.stepError = null;
      if (state.step === 1) {
        captureDetailsFromDom();
        const errs = validateDetails();
        if (Object.keys(errs).length) {
          state.fieldErrors = errs;
          renderWizard({ animatePanel: false });
          return;
        }
      } else if (state.step === 2) {
        captureScheduleFromDom();
        const errs = validateSchedule();
        if (Object.keys(errs).length) {
          state.fieldErrors = errs;
          renderWizard({ animatePanel: false });
          return;
        }
      } else if (state.step === 3) {
        capturePricingFromDom();
        const errs = validatePricing();
        if (Object.keys(errs).length) {
          state.fieldErrors = errs;
          renderWizard({ animatePanel: false });
          return;
        }
      }
      state.fieldErrors = {};
      state.prevStep = state.step;
      state.step += 1;
      renderWizard({ animatePanel: true });
      if (state.step === 4) {
        runServerPreview();
      }
    });

    container.querySelector("#host-wizard-submit-btn")?.addEventListener("click", async () => {
      if (state.submitting) return;
      state.submitting = true;
      state.stepError = null;
      renderWizard({ animatePanel: false });

      const f = state.form;
      const avail = buildAvailabilityPayload();
      const payload = {
        title: f.title.trim(),
        description: f.description.trim(),
        locality: f.locality.trim(),
        city: f.city.trim() || publicCfg.demo_center?.city || "Bengaluru",
        address_private: f.address_private.trim(),
        lat: Number(f.lat),
        lng: Number(f.lng),
        vehicle_types: f.vehicle_types,
        price_per_hour: Number(f.price_per_hour),
        bike_price_per_hour:
          f.vehicle_types !== "CAR" && f.bike_price_per_hour.trim() !== ""
            ? Number(f.bike_price_per_hour)
            : null,
        daily_cap: f.daily_cap.trim() !== "" ? Number(f.daily_cap) : null,
        negotiable: Boolean(f.negotiable),
        auto_accept_price_per_hour:
          f.negotiable && f.auto_accept_price_per_hour.trim() !== ""
            ? Number(f.auto_accept_price_per_hour)
            : null,
        capacity: Number(f.capacity) || 1,
        tz: f.tz,
        ...avail,
      };

      try {
        const created = await createListing(payload, ctx.signal);
        if (!mounted || ctx.signal.aborted) return;
        ctx.store.pushToast({
          title: `Listing #${created.id} submitted`,
          message: `"${created.title}" is now PENDING admin approval.`,
          tone: "success",
        });
        ctx.router.navigate("/host");
      } catch (err) {
        if (!mounted || err?.name === "AbortError") return;
        state.submitting = false;
        const parsed = parseFastApi422(err);
        state.stepError = parsed.general || err?.detail || "Could not create listing.";
        renderWizard({ animatePanel: false });
      }
    });
  };

  const renderEditMode = () => {
    destroyActiveMap();
    setSafeHtml(
      container,
      html`<div class="u-stack sp-host-shell" id="host-edit-root">
        ${renderPageHeader({
          title: `Edit · ${ownedListing.title}`,
          subtitle: `Listing #${ownedListing.id} · ${ownedListing.locality}, ${ownedListing.city}`,
          icon: "sliders",
          actions: html`${renderStatusChip(ownedListing.status)}
            <a href="#/host" class="sp-btn">Back to My Listings</a>`,
        })}

        <section class="sp-card">
          <div class="sp-card__body sp-wizard-panel">
            ${renderTabs({
              id: "host-edit-tabs",
              activeId: state.editTab,
              tabs: [
                { id: "details", label: "Details & Pricing" },
                { id: "availability", label: "Availability & Preview" },
              ],
            })}

            ${state.stepError
              ? html`<div class="sp-alert sp-alert--error" role="alert">${renderAlertHead("error", state.stepError)}</div>`
              : ""}
            ${state.affectedFutureBookings && state.affectedFutureBookings > 0
              ? html`<div class="sp-alert sp-alert--success" role="status" id="host-affected-bookings-alert">
                  ${renderAlertHead("success", html`Schedule saved &middot; ${state.affectedFutureBookings} existing future booking(s) preserved`)}
                  <div class="sp-alert__detail">Already-confirmed bookings outside your updated hours remain valid and honoured.</div>
                </div>`
              : ""}

            ${state.editTab === "details"
              ? html`<div class="u-stack" style="gap: 18px;">
                  ${renderDetailsFields()}
                  ${renderPricingFields()}
                  <div class="sp-wizard-footer">
                    <span></span>
                    <button type="button" class="sp-btn sp-btn--primary" id="host-edit-save-details-btn" ${state.submitting ? "disabled" : ""}>
                      ${iconSvg("check", { size: 16 })}
                      <span>${state.submitting ? "Saving..." : "Save Details & Pricing"}</span>
                    </button>
                  </div>
                </div>`
              : html`<div class="u-stack" style="gap: 18px;">
                  ${renderScheduleFields()}
                  ${renderStayLimitsFields()}
                  ${renderPreviewSection()}
                  ${state.publicAvail && state.publicAvail.busy_periods?.length
                    ? html`<div class="sp-card" style="padding: 14px;">
                        <strong style="font-size: 0.9rem;">Busy / Booked Periods (${state.publicAvail.busy_periods.length})</strong>
                        <ul style="margin: 8px 0 0 18px;">
                          ${state.publicAvail.busy_periods.map(
                            (bp) => html`<li class="u-mono" style="font-size: 0.82rem;">
                              ${formatLocalDateTime(bp.start, state.form.tz)} &rarr; ${formatLocalDateTime(bp.end, state.form.tz)}
                            </li>`
                          )}
                        </ul>
                      </div>`
                    : ""}
                  <div class="sp-wizard-footer">
                    <span></span>
                    <button type="button" class="sp-btn sp-btn--primary" id="host-edit-save-avail-btn" ${state.submitting ? "disabled" : ""}>
                      ${iconSvg("check", { size: 16 })}
                      <span>${state.submitting ? "Saving..." : "Save Schedule & Availability"}</span>
                    </button>
                  </div>
                </div>`}
          </div>
        </section>
      </div>`
    );

    if (state.editTab === "details") {
      mountDetailsMapIfPresent();
    }
    bindCommonEvents();

    const tabsEl = container.querySelector('[data-tabs-id="host-edit-tabs"]');
    bindTabs(tabsEl, (nextTab) => {
      if (state.editTab === "details") {
        captureDetailsFromDom();
        capturePricingFromDom();
      } else {
        captureScheduleFromDom();
        capturePricingFromDom();
      }
      state.editTab = nextTab;
      state.stepError = null;
      state.fieldErrors = {};
      renderEditMode();
      if (nextTab === "availability") {
        runServerPreview();
        getListingAvailability(ownedListing.id, {}, ctx.signal)
          .then((res) => {
            if (!mounted || ctx.signal.aborted) return;
            state.publicAvail = res;
            renderEditMode();
          })
          .catch(() => {});
      }
    });

    container.querySelector("#host-edit-save-details-btn")?.addEventListener("click", async () => {
      captureDetailsFromDom();
      capturePricingFromDom();
      const errs = { ...validateDetails(), ...validatePricing() };
      if (Object.keys(errs).length) {
        state.fieldErrors = errs;
        renderEditMode();
        return;
      }
      state.submitting = true;
      state.stepError = null;
      state.fieldErrors = {};
      renderEditMode();

      const f = state.form;
      try {
        const updated = await updateListing(
          ownedListing.id,
          {
            title: f.title.trim(),
            description: f.description.trim(),
            locality: f.locality.trim(),
            city: f.city.trim(),
            address_private: f.address_private.trim(),
            lat: Number(f.lat),
            lng: Number(f.lng),
            vehicle_types: f.vehicle_types,
            price_per_hour: Number(f.price_per_hour),
            bike_price_per_hour:
              f.vehicle_types !== "CAR" && f.bike_price_per_hour.trim() !== ""
                ? Number(f.bike_price_per_hour)
                : null,
            daily_cap: f.daily_cap.trim() !== "" ? Number(f.daily_cap) : null,
            negotiable: Boolean(f.negotiable),
            auto_accept_price_per_hour:
              f.negotiable && f.auto_accept_price_per_hour.trim() !== ""
                ? Number(f.auto_accept_price_per_hour)
                : null,
            capacity: Number(f.capacity) || 1,
            tz: f.tz,
          },
          ctx.signal
        );
        if (!mounted || ctx.signal.aborted) return;
        ownedListing = updated;
        state.submitting = false;
        renderEditMode();
        ctx.store.pushToast({
          title: "Details saved",
          message: `Updated "${updated.title}".`,
          tone: "success",
        });
      } catch (err) {
        if (!mounted || err?.name === "AbortError") return;
        state.submitting = false;
        const parsed = parseFastApi422(err);
        state.stepError = parsed.general || err?.detail || "Could not update listing.";
        renderEditMode();
      }
    });

    container.querySelector("#host-edit-save-avail-btn")?.addEventListener("click", async () => {
      captureScheduleFromDom();
      capturePricingFromDom();
      const errs = { ...validateSchedule(), ...validatePricing() };
      if (Object.keys(errs).length) {
        state.fieldErrors = errs;
        renderEditMode();
        return;
      }
      state.submitting = true;
      state.stepError = null;
      state.fieldErrors = {};
      renderEditMode();

      try {
        const res = await updateListingAvailability(ownedListing.id, buildAvailabilityPayload(), ctx.signal);
        if (!mounted || ctx.signal.aborted) return;
        state.submitting = false;
        state.affectedFutureBookings = res.affected_future_bookings ?? 0;
        await runServerPreview();
        ctx.store.pushToast({
          title: "Schedule saved",
          message: res.summary_text || "Availability updated.",
          tone: "success",
        });
      } catch (err) {
        if (!mounted || err?.name === "AbortError") return;
        state.submitting = false;
        const parsed = parseFastApi422(err);
        state.stepError = parsed.general || err?.detail || "Could not update schedule.";
        renderEditMode();
      }
    });
  };

  function renderCurrentView({ animatePanel = true } = {}) {
    if (!mounted) return;
    if (isEdit) renderEditMode();
    else renderWizard({ animatePanel });
  }

  renderCurrentView({ animatePanel: false });

  ctx.signal.addEventListener(
    "abort",
    () => {
      mounted = false;
      destroyActiveMap();
    },
    { once: true }
  );
}
