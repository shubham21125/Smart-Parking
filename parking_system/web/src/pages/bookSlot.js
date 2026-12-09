import { DISPLAY_TZ } from "../config.js";
import { html, raw } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { formatRs } from "../utils/money.js";
import {
  formatLocalDateTime,
  formatTimeWindow,
  utcIsoToZonedInputs,
  zonedInputToUtcIso,
} from "../utils/time.js";
import {
  normalizeVehicleNumber,
  parseFastApi422,
  validateBookingDetailsHint,
} from "../utils/validators.js";
import { getSlots } from "../api/slots.js";
import {
  cancelBooking,
  createBooking,
  fetchBookingQrBlob,
  getBookings,
} from "../api/bookings.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderStepper } from "../ui/stepper.js";
import { renderSlotCard } from "../ui/slotCard.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderAlertHead } from "../ui/alert.js";
import { renderTicketCard } from "../ui/ticketCard.js";
import { renderSkeleton } from "../ui/skeleton.js";
import { renderEmptyState } from "../ui/emptyState.js";
import { iconSvg } from "../ui/icons.js";
import { openModal } from "../ui/modal.js";
import {
  animateCheckmarkDraw,
  animateQrTicketPass,
  animateSlotLift,
  animateStepPanelIn,
  animateStepperProgress,
} from "../animations/bookSlot.js";
import { gsap } from "../animations/setup.js";

const STEP_LABELS = ["Choose Slot", "Details", "Confirm", "QR Ticket"];
const DURATION_PRESETS = [
  { minutes: 30, label: "30 min" },
  { minutes: 60, label: "1h" },
  { minutes: 120, label: "2h" },
  { minutes: 240, label: "4h" },
  { minutes: 480, label: "8h" },
  { minutes: 720, label: "12h" },
  { minutes: 1440, label: "24h" },
];

function stepPct(step) {
  return Math.round(((Math.min(4, Math.max(1, step)) - 1) / 3) * 100);
}

function defaultDateTimeInputs() {
  const tenMinAhead = new Date(Date.now() + 10 * 60000);
  return utcIsoToZonedInputs(tenMinAhead.toISOString(), DISPLAY_TZ);
}

