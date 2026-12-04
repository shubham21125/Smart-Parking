import { html } from "../utils/escape.js";
import { renderStatusChip } from "./statusChip.js";

export function renderTicketCard({
  bookingId,
  slotLabel,
  zone,
  vehicleNumber,
  vehicleType,
  windowText,
  status,
  qrImgUrl = "",
  qrSize = 240,
  qrZoomable = false,
  holo = false,
  note = "",
  actions = "",
} = {}) {
  const cls = holo ? "sp-ticket sp-ticket--holo" : "sp-ticket";
  const qrHtml = qrImgUrl
    ? qrZoomable
      ? html`<button
          type="button"
          class="sp-ticket__qr-stage sp-ticket__qr-btn"
          data-qr-stage
          data-ticket-qr-zoom="${bookingId}"
          aria-label="Enlarge QR pass for booking #${bookingId}"
          title="Click to enlarge QR pass"
        >
          <img
            class="sp-ticket__qr-img"
            src="${qrImgUrl}"
            width="${Number(qrSize)}"
            height="${Number(qrSize)}"
            alt="Booking #${bookingId} QR"
          />
          <div class="sp-ticket__laser" data-ticket-laser aria-hidden="true"></div>
        </button>`
      : html`<div class="sp-ticket__qr-stage" data-qr-stage>
          <img
            class="sp-ticket__qr-img"
            src="${qrImgUrl}"
            width="${Number(qrSize)}"
            height="${Number(qrSize)}"
            alt="Booking #${bookingId} QR"
          />
          <div class="sp-ticket__laser" data-ticket-laser aria-hidden="true"></div>
        </div>`
    : "";

  return html`<article class="${cls}" ${holo ? "data-holo-ticket" : ""} data-animate-section>
    ${holo ? html`<div class="sp-ticket__holo-sheen" aria-hidden="true"></div>` : ""}
    <div class="sp-ticket__row">
      <div class="sp-ticket__info">
        <div class="u-cluster">
          <span class="sp-ticket__id">BOOKING #${bookingId}</span>
          ${renderStatusChip(status)}
        </div>
        <div class="sp-ticket__meta">
          Slot <strong class="u-mono">${slotLabel}</strong> (Zone ${zone}) &middot;
          <strong class="u-mono">${vehicleNumber}</strong> (${vehicleType})
        </div>
        <div class="sp-ticket__window">${windowText}</div>
        ${note ? html`<p class="u-muted" style="margin-top: 8px; font-size: 0.84rem;">${note}</p>` : ""}
        ${actions ? html`<div class="u-cluster" style="margin-top: 12px;">${actions}</div>` : ""}
      </div>
      ${qrHtml}
    </div>
  </article>`;
}
