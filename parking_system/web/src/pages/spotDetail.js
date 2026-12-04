import { DISPLAY_TZ } from "../config.js";
import { html } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { formatRs } from "../utils/money.js";
import { build14DayScheduleStrip } from "../utils/time.js";
import { getListing, getListingAvailability } from "../api/listings.js";
import { createMapView } from "../ui/mapView.js";
import { renderPageHeader } from "../ui/pageHeader.js";
import { renderStatusChip } from "../ui/statusChip.js";
import { renderEmptyState } from "../ui/emptyState.js";
import { renderSkeleton } from "../ui/skeleton.js";
import { iconSvg } from "../ui/icons.js";
import { animateAvailabilityBars } from "../animations/find.js";

export async function mount(container, ctx) {
  let mounted = true;
  let mapCtrl = null;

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
    if (!mounted || err?.name === "AbortError" || ctx.signal.aborted) return;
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
  if (!mounted || ctx.signal.aborted) return;

  const tz = listing.tz || avail?.tz || DISPLAY_TZ;
  const effectiveBikeRate =
    listing.bike_price_per_hour != null
      ? listing.bike_price_per_hour
      : Math.ceil(Number(listing.price_per_hour || 0) * 0.5);
  const days14 = build14DayScheduleStrip(
    avail?.available_intervals || [],
    avail?.busy_periods || [],
    tz
  );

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
                <h2 class="sp-card__title">${iconSvg("tag", { size: 17 })} Pricing & Booking Rules</h2>
                <p class="sp-card__subtitle">Transparent hourly rates and host schedule limits.</p>
              </div>
              ${listing.negotiable ? html`<span class="sp-chip sp-chip--reserved">Negotiable</span>` : ""}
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
                <span>${listing.negotiable ? "Negotiable — drivers may propose an hourly offer" : "Fixed price listing"}</span>
              </div>
              <div class="sp-alert" role="status">
                <div class="sp-alert__title" id="spot-avail-summary">${listing.availability_summary}</div>
                ${listing.description ? html`<div class="sp-alert__detail" style="margin-top: 4px; word-break: break-word;">${listing.description}</div>` : ""}
              </div>
            </div>
          </section>

          <section class="sp-card" data-animate-section>
            <div class="sp-card__header">
              <div>
                <h2 class="sp-card__title">${iconSvg("calendar", { size: 17 })} Next 14 Days Availability (${tz})</h2>
                <p class="sp-card__subtitle">Green bars indicate bookable windows; red segments indicate booked busy capacity.</p>
              </div>
            </div>
            <div class="sp-card__body">
              <div class="sp-spot-14d" id="spot-availability-14d">
                ${days14.map(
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
                )}
              </div>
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

          <section class="sp-card" data-animate-section>
            <div class="sp-card__header">
              <div>
                <h2 class="sp-card__title">${iconSvg("check", { size: 17 })} Reserve or Negotiate</h2>
                <p class="sp-card__subtitle">Direct spot reservations launch in Layer N3; price offers launch in Layer N4.</p>
              </div>
            </div>
            <div class="sp-card__body u-stack" style="gap: 12px;">
              <div class="u-cluster">
                <button
                  type="button"
                  class="sp-btn sp-btn--primary"
                  id="spot-book-btn"
                  disabled
                  aria-disabled="true"
                >
                  <span>Book &mdash; Available in the next update</span>
                </button>
                <button
                  type="button"
                  class="sp-btn"
                  id="spot-offer-btn"
                  disabled
                  aria-disabled="true"
                >
                  <span>Make an offer &mdash; Available in the next update</span>
                </button>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>`
  );

  const mapMountEl = container.querySelector("#spot-map-mount");
  if (mapMountEl) {
    mapCtrl = createMapView(mapMountEl, {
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

  ctx.signal.addEventListener(
    "abort",
    () => {
      mounted = false;
      if (mapCtrl) {
        mapCtrl.destroy();
        mapCtrl = null;
      }
    },
    { once: true }
  );
}
