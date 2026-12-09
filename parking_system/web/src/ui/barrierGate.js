import { html, raw } from "../utils/escape.js";
import { renderStatusChip } from "./statusChip.js";
import { iconSvg } from "./icons.js";

export function renderBarrierGate({
  state = "IDLE",
  title = "Gate Closed — Ready for QR Scan",
  reason = "Present a valid entry QR code via live camera or image upload.",
  details = null, // { bookingId, slotLabel, vehicleNumber, entryTimeText }
  showScanNext = false,
} = {}) {
  const st = String(state || "IDLE").toUpperCase();
  const isOpen = st === "GRANTED" || st === "OPEN";
  const isDenied = st === "DENIED";
  const mod = isOpen
    ? "sp-barrier--open"
    : isDenied
      ? "sp-barrier--denied"
      : "";
  const strokeVar = isOpen
    ? "var(--vacant)"
    : isDenied
      ? "var(--occupied)"
      : "var(--brand)";
  const ringStrokeVar = isOpen
    ? "var(--vacant)"
    : isDenied
      ? "var(--occupied)"
      : "var(--accent)";
  const ringDash = isDenied ? ' stroke-dasharray="5 4"' : "";

  const chipStatus = isOpen ? "GRANTED" : isDenied ? "DENIED" : st === "VERIFYING" ? "PENDING" : "INFO";

  const svg = raw(`<svg class="sp-barrier__svg" xmlns="http://www.w3.org/2000/svg" width="144" height="106" viewBox="0 -48 144 126" fill="none" aria-hidden="true">
    <rect x="8" y="34" width="26" height="36" rx="6" fill="var(--surface-2)" stroke="var(--border)" stroke-width="2" />
    <circle cx="21" cy="43" r="4.5" fill="${strokeVar}" />
    <circle class="sp-barrier__ring" cx="95" cy="46" r="20" fill="none" stroke="${ringStrokeVar}" stroke-width="2.5"${ringDash} opacity="0" />
    <g class="sp-barrier__arm">
      <rect x="26" y="48" width="102" height="8" rx="4" fill="${strokeVar}" />
      <rect class="sp-barrier__stripe-mask" x="44" y="48" width="12" height="8" />
      <rect class="sp-barrier__stripe-mask" x="72" y="48" width="12" height="8" />
      <rect class="sp-barrier__stripe-mask" x="100" y="48" width="12" height="8" />
    </g>
    <line x1="6" y1="72" x2="138" y2="72" stroke="var(--border)" stroke-width="2" stroke-linecap="round" />
  </svg>`);

  const detailsBlock = details
    ? html`<div class="sp-barrier__details" data-barrier-details>
        <div class="sp-barrier__kv">
          <span class="sp-barrier__kv-label">Booking</span>
          <span class="sp-barrier__kv-val">#${details.bookingId}</span>
        </div>
        <div class="sp-barrier__kv">
          <span class="sp-barrier__kv-label">Assigned Slot</span>
          <span class="sp-barrier__kv-val">${details.slotLabel}</span>
        </div>
        <div class="sp-barrier__kv">
          <span class="sp-barrier__kv-label">Vehicle Plate</span>
          <span class="sp-barrier__kv-val">${details.vehicleNumber}</span>
        </div>
        <div class="sp-barrier__kv">
          <span class="sp-barrier__kv-label">Entry Time</span>
          <span class="sp-barrier__kv-val">${details.entryTimeText}</span>
        </div>
      </div>`
    : "";

  return html`<div class="sp-barrier ${mod}" aria-live="polite" data-barrier-state="${st}">
    <div class="sp-barrier__svg-wrap">
      ${svg}
    </div>
    <div class="sp-barrier__body">
      <div class="sp-barrier__head">
        <div class="sp-barrier__title">${title}</div>
        ${renderStatusChip(chipStatus)}
      </div>
      <div class="sp-barrier__reason" data-barrier-reason>${reason}</div>
      ${detailsBlock}
      ${showScanNext
        ? html`<div class="sp-barrier__actions">
            <button type="button" class="sp-btn sp-btn--primary sp-btn--sm" data-action="gate-scan-next">
              ${iconSvg("refresh", { size: 15 })}
              <span>Scan next</span>
            </button>
          </div>`
        : ""}
    </div>
  </div>`;
}
