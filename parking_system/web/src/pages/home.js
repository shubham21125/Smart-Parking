import { BRAND_NAME, BRAND_TAGLINE, getBrandLogoSvg } from "../config.js";
import { html, raw } from "../utils/escape.js";
import { setSafeHtml } from "../utils/dom.js";
import { getSlots } from "../api/slots.js";
import { getVisionStatus } from "../api/vision.js";
import { iconSvg } from "../ui/icons.js";
import { renderKpiCard } from "../ui/kpiCard.js";
import { renderButton } from "../ui/button.js";
import { renderAlertHead } from "../ui/alert.js";
import {
  animateFeatureCards,
  animateHowItWorks,
  playHomeHero,
  tweenStatNumbers,
} from "../animations/home.js";
import { bindMagneticHover } from "../animations/global.js";
import { gsap } from "../animations/setup.js";

const FEATURES = [
  {
    layer: "L1",
    title: "Live Slots",
    desc: "Annotated OpenCV feed, 2 s polling, and live zone availability.",
    href: "#/live",
    icon: "camera",
  },
  {
    layer: "L2",
    title: "Book Slot",
    desc: "Overlap-checked reservations, 15-min CV rule, and signed QR pass.",
    href: "#/book",
    icon: "calendar",
  },
  {
    layer: "L3",
    title: "Gate Scanner",
    desc: "Webcam & upload QR entry validation with barrier gate animation.",
    href: "#/gate",
    icon: "qr",
  },
  {
    layer: "L4",
    title: "Exit & Payment",
    desc: "Server-computed Rs fee breakdown, mock UPI/Card, and PDF receipts.",
    href: "#/exit",
    icon: "card",
  },
  {
    layer: "L5",
    title: "Admin Dashboard",
    desc: "30-day revenue charts, slot maintenance controls, and CSV exports.",
    href: "#/admin",
    icon: "chart",
  },
];

const HOW_STEPS = [
  {
    num: "01",
    title: "Check Availability",
    desc: "Inspect real-time CV lot occupancy and booked slot windows.",
  },
  {
    num: "02",
    title: "Reserve & Get QR",
    desc: "Book 30 min to 24 h ahead and download your signed QR pass.",
  },
  {
    num: "03",
    title: "Scan at Entry",
    desc: "Present your QR at the gate scanner within the arrival window.",
  },
  {
    num: "04",
    title: "Exit & Receipt",
    desc: "Auto-waive grace stays or pay in seconds and grab your PDF.",
  },
];

let cleanupFns = [];
let mounted = false;

