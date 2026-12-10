import { DISPLAY_TZ } from "../config.js";
import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { formatRs } from "../utils/money.js";
import {
  build14DayScheduleStrip,
  formatLocalDateTime,
  utcIsoToZonedInputs,
  zonedInputToUtcIso,
} from "../utils/time.js";
import {
  normalizeVehicleNumber,
  parseFastApi422,
  validateBookingDetailsHint,
} from "../utils/validators.js";
import { createBooking, fetchBookingQrBlob } from "../api/bookings.js";
import { getListing, getListingAvailability, quoteListing } from "../api/listings.js";
import { getNegotiationSummary, startNegotiation } from "../api/negotiations.js";
import { createBlobTracker, triggerBlobDownload } from "../utils/blobTracker.js";
import { createMapView } from "../ui/mapView.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderTicketCard } from "../ui/ticketCard.js";
import { renderEmptyState } from "../ui/emptyState.js";
import { renderSkeleton } from "../ui/skeleton.js";
import { openModal } from "../ui/modal.js";
import { iconSvg } from "../ui/icons.js";
import { renderAlertHead } from "../ui/alert.js";
import { animateAvailabilityBars } from "../animations/find.js";
import {
  animateCheckmarkDraw,
  animateQrTicketPass,
} from "../animations/bookSlot.js";
import { animatePriceNumber } from "../animations/offers.js";
import { gsap } from "../animations/setup.js";

const DURATION_PRESETS = [
  { mins: 30, label: "30m" },
  { mins: 60, label: "1h" },
  { mins: 120, label: "2h" },
  { mins: 180, label: "3h" },
  { mins: 240, label: "4h" },
  { mins: 480, label: "8h" },
];

let spotMounted = false;
let spotMapCtrl = null;
let quoteDebounceTimer = null;
let quoteAbortCtrl = null;
let activeTicketCleanup = null;
let activeModalRef = null;
const spotBlobs = createBlobTracker();

function trackBlobUrl(blob) {
  return spotBlobs.track(blob);
}

function revokeBlobUrl(url) {
  spotBlobs.revoke(url);
}

function revokeAllBlobs() {
  spotBlobs.revokeAll();
}

function clearQuoteAsync() {
  if (quoteDebounceTimer !== null) {
    window.clearTimeout(quoteDebounceTimer);
    quoteDebounceTimer = null;
  }
  if (quoteAbortCtrl) {
    quoteAbortCtrl.abort();
    quoteAbortCtrl = null;
  }
}

export function stopActivity() {
  clearQuoteAsync();
}

export function unmount() {
  spotMounted = false;
  clearQuoteAsync();
  if (activeTicketCleanup) {
    activeTicketCleanup();
    activeTicketCleanup = null;
  }
  if (activeModalRef) {
    activeModalRef.close();
    activeModalRef = null;
  }
  if (spotMapCtrl) {
    spotMapCtrl.destroy();
    spotMapCtrl = null;
  }
  revokeAllBlobs();
  gsap.killTweensOf(
    "#spot-detail-root .sp-spot-14d__seg, #spot-detail-root [data-check-stroke], #spot-detail-root [data-holo-ticket], #spot-detail-root [data-ticket-laser]"
  );
}

function classifySpotBookingError(err) {
  const status = err?.status || 0;
  const detail = String(err?.detail || "Could not complete reservation.");

  if (status === 409) {
    if (/own listing/i.test(detail)) {
      return {
        kind: "own_listing",
        title: "You cannot book your own listing",
        detail,
      };
    }
    if (/most \d+|RESERVED/i.test(detail)) {
      return {
        kind: "limit_3",
        title: "Active reservation limit reached (max 3 bookings)",
        detail,
        showMyBookingsLink: true,
      };
    }
    if (/overlapping/i.test(detail)) {
      return {
        kind: "overlap",
        title: "Selected time overlaps an existing booking",
        detail,
      };
    }
    if (/no slots are available|maintenance|occupied/i.test(detail)) {
      return {
        kind: "slot_taken",
        title: "All bays on this spot are currently taken or unavailable",
        detail,
      };
    }
    if (/availability|outside|schedule|block|validity|paused|approved|window|minute|hour|open|closed/i.test(detail)) {
      return {
        kind: "availability",
        title: "Selected window is outside spot availability",
        detail,
      };
    }
    return {
      kind: "conflict",
      title: "Booking conflict (HTTP 409)",
      detail,
    };
  }

  if (status === 400) {
    return {
      kind: "bad_request",
      title: "Check booking start time or duration",
      detail,
    };
  }

  if (status === 422) {
    const parsed = parseFastApi422(err?.raw);
    return {
      kind: "validation",
      title: "Validation failed",
      detail: parsed.summary,
      fieldErrors: parsed.fieldErrors,
    };
  }

  return {
    kind: "error",
    title: status === 0 ? "Backend API unreachable" : `Reservation failed (HTTP ${status})`,
    detail,
  };
}

function initialWindowFromStoreOrDefault(storeWin, listing) {
  const minMins = Number(listing?.min_booking_minutes) || 30;
  const maxMins = Number(listing?.max_booking_minutes) || 1440;
  const clampDur = (m) => {
    const num = Number(m);
    if (!Number.isFinite(num)) return Math.min(maxMins, Math.max(minMins, 60));
    return Math.min(maxMins, Math.max(minMins, Math.round(num)));
  };

  if (storeWin) {
    if (storeWin.mode === "window" && storeWin.date && storeWin.time) {
      return {
        date: storeWin.date,
        time: storeWin.time,
        durationMin: String(clampDur(storeWin.durationMin)),
      };
    }
    const minStartMs = Date.now() + 2 * 60000;
    const savedStartMs = storeWin.startIso ? Date.parse(storeWin.startIso) : NaN;
    const targetIso = new Date(
      Number.isFinite(savedStartMs) && savedStartMs > minStartMs ? savedStartMs : minStartMs
    ).toISOString();
    const parts = utcIsoToZonedInputs(targetIso, DISPLAY_TZ);
    return {
      date: parts.date,
      time: parts.time,
      durationMin: String(clampDur(storeWin.durationMin)),
    };
  }

  const tenMinAhead = utcIsoToZonedInputs(new Date(Date.now() + 10 * 60000).toISOString(), DISPLAY_TZ);
  return {
    date: tenMinAhead.date,
    time: tenMinAhead.time,
    durationMin: String(clampDur(60)),
  };
}

function pickInitialVehicleType(listing, storeWin) {
  const allowed = String(listing?.vehicle_types || "BOTH").toUpperCase();
  if (allowed === "CAR") return "CAR";
  if (allowed === "BIKE") return "BIKE";
  return storeWin?.vehicleType === "BIKE" ? "BIKE" : "CAR";
}

