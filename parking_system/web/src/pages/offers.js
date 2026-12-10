import { DISPLAY_TZ } from "../config.js";
import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { formatRs } from "../utils/money.js";
import { formatDistance, formatWalkApprox } from "../utils/location.js";
import { formatLocalDateTime, formatLocalTimeOnly, utcIsoToZonedInputs } from "../utils/time.js";
import { createBlobTracker, triggerBlobDownload } from "../utils/blobTracker.js";
import { createVisibilityPoller } from "../utils/poller.js";
import { getPublicConfig } from "../api/config.js";
import { fetchBookingQrBlob } from "../api/bookings.js";
import { searchListings } from "../api/listings.js";
import {
  actOnNegotiation,
  getNegotiationDetail,
  getNegotiationSummary,
  listNegotiations,
  markNegotiationSeen,
} from "../api/negotiations.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderAlertHead } from "../ui/alert.js";
import { renderEmptyState } from "../ui/emptyState.js";
import { renderSkeleton } from "../ui/skeleton.js";
import { renderTicketCard } from "../ui/ticketCard.js";
import { openModal } from "../ui/modal.js";
import { iconSvg } from "../ui/icons.js";
import {
  animateCountdownRing,
  animateFallbackCardsIn,
  animateOfferAcceptSequence,
  animateOfferRejectShake,
  animatePriceNumber,
  animateTimelineEventsIn,
} from "../animations/offers.js";

const THREAD_POLL_MS = 8000;

let pageMounted = false;
let pageAbortCtrl = null;
let routePoller = null;
let countdownTimerId = null;
let ticketHoloCleanup = null;
let summaryListener = null;
const qrBlobs = createBlobTracker();

function clearTimersAndListeners() {
  if (routePoller) {
    routePoller.stop();
    routePoller = null;
  }
  if (countdownTimerId !== null) {
    window.clearInterval(countdownTimerId);
    countdownTimerId = null;
  }
  if (ticketHoloCleanup) {
    try {
      ticketHoloCleanup();
    } catch {
      // ignore
    }
    ticketHoloCleanup = null;
  }
  if (summaryListener) {
    window.removeEventListener("sp:offers-summary", summaryListener);
    summaryListener = null;
  }
}

export function stopActivity() {
  clearTimersAndListeners();
  if (pageAbortCtrl) {
    pageAbortCtrl.abort();
    pageAbortCtrl = null;
  }
  qrBlobs.revokeAll();
}

export function unmount() {
  pageMounted = false;
  stopActivity();
}

function formatCountdownMmSs(expiresIso) {
  const diffMs = Date.parse(expiresIso) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) {
    return { text: "00:00", remainingMs: 0 };
  }
  const totalSec = Math.ceil(diffMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return {
    text: `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`,
    remainingMs: diffMs,
  };
}

function formatPriceDelta(pricePerHr, maxOffer) {
  const diff = Number(pricePerHr) - Number(maxOffer);
  if (!Number.isFinite(diff)) return "";
  if (diff === 0) return "Matches your offer";
  if (diff < 0) return `${formatRs(Math.abs(diff))}/h cheaper than offer`;
  return `+${formatRs(diff)}/h above offer`;
}

function eventTitle(ev) {
  const kind = String(ev?.kind || "SYSTEM").toUpperCase();
  const role = String(ev?.actor_role || "SYSTEM").toUpperCase();
  if (kind === "OFFER") return "Offer submitted";
  if (kind === "COUNTER") return role === "OWNER" ? "Owner counter-offer" : "Driver counter-offer";
  if (kind === "ACCEPT") return "Accepted";
  if (kind === "REJECT") return "Rejected";
  if (kind === "WITHDRAW") return "Withdrawn";
  return "System update";
}

function eventIcon(ev) {
  const kind = String(ev?.kind || "SYSTEM").toUpperCase();
  if (kind === "OFFER" || kind === "COUNTER") return "tag";
  if (kind === "ACCEPT") return "check";
  if (kind === "REJECT") return "x";
  if (kind === "WITHDRAW") return "undo";
  return "info";
}

function eventModifier(ev) {
  const kind = String(ev?.kind || "SYSTEM").toUpperCase();
  if (kind === "OFFER") return "offer";
  if (kind === "COUNTER") return "counter";
  if (kind === "ACCEPT") return "accept";
  if (kind === "REJECT") return "reject";
  if (kind === "WITHDRAW") return "withdraw";
  if (kind === "EXPIRE") return "expire";
  return "system";
}

function openQrModal(booking, qrUrl) {
  openModal({
    title: `Booking #${booking.id} QR Pass`,
    body: html`<div class="u-stack" style="align-items: center; text-align: center; gap: 12px;">
      <div class="sp-ticket__qr-stage sp-ticket__qr-stage--modal">
        <img class="sp-ticket__qr-img" src="${qrUrl}" alt="Booking #${booking.id} enlarged QR" />
      </div>
      <p class="u-muted" style="font-size: 0.85rem;">
        <strong class="u-mono">${booking.vehicle_number}</strong> &middot; Slot
        <strong class="u-mono">${booking.slot_label}</strong>
      </p>
    </div>`,
    confirmLabel: "Close",
    onConfirm: (m) => m.close(),
  });
}

