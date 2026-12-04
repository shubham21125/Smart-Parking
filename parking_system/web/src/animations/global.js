import { gsap, ScrollTrigger, isReducedMotion, withMotion } from "./setup.js";

export function createPageContext(scope) {
  return gsap.context(() => {}, scope);
}

export function initAmbientMesh(meshEl) {
  if (!meshEl) return null;
  return withMotion(({ reduce }) => {
    if (reduce) {
      gsap.set(meshEl, { xPercent: 0, yPercent: 0, scale: 1, opacity: 0.45 });
      return;
    }
    gsap.to(meshEl, {
      xPercent: 2,
      yPercent: -2,
      scale: 1.05,
      opacity: 0.65,
      duration: 14,
      repeat: -1,
      yoyo: true,
      ease: "sine.inOut",
    });
  }, meshEl);
}

export function animateRouteOut(outlet) {
  if (!outlet) return Promise.resolve();
  if (isReducedMotion()) {
    gsap.set(outlet, { opacity: 1, y: 0 });
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    gsap.to(outlet, {
      opacity: 0,
      y: -12,
      duration: 0.14,
      ease: "power2.in",
      onComplete: resolve,
    });
  });
}

export function animateRouteIn(outlet, ctx) {
  if (!outlet) return;
  if (isReducedMotion()) {
    gsap.set(outlet, { opacity: 1, y: 0 });
    return;
  }
  const sections = outlet.querySelectorAll("[data-animate-section]");
  ctx.add(() => {
    gsap.set(outlet, { opacity: 1, y: 0 });
    if (sections.length > 0) {
      gsap.from(sections, {
        opacity: 0,
        y: 12,
        duration: 0.34,
        stagger: 0.05,
        ease: "power2.out",
        clearProps: "transform,opacity",
      });
    } else {
      gsap.from(outlet, {
        opacity: 0,
        y: 12,
        duration: 0.28,
        ease: "power2.out",
        clearProps: "transform,opacity",
      });
    }
  });
}

export function bindMagneticHover(root) {
  if (!root || isReducedMotion() || typeof window === "undefined") return () => {};
  const canHover = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
  if (!canHover) return () => {};

  const cleanups = [];
  root.querySelectorAll("[data-magnetic]").forEach((btn) => {
    const onMove = (e) => {
      const rect = btn.getBoundingClientRect();
      const dx = ((e.clientX - rect.left) / rect.width - 0.5) * 8;
      const dy = ((e.clientY - rect.top) / rect.height - 0.5) * 6;
      gsap.to(btn, { x: dx, y: dy, duration: 0.22, ease: "power2.out" });
    };
    const onLeave = () => {
      gsap.to(btn, { x: 0, y: 0, duration: 0.3, ease: "power3.out" });
    };
    btn.addEventListener("pointermove", onMove);
    btn.addEventListener("pointerleave", onLeave);
    cleanups.push(() => {
      btn.removeEventListener("pointermove", onMove);
      btn.removeEventListener("pointerleave", onLeave);
    });
  });
  return () => cleanups.forEach((fn) => fn());
}

export function bindScrollReveals(root, ctx) {
  if (!root || isReducedMotion()) return;
  const items = root.querySelectorAll("[data-scroll-reveal]");
  if (!items.length) return;
  ctx.add(() => {
    items.forEach((el) => {
      gsap.from(el, {
        opacity: 0,
        y: 18,
        duration: 0.4,
        ease: "power2.out",
        clearProps: "transform,opacity",
        scrollTrigger: {
          trigger: el,
          start: "top 88%",
          once: true,
        },
      });
    });
    ScrollTrigger.refresh();
  });
}
