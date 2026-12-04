import { DISPLAY_TZ } from "../config.js";
import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { formatRs } from "../utils/money.js";
import {
  formatLocalDateTime,
  getZonedTodayString,
  localDateHhmmToUtcIso,
} from "../utils/time.js";
import {
  addListingBlock,
  deleteListing,
  getMyEarnings,
  getMyListings,
  pauseListing,
  quickSellListing,
  removeListingBlock,
} from "../api/listings.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderEmptyState } from "../ui/emptyState.js";
import { renderSkeleton } from "../ui/skeleton.js";
import { openModal } from "../ui/modal.js";
import { iconSvg } from "../ui/icons.js";
import { animateListingCards, animateListingSettle } from "../animations/host.js";

const QUICK_SELL_PRESETS = [
  { id: "2h", label: "Next 2 hours", payload: { hours: 2 } },
  { id: "4h", label: "Next 4 hours", payload: { hours: 4 } },
  { id: "18:00", label: "Until 18:00 today", payload: { until_local_time: "18:00" } },
  { id: "24:00", label: "Until 24:00 (midnight)", payload: { until_local_time: "24:00" } },
];

let mounted = false;
let countdownTimer = null;
let activeModalRef = null;

function stopTimers() {
  if (countdownTimer !== null) {
    window.clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

function formatRemainingHms(endIso) {
  const diffMs = Math.max(0, Date.parse(endIso) - Date.now());
  const totalSec = Math.floor(diffMs / 1000);
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
}

function findActiveQuickSellWindow(listing, nowMs = Date.now()) {
  const wins = Array.isArray(listing.windows) ? listing.windows : [];
  return (
    wins.find((w) => {
      const s = Date.parse(w.start_utc);
      const e = Date.parse(w.end_utc);
      return Number.isFinite(s) && Number.isFinite(e) && s <= nowMs && e > nowMs;
    }) || null
  );
}

export async function mount(container, ctx) {
  mounted = true;
  stopTimers();
  activeModalRef = null;

  const state = {
    loading: true,
    listings: [],
    earnings: null,
    earningsSupported: true,
    earningsEndpointMissing: false,
    expandedBlocks: new Set(),
    blockDrafts: new Map(), // listingId -> { date, start, end, reason }
    busyListingIds: new Set(),
    errorBanner: null,
  };

  setSafeHtml(
    container,
    html`<div class="u-stack sp-host-shell" id="host-listings-root">
      ${renderPageHeader({
        title: "Host Listings",
        subtitle: "Manage your private parking spots, quick-sell openings, unavailability blocks, and status.",
        icon: "building",
        actions: html`<button type="button" class="sp-btn" id="host-refresh-btn">
            ${iconSvg("refresh", { size: 16 })}
            <span>Refresh</span>
          </button>
          <a href="#/host-edit" class="sp-btn sp-btn--primary" id="host-new-listing-btn">
            ${iconSvg("plus", { size: 16 })}
            <span>Sell your spot</span>
          </a>`,
      })}

      <section class="sp-host-earnings" id="host-earnings-card" data-animate-section>
        ${renderSkeleton({ height: 56, label: "Loading earnings summary" })}
      </section>

      <div id="host-error-banner"></div>

      <section class="sp-host-grid" id="host-listings-grid" data-animate-section>
        ${renderSkeleton({ variant: "card", height: 180, label: "Loading host listings" })}
      </section>
    </div>`
  );

  const earningsEl = container.querySelector("#host-earnings-card");
  const errorEl = container.querySelector("#host-error-banner");
  const gridEl = container.querySelector("#host-listings-grid");
  const refreshBtn = container.querySelector("#host-refresh-btn");

  const getDraftForListing = (listing) => {
    if (!state.blockDrafts.has(listing.id)) {
      state.blockDrafts.set(listing.id, {
        date: getZonedTodayString(listing.tz || DISPLAY_TZ),
        start: "10:00",
        end: "12:00",
        reason: "",
      });
    }
    return state.blockDrafts.get(listing.id);
  };

  const renderEarnings = () => {
    if (!mounted || !earningsEl) return;
    const totalListings = state.listings.length;
    const approvedCount = state.listings.filter((l) => l.status === "APPROVED").length;
    const pendingCount = state.listings.filter((l) => l.status === "PENDING").length;

    if (state.earningsSupported && state.earnings) {
      setSafeHtml(
        earningsEl,
        html`<div class="u-stack" style="gap: 4px;">
            <span class="sp-host-earnings__label">Host Payouts</span>
            <strong>${formatRs(state.earnings.net_earnings_rs ?? 0)} earned</strong>
          </div>
          <div class="sp-host-earnings__metrics">
            <div class="sp-host-earnings__stat">
              <span class="sp-host-earnings__label">Active Spots</span>
              <span class="sp-host-earnings__value">${approvedCount}</span>
            </div>
            <div class="sp-host-earnings__stat">
              <span class="sp-host-earnings__label">Pending Approval</span>
              <span class="sp-host-earnings__value">${pendingCount}</span>
            </div>
          </div>`
      );
      return;
    }

    setSafeHtml(
      earningsEl,
      html`<div class="u-stack" style="gap: 4px;">
          <span class="sp-host-earnings__label">Earnings Ledger (N3 Settlement)</span>
          <strong style="font-size: 0.96rem;">Full host payout history launches in Layer N3</strong>
          <span class="u-muted" style="font-size: 0.82rem;">Marketplace commission is 15%; hosts retain 85% of settled spot fees.</span>
        </div>
        <div class="sp-host-earnings__metrics">
          <div class="sp-host-earnings__stat">
            <span class="sp-host-earnings__label">Total Listings</span>
            <span class="sp-host-earnings__value">${totalListings}</span>
          </div>
          <div class="sp-host-earnings__stat">
            <span class="sp-host-earnings__label">Live Approved</span>
            <span class="sp-host-earnings__value">${approvedCount}</span>
          </div>
          <div class="sp-host-earnings__stat">
            <span class="sp-host-earnings__label">Pending Review</span>
            <span class="sp-host-earnings__value">${pendingCount}</span>
          </div>
        </div>`
    );
  };

  const updateCountdowns = () => {
    if (!mounted) return;
    container.querySelectorAll("[data-quicksell-countdown]").forEach((el) => {
      const endIso = el.getAttribute("data-quicksell-countdown");
      if (!endIso) return;
      if (Date.parse(endIso) <= Date.now()) {
        el.textContent = "Ended";
      } else {
        el.textContent = formatRemainingHms(endIso);
      }
    });
  };

  const renderBlocksPanel = (listing) => {
    const blocks = Array.isArray(listing.blocks) ? listing.blocks : [];
    const draft = getDraftForListing(listing);
    const busy = state.busyListingIds.has(listing.id);

    return html`<div class="sp-blocks-panel" data-host-blocks-panel="${listing.id}">
      <div class="u-cluster" style="justify-content: space-between;">
        <strong style="font-size: 0.92rem;">Unavailability Blocks (${blocks.length})</strong>
        <span class="u-mono u-muted" style="font-size: 0.78rem;">Times in ${listing.tz}</span>
      </div>

      ${blocks.length === 0
        ? html`<p class="u-muted" style="font-size: 0.84rem;">No blocked times configured. Drivers can book during your active schedule.</p>`
        : html`<div class="sp-blocks-panel__list">
            ${blocks.map(
              (b) => html`<div class="sp-blocks-panel__row" data-block-id="${b.id}">
                <div class="u-stack" style="gap: 2px; min-width: 0;">
                  <span class="u-mono" style="font-size: 0.82rem; font-weight: 600;">
                    ${formatLocalDateTime(b.start_utc, listing.tz)} &rarr; ${formatLocalDateTime(b.end_utc, listing.tz)}
                  </span>
                  ${b.reason ? html`<span class="u-muted" style="font-size: 0.82rem; word-break: break-word;">${b.reason}</span>` : ""}
                </div>
                <button
                  type="button"
                  class="sp-btn sp-btn--danger"
                  data-block-remove="${b.id}"
                  data-listing-id="${listing.id}"
                  ${busy ? "disabled" : ""}
                >
                  ${iconSvg("trash", { size: 15 })}
                  <span>Remove</span>
                </button>
              </div>`
            )}
          </div>`}

      <form class="sp-blocks-panel__form" data-block-form="${listing.id}" novalidate>
        <div class="sp-field">
          <label class="sp-field__label" for="block-date-${listing.id}">Date (${listing.tz})</label>
          <input
            id="block-date-${listing.id}"
            name="date"
            type="date"
            class="sp-input"
            value="${draft.date}"
            required
          />
        </div>
        <div class="sp-field">
          <label class="sp-field__label" for="block-start-${listing.id}">Start (HH:MM)</label>
          <input
            id="block-start-${listing.id}"
            name="start"
            type="time"
            class="sp-input"
            value="${draft.start}"
            required
          />
        </div>
        <div class="sp-field">
          <label class="sp-field__label" for="block-end-${listing.id}">End (HH:MM)</label>
          <input
            id="block-end-${listing.id}"
            name="end"
            type="time"
            class="sp-input"
            value="${draft.end}"
            required
          />
        </div>
        <div class="sp-field">
          <label class="sp-field__label" for="block-reason-${listing.id}">Reason (optional)</label>
          <input
            id="block-reason-${listing.id}"
            name="reason"
            type="text"
            class="sp-input"
            maxlength="100"
            placeholder="Family guest arriving"
            value="${draft.reason}"
          />
        </div>
        <div style="grid-column: 1 / -1;">
          <button type="submit" class="sp-btn sp-btn--primary" ${busy ? "disabled" : ""}>
            ${iconSvg("plus", { size: 15 })}
            <span>Add Block</span>
          </button>
        </div>
      </form>
    </div>`;
  };

  const renderListings = ({ animate = false } = {}) => {
    if (!mounted || !gridEl) return;

    if (state.errorBanner && errorEl) {
      setSafeHtml(
        errorEl,
        html`<div class="sp-alert sp-alert--error" role="alert">
          <div class="sp-alert__title">${state.errorBanner.title}</div>
          <div class="sp-alert__detail">${state.errorBanner.detail}</div>
        </div>`
      );
    } else if (errorEl) {
      setSafeHtml(errorEl, "");
    }

    if (state.loading) {
      setSafeHtml(gridEl, renderSkeleton({ variant: "card", height: 180, label: "Loading host listings" }));
      return;
    }

    if (!state.listings.length) {
      setSafeHtml(
        gridEl,
        html`<section class="sp-card">
          <div class="sp-card__body">
            ${renderEmptyState({
              icon: "building",
              title: "No Listed Spots Yet",
              message: "Publish an idle driveway, covered bay, or residential parking spot and set your own hours and pricing.",
              actionHtml: html`<a href="#/host-edit" class="sp-btn sp-btn--primary">Sell your first spot</a>`,
            })}
          </div>
        </section>`
      );
      return;
    }

    setSafeHtml(
      gridEl,
      html`${state.listings.map((l) => {
        const isManaged = l.type === "MANAGED_LOT";
        const isApproved = l.status === "APPROVED";
        const isPaused = l.status === "PAUSED";
        const isPendingOrRejected = l.status === "PENDING" || l.status === "REJECTED";
        const busy = state.busyListingIds.has(l.id);
        const activeQs = findActiveQuickSellWindow(l);
        const blocksExpanded = state.expandedBlocks.has(l.id);

        const lockNote =
          l.status === "PENDING"
            ? "Pause / Resume and Quick sell unlock once an admin approves this listing."
            : l.status === "REJECTED"
              ? "Rejected listings cannot be resumed directly. Review reason and edit details."
              : "";

        return html`<article class="sp-host-card" data-listing-card data-listing-id="${l.id}">
          <div class="sp-host-card__head">
            <div class="sp-host-card__title-block">
              <div class="u-cluster">
                <h2 class="sp-host-card__title">${l.title}</h2>
                ${activeQs
                  ? html`<span class="sp-qs-live" data-quicksell-active="${l.id}">
                      <span class="sp-qs-live__ring" aria-hidden="true"></span>
                      <span>Quick-sell active &middot; <span data-quicksell-countdown="${activeQs.end_utc}">${formatRemainingHms(activeQs.end_utc)}</span></span>
                    </span>`
                  : ""}
              </div>
              <div class="sp-host-card__meta">
                <span>${l.locality}, ${l.city}</span>
                <span>&middot;</span>
                <span>Capacity ${l.capacity}</span>
                <span>&middot;</span>
                <span class="u-mono">${l.tz}</span>
              </div>
              ${l.description
                ? html`<p class="u-muted" style="font-size: 0.85rem; margin-top: 2px; word-break: break-word;">${l.description}</p>`
                : ""}
            </div>
            <div class="sp-host-card__chips">
              ${renderStatusChip(l.status)}
              ${renderStatusChip(l.vehicle_types)}
              ${l.negotiable ? renderStatusChip("NEGOTIABLE") : ""}
            </div>
          </div>

          ${l.status === "REJECTED" && l.rejection_reason
            ? html`<div class="sp-alert sp-alert--error" role="status" data-rejection-banner="${l.id}">
                <div class="sp-alert__title">Rejected by Admin</div>
                <div class="sp-alert__detail">${l.rejection_reason}</div>
              </div>`
            : ""}

          <div class="sp-host-card__summary">
            <div class="u-cluster">
              <span class="sp-host-card__price-line">${formatRs(l.price_per_hour)}/hr</span>
              ${l.bike_price_per_hour
                ? html`<span class="u-mono u-muted" style="font-size: 0.82rem;">Bike ${formatRs(l.bike_price_per_hour)}/hr</span>`
                : ""}
              ${l.daily_cap
                ? html`<span class="u-mono u-muted" style="font-size: 0.82rem;">Cap ${formatRs(l.daily_cap)}/day</span>`
                : ""}
            </div>
            <span class="u-muted">${l.availability_summary || l.availability_mode}</span>
          </div>

          <div class="sp-host-card__actions">
            ${!isManaged
              ? html`<a href="#/host-edit?id=${l.id}" class="sp-btn" data-host-edit="${l.id}">
                  ${iconSvg("sliders", { size: 15 })}
                  <span>Edit Details & Schedule</span>
                </a>`
              : html`<span class="sp-chip sp-chip--info">Managed Hub (24/7)</span>`}

            ${!isManaged
              ? html`<button
                  type="button"
                  class="sp-btn"
                  data-host-pause="${l.id}"
                  data-next-paused="${isPaused ? "false" : "true"}"
                  ${isPendingOrRejected || busy ? "disabled" : ""}
                  aria-disabled="${isPendingOrRejected ? "true" : "false"}"
                >
                  ${iconSvg(isPaused ? "play" : "pause", { size: 15 })}
                  <span>${isPaused ? "Resume" : "Pause"}</span>
                </button>`
              : ""}

            ${!isManaged
              ? html`<button
                  type="button"
                  class="sp-btn sp-btn--primary"
                  data-host-quicksell="${l.id}"
                  ${!isApproved || busy ? "disabled" : ""}
                  aria-disabled="${!isApproved ? "true" : "false"}"
                >
                  ${iconSvg("bolt", { size: 15 })}
                  <span>Quick sell</span>
                </button>`
              : ""}

            ${!isManaged
              ? html`<button
                  type="button"
                  class="sp-btn"
                  data-host-blocks-toggle="${l.id}"
                  aria-expanded="${blocksExpanded ? "true" : "false"}"
                >
                  ${iconSvg("clock", { size: 15 })}
                  <span>Blocks (${(l.blocks || []).length})</span>
                </button>`
              : ""}

            ${!isManaged
              ? html`<button
                  type="button"
                  class="sp-btn sp-btn--danger"
                  data-host-delete="${l.id}"
                  ${busy ? "disabled" : ""}
                >
                  ${iconSvg("trash", { size: 15 })}
                  <span>Remove</span>
                </button>`
              : ""}
          </div>

          ${lockNote
            ? html`<div class="sp-host-card__lock-note" data-host-lock-note="${l.id}">${lockNote}</div>`
            : ""}

          ${blocksExpanded && !isManaged ? renderBlocksPanel(l) : ""}
        </article>`;
      })}`
    );

    if (animate) {
      animateListingCards(gridEl, ctx.gsapCtx);
    }
    bindCardEvents();
  };

  const openQuickSellModal = (listing) => {
    let selectedId = "2h";
    let modalError = "";

    const modal = openModal({
      title: `Quick Sell · ${listing.title}`,
      body: html`<div class="u-stack" style="gap: 12px;" id="quicksell-modal-body">
        <p class="u-muted" style="font-size: 0.88rem;">
          Open this spot immediately starting now in <span class="u-mono">${listing.tz}</span> so nearby drivers can book it right away.
        </p>
        <div class="sp-preset-group" role="group" aria-label="Quick sell duration">
          ${QUICK_SELL_PRESETS.map(
            (p) => html`<button
              type="button"
              class="sp-preset-btn"
              data-qs-preset="${p.id}"
              aria-pressed="${p.id === selectedId ? "true" : "false"}"
            >
              ${p.label}
            </button>`
          )}
        </div>
        <div id="quicksell-modal-error"></div>
      </div>`,
      footer: html`<button type="button" class="sp-btn" data-modal-close>Cancel</button>
        <button type="button" class="sp-btn sp-btn--primary" id="quicksell-confirm-btn">
          ${iconSvg("bolt", { size: 15 })}
          <span>Confirm Quick Sell</span>
        </button>`,
      onClose: () => {
        activeModalRef = null;
      },
    });
    activeModalRef = modal;

    modal.element.querySelectorAll("[data-qs-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedId = btn.getAttribute("data-qs-preset");
        modal.element.querySelectorAll("[data-qs-preset]").forEach((b) => {
          b.setAttribute("aria-pressed", b.getAttribute("data-qs-preset") === selectedId ? "true" : "false");
        });
      });
    });

    const confirmBtn = modal.element.querySelector("#quicksell-confirm-btn");
    const errMount = modal.element.querySelector("#quicksell-modal-error");
    confirmBtn?.addEventListener("click", async () => {
      const preset = QUICK_SELL_PRESETS.find((p) => p.id === selectedId);
      if (!preset) return;
      confirmBtn.disabled = true;
      modalError = "";
      if (errMount) setSafeHtml(errMount, "");

      try {
        const win = await quickSellListing(listing.id, preset.payload, ctx.signal);
        if (!mounted || ctx.signal.aborted) return;
        modal.close();
        ctx.store.pushToast({
          title: "Quick-sell active",
          message: `Open until ${formatLocalDateTime(win.end_utc, listing.tz)}.`,
          tone: "success",
        });
        await loadData({ animate: false });
      } catch (err) {
        if (!mounted || err?.name === "AbortError") return;
        confirmBtn.disabled = false;
        modalError = err?.detail || "Could not start quick-sell window.";
        if (errMount) {
          setSafeHtml(
            errMount,
            html`<div class="sp-alert sp-alert--error" role="alert">
              <div class="sp-alert__detail">${modalError}</div>
            </div>`
          );
        }
      }
    });
  };

  const openDeleteModal = (listing) => {
    const modal = openModal({
      title: `Remove "${listing.title}"?`,
      body: html`<div class="u-stack" style="gap: 8px;">
        <p>Unused listings are permanently deleted. If bookings or offers exist, the listing is paused to preserve audit history.</p>
      </div>`,
      footer: html`<button type="button" class="sp-btn" data-modal-close>Cancel</button>
        <button type="button" class="sp-btn sp-btn--danger" id="host-delete-confirm-btn">Remove Listing</button>`,
      onClose: () => {
        activeModalRef = null;
      },
    });
    activeModalRef = modal;

    const btn = modal.element.querySelector("#host-delete-confirm-btn");
    btn?.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        const res = await deleteListing(listing.id, ctx.signal);
        if (!mounted || ctx.signal.aborted) return;
        modal.close();
        ctx.store.pushToast({
          title: res.deleted ? "Listing deleted" : "Listing paused",
          message: res.detail || "Updated.",
          tone: "success",
        });
        await loadData({ animate: false });
      } catch (err) {
        if (!mounted || err?.name === "AbortError") return;
        btn.disabled = false;
        modal.close();
        ctx.store.pushToast({
          title: "Could not remove listing",
          message: err?.detail || "Request failed.",
          tone: "error",
        });
      }
    });
  };

  const bindCardEvents = () => {
    gridEl.querySelectorAll("[data-host-pause]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.disabled) return;
        const id = Number(btn.getAttribute("data-host-pause"));
        const nextPaused = btn.getAttribute("data-next-paused") === "true";
        state.busyListingIds.add(id);
        renderListings({ animate: false });
        try {
          const updated = await pauseListing(id, nextPaused, ctx.signal);
          if (!mounted || ctx.signal.aborted) return;
          state.listings = state.listings.map((item) => (item.id === id ? updated : item));
          state.busyListingIds.delete(id);
          renderListings({ animate: false });
          animateListingSettle(gridEl.querySelector(`[data-listing-id="${id}"]`), ctx.gsapCtx);
          ctx.store.pushToast({
            title: nextPaused ? "Listing paused" : "Listing resumed",
            message: `${updated.title} is now ${updated.status}.`,
            tone: "success",
          });
        } catch (err) {
          if (!mounted || err?.name === "AbortError") return;
          state.busyListingIds.delete(id);
          renderListings({ animate: false });
          ctx.store.pushToast({
            title: "Status update failed",
            message: err?.detail || "Could not update listing status.",
            tone: "error",
          });
        }
      });
    });

    gridEl.querySelectorAll("[data-host-quicksell]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.disabled) return;
        const id = Number(btn.getAttribute("data-host-quicksell"));
        const target = state.listings.find((l) => l.id === id);
        if (target) openQuickSellModal(target);
      });
    });

    gridEl.querySelectorAll("[data-host-delete]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.getAttribute("data-host-delete"));
        const target = state.listings.find((l) => l.id === id);
        if (target) openDeleteModal(target);
      });
    });

    gridEl.querySelectorAll("[data-host-blocks-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = Number(btn.getAttribute("data-host-blocks-toggle"));
        if (state.expandedBlocks.has(id)) {
          state.expandedBlocks.delete(id);
        } else {
          state.expandedBlocks.add(id);
        }
        renderListings({ animate: false });
      });
    });

    gridEl.querySelectorAll("[data-block-form]").forEach((formEl) => {
      const id = Number(formEl.getAttribute("data-block-form"));
      const listing = state.listings.find((l) => l.id === id);
      if (!listing) return;

      const syncDraft = () => {
        const draft = getDraftForListing(listing);
        draft.date = formEl.querySelector('[name="date"]')?.value || draft.date;
        draft.start = formEl.querySelector('[name="start"]')?.value || draft.start;
        draft.end = formEl.querySelector('[name="end"]')?.value || draft.end;
        draft.reason = formEl.querySelector('[name="reason"]')?.value ?? "";
      };

      formEl.querySelectorAll("input").forEach((inp) => inp.addEventListener("input", syncDraft));

      formEl.addEventListener("submit", async (e) => {
        e.preventDefault();
        syncDraft();
        const draft = getDraftForListing(listing);
        const tz = listing.tz || DISPLAY_TZ;
        let startUtc;
        let endUtc;
        try {
          startUtc = localDateHhmmToUtcIso(draft.date, draft.start, tz);
          endUtc = localDateHhmmToUtcIso(draft.date, draft.end, tz);
        } catch (parseErr) {
          ctx.store.pushToast({
            title: "Invalid block window",
            message: parseErr?.message || "Check date and start/end times.",
            tone: "error",
          });
          return;
        }
        if (Date.parse(endUtc) <= Date.parse(startUtc)) {
          ctx.store.pushToast({
            title: "Invalid block range",
            message: "End time must be after start time on that date.",
            tone: "error",
          });
          return;
        }

        state.busyListingIds.add(id);
        renderListings({ animate: false });
        try {
          await addListingBlock(
            id,
            {
              start_utc: startUtc,
              end_utc: endUtc,
              reason: draft.reason.trim() || null,
            },
            ctx.signal
          );
          if (!mounted || ctx.signal.aborted) return;
          draft.reason = "";
          state.busyListingIds.delete(id);
          ctx.store.pushToast({
            title: "Block added",
            message: `Blocked ${draft.date} ${draft.start}–${draft.end} (${tz}).`,
            tone: "success",
          });
          await loadData({ animate: false });
        } catch (err) {
          if (!mounted || err?.name === "AbortError") return;
          state.busyListingIds.delete(id);
          renderListings({ animate: false });
          ctx.store.pushToast({
            title: "Could not add block",
            message: err?.detail || "Check block times and try again.",
            tone: "error",
          });
        }
      });
    });

    gridEl.querySelectorAll("[data-block-remove]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const listingId = Number(btn.getAttribute("data-listing-id"));
        const blockId = Number(btn.getAttribute("data-block-remove"));
        state.busyListingIds.add(listingId);
        renderListings({ animate: false });
        try {
          await removeListingBlock(listingId, blockId, ctx.signal);
          if (!mounted || ctx.signal.aborted) return;
          state.busyListingIds.delete(listingId);
          ctx.store.pushToast({
            title: "Block removed",
            message: "Unavailability block cleared.",
            tone: "success",
          });
          await loadData({ animate: false });
        } catch (err) {
          if (!mounted || err?.name === "AbortError") return;
          state.busyListingIds.delete(listingId);
          renderListings({ animate: false });
          ctx.store.pushToast({
            title: "Could not remove block",
            message: err?.detail || "Request failed.",
            tone: "error",
          });
        }
      });
    });
  };

  const loadData = async ({ animate = true } = {}) => {
    if (!mounted) return;
    if (refreshBtn) refreshBtn.disabled = true;
    try {
      const earningsPromise = state.earningsEndpointMissing
        ? Promise.reject(new Error("skipped"))
        : getMyEarnings(ctx.signal);
      const [listingsResult, earningsResult] = await Promise.allSettled([
        getMyListings(ctx.signal),
        earningsPromise,
      ]);
      if (!mounted || ctx.signal.aborted) return;

      if (listingsResult.status === "fulfilled") {
        state.listings = Array.isArray(listingsResult.value) ? listingsResult.value : [];
        state.errorBanner = null;
      } else if (listingsResult.reason?.name !== "AbortError") {
        state.errorBanner = {
          title: "Could not load your listings",
          detail: listingsResult.reason?.detail || "Please try refreshing.",
        };
      }

      if (earningsResult.status === "fulfilled") {
        state.earnings = earningsResult.value;
        state.earningsSupported = true;
      } else {
        if (earningsResult.reason?.status === 404) {
          state.earningsEndpointMissing = true;
        }
        state.earningsSupported = false;
      }

      state.loading = false;
      renderEarnings();
      renderListings({ animate });
    } finally {
      if (refreshBtn && mounted) refreshBtn.disabled = false;
    }
  };

  refreshBtn?.addEventListener("click", () => loadData({ animate: false }));
  countdownTimer = window.setInterval(updateCountdowns, 1000);

  await loadData({ animate: true });

  ctx.signal.addEventListener(
    "abort",
    () => {
      mounted = false;
      stopTimers();
      activeModalRef?.close();
    },
    { once: true }
  );
}
