import { DISPLAY_TZ } from "../config.js";
import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { formatLocalDateTime } from "../utils/time.js";
import { createVisibilityPoller } from "../utils/poller.js";
import { gateEntry, getGateLogs } from "../api/gate.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderCard } from "../ui/card.js";
import { renderBarrierGate } from "../ui/barrierGate.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderEmptyState } from "../ui/emptyState.js";
import { renderSkeleton } from "../ui/skeleton.js";
import { mountQrScanner } from "../ui/qrScanner.js";
import { iconSvg } from "../ui/icons.js";
import { animateBarrierOutcome, animateTimelineNewItems } from "../animations/gateScanner.js";

const LOG_POLL_INTERVAL_MS = 5000;

let mounted = false;
let scannerCtrl = null;
let logsPoller = null;
let activeScanController = null;
let ctxRef = null;

function renderTimelineItem(log) {
  const isGranted = String(log.result || "").toUpperCase() === "GRANTED";
  const mod = isGranted ? "sp-timeline__item--granted" : "sp-timeline__item--denied";
  const bookingLabel = log.booking_id ? `Booking #${log.booking_id}` : "Unmatched Token";
  const dirChip = renderStatusChip(String(log.direction || "ENTRY").toUpperCase());
  const resChip = renderStatusChip(isGranted ? "GRANTED" : "DENIED");

  return html`<div class="sp-timeline__item ${mod}" data-log-id="${log.id}">
    <div class="sp-timeline__top">
      <div class="sp-timeline__chips">
        ${dirChip}
        ${resChip}
        <span class="sp-timeline__booking">${bookingLabel}</span>
      </div>
      <span class="sp-timeline__time">${formatLocalDateTime(log.timestamp, DISPLAY_TZ, true)}</span>
    </div>
    <div class="sp-timeline__reason">${log.reason || (isGranted ? "Gate opened." : "Access denied.")}</div>
  </div>`;
}

export function stopActivity() {
  if (logsPoller) {
    logsPoller.stop();
  }
  if (activeScanController) {
    activeScanController.abort();
    activeScanController = null;
  }
  if (scannerCtrl) {
    scannerCtrl.destroy();
    scannerCtrl = null;
  }
}

export function unmount() {
  mounted = false;
  stopActivity();
  logsPoller = null;
  ctxRef = null;
}