export async function mount(container, ctx) {
  spotMounted = true;
  clearQuoteAsync();
  if (activeTicketCleanup) {
    activeTicketCleanup();
    activeTicketCleanup = null;
  }
  if (spotMapCtrl) {
    spotMapCtrl.destroy();
    spotMapCtrl = null;
  }
  revokeAllBlobs();

  let mounted = true;
  const rawId = ctx?.query?.id;
  const spotId = /^[1-9]\d*$/.test(String(rawId || "").trim()) ? Number(rawId) : null;

  if (!spotId) {
    setSafeHtml(
      container,
      html`<div class="u-stack">
        ${renderPageHeader({
          title: "Spot Not Found",
          subtitle: "Select a parking listing from Find Parking to inspect availability and rates.",
          icon: "mapPin",
        })}
        <section class="sp-card">
          <div class="sp-card__body">
            ${renderEmptyState({
              icon: "mapPin",
              title: "Invalid or Missing Spot ID",
              message: "Open Find Parking to browse nearby vacant driveways and garages.",
              actionHtml: html`<a href="#/find" class="sp-btn sp-btn--primary">Back to Find Parking</a>`,
            })}
          </div>
        </section>
      </div>`
    );
    return;
  }

  setSafeHtml(
    container,
    html`<div class="u-stack sp-spot-shell" id="spot-detail-root">
      ${renderSkeleton({ variant: "card", height: 220, label: "Loading spot details" })}
    </div>`
  );

  let listing = null;
  let avail = null;
  try {
    [listing, avail] = await Promise.all([
      getListing(spotId, ctx.signal),
      getListingAvailability(spotId, {}, ctx.signal),
    ]);
  } catch (err) {
    if (!mounted || !spotMounted || err?.name === "AbortError" || ctx.signal.aborted) return;
    setSafeHtml(
      container,
      html`<div class="u-stack">
        ${renderPageHeader({
          title: `Spot #${spotId}`,
          subtitle: "Parking listing details",
          icon: "mapPin",
          actions: html`<a href="#/find" class="sp-btn">Back to Find Parking</a>`,
        })}
        <section class="sp-card">
          <div class="sp-card__body">
            ${renderEmptyState({
              icon: "alert",
              title: "Listing Unavailable",
              message: err?.detail || "This parking spot could not be loaded.",
              actionHtml: html`<a href="#/find" class="sp-btn sp-btn--primary">Find Nearby Spots</a>`,
            })}
          </div>
        </section>
      </div>`
    );
    return;
  }
  if (!mounted || !spotMounted || ctx.signal.aborted) return;

  const tz = listing.tz || avail?.tz || DISPLAY_TZ;
  const effectiveBikeRate =
    listing.bike_price_per_hour != null
      ? listing.bike_price_per_hour
      : Math.ceil(Number(listing.price_per_hour || 0) * 0.5);

  const savedWin = ctx.store.getState().searchWindow;
  const initWin = initialWindowFromStoreOrDefault(savedWin, listing);

  const pendingIntent = ctx.store.getState().pendingOfferIntent;
  const shouldAutoOpenOffer =
    Boolean(pendingIntent && Number(pendingIntent.listingId) === Number(listing.id) && ctx.store.getState().auth?.token);
  if (shouldAutoOpenOffer) {
    ctx.store.clearPendingOfferIntent();
  }

  const state = {
    form: {
      date: initWin.date,
      time: initWin.time,
      durationMin: initWin.durationMin,
      vehicleType: pickInitialVehicleType(listing, savedWin),
      vehicleNumber: "",
    },
    quoteLoading: false,
    quoteError: null,
    quoteData: null,
    fieldErrors: {},
    bookAlert: null,
    submitting: false,
    createdBooking: null,
    createdQrBlob: null,
    createdQrUrl: "",
    offerOpen: shouldAutoOpenOffer && Boolean(listing.negotiable && listing.status === "APPROVED"),
    offerPrice: "",
    offerNote: "",
    offerError: null,
    offerSubmitting: false,
  };

  const computeWindowIso = () => {
    const startIso = zonedInputToUtcIso(state.form.date, state.form.time, DISPLAY_TZ);
    const durMin = Number(state.form.durationMin);
    if (!Number.isFinite(durMin) || durMin <= 0) {
      throw new Error("Enter a valid booking duration in minutes.");
    }
    const endIso = new Date(Date.parse(startIso) + durMin * 60000).toISOString();
    return { startIso, endIso, durMin };
  };

  const currentHourlyRate = () => {
    if (state.quoteData && Number.isFinite(Number(state.quoteData.rate_per_hour))) {
      return Number(state.quoteData.rate_per_hour);
    }
    return state.form.vehicleType === "BIKE" ? effectiveBikeRate : Number(listing.price_per_hour || 0);
  };

  const render14DayStrip = (availabilityData) => {
    const stripEl = container.querySelector("#spot-availability-14d");
    if (!stripEl) return;
    const days14 = build14DayScheduleStrip(
      availabilityData?.available_intervals || [],
      availabilityData?.busy_periods || [],
      tz
    );
    setSafeHtml(
      stripEl,
      html`${days14.map(
        (d) => html`<div class="sp-preview-14d__day" data-spot-day="${d.dateStr}">
          <span class="sp-preview-14d__date">${d.shortDate}</span>
          <div class="sp-spot-14d__track" aria-hidden="true">
            ${d.segments.map(
              (seg) => html`<div
                class="sp-spot-14d__seg"
                style="left: ${seg.leftPct.toFixed(1)}%; width: ${Math.max(2, seg.widthPct).toFixed(1)}%;"
              ></div>`
            )}
            ${d.busySegments.map(
              (seg) => html`<div
                class="sp-spot-14d__seg sp-spot-14d__seg--busy"
                style="left: ${seg.leftPct.toFixed(1)}%; width: ${Math.max(2, seg.widthPct).toFixed(1)}%;"
              ></div>`
            )}
          </div>
          <span class="sp-preview-14d__hours">${d.hoursLabel}</span>
        </div>`
      )}`
    );
  };

  const updateMapPrivacyNote = () => {
    const noteEl = container.querySelector("#spot-address-privacy-note");
    if (!noteEl) return;
    const revealed = state.createdBooking?.address_private || listing.address_private;
    if (revealed) {
      noteEl.textContent = revealed;
    } else {
      noteEl.textContent = "Exact address shared after booking";
    }
  };

  const renderQuotePanel = () => {
    const qMount = container.querySelector("#spot-quote-panel");
    const bookBtn = container.querySelector("#spot-book-btn");
    const rateNow = currentHourlyRate();

    if (bookBtn) {
      const spanEl = bookBtn.querySelector("span");
      if (spanEl) {
        spanEl.textContent = `Book now at ${formatRs(rateNow)}/h`;
      }
      bookBtn.disabled = state.submitting;
    }

    if (!qMount) return;

    let windowPreview = "";
    try {
      const { startIso, endIso } = computeWindowIso();
      windowPreview = `${formatLocalDateTime(startIso, DISPLAY_TZ)} -> ${formatLocalDateTime(endIso, DISPLAY_TZ)}`;
    } catch {
      windowPreview = "Choose a valid date, start time, and duration";
    }

    if (state.quoteLoading) {
      setSafeHtml(
        qMount,
        html`<div class="sp-spot-quote-box">
          <div class="sp-spot-quote-box__row">
            <span class="u-muted" style="font-size: 0.82rem;">Selected window (${DISPLAY_TZ})</span>
            <span class="u-mono" style="font-size: 0.82rem;">${windowPreview}</span>
          </div>
          ${renderSkeleton({ height: 42, label: "Fetching live price quote" })}
          <div class="u-muted" style="font-size: 0.78rem;">Final fee is calculated at exit from actual time.</div>
        </div>`
      );
      return;
    }

    if (state.quoteError) {
      setSafeHtml(
        qMount,
        html`<div class="sp-spot-quote-box">
          <div class="sp-spot-quote-box__row">
            <span class="u-muted" style="font-size: 0.82rem;">Selected window (${DISPLAY_TZ})</span>
            <span class="u-mono" style="font-size: 0.82rem;">${windowPreview}</span>
          </div>
          <div class="sp-alert sp-alert--warning" role="status">
            ${renderAlertHead("warning", "Could not refresh live quote")}
            <div class="sp-alert__detail">${state.quoteError}</div>
          </div>
          <div class="u-muted" style="font-size: 0.78rem;">Final fee is calculated at exit from actual time.</div>
        </div>`
      );
      return;
    }

    const q = state.quoteData;
    setSafeHtml(
      qMount,
      html`<div class="sp-spot-quote-box">
        <div class="sp-spot-quote-box__row">
          <span class="u-muted" style="font-size: 0.82rem;">Selected window (${DISPLAY_TZ})</span>
          <span class="u-mono" style="font-size: 0.82rem;">${windowPreview}</span>
        </div>
        ${q
          ? html`<div class="sp-spot-quote-box__row">
                <div>
                  <div class="u-muted" style="font-size: 0.8rem;">
                    Rate <strong class="u-mono" id="spot-quote-rate">${formatRs(q.rate_per_hour)}/h</strong>
                    ${q.daily_cap != null ? html` &middot; Cap <span class="u-mono">${formatRs(q.daily_cap)}</span>` : ""}
                    &middot; Grace <span class="u-mono">${q.grace_minutes} min</span>
                  </div>
                  ${q.note ? html`<div class="u-muted" style="font-size: 0.76rem;">${q.note}</div>` : ""}
                </div>
                <div class="sp-spot-quote-box__total" id="spot-quote-total">${formatRs(q.estimated_total)}</div>
              </div>
              ${!q.fits && q.friendly_reason_if_not
                ? html`<div class="sp-alert sp-alert--warning" id="spot-quote-fit-msg" role="status">
                    ${renderAlertHead("warning", "Outside schedule or capacity")}
                    <div class="sp-alert__detail">${q.friendly_reason_if_not}</div>
                  </div>`
                : ""}`
          : ""}
        <div class="u-muted" id="spot-quote-final-note" style="font-size: 0.78rem;">
          Estimated quote &mdash; final fee is calculated at exit from actual time.
        </div>
      </div>`
    );
  };

  const fetchLiveQuote = async ({ immediate = false } = {}) => {
    clearQuoteAsync();
    if (!mounted || !spotMounted) return;

    let win;
    try {
      win = computeWindowIso();
    } catch {
      state.quoteLoading = false;
      state.quoteData = null;
      state.quoteError = "Enter a valid date, start time, and duration.";
      renderQuotePanel();
      return;
    }

    const execute = async () => {
      if (!mounted || !spotMounted || ctx.signal.aborted) return;
      if (quoteAbortCtrl) quoteAbortCtrl.abort();
      quoteAbortCtrl = new AbortController();
      const ctrl = quoteAbortCtrl;

      state.quoteLoading = true;
      state.quoteError = null;
      renderQuotePanel();

      try {
        const res = await quoteListing(
          listing.id,
          {
            start: win.startIso,
            end: win.endIso,
            vehicle_type: state.form.vehicleType,
          },
          ctrl.signal
        );
        if (!mounted || !spotMounted || ctrl.signal.aborted || ctx.signal.aborted) return;
        state.quoteLoading = false;
        state.quoteError = null;
        state.quoteData = res;
        renderQuotePanel();
      } catch (err) {
        if (!mounted || !spotMounted || err?.name === "AbortError" || ctx.signal.aborted) return;
        state.quoteLoading = false;
        state.quoteError = err?.detail || "Quote unavailable for this window.";
        state.quoteData = null;
        renderQuotePanel();
      } finally {
        if (quoteAbortCtrl === ctrl) quoteAbortCtrl = null;
      }
    };

    if (immediate) {
      await execute();
    } else {
      quoteDebounceTimer = window.setTimeout(() => {
        quoteDebounceTimer = null;
        execute();
      }, 300);
    }
  };

  const openQrModal = async (booking) => {
    let modalBlobUrl = "";
    let modalBlob = null;
    const modal = openModal({
      title: `QR Pass · Booking #${booking.id}`,
      body: html`<div class="sp-qr-modal-stage" id="spot-qr-modal-body">
        ${renderSkeleton({ height: 220, label: "Loading QR code" })}
        <p class="u-muted">Fetching signed QR from server...</p>
      </div>`,
      footer: html`<button type="button" class="sp-btn" data-modal-close>Close</button>
        <button type="button" class="sp-btn sp-btn--primary" id="spot-modal-dl-btn" disabled>
          ${iconSvg("download", { size: 15 })}
          <span>Download PNG</span>
        </button>`,
      onClose: () => {
        if (modalBlobUrl) revokeBlobUrl(modalBlobUrl);
        activeModalRef = null;
      },
    });
    activeModalRef = modal;

    try {
      const res = await fetchBookingQrBlob(booking.id, ctx.signal);
      if (!mounted || !spotMounted || activeModalRef !== modal) return;
      modalBlob = res.blob;
      modalBlobUrl = trackBlobUrl(modalBlob);

      const stage = modal.element.querySelector("#spot-qr-modal-body");
      const dlBtn = modal.element.querySelector("#spot-modal-dl-btn");
      if (stage) {
        setSafeHtml(
          stage,
          html`<div class="sp-ticket__qr-stage sp-ticket__qr-stage--modal">
              <img class="sp-ticket__qr-img" src="${modalBlobUrl}" width="420" height="420" alt="Booking #${booking.id} QR" />
            </div>
            <div class="u-mono" style="font-size: 0.9rem; font-weight: 700;">
              ${booking.listing_title || listing.title} · Slot ${booking.slot_label} · ${booking.vehicle_number}
            </div>
            ${booking.address_private
              ? html`<div style="font-size: 0.85rem;">Exact address (private): <strong>${booking.address_private}</strong></div>`
              : ""}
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
      const stage = modal.element.querySelector("#spot-qr-modal-body");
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

  const renderBookingCard = () => {
    const cardBody = container.querySelector("#spot-booking-card-body");
    if (!cardBody || !mounted) return;

    if (activeTicketCleanup) {
      activeTicketCleanup();
      activeTicketCleanup = null;
    }

    const bk = state.createdBooking;
    if (bk) {
      const windowText = `${formatLocalDateTime(bk.start_time, DISPLAY_TZ)} -> ${formatLocalDateTime(bk.end_time, DISPLAY_TZ)}`;
      const isPrivate = bk.rate_snapshot != null || listing.type === "PRIVATE";
      const addr = bk.address_private || listing.address_private || "";

      setSafeHtml(
        cardBody,
        html`<div class="u-stack" style="gap: 14px;" id="spot-booking-success">
          <div class="sp-success-banner" role="status">
            <svg class="sp-success-banner__check" id="spot-success-check" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle data-check-stroke cx="12" cy="12" r="10" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
              <path data-check-stroke d="m9 12 2 2 4-4" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <div>
              <div class="sp-success-banner__title">Reservation #${bk.id} Confirmed</div>
              <div class="sp-success-banner__sub">
                Bay <strong class="u-mono">${bk.slot_label}</strong> reserved for <strong class="u-mono">${bk.vehicle_number}</strong>.
                ${bk.rate_snapshot != null ? html`Locked rate <strong class="u-mono">${formatRs(bk.rate_snapshot)}/h</strong>.` : ""}
              </div>
            </div>
          </div>

          ${addr
            ? html`<div class="sp-spot-address-box" id="spot-revealed-address" role="status">
                <span class="sp-spot-address-box__label">Revealed Exact Address</span>
                <span class="sp-spot-address-box__value">${addr}</span>
                <span class="sp-spot-address-box__note">
                  This address is private and revealed only to you for your active/reserved booking and to the spot owner.
                </span>
              </div>`
            : ""}

          <div id="spot-ticket-wrap">
            ${renderTicketCard({
              bookingId: bk.id,
              listingTitle: bk.listing_title || listing.title,
              listingType: isPrivate ? "PRIVATE" : "MANAGED_LOT",
              rateText: bk.rate_snapshot != null ? `${formatRs(bk.rate_snapshot)}/h` : "Lot tariff",
              addressPrivate: addr,
              slotLabel: bk.slot_label,
              zone: bk.zone,
              vehicleNumber: bk.vehicle_number,
              vehicleType: bk.vehicle_type,
              windowText,
              status: bk.status,
              qrImgUrl: state.createdQrUrl,
              qrSize: 244,
              qrZoomable: true,
              holo: true,
              note: "Present at gate entry from 10 minutes before to 15 minutes after your start time.",
              actions: html`<button type="button" class="sp-btn sp-btn--primary sp-btn--sm" id="spot-download-qr-btn">
                  ${iconSvg("download", { size: 15 })}
                  <span>Download QR</span>
                </button>
                <a href="#/book" class="sp-btn sp-btn--sm" id="spot-goto-bookings-btn">
                  <span>My Bookings</span>
                </a>
                <button type="button" class="sp-btn sp-btn--sm" id="spot-book-another-btn">
                  <span>Book Another Window</span>
                </button>`,
            })}
          </div>
        </div>`
      );

      animateCheckmarkDraw(cardBody.querySelector("#spot-success-check"), ctx.gsapCtx);
      activeTicketCleanup = animateQrTicketPass(cardBody.querySelector("[data-holo-ticket]"), ctx.gsapCtx);

      cardBody.querySelector("[data-ticket-qr-zoom]")?.addEventListener("click", () => openQrModal(bk));
      cardBody.querySelector("#spot-download-qr-btn")?.addEventListener("click", async () => {
        try {
          const blob = state.createdQrBlob || (await fetchBookingQrBlob(bk.id, ctx.signal)).blob;
          triggerBlobDownload(blob, `booking-${bk.id}-qr.png`);
        } catch (err) {
          if (err?.name === "AbortError") return;
          ctx.store.pushToast({
            title: "QR download failed",
            message: err?.detail || "Could not fetch QR PNG.",
            tone: "error",
          });
        }
      });
      cardBody.querySelector("#spot-book-another-btn")?.addEventListener("click", () => {
        if (state.createdQrUrl) {
          revokeBlobUrl(state.createdQrUrl);
          state.createdQrUrl = "";
        }
        state.createdBooking = null;
        state.createdQrBlob = null;
        state.bookAlert = null;
        renderBookingCard();
        fetchLiveQuote({ immediate: true });
      });
      return;
    }

    const allowedV = String(listing.vehicle_types || "BOTH").toUpperCase();
    const fe = state.fieldErrors || {};
    const durNum = Number(state.form.durationMin);
    const rateNow = currentHourlyRate();
    const loggedIn = Boolean(ctx.store.getState().auth?.token);

    setSafeHtml(
      cardBody,
      html`<form id="spot-booking-form" class="u-stack" style="gap: 14px;" novalidate>
        ${state.bookAlert
          ? html`<div
              class="sp-alert sp-alert--error"
              id="spot-book-alert"
              data-alert-kind="${state.bookAlert.kind || "error"}"
              role="alert"
              tabindex="-1"
            >
              ${renderAlertHead("error", state.bookAlert.title)}
              <div class="sp-alert__detail">${state.bookAlert.detail}</div>
              ${state.bookAlert.showMyBookingsLink
                ? html`<div class="sp-alert__actions">
                    <a href="#/book" class="sp-btn sp-btn--sm">Open My Bookings</a>
                  </div>`
                : ""}
            </div>`
          : ""}

        <div class="sp-book-form-grid">
          <div class="sp-field">
            <label class="sp-field__label" for="spot-book-date">Start Date (${DISPLAY_TZ})</label>
            <input
              id="spot-book-date"
              type="date"
              class="sp-input ${fe.date ? "sp-input--error" : ""}"
              value="${state.form.date}"
              aria-invalid="${fe.date ? "true" : "false"}"
            />
            ${fe.date ? html`<span class="sp-field__error" role="alert">${fe.date}</span>` : ""}
          </div>

          <div class="sp-field">
            <label class="sp-field__label" for="spot-book-time">Start Time (${DISPLAY_TZ})</label>
            <input
              id="spot-book-time"
              type="time"
              class="sp-input ${fe.time || fe.start_time ? "sp-input--error" : ""}"
              value="${state.form.time}"
              aria-invalid="${fe.time || fe.start_time ? "true" : "false"}"
            />
            ${fe.time || fe.start_time
              ? html`<span class="sp-field__error" role="alert">${fe.time || fe.start_time}</span>`
              : ""}
          </div>

          <div class="sp-field sp-book-full">
            <span class="sp-field__label">Duration Presets</span>
            <div class="sp-preset-group" role="group" aria-label="Spot booking duration presets">
              ${DURATION_PRESETS.map(
                (p) => html`<button
                  type="button"
                  class="sp-preset-btn"
                  data-spot-dur-preset="${p.mins}"
                  aria-pressed="${durNum === p.mins ? "true" : "false"}"
                >
                  ${p.label}
                </button>`
              )}
            </div>
          </div>

          <div class="sp-field">
            <label class="sp-field__label" for="spot-book-duration">Duration (minutes)</label>
            <input
              id="spot-book-duration"
              type="number"
              min="30"
              max="1440"
              step="5"
              class="sp-input u-mono ${fe.duration ? "sp-input--error" : ""}"
              value="${state.form.durationMin}"
              aria-invalid="${fe.duration ? "true" : "false"}"
            />
            ${fe.duration
              ? html`<span class="sp-field__error" role="alert">${fe.duration}</span>`
              : html`<span class="sp-field__hint">Spot rules: ${listing.min_booking_minutes}–${listing.max_booking_minutes} min.</span>`}
          </div>

          <div class="sp-field">
            <label class="sp-field__label" for="spot-book-vehicle">Vehicle Plate</label>
            <input
              id="spot-book-vehicle"
              type="text"
              maxlength="32"
              class="sp-input u-mono ${fe.vehicleNumber || fe.vehicle_number ? "sp-input--error" : ""}"
              placeholder="KA01AB1234"
              value="${state.form.vehicleNumber}"
              aria-invalid="${fe.vehicleNumber || fe.vehicle_number ? "true" : "false"}"
            />
            ${fe.vehicleNumber || fe.vehicle_number
              ? html`<span class="sp-field__error" id="spot-book-vehicle-err" role="alert">${fe.vehicleNumber || fe.vehicle_number}</span>`
              : html`<span class="sp-field__hint">3–32 characters.</span>`}
          </div>

          <div class="sp-field sp-book-full">
            <span class="sp-field__label">Vehicle Type</span>
            <div class="sp-segmented" role="group" aria-label="Vehicle type">
              ${["CAR", "BIKE"].map((vt) => {
                const disabledV = allowedV !== "BOTH" && allowedV !== vt;
                return html`<button
                  type="button"
                  class="sp-btn ${state.form.vehicleType === vt ? "sp-btn--primary" : ""}"
                  data-spot-vtype="${vt}"
                  aria-pressed="${state.form.vehicleType === vt ? "true" : "false"}"
                  ${disabledV ? "disabled" : ""}
                >
                  ${iconSvg(vt === "CAR" ? "car" : "upi", { size: 16 })}
                  <span>${vt}</span>
                </button>`;
              })}
            </div>
          </div>
        </div>

        <div id="spot-quote-panel" aria-live="polite"></div>

        ${!loggedIn
          ? html`<p class="u-muted" style="font-size: 0.82rem;">
              You can review the live quote as a guest; signing in will bring you right back to this spot to finish booking.
            </p>`
          : ""}

        <div class="u-cluster">
          <button
            type="submit"
            class="sp-btn sp-btn--primary"
            id="spot-book-btn"
            ${state.submitting ? "disabled" : ""}
          >
            ${iconSvg("check", { size: 16 })}
            <span>Book now at ${formatRs(rateNow)}/h</span>
          </button>
          ${listing.type === "PRIVATE" && listing.status === "APPROVED" && listing.negotiable
            ? html`<button
                type="button"
                class="sp-btn"
                id="spot-offer-btn"
                aria-expanded="${state.offerOpen ? "true" : "false"}"
              >
                ${iconSvg("tag", { size: 16 })}
                <span>Make an offer</span>
              </button>`
            : html`<button
                type="button"
                class="sp-btn"
                id="spot-offer-btn"
                disabled
                aria-disabled="true"
              >
                <span>Fixed price (not negotiable)</span>
              </button>`}
        </div>
      </form>
      <div id="spot-offer-panel"></div>`
    );

    const canOffer = listing.type === "PRIVATE" && listing.status === "APPROVED" && listing.negotiable;
    const minOffer = Math.max(1, Math.ceil(Number(rateNow) * 0.5));
    const offerMount = cardBody.querySelector("#spot-offer-panel");

    const renderOfferPanel = () => {
      if (!offerMount || !canOffer || !state.offerOpen) {
        if (offerMount) setSafeHtml(offerMount, "");
        return;
      }
      if (state.offerPrice === "") {
        state.offerPrice = String(Math.max(minOffer, Math.round((minOffer + rateNow) / 2)));
      }
      const previewPrice = Math.max(minOffer, Math.min(rateNow, Number(state.offerPrice) || minOffer));
      setSafeHtml(
        offerMount,
        html`<section class="sp-spot-offer-box u-stack" style="gap: 12px;" aria-label="Make a price offer">
          <div class="u-cluster" style="justify-content: space-between;">
            <h3 class="sp-card__title" style="margin: 0; font-size: 1rem;">
              ${iconSvg("tag", { size: 16 })}
              <span>Make an Offer</span>
            </h3>
            <span class="u-mono u-muted" style="font-size: 0.82rem;">${state.form.vehicleType} &middot; ${state.form.date} ${state.form.time}</span>
          </div>

          ${state.offerError
            ? html`<div class="sp-alert sp-alert--error" id="spot-offer-alert" role="alert" tabindex="-1">
                ${renderAlertHead("error", "Could not submit offer")}
                <div class="sp-alert__detail">${state.offerError}</div>
              </div>`
            : ""}

          <div class="sp-price-stepper">
            <div class="u-cluster" style="justify-content: space-between;">
              <strong>Proposed Hourly Rate</strong>
              <span class="sp-price-stepper__readout" id="spot-offer-rate-readout">${formatRs(previewPrice)}/h</span>
            </div>
            <p class="sp-price-stepper__hint" id="spot-offer-bounds-hint">
              Allowed range: ${formatRs(minOffer)}/h (50%) &ndash; ${formatRs(rateNow)}/h (list rate). Whole rupees only.
            </p>
            <div class="sp-price-stepper__row">
              <button type="button" class="sp-price-stepper__btn" data-spot-offer-step="-5" aria-label="Decrease offer by Rs 5">-5</button>
              <button type="button" class="sp-price-stepper__btn" data-spot-offer-step="-1" aria-label="Decrease offer by Rs 1">-1</button>
              <label class="u-sr-only" for="spot-offer-price">Offer hourly rate in rupees</label>
              <input
                id="spot-offer-price"
                type="number"
                step="1"
                min="${minOffer}"
                max="${rateNow}"
                class="sp-input sp-price-stepper__input"
                value="${state.offerPrice}"
              />
              <button type="button" class="sp-price-stepper__btn" data-spot-offer-step="1" aria-label="Increase offer by Rs 1">+1</button>
              <button type="button" class="sp-price-stepper__btn" data-spot-offer-step="5" aria-label="Increase offer by Rs 5">+5</button>
              <button type="button" class="sp-btn sp-btn--sm" data-spot-offer-preset="${minOffer}">Min ${formatRs(minOffer)}</button>
              <button type="button" class="sp-btn sp-btn--sm" data-spot-offer-preset="${rateNow}">List ${formatRs(rateNow)}</button>
            </div>
          </div>

          <div class="sp-field">
            <label class="sp-field__label" for="spot-offer-note">Optional Note (plain text)</label>
            <textarea
              id="spot-offer-note"
              class="sp-input"
              rows="2"
              maxlength="200"
              placeholder="e.g. Flexible arrival window or compact car"
            >${state.offerNote}</textarea>
            <div class="sp-note-counter">
              <span>Sent directly to the listing host.</span>
              <span class="u-mono" id="spot-offer-note-count">${state.offerNote.length} / 200</span>
            </div>
          </div>

          <p class="u-muted" style="font-size: 0.82rem; margin: 0;">
            An accepted offer is binding and immediately creates a RESERVED booking at your agreed hourly rate.
          </p>

          <div class="u-cluster">
            <button
              type="button"
              class="sp-btn sp-btn--primary"
              id="spot-offer-submit-btn"
              ${state.offerSubmitting ? "disabled" : ""}
            >
              ${iconSvg("check", { size: 16 })}
              <span>${state.offerSubmitting ? "Sending Offer..." : "Send Offer"}</span>
            </button>
            <button type="button" class="sp-btn sp-btn--ghost" id="spot-offer-close-btn">
              <span>Cancel</span>
            </button>
          </div>
        </section>`
      );

      const priceInput = offerMount.querySelector("#spot-offer-price");
      const readoutEl = offerMount.querySelector("#spot-offer-rate-readout");
      const noteInput = offerMount.querySelector("#spot-offer-note");
      const noteCount = offerMount.querySelector("#spot-offer-note-count");

      const updateOfferStepper = (nextVal) => {
        const oldVal = Number(state.offerPrice || previewPrice);
        const clamped = Math.max(minOffer, Math.min(rateNow, Math.round(Number(nextVal) || minOffer)));
        state.offerPrice = String(clamped);
        if (priceInput) priceInput.value = state.offerPrice;
        if (readoutEl) animatePriceNumber(readoutEl, oldVal, clamped, ctx.gsapCtx);
      };

      offerMount.querySelectorAll("[data-spot-offer-step]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const delta = Number(btn.getAttribute("data-spot-offer-step") || 0);
          updateOfferStepper(Number(priceInput?.value || state.offerPrice || previewPrice) + delta);
        });
      });

      offerMount.querySelectorAll("[data-spot-offer-preset]").forEach((btn) => {
        btn.addEventListener("click", () => {
          updateOfferStepper(Number(btn.getAttribute("data-spot-offer-preset") || previewPrice));
        });
      });

      priceInput?.addEventListener("input", () => {
        state.offerPrice = priceInput.value;
        const n = Number(priceInput.value);
        if (readoutEl && Number.isFinite(n) && n > 0) {
          readoutEl.textContent = `${formatRs(Math.round(n))}/h`;
        }
      });

      noteInput?.addEventListener("input", () => {
        state.offerNote = noteInput.value;
        if (noteCount) noteCount.textContent = `${state.offerNote.length} / 200`;
      });

      offerMount.querySelector("#spot-offer-close-btn")?.addEventListener("click", () => {
        state.offerOpen = false;
        state.offerError = null;
        renderBookingCard();
      });

      offerMount.querySelector("#spot-offer-submit-btn")?.addEventListener("click", async () => {
        if (state.offerSubmitting) return;
        captureFormInputs();

        const rawPrice = Number(priceInput?.value ?? state.offerPrice);
        if (!Number.isInteger(rawPrice) || rawPrice < minOffer || rawPrice > rateNow) {
          state.offerError = `Enter a whole rupee price between Rs ${minOffer}/h and Rs ${rateNow}/h.`;
          renderOfferPanel();
          offerMount.querySelector("#spot-offer-alert")?.focus();
          return;
        }

        const { errors } = validateBookingDetailsHint({
          date: state.form.date,
          time: state.form.time,
          durationMin: state.form.durationMin,
          vehicleNumber: state.form.vehicleNumber,
          vehicleType: state.form.vehicleType,
        });
        if (Object.keys(errors).length > 0) {
          state.fieldErrors = errors;
          state.offerError = errors.vehicleNumber || errors.date || errors.time || errors.duration || "Check your window and vehicle plate.";
          renderBookingCard();
          offerMount.querySelector("#spot-offer-alert")?.focus();
          return;
        }

        let win;
        try {
          win = computeWindowIso();
        } catch (err) {
          state.offerError = err?.message || "Invalid booking window.";
          renderOfferPanel();
          return;
        }

        state.offerSubmitting = true;
        state.offerError = null;
        renderOfferPanel();

        try {
          const created = await startNegotiation(
            {
              listing_id: listing.id,
              start: win.startIso,
              end: win.endIso,
              vehicle_type: state.form.vehicleType,
              vehicle_number: normalizeVehicleNumber(state.form.vehicleNumber),
              offer_price_per_hour: rawPrice,
              note: state.offerNote.trim() || null,
            },
            ctx.signal
          );
          if (!mounted || !spotMounted) return;
          ctx.store.pushToast({
            title: created.status === "ACCEPTED" ? "Offer auto-accepted!" : "Offer sent!",
            message:
              created.status === "ACCEPTED"
                ? `Confirmed booking at Rs ${created.current_price}/h.`
                : `Sent Rs ${created.current_price}/h offer to the host.`,
            tone: "success",
          });
          getNegotiationSummary(ctx.signal)
            .then((s) => {
              if (s) {
                ctx.store.setOffersBadge({
                  unseenEvents: s.unseen_events,
                  awaitingAction: s.awaiting_my_action,
                });
              }
            })
            .catch(() => {});
          ctx.router.navigate("/offers", { id: created.id });
        } catch (err) {
          if (!mounted || !spotMounted || err?.name === "AbortError") return;
          state.offerError = err?.detail || err?.message || "Could not submit offer.";
          state.offerSubmitting = false;
          renderOfferPanel();
          offerMount.querySelector("#spot-offer-alert")?.focus();
        }
      });
    };

    cardBody.querySelector("#spot-offer-btn")?.addEventListener("click", () => {
      if (!canOffer) return;
      captureFormInputs();
      if (!ctx.store.getState().auth?.token) {
        try {
          const { startIso, endIso, durMin } = computeWindowIso();
          ctx.store.setSearchWindow({
            mode: "window",
            date: state.form.date,
            time: state.form.time,
            durationMin: durMin,
            startIso,
            endIso,
            vehicleType: state.form.vehicleType,
          });
        } catch {
          // ignore invalid partial window on guest redirect
        }
        ctx.store.setPendingOfferIntent({ listingId: listing.id });
        ctx.router.navigate("/login", { next: `/spot?id=${listing.id}` });
        return;
      }
      state.offerOpen = !state.offerOpen;
      state.offerError = null;
      renderBookingCard();
    });

    renderQuotePanel();
    bindBookingFormEvents();
    renderOfferPanel();
  };

  const captureFormInputs = () => {
    const d = container.querySelector("#spot-book-date");
    const t = container.querySelector("#spot-book-time");
    const dur = container.querySelector("#spot-book-duration");
    const veh = container.querySelector("#spot-book-vehicle");
    if (d) state.form.date = d.value;
    if (t) state.form.time = t.value;
    if (dur) state.form.durationMin = dur.value;
    if (veh) state.form.vehicleNumber = veh.value;
  };

  const openBookingConfirmModal = () => {
    let win;
    try {
      win = computeWindowIso();
    } catch (e) {
      state.bookAlert = {
        kind: "validation",
        title: "Invalid reservation window",
        detail: e?.message || "Please choose a valid date, start time, and duration.",
      };
      renderBookingCard();
      return;
    }

    const plate = normalizeVehicleNumber(state.form.vehicleNumber);
    const rateNow = currentHourlyRate();
    const estTotal = state.quoteData?.estimated_total;
    const windowText = `${formatLocalDateTime(win.startIso, DISPLAY_TZ)} -> ${formatLocalDateTime(win.endIso, DISPLAY_TZ)}`;

    const modal = openModal({
      title: `Confirm Booking · ${listing.title}`,
      body: html`<div class="u-stack" style="gap: 12px;" id="spot-confirm-modal-body">
        <div class="sp-summary-list">
          <div class="sp-summary-item">
            <span class="sp-summary-item__label">Parking Spot</span>
            <span class="sp-summary-item__value">${listing.title} (${listing.locality})</span>
          </div>
          <div class="sp-summary-item">
            <span class="sp-summary-item__label">Vehicle</span>
            <span class="sp-summary-item__value u-mono">${plate} (${state.form.vehicleType})</span>
          </div>
          <div class="sp-summary-item sp-book-full">
            <span class="sp-summary-item__label">Window (${DISPLAY_TZ})</span>
            <span class="sp-summary-item__value u-mono">${windowText}</span>
          </div>
          <div class="sp-summary-item">
            <span class="sp-summary-item__label">Locked Hourly Rate</span>
            <span class="sp-summary-item__value u-mono">${formatRs(rateNow)}/h</span>
          </div>
          <div class="sp-summary-item">
            <span class="sp-summary-item__label">Estimated Total</span>
            <span class="sp-summary-item__value u-mono">${estTotal != null ? formatRs(estTotal) : "Calculated at exit"}</span>
          </div>
        </div>
        <p class="u-muted" style="font-size: 0.82rem;">
          Exact address is private and revealed immediately upon confirmation. Final fee is calculated at exit from actual time.
        </p>
      </div>`,
      footer: html`<button type="button" class="sp-btn" id="spot-confirm-cancel-btn" data-modal-close>Cancel</button>
        <button type="button" class="sp-btn sp-btn--primary" id="spot-confirm-submit-btn">
          ${iconSvg("check", { size: 16 })}
          <span>Confirm Reservation</span>
        </button>`,
      onClose: () => {
        activeModalRef = null;
      },
    });
    activeModalRef = modal;

    const confirmBtn = modal.element.querySelector("#spot-confirm-submit-btn");
    const cancelBtn = modal.element.querySelector("#spot-confirm-cancel-btn");

    confirmBtn?.addEventListener("click", async () => {
      if (state.submitting) return;
      state.submitting = true;
      confirmBtn.disabled = true;
      if (cancelBtn) cancelBtn.disabled = true;
      const btnText = confirmBtn.querySelector("span");
      if (btnText) btnText.textContent = "Confirming...";

      const bookBtn = container.querySelector("#spot-book-btn");
      if (bookBtn) bookBtn.disabled = true;

      try {
        const booking = await createBooking(
          {
            listing_id: listing.id,
            vehicle_number: plate,
            vehicle_type: state.form.vehicleType,
            start_time: win.startIso,
            end_time: win.endIso,
          },
          ctx.signal
        );
        if (!mounted || !spotMounted || ctx.signal.aborted) return;

        let qrBlob = null;
        let qrUrl = "";
        try {
          const qrRes = await fetchBookingQrBlob(booking.id, ctx.signal);
          qrBlob = qrRes.blob;
          qrUrl = trackBlobUrl(qrBlob);
        } catch {
          // Allow booking success card even if PNG fetch retries later
        }
        if (!mounted || !spotMounted) {
          revokeBlobUrl(qrUrl);
          return;
        }

        if (state.createdQrUrl) revokeBlobUrl(state.createdQrUrl);
        state.submitting = false;
        state.createdBooking = booking;
        state.createdQrBlob = qrBlob;
        state.createdQrUrl = qrUrl;
        state.bookAlert = null;

        modal.close();
        ctx.store.pushToast({
          title: `Reservation #${booking.id} confirmed`,
          message: `Slot ${booking.slot_label} reserved for ${booking.vehicle_number}.`,
          tone: "success",
        });

        renderBookingCard();
        updateMapPrivacyNote();

        // Refresh availability bars silently
        Promise.all([
          getListing(listing.id, ctx.signal).catch(() => null),
          getListingAvailability(listing.id, {}, ctx.signal).catch(() => null),
        ]).then(([freshListing, freshAvail]) => {
          if (!mounted || !spotMounted) return;
          if (freshListing) listing = freshListing;
          if (freshAvail) {
            avail = freshAvail;
            render14DayStrip(freshAvail);
          }
          updateMapPrivacyNote();
        });
      } catch (err) {
        if (!mounted || !spotMounted || err?.name === "AbortError" || ctx.signal.aborted) return;
        state.submitting = false;
        state.bookAlert = classifySpotBookingError(err);
        state.fieldErrors = state.bookAlert.fieldErrors || {};
        modal.close();
        renderBookingCard();
        container.querySelector("#spot-book-alert")?.focus();
      }
    });
  };

  const bindBookingFormEvents = () => {
    const formEl = container.querySelector("#spot-booking-form");
    if (!formEl) return;

    const onWindowChange = () => {
      captureFormInputs();
      state.bookAlert = null;
      state.fieldErrors = {};
      container.querySelectorAll("[data-spot-dur-preset]").forEach((b) => {
        b.setAttribute(
          "aria-pressed",
          Number(b.getAttribute("data-spot-dur-preset")) === Number(state.form.durationMin) ? "true" : "false"
        );
      });
      fetchLiveQuote({ immediate: false });
    };

    formEl.querySelector("#spot-book-date")?.addEventListener("change", onWindowChange);
    formEl.querySelector("#spot-book-time")?.addEventListener("change", onWindowChange);
    formEl.querySelector("#spot-book-duration")?.addEventListener("input", onWindowChange);
    formEl.querySelector("#spot-book-vehicle")?.addEventListener("input", () => {
      captureFormInputs();
      if (state.fieldErrors.vehicleNumber || state.fieldErrors.vehicle_number) {
        delete state.fieldErrors.vehicleNumber;
        delete state.fieldErrors.vehicle_number;
        formEl.querySelector("#spot-book-vehicle")?.classList.remove("sp-input--error");
        formEl.querySelector("#spot-book-vehicle-err")?.remove();
      }
    });

    formEl.querySelectorAll("[data-spot-dur-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        captureFormInputs();
        state.form.durationMin = btn.getAttribute("data-spot-dur-preset") || "60";
        const durEl = formEl.querySelector("#spot-book-duration");
        if (durEl) durEl.value = state.form.durationMin;
        onWindowChange();
      });
    });

    formEl.querySelectorAll("[data-spot-vtype]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        captureFormInputs();
        state.form.vehicleType = btn.getAttribute("data-spot-vtype") || "CAR";
        formEl.querySelectorAll("[data-spot-vtype]").forEach((b) => {
          b.setAttribute(
            "aria-pressed",
            b.getAttribute("data-spot-vtype") === state.form.vehicleType ? "true" : "false"
          );
        });
        fetchLiveQuote({ immediate: false });
      });
    });

    formEl.addEventListener("submit", (e) => {
      e.preventDefault();
      if (state.submitting) return;
      captureFormInputs();

      // Logged-out users preserve current window in memory and return right to this spot
      if (!ctx.store.getState().auth?.token) {
        try {
          const { startIso, endIso, durMin } = computeWindowIso();
          ctx.store.setSearchWindow({
            mode: "window",
            date: state.form.date,
            time: state.form.time,
            durationMin: durMin,
            startIso,
            endIso,
            vehicleType: state.form.vehicleType,
          });
        } catch {
          // ignore window parse error on guest redirect
        }
        ctx.router.navigate("/login", { next: `/spot?id=${listing.id}` });
        return;
      }

      const { errors } = validateBookingDetailsHint({
        date: state.form.date,
        time: state.form.time,
        durationMin: state.form.durationMin,
        vehicleNumber: state.form.vehicleNumber,
        vehicleType: state.form.vehicleType,
      });
      if (Object.keys(errors).length > 0) {
        state.fieldErrors = errors;
        state.bookAlert = {
          kind: "validation",
          title: "Please fix the highlighted booking details",
          detail: errors.vehicleNumber || errors.date || errors.time || errors.duration || "Invalid input.",
        };
        renderBookingCard();
        container.querySelector("[aria-invalid='true']")?.focus();
        return;
      }

      state.fieldErrors = {};
      state.bookAlert = null;
      openBookingConfirmModal();
    });
  };

  setSafeHtml(
    container,
    html`<div class="u-stack sp-spot-shell" id="spot-detail-root" data-spot-id="${listing.id}">
      ${renderPageHeader({
        title: listing.title,
        subtitle: `${listing.locality}, ${listing.city} · ${listing.capacity} bay${listing.capacity === 1 ? "" : "s"} · Timezone ${tz}`,
        icon: "mapPin",
        actions: html`${renderStatusChip(listing.status)}
          ${renderStatusChip(listing.vehicle_types)}
          <a href="#/find" class="sp-btn">Back to Find Parking</a>`,
      })}

      <div class="sp-spot-grid">
        <div class="u-stack" style="gap: 16px;">
          <section class="sp-card" data-animate-section>
            <div class="sp-card__header">
              <div>
                <h2 class="sp-card__title">${iconSvg("tag", { size: 17 })} Pricing &amp; Booking Rules</h2>
                <p class="sp-card__subtitle">Transparent hourly rates and host schedule limits.</p>
              </div>
              ${listing.negotiable ? renderStatusChip("NEGOTIABLE") : ""}
            </div>
            <div class="sp-card__body u-stack" style="gap: 12px;">
              <div class="u-cluster" style="justify-content: space-between;">
                <span class="u-muted">Car Hourly Rate</span>
                <strong class="u-mono">${formatRs(listing.price_per_hour)}/hr</strong>
              </div>
              ${listing.vehicle_types !== "CAR"
                ? html`<div class="u-cluster" style="justify-content: space-between;">
                    <span class="u-muted">Bike Hourly Rate</span>
                    <strong class="u-mono">${formatRs(effectiveBikeRate)}/hr</strong>
                  </div>`
                : ""}
              ${listing.daily_cap
                ? html`<div class="u-cluster" style="justify-content: space-between;">
                    <span class="u-muted">Daily Price Cap</span>
                    <strong class="u-mono">${formatRs(listing.daily_cap)}/day</strong>
                  </div>`
                : ""}
              <div class="u-cluster" style="justify-content: space-between;">
                <span class="u-muted">Booking Length</span>
                <span class="u-mono">${listing.min_booking_minutes} min &ndash; ${listing.max_booking_minutes} min</span>
              </div>
              <div class="u-cluster" style="justify-content: space-between;">
                <span class="u-muted">Price Flexibility</span>
                <span>${listing.negotiable ? "Negotiable — submit an offer on this page" : "Fixed price listing"}</span>
              </div>
              <div class="sp-alert sp-alert--info" role="status">
                ${renderAlertHead("info", html`<span id="spot-avail-summary">${listing.availability_summary}</span>`)}
                ${listing.description ? html`<div class="sp-alert__detail" style="margin-top: 4px; word-break: break-word;">${listing.description}</div>` : ""}
              </div>
            </div>
          </section>

          <section class="sp-card" data-animate-section>
            <div class="sp-card__header">
              <div>
                <h2 class="sp-card__title">${iconSvg("calendar", { size: 17 })} Next 14 Days Availability (${tz})</h2>
                <p class="sp-card__subtitle">Emerald green bars indicate bookable windows; striped slate segments indicate booked busy capacity.</p>
              </div>
            </div>
            <div class="sp-card__body">
              <div class="sp-spot-14d" id="spot-availability-14d"></div>
            </div>
          </section>
        </div>

        <div class="u-stack" style="gap: 16px;">
          <section class="sp-card" data-animate-section>
            <div class="sp-card__header">
              <div>
                <h2 class="sp-card__title">${iconSvg("mapPin", { size: 17 })} Approximate Location</h2>
                <p class="sp-card__subtitle" id="spot-address-privacy-note">
                  ${listing.address_private ? listing.address_private : "Exact address shared after booking"}
                </p>
              </div>
            </div>
            <div class="sp-card__body">
              <div id="spot-map-mount"></div>
            </div>
          </section>

          <section class="sp-card" id="spot-booking-card" data-animate-section>
            <div class="sp-card__header">
              <div>
                <h2 class="sp-card__title">${iconSvg("check", { size: 17 })} Book This Spot</h2>
                <p class="sp-card__subtitle">Live availability quote and instant QR pass.</p>
              </div>
            </div>
            <div class="sp-card__body" id="spot-booking-card-body"></div>
          </section>
        </div>
      </div>
    </div>`
  );

  render14DayStrip(avail);
  renderBookingCard();

  const mapMountEl = container.querySelector("#spot-map-mount");
  if (mapMountEl) {
    spotMapCtrl = createMapView(mapMountEl, {
      center: { lat: listing.lat, lng: listing.lng },
      zoom: 14,
      interactivePin: false,
      heightPx: 290,
      markers: [
        {
          id: listing.id,
          lat: listing.lat,
          lng: listing.lng,
          title: listing.title,
          locality: listing.locality,
          city: listing.city,
          priceText: formatRs(listing.price_per_hour),
          status: "vacant",
        },
      ],
    });
  }

  animateAvailabilityBars(container.querySelector("#spot-availability-14d"), ctx.gsapCtx);
  fetchLiveQuote({ immediate: true });

  ctx.signal.addEventListener(
    "abort",
    () => {
      mounted = false;
      clearQuoteAsync();
    },
    { once: true }
  );
}
