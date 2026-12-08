import { html } from "../utils/escape.js";
import { renderStatusChip } from "./statusChip.js";

export function renderTicketCard({
  bookingId,
  listingTitle = "",
  listingType = "",
  rateText = "",
  addressPrivate = "",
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
  const typeLabel =
    listingType === "PRIVATE"
      ? "Private Spot"
      : listingType === "MANAGED_LOT"
        ? "Managed Lot"
        : listingType;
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

  return html`<article class="${cls}" ${holo ? "data-holo-ticket" : ""} data-animate-section data-ticket-booking-id="${bookingId}">
    ${holo ? html`<div class="sp-ticket__holo-sheen" aria-hidden="true"></div>` : ""}
    <div class="sp-ticket__row">
      <div class="sp-ticket__info">
        <div class="u-cluster">
          <span class="sp-ticket__id">BOOKING #${bookingId}</span>
          ${renderStatusChip(status)}
          ${typeLabel ? html`<span class="sp-chip sp-chip--info" data-ticket-type>${typeLabel}</span>` : ""}
          ${rateText ? html`<span class="sp-chip sp-chip--vacant u-mono" data-ticket-rate>${rateText}</span>` : ""}
        </div>
        ${listingTitle
          ? html`<div class="sp-ticket__listing" data-ticket-listing-title>${listingTitle}</div>`
          : ""}
        <div class="sp-ticket__meta">
          Slot <strong class="u-mono">${slotLabel}</strong> (Zone ${zone}) &middot;
          <strong class="u-mono">${vehicleNumber}</strong> (${vehicleType})
        </div>
        <div class="sp-ticket__window">${windowText}</div>
        ${addressPrivate
          ? html`<div class="sp-ticket__address" data-ticket-address="${bookingId}">
              <span class="sp-ticket__address-label">Private address:</span>
              <span>${addressPrivate}</span>
            </div>`
          : ""}
        ${note ? html`<p class="u-muted" style="margin-top: 8px; font-size: 0.84rem;">${note}</p>` : ""}
        ${actions ? html`<div class="u-cluster" style="margin-top: 12px;">${actions}</div>` : ""}
      </div>
      ${qrHtml}
    </div>
  </article>`;
}
