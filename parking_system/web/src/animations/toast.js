import { gsap, isReducedMotion } from "./setup.js";

export function animateToastIn(toastEl, progressEl, durationMs) {
  if (!toastEl) return;
  if (isReducedMotion()) {
    if (progressEl) gsap.set(progressEl, { scaleX: 0 });
    return;
  }
  gsap.fromTo(
    toastEl,
    { x: 28, opacity: 0 },
    { x: 0, opacity: 1, duration: 0.24, ease: "power2.out", clearProps: "transform" }
  );
  if (progressEl && durationMs > 0) {
    gsap.fromTo(
      progressEl,
      { scaleX: 1 },
      { scaleX: 0, duration: durationMs / 1000, ease: "none" }
    );
  }
}

export function animateToastOut(toastEl) {
  if (!toastEl) return Promise.resolve();
  const progressEl = toastEl.querySelector?.(".sp-toast__progress");
  if (progressEl) gsap.killTweensOf(progressEl);
  if (isReducedMotion()) return Promise.resolve();
  return new Promise((resolve) => {
    gsap.to(toastEl, {
      x: 28,
      opacity: 0,
      duration: 0.18,
      ease: "power2.in",
      onComplete: resolve,
    });
  });
}