export async function mount(container, ctx) {
  mounted = true;
  cleanupFns = [];

  setSafeHtml(
    container,
    html`<div class="u-stack">
      <section class="sp-hero" aria-label="SmartPark overview">
        <div class="sp-hero__brand-row" data-hero-logo>
          ${raw(getBrandLogoSvg(44))}
          <span class="sp-hero__eyebrow">${BRAND_NAME} &middot; ${BRAND_TAGLINE}</span>
        </div>
        <h1 class="sp-hero__headline" data-hero-headline>
          ${BRAND_NAME} Real-Time Lot Intelligence
        </h1>
        <p class="sp-hero__subtitle" data-hero-sub>
          Live OpenCV slot detection, cryptographically signed QR gate access, deterministic Rs tariffs, and instant operational telemetry in one local dashboard.
        </p>
        <div class="sp-hero__actions">
          <a href="#/find" class="sp-btn sp-btn--primary" id="home-find-cta" data-hero-cta data-magnetic>
            ${iconSvg("mapPin", { size: 17 })}
            <span>Find parking near me</span>
          </a>
          <a href="#/live" class="sp-btn sp-btn--secondary" data-hero-cta>
            ${iconSvg("camera", { size: 17 })}
            <span>View Live Slots</span>
          </a>
          <a href="#/book" class="sp-btn sp-btn--secondary" data-hero-cta>
            ${iconSvg("calendar", { size: 17 })}
            <span>Book a Slot</span>
          </a>
        </div>
      </section>

      <div class="sp-alert sp-alert--warning" id="home-offline-banner" hidden role="status">
        ${renderAlertHead("warning")}
        <div class="u-cluster" style="justify-content: space-between; width: 100%;">
          <span>Live telemetry offline. Start the FastAPI backend to stream lot counts and camera status.</span>
          ${renderButton({ label: "Retry", size: "sm", icon: "refresh", id: "home-retry-btn" })}
        </div>
      </div>

      <section class="sp-grid sp-grid--4" aria-label="Live lot statistics">
        <div data-hero-stat>
          ${renderKpiCard({
            id: "home-kpi-free",
            label: "Free Slots",
            value: "—",
            delta: "Loading slots...",
            tone: "vacant",
          })}
        </div>
        <div data-hero-stat>
          ${renderKpiCard({
            id: "home-kpi-occ",
            label: "Occupancy %",
            value: "—",
            delta: "Waiting for telemetry",
            tone: "brand",
          })}
        </div>
        <div data-hero-stat>
          ${renderKpiCard({
            id: "home-kpi-upcoming",
            label: "Upcoming Reservations",
            value: "—",
            delta: "From live slot windows",
            tone: "brand",
          })}
        </div>
        <div data-hero-stat>
          ${renderKpiCard({
            id: "home-kpi-cam",
            label: "Camera Status",
            value: "Checking...",
            delta: "Vision worker",
            tone: "online",
          })}
        </div>
      </section>

      <section class="sp-home-section" aria-label="System capabilities">
        <div class="sp-home-section__head">
          <h2>Platform Modules</h2>
          <span class="u-muted u-mono" style="font-size: 0.8rem;">L1 — L5 End-to-End Flow</span>
        </div>
        <div class="sp-feature-grid" data-feature-grid>
          ${FEATURES.map(
            (feat) => html`<a href="${feat.href}" class="sp-feature-card" data-feature-card>
              <div>
                <div class="sp-feature-card__top">
                  <span class="sp-feature-card__icon">${iconSvg(feat.icon, { size: 18 })}</span>
                  <span class="sp-chip sp-chip--info">${feat.layer}</span>
                </div>
                <h3 class="sp-feature-card__title">${feat.title}</h3>
                <p class="sp-feature-card__desc">${feat.desc}</p>
              </div>
              <span class="sp-feature-card__link">
                <span>Open module</span>
                ${iconSvg("arrow", { size: 15 })}
              </span>
            </a>`
          )}
        </div>
      </section>

      <section class="sp-home-section" aria-label="How SmartPark works">
        <div class="sp-home-section__head">
          <h2>How It Works</h2>
          <span class="u-muted" style="font-size: 0.88rem;">Four deterministic steps from arrival to receipt</span>
        </div>
        <div class="sp-how-strip" data-how-strip>
          <div class="sp-how-strip__track">
            <svg class="sp-how-strip__svg" viewBox="0 0 1000 4" preserveAspectRatio="none" fill="none" aria-hidden="true">
              <line class="sp-how-strip__line" data-how-line x1="0" y1="2" x2="1000" y2="2" fill="none" />
            </svg>
            <div class="sp-how-strip__steps">
              ${HOW_STEPS.map(
                (step) => html`<article class="sp-how-strip__step" data-how-step>
                  <span class="sp-how-strip__badge">${step.num}</span>
                  <h3 class="sp-how-strip__title">${step.title}</h3>
                  <p class="sp-how-strip__desc">${step.desc}</p>
                </article>`
              )}
            </div>
          </div>
        </div>
      </section>
    </div>`
  );

  cleanupFns.push(playHomeHero(container, ctx.gsapCtx));
  cleanupFns.push(animateFeatureCards(container, ctx.gsapCtx));
  cleanupFns.push(animateHowItWorks(container, ctx.gsapCtx));
  cleanupFns.push(bindMagneticHover(container));

  const offlineBanner = container.querySelector("#home-offline-banner");
  const freeValEl = container.querySelector("#home-kpi-free [data-kpi-value]");
  const freeDeltaEl = container.querySelector("#home-kpi-free .sp-kpi__delta");
  const occValEl = container.querySelector("#home-kpi-occ [data-kpi-value]");
  const occDeltaEl = container.querySelector("#home-kpi-occ .sp-kpi__delta");
  const upValEl = container.querySelector("#home-kpi-upcoming [data-kpi-value]");
  const upDeltaEl = container.querySelector("#home-kpi-upcoming .sp-kpi__delta");
  const camKpiEl = container.querySelector("#home-kpi-cam");
  const camValEl = container.querySelector("#home-kpi-cam [data-kpi-value]");
  const camDeltaEl = container.querySelector("#home-kpi-cam .sp-kpi__delta");

  const setCamTone = (mode) => {
    if (!camKpiEl) return;
    camKpiEl.classList.toggle("sp-kpi--online", mode === "online");
    camKpiEl.classList.toggle("sp-kpi--offline", mode === "offline");
    camKpiEl.classList.toggle("sp-kpi--reserved", mode === "starting");
  };

  const setOfflineUI = () => {
    if (!mounted) return;
    offlineBanner.hidden = false;
    freeValEl.textContent = "—";
    if (freeDeltaEl) freeDeltaEl.textContent = "Backend unreachable";
    occValEl.textContent = "—";
    if (occDeltaEl) occDeltaEl.textContent = "Offline";
    upValEl.textContent = "—";
    if (upDeltaEl) upDeltaEl.textContent = "Offline";
    camValEl.textContent = "Offline";
    if (camDeltaEl) camDeltaEl.textContent = "Connection error";
    setCamTone("offline");
  };

  const loadTelemetry = async () => {
    try {
      const [slotsRes, visionRes] = await Promise.all([
        getSlots(ctx.signal),
        getVisionStatus(ctx.signal),
      ]);
      if (!mounted || ctx.signal.aborted) return;

      offlineBanner.hidden = true;
      const slots = Array.isArray(slotsRes) ? slotsRes : [];
      const total = slots.length;
      const free = slots.filter((s) => s.status === "VACANT").length;
      const occupied = slots.filter((s) => s.status === "OCCUPIED").length;
      const occPct = total > 0 ? Math.round((occupied / total) * 100) : 0;
      const upcomingCount = slots.reduce(
        (acc, slot) => acc + (Array.isArray(slot.upcoming_bookings) ? slot.upcoming_bookings.length : 0),
        0
      );

      tweenStatNumbers(freeValEl, free, { fromZero: true, ctx: ctx.gsapCtx });
      if (freeDeltaEl) freeDeltaEl.textContent = `of ${total} total slots`;

      tweenStatNumbers(occValEl, occPct, { suffix: "%", fromZero: true, ctx: ctx.gsapCtx });
      if (occDeltaEl) occDeltaEl.textContent = `${occupied} occupied now`;

      tweenStatNumbers(upValEl, upcomingCount, { fromZero: true, ctx: ctx.gsapCtx });
      if (upDeltaEl) upDeltaEl.textContent = "Active & scheduled";

      const camState = visionRes?.status || "unknown";
      const camLabel =
        camState === "online" ? "Online" : camState === "starting" ? "Starting" : "Camera Offline";
      setCamTone(camState === "online" ? "online" : camState === "starting" ? "starting" : "offline");
      camValEl.textContent = camLabel;
      if (camDeltaEl) camDeltaEl.textContent = `Source: ${visionRes?.source || "synthetic"}`;
    } catch (err) {
      if (err?.name === "AbortError") return;
      setOfflineUI();
      if (mounted && !ctx.signal.aborted) {
        const retryTimer = setTimeout(() => {
          if (mounted && !ctx.signal.aborted) loadTelemetry();
        }, 2500);
        cleanupFns.push(() => clearTimeout(retryTimer));
      }
    }
  };

  const retryBtn = container.querySelector("#home-retry-btn");
  if (retryBtn) {
    const onRetry = () => loadTelemetry();
    retryBtn.addEventListener("click", onRetry);
    cleanupFns.push(() => retryBtn.removeEventListener("click", onRetry));
  }

  await loadTelemetry();
}

export function unmount() {
  mounted = false;
  cleanupFns.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore cleanup error
    }
  });
  cleanupFns = [];
  gsap.killTweensOf("[data-kpi-value]");
}
