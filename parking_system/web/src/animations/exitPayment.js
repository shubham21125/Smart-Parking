import { gsap, isReducedMotion } from "./setup.js";
import { formatRs } from "../utils/money.js";
import { animateCheckmarkDraw } from "./bookSlot.js";

export { animateCheckmarkDraw };

export function animateFeeBreakdownIn(listEl, totalEl, totalValue, ctx) {
  const items = listEl ? Array.from(listEl.querySelectorAll(".sp-fee-list__item")) : [];
  const target = Number(totalValue) || 0;

  if (isReducedMotion()) {
    if (items.length) gsap.set(items, { opacity: 1, y: 0 });
    if (totalEl) totalEl.textContent = formatRs(target);
    return;
  }

  const run = () => {
    if (items.length) {
      gsap.fromTo(
        items,
        { opacity: 0, y: 10 },
        {
          opacity: 1,
          y: 0,
          duration: 0.28,
          stagger: 0.06,
          ease: "power2.out",
          clearProps: "transform,opacity",
        }
      );
    }
    if (totalEl) {
      const state = { val: 0 };
      gsap.to(state, {
        val: target,
        duration: 0.55,
        ease: "power2.out",
        onUpdate: () => {
          totalEl.textContent = formatRs(Math.round(state.val));
        },
        onComplete: () => {
          totalEl.textContent = formatRs(target);
        },
      });
    }
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animatePaymentMethodSwap(panelEl, direction = 1, ctx) {
  if (!panelEl) return;
  if (isReducedMotion()) {
    gsap.set(panelEl, { opacity: 1, x: 0, rotateY: 0 });
    return;
  }
  const offset = direction >= 0 ? 18 : -18;
  const run = () => {
    gsap.fromTo(
      panelEl,
      { opacity: 0, x: offset, rotateY: direction >= 0 ? -5 : 5, transformPerspective: 900 },
      {
        opacity: 1,
        x: 0,
        rotateY: 0,
        duration: 0.26,
        ease: "power2.out",
        clearProps: "transform,opacity",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateReceiptButtonPulse(btnEl, ctx) {
  if (!btnEl || isReducedMotion()) return;
  const run = () => {
    gsap.fromTo(
      btnEl,
      { scale: 1 },
      {
        scale: 1.05,
        duration: 0.24,
        repeat: 1,
        yoyo: true,
        ease: "power2.out",
        clearProps: "transform",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}
