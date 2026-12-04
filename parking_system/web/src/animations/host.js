import { gsap, isReducedMotion } from "./setup.js";

export function animateListingCards(root, ctx) {
  if (!root) return;
  const cards = root.querySelectorAll("[data-listing-card]");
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
        duration: 0.3,
        stagger: 0.05,
        ease: "power2.out",
        clearProps: "transform,opacity",
      }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}

export function animateListingSettle(cardEl, ctx) {
  if (!cardEl || isReducedMotion()) return;
  const run = () => {
    gsap.fromTo(
      cardEl,
      { scale: 0.985 },
      { scale: 1, duration: 0.24, ease: "power2.out", clearProps: "transform" }
    );
  };
  if (ctx) ctx.add(run);
  else run();
}