export async function mount(container, ctx) {
  unmount();
  pageMounted = true;
  pageAbortCtrl = new AbortController();

  const authUser = ctx.store.getState().auth?.user;
  const isAdmin = authUser?.role === "ADMIN";
  const threadId = ctx.query?.id ? String(ctx.query.id).trim() : "";

  let publicCfg = ctx.store.getState().publicConfig;
  if (!publicCfg) {
    try {
      publicCfg = await getPublicConfig(pageAbortCtrl.signal);
      if (publicCfg) ctx.store.setPublicConfig(publicCfg);
    } catch {
      publicCfg = {
        demo_center: { lat: 12.9716, lng: 77.5946, city: "Bengaluru" },
        negotiation_turn_minutes: 30,
        negotiation_max_renter_offers: 3,
        negotiation_max_owner_counters: 3,
      };
    }
  }
  if (!pageMounted || pageAbortCtrl?.signal.aborted) return;

  const refreshGlobalBadge = async () => {
    try {
      const s = await getNegotiationSummary(pageAbortCtrl?.signal);
      if (!s || !pageMounted) return;
      ctx.store.setOffersBadge({
        unseenEvents: s.unseen_events,
        awaitingAction: s.awaiting_my_action,
      });
      window.dispatchEvent(
        new CustomEvent("sp:offers-seen-sync", { detail: { latestEventId: s.latest_event_id } })
      );
    } catch {
      // ignore transient error
    }
  };

  // =========================================================================
  // BRANCH A: INBOX VIEW (#/offers)
  // =========================================================================
  if (!threadId) {
    const initialRole =
      ctx.query?.role === "owner" || ctx.query?.role === "all" ? ctx.query.role : "renter";
    const filterListingId = ctx.query?.listing ? Number(ctx.query.listing) : null;

    const state = {
      activeTab: initialRole, // "renter" | "owner" | "all"
      loading: true,
      error: null,
      items: [],
      counts: { renter: 0, owner: 0, all: 0 },
    };

    setSafeHtml(
      container,
      html`<div class="u-stack sp-offers-shell" id="offers-inbox-root">
        ${renderPageHeader({
          title: "Offers & Negotiations",
          subtitle: "Review outgoing price offers as a driver or respond to incoming offers on your spots.",
          icon: "tag",
          actions: html`<button type="button" class="sp-btn" id="offers-refresh-btn">
              ${iconSvg("refresh", { size: 16 })}
              <span>Refresh</span>
            </button>
            <a href="#/find" class="sp-btn sp-btn--primary">Find Parking</a>`,
        })}

        <div class="sp-tabs__list" role="tablist" aria-label="Negotiation perspective" id="offers-tabs">
          <button
            type="button"
            role="tab"
            class="sp-tabs__tab ${state.activeTab === "renter" ? "sp-tabs__tab--active" : ""}"
            id="offers-tab-driver"
            data-offers-tab="renter"
            aria-selected="${state.activeTab === "renter" ? "true" : "false"}"
          >
            <span>As driver</span>
          </button>
          <button
            type="button"
            role="tab"
            class="sp-tabs__tab ${state.activeTab === "owner" ? "sp-tabs__tab--active" : ""}"
            id="offers-tab-owner"
            data-offers-tab="owner"
            aria-selected="${state.activeTab === "owner" ? "true" : "false"}"
          >
            <span>As owner</span>
          </button>
          ${isAdmin
            ? html`<button
                type="button"
                role="tab"
                class="sp-tabs__tab ${state.activeTab === "all" ? "sp-tabs__tab--active" : ""}"
                id="offers-tab-admin"
                data-offers-tab="all"
                aria-selected="${state.activeTab === "all" ? "true" : "false"}"
              >
                <span>All (Read-only)</span>
              </button>`
            : ""}
        </div>

        <div id="offers-inbox-body">
          ${renderSkeleton({ variant: "card", height: 150, label: "Loading negotiations" })}
        </div>
      </div>`
    );

    const bodyEl = container.querySelector("#offers-inbox-body");

    const updateInboxCountdowns = () => {
      if (!pageMounted) return;
      container.querySelectorAll("[data-neg-expires]").forEach((el) => {
        const exp = el.getAttribute("data-neg-expires");
        if (!exp) return;
        const { text } = formatCountdownMmSs(exp);
        el.textContent = text;
      });
    };

    const renderInboxBody = () => {
      if (!pageMounted || !bodyEl) return;
      container.querySelectorAll("[data-offers-tab]").forEach((btn) => {
        const t = btn.getAttribute("data-offers-tab");
        const active = t === state.activeTab;
        btn.classList.toggle("sp-tabs__tab--active", active);
        btn.setAttribute("aria-selected", active ? "true" : "false");
        const baseLabel = t === "owner" ? "As owner" : t === "all" ? "All (Read-only)" : "As driver";
        const cnt = state.counts[t] || 0;
        btn.textContent = cnt > 0 ? `${baseLabel} (${cnt})` : baseLabel;
      });

      if (state.loading) {
        setSafeHtml(bodyEl, renderSkeleton({ variant: "card", height: 150, label: "Loading negotiations" }));
        return;
      }

      if (state.error) {
        setSafeHtml(
          bodyEl,
          html`<div class="sp-alert sp-alert--error" role="alert">
            ${renderAlertHead("error", "Could not load offers")}
            <div class="sp-alert__detail">${state.error}</div>
          </div>`
        );
        return;
      }

      const visible = Number.isFinite(filterListingId) && filterListingId > 0
        ? state.items.filter((it) => Number(it.listing_id) === filterListingId)
        : state.items;

      if (!visible.length) {
        setSafeHtml(
          bodyEl,
          html`<section class="sp-card">
            <div class="sp-card__body">
              ${renderEmptyState({
                icon: "tag",
                title:
                  state.activeTab === "owner"
                    ? "No incoming owner offers yet"
                    : "No offer threads yet",
                message:
                  state.activeTab === "owner"
                    ? "Enable negotiation on a listing in Host Dashboard so drivers can send hourly price offers."
                    : "Find a negotiable private parking bay and click Make an offer on its Spot page.",
                actionHtml:
                  state.activeTab === "owner"
                    ? html`<a href="#/host" class="sp-btn sp-btn--primary">Open Host Dashboard</a>`
                    : html`<a href="#/find" class="sp-btn sp-btn--primary">Find Parking</a>`,
              })}
            </div>
          </section>`
        );
        return;
      }

      setSafeHtml(
        bodyEl,
        html`<div class="sp-offer-list" id="offers-inbox-list">
          ${visible.map((n) => {
            const winLabel = `${formatLocalDateTime(n.start_utc, DISPLAY_TZ)} – ${formatLocalTimeOnly(n.end_utc, DISPLAY_TZ)}`;
            const isOpen = n.status === "OPEN";
            const { text: cdText } = formatCountdownMmSs(n.expires_at);
            return html`<a
              href="#/offers?id=${n.id}"
              class="sp-offer-card ${n.is_unread ? "sp-offer-card--unread" : ""}"
              data-offer-card-id="${n.id}"
              data-offer-status="${n.status}"
            >
              <div class="sp-offer-card__head">
                <h2 class="sp-offer-card__title">
                  ${n.is_unread ? html`<span class="sp-offer-card__unread-dot" data-offer-unread="${n.id}" title="Unread update"></span>` : ""}
                  <span>${n.listing_title}</span>
                </h2>
                ${renderStatusChip(n.status)}
              </div>

              <div class="sp-offer-card__meta">
                <span>${n.listing_locality}, ${n.listing_city}</span>
                <span>&middot;</span>
                <span>${n.viewer_role === "OWNER" ? "Driver" : "Host"}: <strong>${n.counterparty_display}</strong></span>
                <span>&middot;</span>
                <span class="u-mono">${n.vehicle_type} ${n.vehicle_number}</span>
              </div>

              <div class="sp-offer-card__price-row">
                <div>
                  <div class="u-muted" style="font-size: 0.78rem;">Current Price</div>
                  <div class="sp-offer-card__price-main">${formatRs(n.current_price)}/h</div>
                </div>
                <div style="text-align: right;">
                  <div class="u-muted" style="font-size: 0.78rem;">List Rate</div>
                  <div class="u-mono" style="font-weight: 600;">${formatRs(n.list_price_snapshot)}/h</div>
                </div>
              </div>

              <div class="sp-offer-card__foot">
                <span>${winLabel}</span>
                ${isOpen
                  ? html`<span class="sp-chip ${n.awaiting_my_action ? "sp-chip--open" : "sp-chip--info"} u-mono">
                      ${n.awaiting_my_action ? "Your turn" : "Waiting"} &middot;
                      <span data-neg-expires="${n.expires_at}">${cdText}</span>
                    </span>`
                  : html`<span class="u-muted">${n.booking_id ? `Booking #${n.booking_id}` : "Closed"}</span>`}
              </div>
            </a>`;
          })}
        </div>`
      );
      updateInboxCountdowns();
    };

    const loadInbox = async ({ showSkeleton = false } = {}) => {
      if (!pageMounted) return;
      if (showSkeleton) {
        state.loading = true;
        renderInboxBody();
      }
      try {
        const [activeItems, renterAll, ownerAll] = await Promise.all([
          listNegotiations({ role: state.activeTab }, pageAbortCtrl.signal),
          listNegotiations({ role: "renter" }, pageAbortCtrl.signal),
          listNegotiations({ role: "owner" }, pageAbortCtrl.signal),
        ]);
        if (!pageMounted) return;
        state.items = Array.isArray(activeItems) ? activeItems : [];
        state.counts.renter = Array.isArray(renterAll) ? renterAll.length : 0;
        state.counts.owner = Array.isArray(ownerAll) ? ownerAll.length : 0;
        if (isAdmin && state.activeTab === "all") {
          state.counts.all = state.items.length;
        }
        state.error = null;
      } catch (err) {
        if (!pageMounted || err?.name === "AbortError") return;
        state.error = err?.detail || err?.message || "Failed to fetch offer threads.";
      } finally {
        if (pageMounted) {
          state.loading = false;
          renderInboxBody();
        }
      }
    };

    container.querySelector("#offers-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-offers-tab]");
      if (!btn) return;
      const next = btn.getAttribute("data-offers-tab");
      if (!next || next === state.activeTab) return;
      state.activeTab = next;
      loadInbox({ showSkeleton: true });
    });

    container.querySelector("#offers-refresh-btn")?.addEventListener("click", () => {
      loadInbox({ showSkeleton: false });
      refreshGlobalBadge();
    });

    countdownTimerId = window.setInterval(updateInboxCountdowns, 1000);
    summaryListener = () => {
      if (pageMounted) loadInbox({ showSkeleton: false });
    };
    window.addEventListener("sp:offers-summary", summaryListener);

    routePoller = createVisibilityPoller(
      async (signal) => {
        if (!pageMounted || !ctx.store.getState().auth?.token) return;
        const rows = await listNegotiations({ role: state.activeTab }, signal);
        if (!pageMounted || !Array.isArray(rows)) return;
        state.items = rows;
        state.counts[state.activeTab] = rows.length;
        state.loading = false;
        state.error = null;
        renderInboxBody();
      },
      THREAD_POLL_MS,
      pageAbortCtrl.signal,
      { name: "offersInboxPoller", routeScoped: true }
    );
    routePoller.start();

    await loadInbox({ showSkeleton: true });
    await refreshGlobalBadge();
    return;
  }

  // =========================================================================
  // BRANCH B: THREAD DETAIL VIEW (#/offers?id=<id>)
  // =========================================================================
  const state = {
    loading: true,
    notFound: false,
    error: null,
    actionError: null,
    submitting: false,
    neg: null,
    counterPrice: "",
    noteText: "",
    qrBlobUrl: "",
    qrBlob: null,
    withinBudget: true,
    includeAllPrices: false,
    fallbackLoading: false,
    fallbackError: null,
    fallbackResults: null,
    lastAnimatedEventCount: 0,
    lastAnimatedAcceptId: null,
    expiryRefreshPending: false,
  };

  setSafeHtml(
    container,
    html`<div class="u-stack sp-offers-shell" id="offer-thread-root" data-offer-id="${threadId}">
      ${renderPageHeader({
        title: `Offer #${threadId}`,
        subtitle: "Price negotiation timeline, live turn timer, and binding confirmation.",
        icon: "tag",
        actions: html`<a href="#/offers" class="sp-btn" id="offer-back-btn">
          ${iconSvg("arrowLeft", { size: 16 })}
          <span>All Offers</span>
        </a>`,
      })}

      <div id="offer-thread-content">
        ${renderSkeleton({ variant: "card", height: 220, label: "Loading negotiation thread" })}
      </div>
    </div>`
  );

  const contentEl = container.querySelector("#offer-thread-content");

  const runFallbackSearch = async () => {
    const fd = state.neg?.fallback_defaults;
    if (!pageMounted || !fd) return;
    state.fallbackLoading = true;
    state.fallbackError = null;
    renderFallbackSection();

    const savedLoc = ctx.store.getState().location;
    const demo = publicCfg?.demo_center || { lat: 12.9716, lng: 77.5946 };
    const lat = Number.isFinite(Number(savedLoc?.lat)) ? Number(savedLoc.lat) : Number(demo.lat);
    const lng = Number.isFinite(Number(savedLoc?.lng)) ? Number(savedLoc.lng) : Number(demo.lng);

    const payload = {
      lat,
      lng,
      radius_km: 10,
      mode: "window",
      start: fd.start,
      end: fd.end,
      vehicle_type: fd.vehicle_type,
      sort: "distance",
      limit: 20,
      exclude_listing_ids: fd.exclude_listing_ids || [state.neg.listing_id],
    };
    if (state.withinBudget && !state.includeAllPrices) {
      payload.max_price_per_hour = Number(fd.max_price_per_hour);
    }

    try {
      const res = await searchListings(payload, pageAbortCtrl.signal);
      if (!pageMounted) return;
      state.fallbackResults = res;
      state.fallbackError = null;
    } catch (err) {
      if (!pageMounted || err?.name === "AbortError") return;
      state.fallbackError = err?.detail || err?.message || "Fallback search failed.";
    } finally {
      if (pageMounted) {
        state.fallbackLoading = false;
        renderFallbackSection();
        const fbWrap = container.querySelector("#offer-fallback-results");
        if (fbWrap) animateFallbackCardsIn(fbWrap, ctx.gsapCtx);
      }
    }
  };

  const renderFallbackSection = () => {
    const host = container.querySelector("#offer-fallback-results");
    if (!host || !state.neg?.fallback_defaults) return;
    const fd = state.neg.fallback_defaults;
    const maxOffer = Number(fd.max_price_per_hour);

    if (state.fallbackLoading) {
      setSafeHtml(host, renderSkeleton({ variant: "card", height: 130, label: "Finding nearby alternatives" }));
      return;
    }
    if (state.fallbackError) {
      setSafeHtml(
        host,
        html`<div class="sp-alert sp-alert--error" role="alert">
          ${renderAlertHead("error", "Nearby search unavailable")}
          <div class="sp-alert__detail">${state.fallbackError}</div>
        </div>`
      );
      return;
    }
    const items = state.fallbackResults?.results || [];
    if (!items.length) {
      setSafeHtml(
        host,
        renderEmptyState({
          icon: "mapPin",
          title: state.withinBudget && !state.includeAllPrices
            ? `No open spots found within Rs ${maxOffer}/h`
            : "No nearby spots available for that exact window",
          message: state.withinBudget && !state.includeAllPrices
            ? "Enable 'Include all prices' above to inspect higher-rate bays nearby."
            : "Try adjusting your parking window or radius on the Find Parking map.",
          actionHtml: html`<a href="#/find" class="sp-btn sp-btn--primary">Open Find Parking</a>`,
        })
      );
      return;
    }

    setSafeHtml(
      host,
      html`<div class="sp-offer-fallback__grid">
        ${items.map((item) => {
          const cmp = formatPriceDelta(item.price_per_hour, maxOffer);
          const within = Number(item.price_per_hour) <= maxOffer;
          return html`<article class="sp-offer-fallback__card" data-fallback-card data-fallback-listing-id="${item.id}">
            <div class="u-cluster" style="justify-content: space-between; align-items: flex-start;">
              <strong style="font-size: 0.98rem;">${item.title}</strong>
              ${item.negotiable ? renderStatusChip("NEGOTIABLE") : ""}
            </div>
            <div class="u-muted" style="font-size: 0.84rem;">
              ${item.locality}, ${item.city} &middot; ${formatDistance(item.distance_m)} (${formatWalkApprox(item.walk_minutes_approx)})
            </div>
            <div class="u-cluster" style="justify-content: space-between;">
              <span class="u-mono" style="font-weight: 800; font-size: 1rem;">${formatRs(item.price_per_hour)}/h</span>
              <span class="sp-chip ${within ? "sp-chip--vacant" : "sp-chip--reserved"}">${cmp}</span>
            </div>
            <div class="u-cluster" style="justify-content: space-between;">
              <span class="u-muted" style="font-size: 0.82rem;">${item.free_slots_in_window} free bay(s)</span>
              <button
                type="button"
                class="sp-btn sp-btn--primary sp-btn--sm"
                data-fallback-go="${item.id}"
              >
                <span>View &amp; Book</span>
              </button>
            </div>
          </article>`;
        })}
      </div>`
    );

    host.querySelectorAll("[data-fallback-go]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const spotId = btn.getAttribute("data-fallback-go");
        if (!spotId) return;
        const zoned = utcIsoToZonedInputs(fd.start, DISPLAY_TZ);
        const durMin = Math.max(30, Math.round((Date.parse(fd.end) - Date.parse(fd.start)) / 60000));
        ctx.store.setSearchWindow({
          mode: "window",
          date: zoned.date,
          time: zoned.time,
          durationMin: durMin,
          startIso: fd.start,
          endIso: fd.end,
          vehicleType: fd.vehicle_type,
        });
        ctx.router.navigate("/spot", { id: spotId });
      });
    });
  };

  const syncCountdownVisuals = () => {
    const neg = state.neg;
    if (!pageMounted || !neg || neg.status !== "OPEN") return;
    const { text, remainingMs } = formatCountdownMmSs(neg.expires_at);
    const labelEl = container.querySelector("#offer-wait-countdown-label");
    const ringTextEl = container.querySelector("#offer-countdown-ring-text");
    const ringBarEl = container.querySelector("#offer-countdown-ring-bar");
    const ringWrapEl = container.querySelector("#offer-countdown-ring");
    if (labelEl) labelEl.textContent = text;
    if (ringTextEl) ringTextEl.textContent = text;

    const totalTurnMs = Math.max(1000, Number(publicCfg?.negotiation_turn_minutes || 30) * 60000);
    const ratio = Math.max(0, Math.min(1, remainingMs / totalTurnMs));
    if (ringBarEl) animateCountdownRing(ringBarEl, ratio, ctx.gsapCtx);
    if (ringWrapEl) ringWrapEl.classList.toggle("sp-countdown-ring--urgent", remainingMs > 0 && remainingMs < 120000);

    if (remainingMs <= 0 && !state.expiryRefreshPending) {
      state.expiryRefreshPending = true;
      loadDetail({ quiet: true });
    }
  };

  const getCounterBounds = (neg) => {
    if (neg.viewer_role === "OWNER") {
      const upper = neg.owner_last_counter != null
        ? Math.max(neg.renter_last_offer, Number(neg.owner_last_counter) - 1)
        : Number(neg.max_offer_price);
      return {
        min: Number(neg.renter_last_offer),
        max: upper,
        stepDefault: Math.min(upper, Math.max(Number(neg.renter_last_offer), Math.round((Number(neg.renter_last_offer) + upper) / 2))),
      };
    }
    const lower = Math.min(Number(neg.max_offer_price), Number(neg.renter_last_offer) + 1);
    const upper = Number(neg.max_offer_price);
    const suggestedCap = neg.owner_last_counter != null ? Number(neg.owner_last_counter) : upper;
    return {
      min: lower,
      max: upper,
      stepDefault: Math.max(lower, Math.min(upper, Math.round((lower + suggestedCap) / 2))),
    };
  };

  const renderThread = () => {
    if (!pageMounted || !contentEl) return;

    if (state.loading) {
      setSafeHtml(contentEl, renderSkeleton({ variant: "card", height: 220, label: "Loading negotiation thread" }));
      return;
    }

    if (state.notFound || state.error) {
      setSafeHtml(
        contentEl,
        html`<section class="sp-card" id="offer-not-found">
          <div class="sp-card__body">
            ${renderEmptyState({
              icon: "alert",
              title: state.notFound ? "Offer Thread Not Found" : "Could Not Load Thread",
              message: state.error || "This negotiation does not exist or belongs to another account.",
              actionHtml: html`<a href="#/offers" class="sp-btn sp-btn--primary">Back to Offers</a>`,
            })}
          </div>
        </section>`
      );
      return;
    }

    const neg = state.neg;
    const isOpen = neg.status === "OPEN";
    const isSimple = Number(neg.max_owner_counters) === 0;
    const bounds = getCounterBounds(neg);
    if (state.counterPrice === "" && bounds) {
      state.counterPrice = String(bounds.stepDefault);
    }

    const isParticipant = neg.viewer_role === "RENTER" || neg.viewer_role === "OWNER";
    const isRenter = neg.viewer_role === "RENTER";
    const isOwner = neg.viewer_role === "OWNER";
    const myTurn = isOpen && neg.awaiting_my_action;
    const roundExhausted = isOwner
      ? neg.owner_counters_used >= neg.max_owner_counters
      : neg.renter_offers_used >= neg.max_renter_offers;

    const { text: initCd } = formatCountdownMmSs(neg.expires_at);
    const winLabel = `${formatLocalDateTime(neg.start_utc, DISPLAY_TZ)} -> ${formatLocalTimeOnly(neg.end_utc, DISPLAY_TZ)}`;

    const waitingCopy = myTurn
      ? `Your turn — respond in `
      : `Waiting for ${neg.counterparty_display}, expires in `;

    const lastSystemNote = [...(neg.events || [])]
      .reverse()
      .find((ev) => ev.actor_role === "SYSTEM" && ev.note)?.note || "";

    const actionDisabled = !myTurn || state.submitting;
    const counterDisabled = !myTurn || roundExhausted || state.submitting;

    const renderActionPanel = () => {
      if (!isOpen) return "";
      if (!isParticipant) {
        return html`<section class="sp-card" id="offer-admin-readonly">
          <div class="sp-card__body">
            <div class="sp-alert sp-alert--info" role="status">
              ${renderAlertHead("info", "Administrator Read-Only View")}
              <div class="sp-alert__detail">Admins may inspect threads for moderation but cannot counter, accept, or reject on behalf of drivers or hosts.</div>
            </div>
          </div>
        </section>`;
      }

      return html`<section class="sp-card" id="offer-action-panel">
        <div class="sp-card__header">
          <div>
            <h2 class="sp-card__title">${iconSvg("tag", { size: 17 })} Actions</h2>
            <p class="sp-card__subtitle">
              ${myTurn
                ? "Agree on a price or send a counter within round bounds."
                : `Waiting for ${neg.counterparty_display} before your reply buttons unlock.`}
            </p>
          </div>
        </div>
        <div class="sp-card__body u-stack" style="gap: 14px;">
          ${state.actionError
            ? html`<div class="sp-alert sp-alert--error" id="offer-action-alert" role="alert" tabindex="-1">
                ${renderAlertHead("error", "Action Not Allowed")}
                <div class="sp-alert__detail">${state.actionError}</div>
              </div>`
            : ""}

          ${!myTurn
            ? html`<div class="sp-alert sp-alert--info" id="offer-turn-explanation" role="status">
                ${renderAlertHead("info", `Waiting for ${neg.counterparty_display}`)}
                <div class="sp-alert__detail">
                  Accept, Reject, and Counter controls are disabled while it is ${neg.counterparty_display}'s turn.
                  ${isRenter ? " You can still withdraw your offer below if your plans changed." : ""}
                </div>
              </div>`
            : ""}

          <div class="u-cluster">
            <button
              type="button"
              class="sp-btn sp-btn--primary"
              id="offer-accept-btn"
              aria-disabled="${actionDisabled ? "true" : "false"}"
              ${actionDisabled ? "disabled" : ""}
            >
              ${iconSvg("check", { size: 16 })}
              <span>Accept at ${formatRs(neg.current_price)}/h</span>
            </button>
            <button
              type="button"
              class="sp-btn sp-btn--danger"
              id="offer-reject-btn"
              aria-disabled="${actionDisabled ? "true" : "false"}"
              ${actionDisabled ? "disabled" : ""}
            >
              ${iconSvg("x", { size: 16 })}
              <span>Reject</span>
            </button>
            ${isRenter
              ? html`<button
                  type="button"
                  class="sp-btn"
                  id="offer-withdraw-btn"
                  ${state.submitting ? "disabled" : ""}
                >
                  ${iconSvg("undo", { size: 16 })}
                  <span>Withdraw</span>
                </button>`
              : ""}
          </div>

          ${!isSimple
            ? html`<div class="sp-price-stepper" id="offer-counter-section">
                <div class="u-cluster" style="justify-content: space-between;">
                  <strong>${isOwner ? "Send Counter-Offer" : "Send Higher Offer"}</strong>
                  <span class="sp-price-stepper__readout" id="offer-counter-readout">${formatRs(Number(state.counterPrice) || bounds.stepDefault)}/h</span>
                </div>

                ${roundExhausted
                  ? html`<p class="sp-price-stepper__hint" id="offer-round-limit-note">
                      Round limit reached; only Accept${isRenter ? ", Reject, or Withdraw" : " or Reject"} remain.
                    </p>`
                  : html`<p class="sp-price-stepper__hint" id="offer-counter-hint">
                      Allowed whole-rupee range: ${formatRs(bounds.min)}/h &ndash; ${formatRs(bounds.max)}/h
                    </p>`}

                <div class="sp-price-stepper__row">
                  <button type="button" class="sp-price-stepper__btn" data-step-delta="-5" aria-label="Decrease by Rs 5" aria-disabled="${counterDisabled ? "true" : "false"}" ${counterDisabled ? "disabled" : ""}>-5</button>
                  <button type="button" class="sp-price-stepper__btn" data-step-delta="-1" aria-label="Decrease by Rs 1" aria-disabled="${counterDisabled ? "true" : "false"}" ${counterDisabled ? "disabled" : ""}>-1</button>
                  <label class="u-sr-only" for="offer-counter-price">Counter hourly price in rupees</label>
                  <input
                    id="offer-counter-price"
                    type="number"
                    step="1"
                    min="${bounds.min}"
                    max="${bounds.max}"
                    class="sp-input sp-price-stepper__input"
                    value="${state.counterPrice}"
                    aria-disabled="${counterDisabled ? "true" : "false"}"
                    ${counterDisabled ? "disabled" : ""}
                  />
                  <button type="button" class="sp-price-stepper__btn" data-step-delta="1" aria-label="Increase by Rs 1" aria-disabled="${counterDisabled ? "true" : "false"}" ${counterDisabled ? "disabled" : ""}>+1</button>
                  <button type="button" class="sp-price-stepper__btn" data-step-delta="5" aria-label="Increase by Rs 5" aria-disabled="${counterDisabled ? "true" : "false"}" ${counterDisabled ? "disabled" : ""}>+5</button>
                </div>

                <div class="sp-field">
                  <label class="sp-field__label" for="offer-counter-note">Optional Note</label>
                  <textarea
                    id="offer-counter-note"
                    class="sp-input"
                    rows="2"
                    maxlength="200"
                    placeholder="Add context (e.g. arriving on time, EV charger not needed)"
                    aria-disabled="${counterDisabled ? "true" : "false"}"
                    ${counterDisabled ? "disabled" : ""}
                  >${state.noteText}</textarea>
                  <div class="sp-note-counter">
                    <span>Notes render strictly as plain text.</span>
                    <span class="u-mono" id="offer-counter-note-count">${state.noteText.length} / 200</span>
                  </div>
                </div>

                <div>
                  <button
                    type="button"
                    class="sp-btn"
                    id="offer-counter-btn"
                    aria-disabled="${counterDisabled ? "true" : "false"}"
                    ${counterDisabled ? "disabled" : ""}
                  >
                    ${iconSvg("tag", { size: 16 })}
                    <span>${isOwner ? "Send Counter" : "Send New Offer"}</span>
                  </button>
                </div>
              </div>`
            : html`<p class="u-muted" style="font-size: 0.84rem;" id="offer-simple-mode-note">
                Simple offer mode is active: counter-offers are disabled; the host can only accept or reject your offer.
              </p>`}
        </div>
      </section>`;
    };

    const renderAcceptedCard = () => {
      if (neg.status !== "ACCEPTED" || !neg.booking) return "";
      const bk = neg.booking;
      const addr = neg.listing_address_private || bk.address_private || "";
      const bkWin = `${formatLocalDateTime(bk.start_time, DISPLAY_TZ)} -> ${formatLocalTimeOnly(bk.end_time, DISPLAY_TZ)}`;
      return html`<section class="sp-card" id="offer-accepted-panel">
        <div class="sp-card__body u-stack" style="gap: 14px;">
          <div class="sp-success-banner" role="status">
            <svg class="sp-success-banner__check" id="offer-accept-check" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle data-check-stroke cx="12" cy="12" r="10" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
              <path data-check-stroke d="m9 12 2 2 4-4" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            <div>
              <div class="sp-success-banner__title">Agreed Rate Confirmed &mdash; ${formatRs(bk.rate_snapshot)}/h</div>
              <div class="sp-success-banner__sub">
                Reservation #${bk.id} locked on bay <strong class="u-mono">${bk.slot_label}</strong>.
              </div>
            </div>
          </div>

          ${addr
            ? html`<div class="sp-spot-address-box" id="offer-revealed-address" role="status">
                <span class="sp-spot-address-box__label">Exact Private Address</span>
                <span class="sp-spot-address-box__value">${addr}</span>
              </div>`
            : ""}

          <div id="offer-accepted-ticket-wrap">
            ${renderTicketCard({
              bookingId: bk.id,
              listingTitle: neg.listing_title,
              listingType: "PRIVATE",
              rateText: `${formatRs(bk.rate_snapshot)}/h`,
              addressPrivate: addr,
              slotLabel: bk.slot_label,
              zone: bk.zone,
              vehicleNumber: bk.vehicle_number,
              vehicleType: bk.vehicle_type,
              windowText: bkWin,
              status: bk.status,
              qrImgUrl: isRenter || isAdmin ? state.qrBlobUrl : "",
              qrSize: 220,
              qrZoomable: Boolean((isRenter || isAdmin) && state.qrBlobUrl),
              holo: true,
              actions: html`${(isRenter || isAdmin) && state.qrBlobUrl
                  ? html`<button type="button" class="sp-btn sp-btn--primary sp-btn--sm" id="offer-download-qr-btn">
                      ${iconSvg("download", { size: 15 })}
                      <span>Download QR</span>
                    </button>`
                  : ""}
                <a href="#/book" class="sp-btn sp-btn--sm">My Bookings</a>`,
            })}
          </div>
        </div>
      </section>`;
    };

    const renderFallbackPanel = () => {
      if (!neg.fallback_defaults) return "";
      const maxBudget = Number(neg.fallback_defaults.max_price_per_hour);
      const savedLoc = ctx.store.getState().location;
      const originLabel = savedLoc?.label || `${publicCfg?.demo_center?.city || "Bengaluru"} center`;

      return html`<section class="sp-card" id="offer-fallback-panel">
        <div class="sp-card__header">
          <div>
            <h2 class="sp-card__title">${iconSvg("mapPin", { size: 17 })} Find another nearby spot</h2>
            <p class="sp-card__subtitle">
              Prefilled for ${winLabel} (${neg.vehicle_type}) near ${originLabel}, excluding this spot.
            </p>
          </div>
        </div>
        <div class="sp-card__body u-stack" style="gap: 12px;">
          ${lastSystemNote
            ? html`<div class="sp-alert sp-alert--warning" id="offer-failed-reason" role="status">
                ${renderAlertHead("warning", `Thread ${neg.status.toLowerCase()}`)}
                <div class="sp-alert__detail">${lastSystemNote}</div>
              </div>`
            : ""}

          <div class="sp-offer-fallback__controls">
            <label class="sp-offer-fallback__switch" for="offer-fallback-within-budget">
              <input
                type="checkbox"
                id="offer-fallback-within-budget"
                ${state.withinBudget && !state.includeAllPrices ? "checked" : ""}
              />
              <span>Within my budget (Rs ${maxBudget}/h)</span>
            </label>

            <label class="sp-offer-fallback__switch" for="offer-fallback-all-prices">
              <input
                type="checkbox"
                id="offer-fallback-all-prices"
                ${state.includeAllPrices ? "checked" : ""}
              />
              <span>Include all prices</span>
            </label>
          </div>

          <div id="offer-fallback-results" aria-live="polite"></div>
        </div>
      </section>`;
    };

    setSafeHtml(
      contentEl,
      html`<div class="u-stack" style="gap: 16px;">
        <section class="sp-card">
          <div class="sp-card__header">
            <div>
              <h2 class="sp-card__title">${iconSvg("building", { size: 17 })} ${neg.listing_title}</h2>
              <p class="sp-card__subtitle">
                ${neg.listing_locality}, ${neg.listing_city} &middot; Counterparty:
                <strong id="offer-counterparty-name">${neg.counterparty_display}</strong> &middot;
                <span class="u-mono">${neg.vehicle_type} ${neg.vehicle_number}</span>
              </p>
            </div>
            ${renderStatusChip(neg.status)}
          </div>
          <div class="sp-card__body u-stack" style="gap: 12px;">
            <div class="sp-summary-list">
              <div class="sp-summary-item">
                <span class="sp-summary-item__label">Window</span>
                <span class="sp-summary-item__value">${winLabel}</span>
              </div>
              <div class="sp-summary-item">
                <span class="sp-summary-item__label">Current Offer Price</span>
                <span class="sp-summary-item__value u-mono">${formatRs(neg.current_price)}/h (List: ${formatRs(neg.list_price_snapshot)}/h)</span>
              </div>
              <div class="sp-summary-item">
                <span class="sp-summary-item__label">Rounds Used</span>
                <span class="sp-summary-item__value u-mono">
                  Driver ${neg.renter_offers_used}/${neg.max_renter_offers} &middot;
                  ${isSimple ? "Counters disabled (SIMPLE)" : `Owner ${neg.owner_counters_used}/${neg.max_owner_counters}`}
                </span>
              </div>
            </div>

            ${isOpen
              ? html`<div class="sp-offer-wait-banner ${myTurn ? "sp-offer-wait-banner--my-turn" : ""}" id="offer-wait-banner" role="status">
                  <div class="sp-countdown-ring" id="offer-countdown-ring">
                    <svg class="sp-countdown-ring__svg" viewBox="0 0 44 44" fill="none" aria-hidden="true">
                      <circle class="sp-countdown-ring__track" cx="22" cy="22" r="18"></circle>
                      <circle class="sp-countdown-ring__bar" id="offer-countdown-ring-bar" cx="22" cy="22" r="18"></circle>
                    </svg>
                    <span class="sp-countdown-ring__text" id="offer-countdown-ring-text">${initCd}</span>
                  </div>
                  <div class="sp-offer-wait-banner__copy">
                    <div class="sp-offer-wait-banner__title">
                      <span>${waitingCopy}</span><span class="u-mono" id="offer-wait-countdown-label">${initCd}</span>
                    </div>
                    <div class="sp-offer-wait-banner__sub">
                      ${myTurn ? "Act before the turn timer expires." : `Waiting for ${neg.counterparty_display} to accept, reject${isSimple ? "" : ", or counter"}.`}
                    </div>
                  </div>
                </div>`
              : ""}
          </div>
        </section>

        ${renderAcceptedCard()}
        ${renderFallbackPanel()}

        <div class="sp-offer-thread">
          <section class="sp-card">
            <div class="sp-card__header">
              <div>
                <h2 class="sp-card__title">${iconSvg("clock", { size: 17 })} Negotiation Timeline</h2>
                <p class="sp-card__subtitle">Every offer, counter, and system event in chronological order.</p>
              </div>
            </div>
            <div class="sp-card__body">
              <div class="sp-neg-timeline" id="offer-timeline-list">
                ${(neg.events || []).map((ev) => html`<article
                  class="sp-neg-timeline__item sp-neg-timeline__item--${eventModifier(ev)}"
                  data-timeline-item
                  data-event-id="${ev.id}"
                >
                  <div class="sp-neg-timeline__icon" aria-hidden="true">
                    ${iconSvg(eventIcon(ev), { size: 17 })}
                  </div>
                  <div class="sp-neg-timeline__body">
                    <div class="sp-neg-timeline__top">
                      <span class="sp-neg-timeline__who">${eventTitle(ev)} &middot; ${ev.actor_display}</span>
                      ${ev.price_per_hour != null
                        ? html`<span class="sp-neg-timeline__price">${formatRs(ev.price_per_hour)}/h</span>`
                        : ""}
                    </div>
                    ${ev.note
                      ? html`<div class="sp-neg-timeline__note" data-event-note>${ev.note}</div>`
                      : ""}
                    <div class="sp-neg-timeline__time">${formatLocalDateTime(ev.created_at, DISPLAY_TZ)}</div>
                  </div>
                </article>`)}
              </div>
            </div>
          </section>

          <div class="u-stack" style="gap: 16px;">
            ${renderActionPanel()}
          </div>
        </div>
      </div>`
    );

    syncCountdownVisuals();

    const tlEl = contentEl.querySelector("#offer-timeline-list");
    const evCount = Array.isArray(neg.events) ? neg.events.length : 0;
    if (tlEl && evCount > state.lastAnimatedEventCount) {
      state.lastAnimatedEventCount = evCount;
      animateTimelineEventsIn(tlEl, ctx.gsapCtx);
    }

    if (neg.status === "ACCEPTED" && state.lastAnimatedAcceptId !== neg.id) {
      state.lastAnimatedAcceptId = neg.id;
      const checkSvg = contentEl.querySelector("#offer-accept-check");
      const ticketWrap = contentEl.querySelector("#offer-accepted-ticket-wrap");
      ticketHoloCleanup = animateOfferAcceptSequence(checkSvg, ticketWrap, ctx.gsapCtx);
    }

    contentEl.querySelector("[data-ticket-qr-zoom]")?.addEventListener("click", () => {
      if (neg.booking && state.qrBlobUrl) openQrModal(neg.booking, state.qrBlobUrl);
    });
    contentEl.querySelector("#offer-download-qr-btn")?.addEventListener("click", async () => {
      try {
        const blob = state.qrBlob || (await fetchBookingQrBlob(neg.booking.id, pageAbortCtrl.signal)).blob;
        triggerBlobDownload(blob, `booking-${neg.booking.id}-qr.png`);
      } catch (err) {
        if (err?.name === "AbortError") return;
        ctx.store.pushToast({ title: "QR download failed", message: err?.detail || "Error", tone: "error" });
      }
    });

    const budgetEl = contentEl.querySelector("#offer-fallback-within-budget");
    const allPricesEl = contentEl.querySelector("#offer-fallback-all-prices");
    budgetEl?.addEventListener("change", () => {
      state.withinBudget = Boolean(budgetEl.checked);
      state.includeAllPrices = !state.withinBudget;
      if (allPricesEl) allPricesEl.checked = state.includeAllPrices;
      runFallbackSearch();
    });
    allPricesEl?.addEventListener("change", () => {
      state.includeAllPrices = Boolean(allPricesEl.checked);
      state.withinBudget = !state.includeAllPrices;
      if (budgetEl) budgetEl.checked = state.withinBudget;
      runFallbackSearch();
    });
    if (neg.fallback_defaults) {
      if (state.fallbackResults === null && !state.fallbackLoading) {
        runFallbackSearch();
      } else {
        renderFallbackSection();
      }
    }

    const counterInput = contentEl.querySelector("#offer-counter-price");
    const readoutEl = contentEl.querySelector("#offer-counter-readout");
    const noteInput = contentEl.querySelector("#offer-counter-note");
    const noteCountEl = contentEl.querySelector("#offer-counter-note-count");

    const updateStepperPrice = (nextVal) => {
      if (!counterInput) return;
      const oldVal = Number(state.counterPrice || bounds.stepDefault);
      const clamped = Math.max(bounds.min, Math.min(bounds.max, Math.round(Number(nextVal) || bounds.stepDefault)));
      state.counterPrice = String(clamped);
      counterInput.value = state.counterPrice;
      if (readoutEl) animatePriceNumber(readoutEl, oldVal, clamped, ctx.gsapCtx);
    };

    contentEl.querySelectorAll("[data-step-delta]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const delta = Number(btn.getAttribute("data-step-delta") || 0);
        const cur = Number(counterInput?.value || state.counterPrice || bounds.stepDefault);
        updateStepperPrice(cur + delta);
      });
    });

    counterInput?.addEventListener("input", () => {
      state.counterPrice = counterInput.value;
      const num = Number(counterInput.value);
      if (readoutEl && Number.isFinite(num) && num > 0) {
        readoutEl.textContent = `${formatRs(Math.round(num))}/h`;
      }
    });

    noteInput?.addEventListener("input", () => {
      state.noteText = noteInput.value;
      if (noteCountEl) noteCountEl.textContent = `${state.noteText.length} / 200`;
    });

    const submitAction = async (action, price = undefined) => {
      if (state.submitting) return;
      state.submitting = true;
      state.actionError = null;
      renderThread();

      try {
        const body = { action };
        if (price !== undefined) body.price_per_hour = price;
        if (state.noteText.trim()) body.note = state.noteText.trim();
        const updated = await actOnNegotiation(neg.id, body, pageAbortCtrl.signal);
        if (!pageMounted) return;
        state.neg = updated;
        state.noteText = "";
        state.counterPrice = "";
        state.fallbackResults = null;
        if (updated.status === "REJECTED") {
          animateOfferRejectShake(contentEl, ctx.gsapCtx);
        }
        if (updated.status === "ACCEPTED" && updated.booking && (isRenter || isAdmin)) {
          await loadTicketQrBlob(updated.booking.id);
        }
        await refreshGlobalBadge();
      } catch (err) {
        if (!pageMounted || err?.name === "AbortError") return;
        state.actionError = err?.detail || err?.message || "Action failed.";
        if (err?.status === 409) {
          await loadDetail({ quiet: true, preserveActionError: true });
          return;
        }
      } finally {
        if (pageMounted) {
          state.submitting = false;
          renderThread();
          contentEl.querySelector("#offer-action-alert")?.focus();
        }
      }
    };

    contentEl.querySelector("#offer-accept-btn")?.addEventListener("click", () => submitAction("ACCEPT"));
    contentEl.querySelector("#offer-reject-btn")?.addEventListener("click", () => submitAction("REJECT"));
    contentEl.querySelector("#offer-withdraw-btn")?.addEventListener("click", () => submitAction("WITHDRAW"));
    contentEl.querySelector("#offer-counter-btn")?.addEventListener("click", () => {
      const raw = Number(counterInput?.value ?? state.counterPrice);
      if (!Number.isInteger(raw) || raw < bounds.min || raw > bounds.max) {
        state.actionError = `Enter a whole rupee price between Rs ${bounds.min}/h and Rs ${bounds.max}/h.`;
        renderThread();
        contentEl.querySelector("#offer-action-alert")?.focus();
        return;
      }
      submitAction("COUNTER", raw);
    });
  };

  const loadTicketQrBlob = async (bookingId) => {
    try {
      const { blob } = await fetchBookingQrBlob(bookingId, pageAbortCtrl.signal);
      if (!pageMounted) return;
      if (state.qrBlobUrl) {
        qrBlobs.revoke(state.qrBlobUrl);
      }
      state.qrBlob = blob;
      state.qrBlobUrl = qrBlobs.track(blob);
    } catch {
      // ignore QR fetch failure
    }
  };

  const loadDetail = async ({ quiet = false, preserveActionError = false } = {}) => {
    if (!pageMounted) return;
    if (!quiet) {
      state.loading = true;
      renderThread();
    }
    try {
      const detail = await getNegotiationDetail(threadId, pageAbortCtrl.signal);
      if (!pageMounted) return;
      const prevStatus = state.neg?.status;
      const prevEvCount = state.neg?.events?.length || 0;
      state.neg = detail;
      state.loading = false;
      state.notFound = false;
      state.error = null;
      state.expiryRefreshPending = false;
      if (!preserveActionError) state.actionError = null;
      if (detail.status !== prevStatus || (detail.events?.length || 0) !== prevEvCount) {
        state.counterPrice = "";
      }
      if (detail.status === "ACCEPTED" && detail.booking && (detail.viewer_role === "RENTER" || detail.viewer_role === "ADMIN") && !state.qrBlobUrl) {
        await loadTicketQrBlob(detail.booking.id);
      }
      if ((detail.viewer_role === "RENTER" || detail.viewer_role === "OWNER") && detail.unseen_count > 0) {
        await markNegotiationSeen(detail.id, pageAbortCtrl.signal).catch(() => {});
        await refreshGlobalBadge();
      }
    } catch (err) {
      if (!pageMounted || err?.name === "AbortError") return;
      state.loading = false;
      if (err?.status === 404) {
        state.notFound = true;
        state.error = err.detail;
      } else {
        state.error = err?.detail || err?.message || "Failed to load negotiation thread.";
      }
    } finally {
      if (pageMounted) renderThread();
    }
  };

  countdownTimerId = window.setInterval(syncCountdownVisuals, 1000);
  summaryListener = () => {
    if (pageMounted) loadDetail({ quiet: true });
  };
  window.addEventListener("sp:offers-summary", summaryListener);

  routePoller = createVisibilityPoller(
    async () => {
      if (!pageMounted || !ctx.store.getState().auth?.token) return;
      await loadDetail({ quiet: true });
    },
    THREAD_POLL_MS,
    pageAbortCtrl.signal,
    { name: "offersThreadPoller", routeScoped: true }
  );
  routePoller.start();

  await loadDetail({ quiet: false });
}