export function mount(container, ctx) {
  mounted = true;
  ctxRef = ctx;

  let barrierState = {
    state: "IDLE",
    title: "Gate Closed — Ready for QR Scan",
    reason: "Present a valid entry QR code via live camera or upload.",
    details: null,
    showScanNext: false,
  };
  let knownLogIds = new Set();
  let hasLoadedLogsOnce = false;
  let lastLogsSync = null;

  setSafeHtml(
    container,
    html`<div class="u-stack">
      ${renderPageHeader({
        title: "Gate Scanner",
        subtitle: "Verify reservation QR tokens at entry and monitor the live gate audit log.",
        icon: "qr",
      })}

      <div class="sp-gate-layout" data-animate-section>
        <div class="sp-gate-column">
          ${renderCard({
            id: "gate-scanner-card",
            title: "QR Entry Terminal",
            subtitle: "Point camera at pass or upload the PNG/JPG ticket.",
            icon: "camera",
            body: html`<div id="gate-scanner-mount"></div>`,
          })}
        </div>

        <div class="sp-gate-column">
          <div id="gate-barrier-mount">
            ${renderBarrierGate(barrierState)}
          </div>

          <section class="sp-card">
            <div class="sp-card__header">
              <div class="sp-gate-logs-head" style="width: 100%;">
                <div>
                  <h2 class="sp-card__title">${iconSvg("log", { size: 17 })} Recent Gate Scans</h2>
                  <p class="sp-card__subtitle">Auto-refreshes every 5 s while active in ${DISPLAY_TZ}.</p>
                </div>
                <div style="display: flex; align-items: center; gap: 8px;">
                  <span class="sp-gate-logs-meta" id="gate-logs-updated">Loading...</span>
                  <button type="button" class="sp-btn sp-btn--sm" id="gate-logs-refresh-btn">
                    ${iconSvg("refresh", { size: 14 })}
                    <span>Refresh</span>
                  </button>
                </div>
              </div>
            </div>
            <div class="sp-card__body" id="gate-logs-body">
              <div class="u-stack">
                ${renderSkeleton({ variant: "card", height: 74, label: "Loading recent scans" })}
                ${renderSkeleton({ variant: "card", height: 74, label: "Loading recent scans" })}
                ${renderSkeleton({ variant: "card", height: 74, label: "Loading recent scans" })}
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>`
  );

  const barrierMountEl = container.querySelector("#gate-barrier-mount");
  const scannerMountEl = container.querySelector("#gate-scanner-mount");
  const logsBodyEl = container.querySelector("#gate-logs-body");
  const logsUpdatedEl = container.querySelector("#gate-logs-updated");
  const refreshLogsBtn = container.querySelector("#gate-logs-refresh-btn");

  const bindScanNextAction = () => {
    const btn = barrierMountEl?.querySelector('[data-action="gate-scan-next"]');
    if (!btn) return;
    btn.addEventListener("click", async () => {
      scannerCtrl?.unlock();
      barrierState = {
        state: "IDLE",
        title: "Gate Closed — Ready for QR Scan",
        reason: "Present a valid entry QR code via live camera or upload.",
        details: null,
        showScanNext: false,
      };
      setSafeHtml(barrierMountEl, renderBarrierGate(barrierState));
      const barrierEl = barrierMountEl.querySelector(".sp-barrier");
      await animateBarrierOutcome(barrierEl, "IDLE", ctxRef?.gsapCtx);
    });
  };

  const renderAndAnimateBarrier = async (nextState) => {
    if (!mounted || !barrierMountEl) return;
    barrierState = { ...nextState, showScanNext: false };
    setSafeHtml(barrierMountEl, renderBarrierGate(barrierState));
    const barrierEl = barrierMountEl.querySelector(".sp-barrier");
    await animateBarrierOutcome(barrierEl, barrierState.state, ctxRef?.gsapCtx);

    if (!mounted) return;
    // Show "Scan next" button right after outcome animation finishes
    if (barrierState.state === "GRANTED" || barrierState.state === "DENIED") {
      barrierState.showScanNext = true;
      const bodyEl = barrierEl?.querySelector(".sp-barrier__body");
      if (bodyEl && !bodyEl.querySelector('[data-action="gate-scan-next"]')) {
        const actionsDiv = document.createElement("div");
        actionsDiv.className = "sp-barrier__actions";
        setSafeHtml(
          actionsDiv,
          html`<button type="button" class="sp-btn sp-btn--primary sp-btn--sm" data-action="gate-scan-next">
            ${iconSvg("refresh", { size: 15 })}
            <span>Scan next</span>
          </button>`
        );
        bodyEl.appendChild(actionsDiv);
        bindScanNextAction();
      }
    }
  };

  const renderLogs = (rows) => {
    if (!mounted || !logsBodyEl) return;
    if (!Array.isArray(rows) || rows.length === 0) {
      knownLogIds.clear();
      hasLoadedLogsOnce = true;
      setSafeHtml(
        logsBodyEl,
        renderEmptyState({
          title: "No gate events yet",
          message: "Scan an entry or exit QR code to record the first gate audit event.",
          icon: "log",
        })
      );
      return;
    }

    const newIds = [];
    for (const r of rows) {
      if (!knownLogIds.has(r.id)) {
        newIds.push(r.id);
      }
    }

    setSafeHtml(
      logsBodyEl,
      html`<div class="sp-timeline" id="gate-timeline-list" tabindex="0" role="region" aria-label="Recent gate scan timeline">
        ${rows.map(renderTimelineItem)}
      </div>`
    );

    if (newIds.length > 0) {
      const targetEls = newIds
        .map((id) => logsBodyEl.querySelector(`[data-log-id="${id}"]`))
        .filter(Boolean);
      animateTimelineNewItems(targetEls, ctxRef?.gsapCtx);
    }

    knownLogIds = new Set(rows.map((r) => r.id));
    hasLoadedLogsOnce = true;
  };

  const fetchLogs = async (signal) => {
    try {
      const rows = await getGateLogs(50, signal);
      if (!mounted || signal?.aborted) return;
      renderLogs(rows);
      lastLogsSync = new Date().toISOString();
      if (logsUpdatedEl) {
        logsUpdatedEl.textContent = `Updated ${formatLocalDateTime(lastLogsSync, DISPLAY_TZ, true)}`;
      }
    } catch (err) {
      if (err?.name === "AbortError" || !mounted) return;
      if (!hasLoadedLogsOnce && logsBodyEl) {
        setSafeHtml(
          logsBodyEl,
          renderEmptyState({
            title: "Unable to load gate logs",
            message: err?.detail || "Backend connection error.",
            icon: "x",
          })
        );
      }
      if (logsUpdatedEl) {
        logsUpdatedEl.textContent = "Sync error";
      }
    }
  };

  const handleQrDecoded = async (qrToken) => {
    if (!mounted) return;

    if (activeScanController) {
      activeScanController.abort();
    }
    activeScanController = new AbortController();
    const scanCtrl = activeScanController;

    setSafeHtml(
      barrierMountEl,
      renderBarrierGate({
        state: "VERIFYING",
        title: "Verifying QR Pass...",
        reason: "Checking signature and booking window against backend gate rules.",
        details: null,
        showScanNext: false,
      })
    );

    try {
      const res = await gateEntry(qrToken, scanCtrl.signal);
      if (!mounted || scanCtrl.signal.aborted) return;

      ctxRef.store.pushToast({
        title: `Entry Granted · ${res.slot_label}`,
        message: res.reason,
        tone: "success",
      });

      await renderAndAnimateBarrier({
        state: "GRANTED",
        title: `Entry Granted · Slot ${res.slot_label}`,
        reason: res.reason || `Entry granted for ${res.vehicle_number} at slot ${res.slot_label}.`,
        details: {
          bookingId: res.booking_id,
          slotLabel: res.slot_label,
          vehicleNumber: res.vehicle_number,
          entryTimeText: formatLocalDateTime(res.entry_time, DISPLAY_TZ, true),
        },
      });
    } catch (err) {
      if (err?.name === "AbortError" || !mounted) return;

      const reason = err?.detail || "Entry denied by gate validation rules.";
      ctxRef.store.pushToast({
        title: "Entry Denied",
        message: reason,
        tone: "error",
      });

      await renderAndAnimateBarrier({
        state: "DENIED",
        title: err?.status ? `Entry Denied (HTTP ${err.status})` : "Entry Denied",
        reason,
        details: null,
      });
    } finally {
      if (activeScanController === scanCtrl) {
        activeScanController = null;
      }
      if (mounted && !ctx.signal.aborted) {
        await fetchLogs(ctx.signal);
      }
    }
  };

  scannerCtrl = mountQrScanner(scannerMountEl, {
    id: "gate-scanner",
    initialTab: "camera",
    autoStart: true,
    onDecode: handleQrDecoded,
  });

  refreshLogsBtn?.addEventListener("click", () => {
    fetchLogs(ctx.signal);
  });

  logsPoller = createVisibilityPoller((sig) => fetchLogs(sig), LOG_POLL_INTERVAL_MS, ctx.signal);
  logsPoller.start();

  ctx.signal.addEventListener(
    "abort",
    () => {
      stopActivity();
    },
    { once: true }
  );
}
