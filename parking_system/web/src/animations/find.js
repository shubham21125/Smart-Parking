import { gsap, Flip, isReducedMotion } from "./setup.js";

export function captureResultCardsFlip(root) {
  if (!root || isReducedMotion()) return null;
  const cards = root.querySelectorAll("[data-find-listing-id]");
  if (!cards.length) return null;
  return Flip.getState(cards);
}

export function playResultCardsFlip(flipState, root, ctx) {
  if (!flipState || !root || isReducedMotion()) return;
  const cards = root.querySelectorAll("[data-find-listing-id]");
  if (!cards.length) return;
  const run = () => {
    Flip.from(flipState, {
      targets: cards,
      duration: 0.28,
      ease: "power2.out",
      scale: false,
      simple: true,
      clearProps: "transform",
    });
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateSearchResultsIn(root, ctx) {
  if (!root) return;
  const cards = root.querySelectorAll("[data-find-listing-id]");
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
        stagger: 0.045,
        ease: "power2.out",
        clearProps: "transform,opacity",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateMarkerPopIn(root, ctx) {
  if (!root) return;
  const chips = root.querySelectorAll(".sp-map__spot-chip, .sp-radar__marker");
  if (!chips.length) return;
  if (isReducedMotion()) {
    gsap.set(chips, { scale: 1, opacity: 1 });
    return;
  }
  const run = () => {
    gsap.fromTo(
      chips,
      { scale: 0.72, opacity: 0 },
      {
        scale: 1,
        opacity: 1,
        duration: 0.26,
        stagger: 0.03,
        ease: "back.out(1.7)",
        clearProps: "transform,opacity",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateLocationPulse(root, ctx) {
  if (!root) return;
  const pulse = root.querySelector(".sp-map__user-pulse");
  if (!pulse) return;
  if (isReducedMotion()) {
    gsap.set(pulse, { scale: 1, opacity: 0.55 });
    return;
  }
  const run = () => {
    gsap.killTweensOf(pulse);
    gsap.fromTo(
      pulse,
      { scale: 0.75, opacity: 0.85 },
      {
        scale: 1.75,
        opacity: 0,
        duration: 1.8,
        repeat: -1,
        ease: "power1.out",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateAvailabilityBars(root, ctx) {
  if (!root) return;
  const segs = root.querySelectorAll(".sp-preview-14d__bar-seg, .sp-spot-14d__seg");
  if (!segs.length) return;
  if (isReducedMotion()) {
    gsap.set(segs, { scaleX: 1, opacity: 1 });
    return;
  }
  const run = () => {
    gsap.fromTo(
      segs,
      { scaleX: 0, transformOrigin: "left center" },
      {
        scaleX: 1,
        duration: 0.35,
        stagger: 0.02,
        ease: "power2.out",
        clearProps: "transform",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}
