import { gsap, isReducedMotion } from "./setup.js";
import { animateCheckmarkDraw, animateQrTicketPass } from "./bookSlot.js";

export function animateTimelineEventsIn(containerEl, ctx) {
  if (!containerEl) return;
  const items = Array.from(containerEl.querySelectorAll("[data-timeline-item]"));
  if (!items.length) return;
  if (isReducedMotion()) {
    gsap.set(items, { opacity: 1, x: 0 });
    return;
  }
  const run = () => {
    gsap.fromTo(
      items,
      { opacity: 0, x: -14 },
      {
        opacity: 1,
        x: 0,
        duration: 0.28,
        stagger: 0.05,
        ease: "power2.out",
        clearProps: "transform,opacity",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animatePriceNumber(displayEl, fromVal, toVal, ctx) {
  if (!displayEl) return;
  const target = Math.round(Number(toVal) || 0);
  const start = Math.round(Number(fromVal) || 0);
  if (isReducedMotion() || start === target) {
    displayEl.textContent = `Rs ${target}/h`;
    return;
  }
  const state = { val: start };
  const run = () => {
    gsap.killTweensOf(state);
    gsap.to(state, {
      val: target,
      duration: 0.26,
      ease: "power2.out",
      onUpdate: () => {
        displayEl.textContent = `Rs ${Math.round(state.val)}/h`;
      },
    });
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateOfferAcceptSequence(checkSvgEl, ticketWrapEl, ctx) {
  if (checkSvgEl) {
    animateCheckmarkDraw(checkSvgEl, ctx);
  }
  if (!ticketWrapEl) return () => {};
  const holoTicket = ticketWrapEl.querySelector("[data-holo-ticket]");
  if (isReducedMotion()) {
    gsap.set(ticketWrapEl, { opacity: 1, y: 0 });
    return animateQrTicketPass(holoTicket, ctx);
  }
  const run = () => {
    gsap.fromTo(
      ticketWrapEl,
      { opacity: 0, y: 12 },
      {
        opacity: 1,
        y: 0,
        duration: 0.34,
        delay: 0.16,
        ease: "power2.out",
        clearProps: "transform,opacity",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
  return animateQrTicketPass(holoTicket, ctx);
}

export function animateOfferRejectShake(panelEl, ctx) {
  if (!panelEl || isReducedMotion()) return;
  const run = () => {
    gsap.fromTo(
      panelEl,
      { x: 0 },
      {
        keyframes: [
          { x: -6, duration: 0.06 },
          { x: 6, duration: 0.06 },
          { x: -4, duration: 0.05 },
          { x: 4, duration: 0.05 },
          { x: 0, duration: 0.06 },
        ],
        ease: "power1.inOut",
        clearProps: "transform",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateCountdownRing(circleEl, remainingRatio, ctx) {
  if (!circleEl) return;
  const r = Number(circleEl.getAttribute("r")) || 18;
  const circum = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(1, Number(remainingRatio) || 0));
  const targetOffset = circum * (1 - clamped);
  circleEl.style.strokeDasharray = String(circum.toFixed(2));
  if (isReducedMotion()) {
    circleEl.style.strokeDashoffset = String(targetOffset.toFixed(2));
    return;
  }
  const run = () => {
    gsap.to(circleEl, {
      strokeDashoffset: targetOffset,
      duration: 0.35,
      ease: "power1.out",
    });
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateFallbackCardsIn(containerEl, ctx) {
  if (!containerEl) return;
  const cards = Array.from(containerEl.querySelectorAll("[data-fallback-card]"));
  if (!cards.length) return;
  if (isReducedMotion()) {
    gsap.set(cards, { opacity: 1, y: 0 });
    return;
  }
  const run = () => {
    gsap.fromTo(
      cards,
      { opacity: 0, y: 12 },
      {
        opacity: 1,
        y: 0,
        duration: 0.28,
        stagger: 0.05,
        ease: "power2.out",
        clearProps: "transform,opacity",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}