function formatDurationHuman(minutes) {
  const m = Number(minutes);
  if (!Number.isFinite(m)) return `${minutes} min`;
  if (m < 60 || m <= 0) return `${m} min`;
  const hrs = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${hrs}h ${rem}m (${m} min)` : `${hrs}h (${m} min)`;
}

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.rel = "noopener";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }, 1500);
}

function slotSublabel(slot) {
  const windows = Array.isArray(slot.upcoming_bookings) ? slot.upcoming_bookings.length : 0;
  if (slot.status === "MAINTENANCE") return "Unavailable";
  if (slot.status === "OCCUPIED") return slot.cv_occupied ? "CV occupied" : "Active stay";
  if (windows > 0) return `${windows} booked`;
  return "Free now";
}

function classifyBookingError(err) {
  const status = err?.status || 0;
  const detail = err?.detail || "Booking request failed.";

  if (status === 404) {
    return {
      step: 1,
      title: "Selected parking slot could not be found.",
      detail,
      fieldErrors: {},
      suggestSlotChange: true,
    };
  }

  if (status === 409) {
    if (/maintenance/i.test(detail)) {
      return {
        step: 1,
        title: "Slot unavailable — currently under maintenance.",
        detail,
        fieldErrors: {},
        suggestSlotChange: true,
      };
    }
    if (/occupied/i.test(detail)) {
      return {
        step: 2,
        title: "Bay currently occupied for bookings starting within 15 minutes.",
        detail,
        fieldErrors: { time: "Move start time >15 min ahead or pick another bay on Step 1." },
        suggestSlotChange: true,
      };
    }
    if (/overlapping/i.test(detail)) {
      return {
        step: 2,
        title: "Time window overlaps an existing booking on this slot.",
        detail,
        fieldErrors: { time: "Choose a non-overlapping window or pick another bay on Step 1." },
        suggestSlotChange: true,
      };
    }
    if (/RESERVED|most \d+/i.test(detail)) {
      return {
        step: 3,
        title: "Maximum active reservation limit reached (3 RESERVED bookings).",
        detail,
        fieldErrors: {},
        jumpToBookings: true,
      };
    }
    return {
      step: 3,
      title: "Reservation conflict.",
      detail,
      fieldErrors: {},
    };
  }

  if (status === 400) {
    const isDuration = /duration|end_time/i.test(detail);
    return {
      step: 2,
      title: isDuration
        ? "Invalid booking duration or end time."
        : "Invalid booking start time.",
      detail,
      fieldErrors: isDuration
        ? { duration: "Duration must be between 30 minutes and 24 hours (end after start)." }
        : { time: "Start time cannot be more than 1 minute in the past." },
    };
  }

  if (status === 422) {
    const parsed = parseFastApi422(err?.raw);
    const mapped = {};
    if (parsed.fieldErrors.vehicle_number) mapped.vehicleNumber = parsed.fieldErrors.vehicle_number;
    if (parsed.fieldErrors.vehicle_type) mapped.vehicleType = parsed.fieldErrors.vehicle_type;
    if (parsed.fieldErrors.start_time) mapped.time = parsed.fieldErrors.start_time;
    if (parsed.fieldErrors.end_time) mapped.duration = parsed.fieldErrors.end_time;
    if (parsed.fieldErrors.slot_id) {
      return {
        step: 1,
        title: "Please pick a valid parking slot.",
        detail: parsed.summary,
        fieldErrors: {},
      };
    }
    return {
      step: 2,
      title: "Validation failed on booking details.",
      detail: parsed.summary,
      fieldErrors: mapped,
    };
  }

  return {
    step: 3,
    title: status === 0 ? "Backend API unreachable." : `Booking failed (HTTP ${status}).`,
    detail,
    fieldErrors: {},
  };
}

let mounted = false;
let cleanupFns = [];
let activeBlobUrls = new Set();
let activeTicketCleanup = null;
let activeModalRef = null;

function trackBlobUrl(blob) {
  const url = URL.createObjectURL(blob);
  activeBlobUrls.add(url);
  return url;
}

function revokeTrackedBlob(url) {
  if (!url) return;
  activeBlobUrls.delete(url);
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore
  }
}

export async function mount(container, ctx) {
  mounted = true;
  cleanupFns = [];
  activeTicketCleanup = null;
  activeModalRef = null;

  const initDt = defaultDateTimeInputs();
  const state = {
    step: 1,
    prevStep: 1,
    shouldMoveHeadingFocus: false,
    zoneFilter: "ALL",
    slots: [],
    slotsLoading: true,
    slotsError: null,
    selectedSlotId: null,
    form: {
      date: initDt.date,
      time: initDt.time,
      durationMin: "60",
      vehicleNumber: "",
      vehicleType: "CAR",
    },
    stepAlert: null,
    fieldErrors: {},
    submitting: false,
    createdBooking: null,
    createdQrUrl: "",
    createdQrBlob: null,
    bookings: [],
    bookingsLoading: true,
    bookingsError: null,
  };

  const getSelectedSlot = () => state.slots.find((s) => s.id === state.selectedSlotId) || null;

  const computeWindowIso = () => {
    const startIso = zonedInputToUtcIso(state.form.date, state.form.time, DISPLAY_TZ);
    const durMin = Number(state.form.durationMin);
    const endIso = new Date(Date.parse(startIso) + durMin * 60000).toISOString();
    return { startIso, endIso, durMin };
  };

  const renderComputedWindowPreview = () => {
    try {
      const { startIso, endIso, durMin } = computeWindowIso();
      return {
        ok: true,
        startText: formatLocalDateTime(startIso, DISPLAY_TZ),
        endText: formatLocalDateTime(endIso, DISPLAY_TZ),
        durText: formatDurationHuman(durMin),
        inPast: Date.parse(startIso) < Date.now() - 60000,
      };
    } catch {
      return { ok: false, startText: "—", endText: "—", durText: "—", inPast: false };
    }
  };

  const captureStep2Inputs = () => {
    const d = container.querySelector("#book-date");
    const t = container.querySelector("#book-time");
    const dur = container.querySelector("#book-duration");
    const v = container.querySelector("#book-vehicle");
    if (d) state.form.date = d.value;
    if (t) state.form.time = t.value;
    if (dur) state.form.durationMin = dur.value;
    if (v) state.form.vehicleNumber = v.value;
  };

  const refreshSlots = async ({ silent = false } = {}) => {
    if (!silent) {
      state.slotsLoading = true;
      state.slotsError = null;
      renderWizard();
    }
    try {
      const data = await getSlots(ctx.signal);
      if (!mounted) return [];
      state.slots = Array.isArray(data) ? data : [];
      state.slotsLoading = false;
      state.slotsError = null;

      // Clear selection if selected slot disappeared or became MAINTENANCE
      const sel = getSelectedSlot();
      if (sel && sel.status === "MAINTENANCE" && state.step === 1) {
        state.selectedSlotId = null;
      }
      if (!silent || state.step === 1) {
        renderWizard();
      }
      return state.slots;
    } catch (err) {
      if (!mounted || err?.name === "AbortError") return [];
      state.slotsLoading = false;
      state.slotsError = err?.detail || "Could not load slots.";
      if (!silent || state.step === 1) {
        renderWizard();
      }
      return [];
    }
  };

  const refreshBookings = async ({ silent = false } = {}) => {
    if (!silent) {
      state.bookingsLoading = true;
      state.bookingsError = null;
      renderBookings();
    }
    try {
      const data = await getBookings(ctx.signal);
      if (!mounted) return;
      state.bookings = Array.isArray(data) ? data : [];
      state.bookingsLoading = false;
      state.bookingsError = null;
      renderBookings();
    } catch (err) {
      if (!mounted || err?.name === "AbortError") return;
      state.bookingsLoading = false;
      state.bookingsError = err?.detail || "Could not load your bookings.";
      renderBookings();
    }
  };

  const renderAlertBlock = () => {
    if (!state.stepAlert) return "";
    return html`<div
      class="sp-alert sp-alert--error"
      id="book-step-alert"
      role="alert"
      tabindex="-1"
      style="margin-bottom: var(--sp-4);"
    >
      ${renderAlertHead("error", state.stepAlert.title)}
      ${state.stepAlert.detail
        ? html`<div class="sp-alert__detail">Server detail: ${state.stepAlert.detail}</div>`
        : ""}
      ${state.stepAlert.suggestSlotChange || state.stepAlert.jumpToBookings
        ? html`<div class="sp-alert__actions">
            ${state.stepAlert.suggestSlotChange && state.step !== 1
              ? html`<button type="button" class="sp-btn sp-btn--sm" id="book-alert-pick-slot">
                  <span>Pick Another Slot (Step 1)</span>
                </button>`
              : ""}
            ${state.stepAlert.jumpToBookings
              ? html`<button type="button" class="sp-btn sp-btn--sm" id="book-alert-jump-bookings">
                  <span>View My Bookings Below</span>
                </button>`
              : ""}
          </div>`
        : ""}
    </div>`;
  };

  const renderStep1Body = () => {
    if (state.slotsLoading && state.slots.length === 0) {
      return html`<div class="sp-grid sp-grid--3">
        ${renderSkeleton({ height: 96 })}
        ${renderSkeleton({ height: 96 })}
        ${renderSkeleton({ height: 96 })}
      </div>`;
    }
    if (state.slotsError && state.slots.length === 0) {
      return html`<div class="sp-alert sp-alert--error" role="alert">
        ${renderAlertHead("error", "Failed to load parking slots.")}
        <div class="sp-alert__detail">${state.slotsError}</div>
        <div class="sp-alert__actions">
          <button type="button" class="sp-btn sp-btn--sm" id="book-retry-slots-btn">Retry</button>
        </div>
      </div>`;
    }

    const filtered = state.slots.filter((s) => state.zoneFilter === "ALL" || s.zone === state.zoneFilter);
    const byZone = new Map();
    filtered.forEach((s) => {
      if (!byZone.has(s.zone)) byZone.set(s.zone, []);
      byZone.get(s.zone).push(s);
    });
    const zones = Array.from(byZone.keys()).sort();
    const selectedSlot = getSelectedSlot();

    return html`<div class="sp-book-slots-wrap">
      <div class="sp-book-step-head">
        <h2 tabindex="-1" data-step-heading>Step 1: Choose a Parking Slot</h2>
        <div class="u-cluster">
          ${["ALL", "A", "B"].map(
            (z) => html`<button
              type="button"
              class="sp-btn sp-btn--sm ${state.zoneFilter === z ? "sp-btn--primary" : ""}"
              data-book-zone="${z}"
              aria-pressed="${state.zoneFilter === z ? "true" : "false"}"
            >
              ${z === "ALL" ? "All Zones" : `Zone ${z}`}
            </button>`
          )}
          <button type="button" class="sp-btn sp-btn--sm" id="book-refresh-slots">
            ${iconSvg("refresh", { size: 15 })}
            <span>Refresh</span>
          </button>
        </div>
      </div>

      ${renderAlertBlock()}

      ${zones.map(
        (zone) => html`<div class="sp-zone-section">
          <div class="sp-zone-section__title">Zone ${zone}</div>
          <div class="sp-zone-grid">
            ${byZone.get(zone).map((slot) =>
              renderSlotCard({
                id: slot.id,
                label: slot.label,
                status: slot.status,
                sublabel: slotSublabel(slot),
                interactive: true,
                selected: state.selectedSlotId === slot.id,
                disabled: slot.status === "MAINTENANCE",
              })
            )}
          </div>
        </div>`
      )}

      <div class="sp-book-schedule-box" id="book-slot-schedule" aria-live="polite">
        ${selectedSlot
          ? html`<div class="sp-book-schedule-box__head">
                <div class="u-cluster">
                  <strong class="u-mono">Slot ${selectedSlot.label}</strong>
                  <span class="u-muted">Zone ${selectedSlot.zone}</span>
                  ${renderStatusChip(selectedSlot.status)}
                </div>
                <span class="u-muted u-mono" style="font-size: 0.78rem;">Times shown in IST (${DISPLAY_TZ})</span>
              </div>
              ${Array.isArray(selectedSlot.upcoming_bookings) && selectedSlot.upcoming_bookings.length > 0
                ? html`<div class="u-muted" style="font-size: 0.82rem;">Upcoming booked windows on this bay:</div>
                    <div class="sp-book-schedule-box__windows">
                      ${selectedSlot.upcoming_bookings.map(
                        (w) => html`<span class="sp-chip sp-chip--reserved">
                          <span class="sp-chip__icon">${iconSvg("clock", { size: 12 })}</span>
                          <span>${formatLocalDateTime(w.start_time, DISPLAY_TZ)} &rarr; ${formatTimeWindow(w.start_time, w.end_time, DISPLAY_TZ)}</span>
                        </span>`
                      )}
                    </div>`
                : html`<div class="u-muted" style="font-size: 0.84rem;">No upcoming reservations on this bay.</div>`}`
          : html`<div class="u-muted" style="font-size: 0.88rem;">
              Select any non-maintenance bay above to inspect its upcoming booked windows and proceed.
            </div>`}
      </div>

      <div class="sp-book-actions">
        <span class="u-muted" style="font-size: 0.84rem;">Maintenance slots are disabled and cannot be reserved.</span>
        <button
          type="button"
          class="sp-btn sp-btn--primary"
          id="book-step1-next"
          ${selectedSlot ? "" : "disabled"}
        >
          <span>Next: Details</span>
          ${iconSvg("arrow", { size: 16 })}
        </button>
      </div>
    </div>`;
  };

  const renderStep2Body = () => {
    const selectedSlot = getSelectedSlot();
    const preview = renderComputedWindowPreview();
    const hintCheck = validateBookingDetailsHint({
      date: state.form.date,
      time: state.form.time,
      durationMin: state.form.durationMin,
      vehicleNumber: state.form.vehicleNumber,
      vehicleType: state.form.vehicleType,
    });
    const durNum = Number(state.form.durationMin);

    return html`<div>
      <div class="sp-book-step-head">
        <h2 tabindex="-1" data-step-heading>Step 2: Reservation Details</h2>
        ${selectedSlot
          ? html`<div class="u-cluster">
              <span class="u-mono" style="font-weight: 700;">Slot ${selectedSlot.label}</span>
              ${renderStatusChip(selectedSlot.status)}
              <button type="button" class="sp-btn sp-btn--sm" id="book-change-slot-btn">Change Slot</button>
            </div>`
          : ""}
      </div>

      ${renderAlertBlock()}

      <form id="book-details-form" class="u-stack" novalidate>
        <div class="sp-book-form-grid">
          <div class="sp-field">
            <label class="sp-field__label" for="book-date">Start Date (${DISPLAY_TZ})</label>
            <input
              id="book-date"
              name="date"
              type="date"
              class="sp-input ${state.fieldErrors.date ? "sp-input--error" : ""}"
              value="${state.form.date}"
              aria-invalid="${state.fieldErrors.date ? "true" : "false"}"
            />
            ${state.fieldErrors.date
              ? html`<span class="sp-field__error" role="alert">${state.fieldErrors.date}</span>`
              : ""}
          </div>

          <div class="sp-field">
            <label class="sp-field__label" for="book-time">Start Time (IST, 24h)</label>
            <input
              id="book-time"
              name="time"
              type="time"
              class="sp-input ${state.fieldErrors.time ? "sp-input--error" : ""}"
              value="${state.form.time}"
              aria-invalid="${state.fieldErrors.time ? "true" : "false"}"
            />
            ${state.fieldErrors.time
              ? html`<span class="sp-field__error" role="alert">${state.fieldErrors.time}</span>`
              : preview.inPast
                ? html`<span class="sp-field__hint">Hint: Start time is in the past; the server requires >= now - 1 min.</span>`
                : html`<span class="sp-field__hint">Converted automatically to UTC from ${DISPLAY_TZ}.</span>`}
          </div>

          <div class="sp-field sp-book-full">
            <span class="sp-field__label">Duration Presets</span>
            <div class="sp-preset-group" role="group" aria-label="Duration presets">
              ${DURATION_PRESETS.map(
                (p) => html`<button
                  type="button"
                  class="sp-preset-btn"
                  data-dur-preset="${p.minutes}"
                  aria-pressed="${durNum === p.minutes ? "true" : "false"}"
                >
                  ${p.label}
                </button>`
              )}
            </div>
          </div>

          <div class="sp-field">
            <label class="sp-field__label" for="book-duration">Custom Duration (minutes)</label>
            <input
              id="book-duration"
              name="duration"
              type="number"
              step="5"
              class="sp-input u-mono ${state.fieldErrors.duration ? "sp-input--error" : ""}"
              value="${state.form.durationMin}"
              aria-invalid="${state.fieldErrors.duration ? "true" : "false"}"
            />
            ${state.fieldErrors.duration
              ? html`<span class="sp-field__error" role="alert">${state.fieldErrors.duration}</span>`
              : hintCheck.hints.duration
                ? html`<span class="sp-field__hint">${hintCheck.hints.duration}</span>`
                : html`<span class="sp-field__hint">Allowed: 30 to 1440 minutes (30 min – 24 h).</span>`}
          </div>

          <div class="sp-field">
            <label class="sp-field__label" for="book-vehicle">Vehicle Registration Plate</label>
            <input
              id="book-vehicle"
              name="vehicle"
              type="text"
              maxlength="32"
              class="sp-input u-mono ${state.fieldErrors.vehicleNumber ? "sp-input--error" : ""}"
              placeholder="KA-01-MJ-4821"
              value="${state.form.vehicleNumber}"
              aria-invalid="${state.fieldErrors.vehicleNumber ? "true" : "false"}"
            />
            ${state.fieldErrors.vehicleNumber
              ? html`<span class="sp-field__error" role="alert">${state.fieldErrors.vehicleNumber}</span>`
              : hintCheck.hints.vehicleNumber
                ? html`<span class="sp-field__hint">${hintCheck.hints.vehicleNumber}</span>`
                : html`<span class="sp-field__hint">3–32 characters; trimmed and uppercased cleanly.</span>`}
          </div>

          <div class="sp-field sp-book-full">
            <span class="sp-field__label">Vehicle Type</span>
            <div class="sp-segmented" role="group" aria-label="Vehicle type">
              ${["CAR", "BIKE"].map(
                (vt) => html`<button
                  type="button"
                  class="sp-btn ${state.form.vehicleType === vt ? "sp-btn--primary" : ""}"
                  data-vtype-opt="${vt}"
                  aria-pressed="${state.form.vehicleType === vt ? "true" : "false"}"
                >
                  ${iconSvg(vt === "CAR" ? "car" : "upi", { size: 16 })}
                  <span>${vt}</span>
                </button>`
              )}
            </div>
            ${state.fieldErrors.vehicleType
              ? html`<span class="sp-field__error" role="alert">${state.fieldErrors.vehicleType}</span>`
              : ""}
          </div>
        </div>

        <div class="sp-book-schedule-box" id="book-window-preview">
          <div class="u-cluster" style="justify-content: space-between;">
            <span class="u-muted" style="font-size: 0.84rem;">Display Preview (IST)</span>
            <span class="u-mono" style="font-size: 0.84rem;">
              ${preview.ok ? `${preview.startText} -> ${preview.endText} · ${preview.durText}` : "Enter date and time"}
            </span>
          </div>
        </div>

        <div class="sp-book-actions">
          <button type="button" class="sp-btn" id="book-step2-back">
            ${iconSvg("chevronLeft", { size: 16 })}
            <span>Back</span>
          </button>
          <button type="submit" class="sp-btn sp-btn--primary" id="book-step2-next">
            <span>Review Booking</span>
            ${iconSvg("arrow", { size: 16 })}
          </button>
        </div>
      </form>
    </div>`;
  };

  const renderStep3Body = () => {
    const selectedSlot = getSelectedSlot();
    const preview = renderComputedWindowPreview();
    const cleanPlate = normalizeVehicleNumber(state.form.vehicleNumber);

    return html`<div>
      <div class="sp-book-step-head">
        <h2 tabindex="-1" data-step-heading>Step 3: Review &amp; Confirm</h2>
        <span class="u-muted" style="font-size: 0.84rem;">Authoritative checks run on the server when confirmed.</span>
      </div>

      ${renderAlertBlock()}

      <div class="sp-summary-list">
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Parking Bay</span>
          <span class="sp-summary-item__value u-mono">
            ${selectedSlot ? `Slot ${selectedSlot.label} (Zone ${selectedSlot.zone})` : `Slot #${state.selectedSlotId}`}
          </span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Vehicle</span>
          <span class="sp-summary-item__value">
            <span class="u-mono">${cleanPlate || "—"}</span>
            ${renderStatusChip(state.form.vehicleType)}
          </span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Start Time (${DISPLAY_TZ})</span>
          <span class="sp-summary-item__value u-mono">${preview.startText}</span>
        </div>
        <div class="sp-summary-item">
          <span class="sp-summary-item__label">Display End Time (${DISPLAY_TZ})</span>
          <span class="sp-summary-item__value u-mono">${preview.endText}</span>
        </div>
        <div class="sp-summary-item sp-book-full">
          <span class="sp-summary-item__label">Requested Duration</span>
          <span class="sp-summary-item__value u-mono">${preview.durText}</span>
        </div>
      </div>

      <p class="u-muted" style="margin-top: var(--sp-3); font-size: 0.82rem;">
        Parking tariffs and overtime surcharges are calculated exclusively by the server at exit.
      </p>

      <div class="sp-book-actions">
        <button
          type="button"
          class="sp-btn"
          id="book-step3-back"
          ${state.submitting ? "disabled" : ""}
        >
          ${iconSvg("chevronLeft", { size: 16 })}
          <span>Back to Details</span>
        </button>
        <button
          type="button"
          class="sp-btn sp-btn--primary"
          id="book-confirm-btn"
          ${state.submitting ? "disabled" : ""}
        >
          ${iconSvg("check", { size: 17 })}
          <span>${state.submitting ? "Confirming..." : "Confirm Reservation"}</span>
        </button>
      </div>
    </div>`;
  };

  const renderStep4Body = () => {
    const b = state.createdBooking;
    if (!b) return "";
    const windowText = `${formatLocalDateTime(b.start_time, DISPLAY_TZ)} -> ${formatLocalDateTime(b.end_time, DISPLAY_TZ)}`;

    return html`<div>
      <div class="sp-book-step-head">
        <h2 tabindex="-1" data-step-heading>Step 4: Signed QR Gate Pass</h2>
      </div>

      <div class="sp-success-banner" role="status">
        <svg class="sp-success-banner__check" id="book-success-check" viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <circle data-check-stroke cx="12" cy="12" r="10" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
          <path data-check-stroke d="m9 12 2 2 4-4" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <div>
          <div class="sp-success-banner__title">Reservation #${b.id} Confirmed</div>
          <div class="sp-success-banner__sub">
            Bay <strong class="u-mono">${b.slot_label}</strong> reserved for <strong class="u-mono">${b.vehicle_number}</strong>. Present this QR pass at gate entry from 10 minutes before to 15 minutes after your start time.
          </div>
        </div>
      </div>

      ${renderTicketCard({
        bookingId: b.id,
        slotLabel: b.slot_label,
        zone: b.zone,
        vehicleNumber: b.vehicle_number,
        vehicleType: b.vehicle_type,
        windowText,
        status: b.status,
        qrImgUrl: state.createdQrUrl,
        qrSize: 256,
        qrZoomable: true,
        holo: true,
        note: "Click or tap the QR code to enlarge up to 420 px. Signed with backend QR_SECRET.",
        actions: html`<button type="button" class="sp-btn sp-btn--primary sp-btn--sm" id="book-download-qr-btn">
            ${iconSvg("download", { size: 15 })}
            <span>Download PNG</span>
          </button>
          <button type="button" class="sp-btn sp-btn--sm" id="book-another-btn">
            <span>Book Another Slot</span>
          </button>`,
      })}
    </div>`;
  };

  const renderWizard = () => {
    if (!mounted) return;
    const wizardBodyEl = container.querySelector("#book-wizard-card");
    if (!wizardBodyEl) return;

    if (activeTicketCleanup) {
      activeTicketCleanup();
      activeTicketCleanup = null;
    }

    const fromPct = stepPct(state.prevStep);
    const toPct = stepPct(state.step);
    let stepContent = "";
    if (state.step === 1) stepContent = renderStep1Body();
    else if (state.step === 2) stepContent = renderStep2Body();
    else if (state.step === 3) stepContent = renderStep3Body();
    else stepContent = renderStep4Body();

    setSafeHtml(
      wizardBodyEl,
      html`<div class="sp-card__body">
        <div id="book-stepper-wrap">
          ${renderStepper({
            steps: STEP_LABELS,
            current: state.step,
            fillPct: fromPct,
          })}
        </div>
        <div id="book-step-panel">${stepContent}</div>
      </div>`
    );

    const fillEl = wizardBodyEl.querySelector(".sp-stepper__fill");
    const panelEl = wizardBodyEl.querySelector("#book-step-panel");
    const direction = state.step >= state.prevStep ? 1 : -1;
    animateStepperProgress(fillEl, toPct, ctx.gsapCtx);
    if (state.step !== state.prevStep) {
      animateStepPanelIn(panelEl, direction, ctx.gsapCtx);
      state.prevStep = state.step;
    }

    if (state.step === 4) {
      const checkSvg = wizardBodyEl.querySelector("#book-success-check");
      const ticketEl = wizardBodyEl.querySelector("[data-holo-ticket]");
      animateCheckmarkDraw(checkSvg, ctx.gsapCtx);
      activeTicketCleanup = animateQrTicketPass(ticketEl, ctx.gsapCtx);
    }

    bindWizardEvents(wizardBodyEl);

    if (state.shouldMoveHeadingFocus) {
      state.shouldMoveHeadingFocus = false;
      const heading = wizardBodyEl.querySelector("[data-step-heading]");
      heading?.focus();
    }
  };

  const goToStep = (nextStep, { alert = null, errors = {}, focusHeading = true } = {}) => {
    state.prevStep = state.step;
    state.step = nextStep;
    state.stepAlert = alert;
    state.fieldErrors = errors;
    state.shouldMoveHeadingFocus = focusHeading;
    renderWizard();
  };

  const bindWizardEvents = (root) => {
    root.querySelectorAll("[data-book-zone]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.zoneFilter = btn.getAttribute("data-book-zone");
        renderWizard();
      });
    });

    root.querySelector("#book-refresh-slots")?.addEventListener("click", () => refreshSlots());
    root.querySelector("#book-retry-slots-btn")?.addEventListener("click", () => refreshSlots());

    root.querySelectorAll("[data-slot-id]").forEach((cardBtn) => {
      cardBtn.addEventListener("click", () => {
        if (cardBtn.disabled) return;
        const id = Number(cardBtn.getAttribute("data-slot-id"));
        state.selectedSlotId = id;
        state.stepAlert = null;
        renderWizard();
        const freshCard = root.querySelector(`[data-slot-id="${id}"]`);
        animateSlotLift(freshCard, ctx.gsapCtx);
      });
    });

    root.querySelector("#book-step1-next")?.addEventListener("click", () => {
      if (!state.selectedSlotId) return;
      goToStep(2, { alert: null, errors: {} });
    });

    // Step 2 live bindings
    const updatePreviewLive = () => {
      captureStep2Inputs();
      const previewEl = root.querySelector("#book-window-preview");
      if (!previewEl) return;
      const p = renderComputedWindowPreview();
      setSafeHtml(
        previewEl,
        html`<div class="u-cluster" style="justify-content: space-between;">
          <span class="u-muted" style="font-size: 0.84rem;">Display Preview (IST)</span>
          <span class="u-mono" style="font-size: 0.84rem;">
            ${p.ok ? `${p.startText} -> ${p.endText} · ${p.durText}` : "Enter date and time"}
          </span>
        </div>`
      );
    };

    root.querySelector("#book-date")?.addEventListener("input", updatePreviewLive);
    root.querySelector("#book-time")?.addEventListener("input", updatePreviewLive);
    root.querySelector("#book-duration")?.addEventListener("input", () => {
      updatePreviewLive();
      const val = Number(state.form.durationMin);
      root.querySelectorAll("[data-dur-preset]").forEach((b) => {
        b.setAttribute("aria-pressed", Number(b.getAttribute("data-dur-preset")) === val ? "true" : "false");
      });
    });
    root.querySelector("#book-vehicle")?.addEventListener("input", captureStep2Inputs);

    root.querySelectorAll("[data-dur-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureStep2Inputs();
        state.form.durationMin = btn.getAttribute("data-dur-preset");
        renderWizard();
      });
    });

    root.querySelectorAll("[data-vtype-opt]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureStep2Inputs();
        state.form.vehicleType = btn.getAttribute("data-vtype-opt");
        renderWizard();
      });
    });

    root.querySelector("#book-change-slot-btn")?.addEventListener("click", () => {
      captureStep2Inputs();
      goToStep(1, { alert: null, errors: {} });
    });

    root.querySelector("#book-step2-back")?.addEventListener("click", () => {
      captureStep2Inputs();
      goToStep(1, { alert: null, errors: {} });
    });

    root.querySelector("#book-details-form")?.addEventListener("submit", (e) => {
      e.preventDefault();
      captureStep2Inputs();
      const { errors } = validateBookingDetailsHint({
        date: state.form.date,
        time: state.form.time,
        durationMin: state.form.durationMin,
        vehicleNumber: state.form.vehicleNumber,
        vehicleType: state.form.vehicleType,
      });
      if (Object.keys(errors).length > 0) {
        state.fieldErrors = errors;
        state.stepAlert = {
          title: "Please complete the highlighted fields before continuing.",
        };
        renderWizard();
        root.querySelector("[aria-invalid='true']")?.focus();
        return;
      }
      goToStep(3, { alert: null, errors: {} });
    });

    // Step 3 bindings
    root.querySelector("#book-step3-back")?.addEventListener("click", () => {
      goToStep(2, { alert: null, errors: {} });
    });

    root.querySelector("#book-confirm-btn")?.addEventListener("click", async () => {
      if (state.submitting) return;
      state.submitting = true;
      state.stepAlert = null;
      renderWizard();

      try {
        // Refresh latest slots right before submitting, while keeping server authoritative
        await getSlots(ctx.signal).then((fresh) => {
          if (mounted && Array.isArray(fresh)) state.slots = fresh;
        }).catch(() => {});

        const { startIso, endIso } = computeWindowIso();
        const payload = {
          slot_id: Number(state.selectedSlotId),
          vehicle_number: normalizeVehicleNumber(state.form.vehicleNumber),
          vehicle_type: state.form.vehicleType,
          start_time: startIso,
          end_time: endIso,
        };

        const booking = await createBooking(payload, ctx.signal);
        if (!mounted) return;

        let qrBlob = null;
        let qrUrl = "";
        try {
          const qrRes = await fetchBookingQrBlob(booking.id, ctx.signal);
          qrBlob = qrRes.blob;
          qrUrl = trackBlobUrl(qrBlob);
        } catch {
          // QR fetch failed silently; ticket still shows metadata
        }
        if (!mounted) {
          revokeTrackedBlob(qrUrl);
          return;
        }

        if (state.createdQrUrl) revokeTrackedBlob(state.createdQrUrl);
        state.submitting = false;
        state.createdBooking = booking;
        state.createdQrBlob = qrBlob;
        state.createdQrUrl = qrUrl;

        ctx.store.pushToast({
          title: `Reservation #${booking.id} confirmed`,
          message: `Slot ${booking.slot_label} reserved for ${booking.vehicle_number}.`,
          tone: "success",
        });

        state.bookings = [booking, ...state.bookings.filter((x) => x.id !== booking.id)];
        renderBookings();
        goToStep(4, { alert: null, errors: {} });
        refreshSlots({ silent: true });
        refreshBookings({ silent: true });
      } catch (err) {
        if (!mounted || err?.name === "AbortError") return;
        state.submitting = false;
        const mapped = classifyBookingError(err);
        if (mapped.step === 1 && /maintenance/i.test(mapped.detail)) {
          state.selectedSlotId = null;
        }
        refreshSlots({ silent: true });
        goToStep(mapped.step, {
          alert: mapped,
          errors: mapped.fieldErrors || {},
          focusHeading: true,
        });
      }
    });

    // Step 4 bindings
    root.querySelector("[data-ticket-qr-zoom]")?.addEventListener("click", () => {
      if (state.createdBooking) openQrModal(state.createdBooking);
    });

    root.querySelector("#book-download-qr-btn")?.addEventListener("click", async () => {
      const b = state.createdBooking;
      if (!b) return;
      try {
        const blob = state.createdQrBlob || (await fetchBookingQrBlob(b.id, ctx.signal)).blob;
        triggerBlobDownload(blob, `booking-${b.id}-qr.png`);
      } catch (err) {
        if (err?.name === "AbortError") return;
        ctx.store.pushToast({
          title: "QR download failed",
          message: err?.detail || "Could not fetch QR PNG.",
          tone: "error",
        });
      }
    });

    root.querySelector("#book-another-btn")?.addEventListener("click", () => {
      if (state.createdQrUrl) {
        revokeTrackedBlob(state.createdQrUrl);
        state.createdQrUrl = "";
      }
      state.createdBooking = null;
      state.createdQrBlob = null;
      const freshDt = defaultDateTimeInputs();
      state.form = {
        date: freshDt.date,
        time: freshDt.time,
        durationMin: "60",
        vehicleNumber: "",
        vehicleType: "CAR",
      };
      state.selectedSlotId = null;
      goToStep(1, { alert: null, errors: {} });
      refreshSlots();
    });

    root.querySelector("#book-alert-pick-slot")?.addEventListener("click", () => {
      goToStep(1, { alert: null, errors: {} });
    });

    root.querySelector("#book-alert-jump-bookings")?.addEventListener("click", () => {
      container.querySelector("#my-bookings-section")?.scrollIntoView({ behavior: "smooth" });
    });
  };

  const openQrModal = async (booking) => {
    let modalBlobUrl = "";
    let modalBlob = null;
    const modal = openModal({
      title: `QR Pass · Booking #${booking.id}`,
      body: html`<div class="sp-qr-modal-stage" id="book-qr-modal-body">
        ${renderSkeleton({ height: 220, label: "Loading QR code" })}
        <p class="u-muted">Fetching signed QR from server...</p>
      </div>`,
      footer: html`<button type="button" class="sp-btn" data-modal-close>Close</button>
        <button type="button" class="sp-btn sp-btn--primary" id="book-modal-dl-btn" disabled>
          ${iconSvg("download", { size: 15 })}
          <span>Download PNG</span>
        </button>`,
      onClose: () => {
        if (modalBlobUrl) revokeTrackedBlob(modalBlobUrl);
        activeModalRef = null;
      },
    });
    activeModalRef = modal;

    try {
      const res = await fetchBookingQrBlob(booking.id, ctx.signal);
      if (!mounted || activeModalRef !== modal) return;
      modalBlob = res.blob;
      modalBlobUrl = trackBlobUrl(modalBlob);

      const stage = modal.element.querySelector("#book-qr-modal-body");
      const dlBtn = modal.element.querySelector("#book-modal-dl-btn");
      if (stage) {
        setSafeHtml(
          stage,
          html`<div class="sp-ticket__qr-stage sp-ticket__qr-stage--modal">
              <img class="sp-ticket__qr-img" src="${modalBlobUrl}" width="420" height="420" alt="Booking #${booking.id} QR" />
            </div>
            ${booking.listing_title
              ? html`<div style="font-weight: 700; font-size: 0.94rem;">
                  ${booking.listing_title}
                  ${booking.rate_snapshot != null ? html` · <span class="u-mono">${formatRs(booking.rate_snapshot)}/h</span>` : ""}
                </div>`
              : ""}
            ${booking.address_private
              ? html`<div style="font-size: 0.84rem;">Exact address (private): <strong>${booking.address_private}</strong></div>`
              : ""}
            <div class="u-mono" style="font-size: 0.9rem; font-weight: 700;">
              Slot ${booking.slot_label} (Zone ${booking.zone}) &middot; ${booking.vehicle_number}
            </div>
            <div class="u-mono u-muted" style="font-size: 0.8rem;">
              ${formatLocalDateTime(booking.start_time, DISPLAY_TZ)} &rarr; ${formatLocalDateTime(booking.end_time, DISPLAY_TZ)}
            </div>
            <p class="u-muted" style="font-size: 0.82rem;">
              Present this pass at gate entry from 10 minutes before to 15 minutes after your start time.
            </p>`
        );
      }
      if (dlBtn) {
        dlBtn.disabled = false;
        dlBtn.addEventListener("click", () => {
          if (modalBlob) triggerBlobDownload(modalBlob, `booking-${booking.id}-qr.png`);
        });
      }
    } catch (err) {
      if (!mounted || err?.name === "AbortError" || activeModalRef !== modal) return;
      const stage = modal.element.querySelector("#book-qr-modal-body");
      if (stage) {
        setSafeHtml(
          stage,
          html`<div class="sp-alert sp-alert--error" role="alert">
            ${renderAlertHead("error", "Could not load QR image.")}
            <div class="sp-alert__detail">${err?.detail || "Request failed."}</div>
          </div>`
        );
      }
    }
  };

  const openCancelConfirmModal = (booking) => {
    const windowText = `${formatLocalDateTime(booking.start_time, DISPLAY_TZ)} -> ${formatLocalDateTime(booking.end_time, DISPLAY_TZ)}`;
    const modal = openModal({
      title: `Cancel Reservation #${booking.id}?`,
      body: html`<div class="u-stack" style="gap: 10px;">
        <p>Cancel reservation for <strong class="u-mono">${booking.vehicle_number}</strong> in <strong class="u-mono">Slot ${booking.slot_label}</strong>?</p>
        <p class="u-mono u-muted" style="font-size: 0.84rem;">${windowText}</p>
        <p class="u-muted" style="font-size: 0.84rem;">This immediately releases the bay for other drivers and cannot be undone.</p>
      </div>`,
      footer: html`<button type="button" class="sp-btn" data-modal-close>Keep Reservation</button>
        <button type="button" class="sp-btn sp-btn--danger-solid" id="book-confirm-cancel-btn">
          <span>Yes, Cancel Booking</span>
        </button>`,
      onClose: () => {
        activeModalRef = null;
      },
    });
    activeModalRef = modal;

    modal.element.querySelector("#book-confirm-cancel-btn")?.addEventListener("click", async () => {
      modal.close();
      const snapshot = state.bookings.map((item) => ({ ...item }));
      state.bookings = state.bookings.map((item) =>
        item.id === booking.id ? { ...item, status: "CANCELLED", qr_token: null, qr_url: null } : item
      );
      renderBookings();

      try {
        const updated = await cancelBooking(booking.id, ctx.signal);
        if (!mounted) return;
        state.bookings = state.bookings.map((item) => (item.id === booking.id ? updated : item));
        renderBookings();
        ctx.store.pushToast({
          title: `Booking #${booking.id} cancelled`,
          message: `Slot ${booking.slot_label} for ${booking.vehicle_number} has been released.`,
          tone: "success",
        });
        refreshSlots({ silent: true });
      } catch (err) {
        if (!mounted || err?.name === "AbortError") return;
        state.bookings = snapshot;
        renderBookings();
        ctx.store.pushToast({
          title: "Could not cancel booking",
          message: err?.detail || "Rollback applied.",
          tone: "error",
        });
      }
    });
  };

  const renderBookings = () => {
    if (!mounted) return;
    const listEl = container.querySelector("#book-my-list");
    const countEl = container.querySelector("#book-my-count");
    if (!listEl) return;

    if (countEl) {
      countEl.textContent = `${state.bookings.length} total`;
    }

    if (state.bookingsLoading) {
      setSafeHtml(
        listEl,
        html`<div class="sp-bookings-list">
          ${renderSkeleton({ height: 104 })}
          ${renderSkeleton({ height: 104 })}
        </div>`
      );
      return;
    }

    if (state.bookingsError) {
      setSafeHtml(
        listEl,
        html`<div class="sp-alert sp-alert--error" role="alert">
          ${renderAlertHead("error", "Failed to load My Bookings.")}
          <div class="sp-alert__detail">${state.bookingsError}</div>
        </div>`
      );
      return;
    }

    if (state.bookings.length === 0) {
      setSafeHtml(
        listEl,
        renderEmptyState({
          title: "No Bookings Yet",
          message: "Use the reservation wizard above to reserve a parking bay and generate a QR pass.",
          icon: "calendar",
        })
      );
      return;
    }

    setSafeHtml(
      listEl,
      html`<div class="sp-bookings-list">
        ${state.bookings.map((b) => {
          const windowText = `${formatLocalDateTime(b.start_time, DISPLAY_TZ)} -> ${formatLocalDateTime(b.end_time, DISPLAY_TZ)}`;
          const isReserved = b.status === "RESERVED";
          const isActive = b.status === "ACTIVE";
          const noteText = isReserved
            ? "Present at gate entry from 10 minutes before to 15 minutes after your start time."
            : isActive
              ? "Vehicle is currently parked inside. Proceed to Exit & Pay when checking out."
              : "";
          const actionsHtml = isReserved
            ? html`<button type="button" class="sp-btn sp-btn--sm sp-btn--primary" data-booking-qr="${b.id}">
                  ${iconSvg("qr", { size: 15 })}
                  <span>Show QR</span>
                </button>
                <button type="button" class="sp-btn sp-btn--sm sp-btn--danger" data-booking-cancel="${b.id}">
                  ${iconSvg("x", { size: 15 })}
                  <span>Cancel</span>
                </button>`
            : isActive
              ? html`<a href="#/exit" class="sp-btn sp-btn--sm sp-btn--primary" data-booking-checkout="${b.id}">
                  ${iconSvg("card", { size: 15 })}
                  <span>Check out</span>
                </a>`
              : "";
          const isPrivate = b.rate_snapshot != null;
          const listingType = b.listing_title ? (isPrivate ? "PRIVATE" : "MANAGED_LOT") : "";
          const rateText = isPrivate
            ? `${formatRs(b.rate_snapshot)}/h`
            : b.listing_title
              ? "Lot tariff"
              : "";
          const addressPrivate =
            isPrivate && (isReserved || isActive) && b.address_private ? b.address_private : "";
          return renderTicketCard({
            bookingId: b.id,
            listingTitle: b.listing_title || "",
            listingType,
            rateText,
            addressPrivate,
            slotLabel: b.slot_label,
            zone: b.zone,
            vehicleNumber: b.vehicle_number,
            vehicleType: b.vehicle_type,
            windowText,
            status: b.status,
            note: noteText,
            actions: actionsHtml,
          });
        })}
      </div>`
    );

    listEl.querySelectorAll("[data-booking-qr]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.getAttribute("data-booking-qr"));
        const target = state.bookings.find((b) => b.id === id);
        if (target) openQrModal(target);
      });
    });

    listEl.querySelectorAll("[data-booking-cancel]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.getAttribute("data-booking-cancel"));
        const target = state.bookings.find((b) => b.id === id);
        if (target) openCancelConfirmModal(target);
      });
    });
  };

  // Mount base layout
  setSafeHtml(
    container,
    html`<div class="u-stack">
      ${renderPageHeader({
        title: "Book Slot",
        subtitle: "Select a vacant or future bay, set your IST window, confirm with server checks, and download your QR pass.",
        icon: "calendar",
      })}

      <section class="sp-card" id="book-wizard-card" data-animate-section></section>

      <section class="sp-card" id="my-bookings-section" data-animate-section>
        <header class="sp-card__header">
          <div>
            <div class="sp-card__title-wrap">
              <span class="sp-card__icon">${iconSvg("receipt", { size: 18 })}</span>
              <h2 class="sp-card__title">My Bookings</h2>
            </div>
            <p class="sp-card__subtitle">Your reservations and active/past tickets in ${DISPLAY_TZ}.</p>
          </div>
          <div class="u-cluster">
            <span class="sp-chip sp-chip--info" id="book-my-count">0 total</span>
            <button type="button" class="sp-btn sp-btn--sm" id="book-my-refresh-btn">
              ${iconSvg("refresh", { size: 15 })}
              <span>Refresh</span>
            </button>
          </div>
        </header>
        <div class="sp-card__body" id="book-my-list"></div>
      </section>
    </div>`
  );

  container.querySelector("#book-my-refresh-btn")?.addEventListener("click", () => refreshBookings());

  renderWizard();
  renderBookings();

  await Promise.allSettled([refreshSlots(), refreshBookings()]);
}

export function unmount() {
  mounted = false;
  cleanupFns.forEach((fn) => fn());
  cleanupFns = [];

  if (activeTicketCleanup) {
    activeTicketCleanup();
    activeTicketCleanup = null;
  }
  if (activeModalRef) {
    activeModalRef.close();
    activeModalRef = null;
  }

  gsap.killTweensOf(
    ".sp-stepper__fill, #book-step-panel, [data-slot-id], [data-check-stroke], [data-holo-ticket], [data-ticket-laser]"
  );

  for (const url of Array.from(activeBlobUrls)) {
    revokeTrackedBlob(url);
  }
  activeBlobUrls.clear();
}
